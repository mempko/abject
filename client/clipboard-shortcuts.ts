import { require } from '../src/core/contracts.js';

export interface ClipboardKeyEvent {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export function isApplePlatform(platform?: string): boolean {
  const value = platform ?? (typeof navigator !== 'undefined' ? navigator.platform : '');
  return /Mac|iPhone|iPad|iPod/i.test(value);
}

/**
 * Decide whether a keyboard event should be left unhandled by FrontendClient
 * so the browser fires native paste/copy/cut clipboard events instead of
 * forwarding the raw keydown to the backend.
 *
 * - Paste (Ctrl+V on Linux/Windows, Cmd+V on macOS) always defers so
 *   handlePasteEvent can read the system clipboard.
 * - Copy/Cut (Ctrl+C/X on Linux/Windows, Cmd+C/X on macOS) only defer when
 *   there is active widget text selection; otherwise they pass through to the
 *   backend so TerminalView receives Ctrl+C (\x03) / Ctrl+X (\x18).
 * - Ctrl+Shift+C never defers so TerminalView's copy binding receives it.
 * - Ctrl+Shift+V never defers to the native DOM paste event (browsers and
 *   Electron do not reliably fire a paste event carrying images for it);
 *   instead, shouldReadBrowserClipboardOnKeydown() handles it via the Async
 *   Clipboard API.
 * - On Apple platforms, Ctrl-only shortcuts (without Cmd/Meta) never defer,
 *   so Ctrl+C always reaches the terminal even if text is selected.
 */
export function shouldDeferToBrowserClipboard(
  e: ClipboardKeyEvent,
  hasSelection: boolean,
  applePlatform: boolean = isApplePlatform(),
): boolean {
  require(typeof e.key === 'string', 'keyboard event key must be a string');
  if (e.altKey || e.shiftKey) return false;
  const isClipboardMod = applePlatform
    ? e.metaKey && !e.ctrlKey
    : e.ctrlKey && !e.metaKey;
  if (!isClipboardMod) return false;
  const key = e.key.toLowerCase();
  if (key === 'v') return true;
  if (key === 'c' || key === 'x') {
    return hasSelection;
  }
  return false;
}

/**
 * Decide whether a keydown event should read the OS clipboard directly via
 * navigator.clipboard.read() so Ctrl+Shift+V can paste both images (via
 * uploadFile) and text into focused widgets such as TerminalView.
 */
export function shouldReadBrowserClipboardOnKeydown(e: ClipboardKeyEvent): boolean {
  require(typeof e.key === 'string', 'keyboard event key must be a string');
  return (
    e.ctrlKey &&
    e.shiftKey &&
    !e.altKey &&
    !e.metaKey &&
    e.key.toLowerCase() === 'v'
  );
}

/**
 * True for Ctrl+PageUp and Ctrl+PageDown (without Shift/Alt/Meta), which
 * browsers otherwise hijack to switch browser tabs instead of letting the
 * focused surface (e.g. TerminalView) switch its own tabs.
 */
export function isBrowserTabSwitchShortcut(e: ClipboardKeyEvent): boolean {
  require(typeof e.key === 'string', 'keyboard event key must be a string');
  return (
    e.ctrlKey &&
    !e.shiftKey &&
    !e.altKey &&
    !e.metaKey &&
    (e.key === 'PageUp' || e.key === 'PageDown' || e.code === 'PageUp' || e.code === 'PageDown')
  );
}

/**
 * Pick the preferred image MIME type from a ClipboardItem's types list.
 * Prefers image/png when multiple image representations are present so a
 * single copied image is not uploaded twice.
 */
export function pickClipboardImageType(types: readonly string[]): string | undefined {
  require(Array.isArray(types), 'clipboard types must be an array');
  if (types.includes('image/png')) return 'image/png';
  return types.find((t) => t.toLowerCase().startsWith('image/'));
}

/**
 * Map an image MIME type to a clean file extension for synthesized paste names.
 */
export function imageExtensionForMime(mimeType: string): string {
  require(typeof mimeType === 'string' && mimeType.length > 0, 'mimeType must be non-empty');
  const subtype = (mimeType.split('/')[1] ?? '').split(';')[0].trim().toLowerCase();
  if (subtype === 'jpeg') return 'jpg';
  if (subtype === 'svg+xml') return 'svg';
  const clean = subtype.replace(/[^a-z0-9]/g, '');
  return clean || 'png';
}
