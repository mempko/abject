/**
 * Takeaway 6: Shell policy maxTimeoutMs setting in SettingsManager.
 *
 * Verifies default value, schema bounds, validation, rounding, persistence,
 * reload fallback on corrupt storage, and propagation to ShellExecutor.
 *
 * Run: node --import tsx --test --test-isolation=none src/objects/settings-manager.shell-timeout.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MessageBus } from '../runtime/message-bus.js';
import { Abject } from '../core/abject.js';
import { Registry } from './registry.js';
import {
  SettingsManager,
  DEFAULT_SHELL_MAX_TIMEOUT_MS,
  MIN_SHELL_MAX_TIMEOUT_MS,
  MAX_SHELL_MAX_TIMEOUT_MS,
  type ShellSettings,
} from './settings-manager.js';
import { request } from '../core/message.js';
import type { AbjectId, AbjectMessage, AbjectManifest, InterfaceId } from '../core/types.js';

function mkManifest(name: string, description: string): AbjectManifest {
  return {
    name,
    description,
    version: '1.0.0',
    interface: {
      id: `abjects:${name.toLowerCase()}` as InterfaceId,
      name,
      description,
      methods: [
        { name: 'ping', description: 'Ping', parameters: [], returns: { kind: 'primitive', primitive: 'string' } },
      ],
    },
    tags: ['test'],
  } as unknown as AbjectManifest;
}

class Stub extends Abject {
  constructor(name: string, description: string) {
    super({ manifest: mkManifest(name, description) });
  }
  async call<T>(to: AbjectId, method: string, payload: unknown = {}): Promise<T> {
    return this.request<T>(request(this.id, to, method, payload));
  }
  hook(method: string, fn: (msg: AbjectMessage) => unknown): void {
    this.on(method, fn);
  }
}

class WorkspaceManagerStub extends Stub {
  answers = new Map<AbjectId, { accessMode: string; joined?: boolean } | null>();
  constructor() {
    super('WorkspaceManager', 'Answers findWorkspaceForObject from a scripted map');
    this.on('findWorkspaceForObject', (msg: AbjectMessage) => {
      const { objectId } = msg.payload as { objectId: AbjectId };
      return this.answers.get(objectId) ?? null;
    });
  }
}

class StorageStub extends Stub {
  data = new Map<string, unknown>();
  constructor() {
    super('Storage', 'In-memory key/value storage');
    this.on('set', (msg: AbjectMessage) => {
      const { key, value } = msg.payload as { key: string; value: unknown };
      this.data.set(key, value);
      return { ok: true };
    });
    this.on('get', (msg: AbjectMessage) => {
      const { key } = msg.payload as { key: string };
      return this.data.has(key) ? this.data.get(key) : null;
    });
    this.on('delete', (msg: AbjectMessage) => {
      const { key } = msg.payload as { key: string };
      this.data.delete(key);
      return { ok: true };
    });
  }
}

interface Harness {
  bus: MessageBus;
  reg: Registry;
  settings: SettingsManager;
  storage: StorageStub;
  caller: Stub;
  shellUpdates: Array<Record<string, unknown>>;
}

async function harness(seed: { storage?: Record<string, unknown> } = {}): Promise<Harness> {
  const bus = new MessageBus();
  const reg = new Registry();
  await reg.init(bus);

  const wm = new WorkspaceManagerStub();
  await wm.init(bus);
  reg.registerObject(wm.id, wm.manifest, undefined, undefined, undefined, 'WorkspaceManager');

  const storage = new StorageStub();
  for (const [k, v] of Object.entries(seed.storage ?? {})) storage.data.set(k, v);
  await storage.init(bus);
  reg.registerObject(storage.id, storage.manifest, undefined, undefined, undefined, 'Storage');

  const llm = new Stub('LLM', 'Language model service stand-in');
  await llm.init(bus);
  llm.hook('listProviderDescriptions', () => []);
  llm.hook('*', () => []);
  reg.registerObject(llm.id, llm.manifest, undefined, undefined, undefined, 'LLM');

  const ui = new Stub('UIServer', 'UI server stand-in');
  await ui.init(bus);
  ui.hook('*', () => ({}));
  reg.registerObject(ui.id, ui.manifest, undefined, undefined, undefined, 'UIServer');

  const authGate = new Stub('AuthGate', 'Login and session stand-in');
  await authGate.init(bus);
  authGate.hook('*', () => ({}));
  reg.registerObject(authGate.id, authGate.manifest, undefined, undefined, undefined, 'AuthGate');

  const shellUpdates: Array<Record<string, unknown>> = [];
  const shellExec = new Stub('ShellExecutor', 'Shell executor stand-in');
  await shellExec.init(bus);
  shellExec.hook('updatePermissions', (msg: AbjectMessage) => {
    shellUpdates.push(msg.payload as Record<string, unknown>);
    return { ok: true };
  });
  reg.registerObject(shellExec.id, shellExec.manifest, undefined, undefined, undefined, 'ShellExecutor');

  const caller = new Stub('LocalAgent', 'Local workspace caller');
  await caller.init(bus);
  reg.registerObject(caller.id, caller.manifest, undefined, undefined, undefined, 'LocalAgent', 'test:local-agent');
  wm.answers.set(caller.id, { accessMode: 'local', joined: false });

  const settings = new SettingsManager();
  reg.registerObject(settings.id, settings.manifest, undefined, undefined, undefined, 'SettingsManager');
  settings.setRegistryHint(reg.id);
  await settings.init(bus);

  return { bus, reg, settings, storage, caller, shellUpdates };
}

function unwrapShell(res: unknown): ShellSettings {
  const obj = res as Record<string, unknown>;
  if (obj && typeof obj === 'object' && 'shell' in obj && obj.shell && typeof obj.shell === 'object') {
    return obj.shell as ShellSettings;
  }
  if (obj && typeof obj === 'object' && 'values' in obj && obj.values && typeof obj.values === 'object') {
    return obj.values as ShellSettings;
  }
  return obj as unknown as ShellSettings;
}

test('shell maxTimeoutMs defaults to 900_000 and is exposed in schema', async () => {
  const h = await harness();
  const shell = unwrapShell(await h.caller.call(h.settings.id, 'getSettings', { section: 'shell' }));
  assert.equal(shell.maxTimeoutMs, DEFAULT_SHELL_MAX_TIMEOUT_MS);
  assert.equal(DEFAULT_SHELL_MAX_TIMEOUT_MS, 900_000);
  assert.equal(MIN_SHELL_MAX_TIMEOUT_MS, 1_000);
  assert.equal(MAX_SHELL_MAX_TIMEOUT_MS, 86_400_000);

  const schemaRes = await h.caller.call<unknown>(h.settings.id, 'getSettingsSchema', {});
  const sections = (Array.isArray(schemaRes)
    ? schemaRes
    : ((schemaRes as { sections?: unknown[] }).sections ?? [])) as Array<{
      id: string;
      fields: Array<Record<string, unknown>>;
    }>;
  const shellSection = sections.find(s => s.id === 'shell');
  assert.ok(shellSection, 'shell section should exist in settings schema');
  const field = shellSection.fields.find(f => f.key === 'maxTimeoutMs');
  assert.ok(field, 'maxTimeoutMs field should exist in shell schema');
  assert.equal(field.type, 'number');
  assert.equal(field.min, MIN_SHELL_MAX_TIMEOUT_MS);
  assert.equal(field.max, MAX_SHELL_MAX_TIMEOUT_MS);
});

test('setSettings updates, rounds, persists, and propagates shell maxTimeoutMs to ShellExecutor', async () => {
  const h = await harness();
  await h.caller.call(h.settings.id, 'setSettings', {
    section: 'shell',
    values: { maxTimeoutMs: 120_000.6 },
  });

  const shell = unwrapShell(await h.caller.call(h.settings.id, 'getSettings', { section: 'shell' }));
  assert.equal(shell.maxTimeoutMs, 120_001);
  assert.equal(h.storage.data.get('global-settings:shellMaxTimeoutMs'), '120001');
  assert.ok(h.shellUpdates.length >= 1, 'ShellExecutor.updatePermissions should be called');
  assert.equal(h.shellUpdates[h.shellUpdates.length - 1].maxTimeoutMs, 120_001);

  // Exact min and max boundaries are accepted.
  await h.caller.call(h.settings.id, 'setSettings', {
    section: 'shell',
    values: { maxTimeoutMs: MIN_SHELL_MAX_TIMEOUT_MS },
  });
  assert.equal(
    unwrapShell(await h.caller.call(h.settings.id, 'getSettings', { section: 'shell' })).maxTimeoutMs,
    MIN_SHELL_MAX_TIMEOUT_MS,
  );
  assert.equal(h.shellUpdates[h.shellUpdates.length - 1].maxTimeoutMs, MIN_SHELL_MAX_TIMEOUT_MS);

  await h.caller.call(h.settings.id, 'setSettings', {
    section: 'shell',
    values: { maxTimeoutMs: MAX_SHELL_MAX_TIMEOUT_MS },
  });
  assert.equal(
    unwrapShell(await h.caller.call(h.settings.id, 'getSettings', { section: 'shell' })).maxTimeoutMs,
    MAX_SHELL_MAX_TIMEOUT_MS,
  );
  assert.equal(h.shellUpdates[h.shellUpdates.length - 1].maxTimeoutMs, MAX_SHELL_MAX_TIMEOUT_MS);
});

test('setSettings rejects out-of-range and non-numeric shell maxTimeoutMs values', async () => {
  const h = await harness();
  const invalidValues: unknown[] = [
    MIN_SHELL_MAX_TIMEOUT_MS - 1,
    0,
    -5_000,
    MAX_SHELL_MAX_TIMEOUT_MS + 1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '60000',
    null,
  ];
  for (const bad of invalidValues) {
    await assert.rejects(
      () => h.caller.call(h.settings.id, 'setSettings', {
        section: 'shell',
        values: { maxTimeoutMs: bad },
      }),
      /maxTimeoutMs/,
      `Expected rejection for value: ${String(bad)}`,
    );
  }

  const shell = unwrapShell(await h.caller.call(h.settings.id, 'getSettings', { section: 'shell' }));
  assert.equal(shell.maxTimeoutMs, DEFAULT_SHELL_MAX_TIMEOUT_MS);
});

test('loads persisted shell maxTimeoutMs on boot and propagates to ShellExecutor', async () => {
  const h = await harness({
    storage: { 'global-settings:shellMaxTimeoutMs': '300000' },
  });
  const shell = unwrapShell(await h.caller.call(h.settings.id, 'getSettings', { section: 'shell' }));
  assert.equal(shell.maxTimeoutMs, 300_000);
  assert.ok(h.shellUpdates.length >= 1, 'ShellExecutor.updatePermissions should run on boot when persisted');
  assert.equal(h.shellUpdates[h.shellUpdates.length - 1].maxTimeoutMs, 300_000);
});

test('falls back to default when persisted shell maxTimeoutMs is corrupt or out of range', async () => {
  for (const raw of ['not-a-number', '500', '999999999']) {
    const h = await harness({
      storage: { 'global-settings:shellMaxTimeoutMs': raw },
    });
    const shell = unwrapShell(await h.caller.call(h.settings.id, 'getSettings', { section: 'shell' }));
    assert.equal(shell.maxTimeoutMs, DEFAULT_SHELL_MAX_TIMEOUT_MS);
  }
});
