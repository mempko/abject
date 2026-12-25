import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SimpleAbject } from '../core/abject.js';
import { request } from '../core/message.js';
import { MessageBus, type MessageBusLike } from '../runtime/message-bus.js';
import { WorkerBus } from '../runtime/worker-bus.js';
import { Registry } from './registry.js';

class Client extends SimpleAbject {
  constructor() { super('Client', '', {}); }
  call(method: string, payload: unknown) {
    return this.request(request(this.id, this.getRegistryId()!, method, payload));
  }
  find(name: string) { return this.discoverDep(name); }
}

async function setup(bus: MessageBusLike) {
  const registry = new Registry();
  const client = new Client();
  await client.init(bus, undefined, registry.id);
  await registry.init(bus, client.id);
  const register = (objectId: string) => client.call('register', { objectId, manifest: client.manifest, name: objectId });
  return { client, register, stop: () => Promise.all([registry.stop(), client.stop()]) };
}

test('repeat queries avoid liveness scans until a registration changes or a route goes away', async t => {
  const bus = new MessageBus();
  const { client, register, stop } = await setup(bus);
  t.after(async () => { await stop(); bus.stop(); });
  const checks = t.mock.method(bus, 'isRegistered');
  bus.register('local');
  bus.registerWorkerObject('worker');
  await register('local');
  await register('worker');
  assert.equal(await client.find('local'), 'local');
  const calls = checks.mock.callCount();
  assert.ok(calls >= 2);
  assert.equal(await client.find('worker'), 'worker');
  const full = await client.call('lookup', { objectId: 'local' }) as { manifest: unknown };
  assert.deepEqual(full.manifest, client.manifest);
  assert.equal(checks.mock.callCount(), calls);

  bus.unregisterWorkerObject('worker');
  assert.equal(await client.find('worker'), null);
  bus.unregister('local');
  assert.equal(await client.call('lookup', { objectId: 'local' }), null);
  await register('already-gone');
  assert.equal(await client.find('already-gone'), null);
});

test('worker registry rechecks liveness after peer loss and global removal', async t => {
  const bus = new WorkerBus(() => {});
  const { client, register, stop } = await setup(bus);
  t.after(async () => { await stop(); });
  bus.addPeerObject('peer', 1);
  bus.addGlobalObject('global');
  await register('peer');
  await register('global');
  assert.equal(await client.find('peer'), 'peer');
  bus.failPeer(1);
  assert.equal(await client.find('peer'), null);
  assert.equal(await client.find('global'), 'global');
  bus.removeGlobalObject('global');
  assert.equal(await client.find('global'), null);
});
