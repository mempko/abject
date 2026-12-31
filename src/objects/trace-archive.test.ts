import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TRACE_ARCHIVE_VERSION,
  GENESIS_HASH,
  DEFAULT_PRESERVE_RECENT_TURNS,
  canonicalJson,
  sha256Hex,
  contentAddress,
  isContentHash,
  isArchiveInternalRef,
  formatPruneTombstone,
  TaskTraceArchive,
  pruneConversationWithArchive,
  TraceArchiveStore,
  type PrunableMessage,
  type TraceArchiveSnapshot,
} from './trace-archive.js';

describe('trace-archive helpers', () => {
  it('canonicalJson produces deterministic key-ordered output', () => {
    const a = canonicalJson({ z: 1, a: { d: 4, b: [3, 2, { y: true, x: false }] } });
    const b = canonicalJson({ a: { b: [3, 2, { x: false, y: true }], d: 4 }, z: 1 });
    assert.equal(a, b);
    assert.equal(a, '{"a":{"b":[3,2,{"x":false,"y":true}],"d":4},"z":1}');
  });

  it('contentAddress and isContentHash produce and validate sha256 content hashes', () => {
    const hex = sha256Hex('abject-lossless-trace');
    assert.equal(hex.length, 64);
    const hash = contentAddress('abject-lossless-trace');
    assert.equal(hash, `sha256:${hex}`);
    assert.equal(isContentHash(hash), true);
    assert.equal(isContentHash(GENESIS_HASH), true);
    assert.equal(isContentHash('sha256:not-hex'), false);
    assert.equal(isContentHash('md5:' + '0'.repeat(64)), false);
    assert.equal(isContentHash('res-1'), false);
  });

  it('isArchiveInternalRef isolates archive hashes from agent payload handles', () => {
    const hash = contentAddress('secret-unpruned-content');
    assert.equal(isArchiveInternalRef(hash), true);
    assert.equal(isArchiveInternalRef('res-1'), false);
    assert.equal(isArchiveInternalRef('obs-42'), false);
    assert.equal(isArchiveInternalRef('normal-key'), false);
  });

  it('formatPruneTombstone formats step, handle, and optional summary', () => {
    const t1 = formatPruneTombstone(3, 'res-7');
    assert.match(t1, /^\[pruned step 3/);
    assert.ok(t1.includes('res-7'));
    assert.ok(t1.includes('archived'));

    const t2 = formatPruneTombstone(4, 'obs-2', 'large directory listing');
    assert.ok(t2.includes('obs-2'));
    assert.ok(t2.includes('large directory listing'));

    assert.throws(() => formatPruneTombstone(-1));
  });
});

describe('TaskTraceArchive', () => {
  it('maintains an immutable, hash-chained, content-addressed append-only log', () => {
    const archive = new TaskTraceArchive('task-chain-1', 1000);
    assert.equal(archive.size, 0);
    assert.equal(archive.blobCount, 0);
    assert.equal(archive.headHash, GENESIS_HASH);
    assert.equal(archive.verifyIntegrity().valid, true);

    const h1 = archive.storeBlob('duplicate payload');
    const h2 = archive.storeBlob('duplicate payload');
    assert.equal(h1, h2);
    assert.equal(archive.blobCount, 1);
    assert.equal(archive.readBlob(h1), 'duplicate payload');

    const r0 = archive.recordSystem({
      blocks: [
        { key: 'response-format', stable: true, content: 'Emit JSON actions.' },
        { key: 'prediction', stable: true, content: 'Include expect and confidence.' },
      ],
      taskPrompt: 'Inspect repository and run tests',
      timestamp: 1001,
    });
    assert.equal(r0.seq, 0);
    assert.equal(r0.prevHash, GENESIS_HASH);
    assert.equal(archive.headHash, r0.hash);
    assert.equal(Object.isFrozen(r0), true);
    assert.equal(Object.isFrozen(r0.payload), true);

    const r1 = archive.recordObservation({
      step: 1,
      content: 'Full unpruned observation with 500 lines of diagnostics.',
      agentHandle: 'res-1',
      phase: 'observing',
      timestamp: 1002,
    });
    assert.equal(r1.seq, 1);
    assert.equal(r1.prevHash, r0.hash);
    assert.equal(r1.payload.agentHandle, 'res-1');

    const r2 = archive.recordAssistant({
      step: 1,
      content: [{ type: 'text', text: 'Running unit tests next.' }],
      actions: [{ action: 'verify', full: true }],
      usage: {
        inputTokens: 1200,
        outputTokens: 150,
        cacheReadTokens: 900,
        costUsd: 0.0042,
        model: 'claude-sonnet',
        tier: 'smart',
      },
      timestamp: 1003,
    });
    assert.equal(r2.seq, 2);
    assert.equal(r2.prevHash, r1.hash);

    const predInput = {
      step: 1,
      expect: 'All unit tests pass',
      confidence: 'sure' as const,
      basis: [{ id: 'K1', why: 'tests were green before edit' }],
      patterns: [{ id: 'P1', why: 'verify before declaring done' }],
      lastPrediction: { verdict: 'held' as const, learned: 'schema matched' },
    };
    const r3 = archive.recordPrediction(predInput, 1004);
    assert.equal(r3.seq, 3);
    assert.equal(r3.prevHash, r2.hash);
    // Mutating caller input must not mutate archived record.
    predInput.basis[0].why = 'mutated';
    assert.equal(archive.getPredictions()[0].basis?.[0].why, 'tests were green before edit');

    const r4 = archive.recordCompaction({
      step: 2,
      strategy: 'sliding-window',
      beforeTokens: 40000,
      afterTokens: 12000,
      summary: 'Compacted turns 1-2',
      archivedRange: { fromIndex: 1, toIndex: 3 },
      timestamp: 1005,
    });
    assert.equal(r4.seq, 4);
    assert.equal(r4.prevHash, r3.hash);

    const r5 = archive.recordEvent({
      step: 2,
      eventType: 'tier_switch',
      detail: { from: 'smart', to: 'balanced' },
      timestamp: 1006,
    });
    assert.equal(r5.seq, 5);
    assert.equal(r5.prevHash, r4.hash);
    assert.equal(archive.size, 6);
    assert.equal(archive.headHash, r5.hash);

    const integrity = archive.verifyIntegrity();
    assert.equal(integrity.valid, true);
    assert.equal(integrity.recordCount, 6);
    assert.equal(integrity.errors.length, 0);

    const unpruned = archive.getUnprunedMessages();
    assert.ok(unpruned.some(m => m.role === 'user' && m.content.includes('500 lines of diagnostics')));
    assert.ok(unpruned.some(m => m.role === 'assistant' && m.content.includes('Running unit tests next.')));

    const transcript = archive.formatLosslessTranscript({
      includeSystem: true,
      includeUsage: true,
      includePredictions: true,
      includePruneEvents: true,
    });
    assert.ok(transcript.includes('500 lines of diagnostics'));
    assert.ok(transcript.includes('Running unit tests next.'));
    assert.ok(transcript.includes('All unit tests pass'));

    const capped = archive.formatLosslessTranscript({ maxChars: 120 });
    assert.ok(capped.length <= 160);
  });

  it('exports and imports verified snapshots and rejects tampered snapshots', () => {
    const archive = new TaskTraceArchive('task-snap-1', 2000);
    archive.recordObservation({ step: 1, content: 'Original output payload', agentHandle: 'res-1', timestamp: 2001 });
    archive.recordAssistant({ step: 1, content: 'Acknowledged.', timestamp: 2002 });
    archive.recordPrediction({ step: 1, expect: 'Snapshot stays intact', confidence: 'sure' }, 2003);

    const snap = archive.exportSnapshot();
    assert.equal(snap.version, TRACE_ARCHIVE_VERSION);
    assert.equal(snap.taskId, 'task-snap-1');
    assert.equal(Object.isFrozen(snap), true);

    const restored = TaskTraceArchive.importSnapshot(snap);
    assert.equal(restored.headHash, archive.headHash);
    assert.equal(restored.size, archive.size);
    assert.equal(restored.blobCount, archive.blobCount);
    assert.equal(restored.verifyIntegrity().valid, true);
    assert.equal(restored.getPredictions().length, 1);

    // Tampered blob content must be rejected.
    const tamperedBlob: TraceArchiveSnapshot = JSON.parse(JSON.stringify(snap));
    const firstBlobHash = Object.keys(tamperedBlob.blobs)[0];
    (tamperedBlob.blobs as Record<string, string>)[firstBlobHash] = 'tampered content';
    assert.throws(() => TaskTraceArchive.importSnapshot(tamperedBlob));

    // Tampered headHash must be rejected.
    const tamperedHead: TraceArchiveSnapshot = JSON.parse(JSON.stringify(snap));
    (tamperedHead as { headHash: string }).headHash = GENESIS_HASH;
    assert.throws(() => TaskTraceArchive.importSnapshot(tamperedHead));

    // Tampered record timestamp breaks hash chain and must be rejected.
    const tamperedRecord: TraceArchiveSnapshot = JSON.parse(JSON.stringify(snap));
    (tamperedRecord.records[0] as { timestamp: number }).timestamp = 999999;
    assert.throws(() => TaskTraceArchive.importSnapshot(tamperedRecord));
  });

  it('enforces Design-by-Contract preconditions', () => {
    assert.throws(() => new TaskTraceArchive(''));
    assert.throws(() => new TaskTraceArchive('ok', -1));
    const archive = new TaskTraceArchive('task-dbc', 100);
    assert.throws(() => archive.recordObservation({ step: -1, content: 'bad' }));
    assert.throws(() => archive.recordPrediction({ step: 0, expect: '', confidence: 'sure' }));
    assert.throws(() => archive.recordCompaction({ step: 0, strategy: '' }));
    assert.throws(() => archive.recordEvent({ eventType: '', detail: {} }));
  });
});

describe('pruneConversationWithArchive', () => {
  it('prunes targeted old observations while protecting system, initial task, and recent turns and keeping lossless archive intact', () => {
    const archive = new TaskTraceArchive('task-prune-1', 3000);
    const secretOldBody = 'VERY_LARGE_OLD_OBSERVATION_BODY_FOR_REVIEWER_ONLY';
    const recentBody = 'RECENT_TURN_MUST_NOT_BE_PRUNED';

    archive.recordObservation({ step: 1, content: secretOldBody, agentHandle: 'res-1', timestamp: 3001 });
    archive.recordAssistant({ step: 1, content: 'Step 1 action', timestamp: 3002 });
    archive.recordObservation({ step: 2, content: 'Step 2 verbose output [obs-2]', agentHandle: 'obs-2', timestamp: 3003 });
    archive.recordAssistant({ step: 2, content: 'Step 2 action', timestamp: 3004 });
    archive.recordObservation({ step: 3, content: recentBody, agentHandle: 'res-3', timestamp: 3005 });
    archive.recordAssistant({ step: 3, content: 'Step 3 action', timestamp: 3006 });
    archive.recordObservation({ step: 4, content: 'Step 4 latest output', agentHandle: 'res-4', timestamp: 3007 });
    archive.recordPrediction({ step: 1, expect: 'Prediction survives pruning', confidence: 'likely' }, 3008);

    const messages: PrunableMessage[] = [
      { role: 'system', content: 'System prompt must stay protected' },
      { role: 'user', content: 'Initial task prompt must stay protected', step: 0 },
      { role: 'user', content: secretOldBody, step: 1, handle: 'res-1' },
      { role: 'assistant', content: 'Step 1 action', step: 1 },
      { role: 'user', content: 'Step 2 verbose output [obs-2]', step: 2, handle: 'obs-2' },
      { role: 'assistant', content: 'Step 2 action', step: 2 },
      { role: 'user', content: recentBody, step: 3, handle: 'res-3' },
      { role: 'assistant', content: 'Step 3 action', step: 3 },
      { role: 'user', content: 'Step 4 latest output', step: 4, handle: 'res-4' },
    ];

    const snapshotBefore = JSON.stringify(messages);
    assert.equal(DEFAULT_PRESERVE_RECENT_TURNS, 2);

    const result = pruneConversationWithArchive(
      archive,
      messages,
      {
        dropHandles: ['res-1', 'res-3', 'res-4'],
        dropBeforeStep: 3,
        summary: 'already extracted findings',
        reason: 'context diet',
      },
      { currentStep: 4, preserveRecentTurns: 2, timestamp: 3010 },
    );

    // Input messages must remain completely unmutated.
    assert.equal(JSON.stringify(messages), snapshotBefore);
    // Message array length stays equal (in-place tombstones).
    assert.equal(result.messages.length, messages.length);

    // System prompt and initial task prompt are untouched.
    assert.equal(result.messages[0].content, 'System prompt must stay protected');
    assert.equal(result.messages[1].content, 'Initial task prompt must stay protected');

    // Step 1 and step 2 messages are tombstoned.
    assert.match(String(result.messages[2].content), /^\[pruned step 1/);
    assert.ok(String(result.messages[2].content).includes('res-1'));
    assert.match(String(result.messages[4].content), /^\[pruned step 2/);
    assert.ok(String(result.messages[4].content).includes('obs-2'));
    assert.ok(result.prunedCount >= 2);
    assert.ok(result.droppedHandles.includes('res-1'));
    assert.ok(result.droppedHandles.includes('obs-2'));

    // Recent turns (steps 3 and 4) are protected even though res-3 and res-4 were requested.
    assert.equal(result.messages[6].content, recentBody);
    assert.equal(result.messages[8].content, 'Step 4 latest output');
    assert.ok(result.skippedProtected.length > 0);

    // Out-of-tree archive still has the full unpruned content, prune audit event, and predictions.
    assert.equal(archive.getPruneEvents().length, 1);
    assert.equal(result.record.kind, 'prune');
    assert.equal(archive.verifyIntegrity().valid, true);
    const fullTranscript = archive.formatLosslessTranscript({ includePruneEvents: true, includePredictions: true });
    assert.ok(fullTranscript.includes(secretOldBody));
    assert.ok(fullTranscript.includes('Prediction survives pruning'));
    for (const droppedHash of result.record.payload.droppedContentHashes) {
      assert.ok(archive.readBlob(droppedHash) !== undefined);
    }

    // Re-running prune on already-tombstoned messages is idempotent.
    const second = pruneConversationWithArchive(
      archive,
      result.messages,
      { dropBeforeStep: 3 },
      { currentStep: 4, preserveRecentTurns: 2, timestamp: 3011 },
    );
    assert.equal(second.prunedCount, 0);
  });
});

describe('TraceArchiveStore', () => {
  it('manages per-task archives with bounded LRU eviction and snapshot round-trip', () => {
    const store = new TraceArchiveStore({ maxTasks: 2 });
    assert.equal(store.size, 0);

    const a1 = store.getOrCreate('task-1', 100);
    a1.recordObservation({ step: 1, content: 'Task 1 observation', timestamp: 101 });
    const a2 = store.getOrCreate('task-2', 200);
    a2.recordObservation({ step: 1, content: 'Task 2 observation', timestamp: 201 });

    assert.equal(store.size, 2);
    assert.equal(store.has('task-1'), true);
    assert.equal(store.has('task-2'), true);

    // Creating a 3rd task evicts the oldest task.
    const a3 = store.getOrCreate('task-3', 300);
    a3.recordObservation({ step: 1, content: 'Task 3 observation', timestamp: 301 });
    assert.equal(store.size, 2);
    assert.equal(store.has('task-1'), false);
    assert.equal(store.has('task-2'), true);
    assert.equal(store.has('task-3'), true);
    assert.deepEqual(store.listTaskIds(), ['task-2', 'task-3']);

    // Lossless transcript, integrity verification, export, delete, and re-import.
    const t2 = store.getLosslessTranscript('task-2');
    assert.ok(t2 && t2.includes('Task 2 observation'));
    assert.equal(store.verifyTask('task-2')?.valid, true);
    assert.equal(store.verifyTask('missing'), undefined);

    const exported = store.exportTask('task-2');
    assert.ok(exported);
    assert.equal(store.delete('task-2'), true);
    assert.equal(store.has('task-2'), false);

    const reimported = store.importTask(exported);
    assert.equal(reimported.verifyIntegrity().valid, true);
    assert.equal(store.has('task-2'), true);
    store.checkInvariants();
  });
});

describe('AgentAbject trace-archive wiring', () => {
  it('reconstructs pruned turns via getTaskTranscript({ lossless: true }) and cleans up on releaseTask', async () => {
    const { AgentAbject } = await import('./agent-abject.js');
    const { Abject } = await import('../core/abject.js');
    const { request } = await import('../core/message.js');
    const { MessageBus } = await import('../runtime/message-bus.js');

    class RuntimeFixture extends AgentAbject {
      protected override async onInit(): Promise<void> {}
    }
    class Caller extends Abject {
      results: any[] = [];
      constructor() {
        super({
          manifest: {
            name: 'TraceFixtureAgent',
            version: '1',
            description: 'trace archive wiring test agent',
            interface: { id: 'abjects:trace-fixture', name: 'TraceFixture', description: 'test', methods: [] },
          },
        });
        this.on('taskResult', (m) => { this.results.push(m.payload); });
      }
      call(to: Parameters<typeof request>[1], method: string, payload: unknown): Promise<any> {
        return this.request(request(this.id, to, method, payload));
      }
    }

    const bus = new MessageBus();
    const runtime: any = new RuntimeFixture();
    const caller = new Caller();
    await runtime.init(bus);
    await caller.init(bus);
    try {
      runtime.runStateMachine = async (e: any) => {
        e.state.step = 1;
        e.state.observation = 'UNIQUE_PRUNED_OBSERVATION_ALPHA';
        runtime.addObservationToConversation(e);

        const assistantReply = '{"action":"read","path":"archived-detail.ts"}';
        e.state.llmMessages.push({ role: 'assistant', content: assistantReply });
        runtime.traceArchiveFor(e.state)?.recordAssistant({
          step: 1,
          content: assistantReply,
        });

        e.state.lastAction = { action: 'read', path: 'archived-detail.ts' };
        e.state.lastResult = { success: true, data: 'UNIQUE_PRUNED_RESULT_BETA' };
        runtime.addActionResultToConversation(e);

        // Simulate pruning/compaction dropping earlier turns from active llmMessages.
        e.state.step = 2;
        e.state.llmMessages = [
          { role: 'user', content: '[Earlier turns compacted]' },
          { role: 'user', content: 'FINAL_TURN_GAMMA' },
        ];
        runtime.traceArchiveFor(e.state)?.recordCompaction({
          step: 2,
          strategy: 'local_drop_middle',
          archivedRange: { fromIndex: 0, toIndex: 3 },
        });

        runtime.checkInvariants();
        e.state.phase = 'done';
        e.state.result = 'archive-ok';
      };

      await caller.call(runtime.id, 'registerAgent', { name: 'TraceFixtureAgent', config: { maxSteps: 5 } });
      await caller.call(runtime.id, 'startTask', { taskId: 'trace-task-1', task: 'verify lossless archive' });
      for (let n = 0; n < 100 && !caller.results.length; n++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      assert.equal(caller.results.length, 1);
      assert.equal(caller.results[0].success, true);

      const regular = await caller.call(runtime.id, 'getTaskTranscript', { taskId: 'trace-task-1' });
      assert.ok(regular);
      assert.equal(regular.lossless, undefined);
      assert.equal(regular.transcript.includes('UNIQUE_PRUNED_OBSERVATION_ALPHA'), false);
      assert.equal(regular.transcript.includes('UNIQUE_PRUNED_RESULT_BETA'), false);
      assert.equal(regular.transcript.includes('FINAL_TURN_GAMMA'), true);

      const lossless = await caller.call(runtime.id, 'getTaskTranscript', { taskId: 'trace-task-1', lossless: true });
      assert.ok(lossless);
      assert.equal(lossless.lossless, true);
      assert.equal(lossless.transcript.includes('UNIQUE_PRUNED_OBSERVATION_ALPHA'), true);
      assert.equal(lossless.transcript.includes('archived-detail.ts'), true);
      assert.equal(lossless.transcript.includes('UNIQUE_PRUNED_RESULT_BETA'), true);
      assert.equal(lossless.transcript.includes('local_drop_middle'), true);

      assert.equal(runtime.traceArchives.has('trace-task-1'), true);
      await caller.call(runtime.id, 'releaseTask', { taskId: 'trace-task-1' });
      assert.equal(runtime.traceArchives.has('trace-task-1'), false);
    } finally {
      await caller.stop();
      await runtime.stop();
    }
  });

  it('preserves privacy gating on getTaskTranscript({ lossless: true }) for hidden private tasks', async () => {
    const { AgentAbject } = await import('./agent-abject.js');
    const { Abject } = await import('../core/abject.js');
    const { request } = await import('../core/message.js');
    const { MessageBus } = await import('../runtime/message-bus.js');

    class RuntimeFixture extends AgentAbject {
      protected override async onInit(): Promise<void> {}
    }
    class Caller extends Abject {
      constructor() {
        super({
          manifest: {
            name: 'TraceOutsiderAgent',
            version: '1',
            description: 'outsider caller for trace privacy test',
            interface: { id: 'abjects:trace-outsider', name: 'TraceOutsider', description: 'test', methods: [] },
          },
        });
      }
      call(to: Parameters<typeof request>[1], method: string, payload: unknown): Promise<any> {
        return this.request(request(this.id, to, method, payload));
      }
    }

    const bus = new MessageBus();
    const runtime: any = new RuntimeFixture();
    const caller = new Caller();
    await runtime.init(bus);
    await caller.init(bus);
    try {
      runtime.traceArchives.getOrCreate('priv-trace-1').recordObservation({
        step: 1,
        content: 'TOP_SECRET_PRIVATE_OBSERVATION',
        phase: 'observe',
      });
      const privEntry: any = {
        state: { id: 'priv-trace-1', task: 'secret task', phase: 'done', result: 'secret-result', step: 1, maxSteps: 5, llmMessages: [] },
        agentId: 'agent-1',
        callerId: caller.id,
        config: { terminalActions: {} },
        private: true,
        finished: true,
      };
      runtime.taskEntries.set('priv-trace-1', privEntry);
      runtime.taskVisibility = () => async () => false;

      const denied = await caller.call(runtime.id, 'getTaskTranscript', { taskId: 'priv-trace-1', lossless: true });
      assert.equal(denied.private, true);
      assert.equal(typeof denied.error, 'string');
      assert.equal(denied.transcript, undefined);
      assert.equal(denied.lossless, undefined);
      assert.equal(JSON.stringify(denied).includes('TOP_SECRET_PRIVATE_OBSERVATION'), false);

      runtime.taskVisibility = () => async () => true;
      const allowed = await caller.call(runtime.id, 'getTaskTranscript', { taskId: 'priv-trace-1', lossless: true });
      assert.equal(allowed.lossless, true);
      assert.equal(allowed.transcript.includes('TOP_SECRET_PRIVATE_OBSERVATION'), true);
    } finally {
      await caller.stop();
      await runtime.stop();
    }
  });

  it('safely skips or normalizes trace archive hooks for synthetic TaskEntry objects missing id or step', async () => {
    const { AgentAbject } = await import('./agent-abject.js');
    const runtime: any = new AgentAbject();

    const missingIdEntry: any = {
      state: {
        task: 'synthetic missing-id task',
        llmMessages: [],
        observation: 'synthetic observation',
        lastAction: { action: 'read', path: 'x.ts' },
        lastResult: { success: true, data: 'synthetic result' },
      },
      config: { terminalActions: {} },
    };
    runtime.addObservationToConversation(missingIdEntry);
    runtime.addActionResultToConversation(missingIdEntry);
    assert.equal(runtime.traceArchives.size, 0);

    const missingStepEntry: any = {
      state: {
        id: 'synth-missing-step',
        task: 'synthetic missing-step task',
        llmMessages: [],
        lastAction: { action: 'read', path: 'y.ts' },
        lastResult: { success: true, data: 'step-normalized result' },
      },
      config: { terminalActions: {} },
    };
    runtime.addActionResultToConversation(missingStepEntry);
    assert.equal(runtime.traceArchives.has('synth-missing-step'), true);
    assert.equal(runtime.traceArchives.verifyTask('synth-missing-step')?.valid, true);
    assert.ok(runtime.traceArchives.getLosslessTranscript('synth-missing-step')?.includes('step-normalized result'));
  });
});
