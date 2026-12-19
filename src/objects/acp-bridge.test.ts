import test from 'node:test';
import assert from 'node:assert/strict';
import { Abject } from '../core/abject.js';
import { request } from '../core/message.js';
import type { AbjectId, AbjectMessage } from '../core/types.js';
import { MessageBus } from '../runtime/message-bus.js';
import { Registry } from './registry.js';
import {
  AcpBridge, stopReasonFor, presetFor, historyForReplay, titleForCwd, isAbsolutePath,
} from './acp-bridge.js';

// ── Pure helpers ──

test('stop reasons: completed is end_turn, a stop or a cancel is cancelled, a failure has none', () => {
  assert.equal(stopReasonFor('completed', false), 'end_turn');
  assert.equal(stopReasonFor('cancelled', false), 'cancelled');
  assert.equal(stopReasonFor('failed', false), null);
  // ACP requires `cancelled` after session/cancel, whatever the turn did.
  assert.equal(stopReasonFor('completed', true), 'cancelled');
  assert.equal(stopReasonFor('failed', true), 'cancelled');
});

test('modes map to the chat permission presets by name or label', () => {
  assert.equal(presetFor('plan'), 'plan');
  assert.equal(presetFor('Accept edits'), 'acceptEdits');
  assert.equal(presetFor('full-access'), 'fullAccess');
  assert.equal(presetFor('UNATTENDED'), 'unattended');
  assert.equal(presetFor('yolo'), undefined);
});

test('replayed history keeps only the person\'s and the agent\'s words', () => {
  assert.deepEqual(historyForReplay([
    { id: 'm1', role: 'user', content: 'hi' },
    { role: 'system', content: 'note' },
    { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'hel' }, { type: 'text', text: 'lo' }] },
    { role: 'assistant', content: '   ' },
    { role: 'activity', content: 'thinking' },
  ]), [
    { role: 'user', text: 'hi', id: 'm1' },
    { role: 'assistant', text: 'hello', id: 'm2' },
  ]);
  assert.deepEqual(historyForReplay(null), []);
});

test('a session title defaults to the directory name; cwd must be absolute', () => {
  assert.equal(titleForCwd('/home/me/projects/deft/'), 'deft');
  assert.equal(titleForCwd('/home/me/x', '  Fix it '), 'Fix it');
  assert.equal(titleForCwd('/'), undefined);
  assert.ok(isAbsolutePath('/tmp'));
  assert.ok(isAbsolutePath('C:\\work'));
  assert.ok(!isAbsolutePath('relative/dir'));
});

// ── Over a real bus, with fake workspace objects ──

class Endpoint extends Abject {
  constructor(name: string) {
    super({ manifest: { name, version: '1', description: 'acp test fixture',
      interface: { id: `fixture:${name}`, name, description: 'fixture', methods: [] } } });
  }
  call(to: AbjectId, method: string, payload: unknown = {}): Promise<any> {
    return this.request(request(this.id, to, method, payload), 5000);
  }
}

class Store extends Endpoint {
  values = new Map<string, unknown>();
  constructor() {
    super('Storage');
    this.on('set', m => { const p = m.payload as any; this.values.set(p.key, structuredClone(p.value)); return true; });
    this.on('get', m => structuredClone(this.values.get((m.payload as any).key) ?? null));
  }
}

class FakeChat extends Endpoint {
  sent: string[] = [];
  stops = 0;
  modes: string[] = [];
  constructor() {
    super('Chat');
    this.on('sendMessage', m => { this.sent.push((m.payload as any).message); return true; });
    this.on('stopGoal', () => { this.stops++; return true; });
    this.on('setMode', m => { this.modes.push((m.payload as any).mode); return { success: true }; });
  }
  emit(aspect: string, value: unknown): void { this.changed(aspect, value); }
}

class FakeChats extends Endpoint {
  created: any[] = [];
  roster: any[] = [];
  history: unknown[] = [];
  constructor(chat: () => AbjectId) {
    super('ChatManager');
    this.on('newConversation', m => {
      this.created.push(m.payload);
      const conversationId = `c${this.created.length}`;
      return { conversationId, chatId: chat() };
    });
    this.on('openConversation', m => {
      const { conversationId } = m.payload as { conversationId: string };
      return conversationId === 'missing' ? false : { conversationId, chatId: chat() };
    });
    this.on('getHistory', () => this.history);
    this.on('listConversations', () => this.roster);
  }
}

class FakeWorkspaces extends Endpoint {
  constructor(registryId: () => AbjectId) {
    super('WorkspaceManager');
    this.on('getActiveWorkspace', () => ({ id: 'ws1' }));
    this.on('listWorkspacesDetailed', () => [{ workspaceId: 'ws1', registryId: registryId() }]);
  }
}

/** Stands in for CliServer: a dependent of the bridge that records its events. */
class Gateway extends Endpoint {
  events: Array<{ aspect: string; value: any }> = [];
  constructor() {
    super('Gateway');
    for (const aspect of ['acpUpdate', 'acpTurnEnded'] as const) {
      this.on(aspect, (m: AbjectMessage) => { this.events.push({ aspect, value: m.payload }); });
    }
    this.on('changed', () => {});
  }
}

/** The bridge with its caller check opened to the test gateway (in the backend it admits only CliServer). */
class TestBridge extends AcpBridge {
  protected override async admitsCaller(): Promise<boolean> { return true; }
}

const tick = () => new Promise(r => setTimeout(r, 30));

async function world() {
  const registry = new Registry(), bus = new MessageBus(), objects: Abject[] = [registry];
  await registry.init(bus);
  const add = async <T extends Abject>(o: T) => {
    o.setRegistryHint(registry.id); await o.init(bus);
    registry.registerObject(o.id, o.manifest); objects.push(o); return o;
  };
  const storage = await add(new Store());
  const chat = await add(new FakeChat());
  const chats = await add(new FakeChats(() => chat.id));
  await add(new FakeWorkspaces(() => registry.id));
  const gateway = await add(new Gateway());
  const bridge = await add(new TestBridge());
  await gateway.call(bridge.id, 'addDependent', {});
  const stop = async () => { for (const o of objects.reverse()) await o.stop(); };
  return { storage, chat, chats, gateway, bridge, stop };
}

test('a session is a new [ACP] conversation; a prompt streams its reply and ends with end_turn', async () => {
  const w = await world();
  try {
    const s = await w.gateway.call(w.bridge.id, 'newSession', { cwd: '/home/me/deft', mode: 'plan' });
    assert.equal(s.sessionId, 'c1');
    assert.equal(s.conversationId, 'c1');
    assert.equal(s.workspaceId, 'ws1');
    assert.equal(s.cwd, '/home/me/deft');
    assert.equal(s.mode, 'plan');
    assert.deepEqual(w.chats.created[0], { origin: 'acp', title: 'deft', show: false });
    assert.deepEqual(w.chat.modes, ['plan']);
    assert.deepEqual(w.storage.values.get('acp:session:c1'), { workspaceId: 'ws1', cwd: '/home/me/deft',
      createdAt: (w.storage.values.get('acp:session:c1') as any).createdAt });

    assert.deepEqual(await w.gateway.call(w.bridge.id, 'prompt', { sessionId: 'c1', text: 'hello' }),
      { accepted: true, sessionId: 'c1' });
    assert.deepEqual(w.chat.sent, ['hello']);
    await assert.rejects(w.gateway.call(w.bridge.id, 'prompt', { sessionId: 'c1', text: 'again' }), /already running/);

    await tick();
    w.chat.emit('messageAdded', { conversationId: 'c1', id: 'u1', role: 'user', text: 'hello' });
    w.chat.emit('messageAdded', { conversationId: 'c1', id: 'a1', role: 'assistant', text: 'Hi there' });
    w.chat.emit('turnEnded', { conversationId: 'c1', turnId: 't1', outcome: 'completed', text: 'Hi there' });
    await tick();

    assert.deepEqual(w.gateway.events.map(e => e.aspect), ['acpUpdate', 'acpTurnEnded']);
    assert.deepEqual(w.gateway.events[0].value,
      { sessionId: 'c1', workspaceId: 'ws1', update: { kind: 'agent_message_chunk', messageId: 'a1', text: 'Hi there' } });
    assert.equal(w.gateway.events[1].value.stopReason, 'end_turn');
    assert.equal(w.gateway.events[1].value.turnId, 't1');

    // The session is free for its next prompt.
    assert.equal((await w.gateway.call(w.bridge.id, 'prompt', { sessionId: 'c1', text: 'next' })).accepted, true);
  } finally { await w.stop(); }
});

test('cancel stops the goal and the turn ends as cancelled', async () => {
  const w = await world();
  try {
    await w.gateway.call(w.bridge.id, 'newSession', { cwd: '/w' });
    assert.deepEqual(await w.gateway.call(w.bridge.id, 'cancel', { sessionId: 'c1' }), { cancelled: false });
    await w.gateway.call(w.bridge.id, 'prompt', { sessionId: 'c1', text: 'do a big job' });
    await tick();
    w.chat.emit('goalActivity', { active: true, goalId: 'g1' });
    await tick();
    assert.deepEqual(await w.gateway.call(w.bridge.id, 'sessionForGoal', { goalId: 'g1' }), { sessionId: 'c1', workspaceId: 'ws1' });
    assert.deepEqual(await w.gateway.call(w.bridge.id, 'cancel', { sessionId: 'c1' }), { cancelled: true, goalStopped: true });
    assert.equal(w.chat.stops, 1);
    // Even a turn that reports completed after a cancel reads as cancelled.
    w.chat.emit('turnEnded', { conversationId: 'c1', turnId: 't1', outcome: 'completed', text: 'partial', goalId: 'g1' });
    await tick();
    const end = w.gateway.events.find(e => e.aspect === 'acpTurnEnded')!.value;
    assert.equal(end.stopReason, 'cancelled');
    assert.equal(end.goalId, 'g1');
  } finally { await w.stop(); }
});

test('a failed turn has no stop reason and carries its error; its text is sent when no message did', async () => {
  const w = await world();
  try {
    await w.gateway.call(w.bridge.id, 'newSession', { cwd: '/w' });
    await w.gateway.call(w.bridge.id, 'prompt', { sessionId: 'c1', text: 'x' });
    await tick();
    w.chat.emit('turnEnded', { conversationId: 'c1', turnId: 't1', outcome: 'failed', text: '', error: 'model down' });
    await tick();
    const end = w.gateway.events.find(e => e.aspect === 'acpTurnEnded')!.value;
    assert.equal(end.stopReason, null);
    assert.equal(end.outcome, 'failed');
    assert.equal(end.error, 'model down');

    await w.gateway.call(w.bridge.id, 'prompt', { sessionId: 'c1', text: 'y' });
    await tick();
    w.chat.emit('turnEnded', { conversationId: 'c1', turnId: 't2', outcome: 'completed', text: 'the goal result' });
    await tick();
    const chunk = w.gateway.events.filter(e => e.aspect === 'acpUpdate').pop()!.value;
    assert.deepEqual(chunk.update, { kind: 'agent_message_chunk', text: 'the goal result' });
  } finally { await w.stop(); }
});

test('events outside a prompt are not forwarded', async () => {
  const w = await world();
  try {
    await w.gateway.call(w.bridge.id, 'newSession', { cwd: '/w' });
    await tick();
    w.chat.emit('messageAdded', { id: 'a0', role: 'assistant', text: 'unprompted' });
    w.chat.emit('turnEnded', { turnId: 't0', outcome: 'completed', text: 'unprompted' });
    await tick();
    assert.deepEqual(w.gateway.events, []);
  } finally { await w.stop(); }
});

test('load replays history; list shows only ACP conversations, by directory', async () => {
  const w = await world();
  try {
    await w.gateway.call(w.bridge.id, 'newSession', { cwd: '/a' });
    await w.gateway.call(w.bridge.id, 'newSession', { cwd: '/b', title: 'Other' });
    w.chats.history = [{ id: 'm1', role: 'user', content: 'hi' }, { id: 'm2', role: 'assistant', content: 'hello' }];
    const loaded = await w.gateway.call(w.bridge.id, 'loadSession', { sessionId: 'c1' });
    assert.equal(loaded.cwd, '/a');
    assert.deepEqual(loaded.history, [{ role: 'user', text: 'hi', id: 'm1' }, { role: 'assistant', text: 'hello', id: 'm2' }]);
    await assert.rejects(w.gateway.call(w.bridge.id, 'loadSession', { sessionId: 'missing' }), /Unknown session/);
    await assert.rejects(w.gateway.call(w.bridge.id, 'newSession', { cwd: 'relative' }), /absolute/);

    w.chats.roster = [
      { conversationId: 'c1', title: '[ACP] a', lastActiveAt: 1 },
      { conversationId: 'c2', title: '[ACP] Other', lastActiveAt: 2 },
      { conversationId: 'c3', title: 'My own chat', lastActiveAt: 3 },
      { conversationId: 'c4', title: '[ACP] secret', lastActiveAt: 4, private: true },
    ];
    const all = await w.gateway.call(w.bridge.id, 'listSessions', {});
    assert.deepEqual(all.map((r: any) => r.sessionId), ['c2', 'c1']);
    const forA = await w.gateway.call(w.bridge.id, 'listSessions', { cwd: '/a' });
    assert.deepEqual(forA.map((r: any) => [r.sessionId, r.cwd]), [['c1', '/a']]);
  } finally { await w.stop(); }
});

test('an unknown mode is refused', async () => {
  const w = await world();
  try {
    await w.gateway.call(w.bridge.id, 'newSession', { cwd: '/w' });
    await assert.rejects(w.gateway.call(w.bridge.id, 'setMode', { sessionId: 'c1', mode: 'yolo' }), /Unknown mode/);
    assert.deepEqual(await w.gateway.call(w.bridge.id, 'setMode', { sessionId: 'c1', mode: 'Auto' }), { sessionId: 'c1', mode: 'auto' });
  } finally { await w.stop(); }
});

test('the real bridge refuses callers that are not the built-in gateway', async () => {
  const registry = new Registry(), bus = new MessageBus();
  await registry.init(bus);
  const bridge = new AcpBridge(), caller = new Endpoint('Caller');
  for (const o of [bridge, caller]) { o.setRegistryHint(registry.id); await o.init(bus); registry.registerObject(o.id, o.manifest); }
  try {
    await assert.rejects(caller.call(bridge.id, 'newSession', { cwd: '/w' }), /terminal gateway only/);
  } finally {
    for (const o of [caller, bridge, registry]) await o.stop();
  }
});
