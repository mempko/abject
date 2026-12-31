import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ImagePart, ReasoningPart } from '../llm/provider.js';
import {
  CompactionCircuitBreaker,
  DEFAULT_IMAGE_STRIP_REASON,
  DEFAULT_MAX_CONSECUTIVE_OVERFLOWS,
  DEFAULT_MIN_COMPACTION_REDUCTION,
  INTERRUPTED_CHILD_ERROR,
  REASONING_OMITTED_MARKER,
  classifyProviderFault,
  estimateImageBytes,
  formatModelKey,
  hasImageParts,
  reconcileChildren,
  repairToolPairs,
  stripImages,
  stripReasoning,
  type ChildDelegationRecord,
  type HealableMessage,
} from './message-healing.js';

const THINKING_BLOCK: ReasoningPart = {
  type: 'thinking',
  thinking: 'step-by-step reasoning',
  signature: 'sig_abc123',
};

const REDACTED_BLOCK: ReasoningPart = {
  type: 'redacted_thinking',
  data: 'opaque-redacted-payload',
};

function makeImage(byteCount: number, mediaType: ImagePart['mediaType'] = 'image/png'): ImagePart {
  return {
    type: 'image',
    mediaType,
    data: Buffer.alloc(byteCount, 0x41).toString('base64'),
  };
}

describe('classifyProviderFault', () => {
  it('classifies context overflow, image rejection, role order, and other errors', () => {
    assert.equal(
      classifyProviderFault(new Error('CONTEXT_OVERFLOW: prompt is too long: 210000 tokens > 200000 maximum')),
      'context_overflow',
    );
    assert.equal(
      classifyProviderFault(new Error('HTTP 400: Could not process image: image exceeds 5 MB maximum')),
      'image_rejection',
    );
    assert.equal(
      classifyProviderFault(new Error('HTTP 400: messages: roles must alternate between user and assistant')),
      'role_order',
    );
    assert.equal(
      classifyProviderFault(new Error('ECONNRESET: socket hang up')),
      'other',
    );
  });
});

describe('formatModelKey & stripReasoning', () => {
  it('normalizes structured and string model keys', () => {
    assert.equal(formatModelKey(undefined), undefined);
    assert.equal(formatModelKey('   '), undefined);
    assert.equal(formatModelKey({}), undefined);
    assert.equal(formatModelKey('anthropic|claude-opus|smart'), 'anthropic|claude-opus|smart');
    assert.equal(
      formatModelKey({ provider: 'anthropic', model: 'claude-opus', tier: 'smart' }),
      'anthropic|claude-opus|smart',
    );
  });

  it('preserves same-tier/same-model reasoning by reference for KV-cache prefix stability', () => {
    const assistantMsg: HealableMessage & { predictionTag?: string } = {
      role: 'assistant',
      content: '{"action":"done"}',
      thinking: [THINKING_BLOCK],
      provider: 'anthropic',
      model: 'claude-opus',
      tier: 'smart',
      predictionTag: 'keep-me',
    };
    const messages: Array<HealableMessage & { predictionTag?: string }> = [
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'Do task' },
      assistantMsg,
    ];

    const res = stripReasoning(messages, { provider: 'anthropic', model: 'claude-opus', tier: 'smart' });
    assert.equal(res.changed, false);
    assert.equal(res.strippedMessages, 0);
    assert.equal(res.strippedBlocks, 0);
    assert.strictEqual(res.messages[2], assistantMsg);
    assert.deepEqual(res.messages[2].thinking, [THINKING_BLOCK]);
  });

  it('strips field and inline reasoning on tier/model switch without mutating inputs', () => {
    const smartMsg: HealableMessage & { cacheBreakpoint?: boolean } = {
      role: 'assistant',
      content: [
        THINKING_BLOCK,
        REDACTED_BLOCK,
        { type: 'text', text: 'Answer text' },
      ],
      thinking: [THINKING_BLOCK],
      modelKey: { provider: 'anthropic', model: 'claude-opus', tier: 'smart' },
      cacheBreakpoint: true,
    };
    const balancedMsg: HealableMessage = {
      role: 'assistant',
      content: 'Already balanced',
      thinking: [THINKING_BLOCK],
      modelKey: { provider: 'anthropic', model: 'claude-sonnet', tier: 'balanced' },
    };
    const messages = [smartMsg, balancedMsg];

    const res = stripReasoning(messages, { provider: 'anthropic', model: 'claude-sonnet', tier: 'balanced' });
    assert.equal(res.changed, true);
    assert.equal(res.strippedMessages, 1);
    assert.equal(res.strippedBlocks, 3);

    assert.equal(res.messages[0].thinking, undefined);
    assert.deepEqual(res.messages[0].content, [{ type: 'text', text: 'Answer text' }]);
    assert.equal(res.messages[0].cacheBreakpoint, true);
    assert.strictEqual(res.messages[1], balancedMsg);

    // Input message was not mutated.
    assert.equal(smartMsg.thinking?.length, 1);
    assert.equal(Array.isArray(smartMsg.content) ? smartMsg.content.length : 0, 3);
  });

  it('inserts fallback text when an assistant array message held only thinking blocks', () => {
    const onlyThinking: HealableMessage = {
      role: 'assistant',
      content: [THINKING_BLOCK, REDACTED_BLOCK],
      tier: 'smart',
    };
    const res = stripReasoning([onlyThinking], { tier: 'balanced' });
    assert.equal(res.changed, true);
    assert.equal(res.strippedBlocks, 2);
    assert.deepEqual(res.messages[0].content, [{ type: 'text', text: REASONING_OMITTED_MARKER }]);
  });

  it('is fail-closed on untagged messages by default and supports preserveUntagged and strip-all', () => {
    const untagged: HealableMessage = {
      role: 'assistant',
      content: 'hi',
      thinking: [THINKING_BLOCK],
    };

    const failClosed = stripReasoning([untagged], { tier: 'smart' });
    assert.equal(failClosed.changed, true);
    assert.equal(failClosed.messages[0].thinking, undefined);

    const preserved = stripReasoning([untagged], { tier: 'smart' }, { preserveUntagged: true });
    assert.equal(preserved.changed, false);
    assert.strictEqual(preserved.messages[0], untagged);

    const stripAll = stripReasoning([
      { role: 'assistant', content: 'ok', thinking: [THINKING_BLOCK], tier: 'smart' },
    ]);
    assert.equal(stripAll.changed, true);
    assert.equal(stripAll.messages[0].thinking, undefined);
  });
});

describe('estimateImageBytes, hasImageParts & stripImages', () => {
  it('estimates decoded byte length for raw base64 and data URIs', () => {
    const img100 = makeImage(100);
    assert.equal(estimateImageBytes(img100), 100);
    const img3 = makeImage(3);
    assert.equal(estimateImageBytes(img3), 3);
    const img1 = makeImage(1);
    assert.equal(estimateImageBytes(img1), 1);
    assert.equal(
      estimateImageBytes({ data: `data:image/png;base64,${img100.data}` }),
      100,
    );
    assert.equal(estimateImageBytes({ data: '   ' }), 0);
  });

  it('replaces all images with diagnostic markers when maxImageBytes is omitted', () => {
    const untouched: HealableMessage = { role: 'user', content: 'plain text' };
    const withImage: HealableMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'Screenshot:' },
        makeImage(64),
        { type: 'text', text: 'end' },
      ],
    };
    const input = [untouched, withImage];
    assert.equal(hasImageParts(input), true);

    const res = stripImages(input);
    assert.equal(res.changed, true);
    assert.equal(res.strippedImages, 1);
    assert.equal(res.strippedMessages, 1);
    assert.equal(hasImageParts(res.messages), false);
    assert.strictEqual(res.messages[0], untouched);
    assert.deepEqual(res.messages[1].content, [
      { type: 'text', text: 'Screenshot:' },
      { type: 'text', text: `[image omitted: ${DEFAULT_IMAGE_STRIP_REASON}]` },
      { type: 'text', text: 'end' },
    ]);
    // Input was not mutated.
    assert.equal(hasImageParts(input), true);
  });

  it('selectively strips only images exceeding maxImageBytes with custom markers', () => {
    const small = makeImage(32);
    const large = makeImage(512);
    const msg: HealableMessage = {
      role: 'user',
      content: [small, large],
    };

    const res = stripImages([msg], {
      reason: 'oversized screenshot',
      maxImageBytes: 100,
      formatMarker: (_p, reason, bytes) => `[image omitted: ${reason} (${bytes}B)]`,
    });
    assert.equal(res.changed, true);
    assert.equal(res.strippedImages, 1);
    assert.equal(hasImageParts(res.messages), true);
    assert.deepEqual(res.messages[0].content, [
      small,
      { type: 'text', text: '[image omitted: oversized screenshot (512B)]' },
    ]);

    assert.throws(() => stripImages([msg], { maxImageBytes: -1 }));
  });
});

describe('reconcileChildren & repairToolPairs', () => {
  it('preserves done and detailed error children while marking unfinished children interrupted', () => {
    const doneChild: ChildDelegationRecord = {
      taskId: 'child-done',
      agentName: 'WebAgent',
      status: 'done',
      result: { ok: true },
    };
    const failedChild: ChildDelegationRecord = {
      taskId: 'child-err',
      agentName: 'ExternalCreator',
      status: 'error',
      error: 'Explicit failure reason',
    };
    const runningChild: ChildDelegationRecord = {
      taskId: 'child-run',
      agentName: 'ObjectAgent',
      status: 'running',
      sessionId: 'sess-42',
    };
    const pendingChild: ChildDelegationRecord = {
      taskId: 'child-pend',
      status: 'pending',
    };

    const res = reconcileChildren([doneChild, failedChild, runningChild, pendingChild]);
    assert.equal(res.changed, true);
    assert.equal(res.preservedDone, 1);
    assert.equal(res.interrupted.length, 2);
    assert.strictEqual(res.children[0], doneChild);
    assert.strictEqual(res.children[1], failedChild);
    assert.equal(res.children[2].status, 'error');
    assert.equal(res.children[2].error, INTERRUPTED_CHILD_ERROR);
    assert.equal(res.children[3].status, 'error');
    assert.equal(res.children[3].error, INTERRUPTED_CHILD_ERROR);
    // Input child was not mutated.
    assert.equal(runningChild.status, 'running');
  });

  it('repairs leading assistant, stray system, consecutive roles, dangling assistant, and interrupted children idempotently', () => {
    const messages: HealableMessage[] = [
      { role: 'system', content: 'Static base prompt' },
      { role: 'system', content: 'Knowledge prompt' },
      { role: 'assistant', content: 'Step 1 action' },
      { role: 'assistant', content: 'Step 2 action' },
      { role: 'user', content: 'Obs A', cacheBreakpoint: true },
      { role: 'system', content: 'Mid-run reminder' },
      { role: 'user', content: [{ type: 'text', text: 'Obs B' }, makeImage(16)] },
      { role: 'assistant', content: 'Step 3 dangling action' },
    ];
    const children: ChildDelegationRecord[] = [
      { taskId: 'c1', agentName: 'ScrumWorker', status: 'done', result: 'ok' },
      { taskId: 'c2', agentName: 'CodeWorker', status: 'running', sessionId: 's-99' },
    ];

    const r1 = repairToolPairs(messages, children);
    assert.equal(r1.changed, true);
    assert.equal(r1.repairs.insertedLeadingUser, 1);
    assert.equal(r1.repairs.insertedMissingObservations, 1);
    assert.equal(r1.repairs.relocatedSystemMessages, 1);
    assert.equal(r1.repairs.mergedConsecutiveUsers, 2);
    assert.equal(r1.repairs.repairedDanglingAssistant, 1);
    assert.equal(r1.repairs.notifiedInterruptedChildren, 1);

    // Leading system messages stay verbatim.
    assert.equal(r1.messages[0].role, 'system');
    assert.equal(r1.messages[0].content, 'Static base prompt');
    assert.equal(r1.messages[1].role, 'system');
    assert.equal(r1.messages[1].content, 'Knowledge prompt');

    // Merged user turn preserves cacheBreakpoint and image part.
    const mergedUser = r1.messages.find((m) => m.role === 'user' && Array.isArray(m.content));
    assert.ok(mergedUser);
    assert.equal(mergedUser.cacheBreakpoint, true);

    // Trailing user turn notes both dangling assistant and interrupted child c2.
    const last = r1.messages[r1.messages.length - 1];
    assert.equal(last.role, 'user');
    assert.equal(typeof last.content, 'string');
    assert.ok((last.content as string).includes('c2'));
    assert.ok((last.content as string).includes('s-99'));

    // Reconciled children preserve c1 and mark c2 interrupted.
    assert.equal(r1.reconciledChildren[0].status, 'done');
    assert.equal(r1.reconciledChildren[1].status, 'error');
    assert.equal(r1.reconciledChildren[1].error, INTERRUPTED_CHILD_ERROR);

    // Idempotent on second pass.
    const r2 = repairToolPairs(r1.messages, r1.reconciledChildren);
    assert.equal(r2.changed, false);
    assert.equal(r2.interruptedChildren.length, 0);
    assert.deepEqual(r2.messages, r1.messages);
  });

  it('returns changed=false for empty or already-valid conversations', () => {
    const empty = repairToolPairs([]);
    assert.equal(empty.changed, false);
    assert.deepEqual(empty.messages, []);

    const valid: HealableMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
    ];
    const res = repairToolPairs(valid, [{ taskId: 'done-1', status: 'done' }]);
    assert.equal(res.changed, false);
    assert.deepEqual(res.messages, valid);
  });
});

describe('CompactionCircuitBreaker', () => {
  it('allows compaction until reduction falls below the 15% threshold', () => {
    const breaker = new CompactionCircuitBreaker();
    assert.equal(breaker.minReductionRatio, DEFAULT_MIN_COMPACTION_REDUCTION);
    assert.equal(breaker.maxConsecutiveOverflows, DEFAULT_MAX_CONSECUTIVE_OVERFLOWS);
    assert.deepEqual(breaker.canCompact(), { allowed: true, fallback: 'llm' });

    // Exactly 15% reduction passes.
    const ok = breaker.recordCompactionSuccess(10_000, 8_500);
    assert.equal(ok.tripped, false);
    assert.equal(breaker.canCompact().allowed, true);

    // 10% reduction trips rejected_compaction.
    const tripped = breaker.recordCompactionSuccess(10_000, 9_000);
    assert.equal(tripped.tripped, true);
    assert.equal(tripped.reason, 'rejected_compaction');
    assert.equal(tripped.trigger, 'insufficient_reduction');
    assert.equal(tripped.fallback, 'local_truncation');

    const decision = breaker.canCompact();
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, 'rejected_compaction');
    assert.equal(decision.fallback, 'local_truncation');
  });

  it('trips immediately on LLM.compress failure and preserves original trigger', () => {
    const breaker = new CompactionCircuitBreaker();
    const state = breaker.recordCompactionFailure(new Error('503 service unavailable'));
    assert.equal(state.tripped, true);
    assert.equal(state.reason, 'rejected_compaction');
    assert.equal(state.trigger, 'compression_error');
    assert.ok(state.detail?.includes('503 service unavailable'));

    // Subsequent ineffective compaction does not overwrite the root-cause trigger.
    const after = breaker.recordCompactionSuccess(1000, 999);
    assert.equal(after.trigger, 'compression_error');
  });

  it('trips on consecutive overflows after compaction and resets streak on turn success', () => {
    const breaker = new CompactionCircuitBreaker({ maxConsecutiveOverflows: 2 });

    // Cycle 1: compaction succeeds, then overflows.
    breaker.recordCompactionSuccess(10_000, 6_000);
    let state = breaker.recordContextOverflow();
    assert.equal(state.tripped, false);
    assert.equal(state.consecutiveOverflows, 1);

    // A successful turn clears the streak.
    breaker.recordTurnSuccess();
    assert.equal(breaker.getState().consecutiveOverflows, 0);

    // Two consecutive overflow-after-compaction cycles trip the breaker.
    breaker.recordCompactionSuccess(10_000, 6_000);
    breaker.recordContextOverflow();
    breaker.recordCompactionSuccess(6_000, 4_000);
    state = breaker.recordContextOverflow();
    assert.equal(state.tripped, true);
    assert.equal(state.reason, 'rejected_compaction');
    assert.equal(state.trigger, 'consecutive_overflows');
    assert.equal(breaker.canCompact().fallback, 'local_truncation');
  });

  it('round-trips through TaskSession snapshots, supports reset, and enforces contracts', () => {
    const breaker = new CompactionCircuitBreaker();
    breaker.recordCompactionFailure('quota exceeded');
    const snap = breaker.toSnapshot();
    assert.equal(snap.version, 1);
    assert.equal(snap.tripped, true);

    const restored = CompactionCircuitBreaker.fromSnapshot(snap);
    assert.equal(restored.isTripped(), true);
    assert.equal(restored.canCompact().reason, 'rejected_compaction');
    assert.equal(restored.getState().trigger, 'compression_error');

    restored.reset();
    assert.equal(restored.isTripped(), false);
    assert.equal(restored.canCompact().allowed, true);
    assert.equal(restored.getState().attempts, 0);

    assert.throws(() => new CompactionCircuitBreaker({ minReductionRatio: 0 }));
    assert.throws(() => new CompactionCircuitBreaker({ minReductionRatio: 1 }));
    assert.throws(() => new CompactionCircuitBreaker({ maxConsecutiveOverflows: 0 }));
    assert.throws(() => restored.recordCompactionSuccess(0, 0));
  });
});

describe('AgentAbject message-healing and compaction circuit-breaker wiring', () => {
  async function createHarness() {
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
            name: 'HealFixtureAgent',
            version: '1',
            description: 'message healing wiring test agent',
            interface: { id: 'abjects:heal-fixture' as any, name: 'HealFixture', description: 'test', methods: [] },
          },
        });
        this.on('taskResult', (m) => { this.results.push(m.payload); });
      }
      call(to: Parameters<typeof request>[1], method: string, payload: unknown): Promise<any> {
        return this.request(request(this.id, to, method, payload));
      }
    }
    class FakeLLM extends Abject {
      streamCalls: any[] = [];
      compressCalls: any[] = [];
      onStream: (payload: any, callIndex: number) => Promise<any> = async () => ({
        content: '{"action":"done","result":"ok","expect":"done","confidence":"sure"}',
        usage: { inputTokens: 100, outputTokens: 20 },
        execution: { model: 'test-model' },
      });
      onCompress: (payload: any, callIndex: number) => Promise<any> = async (p) => ({
        messages: p.messages,
        originalChars: 1000,
        compressedChars: 500,
        methods: ['summary'],
      });
      constructor() {
        super({
          manifest: {
            name: 'LLM',
            version: '1',
            description: 'fake llm for message healing integration tests',
            interface: { id: 'abjects:fake-llm' as any, name: 'FakeLLM', description: 'test', methods: [] },
          },
        });
        this.on('stream', async (m) => {
          this.streamCalls.push(m.payload);
          return this.onStream(m.payload, this.streamCalls.length);
        });
        this.on('compress', async (m) => {
          this.compressCalls.push(m.payload);
          return this.onCompress(m.payload, this.compressCalls.length);
        });
      }
    }

    const bus = new MessageBus();
    const runtime: any = new RuntimeFixture();
    const caller = new Caller();
    const fakeLlm = new FakeLLM();
    await runtime.init(bus);
    await caller.init(bus);
    await fakeLlm.init(bus);

    runtime.llmId = fakeLlm.id;
    runtime.cachedDepOrThrow = async (name: string, cur: any) => (name === 'LLM' ? fakeLlm.id : cur);
    runtime.chooseThinkTier = async () => 'balanced';
    runtime.applyStepJudgment = async () => undefined;
    runtime.applyVisionTiering = async (_e: any, tier: any) => ({ tier });
    runtime.resolveContextBudget = async () => ({ soft: 100000, hard: 200000 });
    runtime.negotiateOutput = async () => ({ selected: 'none' });

    await caller.call(runtime.id, 'registerAgent', { name: 'HealFixtureAgent', config: { maxSteps: 5 } });

    return {
      runtime,
      caller,
      fakeLlm,
      cleanup: async () => {
        await fakeLlm.stop();
        await caller.stop();
        await runtime.stop();
      },
    };
  }

  it('heals image_rejection and role_order/reasoning faults during think() and retries once', async () => {
    const { runtime, caller, fakeLlm, cleanup } = await createHarness();
    try {
      // 1. image_rejection -> stripImages -> retry succeeds
      fakeLlm.onStream = async (_payload, n) => {
        if (n === 1) {
          throw new Error('400 Bad Request: image_url is not supported by this model');
        }
        return {
          content: '{"action":"done","result":"image-healed","expect":"done","confidence":"sure"}',
          usage: { inputTokens: 80, outputTokens: 15 },
          execution: { model: 'test-model' },
        };
      };

      let capturedEntry: any;
      runtime.runStateMachine = async (e: any) => {
        capturedEntry = e;
        e.state.step = 1;
        e.state.llmMessages.push({
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect screenshot' },
            { type: 'image', mediaType: 'image/png', data: 'QUFBQQ==' } as ImagePart,
          ],
        });
        await runtime.think(e);
        runtime.checkInvariants();
        e.state.phase = 'done';
        e.state.result = 'image-healed';
      };

      await caller.call(runtime.id, 'startTask', { taskId: 'heal-img-1', task: 'heal rejected image' });
      for (let i = 0; i < 100 && caller.results.length < 1; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(caller.results.length, 1);
      assert.equal(caller.results[0].success, true, `heal-img-1 failed: ${caller.results[0].error ?? 'unknown'}`);
      assert.equal(fakeLlm.streamCalls.length, 2);
      assert.equal(hasImageParts(fakeLlm.streamCalls[0].messages), true);
      assert.equal(hasImageParts(fakeLlm.streamCalls[1].messages), false);
      assert.equal(hasImageParts(capturedEntry.state.llmMessages), false);

      // 2. role_order + foreign reasoning -> stripReasoning + repairToolPairs -> retry succeeds
      fakeLlm.streamCalls.length = 0;
      fakeLlm.onStream = async (_payload, n) => {
        if (n === 1) {
          throw new Error('400 invalid_request_error: messages must alternate between user and assistant roles');
        }
        return {
          content: '{"action":"done","result":"role-healed","expect":"done","confidence":"sure"}',
          usage: { inputTokens: 90, outputTokens: 15 },
          execution: { model: 'test-model' },
        };
      };

      runtime.runStateMachine = async (e: any) => {
        e.state.step = 1;
        e.state.llmMessages.push({
          role: 'assistant',
          content: [
            THINKING_BLOCK,
            { type: 'text', text: '{"action":"read","path":"a.ts"}' },
          ],
        });
        await runtime.think(e);
        runtime.checkInvariants();
        e.state.phase = 'done';
        e.state.result = 'role-healed';
      };

      await caller.call(runtime.id, 'startTask', { taskId: 'heal-role-1', task: 'heal role order' });
      for (let i = 0; i < 100 && caller.results.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(caller.results.length, 2);
      assert.equal(caller.results[1].success, true, `heal-role-1 failed: ${caller.results[1].error ?? 'unknown'}`);
      assert.equal(fakeLlm.streamCalls.length, 2);
      const retriedMsgs = fakeLlm.streamCalls[1].messages;
      assert.equal(retriedMsgs[retriedMsgs.length - 1].role, 'user');
      assert.equal(
        retriedMsgs.some((m: any) => Array.isArray(m.content) && m.content.some((p: any) => p.type === 'thinking' || p.type === 'redacted_thinking')),
        false,
      );
    } finally {
      await cleanup();
    }
  });

  it('gates trimConversation and overflow recovery with per-task CompactionCircuitBreaker and cleans up on releaseTask', async () => {
    const { runtime, caller, fakeLlm, cleanup } = await createHarness();
    try {
      // 1. compress failure trips circuit breaker; subsequent trim skips LLM.compress
      fakeLlm.onCompress = async () => {
        throw new Error('compress service unavailable');
      };
      let errEntry: any;
      runtime.runStateMachine = async (e: any) => {
        errEntry = e;
        for (let i = 0; i < 10; i++) {
          e.state.llmMessages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `msg-${i} ` + 'x'.repeat(250) });
        }
        await runtime.trimConversation(e, { soft: 400, hard: 600 });
        assert.equal(fakeLlm.compressCalls.length, 1);
        assert.equal(e.compactionBreaker?.isTripped(), true);
        assert.equal(e.compactionBreaker?.getState().trigger, 'compression_error');
        assert.equal(e.compactionBreaker?.canCompact().fallback, 'local_truncation');

        // Add more content and trim again: breaker must bypass LLM.compress
        for (let i = 0; i < 6; i++) {
          e.state.llmMessages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `extra-${i} ` + 'y'.repeat(250) });
        }
        await runtime.trimConversation(e, { soft: 400, hard: 600 });
        assert.equal(fakeLlm.compressCalls.length, 1);
        runtime.checkInvariants();
        e.state.phase = 'done';
        e.state.result = 'breaker-error-ok';
      };

      await caller.call(runtime.id, 'startTask', { taskId: 'breaker-err-1', task: 'test compress failure breaker' });
      for (let i = 0; i < 100 && caller.results.length < 1; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(caller.results[0].success, true, `breaker-err-1 failed: ${caller.results[0].error ?? 'unknown'}`);

      // 2. context_overflow recovery -> insufficient reduction trips breaker -> next trim skips compress -> releaseTask cleans up
      fakeLlm.streamCalls.length = 0;
      fakeLlm.compressCalls.length = 0;
      runtime.resolveContextBudget = async () => ({ soft: 36000, hard: 40000 });
      fakeLlm.onStream = async (_payload, n) => {
        if (n === 1) {
          throw new Error('400 maximum context length exceeded');
        }
        return {
          content: '{"action":"done","result":"overflow-recovered","expect":"done","confidence":"sure"}',
          usage: { inputTokens: 200, outputTokens: 25 },
          execution: { model: 'test-model' },
        };
      };
      fakeLlm.onCompress = async (payload) => ({
        messages: payload.messages,
        originalChars: 30000,
        compressedChars: 28500,
        methods: ['summary'],
      });

      let overflowEntry: any;
      runtime.runStateMachine = async (e: any) => {
        overflowEntry = e;
        e.state.step = 1;
        for (let i = 0; i < 20; i++) {
          e.state.llmMessages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `chunk-${i} ` + 'z'.repeat(1450) });
        }
        await runtime.think(e);
        assert.equal(fakeLlm.streamCalls.length, 2);
        assert.equal(fakeLlm.compressCalls.length, 1);
        assert.equal(e.overflowRecoveries, 1);
        assert.equal(e.compactionBreaker?.isTripped(), true);
        assert.equal(e.compactionBreaker?.getState().trigger, 'insufficient_reduction');

        // Subsequent trimConversation must skip LLM.compress due to tripped breaker
        for (let i = 0; i < 8; i++) {
          e.state.llmMessages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `more-${i} ` + 'w'.repeat(1200) });
        }
        await runtime.trimConversation(e, { soft: 4000, hard: 6000 });
        assert.equal(fakeLlm.compressCalls.length, 1);
        runtime.checkInvariants();
        e.state.phase = 'done';
        e.state.result = 'overflow-recovered';
      };

      await caller.call(runtime.id, 'startTask', { taskId: 'breaker-ovf-1', task: 'test overflow breaker' });
      for (let i = 0; i < 100 && caller.results.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(caller.results[1].success, true, `breaker-ovf-1 failed: ${caller.results[1].error ?? 'unknown'}`);
      assert.ok(overflowEntry.compactionBreaker);

      const released = await caller.call(runtime.id, 'releaseTask', { taskId: 'breaker-ovf-1' });
      assert.equal(released.released, true);
      assert.equal(overflowEntry.compactionBreaker, undefined);
      assert.ok(errEntry.compactionBreaker);
      runtime.checkInvariants();
    } finally {
      await cleanup();
    }
  });
});
