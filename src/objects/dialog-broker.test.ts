/**
 * Tests for DialogBroker non-blocking prompt lifecycle (`openPrompt`,
 * `pollDialog`, `awaitDialog`) alongside existing blocking `askPerson`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Abject, type MessageHandlerFn } from '../core/abject.js';
import { request } from '../core/message.js';
import { MessageBus } from '../runtime/message-bus.js';
import { Registry } from './registry.js';
import {
  DialogBroker,
  type OpenPromptResult,
  type DialogPollResult,
  type AwaitDialogResult,
} from './dialog-broker.js';

class Endpoint extends Abject {
  constructor(name: string) {
    super({
      manifest: {
        name,
        version: '1',
        description: 'DialogBroker test fixture',
        interface: { id: name, name, description: 'fixture', methods: [] },
      },
    });
  }
  public override on(method: string, handler: MessageHandlerFn): void {
    super.on(method, handler);
  }
  call<T = unknown>(to: string, method: string, payload: unknown = {}, ms = 5000): Promise<T> {
    return this.request<T>(request(this.id, to, method, payload), ms);
  }
}

async function until(done: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 3000;
  while (!done()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 5));
  }
}

async function fixture() {
  const bus = new MessageBus();
  const registry = new Registry();
  const objects: Abject[] = [registry];
  await registry.init(bus);

  const add = async <T extends Abject>(object: T): Promise<T> => {
    (object as unknown as { onInit: () => Promise<void> }).onInit = async () => {};
    object.setRegistryHint(registry.id);
    await object.init(bus);
    registry.registerObject(object.id, object.manifest);
    objects.push(object);
    return object;
  };

  const broker = await add(new DialogBroker());
  const builtIn = new Set<string>();
  (broker as unknown as { isBuiltInCaller: (id: string) => Promise<boolean> }).isBuiltInCaller =
    async (id: string) => builtIn.has(id);

  const desktop = await add(new Endpoint('WidgetManager'));
  const presented: Array<Record<string, unknown>> = [];
  const dismissed: Array<Record<string, unknown>> = [];
  desktop.on('presentDialog', (m) => {
    presented.push(m.payload as Record<string, unknown>);
  });
  desktop.on('dismissDialog', (m) => {
    dismissed.push(m.payload as Record<string, unknown>);
  });

  assert.equal(
    await desktop.call<boolean>(broker.id, 'registerPresenter', {
      objectId: desktop.id,
      kinds: ['confirm', 'prompt', 'options'],
    }),
    true,
  );
  assert.equal(await desktop.call<boolean>(broker.id, 'seal'), true);

  const makeChat = async (take: () => boolean) => {
    const chat = await add(new Endpoint('Chat'));
    builtIn.add(chat.id);
    const offers: Array<Record<string, unknown>> = [];
    const closed: Array<Record<string, unknown>> = [];
    chat.on('offerQuestion', (m) => {
      offers.push(m.payload as Record<string, unknown>);
      return take();
    });
    chat.on('questionClosed', (m) => {
      closed.push(m.payload as Record<string, unknown>);
    });
    assert.equal(await chat.call<boolean>(broker.id, 'watchQuestions'), true);
    return { chat, offers, closed };
  };

  const agent = await add(new Endpoint('AgentAbject'));
  const otherAgent = await add(new Endpoint('OtherAgent'));

  return {
    broker,
    desktop,
    presented,
    dismissed,
    agent,
    otherAgent,
    makeChat,
    add,
    async stop() {
      for (const o of [...objects].reverse()) {
        await o.stop();
      }
    },
  };
}

test('openPrompt returns immediately and pollDialog tracks pending -> answered', async () => {
  const f = await fixture();
  try {
    const opened = await f.agent.call<OpenPromptResult>(f.broker.id, 'openPrompt', {
      title: 'Agent has a question',
      message: 'Which environment should I deploy to?',
      choices: ['staging', 'prod'],
    });
    assert.equal(opened.status, 'pending');
    assert.ok(opened.dialogId.startsWith('dlg-'));
    assert.ok(opened.openedAt > 0);

    // Poll before answer: pending, never fabricates consent.
    const before = await f.agent.call<DialogPollResult>(f.broker.id, 'pollDialog', {
      dialogId: opened.dialogId,
    });
    assert.equal(before.dialogId, opened.dialogId);
    assert.equal(before.status, 'pending');
    assert.equal(before.answered, false);
    assert.equal(before.confirmed, false);

    // Existing presenter surface receives the dialog unchanged.
    await until(() => f.presented.length === 1, 'presenter to receive prompt');
    assert.equal(f.presented[0].dialogId, opened.dialogId);
    assert.equal(f.presented[0].kind, 'prompt');
    assert.deepEqual(f.presented[0].choices, ['staging', 'prod']);

    // Answer through presenter.
    assert.equal(
      await f.desktop.call<boolean>(f.broker.id, 'respond', {
        dialogId: opened.dialogId,
        confirmed: true,
        value: 'staging',
      }),
      true,
    );

    const after = await f.agent.call<DialogPollResult>(f.broker.id, 'pollDialog', {
      dialogId: opened.dialogId,
    });
    assert.equal(after.dialogId, opened.dialogId);
    assert.equal(after.status, 'answered');
    assert.equal(after.answered, true);
    assert.equal(after.confirmed, true);
    assert.equal(after.value, 'staging');
    assert.equal(after.via, 'presenter');
    assert.equal(typeof after.resolvedAt, 'number');
  } finally {
    await f.stop();
  }
});

test('openPrompt routes goal prompts to watching Chat with zero UI surface churn', async () => {
  const f = await fixture();
  try {
    const { chat, offers, closed } = await f.makeChat(() => true);
    const opened = await f.agent.call<OpenPromptResult>(f.broker.id, 'openPrompt', {
      title: 'ExternalCreator has a question',
      message: 'Proceed with migration?',
      goalId: 'goal-42',
      taskId: 'task-1',
      choices: ['yes', 'no'],
    });

    await until(() => offers.length === 1, 'chat to receive offerQuestion');
    assert.equal(offers[0].dialogId, opened.dialogId);
    assert.equal(offers[0].goalId, 'goal-42');
    assert.equal(f.presented.length, 0);

    const awaitedPromise = f.agent.call<AwaitDialogResult>(f.broker.id, 'awaitDialog', {
      dialogId: opened.dialogId,
    });

    assert.equal(
      await chat.call<boolean>(f.broker.id, 'respond', {
        dialogId: opened.dialogId,
        confirmed: true,
        value: 'yes',
      }),
      true,
    );

    const awaited = await awaitedPromise;
    assert.equal(awaited.dialogId, opened.dialogId);
    assert.equal(awaited.status, 'answered');
    assert.equal(awaited.answered, true);
    assert.equal(awaited.confirmed, true);
    assert.equal(awaited.value, 'yes');
    assert.equal(awaited.via, 'chat');

    await until(() => closed.length === 1, 'chat to receive questionClosed');
    assert.equal(closed[0].dialogId, opened.dialogId);
    assert.equal(closed[0].answered, true);
    assert.equal(closed[0].confirmed, true);
  } finally {
    await f.stop();
  }
});

test('awaitDialog resolves immediately when dialog was already answered or declined', async () => {
  const f = await fixture();
  try {
    // Answered case
    const q1 = await f.agent.call<OpenPromptResult>(f.broker.id, 'openPrompt', {
      kind: 'confirm',
      title: 'Confirm push',
      message: 'Push branch?',
    });
    await until(() => f.presented.length === 1, 'q1 presented');
    await f.desktop.call<boolean>(f.broker.id, 'respond', {
      dialogId: q1.dialogId,
      confirmed: true,
    });
    const r1 = await f.agent.call<AwaitDialogResult>(f.broker.id, 'awaitDialog', {
      dialogId: q1.dialogId,
    });
    assert.equal(r1.status, 'answered');
    assert.equal(r1.answered, true);
    assert.equal(r1.confirmed, true);

    // Declined case
    const q2 = await f.agent.call<OpenPromptResult>(f.broker.id, 'openPrompt', {
      title: 'Confirm delete',
      message: 'Delete temp folder?',
    });
    await until(() => f.presented.length === 2, 'q2 presented');
    await f.desktop.call<boolean>(f.broker.id, 'respond', {
      dialogId: q2.dialogId,
      confirmed: false,
    });
    const r2 = await f.agent.call<AwaitDialogResult>(f.broker.id, 'awaitDialog', {
      dialogId: q2.dialogId,
    });
    assert.equal(r2.status, 'declined');
    assert.equal(r2.answered, true);
    assert.equal(r2.confirmed, false);

    const poll2 = await f.agent.call<DialogPollResult>(f.broker.id, 'pollDialog', {
      dialogId: q2.dialogId,
    });
    assert.equal(poll2.status, 'declined');
    assert.equal(poll2.answered, true);
    assert.equal(poll2.confirmed, false);
  } finally {
    await f.stop();
  }
});

test('awaitDialog timeout without cancelOnTimeout keeps dialog open and never fabricates consent', async () => {
  const f = await fixture();
  try {
    const opened = await f.agent.call<OpenPromptResult>(f.broker.id, 'openPrompt', {
      title: 'Pick port',
      message: 'Which port?',
    });
    await until(() => f.presented.length === 1, 'prompt presented');

    const timedOut = await f.agent.call<AwaitDialogResult>(f.broker.id, 'awaitDialog', {
      dialogId: opened.dialogId,
      timeoutMs: 30,
    });
    assert.equal(timedOut.dialogId, opened.dialogId);
    assert.equal(timedOut.status, 'timed_out');
    assert.equal(timedOut.answered, false);
    assert.equal(timedOut.confirmed, false);
    assert.equal(timedOut.timedOut, true);

    // Still pending after non-cancelling timeout.
    const stillOpen = await f.agent.call<DialogPollResult>(f.broker.id, 'pollDialog', {
      dialogId: opened.dialogId,
    });
    assert.equal(stillOpen.status, 'pending');
    assert.equal(stillOpen.answered, false);
    assert.equal(stillOpen.confirmed, false);

    // Person answers later; agent can observe it via awaitDialog.
    await f.desktop.call<boolean>(f.broker.id, 'respond', {
      dialogId: opened.dialogId,
      confirmed: true,
      value: '8080',
    });
    const final = await f.agent.call<AwaitDialogResult>(f.broker.id, 'awaitDialog', {
      dialogId: opened.dialogId,
    });
    assert.equal(final.status, 'answered');
    assert.equal(final.answered, true);
    assert.equal(final.confirmed, true);
    assert.equal(final.value, '8080');
  } finally {
    await f.stop();
  }
});

test('awaitDialog with cancelOnTimeout closes the dialog and dismisses the presenter', async () => {
  const f = await fixture();
  try {
    const opened = await f.agent.call<OpenPromptResult>(f.broker.id, 'openPrompt', {
      title: 'Confirm action',
      message: 'Run cleanup?',
    });
    await until(() => f.presented.length === 1, 'prompt presented');

    const timedOut = await f.agent.call<AwaitDialogResult>(f.broker.id, 'awaitDialog', {
      dialogId: opened.dialogId,
      timeoutMs: 30,
      cancelOnTimeout: true,
    });
    assert.equal(timedOut.status, 'timed_out');
    assert.equal(timedOut.answered, false);
    assert.equal(timedOut.confirmed, false);
    assert.equal(timedOut.timedOut, true);

    await until(() => f.dismissed.length === 1, 'presenter dismissDialog');
    assert.equal(f.dismissed[0].dialogId, opened.dialogId);

    const after = await f.agent.call<DialogPollResult>(f.broker.id, 'pollDialog', {
      dialogId: opened.dialogId,
    });
    assert.equal(after.status, 'cancelled');
    assert.equal(after.answered, false);
    assert.equal(after.confirmed, false);
  } finally {
    await f.stop();
  }
});

test('cancel withdraws an openPrompt dialog and wakes active awaitDialog waiters', async () => {
  const f = await fixture();
  try {
    const opened = await f.agent.call<OpenPromptResult>(f.broker.id, 'openPrompt', {
      title: 'Need input',
      message: 'Target host?',
    });
    await until(() => f.presented.length === 1, 'prompt presented');

    const waiter1 = f.agent.call<AwaitDialogResult>(f.broker.id, 'awaitDialog', {
      dialogId: opened.dialogId,
    });
    const waiter2 = f.agent.call<AwaitDialogResult>(f.broker.id, 'awaitDialog', {
      dialogId: opened.dialogId,
    });
    // Let waiters register before cancelling.
    await new Promise(r => setTimeout(r, 15));

    assert.equal(
      await f.agent.call<boolean>(f.broker.id, 'cancel', { dialogId: opened.dialogId }),
      true,
    );

    const [r1, r2] = await Promise.all([waiter1, waiter2]);
    for (const r of [r1, r2]) {
      assert.equal(r.dialogId, opened.dialogId);
      assert.equal(r.status, 'cancelled');
      assert.equal(r.answered, false);
      assert.equal(r.confirmed, false);
    }

    const polled = await f.agent.call<DialogPollResult>(f.broker.id, 'pollDialog', {
      dialogId: opened.dialogId,
    });
    assert.equal(polled.status, 'cancelled');
    assert.equal(polled.answered, false);
    assert.equal(polled.confirmed, false);

    // Second cancel returns false.
    assert.equal(
      await f.agent.call<boolean>(f.broker.id, 'cancel', { dialogId: opened.dialogId }),
      false,
    );
  } finally {
    await f.stop();
  }
});

test('only the asking agent may pollDialog, awaitDialog, or cancel its dialog', async () => {
  const f = await fixture();
  try {
    const opened = await f.agent.call<OpenPromptResult>(f.broker.id, 'openPrompt', {
      title: 'Private question',
      message: 'API alias?',
    });
    await until(() => f.presented.length === 1, 'prompt presented');

    await assert.rejects(
      f.otherAgent.call(f.broker.id, 'pollDialog', { dialogId: opened.dialogId }),
      /Only the asker/,
    );
    await assert.rejects(
      f.otherAgent.call(f.broker.id, 'awaitDialog', { dialogId: opened.dialogId }),
      /Only the asker/,
    );
    await assert.rejects(
      f.otherAgent.call(f.broker.id, 'cancel', { dialogId: opened.dialogId }),
      /Only the asker/,
    );

    // Resolve and verify asker-only access still applies to retained answers.
    await f.desktop.call<boolean>(f.broker.id, 'respond', {
      dialogId: opened.dialogId,
      confirmed: true,
      value: 'secret-alias',
    });
    await assert.rejects(
      f.otherAgent.call(f.broker.id, 'pollDialog', { dialogId: opened.dialogId }),
      /Only the asker/,
    );
    await assert.rejects(
      f.otherAgent.call(f.broker.id, 'awaitDialog', { dialogId: opened.dialogId }),
      /Only the asker/,
    );
  } finally {
    await f.stop();
  }
});

test('unknown dialogId returns status unknown with answered=false and confirmed=false', async () => {
  const f = await fixture();
  try {
    const polled = await f.agent.call<DialogPollResult>(f.broker.id, 'pollDialog', {
      dialogId: 'dlg-nonexistent',
    });
    assert.equal(polled.status, 'unknown');
    assert.equal(polled.answered, false);
    assert.equal(polled.confirmed, false);

    const awaited = await f.agent.call<AwaitDialogResult>(f.broker.id, 'awaitDialog', {
      dialogId: 'dlg-nonexistent',
    });
    assert.equal(awaited.status, 'unknown');
    assert.equal(awaited.answered, false);
    assert.equal(awaited.confirmed, false);
  } finally {
    await f.stop();
  }
});

test('blocking askPerson remains intact alongside concurrent non-blocking openPrompt dialogs', async () => {
  const f = await fixture();
  try {
    // Agent 1 opens a non-blocking prompt.
    const nonBlocking = await f.agent.call<OpenPromptResult>(f.broker.id, 'openPrompt', {
      title: 'Non-blocking prompt',
      message: 'First question',
    });
    await until(() => f.presented.length === 1, 'non-blocking prompt presented');

    // Agent 2 uses legacy blocking askPerson (options kind) concurrently.
    const blockingPromise = f.otherAgent.call<{
      answered: boolean;
      confirmed: boolean;
      option?: string;
    }>(f.broker.id, 'askPerson', {
      kind: 'options',
      title: 'Blocking choice',
      message: 'Pick one',
      groups: [
        {
          label: 'Actions',
          options: [
            { id: 'allow', label: 'Allow', tone: 'good' },
            { id: 'deny', label: 'Deny', tone: 'bad' },
          ],
        },
      ],
    });

    // Answer the first dialog; presenter advances to the blocking one.
    await f.desktop.call<boolean>(f.broker.id, 'respond', {
      dialogId: nonBlocking.dialogId,
      confirmed: true,
      value: 'first-answer',
    });
    await until(() => f.presented.length === 2, 'blocking options dialog presented');
    const blockingDialogId = f.presented[1].dialogId as string;

    await f.desktop.call<boolean>(f.broker.id, 'respond', {
      dialogId: blockingDialogId,
      confirmed: true,
      option: 'allow',
    });

    const blockingAnswer = await blockingPromise;
    assert.equal(blockingAnswer.answered, true);
    assert.equal(blockingAnswer.confirmed, true);
    assert.equal(blockingAnswer.option, 'allow');

    const polledFirst = await f.agent.call<DialogPollResult>(f.broker.id, 'pollDialog', {
      dialogId: nonBlocking.dialogId,
    });
    assert.equal(polledFirst.status, 'answered');
    assert.equal(polledFirst.value, 'first-answer');
  } finally {
    await f.stop();
  }
});

test('stopping DialogBroker cancels pending awaitDialog waiters cleanly', async () => {
  const f = await fixture();
  let stopped = false;
  try {
    const opened = await f.agent.call<OpenPromptResult>(f.broker.id, 'openPrompt', {
      title: 'Shutdown test',
      message: 'Will broker stop cleanly?',
    });
    await until(() => f.presented.length === 1, 'prompt presented');

    const waiter = f.agent.call<AwaitDialogResult>(f.broker.id, 'awaitDialog', {
      dialogId: opened.dialogId,
    });
    await new Promise(r => setTimeout(r, 15));

    await f.broker.stop();
    stopped = true;

    const result = await waiter;
    assert.equal(result.dialogId, opened.dialogId);
    assert.equal(result.status, 'cancelled');
    assert.equal(result.answered, false);
    assert.equal(result.confirmed, false);
  } finally {
    if (!stopped) await f.stop();
    else {
      await f.agent.stop();
      await f.otherAgent.stop();
      await f.desktop.stop();
    }
  }
});
