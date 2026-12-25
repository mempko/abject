import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { adoptLoginPath, mergePaths, readShellPath } from './login-path.js';

const posix = { skip: process.platform === 'win32' };

/** A stand-in login shell: runs `profile`, then the command it was given. */
function fakeShell(profile: string): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abject-login-path-')), 'shell');
  fs.writeFileSync(file, `#!/bin/sh\n${profile}\nfor last; do :; done\neval "$last"\n`, { mode: 0o755 });
  return file;
}

test('mergePaths keeps the first mention of each absolute directory', posix, () => {
  assert.equal(mergePaths('/a:/b', undefined, '/b::rel:/c'), '/a:/b:/c');
});

test('readShellPath finds the PATH among what a profile prints', posix, async () => {
  const shell = fakeShell('echo "welcome back"\nexport PATH="/opt/mine:$PATH"');
  assert.equal(await readShellPath(shell), `/opt/mine:${process.env.PATH}`);
});

test('readShellPath gives up on a profile that never finishes', posix, async () => {
  const started = Date.now();
  assert.equal(await readShellPath(fakeShell('sleep 30'), 300), undefined);
  assert.ok(Date.now() - started < 5_000);
});

test('readShellPath answers undefined for a shell that is not there', posix, async () => {
  assert.equal(await readShellPath('/nonexistent/shell'), undefined);
});

test('adoptLoginPath adopts the shell PATH unless a terminal started us', posix, async () => {
  const saved = { PATH: process.env.PATH, SHELL: process.env.SHELL, TERM: process.env.TERM };
  try {
    process.env.PATH = '/usr/bin:/bin';
    process.env.SHELL = fakeShell('export PATH="/opt/mine:$PATH"');
    process.env.TERM = 'xterm-256color';
    await adoptLoginPath();
    assert.equal(process.env.PATH, '/usr/bin:/bin');

    delete process.env.TERM;
    await adoptLoginPath();
    assert.match(process.env.PATH!, /^\/opt\/mine:\/usr\/bin:\/bin(:|$)/);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
