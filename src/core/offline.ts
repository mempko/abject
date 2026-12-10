/**
 * ABJECTS_OFFLINE: one switch for "no outbound calls on boot" (#19), for test
 * harnesses and isolated runs that want a deterministic, quiet start.
 *
 * It is read on every call rather than once at import, so a test can set and
 * clear it and a long-lived process follows its own environment. What it turns
 * off: signaling in PeerRegistry and RemoteUIAccess, and the public
 * model-catalog fetches in src/llm (everything through fetchJsonWithTimeout,
 * and the context-window catalog). Calls to providers the user configured are
 * not touched.
 */

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

/** True when ABJECTS_OFFLINE is 1, true, yes or on (any case). */
export function isOffline(): boolean {
  const raw = (typeof process !== 'undefined' && process.env?.ABJECTS_OFFLINE) || '';
  return TRUE_VALUES.has(raw.trim().toLowerCase());
}
