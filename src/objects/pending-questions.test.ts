import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PendingQuestionTracker,
  SILENCE_IS_NOT_CONSENT_NOTICE,
  DECLINED_CONSENT_NOTICE,
  interpretDialogOutcome,
  hasExplicitConsent,
  assertExplicitConsent,
} from './pending-questions.js';

describe('pending-questions', () => {
  describe('interpretDialogOutcome and consent guards', () => {
    it('grants consent only when answered and confirmed', () => {
      const res = interpretDialogOutcome('req-1', 'dlg-1', {
        answered: true,
        confirmed: true,
        value: 'proceed',
        option: 'yes',
        via: 'chat',
      });
      assert.equal(res.status, 'answered');
      assert.equal(res.consented, true);
      assert.equal(res.answered, true);
      assert.equal(res.value, 'proceed');
      assert.equal(res.option, 'yes');
      assert.equal(res.via, 'chat');
      assert.equal(res.notice, undefined);
      assert.equal(hasExplicitConsent(res), true);
      assert.doesNotThrow(() => assertExplicitConsent(res, 'deploy'));
    });

    it('enforces Silence is not consent for pending, timed_out, cancelled, unknown, and declined outcomes', () => {
      const pending = interpretDialogOutcome('r1', 'd1', {
        answered: false,
        confirmed: true,
        status: 'pending',
      });
      assert.equal(pending.status, 'pending');
      assert.equal(pending.consented, false);
      assert.equal(pending.answered, false);
      assert.equal(pending.notice, SILENCE_IS_NOT_CONSENT_NOTICE);
      assert.equal(hasExplicitConsent(pending), false);
      assert.throws(() => assertExplicitConsent(pending, 'delete'), /Silence is not consent/);

      const timedOut = interpretDialogOutcome('r2', 'd2', {
        answered: false,
        confirmed: true,
        timedOut: true,
      });
      assert.equal(timedOut.status, 'timed_out');
      assert.equal(timedOut.consented, false);
      assert.equal(timedOut.answered, false);
      assert.equal(timedOut.notice, SILENCE_IS_NOT_CONSENT_NOTICE);
      assert.throws(() => assertExplicitConsent(timedOut), /Silence is not consent/);

      const cancelled = interpretDialogOutcome('r3', 'd3', {
        answered: false,
        confirmed: true,
        status: 'cancelled',
      });
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(cancelled.consented, false);
      assert.equal(cancelled.answered, false);
      assert.equal(cancelled.notice, SILENCE_IS_NOT_CONSENT_NOTICE);
      assert.throws(() => assertExplicitConsent(cancelled), /Silence is not consent/);

      const unknown = interpretDialogOutcome('r4', 'd4', {
        answered: false,
        confirmed: false,
        status: 'unknown',
      });
      assert.equal(unknown.status, 'unknown');
      assert.equal(unknown.consented, false);
      assert.equal(unknown.notice, SILENCE_IS_NOT_CONSENT_NOTICE);
      assert.throws(() => assertExplicitConsent(unknown), /Silence is not consent/);

      const declined = interpretDialogOutcome('r5', 'd5', {
        answered: true,
        confirmed: false,
        via: 'presenter',
      });
      assert.equal(declined.status, 'declined');
      assert.equal(declined.consented, false);
      assert.equal(declined.answered, true);
      assert.equal(declined.via, 'presenter');
      assert.equal(declined.notice, DECLINED_CONSENT_NOTICE);
      assert.equal(hasExplicitConsent(declined), false);
      assert.throws(() => assertExplicitConsent(declined), /declined/);

      assert.equal(hasExplicitConsent(undefined), false);
      assert.equal(hasExplicitConsent({ status: 'pending', consented: true }), false);
      assert.throws(() => assertExplicitConsent(undefined, 'send'), /no question record found/);
    });
  });

  describe('PendingQuestionTracker lifecycle', () => {
    it('opens, lists, and isolates pending questions per task', () => {
      const tracker = new PendingQuestionTracker();
      const q1 = tracker.open({
        taskId: 'task-a',
        dialogId: 'dlg-1',
        goalId: 'goal-1',
        question: 'Approve migration?',
        choices: ['Approve', 'Skip'],
        requiresConsent: true,
        openedAt: 100,
      });
      const q2 = tracker.open({
        taskId: 'task-a',
        dialogId: 'dlg-2',
        requestId: 'custom-req-2',
        question: 'Which region?',
        openedAt: 200,
      });
      tracker.open({
        taskId: 'task-b',
        dialogId: 'dlg-3',
        question: 'Independent task question?',
        openedAt: 150,
      });

      assert.equal(q1.requestId, 'dlg-1');
      assert.equal(q1.status, 'pending');
      assert.equal(q1.consented, false);
      assert.equal(q2.requestId, 'custom-req-2');

      // Mutating returned record must not affect internal state
      q1.choices?.push('Tampered');
      assert.deepEqual(tracker.get('dlg-1')?.choices, ['Approve', 'Skip']);

      assert.equal(tracker.hasPending('task-a'), true);
      assert.equal(tracker.hasPending('task-b'), true);
      assert.equal(tracker.hasPending('task-c'), false);
      assert.deepEqual(tracker.listForTask('task-a').map(q => q.requestId), ['dlg-1', 'custom-req-2']);
      assert.deepEqual(tracker.listUnresolvedDialogIds('task-a'), ['dlg-1', 'dlg-2']);
      assert.equal(tracker.getForTask('task-b', 'dlg-1'), undefined);
      assert.throws(() => tracker.open({
        taskId: 'task-b',
        dialogId: 'dlg-x',
        requestId: 'dlg-1',
        question: 'Duplicate id',
      }), /Duplicate pending question requestId/);
    });

    it('handles timeout followed by late answer and preserves terminal verdicts', () => {
      const tracker = new PendingQuestionTracker();
      tracker.open({
        taskId: 'task-1',
        dialogId: 'dlg-10',
        question: 'Continue deploy?',
        requiresConsent: true,
        openedAt: 1000,
      });

      const timedOut = tracker.applyOutcome('dlg-10', {
        answered: false,
        confirmed: false,
        timedOut: true,
      });
      assert.equal(timedOut.status, 'timed_out');
      assert.equal(timedOut.consented, false);
      assert.equal(tracker.hasPending('task-1'), false);
      // Timed-out dialog that was not cancelled remains unresolved so it can still be answered or withdrawn
      assert.deepEqual(tracker.listUnresolvedDialogIds('task-1'), ['dlg-10']);

      const answered = tracker.applyOutcome('dlg-10', {
        answered: true,
        confirmed: true,
        value: 'yes',
        via: 'responder',
        resolvedAt: 2000,
      });
      assert.equal(answered.status, 'answered');
      assert.equal(answered.consented, true);
      assert.equal(tracker.get('dlg-10')?.answer, 'yes');
      assert.equal(tracker.get('dlg-10')?.resolvedAt, 2000);
      assert.deepEqual(tracker.listUnresolvedDialogIds('task-1'), []);

      // Terminal verdict cannot be overwritten by a later outcome
      const afterTerminal = tracker.applyOutcome('dlg-10', {
        answered: false,
        confirmed: false,
        status: 'cancelled',
      });
      assert.equal(afterTerminal.status, 'answered');
      assert.equal(afterTerminal.consented, true);
    });

    it('never flips a declined or cancelled question into consented', () => {
      const tracker = new PendingQuestionTracker();
      tracker.open({ taskId: 't1', dialogId: 'd-dec', question: 'Delete file?' });
      tracker.open({ taskId: 't1', dialogId: 'd-can', question: 'Send email?' });

      const dec = tracker.applyOutcome('d-dec', { answered: true, confirmed: false, via: 'chat' });
      assert.equal(dec.status, 'declined');
      assert.equal(dec.consented, false);

      const retryDec = tracker.applyOutcome('d-dec', { answered: true, confirmed: true, value: 'yes' });
      assert.equal(retryDec.status, 'declined');
      assert.equal(retryDec.consented, false);

      tracker.markCancelled('t1', 'd-can');
      const retryCan = tracker.applyOutcome('d-can', { answered: true, confirmed: true, value: 'yes' });
      assert.equal(retryCan.status, 'cancelled');
      assert.equal(retryCan.consented, false);
    });

    it('withdraws all unresolved dialogs for a cancelled task without affecting sibling tasks', async () => {
      const tracker = new PendingQuestionTracker();
      tracker.open({ taskId: 'task-a', dialogId: 'd-a1', question: 'Q1', openedAt: 1 });
      tracker.open({ taskId: 'task-a', dialogId: 'd-a2', question: 'Q2', openedAt: 2 });
      tracker.open({ taskId: 'task-a', dialogId: 'd-a3', question: 'Q3', openedAt: 3 });
      tracker.open({ taskId: 'task-b', dialogId: 'd-b1', question: 'Sibling Q', openedAt: 4 });

      tracker.applyOutcome('d-a1', { answered: true, confirmed: true, value: 'ok' });
      tracker.applyOutcome('d-a2', { answered: false, confirmed: false, timedOut: true });

      const cancelledIds: string[] = [];
      const withdrawn = await tracker.withdrawTask('task-a', async (dialogId) => {
        cancelledIds.push(dialogId);
        if (dialogId === 'd-a2') throw new Error('already closed');
      });

      assert.deepEqual(withdrawn, ['d-a2', 'd-a3']);
      assert.deepEqual(cancelledIds, ['d-a2', 'd-a3']);
      assert.equal(tracker.get('d-a1')?.status, 'answered');
      assert.equal(tracker.get('d-a2')?.status, 'cancelled');
      assert.equal(tracker.get('d-a3')?.status, 'cancelled');
      assert.equal(tracker.get('d-a2')?.consented, false);
      assert.equal(tracker.get('d-a3')?.consented, false);
      // Sibling task remains completely untouched
      assert.equal(tracker.get('d-b1')?.status, 'pending');
      assert.equal(tracker.hasPending('task-b'), true);

      tracker.clearTask('task-a');
      assert.equal(tracker.listForTask('task-a').length, 0);
      assert.equal(tracker.get('d-a1'), undefined);
      assert.equal(tracker.get('d-b1')?.status, 'pending');
    });
  });

  describe('TaskSession serialization and sanitization', () => {
    it('round-trips per-task state across JSON serialization', () => {
      const tracker = new PendingQuestionTracker();
      tracker.open({
        taskId: 'task-session-1',
        dialogId: 'dlg-1',
        goalId: 'goal-9',
        question: 'Pick a branch',
        choices: ['main', 'dev'],
        requiresConsent: true,
        openedAt: 500,
      });
      tracker.open({
        taskId: 'task-session-1',
        dialogId: 'dlg-2',
        question: 'Push tags?',
        openedAt: 600,
      });
      tracker.applyOutcome('dlg-1', {
        answered: true,
        confirmed: true,
        value: 'main',
        option: 'main',
        via: 'chat',
        resolvedAt: 550,
      });

      const serialized = JSON.parse(JSON.stringify(tracker.serializeTask('task-session-1')));
      const restoredTracker = new PendingQuestionTracker();
      const restored = restoredTracker.restoreTask(serialized);

      assert.equal(restored.length, 2);
      assert.equal(restoredTracker.get('dlg-1')?.status, 'answered');
      assert.equal(restoredTracker.get('dlg-1')?.consented, true);
      assert.equal(restoredTracker.get('dlg-1')?.answer, 'main');
      assert.equal(restoredTracker.get('dlg-1')?.option, 'main');
      assert.equal(restoredTracker.get('dlg-1')?.via, 'chat');
      assert.equal(restoredTracker.get('dlg-2')?.status, 'pending');
      assert.equal(restoredTracker.get('dlg-2')?.consented, false);
      assert.equal(restoredTracker.hasPending('task-session-1'), true);
    });

    it('sanitizes tampered or corrupted snapshots so silence never deserializes as consent', () => {
      const tracker = new PendingQuestionTracker();
      const tampered = {
        version: 1,
        taskId: 'task-corrupt',
        questions: [
          {
            requestId: 'r-pending',
            dialogId: 'd-pending',
            taskId: 'task-corrupt',
            question: 'Allow?',
            openedAt: 10,
            status: 'pending',
            consented: true,
            answer: 'forged',
          },
          {
            requestId: 'r-timeout',
            dialogId: 'd-timeout',
            taskId: 'task-corrupt',
            question: 'Allow 2?',
            openedAt: 20,
            status: 'timed_out',
            consented: true,
            answer: 'forged-2',
          },
          {
            requestId: 'r-mismatch',
            dialogId: 'd-mismatch',
            taskId: 'task-corrupt',
            question: 'Allow 3?',
            openedAt: 30,
            status: 'answered',
            consented: false,
            answer: 'should-drop',
          },
          {
            requestId: 'r-bogus-status',
            dialogId: 'd-bogus',
            taskId: 'task-corrupt',
            question: 'Allow 4?',
            openedAt: 40,
            status: 'approved_by_silence',
            consented: true,
          },
          {
            requestId: '',
            dialogId: 'd-bad',
            question: 'invalid',
            openedAt: 50,
          },
        ],
      };

      const restored = tracker.restoreTask(tampered);
      assert.equal(restored.length, 4);

      const rPending = tracker.get('r-pending')!;
      assert.equal(rPending.status, 'pending');
      assert.equal(rPending.consented, false);
      assert.equal(rPending.answer, undefined);

      const rTimeout = tracker.get('r-timeout')!;
      assert.equal(rTimeout.status, 'timed_out');
      assert.equal(rTimeout.consented, false);
      assert.equal(rTimeout.answer, undefined);

      const rMismatch = tracker.get('r-mismatch')!;
      assert.equal(rMismatch.status, 'declined');
      assert.equal(rMismatch.consented, false);
      assert.equal(rMismatch.answer, undefined);

      const rBogus = tracker.get('r-bogus-status')!;
      assert.equal(rBogus.status, 'unknown');
      assert.equal(rBogus.consented, false);

      assert.deepEqual(tracker.restoreTask(null), []);
      assert.deepEqual(tracker.restoreTask({ version: 2, taskId: 'x', questions: [] }), []);
    });
  });
});

describe('AgentAbject pending-questions integration', () => {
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
            name: 'PQFixtureAgent',
            version: '1',
            description: 'pending questions wiring test agent',
            interface: { id: 'abjects:pq-fixture' as any, name: 'PQFixture', description: 'test', methods: [] },
          },
        });
        this.on('taskResult', (m) => { this.results.push(m.payload); });
        this.on('agentObserve', () => ({ state: 'ready' }));
        this.on('agentAct', () => ({ success: true }));
      }
      call(to: Parameters<typeof request>[1], method: string, payload: unknown): Promise<any> {
        return this.request(request(this.id, to, method, payload));
      }
    }
    class FakeDialogBroker extends Abject {
      private seq = 0;
      opened: Array<{ dialogId: string; payload: any }> = [];
      cancelled: string[] = [];
      private waiters = new Map<string, (outcome: any) => void>();
      private openListeners = new Map<number, () => void>();
      nextOutcome?: (dialogId: string, payload: any) => Promise<any> | any;
      constructor() {
        super({
          manifest: {
            name: 'DialogBroker',
            version: '1',
            description: 'fake dialog broker for pending-questions integration tests',
            interface: { id: 'abjects:fake-dialog-broker' as any, name: 'FakeDialogBroker', description: 'test', methods: [] },
          },
        });
        this.on('openPrompt', (m) => {
          const dialogId = `dlg-${++this.seq}`;
          this.opened.push({ dialogId, payload: m.payload });
          const listener = this.openListeners.get(this.opened.length);
          if (listener) {
            this.openListeners.delete(this.opened.length);
            listener();
          }
          return { dialogId, status: 'pending', openedAt: Date.now() };
        });
        this.on('awaitDialog', async (m) => {
          const { dialogId } = m.payload as { dialogId: string };
          if (this.nextOutcome) {
            const fn = this.nextOutcome;
            this.nextOutcome = undefined;
            return await fn(dialogId, m.payload);
          }
          return await new Promise((resolve) => {
            this.waiters.set(dialogId, resolve);
            this.awaitedCount += 1;
            const notify = this.awaitListeners.get(this.awaitedCount);
            if (notify) {
              this.awaitListeners.delete(this.awaitedCount);
              notify();
            }
          });
        });
        this.on('cancel', (m) => {
          const { dialogId } = m.payload as { dialogId: string };
          this.cancelled.push(dialogId);
          const resolve = this.waiters.get(dialogId);
          if (resolve) {
            this.waiters.delete(dialogId);
            resolve({ dialogId, status: 'cancelled', answered: false, confirmed: false });
            return true;
          }
          return false;
        });
      }
      private awaitedCount = 0;
      private awaitListeners = new Map<number, () => void>();
      waitForOpen(count: number): Promise<void> {
        if (this.opened.length >= count) return Promise.resolve();
        return new Promise((resolve) => { this.openListeners.set(count, resolve); });
      }
      waitForAwait(count: number): Promise<void> {
        if (this.awaitedCount >= count) return Promise.resolve();
        return new Promise((resolve) => { this.awaitListeners.set(count, resolve); });
      }
      resolveDialog(dialogId: string, outcome: any): void {
        const resolve = this.waiters.get(dialogId);
        if (resolve) {
          this.waiters.delete(dialogId);
          resolve({ dialogId, ...outcome });
        }
      }
    }
    class FakeLLM extends Abject {
      streamCalls: any[] = [];
      onStream: (payload: any, callIndex: number) => Promise<any> = async () => ({
        content: '{"action":"done","result":"ok","expect":"done","confidence":"sure"}',
        usage: { inputTokens: 50, outputTokens: 15 },
        execution: { model: 'test-model' },
      });
      constructor() {
        super({
          manifest: {
            name: 'LLM',
            version: '1',
            description: 'fake llm for pending-questions integration tests',
            interface: { id: 'abjects:fake-llm-pq' as any, name: 'FakeLLM', description: 'test', methods: [] },
          },
        });
        this.on('stream', async (m) => {
          this.streamCalls.push(m.payload);
          return this.onStream(m.payload, this.streamCalls.length);
        });
      }
    }

    const bus = new MessageBus();
    const runtime: any = new RuntimeFixture();
    const caller = new Caller();
    const broker = new FakeDialogBroker();
    const fakeLlm = new FakeLLM();
    await runtime.init(bus);
    await caller.init(bus);
    await broker.init(bus);
    await fakeLlm.init(bus);

    runtime.llmId = fakeLlm.id;
    runtime.dialogBrokerId = broker.id;
    runtime.cachedDepOrThrow = async (name: string, cur: any) => (name === 'LLM' ? fakeLlm.id : cur);
    runtime.chooseThinkTier = async () => 'balanced';
    runtime.applyStepJudgment = async () => undefined;
    runtime.applyVisionTiering = async (_e: any, tier: any) => ({ tier });
    runtime.resolveContextBudget = async () => ({ soft: 100000, hard: 200000 });
    runtime.negotiateOutput = async () => ({ selected: 'none' });

    await caller.call(runtime.id, 'registerAgent', { name: 'PQFixtureAgent', config: { maxSteps: 5 } });

    const makeEntry = (taskId: string, question: string, opts?: { goalId?: string; choices?: string[]; requiresConsent?: boolean }) => ({
      state: {
        id: taskId,
        task: 'test ask_user',
        phase: 'acting',
        step: 1,
        maxSteps: 5,
        llmMessages: [],
        action: {
          action: 'ask_user',
          question,
          ...(opts?.choices ? { choices: opts.choices } : {}),
          ...(opts?.requiresConsent ? { requiresConsent: true } : {}),
        },
      },
      agentId: caller.id,
      callerId: caller.id,
      config: { maxSteps: 5 },
      goalId: opts?.goalId,
      finished: false,
    });

    return {
      runtime,
      caller,
      broker,
      fakeLlm,
      makeEntry,
      cleanup: async () => {
        await fakeLlm.stop();
        await broker.stop();
        await caller.stop();
        await runtime.stop();
      },
    };
  }

  it('tracks ask_user via DialogBroker and enforces explicit consent vs decline and timeout', async () => {
    const { runtime, broker, makeEntry, cleanup } = await createHarness();
    try {
      // 1. Confirmed answer grants explicit consent
      broker.nextOutcome = async (dialogId) => ({
        dialogId,
        status: 'answered',
        answered: true,
        confirmed: true,
        value: 'Yes, deploy now',
        via: 'chat',
      });
      const e1 = makeEntry('task-consent-1', 'Deploy to production?', { goalId: 'g-1', choices: ['Yes', 'No'], requiresConsent: true });
      runtime.taskEntries.set('task-consent-1', e1);
      const r1 = await runtime.performRuntimeAction(e1, 'PQFixtureAgent');
      assert.equal(r1.result.success, true);
      assert.equal(r1.result.data.answered, true);
      assert.equal(r1.result.data.consented, true);
      assert.equal(r1.result.data.status, 'answered');
      assert.equal(r1.result.data.answer, 'Yes, deploy now');
      assert.equal(r1.message, '[Answer] Yes, deploy now');
      assert.equal(broker.opened[0].payload.taskId, 'task-consent-1');
      assert.equal(broker.opened[0].payload.goalId, 'g-1');
      const rec1 = runtime.pendingQuestions.getForTask('task-consent-1', r1.result.data.requestId);
      assert.equal(hasExplicitConsent(rec1), true);

      // 2. Declined prompt denies consent with DECLINED_CONSENT_NOTICE
      broker.nextOutcome = async (dialogId) => ({
        dialogId,
        status: 'declined',
        answered: true,
        confirmed: false,
        via: 'presenter',
      });
      const e2 = makeEntry('task-consent-2', 'Delete old snapshots?', { requiresConsent: true });
      runtime.taskEntries.set('task-consent-2', e2);
      const r2 = await runtime.performRuntimeAction(e2, 'PQFixtureAgent');
      assert.equal(r2.result.data.answered, false);
      assert.equal(r2.result.data.declined, true);
      assert.equal(r2.result.data.consented, false);
      assert.equal(r2.result.data.status, 'declined');
      assert.ok(r2.message.includes(DECLINED_CONSENT_NOTICE));
      const rec2 = runtime.pendingQuestions.getForTask('task-consent-2', r2.result.data.requestId);
      assert.equal(hasExplicitConsent(rec2), false);

      // 3. Timed-out silence denies consent with SILENCE_IS_NOT_CONSENT_NOTICE
      broker.nextOutcome = async (dialogId) => ({
        dialogId,
        status: 'timed_out',
        answered: false,
        confirmed: false,
        timedOut: true,
      });
      const e3 = makeEntry('task-consent-3', 'Send external email?', { requiresConsent: true });
      runtime.taskEntries.set('task-consent-3', e3);
      const r3 = await runtime.performRuntimeAction(e3, 'PQFixtureAgent');
      assert.equal(r3.result.data.answered, false);
      assert.equal(r3.result.data.consented, false);
      assert.equal(r3.result.data.status, 'timed_out');
      assert.ok(r3.message.includes(SILENCE_IS_NOT_CONSENT_NOTICE));
      const rec3 = runtime.pendingQuestions.getForTask('task-consent-3', r3.result.data.requestId);
      assert.equal(hasExplicitConsent(rec3), false);
      assert.doesNotThrow(() => runtime.checkInvariants());
    } finally {
      await cleanup();
    }
  });

  it('withdraws open DialogBroker prompts on cancelTask and cancelTasksByGoal and clears state on releaseTask', async () => {
    const { runtime, caller, broker, makeEntry, cleanup } = await createHarness();
    try {
      // 1. cancelTask withdraws in-flight open dialog
      const e1 = makeEntry('task-cancel-1', 'Proceed with migration?', { goalId: 'goal-cancel-a' });
      runtime.taskEntries.set('task-cancel-1', e1);
      runtime.taskOrder.unshift('task-cancel-1');
      const pending1 = runtime.performRuntimeAction(e1, 'PQFixtureAgent');
      await broker.waitForAwait(1);
      const dlg1 = broker.opened[0].dialogId;
      assert.equal(runtime.pendingQuestions.hasPending('task-cancel-1'), true);
      assert.deepEqual(runtime.pendingQuestions.listUnresolvedDialogIds('task-cancel-1'), [dlg1]);

      const cancelRes = await caller.call(runtime.id, 'cancelTask', { taskId: 'task-cancel-1', reason: 'user stopped' });
      assert.equal(cancelRes.success, true);
      assert.deepEqual(broker.cancelled, [dlg1]);
      assert.equal(runtime.pendingQuestions.hasPending('task-cancel-1'), false);

      const out1 = await pending1;
      assert.equal(out1.result.data.status, 'cancelled');
      assert.equal(out1.result.data.answered, false);
      assert.equal(out1.result.data.consented, false);
      assert.ok(out1.message.includes(SILENCE_IS_NOT_CONSENT_NOTICE));

      // 2. cancelTasksByGoal withdraws open dialog for matching goal
      const e2 = makeEntry('task-cancel-2', 'Publish release notes?', { goalId: 'goal-cancel-b' });
      runtime.taskEntries.set('task-cancel-2', e2);
      runtime.taskOrder.unshift('task-cancel-2');
      const pending2 = runtime.performRuntimeAction(e2, 'PQFixtureAgent');
      await broker.waitForAwait(2);
      const dlg2 = broker.opened[1].dialogId;
      assert.equal(runtime.pendingQuestions.hasPending('task-cancel-2'), true);

      const goalCancel = await caller.call(runtime.id, 'cancelTasksByGoal', { goalId: 'goal-cancel-b' });
      assert.equal(goalCancel.cancelled, 1);
      assert.deepEqual(broker.cancelled, [dlg1, dlg2]);
      assert.equal(runtime.pendingQuestions.hasPending('task-cancel-2'), false);

      const out2 = await pending2;
      assert.equal(out2.result.data.status, 'cancelled');
      assert.equal(out2.result.data.consented, false);
      assert.ok(out2.message.includes(SILENCE_IS_NOT_CONSENT_NOTICE));

      // 3. releaseTask clears tracked pending questions for finished tasks
      e1.finished = true;
      assert.equal(runtime.pendingQuestions.listForTask('task-cancel-1').length, 1);
      const rel = await caller.call(runtime.id, 'releaseTask', { taskId: 'task-cancel-1' });
      assert.equal(rel.released, true);
      assert.equal(runtime.pendingQuestions.listForTask('task-cancel-1').length, 0);
      assert.doesNotThrow(() => runtime.checkInvariants());
    } finally {
      await cleanup();
    }
  });
});
