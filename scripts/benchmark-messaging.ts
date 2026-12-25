/** Run with node --import tsx scripts/benchmark-messaging.ts. No backend or data directory needed. */
import assert from 'node:assert/strict';
import { SimpleAbject } from '../src/core/abject.js';
import { event, request } from '../src/core/message.js';
import { WireDecoder, WireEncoder } from '../src/network/wire-codec.js';
import { Registry } from '../src/objects/registry.js';
import { MessageBus } from '../src/runtime/message-bus.js';
import { WorkerBridge } from '../src/runtime/worker-bridge.js';
import { WorkerBus } from '../src/runtime/worker-bus.js';

class Caller extends SimpleAbject {
  constructor() { super('Caller', '', {}); }
  call(to: string, method: string, payload: unknown) {
    return this.request(request(this.id, to, method, payload));
  }
  find(name: string) { return this.discoverDep(name); }
}

async function measure(name: string, count: number, run: () => void | Promise<void>) {
  await run();
  const samples: number[] = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    await run();
    samples.push((performance.now() - start) * 1000 / count);
  }
  const median = samples.sort((a, b) => a - b)[2];
  console.log(`${name.padEnd(36)} ${median.toFixed(3).padStart(9)} µs/op`);
}

const bus = new MessageBus();
const caller = new Caller();
const registry = new Registry();
await caller.init(bus, undefined, registry.id);
await registry.init(bus, caller.id);
const echo = new SimpleAbject('Echo', '', { echo: msg => msg.payload });
await echo.init(bus);

const mailbox = bus.register('mailbox');
const msg = event(caller.id, 'mailbox', 'tick', 1);
function deliverBurst() {
  for (let i = 0; i < 1000; i++) {
    for (let j = 0; j < 1000; j++) bus.send(msg);
    for (let j = 0; j < 1000; j++) mailbox.tryReceive();
  }
  assert.equal(mailbox.droppedFull, 0);
  assert.equal(mailbox.size, 0);
}
await measure('Bus send + dequeue (bursts of 1000)', 1_000_000, deliverBurst);
bus.setProxyRoute({ agreementId: 'link', sourceId: caller.id, targetId: echo.id, proxyId: 'proxy' });
await measure('Same burst with unrelated route', 1_000_000, deliverBurst);
bus.removeProxyRoute('link');

await measure('Local echo round trip', 30_000, async () => {
  for (let i = 0; i < 30_000; i++) assert.equal(await caller.call(echo.id, 'echo', i), i);
});

for (let i = 0; i < 1000; i++) {
  const id = 'service-' + i;
  bus.register(id);
  await caller.call(registry.id, 'register', { objectId: id, manifest: { ...echo.manifest, name: id } });
}
await measure('Local lookup in 1000 entries', 3000, async () => {
  for (let i = 0; i < 3000; i++) {
    const objectId = 'service-' + (i % 1000);
    const result = await caller.call(registry.id, 'lookup', { objectId }) as { id: string };
    assert.equal(result.id, objectId);
  }
});
await Promise.all([caller.stop(), echo.stop(), registry.stop()]);
bus.stop();

await measure('Register + unregister (2000 ids)', 2000, () => {
  const churn = new MessageBus();
  for (let i = 0; i < 2000; i++) {
    const id = 'ephemeral-' + i;
    churn.register(id);
    churn.unregister(id);
  }
  churn.stop();
});

// Exercise structured cloning in both directions on a real MessageChannel.
const left = new WorkerBus(() => {});
const right = new WorkerBus(() => {});
const { port1, port2 } = new MessageChannel();
left.addPeerPort(1, port1);
right.addPeerPort(0, port2);
const client = new Caller();
const remote = new Registry();
left.addPeerObject(remote.id, 1);
right.addPeerObject(client.id, 0);
try {
  await client.init(left, undefined, remote.id);
  await remote.init(right, client.id);
  await client.call(remote.id, 'register', { objectId: remote.id, manifest: remote.manifest });
  await measure('Registry discovery over MessagePort', 1000, async () => {
    for (let i = 0; i < 1000; i++) assert.equal(await client.find('Registry'), remote.id);
  });
} finally {
  port1.close();
  port2.close();
  await Promise.all([client.stop(), remote.stop()]);
}

const encoder = new WireEncoder();
const decoder = new WireDecoder();
const draw = Array.from({ length: 256 }, (_, i) => ({
  type: 'fillRect', x: i + 0.5, y: i / 3, width: 10.25, height: 11.5, color: '#aabbcc',
}));
await measure('Wire round trip (256 rectangles)', 1000, () => {
  for (let i = 0; i < 1000; i++) {
    const result = decoder.decodeFrame(encoder.encodeFrame(draw, false)) as typeof draw;
    assert.equal(result[255].x, draw[255].x);
  }
});
await measure('Wire round trip (changing text)', 30_000, () => {
  for (let i = 0; i < 30_000; i++) {
    const text = 'Progress 更新 ' + i;
    const result = decoder.decodeFrame(encoder.encodeFrame({ text }, false)) as { text: string };
    assert.equal(result.text, text);
  }
});

// Measure only the request bookkeeping. The stand-in transport consumes the
// payload immediately and never replies. The real receiver's memory is separate.
if (global.gc) {
  const buffers = () => {
    global.gc!();
    global.gc!();
    return process.memoryUsage().arrayBuffers;
  };
  const tracking = new MessageBus();
  const sender = new Caller();
  await sender.init(tracking);
  const bridge = new WorkerBridge({
    postMessage() {}, terminate() {}, onmessage: null, onerror: null, onexit: null,
  }, tracking);
  tracking.registerDedicatedBridge('worker', bridge);
  // Return from this function before GC so the benchmark's own stack
  // cannot hold a reference to the last buffer.
  function sendAll() {
    for (let i = 0; i < 128; i++) {
      void sender.call('worker', 'work', new Uint8Array(512 * 1024)).catch(() => {});
    }
  }
  const start = buffers();
  sendAll();
  const retained = (buffers() - start) / (1024 * 1024);
  console.log(`Pending requests (64 MiB sent)       ${retained.toFixed(2).padStart(9)} MiB retained`);
  await sender.stop();
  bridge.terminate();
  tracking.stop();
}
