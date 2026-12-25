/**
 * Main-thread bridge to a single Web Worker.
 *
 * Manages communication between the main-thread MessageBus and one worker.
 * Tracks which objects are hosted in this worker, forwards messages into
 * the worker, and relays outbound messages from the worker back to the bus.
 */

import type { ProxyRoute } from './proxy-routes.js';
import { AbjectMessage, AbjectId, TypeId } from '../core/types.js';
import { error as errorMessage } from '../core/message.js';
import type { MessageBus } from './message-bus.js';
import { Log } from '../core/timed-log.js';
import type { TrackedChild } from './child-processes.js';
import type { SandboxHeap } from '../core/sandbox-memory.js';

const log = new Log('WorkerBridge');

/**
 * Cross-platform worker interface.
 *
 * Abstracts both Web Workers (browser) and worker_threads (Node.js)
 * so that WorkerBridge can work in either environment.
 */
export interface WorkerLike {
  postMessage(data: unknown, transferList?: unknown[]): void;
  terminate(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { message: string }) => void) | null;
  onexit: ((event: { code: number }) => void) | null;
}

/** Message types sent from main thread to worker. */
export interface WorkerInboundMessage {
  type: 'init' | 'spawn' | 'kill' | 'bus:deliver'
      | 'peer:port' | 'peer:place' | 'peer:remove' | 'peer:dead'
      | 'live:add' | 'live:remove' | 'children:signal'
      | 'proxy:route' | 'proxy:unroute';
  objectId?: AbjectId;
  constructorName?: string;
  constructorArgs?: unknown;
  registryId?: AbjectId;
  parentId?: AbjectId;
  /** spawn: the durable type identity, so worker-hosted objects carry it like main-thread ones. */
  typeId?: TypeId;
  message?: AbjectMessage;
  workerIndex?: number;
  port?: unknown;  // MessagePort (transferred)
  /** children:signal — the signal, and the id its answer carries back. */
  signal?: string;
  requestId?: number;
  /** proxy:route — a negotiated connection's route (see proxy-routes.ts). */
  route?: ProxyRoute;
  /** proxy:unroute — the agreement whose route goes. */
  agreementId?: string;
}

/**
 * One worker's view of its own heap.
 *
 * Only code running inside a V8 isolate can read that isolate's heap — the
 * parent has no API for it — so each worker measures itself and reports.
 * What the numbers mean is not decided here: this is the probe, and the
 * HeapMonitor abject holds the policy.
 */
export interface WorkerHeapSample {
  usedBytes: number;
  totalBytes: number;
  /** The isolate's ceiling. Exceeding it is termination, not a slow GC. */
  limitBytes: number;
  /** Objects this worker currently hosts, for attributing growth. */
  objectCount: number;
  at: number;
  /**
   * What each abject whose code runs in a sandbox here holds, from the
   * latest finished measurement (src/core/sandbox-memory.ts). Absent when the
   * thread runs no sandboxes or the measurement could not be attributed.
   */
  sandboxes?: SandboxHeap;
}

/** Message types sent from worker to main thread. */
export interface WorkerOutboundMessage {
  type: 'ready' | 'spawned' | 'stopped' | 'bus:send' | 'error'
      | 'bus:registered' | 'bus:unregistered' | 'worker:heap' | 'children:signalled';
  objectId?: AbjectId;
  message?: AbjectMessage;
  error?: string;
  heap?: WorkerHeapSample;
  /** children:signalled — answers the children:signal with this id. */
  requestId?: number;
  children?: TrackedChild[];
}

/**
 * Manages a single worker from the main thread.
 *
 * Works with both Web Workers (browser) and worker_threads (Node.js)
 * via the WorkerLike interface.
 */
export class WorkerBridge {
  readonly hostedObjects: Set<AbjectId> = new Set();

  protected worker: WorkerLike;
  protected bus: MessageBus;
  private readyResolve?: () => void;
  private readyReject?: (err: Error) => void;
  private readyPromise: Promise<void>;
  private wasReady = false;
  private pendingSpawns: Map<AbjectId, { resolve: () => void; reject: (err: Error) => void }> = new Map();
  private pendingKills: Map<AbjectId, { resolve: () => void; reject: (err: Error) => void }> = new Map();
  private pendingChildSignals: Map<number, (children: TrackedChild[]) => void> = new Map();
  private nextChildSignalId = 1;
  private _dead = false;
  /**
   * Requests forwarded into the worker whose reply has not come back
   * through main. If the worker dies first, each gets a WORKER_DEAD error
   * reply, so a caller mid-request fails now rather than at its timeout.
   * Replies that travel worker-to-worker never pass here, so entries are
   * also aged out; any caller's own timeout is shorter than that.
   */
  private inFlight = new Map<string, Pick<AbjectMessage, 'header' | 'routing'> & { at: number }>();
  private static readonly IN_FLIGHT_MAX = 20_000;
  private static readonly IN_FLIGHT_TTL_MS = 10 * 60 * 1000;
  /**
   * Set by terminate() so the exit that follows is understood as ours.
   * Without it every deliberate shutdown reports itself as a worker death:
   * the loud "WORKER DIED" line and the onDead observers exist for a worker
   * that fell over on its own, not one we just asked to leave.
   */
  private terminating = false;

  get isDead(): boolean { return this._dead; }

  /**
   * Invoked when an object registers/unregisters on this worker's bus
   * OUTSIDE the spawn protocol (constructed locally by another worker
   * object). The pool hooks these to keep its objectToBridge map current.
   */
  onLocalRegistered?: (objectId: AbjectId) => void;
  onLocalUnregistered?: (objectId: AbjectId) => void;

  /**
   * Invoked once when a worker that reported ready exits. One that dies
   * before ready rejects waitReady() instead, and whoever waits on it owns
   * the failure. Dedicated workers (UI, P2P) hook
   * this to announce the loss loudly — their objects are registered via
   * registerDedicatedBridge rather than hostedObjects, so the generic
   * "lost N objects" line under-reports what actually died.
   */
  onDead?: (code: number, lostIds: AbjectId[]) => void;

  /** Invoked each time this worker reports its own heap usage. */
  onHeapSample?: (sample: WorkerHeapSample) => void;

  constructor(worker: WorkerLike, bus: MessageBus) {
    this.worker = worker;
    this.bus = bus;

    this.readyPromise = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    // The worker can fail before anyone calls waitReady(); that must not
    // count as an unhandled rejection. waitReady() still sees it.
    this.readyPromise.catch(() => {});

    this.worker.onmessage = this.handleWorkerMessage.bind(this);
    this.worker.onerror = (e) => {
      log.error('Worker error:', e.message);
      // Reject pending ready if worker errors during init
      this.failReady(new Error(`Worker failed before ready: ${e.message}`));
    };
    this.worker.onexit = (e) => {
      this._dead = true;
      this.failReady(new Error(`Worker exited with code ${e.code} before ready`));
      const objectIds = [...this.hostedObjects];
      if (this.terminating) {
        log.info(`Worker exited (code ${e.code}) after terminate(), releasing ${objectIds.length} objects`);
      } else {
        log.error(`Worker exited (code ${e.code}), lost ${objectIds.length} objects: [${objectIds.map(id => id.slice(0, 8)).join(', ')}]`);
      }
      // Unregister all hosted objects from the bus so senders get immediate errors
      for (const objectId of objectIds) {
        this.bus.unregister(objectId);
      }
      this.hostedObjects.clear();
      // And the requests already inside it: nobody will answer them now.
      const stranded = [...this.inFlight.values()];
      this.inFlight.clear();
      for (const message of stranded) {
        try {
          this.bus.send(errorMessage(message, 'WORKER_DEAD',
            `Worker hosting ${message.routing.to} exited (code ${e.code}) before answering; the object is gone until it is rebuilt`));
        } catch { /* sender already gone */ }
      }
      if (stranded.length > 0) log.warn(`${stranded.length} request(s) were in flight in the dead worker; each got a WORKER_DEAD reply`);
      // Reject all pending operations
      for (const [, pending] of this.pendingSpawns) {
        pending.reject(new Error(`Worker exited with code ${e.code}`));
      }
      this.pendingSpawns.clear();
      for (const [, pending] of this.pendingKills) {
        pending.reject(new Error(`Worker exited with code ${e.code}`));
      }
      this.pendingKills.clear();
      this.settleChildSignals();
      // Only an unexpected exit is a death. A terminate() we issued during
      // shutdown must not trip the "the UI is gone" alarms, and a worker that
      // never came up has already failed its waitReady(); reporting it again
      // had WorkerPool replace a replacement that failed at boot, forever.
      if (!this.terminating && this.wasReady) {
        try { this.onDead?.(e.code, objectIds); } catch { /* observer error must not mask the exit */ }
      }
    };
  }

  /**
   * Wait for the worker to report ready. Rejects if it errors or exits first.
   */
  async waitReady(): Promise<void> {
    return this.readyPromise;
  }

  private failReady(err: Error): void {
    const reject = this.readyReject;
    this.readyResolve = undefined;
    this.readyReject = undefined;
    reject?.(err);
  }

  /**
   * Deliver a normal message to an object in this worker.
   */
  deliverMessage(message: AbjectMessage): void {
    if (this._dead) {
      log.warn(`DEAD WORKER: dropping ${message.header.type} ${message.routing.method ?? '?'} to=${message.routing.to.slice(0, 8)}`);
      // Fail requests FAST: without an error reply every caller sits out its
      // full request timeout (30s default), and a per-frame animation loop
      // against a dead worker turns that into a timeout storm.
      if (message.header.type === 'request') {
        try {
          this.bus.send(errorMessage(
            message,
            'WORKER_DEAD',
            `Worker hosting ${message.routing.to} has exited; the object is gone until a restart`,
          ));
        } catch { /* sender already gone */ }
      }
      return;
    }
    if (message.header.type === 'request') {
      const now = Date.now();
      // Age entries out on every insert, not only once the map is full:
      // gating the sweep on the cap left the TTL dead below it, so a reply
      // that came home worker-to-worker (never passing through here) kept
      // its tracking entry alive until 20k others had piled up behind it.
      // Insertion order is `at` order, so the walk stops at the first entry
      // still inside the window.
      for (const [id, entry] of this.inFlight) {
        if (now - entry.at <= WorkerBridge.IN_FLIGHT_TTL_MS) break;
        this.inFlight.delete(id);
      }
      // The cap stays as the backstop for a burst inside one TTL window.
      if (this.inFlight.size >= WorkerBridge.IN_FLIGHT_MAX) {
        const oldest = this.inFlight.keys().next().value;
        if (oldest !== undefined) this.inFlight.delete(oldest);
      }
      // Only the return address and correlation are needed on worker death.
      // Holding the whole request would pin its payload for up to ten minutes.
      this.inFlight.set(message.header.messageId, { header: message.header, routing: message.routing, at: now });
    }
    const msg: WorkerInboundMessage = {
      type: 'bus:deliver',
      message,
    };
    try {
      this.worker.postMessage(msg);
    } catch (err) {
      log.error(`Failed to deliver ${message.header.type} ${message.routing.method ?? '?'} to worker (to=${message.routing.to.slice(0,8)}):`, err);
    }
  }

  /**
   * Spawn an object inside this worker.
   */
  async spawnInWorker(objectId: AbjectId, constructorName: string, options?: {
    constructorArgs?: unknown;
    registryId?: AbjectId;
    parentId?: AbjectId;
    typeId?: TypeId;
  }): Promise<void> {
    // Nothing will answer a spawn posted into an exited worker. A shard whose
    // replacement failed stays dead, and WorkerRecovery's respawns land on it.
    if (this._dead) throw new Error(`Worker has exited; cannot spawn ${constructorName} ${objectId}`);
    return new Promise((resolve, reject) => {
      this.pendingSpawns.set(objectId, { resolve, reject });
      const msg: WorkerInboundMessage = {
        type: 'spawn',
        objectId,
        constructorName,
        constructorArgs: options?.constructorArgs,
        registryId: options?.registryId,
        parentId: options?.parentId,
        typeId: options?.typeId,
      };
      this.worker.postMessage(msg);
    });
  }

  /**
   * Kill an object inside this worker.
   */
  async killInWorker(objectId: AbjectId): Promise<void> {
    return new Promise((resolve, reject) => {
      this.pendingKills.set(objectId, { resolve, reject });
      const msg: WorkerInboundMessage = {
        type: 'kill',
        objectId,
      };
      this.worker.postMessage(msg);
    });
  }

  /**
   * Have this worker signal every child process it started
   * (runtime/child-processes.ts) and report which it reached. Shutdown calls
   * this first, so a teardown that later wedges or crashes still leaves no
   * process behind. Resolves with [] if the worker is gone or does not answer
   * within `timeoutMs`; this must never hold a shutdown up.
   */
  signalChildren(signal: NodeJS.Signals, timeoutMs: number): Promise<TrackedChild[]> {
    if (this._dead) return Promise.resolve([]);
    const requestId = this.nextChildSignalId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingChildSignals.delete(requestId);
        resolve([]);
      }, timeoutMs);
      this.pendingChildSignals.set(requestId, (children) => {
        clearTimeout(timer);
        resolve(children);
      });
      try {
        this.worker.postMessage({ type: 'children:signal', signal, requestId } as WorkerInboundMessage);
      } catch {
        this.pendingChildSignals.get(requestId)?.([]);
        this.pendingChildSignals.delete(requestId);
      }
    });
  }

  /** Answer every outstanding signalChildren with nothing (the worker is gone). */
  private settleChildSignals(): void {
    const waiting = [...this.pendingChildSignals.values()];
    this.pendingChildSignals.clear();
    for (const settle of waiting) settle([]);
  }

  /**
   * Send a direct MessagePort to this worker for peer-to-peer communication.
   * The port is transferred (not cloned) to the worker.
   */
  sendPeerPort(workerIndex: number, port: unknown): void {
    this.worker.postMessage(
      { type: 'peer:port', workerIndex, port } as WorkerInboundMessage,
      [port as unknown as Transferable],
    );
  }

  /**
   * Push a global-liveness fact to this worker: `objectId` exists (or no
   * longer exists) SOMEWHERE in the system — main thread, a dedicated
   * worker, or any pool worker. WorkerBus.isRegistered folds these in so
   * worker-hosted registries/sweepers see the same liveness the main bus
   * sees, instead of declaring everything non-local dead.
   */
  sendLiveness(objectId: AbjectId, alive: boolean): void {
    if (this._dead) return;
    try {
      this.worker.postMessage({ type: alive ? 'live:add' : 'live:remove', objectId } as WorkerInboundMessage);
    } catch { /* worker going down */ }
  }

  /** Copy a proxy route into this worker's bus. */
  sendProxyRoute(route: ProxyRoute): void {
    if (this._dead) return;
    try { this.worker.postMessage({ type: 'proxy:route', route } as WorkerInboundMessage); }
    catch { /* worker going down */ }
  }

  sendProxyUnroute(agreementId: string): void {
    if (this._dead) return;
    try { this.worker.postMessage({ type: 'proxy:unroute', agreementId } as WorkerInboundMessage); }
    catch { /* worker going down */ }
  }

  /**
   * A message the worker sent on to the main bus. A pool worker's own bus
   * already applied the proxy routes, so it is relayed without them; the
   * dedicated workers apply none and override this.
   */
  protected forwardToBus(message: AbjectMessage): void {
    this.bus.relayFromPoolWorker(message);
  }

  /**
   * Notify this worker that an object has been placed in a peer worker.
   */
  sendPeerPlace(objectId: AbjectId, workerIndex: number): void {
    if (this._dead) return;
    try { this.worker.postMessage({ type: 'peer:place', objectId, workerIndex } as WorkerInboundMessage); }
    catch { /* worker going down */ }
  }

  /** Tell this worker that a peer worker died: fail what it was waiting on there. */
  sendPeerDead(workerIndex: number): void {
    if (this._dead) return;
    try { this.worker.postMessage({ type: 'peer:dead', workerIndex } as WorkerInboundMessage); }
    catch { /* worker going down */ }
  }

  /**
   * Notify this worker that an object has been removed from a peer worker.
   */
  sendPeerRemove(objectId: AbjectId): void {
    if (this._dead) return;
    try { this.worker.postMessage({ type: 'peer:remove', objectId } as WorkerInboundMessage); }
    catch { /* worker going down */ }
  }

  /**
   * Terminate the worker.
   */
  terminate(): void {
    this.terminating = true;
    this.worker.terminate();
    this.hostedObjects.clear();
    // Release request headers and return addresses on deliberate shutdown.
    this.inFlight.clear();

    // Reject pending operations
    for (const [, pending] of this.pendingSpawns) {
      pending.reject(new Error('Worker terminated'));
    }
    this.pendingSpawns.clear();
    for (const [, pending] of this.pendingKills) {
      pending.reject(new Error('Worker terminated'));
    }
    this.pendingKills.clear();
    this.settleChildSignals();
  }

  /**
   * Handle messages from the worker.
   * Protected so DedicatedWorkerBridge can override to intercept custom message types.
   */
  protected handleWorkerMessage(event: { data: unknown }): void {
    const data = event.data as WorkerOutboundMessage;
    const { type } = data;

    switch (type) {
      case 'ready':
        if (this.readyResolve) {
          this.wasReady = true;
          this.readyResolve();
          this.readyResolve = undefined;
          this.readyReject = undefined;
        }
        break;

      case 'spawned': {
        const objectId = data.objectId!;
        this.hostedObjects.add(objectId);
        const pending = this.pendingSpawns.get(objectId);
        if (pending) {
          this.pendingSpawns.delete(objectId);
          pending.resolve();
        }
        break;
      }

      case 'stopped': {
        const objectId = data.objectId!;
        this.hostedObjects.delete(objectId);
        // Remove from the main bus's worker-routing table so the bus stops
        // forwarding to this worker and instead fails fast (RECIPIENT_NOT_FOUND)
        // for any later call. Without this, the bus only drops a worker object
        // on killInWorker — an object that stops/destroys itself (e.g. a widget
        // torn down with its window) would linger in workerObjects, and calls to
        // it would hang to the request timeout instead of rejecting instantly.
        this.bus.unregisterWorkerObject(objectId);
        const pending = this.pendingKills.get(objectId);
        if (pending) {
          this.pendingKills.delete(objectId);
          pending.resolve();
        }
        break;
      }

      case 'bus:registered': {
        // A worker-local object came onto the worker's bus (e.g. a widget
        // constructed by WidgetManager). Route its id to this bridge so
        // replies and sends from anywhere reach it.
        const objectId = data.objectId!;
        this.hostedObjects.add(objectId);
        // Set the route BEFORE marking the id worker-hosted on the main bus:
        // registerWorkerObject flushes messages parked for this id, and a
        // flush landing before the route exists takes the no-worker-bridge
        // path and drops the message.
        this.onLocalRegistered?.(objectId);
        this.bus.registerWorkerObject(objectId);
        break;
      }

      case 'bus:unregistered': {
        const objectId = data.objectId!;
        this.hostedObjects.delete(objectId);
        // Drop the route before the worker-hosted flag so an in-flight
        // message fails fast against a known-gone route instead of racing a
        // half-torn-down registration.
        this.onLocalUnregistered?.(objectId);
        this.bus.unregisterWorkerObject(objectId);
        break;
      }

      case 'children:signalled': {
        const settle = data.requestId !== undefined ? this.pendingChildSignals.get(data.requestId) : undefined;
        if (settle) {
          this.pendingChildSignals.delete(data.requestId!);
          settle(data.children ?? []);
        }
        break;
      }

      case 'worker:heap': {
        if (data.heap) {
          try { this.onHeapSample?.(data.heap); } catch { /* a watchdog must never break the bridge */ }
        }
        break;
      }

      case 'bus:send': {
        // Worker-side object wants to send a message — route through main bus
        const message = data.message!;
        if ((message.header.type === 'reply' || message.header.type === 'error') && message.header.correlationId) {
          this.inFlight.delete(message.header.correlationId);
        }
        this.forwardToBus(message);
        break;
      }

      case 'error': {
        const objectId = data.objectId;
        const errorMsg = data.error ?? 'Unknown worker error';
        log.error(`Worker error for ${objectId}:`, errorMsg);

        // Reject pending spawn if applicable
        if (objectId) {
          const pending = this.pendingSpawns.get(objectId);
          if (pending) {
            this.pendingSpawns.delete(objectId);
            pending.reject(new Error(errorMsg));
          }
        }
        break;
      }

      default:
        log.warn(`Unknown message type from worker: ${type}`);
    }
  }
}
