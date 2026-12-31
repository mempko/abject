import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TaskTelemetryAccumulator,
  formatCostUsd,
  formatElapsed,
  formatResourceFooter,
  formatTokenCount,
} from './agent-cache-telemetry.js';
import {
  getTextContent,
  isImageRejectionError,
  isRoleOrderError,
  isThinkingPart,
  type LLMMessage,
} from '../llm/provider.js';

describe('agent-cache-telemetry', () => {
  it('formats token counts, costs, and elapsed durations compactly', () => {
    assert.equal(formatTokenCount(0), '0');
    assert.equal(formatTokenCount(850), '850');
    assert.equal(formatTokenCount(1500), '1.5k');
    assert.equal(formatTokenCount(20000), '20k');
    assert.equal(formatTokenCount(128400), '128k');
    assert.equal(formatTokenCount(1_250_000), '1.25M');

    assert.equal(formatCostUsd(0), '$0.00');
    assert.equal(formatCostUsd(0.0024), '$0.0024');
    assert.equal(formatCostUsd(0.042), '$0.042');
    assert.equal(formatCostUsd(1.25), '$1.25');

    assert.equal(formatElapsed(0), '0s');
    assert.equal(formatElapsed(2500), '2.5s');
    assert.equal(formatElapsed(18400), '18s');
    assert.equal(formatElapsed(135_000), '2m15s');
    assert.equal(formatElapsed(120_000), '2m');
  });

  it('emits an empty single-line footer before any turns', () => {
    const acc = new TaskTelemetryAccumulator(1000);
    assert.equal(acc.formatFooter(1000), '[turn 0 | ctx 0 | cached 0% (0) | $— | 0s]');
  });

  it('accumulates turns, cache warmth, cost, reasoning tokens, and model', () => {
    const acc = new TaskTelemetryAccumulator(10_000);
    const s1 = acc.record({
      inputTokens: 2000,
      outputTokens: 400,
      cacheReadTokens: 15_000,
      cacheWriteTokens: 3000,
      reasoningTokens: 500,
      costUsd: 0.015,
      model: 'claude-sonnet-4-6',
      timestampMs: 12_500,
    });
    assert.equal(s1.turns, 1);
    assert.equal(s1.contextTokens, 20_000);
    assert.equal(s1.lastCacheHitPct, 75);
    assert.equal(s1.cumulativeCacheHitPct, 75);
    assert.equal(s1.totalReasoningTokens, 500);
    assert.equal(s1.lastModel, 'claude-sonnet-4-6');
    assert.equal(
      formatResourceFooter(s1),
      '[turn 1 | ctx 20k | cached 75% (15k) | $0.015 | 2.5s]',
    );

    const s2 = acc.record({
      inputTokens: 1000,
      outputTokens: 600,
      cacheReadTokens: 19_000,
      cacheWriteTokens: 0,
      reasoningTokens: 300,
      costUsd: 0.01,
      model: 'claude-sonnet-4-6',
      timestampMs: 25_000,
    });
    assert.equal(s2.turns, 2);
    assert.equal(s2.contextTokens, 20_000);
    assert.equal(s2.lastCacheHitPct, 95);
    assert.equal(s2.cumulativeCacheHitPct, 85);
    assert.equal(s2.totalInputTokens, 3000);
    assert.equal(s2.totalOutputTokens, 1000);
    assert.equal(s2.totalCacheReadTokens, 34_000);
    assert.equal(s2.totalCacheWriteTokens, 3000);
    assert.equal(s2.totalReasoningTokens, 800);
    assert.equal(acc.formatFooter(25_000), '[turn 2 | ctx 20k | cached 95% (19k) | $0.025 | 15s]');
  });

  it('distinguishes zero reported cost from absent cost and supports reset', () => {
    const acc = new TaskTelemetryAccumulator(0);
    acc.record({ inputTokens: 500, outputTokens: 100, costUsd: 0, timestampMs: 1000 });
    assert.equal(acc.formatFooter(1000), '[turn 1 | ctx 500 | cached 0% (0) | $0.00 | 1s]');

    acc.reset(5000);
    assert.equal(acc.formatFooter(5000), '[turn 0 | ctx 0 | cached 0% (0) | $— | 0s]');
  });

  it('rejects negative token counts via contracts', () => {
    const acc = new TaskTelemetryAccumulator(0);
    assert.throws(() => acc.record({ inputTokens: -1, outputTokens: 0 }));
    assert.throws(() => acc.record({ inputTokens: 0, outputTokens: 0, cacheReadTokens: -5 }));
  });
});

describe('provider error classifiers and thinking parts', () => {
  it('classifies image rejection errors accurately across vendors', () => {
    assert.equal(isImageRejectionError(new Error('Anthropic 400: Could not process image')), true);
    assert.equal(isImageRejectionError('image exceeds 5 MB maximum: 6123456 bytes'), true);
    assert.equal(isImageRejectionError('image dimensions exceed max allowed size'), true);
    assert.equal(isImageRejectionError('invalid_image_format: unsupported image media_type'), true);
    assert.equal(isImageRejectionError('This model does not support vision inputs'), true);
    assert.equal(isImageRejectionError('images are not supported by this endpoint'), true);

    assert.equal(isImageRejectionError(new Error('prompt is too long: 210000 tokens')), false);
    assert.equal(isImageRejectionError('HTTP 429 rate limit exceeded'), false);
    assert.equal(isImageRejectionError('Invalid API key'), false);
    assert.equal(isImageRejectionError(''), false);
  });

  it('classifies role-order and tool-pair errors accurately across vendors', () => {
    assert.equal(isRoleOrderError(new Error('messages: roles must alternate between "user" and "assistant"')), true);
    assert.equal(isRoleOrderError('first message must use the "user" role'), true);
    assert.equal(isRoleOrderError('Please ensure that multiturn requests alternate between user and model'), true);
    assert.equal(isRoleOrderError('tool_use ids were found without tool_result blocks immediately after'), true);
    assert.equal(isRoleOrderError('unexpected `tool_use_id` found in `tool_result` blocks'), true);
    assert.equal(isRoleOrderError("messages with role 'tool' must be a response to a preceding message with 'tool_calls'"), true);
    assert.equal(isRoleOrderError('An assistant message with tool_calls must be followed by tool messages'), true);
    assert.equal(isRoleOrderError('Cannot have two consecutive user messages'), true);

    assert.equal(isRoleOrderError('Could not process image'), false);
    assert.equal(isRoleOrderError('context_length_exceeded'), false);
    assert.equal(isRoleOrderError('HTTP 500 internal server error'), false);
  });

  it('recognizes thinking parts while getTextContent ignores non-text parts', () => {
    const msg: LLMMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'final answer' }],
      thinking: [
        { type: 'thinking', thinking: 'internal reasoning', signature: 'sig-123' },
        { type: 'redacted_thinking', data: 'opaque-blob' },
      ],
    };
    assert.equal(getTextContent(msg), 'final answer');
    assert.equal(isThinkingPart(msg.thinking![0]), true);
    assert.equal(isThinkingPart(msg.thinking![1]), true);
    assert.equal(isThinkingPart({ type: 'text', text: 'hi' }), false);
  });
});

describe('AgentAbject telemetry wiring', () => {
  it('accumulates per-turn usage and surfaces telemetry across status, list, transcript, progress, result, and completion', async () => {
    const { AgentAbject } = await import('./agent-abject.js');
    const { Abject } = await import('../core/abject.js');
    const { request } = await import('../core/message.js');
    const { MessageBus } = await import('../runtime/message-bus.js');

    class RuntimeFixture extends AgentAbject {
      protected override async onInit(): Promise<void> {}
    }
    class Caller extends Abject {
      results: any[] = [];
      progressEvents: any[] = [];
      constructor() {
        super({
          manifest: {
            name: 'TelemetryFixtureAgent',
            version: '1',
            description: 'telemetry wiring test agent',
            interface: { id: 'abjects:telemetry-fixture', name: 'TelemetryFixture', description: 'test', methods: [] },
          },
        });
        this.on('taskProgress', (m) => { this.progressEvents.push(m.payload); });
        this.on('taskResult', (m) => { this.results.push(m.payload); });
      }
      call(to: Parameters<typeof request>[1], method: string, payload: unknown): Promise<any> {
        return this.request(request(this.id, to, method, payload));
      }
    }

    const bus = new MessageBus();
    const runtime: any = new RuntimeFixture();
    const caller = new Caller();
    const changedEvents: Array<{ aspect: string; value: any }> = [];
    const origChanged = runtime.changed.bind(runtime);
    runtime.changed = (aspect: string, value?: unknown) => {
      changedEvents.push({ aspect, value });
      return origChanged(aspect, value);
    };

    await runtime.init(bus);
    await caller.init(bus);
    try {
      runtime.runStateMachine = async (e: any) => {
        assert.ok(e.telemetry instanceof TaskTelemetryAccumulator);
        runtime.recordTurnTelemetry(
          e,
          { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 3000, cacheWriteTokens: 0, reasoningTokens: 40, costUsd: 0.01 },
          'test-model',
        );
        // Missing or negative usage is ignored safely
        runtime.recordTurnTelemetry(e, undefined, 'test-model');
        runtime.recordTurnTelemetry(e, { inputTokens: -1, outputTokens: 5 }, 'test-model');
        runtime.recordTurnTelemetry(
          e,
          { inputTokens: 1000, outputTokens: 150, cacheReadTokens: 5000, cacheWriteTokens: 0, costUsd: 0.005 },
          'test-model',
        );
        runtime.emitPhaseChanged(e, 'thinking', 'acting');
        runtime.checkTaskEntryInvariants(e);
        e.state.phase = 'done';
        e.state.result = 'telemetry-ok';
      };

      await caller.call(runtime.id, 'registerAgent', { name: 'TelemetryFixtureAgent', config: { maxSteps: 5 } });
      await caller.call(runtime.id, 'startTask', { taskId: 'tel-task-1', task: 'measure telemetry' });
      for (let n = 0; n < 100 && !caller.results.length; n++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      assert.equal(caller.results.length, 1);
      const result = caller.results[0];
      assert.equal(result.success, true);
      assert.equal(result.telemetry.turns, 2);
      assert.equal(result.telemetry.contextTokens, 6000);
      assert.equal(result.telemetry.lastCacheHitPct, 83);
      assert.equal(result.telemetry.cumulativeCacheHitPct, 80);
      assert.equal(result.telemetry.totalInputTokens, 2000);
      assert.equal(result.telemetry.totalOutputTokens, 350);
      assert.equal(result.telemetry.totalCacheReadTokens, 8000);
      assert.equal(result.telemetry.totalReasoningTokens, 40);
      assert.ok(Math.abs(result.telemetry.totalCostUsd - 0.015) < 1e-9);
      assert.equal(result.telemetry.lastModel, 'test-model');
      assert.match(result.resourceFooter, /^\[turn 2 \| ctx \S+ \| cached 83% \(\S+\) \| \$0\.015\d* \| /);

      const actingProgress = caller.progressEvents.find((p) => p.phase === 'acting');
      assert.equal(actingProgress?.telemetry?.turns, 2);
      assert.match(actingProgress?.resourceFooter ?? '', /^\[turn 2 \| /);

      const completed = changedEvents.find((e) => e.aspect === 'taskCompleted')?.value;
      assert.equal(completed?.telemetry?.turns, 2);
      assert.match(completed?.resourceFooter ?? '', /^\[turn 2 \| /);

      const status = await caller.call(runtime.id, 'getTaskStatus', { taskId: 'tel-task-1' });
      assert.equal(status.telemetry?.turns, 2);
      assert.match(status.resourceFooter ?? '', /^\[turn 2 \| /);

      const listed = await caller.call(runtime.id, 'listTasks', {});
      const item = listed.find((t: any) => t.id === 'tel-task-1');
      assert.equal(item?.telemetry?.turns, 2);
      assert.match(item?.resourceFooter ?? '', /^\[turn 2 \| /);

      const transcript = await caller.call(runtime.id, 'getTaskTranscript', { taskId: 'tel-task-1' });
      assert.equal(transcript?.telemetry?.turns, 2);
      assert.match(transcript?.resourceFooter ?? '', /^\[turn 2 \| /);
    } finally {
      await caller.stop();
      await runtime.stop();
    }
  });

  it('records telemetry on recoverFromOverflow retry responses', async () => {
    const { AgentAbject } = await import('./agent-abject.js');
    const runtime: any = new AgentAbject();
    runtime.llmId = 'llm-stub';
    runtime.trimConversation = async () => {};
    runtime.markConversationObserved = () => {};
    runtime.anchorContext = () => {};
    runtime.request = async () => ({
      content: '{"action":"done","result":"ok"}',
      execution: { provider: 'mock', model: 'sonnet-x', transport: 'http', contextVersion: 'v1' },
      usage: { inputTokens: 200, outputTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 0, reasoningTokens: 25, costUsd: 0.004 },
    });

    const entry: any = {
      state: { id: 'ovf-1', task: 'retry', phase: 'thinking', step: 1, maxSteps: 5, llmMessages: [{ role: 'user', content: 'hi' }] },
      agentId: 'agent-1',
      callerId: 'caller-1',
      config: { terminalActions: {} },
      telemetry: new TaskTelemetryAccumulator(1000),
    };

    await runtime.recoverFromOverflow(entry, { payload: { options: { tier: 'smart' } } }, { soft: 4000, hard: 8000 }, new Error('prompt too long'));
    assert.equal(entry.state.telemetry.turns, 1);
    assert.equal(entry.state.telemetry.contextTokens, 1000);
    assert.equal(entry.state.telemetry.lastCacheHitPct, 80);
    assert.equal(entry.state.telemetry.totalReasoningTokens, 25);
    assert.equal(entry.state.telemetry.lastModel, 'sonnet-x');
    assert.match(entry.state.resourceFooter, /^\[turn 1 \| /);
  });

  it('omits telemetry from getTaskStatus and taskCompleted for hidden private tasks', async () => {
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
            name: 'OutsiderAgent',
            version: '1',
            description: 'outsider caller',
            interface: { id: 'abjects:outsider-fixture', name: 'OutsiderFixture', description: 'test', methods: [] },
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
      const acc = new TaskTelemetryAccumulator(1000);
      acc.record({ inputTokens: 500, outputTokens: 100, cacheReadTokens: 500, costUsd: 0.002 });
      const privEntry: any = {
        state: { id: 'priv-tel-1', task: 'secret', phase: 'done', result: 'secret-result', step: 1, maxSteps: 5, llmMessages: [] },
        agentId: 'agent-1',
        callerId: caller.id,
        config: { terminalActions: {} },
        private: true,
        telemetry: acc,
      };
      runtime.taskEntries.set('priv-tel-1', privEntry);
      runtime.taskVisibility = () => async () => false;

      const status = await caller.call(runtime.id, 'getTaskStatus', { taskId: 'priv-tel-1' });
      assert.equal(status.private, true);
      assert.equal(status.telemetry, undefined);
      assert.equal(status.resourceFooter, undefined);

      const changedEvents: Array<{ aspect: string; value: any }> = [];
      runtime.safeSend = () => {};
      runtime.changed = (aspect: string, value?: unknown) => { changedEvents.push({ aspect, value }); };
      await runtime.finalizeTask(privEntry);
      const completed = changedEvents.find((e) => e.aspect === 'taskCompleted')?.value;
      assert.equal(completed?.private, true);
      assert.equal(completed?.telemetry, undefined);
      assert.equal(completed?.resourceFooter, undefined);
    } finally {
      await caller.stop();
      await runtime.stop();
    }
  });
});
