import test from 'node:test';
import assert from 'node:assert/strict';
import { Abject } from '../core/abject.js';
import { request } from '../core/message.js';
import type { AbjectId } from '../core/types.js';
import { MessageBus } from '../runtime/message-bus.js';
import { Registry } from './registry.js';
import { ChatManager, ACP_TITLE_PREFIX, acpTitle } from './chat-manager.js';
import { TurnTracker } from './chat-turns.js';

test('a plain turn ends once, with its own reply', () => {
  const turns = new TurnTracker();
  turns.begin('t1', 'm1');
  assert.equal(turns.currentTurnId, 't1');
  assert.deepEqual(turns.finishTurn({ outcome: 'completed', text: 'hello' }),
    { turnId: 't1', outcome: 'completed', text: 'hello', userMessageId: 'm1' });
  assert.equal(turns.finishTurn({ outcome: 'completed', text: 'again' }), undefined);
});

test('a failed plain turn carries its error', () => {
  const turns = new TurnTracker();
  turns.begin('t1');
  assert.deepEqual(turns.finishTurn({ outcome: 'failed', text: '', error: 'model down' }),
    { turnId: 't1', outcome: 'failed', text: '', error: 'model down' });
});

test('a turn that started a goal ends when the goal does, not when the loop finishes', () => {
  const turns = new TurnTracker();
  turns.begin('t1', 'm1');
  turns.bindGoal('g1');
  assert.equal(turns.finishTurn({ outcome: 'completed', text: 'Working on it' }), undefined);
  assert.deepEqual(turns.goalEnded('g1', { outcome: 'completed', text: 'the answer' }),
    [{ turnId: 't1', outcome: 'completed', text: 'the answer', goalId: 'g1', userMessageId: 'm1' }]);
  assert.deepEqual(turns.goalEnded('g1', { outcome: 'completed', text: 'the answer' }), []);
});

test('a stopped goal ends its turn as cancelled', () => {
  const turns = new TurnTracker();
  turns.begin('t1');
  turns.bindGoal('g1');
  turns.finishTurn({ outcome: 'completed', text: '' });
  const [end] = turns.goalEnded('g1', { outcome: 'cancelled', text: '' });
  assert.equal(end.outcome, 'cancelled');
  assert.equal(end.turnId, 't1');
});

test('a goal that ends while its turn still runs is announced when the turn finishes', () => {
  const turns = new TurnTracker();
  turns.begin('t1');
  turns.bindGoal('g1');
  assert.deepEqual(turns.goalEnded('g1', { outcome: 'failed', text: '', error: 'boom' }), []);
  assert.deepEqual(turns.finishTurn({ outcome: 'completed', text: 'Working on it' }),
    { turnId: 't1', outcome: 'failed', text: '', error: 'boom', goalId: 'g1' });
});

test('every turn routed to the same goal ends with it', () => {
  const turns = new TurnTracker();
  turns.begin('t1');
  turns.bindGoal('g1');
  turns.finishTurn({ outcome: 'completed', text: '' });
  turns.begin('t2');
  turns.bindGoal('g1');
  turns.finishTurn({ outcome: 'completed', text: '' });
  assert.deepEqual(turns.goalEnded('g1', { outcome: 'completed', text: 'done' }).map(e => e.turnId), ['t1', 't2']);
});

test('acpTitle marks a title once', () => {
  assert.equal(acpTitle(), `${ACP_TITLE_PREFIX}New chat`);
  assert.equal(acpTitle('  Fix the tests '), '[ACP] Fix the tests');
  assert.equal(acpTitle('[ACP] Fix the tests'), '[ACP] Fix the tests');
});

/** Minimal bus peer that can call and be called. */
class Endpoint extends Abject {
  constructor(name: string) {
    super({ manifest: { name, version: '1', description: 'turn test fixture',
      interface: { id: `fixture:${name}`, name, description: 'fixture', methods: [] } } });
  }
  call(to: AbjectId, method: string, payload: unknown = {}): Promise<any> {
    return this.request(request(this.id, to, method, payload), 5000);
  }
}

class Store extends Endpoint {
  values = new Map<string, unknown>();
  constructor(name: string) {
    super(name);
    const key = (p: any) => `${p.name ?? ''}:${p.key}`;
    this.on('set', m => { const p = m.payload as any; this.values.set(key(p), structuredClone(p.value)); return true; });
    this.on('get', m => structuredClone(this.values.get(key(m.payload)) ?? null));
    this.on('delete', m => { this.values.delete(key(m.payload)); return true; });
  }
}

class Factory extends Endpoint {
  constructor() {
    super('Factory');
    this.on('spawn', m => {
      const payload = m.payload as any;
      return { objectId: `chat:${payload?.constructorArgs?.conversationId}` as AbjectId, typeId: payload?.typeId };
    });
    this.on('kill', () => true);
  }
}

class Chats extends ChatManager { protected override async onInit(): Promise<void> {} }

test('newConversation from an ACP client marks its roster title', async () => {
  const registry = new Registry(), bus = new MessageBus(), objects: Abject[] = [registry];
  await registry.init(bus);
  const add = async <T extends Abject>(o: T) => {
    o.setRegistryHint(registry.id); await o.init(bus);
    registry.registerObject(o.id, o.manifest); objects.push(o); return o;
  };
  try {
    const storage = await add(new Store('Storage'));
    const factory = await add(new Factory());
    const client = await add(new Endpoint('Client'));
    const chats: any = await add(new Chats());
    chats.storageId = storage.id;
    chats.factoryId = factory.id;
    chats.registryId = registry.id;
    const acp = await client.call(chats.id, 'newConversation', { origin: 'acp', show: false });
    const named = await client.call(chats.id, 'newConversation', { origin: 'acp', title: 'Fix the tests', show: false });
    const plain = await client.call(chats.id, 'newConversation', { title: 'Mine', show: false });
    assert.equal(chats.conversations.get(acp.conversationId).title, '[ACP] New chat');
    assert.equal(chats.conversations.get(named.conversationId).title, '[ACP] Fix the tests');
    assert.equal(chats.conversations.get(plain.conversationId).title, 'Mine');
  } finally {
    for (const o of objects.reverse()) await o.stop();
  }
});
