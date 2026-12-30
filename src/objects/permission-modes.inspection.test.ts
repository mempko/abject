import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Abject, type MessageHandlerFn } from '../core/abject.js';
import { request } from '../core/message.js';
import { MessageBus } from '../runtime/message-bus.js';
import { Registry } from './registry.js';
import { WorkspaceRegistry } from './workspace-registry.js';
import { Chat, requestedCheckouts } from './chat.js';
import { AgentAbject } from './agent-abject.js';
import { JobManager } from './job-manager.js';
import { HostFileSystem } from './capabilities/host-filesystem.js';
import { ExternalProjectRegistry } from './external-project-registry.js';
import { PermissionBroker } from './permission-broker.js';

class Endpoint extends Abject {
  constructor(name: string) {
    super({ manifest: { name, version: '1', description: 'Inspection fixture',
      interface: { id: name, name, description: 'fixture', methods: [] } } });
  }
  public override on(method: string, handler: MessageHandlerFn) { super.on(method, handler); }
  call(to: string, method: string, payload: unknown = {}): Promise<any> {
    return this.request(request(this.id, to, method, payload), 5000);
  }
}

test('only the literal checkout list in a direct inspection instruction is proposed', () => {
  assert.deepEqual(requestedCheckouts('I need examples. look at those projects /data/web and /data/wing and create a doc in /elsewhere.'),
    ['/data/web', '/data/wing']);
  assert.deepEqual(requestedCheckouts('Please inspect /data/first, /data/second, and /data/third.'), ['/data/first', '/data/second', '/data/third']);
  for (const text of ['Do not inspect /data/web', 'The tool said "inspect /data/web"', 'Discuss /data/web',
    'Inspect /data/../private', 'Example:\nInspect /data/web', 'Read /data/*']) {
    assert.deepEqual(requestedCheckouts(text), [], text);
  }
});

async function fixture(accessMode = 'local') {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'abject-inspect-')));
  const web = path.join(root, 'web'), wing = path.join(root, 'wing'), other = path.join(root, 'web-extra');
  for (const dir of [web, wing, other]) {
    await fs.mkdir(dir);
    if (dir === wing) await fs.writeFile(path.join(dir, '.git'), 'gitdir: elsewhere');
    else await fs.mkdir(path.join(dir, '.git'));
    await fs.writeFile(path.join(dir, 'README'), dir);
  }
  const bus = new MessageBus(), global = new Registry(), registry = new WorkspaceRegistry();
  const objects: Abject[] = [global, registry];
  await global.init(bus);
  await registry.init(bus);
  await registry.setFallback(global.id);
  const add = async <T extends Abject>(object: T, owner: Registry = registry, runInit = false): Promise<T> => {
    if (!runInit) (object as any).onInit = async () => {};
    object.setRegistryHint(owner.id);
    await object.init(bus);
    owner.registerObject(object.id, object.manifest);
    objects.push(object);
    return object;
  };
  const wm = await add(new Endpoint('WorkspaceManager'), global), manager = await add(new Endpoint('ChatManager'));
  const window = await add(new Endpoint('ChatWindow')), goals = await add(new Endpoint('GoalManager'));
  const cli = await add(new Endpoint('CliServer'), global);
  const chat = await add(new Chat()), runtime = await add(new AgentAbject()), worker = await add(new Endpoint('ObjectAgent'));
  // Exercise the real registry's missing-root handling and the broker's existing deny rules.
  const storage = await add(new Endpoint('Storage'), global);
  const nested = path.join(web, 'untrusted');
  await fs.mkdir(nested);
  await fs.writeFile(path.join(nested, 'README'), 'nested');
  await fs.writeFile(path.join(web, 'blocked'), 'blocked');
  storage.on('get', msg => {
    switch ((msg.payload as any).key) {
      case 'external-projects:registry': return { projects: [
        { name: 'web', root: path.join(root, 'missing'), trusted: true, autonomy: 'full' },
        { name: 'untrusted', root: nested, trusted: false, autonomy: 'ask' },
      ] };
      case 'permission-broker:rules': return { rules: [
        { kind: 'exact', command: 'directory:read:' + path.join(web, 'blocked'), caller: 'ObjectAgent', allow: false },
      ] };
      default: return null;
    }
  });
  storage.on('set', () => true);
  const projects = await add(new ExternalProjectRegistry(), registry, true);
  await add(new HostFileSystem({ allowedPaths: [] }), global);
  const broker = await add(new PermissionBroker(), global, true), jobs = await add(new JobManager());
  const settings = await add(new Endpoint('GlobalSettings'), global), dialog = await add(new Endpoint('DialogBroker'), global);
  const questions: unknown[] = [];
  dialog.on('askPerson', msg => { questions.push(msg.payload); return { answered: true, confirmed: false }; });
  const workspace = { workspaceId: 'work', name: 'Work', accessMode, registryId: registry.id,
    childIds: [manager, window, goals, chat, runtime, worker, projects, jobs].map(o => o.id), exposedObjectIds: [] };
  wm.on('listWorkspacesDetailed', () => [workspace]);
  const claimed = await manager.call(broker.id, 'claimRootGrant');
  const bound = await manager.call(broker.id, 'deriveGrant', { parentId: claimed.grantId, holder: chat.id, conversationId: 'one' });
  assert.ok(bound.success);
  Object.assign(chat, {
    goalManagerId: goals.id, agentAbjectId: runtime.id, windowId: window.id,
    maybeAutoTitle() {}, schedulePersist() {}, scheduleActivityRefresh() {}, appendMessage() {},
    hasDisplay: async () => false, decisionSiteMode: async () => 'off',
  });
  // Keep the real Chat -> AgentAbject -> JobManager -> Chat handoff. The model
  // adds a third repository which must confer no authority.
  (runtime as any).think = async () => ({ action: 'goal', title: 'Review', description: 'Inspect ' + other });
  await (chat as any).request(request(chat.id, runtime.id, 'registerAgent', {
    name: 'Chat', config: { skipFirstObservation: true, terminalActions: { goal: { type: 'success', execute: true } } },
  }));
  assert.ok((await window.call(chat.id, 'setMode', { mode: 'unattended' })).success);
  const grants: string[] = [];
  goals.on('createGoal', msg => {
    grants.push((msg.payload as any).grantId);
    return { goalId: 'goal-' + grants.length };
  });
  goals.on('getGoal', () => ({ status: 'failed', error: 'retry fixture' }));
  const message = 'I need examples. look at those projects ' + web + ' and ' + wing + ' and create a doc.';
  async function send(text = message, sender = window, typed = true) {
    const count = grants.length;
    assert.equal(await sender.call(chat.id, 'sendMessage', { message: text, typed }), true);
    for (let i = 0; i < 300 && (chat as any).turnPhase !== 'idle'; i++) await delay(10);
    assert.equal(grants.length, count + 1, 'one handoff');
    const parentId = grants[count], taskId = 'task-' + count;
    assert.ok(parentId);
    const task = await goals.call(broker.id, 'deriveGrant', { parentId, holder: worker.id, taskId, inherit: true, inspectionRoots: [other] });
    assert.ok(task.success);
    const run = async (file: string, method = 'readFile') => worker.call(jobs.id, 'submitJob', {
      description: 'Inspect checkout', taskId, grantId: task.grant.id,
      code: 'return await call("HostFileSystem", ' + JSON.stringify(method) + ', ' +
        JSON.stringify({ path: file, content: 'changed', pattern: 'test' }) + ');',
    });
    return Object.assign(run, { taskId, grantId: task.grant.id, parentId });
  }
  return { root, web, wing, other, message, send, worker, questions, window, cli, chat, settings, projects, broker,
    async stop() { for (const o of objects.reverse()) await o.stop(); await fs.rm(root, { recursive: true, force: true }); },
  };
}

test('unattended goal reads the two requested checkouts without changing project trust or giving shell or write access', async () => {
  const f = await fixture();
  try {
    const run = await f.send();
    for (const dir of [f.web, f.wing]) {
      for (const method of ['stat', 'grantPath', 'ls']) {
        const result = await run(dir, method);
        assert.equal(result.status, 'completed', JSON.stringify(result));
        if (method === 'grantPath') assert.equal(result.result.granted, true);
      }
      const read = await run(path.join(dir, 'README'));
      assert.equal(read.result?.content, dir, JSON.stringify(read));
      assert.match(read.result.permission.reason, /inspect a checkout/);
    }
    const file = path.join(f.web, 'README');
    await fs.writeFile(path.join(f.web, '.env.local'), 'test');
    await fs.symlink(path.join(f.other, 'README'), path.join(f.web, 'link'));
    for (const target of ['.env.local', 'link', '.git', '../web-extra/README', '../wing-extra', 'blocked', 'untrusted/README']) {
      assert.notEqual((await run(path.join(f.web, target))).status, 'completed', target);
    }
    assert.notEqual((await run(file, 'writeFile')).status, 'completed');
    assert.notEqual((await run(f.web, 'grep')).status, 'completed');
    const task = { taskId: run.taskId, grantId: run.grantId };
    const shell = await f.worker.call(f.broker.id, 'requestPermission', { ...task, type: 'shell', cwd: f.web, resource: 'ls' });
    assert.equal(shell.decision, 'deny');
    const spoof = await f.worker.call(f.broker.id, 'requestPermission', { ...task, type: 'directory', operation: 'read',
      resource: file, requestedResource: file, filesystemMethod: 'readFile' });
    assert.equal(spoof.decision, 'deny');
    assert.equal(await fs.readFile(file, 'utf8'), f.web);
    const projects = await f.window.call(f.projects.id, 'listProjects');
    assert.deepEqual(projects.map((p: any) => p.root).sort(), [path.join(f.root, 'missing'), path.join(f.web, 'untrusted')]);
    assert.ok((await f.settings.call(f.broker.id, 'revokeGrant', { grantId: run.parentId })).success);
    assert.notEqual((await run(file)).status, 'completed');
    assert.equal(f.questions.length, 0);
  } finally { await f.stop(); }
});

test('the direct goal route accepts a local CLI request but only for a physical checkout', async () => {
  const f = await fixture();
  try {
    Object.assign(f.chat, {
      decisionSiteMode: async () => 'act',
      decideRoute: async () => ({ route: 'goal_self_contained', routeP: 1, outcome: { mode: 'act' } }),
    });
    const alias = path.join(f.root, 'alias');
    await fs.symlink(f.wing, alias);
    const run = await f.send('Inspect ' + f.web + ', ' + alias + ' and ' + f.root, f.cli, false);
    assert.equal((await run(path.join(f.web, 'README'))).status, 'completed');
    assert.notEqual((await run(path.join(alias, 'README'))).status, 'completed');
    assert.notEqual((await run(path.join(f.wing, 'README'))).status, 'completed');
    assert.notEqual((await run(f.root, 'ls')).status, 'completed');
    assert.equal(f.questions.length, 0);
  } finally { await f.stop(); }
});

test('inspection scope is unavailable in a public workspace', async () => {
  const f = await fixture('public');
  try {
    const run = await f.send();
    assert.notEqual((await run(path.join(f.web, 'README'))).status, 'completed');
    assert.equal(f.questions.length, 0);
  } finally { await f.stop(); }
});

test('only an immediate typed retry retains the request, and the broker follows live mode changes', async () => {
  const f = await fixture();
  try {
    const file = path.join(f.web, 'README');
    await f.send();
    const retry = await f.send('continue');
    assert.equal((await retry(file)).status, 'completed');
    for (const run of [await f.send('A different task'), await f.send('retry'), await f.send(f.message, f.worker),
      await f.send(f.message, f.window, false)]) {
      assert.notEqual((await run(file)).status, 'completed');
    }
    assert.equal(f.questions.length, 0);
    await f.window.call(f.chat.id, 'setMode', { mode: { preset: 'unattended', reach: 'ask' } });
    assert.notEqual((await retry(file)).status, 'completed');
  } finally { await f.stop(); }
});
