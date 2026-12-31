import test from 'node:test';
import assert from 'node:assert/strict';
import { Abject, type MessageHandlerFn } from '../../core/abject.js';
import { request } from '../../core/message.js';
import type { AbjectId } from '../../core/types.js';
import { DEFAULT_HEAD_TAIL_BUFFER_BYTES, DEFAULT_MIDDLE_TRUNCATE_CHARS } from '../../core/tool-output.js';
import { MessageBus } from '../../runtime/message-bus.js';
import { Registry } from '../registry.js';
import {
  DEFAULT_SHELL_MAX_TIMEOUT_MS,
  DEFAULT_SHELL_TIMEOUT_MS,
  HARD_MAX_SHELL_TIMEOUT_MS,
  MIN_SHELL_TIMEOUT_MS,
  ShellExecutor,
  boundOutput,
  type ExecResult,
} from './shell-executor.js';

class Endpoint extends Abject {
  constructor(name: string) {
    super({
      manifest: {
        name,
        version: '1',
        description: 'ShellExecutor test fixture',
        interface: { id: `fixture:${name}`, name, description: 'fixture', methods: [] },
      },
    });
  }
  call<T = unknown>(to: AbjectId, method: string, payload: unknown = {}, timeoutMs = 15_000): Promise<T> {
    return this.request<T>(request(this.id, to, method, payload), timeoutMs);
  }
  public override on(method: string, handler: MessageHandlerFn): void {
    super.on(method, handler);
  }
}

async function fixture() {
  const bus = new MessageBus();
  const registry = new Registry();
  const objects: Abject[] = [registry];
  await registry.init(bus);
  return {
    async add<T extends Abject>(object: T): Promise<T> {
      object.setRegistryHint(registry.id);
      await object.init(bus);
      registry.registerObject(object.id, object.manifest);
      objects.push(object);
      return object;
    },
    async stop() {
      for (const object of objects.reverse()) {
        await object.stop();
      }
    },
  };
}

test('resolveTimeout clamps requested and default timeouts against policy bounds', () => {
  const shell = new ShellExecutor({ defaultTimeout: 30_000, maxTimeoutMs: 60_000 });

  assert.deepEqual(shell.resolveTimeout(), {
    effectiveTimeoutMs: DEFAULT_SHELL_TIMEOUT_MS,
    timeoutClamped: false,
  });
  assert.deepEqual(shell.resolveTimeout(45_000), {
    effectiveTimeoutMs: 45_000,
    timeoutClamped: false,
  });
  assert.deepEqual(shell.resolveTimeout(500), {
    effectiveTimeoutMs: MIN_SHELL_TIMEOUT_MS,
    timeoutClamped: true,
  });
  assert.deepEqual(shell.resolveTimeout(120_000), {
    effectiveTimeoutMs: 60_000,
    timeoutClamped: true,
  });
  assert.deepEqual(shell.resolveTimeout(2_500.9), {
    effectiveTimeoutMs: 2_500,
    timeoutClamped: true,
  });

  assert.throws(() => shell.resolveTimeout(0), /positive finite number/);
  assert.throws(() => shell.resolveTimeout(-100), /positive finite number/);
  assert.throws(() => shell.resolveTimeout(Number.NaN), /positive finite number/);
  assert.throws(() => shell.resolveTimeout(Number.POSITIVE_INFINITY), /positive finite number/);

  const tightPolicy = new ShellExecutor({ defaultTimeout: 30_000, maxTimeoutMs: 5_000 });
  assert.deepEqual(tightPolicy.resolveTimeout(), {
    effectiveTimeoutMs: 5_000,
    timeoutClamped: true,
  });

  const defaultPolicy = new ShellExecutor();
  assert.deepEqual(defaultPolicy.resolveTimeout(DEFAULT_SHELL_MAX_TIMEOUT_MS), {
    effectiveTimeoutMs: DEFAULT_SHELL_MAX_TIMEOUT_MS,
    timeoutClamped: false,
  });
  assert.deepEqual(defaultPolicy.resolveTimeout(DEFAULT_SHELL_MAX_TIMEOUT_MS + 1), {
    effectiveTimeoutMs: DEFAULT_SHELL_MAX_TIMEOUT_MS,
    timeoutClamped: true,
  });

  const overHardMax = new ShellExecutor({ maxTimeoutMs: HARD_MAX_SHELL_TIMEOUT_MS * 2 });
  assert.deepEqual(overHardMax.resolveTimeout(HARD_MAX_SHELL_TIMEOUT_MS + 5_000), {
    effectiveTimeoutMs: HARD_MAX_SHELL_TIMEOUT_MS,
    timeoutClamped: true,
  });
});

test('boundOutput leaves short output untouched and uses 40K middle truncation with pointer hints', () => {
  const small = boundOutput('hello\n', '', 0, {
    outputBytes: 6,
    truncatedStreams: [],
    droppedLines: 0,
    outputLogPath: '/tmp/out.log',
    outputObjectId: 'proc-small',
  });
  assert.equal(small.stdout, 'hello\n');
  assert.equal(small.stderr, '');
  assert.equal(small.truncationMode, 'none');
  assert.equal(small.truncated, undefined);
  assert.equal(small.outputLogPath, '/tmp/out.log');

  const bigStdout = `START_STDOUT\n${'line-of-stdout\n'.repeat(4_000)}END_STDOUT\n`;
  assert.ok(bigStdout.length > DEFAULT_MIDDLE_TRUNCATE_CHARS);
  const bounded = boundOutput(bigStdout, '', 0, {
    outputBytes: Buffer.byteLength(bigStdout, 'utf-8'),
    truncatedStreams: [],
    droppedLines: 0,
    outputLogPath: '/tmp/big.log',
    outputObjectId: 'proc-big',
  });
  assert.equal(bounded.truncationMode, 'middle');
  assert.equal(bounded.truncated?.stream, 'stdout');
  assert.ok((bounded.truncated?.droppedLines ?? 0) > 0);
  assert.equal(bounded.truncated?.totalBytes, Buffer.byteLength(bigStdout, 'utf-8'));
  assert.ok(bounded.stdout.includes('START_STDOUT'));
  assert.ok(bounded.stdout.includes('END_STDOUT'));
  assert.ok(bounded.stdout.includes('read_output'));
  assert.ok(bounded.retainedOutputHint?.includes('id=proc-big'));
  assert.ok(bounded.retainedOutputHint?.includes('/tmp/big.log'));
  assert.equal(bounded.outputLogPath, '/tmp/big.log');
});

test('boundOutput prioritizes stderr on non-zero exit and stdout on zero exit', () => {
  const bigOut = `OUT_HEAD\n${'out-line-0123456789\n'.repeat(1_500)}OUT_TAIL`;
  const bigErr = `ERR_HEAD\n${'err-line-0123456789\n'.repeat(1_500)}ERR_TAIL`;

  const failed = boundOutput(bigOut, bigErr, 1, undefined, 10_000);
  assert.equal(failed.truncationMode, 'middle');
  assert.equal(failed.truncated?.stream, 'both');
  assert.ok(failed.stderr.includes('ERR_HEAD') && failed.stderr.includes('ERR_TAIL'));
  assert.ok(failed.stdout.includes('OUT_HEAD') && failed.stdout.includes('OUT_TAIL'));
  assert.ok(failed.stderr.length > failed.stdout.length, 'stderr should receive the larger budget on failure');

  const ok = boundOutput(bigOut, bigErr, 0, undefined, 10_000);
  assert.equal(ok.truncationMode, 'middle');
  assert.equal(ok.truncated?.stream, 'both');
  assert.ok(ok.stdout.length > ok.stderr.length, 'stdout should receive the larger budget on exit 0');
});

test('ShellExecutor exec and updatePermissions enforce policy timeout clamping', async () => {
  const f = await fixture();
  try {
    const owner = await f.add(new Endpoint('Owner'));
    const script = "process.stdout.write('ok')";
    const fullCmd = `${process.execPath} -e ${script}`;
    const shell = await f.add(new ShellExecutor({
      allowedPaths: [process.cwd()],
      allowedCommands: [fullCmd],
      defaultTimeout: 5_000,
      maxTimeoutMs: 10_000,
    }));

    const within = await owner.call<ExecResult>(shell.id, 'exec', {
      command: process.execPath,
      args: ['-e', script],
      timeout: 8_000,
    });
    assert.equal(within.exitCode, 0);
    assert.equal(within.stdout, 'ok');
    assert.equal(within.effectiveTimeoutMs, 8_000);
    assert.equal(within.timeoutClamped, false);

    const clamped = await owner.call<ExecResult>(shell.id, 'exec', {
      command: process.execPath,
      args: ['-e', script],
      timeout: 60_000,
    });
    assert.equal(clamped.exitCode, 0);
    assert.equal(clamped.effectiveTimeoutMs, 10_000);
    assert.equal(clamped.timeoutClamped, true);

    const updated = await owner.call<{ success: boolean }>(shell.id, 'updatePermissions', {
      maxTimeoutMs: 2_500,
    });
    assert.equal(updated.success, true);

    const afterUpdate = await owner.call<ExecResult>(shell.id, 'exec', {
      command: process.execPath,
      args: ['-e', script],
      timeout: 8_000,
    });
    assert.equal(afterUpdate.effectiveTimeoutMs, 2_500);
    assert.equal(afterUpdate.timeoutClamped, true);
  } finally {
    await f.stop();
  }
});

test('ShellExecutor exec middle-truncates >4 MiB stdout via HeadTailBuffer with lossless readOutput', async () => {
  const f = await fixture();
  try {
    const owner = await f.add(new Endpoint('Owner'));
    const script = [
      "const chunk = 'M'.repeat(65536) + '\\n';",
      "process.stdout.write('HEAD_MARKER\\n');",
      'for (let i = 0; i < 70; i++) process.stdout.write(chunk);',
      "process.stdout.write('TAIL_MARKER\\n');",
    ].join(' ');
    const fullCmd = `${process.execPath} -e ${script}`;
    const shell = await f.add(new ShellExecutor({
      allowedPaths: [process.cwd()],
      allowedCommands: [fullCmd],
      defaultTimeout: 15_000,
    }));

    const result = await owner.call<ExecResult>(shell.id, 'exec', {
      command: process.execPath,
      args: ['-e', script],
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.truncationMode, 'middle');
    assert.equal(result.truncated?.stream, 'stdout');
    assert.ok((result.truncated?.totalBytes ?? 0) > DEFAULT_HEAD_TAIL_BUFFER_BYTES);
    assert.ok(result.stdout.includes('HEAD_MARKER'));
    assert.ok(result.stdout.includes('TAIL_MARKER'));
    assert.ok(result.outputObjectId, 'expected retained outputObjectId');
    assert.ok(result.retainedOutputHint?.includes(result.outputObjectId));

    const headPage = await owner.call<{ text: string; totalBytes: number }>(
      result.outputObjectId,
      'readOutput',
      { offset: 0, length: 64 },
    );
    assert.ok(headPage.text.startsWith('HEAD_MARKER\n'));
    assert.ok(headPage.totalBytes > DEFAULT_HEAD_TAIL_BUFFER_BYTES);

    const tailPage = await owner.call<{ text: string }>(
      result.outputObjectId,
      'readOutput',
      { offset: headPage.totalBytes - 32, length: 64 },
    );
    assert.ok(tailPage.text.endsWith('TAIL_MARKER\n'));
  } finally {
    await f.stop();
  }
});

test('ShellExecutor start reports clamped timeout and stops cleanly without kill_tree', async () => {
  const f = await fixture();
  try {
    const owner = await f.add(new Endpoint('Owner'));
    const script = 'setTimeout(() => {}, 30000)';
    const fullCmd = `${process.execPath} -e ${script}`;
    const shell = await f.add(new ShellExecutor({
      allowedPaths: [process.cwd()],
      allowedCommands: [fullCmd],
      defaultTimeout: 5_000,
      maxTimeoutMs: 4_000,
    }));

    const started = await owner.call<{
      processId: AbjectId;
      effectiveTimeoutMs: number;
      timeoutClamped: boolean;
    }>(shell.id, 'start', {
      command: process.execPath,
      args: ['-e', script],
      timeout: 20_000,
    });
    assert.ok(started.processId);
    assert.equal(started.effectiveTimeoutMs, 4_000);
    assert.equal(started.timeoutClamped, true);

    const stopped = await owner.call<{ stopped?: boolean; exited?: boolean }>(started.processId, 'stop', {});
    assert.ok(stopped !== undefined);
  } finally {
    await f.stop();
  }
});
