/**
 * `abject acp`: the ACP translator against a fake gateway (no backend needed).
 * JSON-RPC in, gateway ops out, gateway events back as session/update
 * notifications and prompt answers.
 *
 * Run: npx tsx --test cli/acp.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AcpAgent, LineReader, permissionOptions, promptText, type AcpGateway } from './acp.js';

type Params = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Out = Record<string, any>;

function harness(handlers: Record<string, (params: Params) => unknown> = {}) {
  const calls: Array<{ op: string; params: Params }> = [];
  const out: Out[] = [];
  const gateway: AcpGateway = {
    async request<T>(op: string, params: Params = {}): Promise<T> {
      calls.push({ op, params });
      const h = handlers[op];
      if (!h) throw new Error(`Unknown op: ${op}`);
      return (await h(params)) as T;
    },
  };
  const agent = new AcpAgent({ gateway, write: (m) => { out.push(m); }, version: '9.9.9', log: () => {} });
  return {
    calls,
    out,
    agent,
    send: (msg: Params) => agent.handleLine(JSON.stringify({ jsonrpc: '2.0', ...msg })),
    event: (name: string, data: Params) => agent.handleEvent({ event: name, workspaceId: 'ws1', conversationId: String(data.sessionId ?? ''), data }),
    reply: (id: number) => out.find((m) => m.id === id && m.method === undefined),
    updates: () => out.filter((m) => m.method === 'session/update').map((m) => m.params.update),
  };
}

const tick = () => new Promise((r) => setImmediate(r));

const OPEN = {
  acpNewSession: () => ({ sessionId: 'conv-1', conversationId: 'conv-1', workspaceId: 'ws1', chatId: 'chat-1', cwd: '/work', mode: 'auto' }),
  acpPrompt: () => ({ accepted: true, sessionId: 'conv-1' }),
};

async function opened(handlers: Record<string, (params: Params) => unknown> = {}) {
  const h = harness({ ...OPEN, ...handlers });
  await h.send({ id: 100, method: 'session/new', params: { cwd: '/work', mcpServers: [] } });
  return h;
}

const prompt = (id: number, text = 'hello') => ({ id, method: 'session/prompt', params: { sessionId: 'conv-1', prompt: [{ type: 'text', text }] } });

test('initialize reports protocol 1 and only what the bridge supports', async () => {
  const h = harness();
  await h.send({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
  const r = h.reply(1)!.result;
  assert.equal(r.protocolVersion, 1);
  assert.equal(r.agentCapabilities.loadSession, true);
  assert.equal(r.agentCapabilities.promptCapabilities.image, false);
  assert.equal(r.agentCapabilities.sessionCapabilities, undefined);
  assert.equal(r.agentInfo.version, '9.9.9');
});

test('session/new needs an absolute cwd and opens a conversation as the session', async () => {
  const h = harness(OPEN);
  await h.send({ id: 1, method: 'session/new', params: { cwd: 'relative/dir', mcpServers: [] } });
  assert.equal(h.reply(1)!.error.code, -32602);
  assert.equal(h.calls.length, 0);

  await h.send({ id: 2, method: 'session/new', params: { cwd: '/work', mcpServers: [] } });
  assert.deepEqual(h.calls[0], { op: 'acpNewSession', params: { cwd: '/work' } });
  const r = h.reply(2)!.result;
  assert.equal(r.sessionId, 'conv-1');
  assert.equal(r.modes.currentModeId, 'auto');
  assert.ok(r.modes.availableModes.some((m: { id: string }) => m.id === 'plan'));
});

test('a prompt streams the reply and answers with the stop reason when the turn ends', async () => {
  const h = await opened();
  await h.send(prompt(2));
  assert.deepEqual(h.calls.at(-1), { op: 'acpPrompt', params: { sessionId: 'conv-1', text: 'hello', workspaceId: 'ws1' } });
  assert.equal(h.reply(2), undefined, 'the prompt stays open while the turn runs');

  h.event('acpUpdate', { sessionId: 'conv-1', workspaceId: 'ws1', update: { kind: 'agent_message_chunk', text: 'Looking.' } });
  h.event('acpUpdate', { sessionId: 'conv-1', workspaceId: 'ws1', update: { kind: 'agent_message_chunk', text: 'Done.' } });
  h.event('acpTurnEnded', { sessionId: 'conv-1', workspaceId: 'ws1', stopReason: 'end_turn', outcome: 'completed', turnId: 't1', text: 'Done.' });

  const chunks = h.updates().filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text);
  assert.deepEqual(chunks, ['Looking.', '\n\nDone.']);
  assert.deepEqual(h.reply(2)!.result, { stopReason: 'end_turn' });

  // The session is free for the next prompt.
  await h.send(prompt(3));
  assert.equal(h.reply(3), undefined);
  assert.equal(h.calls.filter((c) => c.op === 'acpPrompt').length, 2);
});

test('session/cancel stops the turn and the prompt ends as cancelled', async () => {
  const h = await opened({ acpCancel: () => ({ cancelled: true, goalStopped: true }) });
  await h.send(prompt(2));
  h.event('acpUpdate', { sessionId: 'conv-1', update: { kind: 'goal', active: true, goalId: 'g1' } });

  const before = h.out.length;
  await h.send({ method: 'session/cancel', params: { sessionId: 'conv-1' } });
  assert.equal(h.out.length, before, 'a notification gets no reply');
  assert.deepEqual(h.calls.at(-1), { op: 'acpCancel', params: { sessionId: 'conv-1', workspaceId: 'ws1' } });

  h.event('acpTurnEnded', { sessionId: 'conv-1', stopReason: 'cancelled', outcome: 'cancelled', turnId: 't1', text: '', goalId: 'g1' });
  assert.deepEqual(h.reply(2)!.result, { stopReason: 'cancelled' });
  const goal = h.updates().filter((u) => u.toolCallId === 'goal-g1').map((u) => [u.sessionUpdate, u.status]);
  assert.deepEqual(goal, [['tool_call', 'in_progress'], ['tool_call_update', 'failed']]);
});

test('a failed turn answers the prompt with a JSON-RPC error', async () => {
  const h = await opened();
  await h.send(prompt(2));
  h.event('acpTurnEnded', { sessionId: 'conv-1', stopReason: null, outcome: 'failed', turnId: 't9', text: '', error: 'model unavailable' });
  const err = h.reply(2)!.error;
  assert.equal(err.message, 'model unavailable');
  assert.deepEqual(err.data, { outcome: 'failed', turnId: 't9' });
  assert.equal(h.reply(2)!.result, undefined);
});

test('a prompt the backend refuses fails at once and frees the session', async () => {
  let refuse = true;
  const h = await opened({
    acpPrompt: () => {
      if (refuse) throw new Error('The conversation did not take the prompt (a turn is already running)');
      return { accepted: true };
    },
  });
  await h.send(prompt(2));
  assert.match(h.reply(2)!.error.message, /did not take the prompt/);
  refuse = false;
  await h.send(prompt(3));
  assert.equal(h.reply(3), undefined);

  // A second prompt while one runs, an unknown session, and an image-only prompt are refused here.
  await h.send(prompt(4));
  assert.match(h.reply(4)!.error.message, /already running/);
  await h.send({ id: 5, method: 'session/prompt', params: { sessionId: 'nope', prompt: [{ type: 'text', text: 'x' }] } });
  assert.equal(h.reply(5)!.error.code, -32602);
  const before = h.calls.length;
  h.event('acpTurnEnded', { sessionId: 'conv-1', stopReason: 'end_turn', outcome: 'completed', turnId: 't', text: '' });
  await h.send({ id: 6, method: 'session/prompt', params: { sessionId: 'conv-1', prompt: [{ type: 'image', data: 'AA==', mimeType: 'image/png' }] } });
  assert.equal(h.reply(6)!.error.code, -32602);
  assert.equal(h.calls.length, before);
});

test('a turn that ends before the prompt is acknowledged is answered once', async () => {
  // eslint-disable-next-line prefer-const
  let h: Awaited<ReturnType<typeof opened>>;
  h = await opened({
    acpPrompt: () => {
      h.event('acpTurnEnded', { sessionId: 'conv-1', stopReason: 'end_turn', outcome: 'completed', turnId: 't', text: 'quick' });
      return { accepted: true };
    },
  });
  await h.send(prompt(2));
  assert.equal(h.out.filter((m) => m.id === 2).length, 1);
  assert.deepEqual(h.reply(2)!.result, { stopReason: 'end_turn' });
});

test('session/load replays the stored conversation before answering', async () => {
  const h = harness({
    acpLoadSession: () => ({
      sessionId: 'old-1', conversationId: 'old-1', workspaceId: 'ws1', chatId: 'c', cwd: '/work',
      history: [{ role: 'user', text: 'What is here?' }, { role: 'assistant', text: 'A repo.' }],
    }),
  });
  await h.send({ id: 5, method: 'session/load', params: { sessionId: 'old-1', cwd: '/work', mcpServers: [] } });
  assert.deepEqual(h.calls[0], { op: 'acpLoadSession', params: { sessionId: 'old-1', cwd: '/work' } });
  const kinds = h.out.map((m) => (m.method === 'session/update' ? `${m.params.update.sessionUpdate}:${m.params.update.content.text}` : `reply:${m.id}`));
  assert.deepEqual(kinds, ['user_message_chunk:What is here?', 'agent_message_chunk:A repo.', 'reply:5']);
  assert.deepEqual(h.reply(5)!.result, {});
});

test('a permission question from this session goes to the client and its answer back to the backend', async () => {
  const h = await opened({ respondDialog: () => true });
  const options = [
    { id: 'accept_once', label: 'Allow once', group: 'This request', tone: 'default' },
    { id: 'deny', label: 'Deny once', group: 'This request', tone: 'default' },
    { id: 'accept_program', label: 'Always allow pnpm in abjects', group: 'In abjects', tone: 'good' },
    { id: 'deny_object', label: 'Block pnpm', group: 'Anywhere', tone: 'bad' },
  ];
  h.event('dialog', { dialogId: 'other', sessionId: 'someone-else', kind: 'options', title: 'x', message: 'x', options });
  h.event('dialog', { dialogId: 'plain', kind: 'options', title: 'x', message: 'x', options });
  assert.equal(h.out.filter((m) => m.method === 'session/request_permission').length, 0);

  h.event('dialog', { dialogId: 'd1', sessionId: 'conv-1', kind: 'options', topic: 'permission', title: 'Run a command', message: 'An agent wants to run a command', resource: 'pnpm test', options });
  const ask = h.out.find((m) => m.method === 'session/request_permission')!;
  assert.equal(ask.params.sessionId, 'conv-1');
  assert.equal(ask.params.toolCall.title, 'Run a command');
  assert.deepEqual(ask.params.options.map((o: { kind: string }) => o.kind), ['allow_once', 'reject_once', 'allow_always', 'reject_always']);

  await h.agent.handleLine(JSON.stringify({ jsonrpc: '2.0', id: ask.id, result: { outcome: { outcome: 'selected', optionId: 'accept_program' } } }));
  await tick();
  assert.deepEqual(h.calls.at(-1), { op: 'respondDialog', params: { dialogId: 'd1', confirmed: true, option: 'accept_program' } });
});

test('a cancelled permission request is a refusal, and one answered elsewhere is left alone', async () => {
  const h = await opened({ respondDialog: () => true });
  h.event('dialog', { dialogId: 'd2', sessionId: 'conv-1', kind: 'confirm', title: 'Delete?', message: 'Delete the file?' });
  const ask = h.out.find((m) => m.method === 'session/request_permission')!;
  assert.deepEqual(ask.params.options.map((o: { optionId: string }) => o.optionId), ['yes', 'no']);
  await h.agent.handleLine(JSON.stringify({ jsonrpc: '2.0', id: ask.id, result: { outcome: { outcome: 'cancelled' } } }));
  await tick();
  assert.deepEqual(h.calls.at(-1), { op: 'respondDialog', params: { dialogId: 'd2', confirmed: false } });

  h.event('dialog', { dialogId: 'd3', sessionId: 'conv-1', kind: 'confirm', title: 'Again?', message: 'm' });
  const ask3 = h.out.filter((m) => m.method === 'session/request_permission').at(-1)!;
  h.event('dialogClosed', { dialogId: 'd3' });
  const before = h.calls.length;
  await h.agent.handleLine(JSON.stringify({ jsonrpc: '2.0', id: ask3.id, result: { outcome: { outcome: 'selected', optionId: 'yes' } } }));
  await tick();
  assert.equal(h.calls.length, before);
});

test('losing the backend fails the running prompt', async () => {
  const h = await opened();
  await h.send(prompt(2));
  h.agent.handleGatewayClosed('connection closed (1006)');
  assert.match(h.reply(2)!.error.message, /Lost the Abject backend/);
});

test('framing, bad JSON and unknown methods', async () => {
  const reader = new LineReader();
  assert.deepEqual(reader.push('{"a":1}\n{"b"'), ['{"a":1}']);
  assert.deepEqual(reader.push(':2}\r\n\n'), ['{"b":2}']);
  assert.deepEqual(reader.push('{"c":3}'), []);
  assert.deepEqual(reader.flush(), ['{"c":3}']);

  const h = harness();
  await h.agent.handleLine('{not json');
  assert.equal(h.out[0].error.code, -32700);
  assert.equal(h.out[0].id, null);
  await h.send({ id: 7, method: 'session/fly' });
  assert.equal(h.reply(7)!.error.code, -32601);
});

test('prompt content and dialog options translate as documented', () => {
  assert.equal(promptText([
    { type: 'text', text: 'Read this' },
    { type: 'resource_link', uri: 'file:///work/a.ts', name: 'a.ts' },
    { type: 'resource', resource: { uri: 'file:///work/b.txt', text: 'hi' } },
    { type: 'image', data: 'AA==', mimeType: 'image/png' },
  ]), 'Read this\n\n[a.ts](file:///work/a.ts)\n\nfile:///work/b.txt:\n```\nhi\n```');
  assert.deepEqual(permissionOptions({ kind: 'prompt', title: 'Name?' }), []);
  assert.deepEqual(permissionOptions({ kind: 'options', options: [
    { id: 'grant_switch_unattended', label: 'Switch this chat to Unattended', tone: 'good' },
    { id: 'grant_deny_stop', label: 'Deny and stop this task', tone: 'bad' },
  ] }), [
    { optionId: 'grant_switch_unattended', name: 'Switch this chat to Unattended', kind: 'allow_always' },
    { optionId: 'grant_deny_stop', name: 'Deny and stop this task', kind: 'reject_once' },
  ]);
});
