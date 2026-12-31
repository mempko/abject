import test from 'node:test';
import assert from 'node:assert/strict';
import { Abject, type MessageHandlerFn } from '../core/abject.js';
import { request } from '../core/message.js';
import { conversationBudget } from '../llm/context-window.js';
import { MessageBus } from '../runtime/message-bus.js';
import { Registry } from './registry.js';
import { AgentAbject } from './agent-abject.js';
import { ObjectCreator } from './object-creator.js';
import { JobManager } from './job-manager.js';

const MESSAGE_TIMEOUT_MS = 12_000;
const CONTEXT_BUDGET = conversationBudget(null);
// Approximate the large tracker, failed attempts and associated knowledge
// in the incident. The opening turn must leave room for both source slices.
const TRACKER_ROWS = 2380;
const ROW_PADDING_WORD_PAIRS = 5;
const HISTORY = {
  patterns: 10, directMatches: 3, wordsPerPattern: 420,
  priorTasks: 10, wordsPerFailure: 290, conversationWords: 1200,
  scratchpadKeys: 100, supportingPhrases: 600,
} as const;

class Endpoint extends Abject {
  constructor(name: string) {
    super({ manifest: { name, version: '1', description: 'Draft context test',
      interface: { id: name, name, description: 'fixture', methods: [] } } });
  }
  public override on(method: string, fn: MessageHandlerFn) { super.on(method, fn); }
  call(to: string, method: string, payload: unknown = {}): Promise<any> {
    return this.request(request(this.id, to, method, payload), MESSAGE_TIMEOUT_MS);
  }
}

type Action = Record<string, unknown>;
const row = (n: number) => '    // row ' + n + ' ' + 'sample value '.repeat(ROW_PADDING_WORD_PAIRS);
const header = ['({', '  render() {'];
const source = [...header, ...Array.from({ length: TRACKER_ROWS }, (_, i) => row(header.length + i + 1)),
  '    return "original";', '  }', '})'].join('\n');

async function fixture(script: Array<Action[] | ((prompt: string) => Action[])>) {
  const bus = new MessageBus(), registry = new Registry(), objects: Abject[] = [registry];
  await registry.init(bus);
  registry.registerObject(registry.id, registry.manifest);
  const add = async <T extends Abject>(o: T, initial?: string) => {
    o.setRegistryHint(registry.id);
    await o.init(bus);
    registry.registerObject(o.id, o.manifest, undefined, undefined, initial);
    objects.push(o);
    return o;
  };
  const llm = await add(new Endpoint('LLM'));
  const prompts: string[] = [];
  let compressions = 0;
  llm.on('getContextBudget', () => ({ provider: 'fixture', ...CONTEXT_BUDGET }));
  llm.on('describeTiers', () => ({}));
  llm.on('negotiateOutput', () => ({}));
  llm.on('getTaskUsage', () => ({ tokens: 0, cost: 0, elapsedMs: 0 }));
  llm.on('releaseCache', () => true);
  llm.on('compress', () => { compressions++; throw new Error('Unexpected compaction'); });
  llm.on('stream', msg => {
    const turn = script[prompts.length] ?? [{ action: 'fail', reason: 'extra turn' }];
    const prompt = (msg.payload as any).messages.map((m: any) => m.content).join('\n');
    prompts.push(prompt);
    const actions = typeof turn === 'function' ? turn(prompt) : turn;
    return { content: actions.map(a => '```json\n' + JSON.stringify({ ...a, expect: 'The action succeeds' }) + '\n```').join('\n') };
  });

  const kb = await add(new Endpoint('KnowledgeBase'));
  kb.on('recall', () => []);
  kb.on('listTags', () => []);
  kb.on('weave', () => ({ patterns: Array.from({ length: HISTORY.patterns }, (_, i) => ({
    id: 'pattern-' + i, type: 'pattern', title: 'Pattern ' + i, content: ('body-' + i + ' ').repeat(HISTORY.wordsPerPattern),
    via: i < HISTORY.directMatches ? 'matched' : 'linked-from: p0',
  })) }));
  const goals = await add(new Endpoint('GoalManager'));
  const records: any[] = [];
  goals.on('getTasksForGoal', () => Array.from({ length: HISTORY.priorTasks }, (_, i) => ({
    id: 'prior-' + i, fields: { description: 'Older attempt ' + i, status: 'permanently_failed', error: 'failed '.repeat(HISTORY.wordsPerFailure) },
  })));
  goals.on('getGoalBriefing', () => ({
    description: 'Keep the existing contacts', notes: [{ at: 1, note: 'Keep the current filters' }],
    conversationContext: { recentMessages: [{ id: 'previous', role: 'user', content: 'history '.repeat(HISTORY.conversationWords) }], sourceGoalIds: ['prior-goal'] },
    scratchpadIndex: Array.from({ length: HISTORY.scratchpadKeys }, (_, i) => 'learning/observation/' + i),
    scratchpad: { supporting: 'prior findings '.repeat(HISTORY.supportingPhrases) },
  }));
  goals.on('recordObservation', () => ({ success: true }));
  goals.on('recordTaskEvidence', msg => { records.push((msg.payload as any).record); return { success: true }; });
  goals.on('readGoalData', () => null);
  goals.on('writeGoalData', () => ({ success: true }));
  goals.on('updateProgress', () => true);
  goals.on('releaseTaskGrant', () => true);
  goals.on('getGoal', () => ({}));
  const jobs = await add(new JobManager());
  await add(new Endpoint('Factory'));
  const store = await add(new Endpoint('AbjectStore'));
  let live = source, saved = source;
  store.on('save', msg => { saved = (msg.payload as any).source; return { success: true }; });
  store.on('getDurableSnapshot', () => ({ source: saved }));
  const target = await add(new Endpoint('Tracker'), source);
  target.on('getSource', () => live);
  target.on('updateSource', msg => { live = (msg.payload as any).source; return { success: true }; });
  target.on('persistSnapshot', () => ({ success: true }));
  target.on('render', () => live.includes('return "updated"') ? 'updated' : 'original');
  await add(new AgentAbject());
  const creator = await add(new ObjectCreator());
  const client = await add(new Endpoint('Client'));
  return {
    prompts, records, client, target, jobs, expectedTurns: script.length, get compressions() { return compressions; },
    run: () => client.call(creator.id, 'modify', { goalId: 'goal', objectId: target.id, prompt: 'Update the tracker header' }),
    async stop() { for (const o of objects.reverse()) await o.stop(); },
  };
}

test('a large modify turn keeps exact draft slices, stages edits and verifies the live revision on the bus', async () => {
  const read = (lineRange: string) => ({ action: 'read_draft', lineRange });
  const editLine = 930, secondEnd = 1320;
  const headerRange = '800-' + editLine;
  const relatedRange = '1200-' + secondEnd;
  const repeatedReads = [read(headerRange), read('825-880')];
  const stagedLine = '    // staged header';
  const f = await fixture([
    [read(headerRange), read(relatedRange)],
    repeatedReads,
    [{ action: 'edit_source', edits: [{ oldText: row(editLine), newText: stagedLine }], more: true }],
    [read('925-' + editLine)],
    [{ action: 'edit_source', edits: [{ oldText: 'return "original"', newText: 'return "updated"' }] }],
    [{ action: 'deploy_update' }],
    [{ action: 'call', target: 'Tracker', method: 'render', payload: {} }],
    [{ action: 'done', result: 'Verified updated header' }],
  ]);
  try {
    const result = await f.run();
    assert.equal(result.success, true, result.error);
    assert.equal(f.compressions, 0);
    assert.equal(f.prompts.length, f.expectedTurns);
    const [first, afterReads, afterRepeat, , afterEdit] = f.prompts;
    assert.ok(first.length < CONTEXT_BUDGET.soft, String(first.length));
    for (const term of ['Keep the existing contacts', 'Keep the current filters', 'prior-goal', 'pattern-9', 'body-0']) assert.ok(first.includes(term), term);
    assert.ok(!first.includes('body-9'));
    for (const n of [editLine, secondEnd]) assert.ok(afterReads.includes(n + '\t' + row(n)));
    assert.equal(afterRepeat.split(row(editLine)).length - 1, 1);
    assert.match(afterRepeat, /Already read from the unchanged draft/);
    assert.ok(afterEdit.includes(editLine + '\t' + stagedLine));
    assert.equal(await f.client.call(f.target.id, 'render'), 'updated');
    assert.equal(f.records[0].activity.repeatedEvidence, repeatedReads.length);
    assert.ok(!f.records[0].injectedKnowledge.some((k: any) => k.id === 'pattern-9'));
  } finally { await f.stop(); }
});

test('jobs slicing the same live source cannot keep earning progress by changing the slice', async () => {
  const code = 'const src = await call("Tracker", "getSource", {});';
  const readAttempts = 6, projectionEnd = 5000;
  const f = await fixture([
    ...Array.from({ length: readAttempts }, (_, i) => [{
      action: 'submit_job', description: 'read slice ' + i, code: code + 'return src.slice(' + i + ', ' + projectionEnd + ');',
    }]),
    [{ action: 'fail', reason: 'test finished' }],
  ]);
  try {
    await f.run();
    assert.equal(f.prompts.length, f.expectedTurns);
    assert.match(f.prompts.at(-1)!, /Repeated source read/);
    assert.equal(f.records[0].activity.evidenceReads, readAttempts);
    assert.equal(f.records[0].activity.repeatedEvidence, readAttempts - 1);
    const mixed = await f.client.call(f.jobs.id, 'submitJob', {
      description: 'read and update', code: code + 'return await call("Tracker", "updateSource", {source: src});',
    });
    assert.equal(mixed.status, 'completed');
    assert.equal(mixed.sourceRevision, undefined);
  } finally { await f.stop(); }
});

test('one draft read joins related UI ranges without duplicating lines or dropping the final range', async () => {
  const sections = [[208, 254], [800, 910], [890, 930], [1442, 1502], [2110, 2125]];
  const beyondEnd = '9999-10000';
  const reads = [
    { action: 'read_draft', lineRanges: sections.map(range => range.join('-')) },
    { action: 'read_draft', lineRanges: [sections[0].join('-'), beyondEnd] },
  ];
  const f = await fixture([
    ...reads.map(action => [action]),
    [{ action: 'fail', reason: 'test finished' }],
  ]);
  try {
    await f.run();
    assert.equal(f.prompts.length, f.expectedTurns);
    const [, afterRead, afterInvalid] = f.prompts;
    const expected = source.split('\n').flatMap((line, i) => {
      const n = i + 1;
      return sections.some(([start, end]) => n >= start && n <= end) ? [n + '\t' + line] : [];
    });
    assert.deepEqual(afterRead.split('\n').filter(line => /^\d+\t    \/\/ row /.test(line)), expected);
    assert.match(afterInvalid, /within lines 1/);
    assert.equal(f.records[0].activity.evidenceReads, reads.length);
    assert.equal(f.records[0].activity.failures, 1);
  } finally { await f.stop(); }
});

test('a draft range beyond the displayed page is still new evidence', async () => {
  const lastRow = header.length + TRACKER_ROWS;
  const f = await fixture([
    [{ action: 'read_draft', lineRange: '1-' + lastRow }],
    [{ action: 'read_draft', lineRange: lastRow + '-' + lastRow }],
    [{ action: 'fail', reason: 'test finished' }],
  ]);
  try {
    await f.run();
    const [, firstPage, afterTail] = f.prompts;
    assert.match(firstPage, /Page exceeds the display limit/);
    assert.ok(!firstPage.includes(row(lastRow)));
    assert.ok(afterTail.includes(row(lastRow)));
    assert.equal(f.records[0].activity.repeatedEvidence, 0);
  } finally { await f.stop(); }
});

test('a clipped getSource job can read the rest through its original payload handle', async () => {
  const f = await fixture([
    [{ action: 'submit_job', description: 'load tracker', code: 'return await call("Tracker", "getSource", {});' }],
    prompt => {
      const hint = prompt.match(/Source result continues with read_chunk id=(res-\d+) offset=(\d+)/);
      if (!hint) return [{ action: 'fail', reason: 'missing continuation' }];
      return [{ action: 'read_chunk', id: hint[1], offset: Number(hint[2]) }];
    },
    [{ action: 'fail', reason: 'test finished' }],
  ]);
  try {
    await f.run();
    const [, firstPage, nextPage] = f.prompts;
    const hint = firstPage.match(/Source result continues with read_chunk id=(res-\d+) offset=(\d+)/);
    assert.ok(hint);
    const offset = Number(hint[2]);
    const nextLine = source.slice(offset).split('\n')[1];
    assert.ok(nextLine && !firstPage.includes(nextLine));
    assert.ok(nextPage.includes(nextLine));
  } finally { await f.stop(); }
});
