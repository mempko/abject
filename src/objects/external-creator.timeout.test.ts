import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Abject } from '../core/abject.js';
import { request } from '../core/message.js';
import type { AbjectId, AbjectMessage, InterfaceId } from '../core/types.js';
import { MessageBus } from '../runtime/message-bus.js';
import {
  HeadTailBuffer as CoreHeadTailBuffer,
  truncateMiddle as coreTruncateMiddle,
  DEFAULT_HEAD_TAIL_BUFFER_BYTES as CORE_DEFAULT_HEAD_TAIL_BUFFER_BYTES,
  DEFAULT_MIDDLE_TRUNCATE_CHARS as CORE_DEFAULT_MIDDLE_TRUNCATE_CHARS,
} from '../core/tool-output.js';
import {
  HeadTailBuffer,
  truncateMiddle,
  DEFAULT_HEAD_TAIL_BUFFER_BYTES,
  DEFAULT_MIDDLE_TRUNCATE_CHARS,
} from '../index.js';
import { ExternalCreator, validateBashTimeout } from './external-creator.js';

class MockAgentAbject extends Abject {
  readonly registered: unknown[] = [];

  constructor() {
    super({
      manifest: {
        name: 'AgentAbject',
        description: 'Mock agent runtime for ExternalCreator tests',
        version: '1.0.0',
        interface: {
          id: 'abjects:test-agent' as InterfaceId,
          name: 'MockAgentAbject',
          description: 'Mock agent runtime',
          methods: [],
        },
        tags: ['test'],
      },
    });
    this.on('registerAgent', (msg: AbjectMessage) => {
      this.registered.push(msg.payload);
      return { ok: true };
    });
    this.on('*', () => ({ ok: true }));
  }

  async callTarget<T>(targetId: AbjectId, method: string, payload: unknown): Promise<T> {
    return this.request<T>(request(this.id, targetId, method, payload));
  }
}

interface ExecCall {
  command: string;
  cwd?: string;
  timeout?: number;
  taskId?: string;
}

class MockShellExecutor extends Abject {
  readonly calls: ExecCall[] = [];
  nextResponse: Record<string, unknown> = {
    stdout: 'ok',
    stderr: '',
    exitCode: 0,
    truncated: false,
    effectiveTimeoutMs: 120_000,
    timeoutClamped: false,
    truncationMode: 'none',
  };

  constructor() {
    super({
      manifest: {
        name: 'ShellExecutor',
        description: 'Mock shell executor for ExternalCreator tests',
        version: '1.0.0',
        interface: {
          id: 'abjects:test-shell' as InterfaceId,
          name: 'MockShellExecutor',
          description: 'Mock shell executor',
          methods: [],
        },
        tags: ['test'],
      },
    });
    this.on('exec', (msg: AbjectMessage) => {
      const payload = msg.payload as ExecCall;
      this.calls.push(payload);
      return { ...this.nextResponse };
    });
    this.on('stopTaskProcesses', () => ({ stopped: 0 }));
  }
}

class MockOutputObject extends Abject {
  readonly readCalls: Array<{ offset?: number; length?: number }> = [];

  constructor() {
    super({
      manifest: {
        name: 'MockCommandOutput',
        description: 'Mock retained command output owner',
        version: '1.0.0',
        interface: {
          id: 'abjects:test-output' as InterfaceId,
          name: 'MockCommandOutput',
          description: 'Mock retained output',
          methods: [],
        },
        tags: ['test'],
      },
    });
    this.on('readOutput', (msg: AbjectMessage) => {
      const p = (msg.payload ?? {}) as { offset?: number; length?: number };
      this.readCalls.push(p);
      return {
        content: 'full retained output chunk',
        offset: p.offset ?? 0,
        nextOffset: 26,
        totalBytes: 26,
        eof: true,
      };
    });
  }
}

class TestExternalCreator extends ExternalCreator {
  private readonly deps = new Map<string, AbjectId>();

  setDep(name: string, id: AbjectId): void {
    this.deps.set(name, id);
  }

  protected override async discoverDep(name: string): Promise<AbjectId | null> {
    return this.deps.get(name) ?? null;
  }

  protected override async requireDep(name: string): Promise<AbjectId> {
    const id = this.deps.get(name);
    if (!id) throw new Error(`Missing test dependency: ${name}`);
    return id;
  }
}

function makeSnapshot(taskId: string): Record<string, unknown> {
  return {
    taskId,
    taskText: 'test bash timeout handling',
    workRoot: '/tmp/test-external-project',
    project: {
      name: 'test-external-project',
      root: '/tmp/test-external-project',
      description: 'Test project',
      checkCommand: 'pnpm typecheck',
      verifyCommand: 'pnpm test',
    },
    editSetOpen: false,
    filesRead: new Set<string>(),
    filesModified: new Set<string>(),
    preImages: new Map<string, string | null>(),
    postImages: new Map<string, string | null>(),
    instructionDirsSeen: new Set<string>(),
    mutationsSinceVerify: 0,
    checkpoints: [],
    audit: [],
    decisions: [],
  };
}

describe('Takeaway 6: ExternalCreator bounded timeouts and middle-truncated output', () => {
  it('validates optional bash timeout values', () => {
    assert.deepEqual(validateBashTimeout(undefined), {
      ok: true,
      timeoutMs: 120_000,
      explicit: false,
    });
    assert.deepEqual(validateBashTimeout(45_000), {
      ok: true,
      timeoutMs: 45_000,
      explicit: true,
    });

    for (const invalid of [0, -1, -5000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '5000', null, true, {}]) {
      const res = validateBashTimeout(invalid);
      assert.equal(res.ok, false, `expected ${String(invalid)} to fail validation`);
      if (!res.ok) {
        assert.match(res.error, /positive finite number/i);
      }
    }
  });

  it('re-exports tool-output helpers from src/index.ts', () => {
    assert.strictEqual(HeadTailBuffer, CoreHeadTailBuffer);
    assert.strictEqual(truncateMiddle, coreTruncateMiddle);
    assert.strictEqual(DEFAULT_HEAD_TAIL_BUFFER_BYTES, CORE_DEFAULT_HEAD_TAIL_BUFFER_BYTES);
    assert.strictEqual(DEFAULT_MIDDLE_TRUNCATE_CHARS, CORE_DEFAULT_MIDDLE_TRUNCATE_CHARS);
  });

  it('documents optional timeout, maxTimeoutMs cap, and head+tail read_output in system prompt', () => {
    const creator = new TestExternalCreator();
    const prompt = (creator as unknown as { buildSystemPrompt(): string }).buildSystemPrompt();
    assert.match(prompt, /"action":"bash"/);
    assert.match(prompt, /timeout/i);
    assert.match(prompt, /120000|120_000/);
    assert.match(prompt, /maxTimeoutMs/);
    assert.match(prompt, /read_output/);
    assert.match(prompt, /head.*tail|middle/i);
  });

  it('validates timeouts, forwards to ShellExecutor, surfaces clamping/truncation, and serves read_output', async () => {
    const bus = new MessageBus();
    const agent = new MockAgentAbject();
    const shell = new MockShellExecutor();
    const outputObj = new MockOutputObject();
    const creator = new TestExternalCreator();

    try {
      await agent.init(bus);
      await shell.init(bus);
      await outputObj.init(bus);
      creator.setDep('AgentAbject', agent.id);
      creator.setDep('ShellExecutor', shell.id);
      await creator.init(bus);

      const taskId = 'task-t6-1';
      const restored = await agent.callTarget<{ success: boolean }>(creator.id, 'restoreTask', {
        taskId,
        snapshot: makeSnapshot(taskId),
      });
      assert.equal(restored.success, true);

      // 1. Invalid timeout fails before hitting ShellExecutor.
      const badRes = await agent.callTarget<{ success: boolean; error?: string }>(creator.id, 'agentAct', {
        taskId,
        action: { action: 'bash', command: 'echo nope', timeout: -10 },
      });
      assert.equal(badRes.success, false);
      assert.match(badRes.error ?? '', /positive finite number/i);
      assert.equal(shell.calls.filter((c) => c.command.includes('echo nope')).length, 0);

      // 2. Omitted timeout defaults to BASH_TIMEOUT_MS (120_000).
      const defaultRes = await agent.callTarget<{ success: boolean; data?: Record<string, unknown> }>(creator.id, 'agentAct', {
        taskId,
        action: { action: 'bash', command: 'echo default' },
      });
      assert.equal(defaultRes.success, true);
      const defaultCall = shell.calls.find((c) => c.command === 'echo default');
      assert.ok(defaultCall, 'expected ShellExecutor.exec call for echo default');
      assert.equal(defaultCall.timeout, 120_000);

      // 3. Explicit timeout forwards to ShellExecutor and surfaces clamping + middle-truncation + read_output handle.
      shell.nextResponse = {
        stdout: 'HEAD\n... [middle truncated] ...\nTAIL',
        stderr: '',
        exitCode: 0,
        truncated: true,
        effectiveTimeoutMs: 900_000,
        timeoutClamped: true,
        truncationMode: 'middle',
        retainedOutputHint: 'Middle output omitted (head + tail kept). Call read_output from offset 0.',
        outputLogPath: '/tmp/abject-out.log',
        outputObjectId: outputObj.id,
      };
      const clampedRes = await agent.callTarget<{ success: boolean; data?: Record<string, unknown> }>(creator.id, 'agentAct', {
        taskId,
        action: { action: 'bash', command: 'echo huge', timeout: 5_000_000 },
      });
      assert.equal(clampedRes.success, true);
      const clampedCall = shell.calls.find((c) => c.command === 'echo huge');
      assert.ok(clampedCall, 'expected ShellExecutor.exec call for echo huge');
      assert.equal(clampedCall.timeout, 5_000_000);
      assert.equal(clampedRes.data?.effectiveTimeoutMs, 900_000);
      assert.equal(clampedRes.data?.timeoutClamped, true);
      assert.equal(clampedRes.data?.truncationMode, 'middle');
      assert.equal(clampedRes.data?.retainedOutputHint, 'Middle output omitted (head + tail kept). Call read_output from offset 0.');
      assert.equal(clampedRes.data?.outputLogPath, '/tmp/abject-out.log');
      assert.equal(clampedRes.data?.outputObjectId, outputObj.id);
      assert.deepEqual(clampedRes.data?.readOutput, {
        action: 'read_output',
        id: outputObj.id,
        offset: 0,
        length: 30_000,
      });

      // 4. read_output delegates to the retained output object registered for this task.
      const readRes = await agent.callTarget<{ success: boolean; data?: Record<string, unknown> }>(creator.id, 'agentAct', {
        taskId,
        action: { action: 'read_output', id: outputObj.id, offset: 0, length: 100 },
      });
      assert.equal(readRes.success, true);
      assert.equal(outputObj.readCalls.length, 1);
      assert.equal(outputObj.readCalls[0].offset, 0);
      assert.equal(outputObj.readCalls[0].length, 100);

      // 5. Unknown output id is rejected.
      const missingRes = await agent.callTarget<{ success: boolean; error?: string }>(creator.id, 'agentAct', {
        taskId,
        action: { action: 'read_output', id: 'unknown-output-id', offset: 0, length: 100 },
      });
      assert.equal(missingRes.success, false);
    } finally {
      await creator.stop();
      await outputObj.stop();
      await shell.stop();
      await agent.stop();
    }
  });
});
