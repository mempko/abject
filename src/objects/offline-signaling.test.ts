/**
 * ABJECTS_OFFLINE (#19) for signaling: PeerRegistry and RemoteUIAccess make
 * no signaling connection. The signaling server is a `ws` server on 127.0.0.1
 * that counts connections, so nothing reaches the public one; each offline
 * case has a control showing the same setup does connect without the switch.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer, type WebSocket } from 'ws';
import { Abject, type MessageHandlerFn } from '../core/abject.js';
import { MessageBus } from '../runtime/message-bus.js';
import { request } from '../core/message.js';
import type { AbjectId, InterfaceId } from '../core/types.js';
import { Registry } from './registry.js';
import { PeerRegistry } from './peer-registry.js';
import { RemoteUIAccess } from './remote-ui-access.js';

class Endpoint extends Abject {
  constructor(name: string) {
    super({ manifest: { name, version: '1', description: 'Offline fixture',
      interface: { id: `fixture:${name}` as InterfaceId, name, description: 'fixture', methods: [] } } });
  }

  public override on(method: string, fn: MessageHandlerFn): void { super.on(method, fn); }
  call<T = any>(to: AbjectId, method: string, payload: unknown = {}): Promise<T> { return this.request<T>(request(this.id, to, method, payload), 3000); }
}

/** A signaling server that only counts the connections made to it. */
async function signaling() {
  const sockets = new Set<WebSocket>();
  const counter = { connections: 0 };
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => wss.once('listening', () => resolve()));
  wss.on('connection', (ws) => {
    counter.connections++;
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
  });
  const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}`;
  const close = () => new Promise<void>(resolve => {
    for (const ws of sockets) ws.terminate();
    wss.close(() => resolve());
  });
  return { url, counter, close };
}

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

async function until(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!(await done())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting until ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
}

const settle = (ms: number) => new Promise(r => setTimeout(r, ms));

test('control: without ABJECTS_OFFLINE a pinned signaling server is allowed', async () => {
  await withEnv({ ABJECTS_OFFLINE: undefined, ABJECTS_SIGNALING_URLS: 'ws://127.0.0.1:1' }, async () => {
    const reg = new PeerRegistry() as any;
    assert.deepEqual(reg.signalingPolicy(), { fixed: true, pinned: true, urls: ['ws://127.0.0.1:1'] });
    assert.equal(reg.signalingAllowed('ws://127.0.0.1:1'), true);
  });
});

test('ABJECTS_OFFLINE=1: PeerRegistry pins signaling empty and connects to nothing', async () => {
  const server = await signaling();
  try {
    await withEnv({ ABJECTS_OFFLINE: '1', ABJECTS_SIGNALING_URLS: server.url }, async () => {
      const reg = new PeerRegistry() as any;
      assert.deepEqual(reg.signalingPolicy(), { fixed: true, pinned: true, urls: [] });
      // Explicit connects, the pinned server and the public default are all refused.
      for (const url of [server.url, 'wss://signal.abject.world']) {
        assert.equal(await reg.connectSignalingImpl(url), false, url);
      }
      // The boot-time reconnect dials nothing (and adds no public default).
      reg.storageId = 'storage';
      await reg.loadAndReconnectSignaling();
      assert.equal(reg.signalingClients.size, 0);
      assert.equal((await reg.setFixedSignalingImpl(false)).success, false, 'cannot be unfixed at runtime');
      await settle(200);
      assert.equal(server.counter.connections, 0);
    });
  } finally {
    await server.close();
  }
});

/** RemoteUIAccess on a real bus, with remote access stored as enabled. */
async function remoteWorld() {
  const bus = new MessageBus();
  const registry = new Registry();
  const objects: Abject[] = [];
  const stop = async () => {
    for (const o of objects.reverse()) { try { await o.stop(); } catch { /* already stopped */ } }
    try { await registry.stop(); } catch { /* not started */ }
  };
  try {
    await registry.init(bus);
    const add = async <T extends Abject>(o: T): Promise<T> => {
      o.setRegistryHint(registry.id); await o.init(bus); registry.registerObject(o.id, o.manifest); objects.push(o); return o;
    };
    const store = new Map<string, unknown>([['remote-ui:enabled', 'true']]);
    const storage = await add(new Endpoint('Storage'));
    storage.on('get', (msg: any) => store.get(msg.payload.key) ?? null);
    storage.on('set', (msg: any) => { store.set(msg.payload.key, msg.payload.value); return true; });
    const remote = await add(new RemoteUIAccess());
    const person = await add(new Endpoint('Person'));
    const status = () => person.call<{ enabled: boolean }>(remote.id, 'getStatus');
    return { remote: remote as any, status, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

test('control: without ABJECTS_OFFLINE, enabled remote UI connects to signaling at start', async () => {
  const server = await signaling();
  try {
    await withEnv({ ABJECTS_OFFLINE: undefined, ABJECTS_SIGNALING_URLS: undefined, REMOTE_UI_SIGNALING_URL: server.url }, async () => {
      const w = await remoteWorld();
      try {
        await until('remote UI connects to signaling', () => server.counter.connections === 1);
      } finally {
        await w.stop();
      }
    });
  } finally {
    await server.close();
  }
});

test('ABJECTS_OFFLINE=1: enabled remote UI stays enabled but makes no signaling connection', async () => {
  const server = await signaling();
  try {
    await withEnv({ ABJECTS_OFFLINE: '1', ABJECTS_SIGNALING_URLS: undefined, REMOTE_UI_SIGNALING_URL: server.url }, async () => {
      const w = await remoteWorld();
      try {
        assert.equal((await w.status()).enabled, true, 'the stored setting is kept');
        await settle(300);
        assert.equal(w.remote.signalingClient, undefined);
        assert.equal(w.remote.signalingWatchdog, undefined);
        assert.equal(server.counter.connections, 0);
      } finally {
        await w.stop();
      }
    });
  } finally {
    await server.close();
  }
});
