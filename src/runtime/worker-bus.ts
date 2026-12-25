/**
 * Worker-side message bus.
 *
 * Implements MessageBusLike and runs inside a Web Worker.
 * Local messages are delivered to the mailbox; cross-worker messages
 * are forwarded to the main thread via postMessage().
 * All messages (including replies) flow through the mailbox.
 */

import { AbjectMessage, AbjectId } from '../core/types.js';
import { Mailbox } from './mailbox.js';
import type { MessageBusLike } from './message-bus.js';
import { resetSequence, error as createError } from '../core/message.js';
import { Log } from '../core/timed-log.js';
import { ProxyRouteTable, type ProxyRoute } from './proxy-routes.js';

const log = new Log('WorkerBus');

/** Function for posting messages back to the main thread. */
export type PostToMainFn = (data: unknown) => void;

/** Message types sent between peer workers via direct MessagePort channels. */
export interface PeerMessage {
  type: 'peer:msg';
  message: AbjectMessage;
}

export class WorkerBus implements MessageBusLike {
  private mailboxes: Map<AbjectId, Mailbox> = new Map();
  private postToMain: PostToMainFn;
  private removals = 0;
  get removalVersion(): number { return this.removals; }

  /** Direct MessagePort channels to peer workers, keyed by worker index. */
  private peerPorts: Map<number, MessagePort> = new Map();
  /** Maps remote object IDs to the peer worker index that hosts them. */
  private peerObjects: Map<AbjectId, number> = new Map();
  /**
   * Global liveness view pushed from the main thread (live:add/live:remove):
   * every id registered anywhere in the system — main, dedicated workers,
   * other pool workers. Lets worker-hosted registries and sweepers answer
   * isRegistered() with the same truth the main bus has.
   */
  private globalObjects: Set<AbjectId> = new Set();
  /**
   * The main bus's proxy routes, copied here (proxy:route / proxy:unroute)
   * so a negotiated connection holds for traffic that never leaves this
   * worker or goes straight to a peer worker.
   */
  private proxyRoutes = new ProxyRouteTable();
  /**
   * Requests sent straight to a peer worker and not yet answered. When main
   * reports that peer dead, each gets a WORKER_DEAD reply here, in the
   * sender's own worker; nothing else would ever answer them.
   */
  private peerInFlight = new Map<string, Pick<AbjectMessage, 'header' | 'routing'> & { workerIndex: number; at: number }>();
  private static readonly PEER_IN_FLIGHT_MAX = 20_000;
  /**
   * How long an unanswered peer request stays worth remembering. Past this
   * the caller's own request timeout has long since fired, so the WORKER_DEAD
   * reply this entry exists to produce would go to nobody: the tracking entry can be discarded.
   */
  private static readonly PEER_IN_FLIGHT_TTL_MS = 10 * 60 * 1000;

  /**
   * Invoked after an object unregisters from this bus, however it got there —
   * a kill from main, or the far more common case of an object stopping
   * itself (a widget torn down with its window, a Supervisor restart). The
   * worker entry point hooks this to release its spawn-map reference; without
   * it a self-stopped object is unreachable but still retained.
   */
  onUnregistered?: (objectId: AbjectId) => void;

  constructor(postToMain?: PostToMainFn) {
    this.postToMain = postToMain ?? ((data: unknown) => self.postMessage(data));
  }

  /**
   * Register an object with this worker bus. Creates a local mailbox.
   */
  register(objectId: AbjectId): Mailbox {
    if (this.mailboxes.has(objectId)) {
      throw new Error(`Object ${objectId} already registered`);
    }
    const mailbox = new Mailbox();
    this.mailboxes.set(objectId, mailbox);
    // Announce to the main thread so the main bus routes messages for this
    // id to our bridge. Factory-spawned objects are announced by the spawn
    // protocol too (idempotent), but objects constructed LOCALLY by another
    // worker object — e.g. every window/widget WidgetManager news up — are
    // only visible through this announcement. Without it, anything outside
    // this worker that replies or sends to them hits UNDELIVERABLE.
    this.postToMain({ type: 'bus:registered', objectId });
    return mailbox;
  }

  /**
   * Unregister an object from this worker bus.
   */
  unregister(objectId: AbjectId): void {
    const mailbox = this.mailboxes.get(objectId);
    if (mailbox) {
      mailbox.close();
    }
    if (this.mailboxes.delete(objectId)) this.removals++;
    resetSequence(objectId);
    this.postToMain({ type: 'bus:unregistered', objectId });
    try { this.onUnregistered?.(objectId); } catch { /* an observer must not break teardown */ }
  }

  /**
   * Add a direct MessagePort channel to a peer worker.
   */
  addPeerPort(workerIndex: number, port: MessagePort): void {
    this.peerPorts.set(workerIndex, port);
    port.onmessage = (event: MessageEvent<PeerMessage>) => {
      const { message } = event.data;
      this.deliverFromPeer(message);
    };
    port.start?.();
  }

  /**
   * Record that an object lives in a specific peer worker.
   */
  addPeerObject(objectId: AbjectId, workerIndex: number): void {
    this.peerObjects.set(objectId, workerIndex);
  }

  /**
   * Remove a peer object placement record.
   */
  removePeerObject(objectId: AbjectId): void {
    if (this.peerObjects.delete(objectId)) this.removals++;
  }

  /** Record a global-liveness fact pushed from the main thread. */
  addGlobalObject(objectId: AbjectId): void {
    this.globalObjects.add(objectId);
  }

  removeGlobalObject(objectId: AbjectId): void {
    if (this.globalObjects.delete(objectId)) this.removals++;
  }

  /**
   * Send a message. Three-tier routing:
   * 1. Local mailbox
   * 2. Known peer worker via direct MessagePort
   * 3. Main thread fallback
   */
  send(message: AbjectMessage): void {
    if (this.proxyRoutes.size > 0) {
      const routed = this.proxyRoutes.apply(message);
      message = routed.message;
      if (routed.report) this.send(routed.report);
    }
    const recipient = message.routing.to;

    // 1. Local delivery via mailbox
    const mailbox = this.mailboxes.get(recipient);
    if (mailbox) {
      mailbox.send(message);
      return;
    }

    // 2. Direct peer delivery
    const peerIdx = this.peerObjects.get(recipient);
    if (peerIdx !== undefined) {
      const port = this.peerPorts.get(peerIdx);
      if (port) {
        if (message.header.type === 'request') {
          const now = Date.now();
          this.sweepPeerInFlight(now);
          if (this.peerInFlight.size >= WorkerBus.PEER_IN_FLIGHT_MAX) {
            const oldest = this.peerInFlight.keys().next().value;
            if (oldest !== undefined) this.peerInFlight.delete(oldest);
          }
          // A failed peer needs a correlated error, never the request payload.
          this.peerInFlight.set(message.header.messageId, {
            header: message.header, routing: message.routing, workerIndex: peerIdx, at: now,
          });
        }
        const peerMsg: PeerMessage = { type: 'peer:msg', message };
        port.postMessage(peerMsg);
        return;
      }
    }

    // 3. Main thread fallback
    this.postToMain({ type: 'bus:send', message });
  }

  setProxyRoute(route: ProxyRoute): void {
    this.proxyRoutes.set(route);
  }

  removeProxyRoute(agreementId: string): void {
    this.proxyRoutes.remove(agreementId);
  }

  /**
   * Check if an object is registered locally in this worker.
   */
  isRegistered(objectId: AbjectId): boolean {
    return this.mailboxes.has(objectId)
      || this.peerObjects.has(objectId)
      || this.globalObjects.has(objectId);
  }

  /**
   * Deliver a message from the main thread into a local object's mailbox.
   */
  deliverFromMain(message: AbjectMessage): void {
    // A request we sent straight to a peer can still be answered through
    // main — whenever the peer does not know where WE live, its reply takes
    // the main-thread fallback. Clearing here as well as on the direct path
    // is what keeps peerInFlight from retaining a tracking entry per request
    // for the life of the worker.
    this.clearPeerInFlight(message);
    const recipient = message.routing.to;
    const mailbox = this.mailboxes.get(recipient);
    if (!mailbox) {
      log.warn(`Cannot deliver to ${recipient}: not registered locally`);
      this.failIfRequest(message);
      return;
    }
    mailbox.send(message);
  }

  /**
   * Deliver a message from a peer worker via direct MessagePort.
   */
  deliverFromPeer(message: AbjectMessage): void {
    this.clearPeerInFlight(message);
    const recipient = message.routing.to;
    const mailbox = this.mailboxes.get(recipient);
    if (!mailbox) {
      log.warn(`Cannot deliver peer message to ${recipient}: not registered locally`);
      this.failIfRequest(message);
      return;
    }
    mailbox.send(message);
  }

  /**
   * An answer arrived: the request it answers is no longer in flight,
   * whichever path it came home by.
   */
  private clearPeerInFlight(message: AbjectMessage): void {
    if (message.header.type !== 'reply' && message.header.type !== 'error') return;
    if (!message.header.correlationId) return;
    this.peerInFlight.delete(message.header.correlationId);
  }

  /**
   * Drop entries past the TTL. Insertion order is `at` order — ids are
   * unique per message, so nothing is ever re-inserted and moved to the
   * back — which means the walk can stop at the first entry still inside
   * the window, making this O(1) amortised per send.
   */
  private sweepPeerInFlight(now: number): void {
    for (const [id, entry] of this.peerInFlight) {
      if (now - entry.at <= WorkerBus.PEER_IN_FLIGHT_TTL_MS) break;
      this.peerInFlight.delete(id);
    }
  }

  /**
   * A peer worker died. Its port is useless, its placements are stale, and
   * every request we sent it is unanswerable: reply to each with an error so
   * the local caller fails now instead of at its timeout.
   */
  failPeer(workerIndex: number): void {
    this.peerPorts.delete(workerIndex);
    for (const [id, idx] of this.peerObjects) {
      if (idx === workerIndex) this.removePeerObject(id);
    }
    let failed = 0;
    for (const [id, entry] of this.peerInFlight) {
      if (entry.workerIndex !== workerIndex) continue;
      this.peerInFlight.delete(id);
      const reply = createError(entry, 'WORKER_DEAD',
        `Worker hosting ${entry.routing.to} exited before answering; the object is gone until it is rebuilt`);
      const mailbox = this.mailboxes.get(entry.routing.from);
      if (mailbox) { mailbox.send(reply); failed++; }
    }
    if (failed > 0) log.warn(`peer worker ${workerIndex} died with ${failed} of our request(s) in flight; each got a WORKER_DEAD reply`);
  }

  /**
   * When a request lands on an object this worker doesn't have (it was
   * destroyed, or routing is stale), send a correlated RECIPIENT_NOT_FOUND
   * error reply back to the sender so its request() rejects instantly instead
   * of waiting out the full timeout. Mirrors the main bus's fail-fast for
   * unregistered local recipients. Non-requests (events) are simply dropped.
   */
  private failIfRequest(message: AbjectMessage): void {
    if (message.header.type !== 'request') return;
    const reply = createError(
      message,
      'RECIPIENT_NOT_FOUND',
      `Recipient ${message.routing.to} is not registered (worker)`,
    );
    this.send(reply);
  }
}
