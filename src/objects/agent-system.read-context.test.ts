/**
 * End-to-end: how AgentAbject keeps file reads in a working conversation.
 *
 * Every participant is a real object on one real MessageBus: AgentAbject
 * itself (its own onInit, no overrides), TaskSession for archived evidence,
 * a Storage, a scripted LLM that answers `stream` the way the LLM object
 * does, and a worker agent whose `agentAct` answers read and edit the way
 * ExternalCreator.opRead does (a page-mode payload with path, offset and
 * lines). The tests run whole startTask observe-think-act loops and judge
 * only what the model was actually sent on each turn, what the worker was
 * asked to do, and how the task ended. Design by Contract checks inside
 * AgentAbject run on every step; each think also re-checks its invariants,
 * and every test ends by asserting that no invariant or contract failed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Abject, type MessageHandlerFn } from '../core/abject.js';
import { request } from '../core/message.js';
import type { AbjectId } from '../core/types.js';
import { MessageBus } from '../runtime/message-bus.js';
import { AgentAbject } from './agent-abject.js';
import { Registry } from './registry.js';
import { TaskSession } from './task-session.js';
import { conversationTextChars } from '../llm/provider.js';

class Endpoint extends Abject {
  constructor(name: string) {
    super({ manifest: { name, version: '1', description: 'Read-context end-to-end fixture',
      interface: { id: `fixture:${name}`, name, description: 'fixture', methods: [] } } });
  }
  public override on(method: string, fn: MessageHandlerFn): void { super.on(method, fn); }
  call(to: AbjectId, method: string, payload: unknown = {}): Promise<any> { return this.request(request(this.id, to, method, payload), 10000); }
}

class MemoryStore extends Endpoint {
  constructor() {
    super('Storage');
    const values = new Map<string, unknown>();
    this.on('set', msg => { const p = msg.payload as any; values.set(p.key, structuredClone(p.value)); return true; });
    this.on('get', msg => structuredClone(values.get((msg.payload as any).key) ?? null));
    this.on('delete', msg => values.delete((msg.payload as any).key));
    this.on('keys', () => [...values.keys()]);
  }
}

type Action = Record<string, unknown>;
type Message = { role: string; content: unknown };
type Turn = (messages: Message[], turn: number) => Action | Action[];

const PATH = 'src/big.ts';
const ROOT = '/work';
const LINES = 1200;
/** Each line is unique and about 60 characters, so a 200-line slice is about 12k characters. */
const line = (n: number) => `export const value${String(n).padStart(4, '0')} = 'line ${n} of the large source file';`;

const text = (m: Message) => typeof m.content === 'string' ? m.content
  : Array.isArray(m.content) ? m.content.map((p: any) => p.text ?? '').join('') : '';
const conversation = (messages: Message[]) => messages.map(text).join('\n');
const fence = (actions: Action[]) => actions.map(a => '```json\n' + JSON.stringify(a) + '\n```').join('\n');

/** Messages that carry the full body of a read page (not a retained stub). */
function verbatimPages(messages: Message[]): string[] {
  return messages.map(text).filter(t => t.includes('[Requested page:') && !t.includes('[Page body omitted'));
}
/** Messages whose page body the runtime replaced with its retained stub. */
function collapsedPages(messages: Message[]): string[] {
  return messages.map(text).filter(t => t.includes('[Page body omitted'));
}

async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) { if (check()) return; await new Promise(r => setTimeout(r, 5)); }
  assert.fail(`Timed out: ${what}`);
}

/**
 * One workspace: Registry, Storage, TaskSession, LLM, AgentAbject and a
 * worker, all on one bus. The LLM reports the routed model's budget as so
 * many characters beyond the task's opening prompt (system prompt and task),
 * measured when AgentAbject first asks, so the scenarios do not depend on how
 * long the system prompt happens to be.
 */
async function world(extra: { soft: number; hard: number }, script: Turn[], opts: { bigResult?: string } = {}) {
  const bus = new MessageBus(), registry = new Registry(), objects: Abject[] = [registry];
  await registry.init(bus);
  const add = async <T extends Abject>(object: T): Promise<T> => {
    object.setRegistryHint(registry.id); await object.init(bus); registry.registerObject(object.id, object.manifest); objects.push(object); return object;
  };

  const file = Array.from({ length: LINES }, (_, i) => line(i + 1));
  const seen: Message[][] = [];
  const acts: Action[] = [];
  const invariantChecks: string[] = [];
  let compressions = 0;
  let runtime: any;
  let budget: { soft: number; hard: number } | undefined;

  await add(new MemoryStore());
  const sessions: any = await add(new TaskSession());
  const llm = await add(new Endpoint('LLM'));
  llm.on('getContextBudget', () => {
    const base = conversationTextChars(runtime.taskEntries.get('work').state.llmMessages);
    budget ??= { soft: base + extra.soft, hard: base + extra.hard };
    return { windowTokens: null, ...budget };
  });
  llm.on('negotiateOutput', () => ({}));
  llm.on('addDependent', () => true);
  llm.on('describeTiers', () => ({}));
  llm.on('getTaskUsage', () => ({ tokens: 0, cost: 0, elapsedMs: 0 }));
  llm.on('releaseCache', () => true);
  llm.on('compress', () => { compressions++; throw new Error('compression is outside these scenarios'); });
  llm.on('stream', msg => {
    const messages = structuredClone((msg.payload as { messages: Message[] }).messages);
    seen.push(messages);
    // Invariants hold at every think, not only once the task is over.
    try { runtime.checkInvariants(); } catch (err) { invariantChecks.push(String(err)); }
    const turn = seen.length - 1;
    const step = script[turn];
    assert(step, `the model was asked for a turn ${turn + 1} the script does not have`);
    const actions = [step(messages, turn)].flat();
    return { content: fence(actions.map(a => ({ expect: 'The step succeeds', expectOutcome: 'success', ...a }))) };
  });

  runtime = await add(new AgentAbject());
  const worker = await add(new Endpoint('Coder'));
  const results: any[] = [];
  worker.on('taskResult', msg => { results.push(msg.payload); });
  worker.on('agentObserve', () => ({ observation: 'Workspace ready.' }));
  worker.on('agentAct', msg => {
    const action = (msg.payload as { action: Action }).action;
    acts.push(structuredClone(action));
    if (action.action === 'read') {
      const offset = Math.max(1, Number(action.offset ?? 1)), limit = Number(action.limit ?? 200);
      const slice = file.slice(offset - 1, offset - 1 + limit);
      const nextOffset = offset + slice.length <= file.length ? offset + slice.length : undefined;
      return { success: true, payload: `${PATH} (${file.length} lines)\n${slice.join('\n')}`, payloadMode: 'page',
        data: { path: `${ROOT}/${PATH}`, offset, lines: slice.length, totalLines: file.length, truncated: nextOffset !== undefined, nextOffset } };
    }
    if (action.action === 'edit') {
      const at = file.indexOf(String(action.old));
      if (at < 0) return { success: false, error: 'old text not found' };
      file[at] = String(action.new);
      return { success: true, data: { path: `${ROOT}/${PATH}`, line: at + 1 } };
    }
    if (action.action === 'run') return { success: true, data: { exitCode: 0 }, payload: opts.bigResult ?? '' };
    return { success: false, error: `unknown action ${String(action.action)}` };
  });
  await worker.call(runtime.id, 'registerAgent', { name: 'Coder', config: {
    directExecution: true, skipFirstObservation: true, maxSteps: 40, actions: ['read', 'edit', 'run'],
  } });

  return {
    runtime, sessions, worker, file, seen, acts, results,
    get compressions() { return compressions; },
    entry: () => runtime.taskEntries.get('work'),
    get budget() { assert(budget, 'the budget was asked for'); return budget; },
    async run(task: string) {
      await worker.call(runtime.id, 'startTask', { taskId: 'work', task });
      await until(() => results.length > 0, 'the task reported its result');
      return results[0];
    },
    /** No ensure/require/invariant failed anywhere in the loop. */
    assertContractsHeld() {
      assert.deepEqual(invariantChecks, [], 'AgentAbject.checkInvariants held at every think');
      assert.notEqual(runtime.status, 'error', 'no invariant violation after any handled message');
      assert.equal(runtime.errorCount, 0, 'no handler failed, so no contract was broken');
      assert.equal(compressions, 0, 'deterministic context handling never fell back to LLM compression');
    },
    async stop() { for (const object of objects.reverse()) await object.stop(); },
  };
}

const read = (offset: number, limit = 200): Action => ({ action: 'read', path: PATH, offset, limit });

test('distinct large-file slices stay verbatim under the soft budget, so the agent edits without re-reading', async () => {
  const w = await world({ soft: 150000, hard: 250000 }, [
    () => read(1),
    () => read(201),
    () => read(401),
    () => read(601),
    messages => {
      // Every slice read so far is still in front of the model, whole.
      const all = conversation(messages);
      for (const n of [1, 150, 200, 201, 400, 401, 600, 601, 800]) assert(all.includes(line(n)), `line ${n} is still verbatim`);
      assert.equal(verbatimPages(messages).length, 4);
      assert.equal(collapsedPages(messages).length, 0, 'nothing is collapsed while under the soft budget');
      // The agent edits from what it already has: the old text comes from the conversation itself.
      const old = all.split('\n').find(l => l === line(150));
      assert(old, 'the first slice is still readable on the fifth turn');
      return { action: 'edit', path: PATH, old, new: `${old} // edited` };
    },
    messages => {
      assert(!conversation(messages).includes('[Repeated file read]'));
      return { action: 'done', result: 'Edited line 150' };
    },
  ]);
  try {
    const result = await w.run('Edit line 150 of src/big.ts after reviewing the first 800 lines');
    assert.equal(result.success, true, JSON.stringify(result));
    assert.deepEqual(w.acts.map(a => a.action), ['read', 'read', 'read', 'read', 'edit'], 'one read per slice, no re-read loop');
    assert.equal(w.file[149], `${line(150)} // edited`);
    w.assertContractsHeld();
  } finally { await w.stop(); }
});

test('an exact duplicate re-read supersedes its older copy; distinct slices collapse oldest-first only over the soft budget, never splitting a batched tail', async () => {
  // Part 1, under budget: only the exact duplicate is collapsed.
  const under = await world({ soft: 150000, hard: 250000 }, [
    () => read(1),
    () => read(201),
    () => read(1),
    messages => {
      const collapsed = collapsedPages(messages), verbatim = verbatimPages(messages);
      assert.equal(collapsed.length, 1, 'the older copy of lines 1-200 is superseded');
      assert.match(collapsed[0], /"offset":1,/);
      assert.match(collapsed[0], /read_chunk id=res-1\b/, 'the stub says how to get the old copy back');
      assert.equal(verbatim.length, 2, 'lines 201-400 and the fresh lines 1-200 stay whole');
      assert(verbatim.some(t => t.includes(line(400))));
      assert(verbatim.some(t => t.includes(line(1)) && t.includes('retained as res-3')), 'the newest copy is the one kept');
      return { action: 'done', result: 'Reviewed' };
    },
  ]);
  try {
    assert.equal((await under.run('Review the start of src/big.ts')).success, true);
    under.assertContractsHeld();
  } finally { await under.stop(); }

  // Part 2, over budget: three single reads, then one turn that batches four
  // more, then a small edit. Each 200-line page is about 13k characters and
  // each 100-line page about 7k; the soft budget allows about 30k beyond the
  // opening prompt.
  const turns: Message[][] = [];
  const over = await world({ soft: 30000, hard: 250000 }, [
    () => read(1),
    m => { turns.push(m); return read(201); },
    m => { turns.push(m); return read(401); },
    m => { turns.push(m); return [read(601, 100), read(701, 100), read(801, 100), read(901, 100)]; },
    m => { turns.push(m); return { action: 'edit', path: PATH, old: line(5), new: `${line(5)} // reviewed` }; },
    m => { turns.push(m); return { action: 'done', result: 'Reviewed' }; },
  ]);
  try {
    assert.equal((await over.run('Review src/big.ts')).success, true);
    assert.deepEqual(over.acts.filter(a => a.action === 'read').map(a => a.offset), [1, 201, 401, 601, 701, 801, 901],
      'the batch ran in full, without a think between its reads');

    const firstLine = (page: string) => Number(page.match(/value(\d{4}) =/)?.[1]);
    const collapsedOffset = (stub: string) => Number(stub.match(/"offset":(\d+)/)?.[1]);
    for (const [i, messages] of turns.entries()) {
      // FIFO: whatever was collapsed is older than every page still whole.
      const oldestWhole = Math.min(...verbatimPages(messages).map(firstLine));
      for (const stub of collapsedPages(messages)) {
        assert(collapsedOffset(stub) < oldestWhole, `turn ${i + 2}: collapsed lines ${collapsedOffset(stub)}+ are older than every whole page`);
      }
    }
    // Turns 2 and 3: two and three pages fit under the soft budget whole.
    assert.equal(collapsedPages(turns[0]).length, 0);
    assert.equal(collapsedPages(turns[1]).length, 0);
    assert.equal(verbatimPages(turns[1]).length, 2);
    // Turn 4: the third page pushed the conversation over; only the oldest
    // page went, because that alone brought it back under budget.
    assert.deepEqual(collapsedPages(turns[2]).map(collapsedOffset), [1]);
    assert.deepEqual(verbatimPages(turns[2]).map(firstLine), [201, 401]);

    // Turn 6: the batch the model saw last turn is still over budget, but it
    // reached past the four-message recent window, so the protected tail
    // grew to hold all of it rather than collapse part of a batch.
    const last = turns.at(-1)!;
    assert(conversationTextChars(last as any) > over.budget.soft, 'the premise: this turn is over the soft budget');
    assert.deepEqual(collapsedPages(last).map(collapsedOffset), [1, 201, 401], 'every page before the batch collapsed, oldest first');
    assert.deepEqual(verbatimPages(last).map(firstLine), [601, 701, 801, 901], 'all four batched reads stay whole');
    const lastAssistant = last.map(m => m.role).lastIndexOf('assistant');
    const batchResult = last.findIndex(m => text(m).includes(line(601)));
    assert(last.length - batchResult > 4, 'the batch begins before the four-message recent window');
    assert(batchResult < lastAssistant, 'and the model has already seen it');

    // Every collapsed page is recoverable: its payload is live or archived.
    const entry = over.entry();
    for (const stub of collapsedPages(last)) {
      const id = stub.match(/read_chunk id=(res-\d+)/)?.[1];
      assert(id && (entry.payloads?.some((p: any) => p.id === id) || entry.archivedPayloads?.[id]), `${id} can be read back`);
    }
    over.assertContractsHeld();
  } finally { await over.stop(); }
});

test('an archived payload keeps an exact read_chunk hint through middle elision and reloads end to end', async () => {
  const marker = 'ARCHIVED-EVIDENCE-7f3a';
  const bigResult = `${marker}\n${'test output line with plenty of detail\n'.repeat(700)}`;
  let hintSeen = '', liveBeforeReload = true;
  const w: Awaited<ReturnType<typeof world>> = await world({ soft: 8000, hard: 250000 }, [
    () => ({ action: 'run', command: 'npm test' }),
    ...[1, 101, 201, 301, 401, 501, 601, 701, 801, 901].map(offset => () => read(offset, 100)),
    messages => {
      // The run result was elided from the middle, and its payload archived
      // to TaskSession; the stub still names the exact payload to reread.
      const stub = messages.map(text).find(t => t.startsWith('[Action result elided') && t.includes('Action "run" succeeded'));
      assert(stub, 'the bulky run result was elided');
      hintSeen = stub.match(/\{"action":"read_chunk","id":"([^"]+)"\}/)?.[1] ?? '';
      liveBeforeReload = w.entry().payloads.some((p: any) => p.id === hintSeen);
      return { action: 'read_chunk', id: hintSeen };
    },
    messages => {
      assert(conversation(messages).includes(marker), 'the reloaded evidence reaches the model');
      return { action: 'done', result: 'Recovered the test output' };
    },
  ], { bigResult });
  try {
    const result = await w.run('Run the tests, then review src/big.ts');
    assert.equal(result.success, true, JSON.stringify(result));
    const entry = w.entry();
    assert.equal(hintSeen, 'res-1', 'the hint names exactly the run payload, not res-10 or res-11');
    assert(entry.archivedPayloads?.['res-1'], 'res-1 was archived to TaskSession');
    assert.equal(liveBeforeReload, false, 'when the hint was followed, res-1 lived only in TaskSession');
    assert(entry.payloadSeq >= 11, 'ids res-10 and up existed, so a substring match would have been ambiguous');
    assert(entry.payloads?.some((p: any) => p.id === 'res-1' && p.text.startsWith(marker)), 'read_chunk reloaded res-1 into the live payloads');
    w.assertContractsHeld();
  } finally { await w.stop(); }
});

test('repeated reads of the same file without an edit get one steering nudge; an edit resets the tracking', async () => {
  const nudges = (messages: Message[]) => messages.map(text).filter(t => t.startsWith('[Repeated file read]'));
  const w = await world({ soft: 150000, hard: 250000 }, [
    () => read(1),
    () => read(51),            // overlaps 1-200: the same slice again
    m => { assert.equal(nudges(m).length, 0); return read(1, 150); },
    m => {
      const [nudge] = nudges(m);
      assert(nudge, 'the third overlapping read without an edit is steered');
      assert.match(nudge, /src\/big\.ts/);
      assert.match(nudge, /emit your edit action now/);
      return { action: 'edit', path: PATH, old: line(10), new: `${line(10)} // fixed` };
    },
    () => read(1),
    () => read(1),
    m => {
      assert.equal(nudges(m).length, 1, 'the edit reset tracking: two reads after it are not yet a loop');
      assert.equal(w.entry().state.fileReadHistory?.[`${ROOT}/${PATH}`]?.length, 1);
      return read(1);
    },
    m => {
      assert.equal(nudges(m).length, 2, 'a fresh run of re-reads after the edit is steered again');
      return { action: 'done', result: 'Fixed line 10' };
    },
  ]);
  try {
    const result = await w.run('Fix line 10 of src/big.ts');
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(w.file[9], `${line(10)} // fixed`);
    w.assertContractsHeld();
  } finally { await w.stop(); }
});
