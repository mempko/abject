/**
 * An agent's typed question shown in its conversation instead of a dialog
 * window, against a real DialogBroker: the conversation following the goal
 * takes it and only it may answer; the answer reaches the asker as the
 * popup's did (an answer, or a decline as Cancel was); a question no
 * conversation takes, or that a closing conversation lets go of, goes to the
 * dialog window as before. Also the card's states.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Abject, type MessageHandlerFn } from '../core/abject.js';
import { request } from '../core/message.js';
import { MessageBus } from '../runtime/message-bus.js';
import { Registry } from './registry.js';
import { DialogBroker } from './dialog-broker.js';
import { cleanCardData } from './standard-card.js';
import { questionCardData, questionOutcomeText } from './question-card.js';

class Endpoint extends Abject {
  constructor(name: string) {
    super({ manifest: { name, version: '1', description: 'Question fixture',
      interface: { id: name, name, description: 'fixture', methods: [] } } });
  }
  public override on(method: string, handler: MessageHandlerFn) { super.on(method, handler); }
  call(to: string, method: string, payload: unknown = {}, ms = 5000): Promise<any> { return this.request(request(this.id, to, method, payload), ms); }
}

async function until(done: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 3000;
  while (!done()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 5));
  }
}

async function fixture() {
  const bus = new MessageBus(), registry = new Registry(), objects: Abject[] = [registry];
  await registry.init(bus);
  const add = async <T extends Abject>(object: T): Promise<T> => {
    (object as any).onInit = async () => {};
    object.setRegistryHint(registry.id); await object.init(bus); registry.registerObject(object.id, object.manifest); objects.push(object); return object;
  };
  const broker = await add(new DialogBroker());
  // Built-in identity comes from the Factory in a running system; here the test says which objects count.
  const builtIn = new Set<string>();
  (broker as any).isBuiltInCaller = async (id: string) => builtIn.has(id);

  const desktop = await add(new Endpoint('WidgetManager'));
  const presented: Array<Record<string, any>> = [];
  desktop.on('presentDialog', (m) => { presented.push(m.payload as Record<string, any>); });
  desktop.on('dismissDialog', () => undefined);
  assert.equal(await desktop.call(broker.id, 'registerPresenter', { objectId: desktop.id, kinds: ['confirm', 'prompt'] }), true);
  assert.equal(await desktop.call(broker.id, 'seal'), true);

  const makeChat = async (take: () => boolean) => {
    const chat = await add(new Endpoint('Chat'));
    builtIn.add(chat.id);
    const offers: Array<Record<string, any>> = [], closed: Array<Record<string, any>> = [];
    chat.on('offerQuestion', (m) => { offers.push(m.payload as Record<string, any>); return take(); });
    chat.on('questionClosed', (m) => { closed.push(m.payload as Record<string, any>); });
    assert.equal(await chat.call(broker.id, 'watchQuestions'), true);
    return { chat, offers, closed };
  };
  const agent = await add(new Endpoint('AgentAbject'));
  const ask = (payload: Record<string, unknown>) => agent.call(broker.id, 'askPerson',
    { kind: 'prompt', title: 'ExternalCreator has a question', message: 'Which branch should I use?', ...payload }, 10_000);
  const claimed = () => (broker as any).claimed as Map<string, string>;
  return {
    broker, desktop, presented, makeChat, ask, claimed, add,
    async stop() { for (const o of objects.reverse()) await o.stop(); },
  };
}

test('a goal\'s question goes to the conversation following it, and its answer reaches the agent', async () => {
  const f = await fixture();
  try {
    const { chat, offers, closed } = await f.makeChat(() => true);
    const answer = f.ask({ goalId: 'goal-1', choices: ['main', 'dev', 'MAIN'] });
    await until(() => f.claimed().size === 1, 'the conversation to take the question');
    assert.equal(offers.length, 1);
    assert.equal(offers[0].goalId, 'goal-1');
    assert.equal(offers[0].message, 'Which branch should I use?');
    assert.equal(offers[0].title, 'ExternalCreator has a question');
    assert.deepEqual(offers[0].choices, ['main', 'dev']);
    assert.equal(f.presented.length, 0, 'no dialog window for a question the conversation shows');

    assert.equal(await chat.call(f.broker.id, 'respond', { dialogId: offers[0].dialogId, confirmed: true, value: 'dev' }), true);
    const got = await answer;
    assert.equal(got.answered, true);
    assert.equal(got.confirmed, true);
    assert.equal(got.value, 'dev');
    assert.equal(got.via, 'chat');
    await until(() => closed.length === 1, 'the conversation to hear the question closed');
    assert.deepEqual(closed[0], { dialogId: offers[0].dialogId, answered: true, confirmed: true, value: 'dev' });
    assert.equal(f.presented.length, 0);
  } finally { await f.stop(); }
});

test('declining in the conversation reaches the agent as the dialog\'s Cancel did', async () => {
  const f = await fixture();
  try {
    const { chat, offers, closed } = await f.makeChat(() => true);
    const answer = f.ask({ goalId: 'goal-1' });
    await until(() => f.claimed().size === 1, 'the conversation to take the question');
    assert.equal(await chat.call(f.broker.id, 'respond', { dialogId: offers[0].dialogId, confirmed: false }), true);
    const got = await answer;
    assert.equal(got.answered, true);
    assert.equal(got.confirmed, false);
    assert.equal(got.value, undefined);
    await until(() => closed.length === 1, 'the conversation to hear the question closed');
    assert.equal(closed[0].answered, true);
    assert.equal(closed[0].confirmed, false);
  } finally { await f.stop(); }
});

test('a question no conversation takes goes to the dialog window', async () => {
  const f = await fixture();
  try {
    const { offers } = await f.makeChat(() => false);
    const answer = f.ask({ goalId: 'goal-elsewhere' });
    await until(() => f.presented.length === 1, 'the dialog window');
    assert.equal(offers.length, 1);
    assert.equal(f.claimed().size, 0);
    assert.equal(await f.desktop.call(f.broker.id, 'respond', { dialogId: f.presented[0].dialogId, confirmed: true, value: 'main' }), true);
    const got = await answer;
    assert.equal(got.value, 'main');
    assert.equal(got.via, 'presenter');
  } finally { await f.stop(); }
});

test('a question without a goal is never offered to a conversation', async () => {
  const f = await fixture();
  try {
    const { offers } = await f.makeChat(() => true);
    const answer = f.ask({});
    await until(() => f.presented.length === 1, 'the dialog window');
    assert.equal(offers.length, 0);
    await f.desktop.call(f.broker.id, 'respond', { dialogId: f.presented[0].dialogId, confirmed: false });
    const got = await answer;
    assert.equal(got.confirmed, false);
  } finally { await f.stop(); }
});

test('only the conversation showing a question may answer it, and a closing one hands it to the window', async () => {
  const f = await fixture();
  try {
    const first = await f.makeChat(() => true);
    const other = await f.makeChat(() => false);
    const answer = f.ask({ goalId: 'goal-1' });
    await until(() => f.claimed().size === 1, 'the first conversation to take the question');
    const dialogId = first.offers[0].dialogId;
    await assert.rejects(other.chat.call(f.broker.id, 'respond', { dialogId, confirmed: true, value: 'sneaky' }));

    assert.equal(await first.chat.call(f.broker.id, 'unwatchQuestions'), true);
    await until(() => f.presented.length === 1, 'the dialog window after the conversation closed');
    assert.equal(f.presented[0].dialogId, dialogId);
    await f.desktop.call(f.broker.id, 'respond', { dialogId, confirmed: true, value: 'main' });
    const got = await answer;
    assert.equal(got.value, 'main');
    assert.equal(got.via, 'presenter');
    assert.equal(first.closed.length, 0, 'a conversation that let go hears nothing more');
  } finally { await f.stop(); }
});

test('an object that is not a built-in conversation cannot watch questions', async () => {
  const f = await fixture();
  try {
    const stranger = await f.add(new Endpoint('Chat'));
    await assert.rejects(stranger.call(f.broker.id, 'watchQuestions'));
    const answer = f.ask({ goalId: 'goal-1' });
    await until(() => f.presented.length === 1, 'the dialog window');
    await f.desktop.call(f.broker.id, 'respond', { dialogId: f.presented[0].dialogId, confirmed: false });
    await answer;
  } finally { await f.stop(); }
});

test('the question card says who asks, then what became of the question', () => {
  const open = cleanCardData(questionCardData('ExternalCreator has a question'));
  assert.equal(open.title, 'ExternalCreator has a question');
  assert.equal(open.tone, 'caution');
  const answered = cleanCardData(questionCardData('ExternalCreator has a question', { answered: true, confirmed: true, value: 'Use the  dev\nbranch' }));
  assert.equal(answered.label, 'Answered');
  assert.equal(answered.tone, 'done');
  assert.equal(answered.body, 'Use the dev branch');
  const long = cleanCardData(questionCardData('X has a question', { answered: true, confirmed: true, value: 'a'.repeat(5000) }));
  assert.ok(long.body!.length <= 600);
  assert.equal(cleanCardData(questionCardData('X has a question', { answered: true, confirmed: false })).label, 'Declined');
  assert.equal(cleanCardData(questionCardData('X has a question', { answered: false, confirmed: false })).label, 'Closed');
  assert.equal(questionOutcomeText({ answered: true, confirmed: true, value: 'dev' }), 'Answered: dev');
  assert.equal(questionOutcomeText({ answered: true, confirmed: false }), 'Declined to answer.');
});
