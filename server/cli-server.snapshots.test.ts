import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as net from 'node:net';
import { Abject } from '../src/core/abject.js';
import type { AbjectId, AbjectMessage, InterfaceId } from '../src/core/types.js';
import { MessageBus } from '../src/runtime/message-bus.js';
import { REGISTRY_ID } from '../src/objects/registry.js';
import { ExternalCreator } from '../src/objects/external-creator.js';
import { CliServer } from './cli-server.js';
import { SessionStore, type AuthConfig } from './auth.js';
import {
  AbjectClient,
  type SnapshotEntry,
  type SnapshotRestoreResult,
  type SnapshotDiffResult,
} from '../cli/client.js';
import {
  parseUndoArgs,
  formatSnapshotList,
  formatUndoRestore,
  formatSnapshotDiff,
  runUndoCommand,
} from '../cli/chat-ui.js';

interface RecordedCall {
  method: string;
  payload: unknown;
}

class MockRegistry extends Abject {
  private readonly entries = new Map<string, Abject>();

  constructor(id?: AbjectId) {
    super({
      id,
      manifest: {
        name: 'Registry',
        description: 'Mock registry for CliServer snapshot RPC tests',
        version: '1.0.0',
        interface: {
          id: 'abjects:registry' as InterfaceId,
          name: 'Registry',
          description: 'Mock registry',
          methods: [],
        },
        tags: ['system'],
      },
    });
    const toReg = (obj: Abject) => ({
      id: obj.id,
      manifest: obj.manifest,
      status: 'ready' as const,
      registeredAt: 1,
      owner: obj.id,
    });
    const findByName = (name: string) => {
      const exact = this.entries.get(name);
      if (exact) return exact;
      const lower = name.toLowerCase();
      for (const [k, v] of this.entries) {
        if (k.toLowerCase() === lower || v.manifest.name.toLowerCase() === lower) return v;
      }
      return undefined;
    };
    this.on('discover', (msg: AbjectMessage) => {
      const payload = (msg.payload ?? {}) as { name?: string; query?: string };
      const key = payload.name ?? payload.query;
      if (key) {
        const found = findByName(key);
        return found ? [toReg(found)] : [];
      }
      return [...this.entries.values()].map(toReg);
    });
    this.on('lookup', (msg: AbjectMessage) => {
      const payload = (msg.payload ?? {}) as { name?: string; id?: AbjectId; objectId?: AbjectId };
      if (payload.name) {
        const found = findByName(payload.name);
        return found ? toReg(found) : null;
      }
      const targetId = payload.id ?? payload.objectId;
      if (targetId) {
        for (const obj of this.entries.values()) {
          if (obj.id === targetId) return toReg(obj);
        }
      }
      return null;
    });
    this.on('list', () => [...this.entries.values()].map(toReg));
  }

  registerObject(name: string, obj: Abject): void {
    this.entries.set(name, obj);
  }

  unregisterName(name: string): void {
    this.entries.delete(name);
  }
}

class MockWorkspaceManager extends Abject {
  private readonly workspaces: Array<{ workspaceId: string; registryId: AbjectId }>;

  constructor(workspaces: Array<{ workspaceId: string; registryId: AbjectId }>) {
    super({
      manifest: {
        name: 'WorkspaceManager',
        description: 'Mock WorkspaceManager',
        version: '1.0.0',
        interface: {
          id: 'abjects:workspace-manager' as InterfaceId,
          name: 'WorkspaceManager',
          description: 'Mock WorkspaceManager',
          methods: [],
        },
        tags: ['system'],
      },
    });
    this.workspaces = workspaces;
    this.on('listWorkspacesDetailed', () => this.workspaces);
  }
}

class MockChatManager extends Abject {
  constructor() {
    super({
      manifest: {
        name: 'ChatManager',
        description: 'Mock ChatManager',
        version: '1.0.0',
        interface: {
          id: 'abjects:chat-manager' as InterfaceId,
          name: 'ChatManager',
          description: 'Mock ChatManager',
          methods: [],
        },
        tags: ['workspace'],
      },
    });
  }
}

class MockExternalCreator extends Abject {
  readonly calls: RecordedCall[] = [];
  listResult: unknown = [];
  undoResult: unknown = {
    restoredId: 'snap-1',
    preUndoSnapshotId: 'snap-pre-1',
    restoredFiles: 2,
    removedFiles: 1,
  } satisfies SnapshotRestoreResult;
  diffResult: unknown = {
    snapshotId: 'snap-1',
    stat: ' src/a.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)',
    diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new',
  } satisfies SnapshotDiffResult;

  constructor() {
    super({
      manifest: {
        name: 'ExternalCreator',
        description: 'Mock ExternalCreator for snapshot RPC tests',
        version: '1.0.0',
        interface: {
          id: 'abjects:external-creator' as InterfaceId,
          name: 'ExternalCreator',
          description: 'Mock ExternalCreator',
          methods: [],
        },
        tags: ['workspace'],
      },
    });
    this.on('listSnapshots', (msg: AbjectMessage) => {
      this.calls.push({ method: 'listSnapshots', payload: msg.payload });
      return this.listResult;
    });
    this.on('undoSnapshot', (msg: AbjectMessage) => {
      this.calls.push({ method: 'undoSnapshot', payload: msg.payload });
      return this.undoResult;
    });
    this.on('diffSnapshot', (msg: AbjectMessage) => {
      this.calls.push({ method: 'diffSnapshot', payload: msg.payload });
      return this.diffResult;
    });
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function withHarness(
  run: (ctx: {
    client: AbjectClient;
    creator: MockExternalCreator;
    wsRegistry: MockRegistry;
    workspaceId: string;
  }) => Promise<void>,
): Promise<void> {
  const bus = new MessageBus();
  const globalRegistry = new MockRegistry(REGISTRY_ID);
  const wsRegistry = new MockRegistry();
  const chatManager = new MockChatManager();
  const creator = new MockExternalCreator();
  const workspaceId = 'ws-test-1';
  const wsm = new MockWorkspaceManager([{ workspaceId, registryId: wsRegistry.id }]);

  globalRegistry.registerObject('WorkspaceManager', wsm);
  wsRegistry.registerObject('ChatManager', chatManager);
  wsRegistry.registerObject('ExternalCreator', creator);

  const port = await getFreePort();
  const authConfig: AuthConfig = { enabled: false, username: '', password: '' };
  const sessions = new SessionStore();
  const cliServer = new CliServer({
    port,
    bind: '127.0.0.1',
    authConfig,
    sessions,
  });

  await globalRegistry.init(bus);
  await wsRegistry.init(bus);
  await wsm.init(bus);
  await chatManager.init(bus);
  await creator.init(bus);
  await cliServer.init(bus, undefined, REGISTRY_ID);

  const client = new AbjectClient({
    url: `ws://127.0.0.1:${port}`,
    getCredentials: async () => null,
    onEvent: () => {},
    onClose: () => {},
  });

  try {
    await client.connect();
    await run({ client, creator, wsRegistry, workspaceId });
  } finally {
    client.close();
    await cliServer.stop();
    await creator.stop();
    await chatManager.stop();
    await wsm.stop();
    await wsRegistry.stop();
    await globalRegistry.stop();
    sessions.destroy();
  }
}

describe('CliServer workspace snapshot RPC routing', () => {
  it('routes listWorkspaceSnapshots, undoWorkspaceSnapshot, and diffWorkspaceSnapshot to ExternalCreator', async () => {
    await withHarness(async ({ client, creator, workspaceId }) => {
      const sampleEntry: SnapshotEntry = {
        id: 'snap-20261228-01',
        commitHash: 'abc1234567890',
        parentHash: null,
        treeHash: 'def9876543210',
        workRoot: '/tmp/project',
        projectName: 'Abject',
        note: 'before edit',
        createdAt: Date.UTC(2026, 11, 28, 8, 0, 0),
        changedFiles: 3,
        skippedLargeFiles: [],
        kind: 'checkpoint',
      };
      creator.listResult = [sampleEntry];

      const listed = await client.listWorkspaceSnapshots(workspaceId, {
        project: '  Abject  ',
        limit: 5.8,
      });
      assert.deepEqual(listed, [sampleEntry]);
      assert.deepEqual(creator.calls[0], {
        method: 'listSnapshots',
        payload: { project: 'Abject', limit: 5 },
      });

      const latestRestored = await client.undoWorkspaceSnapshot(workspaceId);
      assert.equal(latestRestored.restoredId, 'snap-1');
      assert.deepEqual(creator.calls[1], {
        method: 'undoSnapshot',
        payload: {},
      });

      const specificRestored = await client.undoWorkspaceSnapshot(workspaceId, {
        snapshotId: ' snap-20261228-01 ',
        project: ' Abject ',
      });
      assert.equal(specificRestored.preUndoSnapshotId, 'snap-pre-1');
      assert.deepEqual(creator.calls[2], {
        method: 'undoSnapshot',
        payload: { project: 'Abject', snapshotId: 'snap-20261228-01' },
      });

      const diffed = await client.diffWorkspaceSnapshot(workspaceId, 'snap-20261228-01', ' Abject ');
      assert.equal(diffed.snapshotId, 'snap-1');
      assert.deepEqual(creator.calls[3], {
        method: 'diffSnapshot',
        payload: { snapshotId: 'snap-20261228-01', project: 'Abject' },
      });
    });
  });

  it('surfaces ExternalCreator refusal errors and missing ExternalCreator cleanly', async () => {
    await withHarness(async ({ client, creator, wsRegistry, workspaceId }) => {
      creator.undoResult = { success: false, error: 'snapshot snap-missing not found' };
      await assert.rejects(
        () => client.undoWorkspaceSnapshot(workspaceId, { snapshotId: 'snap-missing' }),
        /snapshot snap-missing not found/,
      );

      wsRegistry.unregisterName('ExternalCreator');
      await assert.rejects(
        () => client.listWorkspaceSnapshots(workspaceId),
        /This workspace has no ExternalCreator/,
      );
    });
  });

  it('executes /undo CLI commands end-to-end through AbjectClient and CliServer', async () => {
    await withHarness(async ({ client, creator, workspaceId }) => {
      creator.listResult = [
        {
          id: 'snap-42',
          commitHash: '1111111',
          parentHash: null,
          treeHash: '2222222',
          workRoot: '/tmp/project',
          projectName: 'Abject',
          note: 'checkpoint',
          createdAt: Date.UTC(2026, 11, 28, 9, 15, 0),
          changedFiles: 1,
          skippedLargeFiles: [],
          kind: 'checkpoint',
        } satisfies SnapshotEntry,
      ];

      const listLines = await runUndoCommand(client, workspaceId, ['list', 'Abject']);
      assert.equal(listLines[0].text, 'workspace snapshots:');
      assert.match(listLines[1].text, /snap-42.*\[checkpoint\].*1 file.*\(Abject\).*checkpoint/);

      const diffLines = await runUndoCommand(client, workspaceId, ['diff', 'snap-42', 'Abject']);
      assert.equal(diffLines[0].text, 'diff for snapshot snap-1:');
      assert.ok(diffLines.some((l) => l.text === '+new' && l.color === 'green'));
      assert.ok(diffLines.some((l) => l.text === '-old' && l.color === 'red'));
      assert.ok(diffLines.some((l) => l.text === '@@ -1 +1 @@' && l.color === 'cyan'));

      const restoreLines = await runUndoCommand(client, workspaceId, ['snap-42']);
      assert.match(restoreLines[0].text, /restored snapshot snap-1 \(2 restored, 1 removed\)/);
      assert.match(restoreLines[1].text, /safety snapshot saved: snap-pre-1/);

      const badDiff = await runUndoCommand(client, workspaceId, ['diff']);
      assert.deepEqual(badDiff, [{ text: 'usage: /undo diff <id> [project]', color: 'yellow' }]);
    });
  });
});

describe('CLI /undo parsing and formatting', () => {
  it('parses /undo, /undo list, /undo diff, and /undo <id> variants', () => {
    assert.deepEqual(parseUndoArgs([]), { kind: 'restore' });
    assert.deepEqual(parseUndoArgs(['  ', '']), { kind: 'restore' });
    assert.deepEqual(parseUndoArgs(['list']), { kind: 'list' });
    assert.deepEqual(parseUndoArgs(['list', 'Abject']), { kind: 'list', project: 'Abject' });
    assert.deepEqual(parseUndoArgs(['list', 'My', 'App']), { kind: 'list', project: 'My App' });
    assert.deepEqual(parseUndoArgs(['diff']), { kind: 'error', message: 'usage: /undo diff <id> [project]' });
    assert.deepEqual(parseUndoArgs(['diff', 's1']), { kind: 'diff', snapshotId: 's1' });
    assert.deepEqual(parseUndoArgs(['diff', 's1', 'Abject']), { kind: 'diff', snapshotId: 's1', project: 'Abject' });
    assert.deepEqual(parseUndoArgs(['s1']), { kind: 'restore', snapshotId: 's1' });
    assert.deepEqual(parseUndoArgs(['s1', 'Abject']), { kind: 'restore', snapshotId: 's1', project: 'Abject' });
  });

  it('formats empty list, empty diff, and restore output cleanly', () => {
    assert.deepEqual(formatSnapshotList([]), [{ text: 'no snapshots found', color: 'dim' }]);

    const emptyDiff = formatSnapshotDiff({ snapshotId: 's0', stat: '', diff: '' });
    assert.deepEqual(emptyDiff, [
      { text: 'diff for snapshot s0:', color: 'bold' },
      { text: '(no differences)', color: 'dim' },
    ]);

    const restored = formatUndoRestore({
      restoredId: 's0',
      preUndoSnapshotId: 's-pre',
      restoredFiles: 1,
      removedFiles: 0,
    });
    assert.equal(restored.length, 2);
    assert.equal(restored[0].color, 'green');
    assert.match(restored[0].text, /1 restored, 0 removed/);
    assert.match(restored[1].text, /s-pre/);

    const restoredWithoutSafety = formatUndoRestore({
      restoredId: 's0',
      preUndoSnapshotId: null,
      restoredFiles: 2,
      removedFiles: 1,
    });
    assert.equal(restoredWithoutSafety.length, 1);
    assert.equal(restoredWithoutSafety[0].color, 'green');
    assert.match(restoredWithoutSafety[0].text, /2 restored, 1 removed/);
    assert.doesNotMatch(restoredWithoutSafety[0].text, /null/);
  });

  it('declares listSnapshots, undoSnapshot, and diffSnapshot on ExternalCreator manifest', () => {
    const creator = new ExternalCreator();
    const methods = creator.manifest.interface.methods.map(m => m.name);
    assert.ok(methods.includes('listSnapshots'));
    assert.ok(methods.includes('undoSnapshot'));
    assert.ok(methods.includes('diffSnapshot'));
  });
});
