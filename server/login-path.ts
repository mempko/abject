/**
 * The PATH a person's terminal has, for a backend no terminal started.
 *
 * An app opened from Finder or the Dock, a LaunchAgent and a systemd user unit
 * inherit the OS's bare PATH (`/usr/bin:/bin:/usr/sbin:/sbin` on macOS), not
 * the one the person's shell profile builds. Programs installed for that
 * person (`claude` in ~/.local/bin, `codex` or `agy` from Homebrew or npm) are then
 * missing to everything the backend runs: the CLI-agent providers, the shell,
 * the terminal and MCP servers. So the backend asks the login shell for its
 * PATH once, before any worker thread copies the environment.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { requireNonEmpty, requirePositive } from '../src/core/contracts.js';
import { Log } from '../src/core/timed-log.js';

const log = new Log('LoginPath');

/** A profile slower than this (or one that waits for input) is given up on. */
const SHELL_TIMEOUT_MS = 5_000;

/** Profiles print greetings; the PATH is what stands between two of these. */
const MARK = '__ABJECT_PATH__';

/** Where installers put a person's programs, for when the shell cannot be asked. */
function usualDirs(home: string): string[] {
  return [
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.volta', 'bin'),
  ];
}

/** Join PATH lists in order of preference, each absolute directory once. */
export function mergePaths(...lists: Array<string | undefined>): string {
  const dirs = lists.flatMap(l => (l ?? '').split(path.delimiter)).filter(d => path.isAbsolute(d));
  return [...new Set(dirs)].join(path.delimiter);
}

/**
 * The PATH `shell` has as an interactive login shell (profiles and rc files
 * both run, as in a new terminal window), or undefined when it does not say.
 */
export function readShellPath(shell: string, timeoutMs = SHELL_TIMEOUT_MS): Promise<string | undefined> {
  requireNonEmpty(shell, 'shell');
  requirePositive(timeoutMs, 'timeoutMs');
  return new Promise((resolve) => {
    // printenv rather than $PATH: fish prints its PATH as a list.
    const script = `printf %s ${MARK}; printenv PATH; printf %s ${MARK}`;
    // Detached: its own session, so an interactive shell cannot take over a
    // terminal, and its own process group, so a stuck profile is killed whole.
    const child = spawn(shell, ['-i', '-l', '-c', script], {
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: true,
      // Keeps oh-my-zsh from stopping to ask about an update.
      env: { ...process.env, DISABLE_AUTO_UPDATE: 'true' },
    });
    let out = '';
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Something the profile left running must not hold the pipe open.
      child.stdout.destroy();
      const value = out.split(MARK)[1]?.trim();
      resolve(value || undefined);
    };
    const timer = setTimeout(() => {
      try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      finish();
    }, timeoutMs);
    child.stdout.on('data', (b: Buffer) => {
      out += b.toString();
      if (out.split(MARK).length > 2) finish();
    });
    child.on('error', finish);
    child.on('close', finish);
  });
}

/**
 * Give this process the person's PATH. Does nothing when a terminal started it
 * (TERM is set: the PATH is already theirs) and on Windows, where every
 * program gets the person's PATH.
 */
export async function adoptLoginPath(): Promise<void> {
  if (process.platform === 'win32' || process.env.TERM) return;
  let shell = process.env.SHELL;
  if (!shell) {
    try { shell = os.userInfo().shell ?? undefined; } catch { /* no passwd entry */ }
  }
  const fromShell = shell ? await readShellPath(shell) : undefined;
  if (!fromShell) log.warn(`${shell ?? 'no login shell'} did not report a PATH; adding the usual install directories only`);
  const usual = usualDirs(os.homedir()).filter(d => fs.existsSync(d));
  process.env.PATH = mergePaths(fromShell, process.env.PATH, usual.join(path.delimiter));
  log.info(`PATH: ${process.env.PATH}`);
}
