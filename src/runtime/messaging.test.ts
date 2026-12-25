import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SimpleAbject } from '../core/abject.js';
import { event, reply, request } from '../core/message.js';
import type { AbjectMessage } from '../core/types.js';
import { Mailbox } from './mailbox.js';
import { MessageBus } from './message-bus.js';
import { WorkerBridge, type WorkerLike } from './worker-bridge.js';
import { WorkerBus } from './worker-bus.js';

test('a continuously busy mailbox preserves order, capacity and snapshots across compactions', async () => {
  const box = new Mailbox(128);
  const tick = (i: number) => event('from', 'to', 'tick', i);
  for (let i = 0; i < 128; i++) box.send(tick(i));
  for (let i = 0; i < 1000; i++) {
    assert.equal(box.peek()?.payload, i);
    assert.equal(box.tryReceive()?.payload, i);
    assert.equal(box.size, 127);
    box.send(tick(i + 128));
    assert.ok(box.isFull);
  }
  box.send(tick(-1));
  assert.equal(box.droppedFull, 1);
  assert.equal((await box.receive()).payload, 1000);
  assert.equal((await box.receiveTimeout(100))?.payload, 1001);
  const snapshot = box.drain();
  assert.deepEqual(snapshot.map(m => m.payload), Array.from({ length: 126 }, (_, i) => i + 1002));
  assert.deepEqual(box.clear(), snapshot);
  assert.ok(box.isEmpty);
  assert.equal(box.tryReceive(), undefined);
  const first = box.receive();
  const next = box.receiveTimeout(100);
  box.send(tick(7));
  assert.equal((await first).payload, 7);
  box.close();
  assert.equal(await next, undefined);
  await assert.rejects(box.receive(), /closed/);
  assert.equal(box.waiterCount, 0);
});

class Caller extends SimpleAbject {
  constructor() { super('Caller', '', {}); }
  call(message: AbjectMessage, timeoutMs?: number) { return this.request(message, timeoutMs); }
}

test('progress refreshes only the matching pending request and preserves timeout diagnostics', async () => {
  // Node's mock timer refresh() is a no-op. Use the real clock and wait
  // for the unrefreshed request to expire as the signal to send the reply.
  const bus = new MessageBus();
  const caller = new Caller();
  await caller.init(bus);
  const target = bus.register('service');
  const a = request(caller.id, 'service', 'work', { taskId: 'a' });
  const b = request(caller.id, 'service', 'work', { taskId: 'b' });
  const kept = caller.call(a, 100);
  const expired = assert.rejects(caller.call(b, 100), /Request timeout after 100ms: Caller.*service work/);
  await new Promise(resolve => setTimeout(resolve, 60));
  bus.send(event('service', caller.id, 'progress', {}));
  bus.send(event('service', caller.id, 'progress', { taskId: 'a' }));
  // A ping through the same mailbox is a barrier for both progress messages.
  await caller.call(request(caller.id, caller.id, 'ping', {}));
  await expired;
  bus.send(reply(target.tryReceive()!, 'ok'));
  assert.equal(await kept, 'ok');
  await assert.rejects(caller.call(event(caller.id, 'service', 'bad', {})), /Must be a request/);
  await caller.stop();
  await assert.rejects(caller.call(a), /Object stopped/);
  bus.stop();
});

test('a worker exit answers only unanswered requests with a correlated error', () => {
  const bus = new MessageBus();
  const inbox = bus.register('caller');
  const worker: WorkerLike = {
    onmessage: null, onerror: null, onexit: null, postMessage() {}, terminate() {},
  };
  const bridge = new WorkerBridge(worker, bus);
  worker.onmessage!({ data: { type: 'ready' } });
  bus.registerDedicatedBridge('target', bridge);
  const complete = request('caller', 'target', 'completed', null);
  const pending = request('caller', 'target', 'work', new Uint8Array(1000));
  bus.send(complete);
  bus.send(pending);
  worker.onmessage!({ data: { type: 'bus:send', message: reply(complete, 1) } });
  worker.onexit!({ code: 1 });
  assert.equal(inbox.tryReceive()?.payload, 1);
  const failure = inbox.tryReceive()!;
  assert.equal(failure.header.correlationId, pending.header.messageId);
  assert.deepEqual(failure.routing, { from: 'target', to: 'caller', method: 'work' });
  assert.equal((failure.payload as { code: string }).code, 'WORKER_DEAD');
  assert.ok(inbox.isEmpty);
  bus.stop();
});

test('direct peer requests can settle through main before the peer dies', t => {
  const bus = new WorkerBus(() => {});
  const inbox = bus.register('caller');
  const { port1, port2 } = new MessageChannel();
  t.after(() => { port1.close(); port2.close(); });
  bus.addPeerPort(1, port1);
  bus.addPeerObject('target', 1);
  const complete = request('caller', 'target', 'completed', null);
  const pending = request('caller', 'target', 'work', null);
  bus.send(complete);
  bus.send(pending);
  bus.deliverFromMain(reply(complete, 2));
  bus.failPeer(1);
  assert.equal(inbox.tryReceive()?.payload, 2);
  const failure = inbox.tryReceive()!;
  assert.equal(failure.header.correlationId, pending.header.messageId);
  assert.equal((failure.payload as { code: string }).code, 'WORKER_DEAD');
  assert.ok(inbox.isEmpty);
});

test('proxy routes match whole ids in both directions and report only the active proxy’s answers', () => {
  const bus = new MessageBus();
  const caller = bus.register('a');
  const target = bus.register('b->c');
  const other = bus.register('c');
  const proxy = bus.register('proxy');
  const monitor = bus.register('monitor');
  const route = { sourceId: 'a', targetId: 'b->c', proxyId: 'proxy', healthMonitorId: 'monitor' };
  bus.setProxyRoute({ ...route, agreementId: 'old' });
  bus.setProxyRoute({ ...route, agreementId: 'active' });
  bus.removeProxyRoute('old');

  bus.send(event('a->b', 'c', 'unchanged', {}));
  assert.equal(other.tryReceive()?.routing.method, 'unchanged');
  bus.send(event('b->c', 'a', 'reverse', {}));
  assert.equal(proxy.tryReceive()?.routing.method, 'reverse');
  const call = request('a', 'b->c', 'work', {}, { negotiationId: 'active' });
  bus.send(call);
  const redirected = proxy.tryReceive()!;
  assert.equal(redirected.protocol.negotiationId, 'active');
  assert.equal(call.routing.to, 'b->c');
  bus.send(reply(redirected, 'answer'));
  assert.equal(caller.tryReceive()?.header.correlationId, call.header.messageId);
  assert.deepEqual(monitor.tryReceive()?.payload, { agreementId: 'active' });
  bus.removeProxyRoute('active');
  bus.send(call);
  assert.equal(target.tryReceive(), call);
  bus.stop();
});
