/**
 * The last resort when quitting hangs.
 *
 * Every fallback in main.ts's quit path is a timer on the main thread, and a
 * quit can wedge that thread in native code (seen Dec 3 2026: a quit during
 * startup, after the GPU fallback asked for a relaunch, left the browser
 * process in a futex wait with its worker threads alive). Then no timer runs,
 * the window is gone, the process stays, and a software-rendering relaunch
 * waiting for it to exit never starts.
 *
 * So the deadline lives outside the process: a detached shell that, if this
 * process is still alive some seconds after quitting began, kills it and
 * everything under it (the zygotes Electron's metrics do not list included,
 * since they hold the AppImage mount open).
 */

import { spawn } from 'node:child_process';

/** Longer than the quit path's own bounds: 1 s flush, 5 s backend, 1.5 s will-quit. */
const QUIT_DEADLINE_S = 15;

/**
 * Arm the watchdog once quitting has begun. A quit that finishes in time
 * leaves it nothing to do; it notices within a second and exits.
 */
export function armQuitWatchdog(seconds: number = QUIT_DEADLINE_S): void {
  if (process.platform === 'win32') return;
  // Descendants are gathered before the kill: once the process is gone they
  // are reparented and can no longer be told apart. Only Electron's own
  // processes count, the ones running this binary (zygotes, GPU, renderers):
  // this watchdog and a pending GPU-fallback relaunch are children too, and
  // walking into the watchdog's own subshells never ended, so it died before
  // it killed anything. Without /proc (macOS) only the process itself goes.
  const script = [
    'pid="$1"; secs="$2"; i=0',
    'exe=$(readlink "/proc/$pid/exe" 2>/dev/null)',
    'kids() ( [ -n "$exe" ] || exit 0; for c in $(pgrep -P "$1"); do [ "$(readlink "/proc/$c/exe" 2>/dev/null)" = "$exe" ] || continue; kids "$c"; echo "$c"; done )',
    'while kill -0 "$pid" 2>/dev/null; do [ "$i" -ge "$secs" ] && break; sleep 1; i=$((i+1)); done',
    'kill -0 "$pid" 2>/dev/null || exit 0',
    'echo "[Abject] quitting did not finish in ${secs}s; killing pid $pid and its children" >&2',
    'all=$(kids "$pid")',
    'kill -KILL "$pid" $all 2>/dev/null',
    'exit 0',
  ].join('\n');
  try {
    const child = spawn('/bin/sh', ['-c', script, 'abject-quit-watchdog', String(process.pid), String(seconds)], {
      detached: true, stdio: ['ignore', 'ignore', 'inherit'],
    });
    child.unref();
  } catch (err) {
    console.error('[Abject] could not arm the quit watchdog:', err);
  }
}
