/**
 * TerminalView — a real terminal window on the desktop, with tabs.
 *
 * One window, many approved shells. Each tab is one `TerminalSession`, opened
 * through the `Terminal` capability (the only object that may start a process)
 * and shown in the same canvas: switching tabs repaints the canvas from that
 * session's own screen, so several shells run at once while only the active one
 * is on display.
 *
 * The window still holds no shell capability of its own. It asks `Terminal` for
 * a session (which asks PermissionBroker for the directory and then for the
 * shell, with a prompt that says everything typed afterwards runs unprompted),
 * it paints and types into the session it was given, and it can neither spawn a
 * process nor reach a session that is not its own. Closing a tab ends exactly
 * that shell; closing the window ends all of them.
 *
 * The chrome is composed widgets: a strip of one button per tab with its own
 * close button, a `+ New tab` button, a `Rename` button that reveals a text
 * input row, and the names the person chose. The tabs themselves are modelled
 * in `terminal-tabs.ts`, which is where the ordering, naming and neighbour rules
 * live.
 *
 * The screen is libghostty's: `TerminalSession` hands back styled cells from
 * libghostty-vt's snapshot, and this view composes them into ONE canvas draw
 * batch that always begins with a clear. Nothing here parses ANSI and nothing
 * here falls back to xterm.
 *
 * Clipboard: a terminal program cannot read the clipboard behind the person's
 * back. OSC 52 replies from the emulator are dropped by the session, and the
 * two clipboard paths this view offers (paste, copy-selection) go through the
 * Clipboard capability, which asks PermissionBroker itself.
 */

import { AbjectId, AbjectMessage, InterfaceId } from '../core/types.js';
import { Abject } from '../core/abject.js';
import { request } from '../core/message.js';
import { require, ensure, invariant } from '../core/contracts.js';
import { Log } from '../core/timed-log.js';
import { fontStacks } from './widgets/widget-types.js';
import type { ThemeData } from '../core/theme-data.js';
import {
  activeTab,
  addTab,
  emptyTabSet,
  findTab,
  labelBudget,
  removeTab,
  renameTab as renameTabInSet,
  selectTab,
  tabLabel,
  tabSetInvariants,
  MAX_TABS,
  type TabSetState,
  type TerminalTab,
} from './terminal-tabs.js';

const log = new Log('TerminalView');

export const TERMINAL_VIEW_ID = 'abjects:terminal-view' as AbjectId;
const TERMINAL_VIEW_INTERFACE: InterfaceId = 'abjects:terminal-view';

/** Window geometry, in canvas pixels. */
const WIN_W = 900;
const WIN_H = 600;

/**
 * Return the tab immediately before (-1) or after (+1) the active tab,
 * wrapping around at the ends of the strip. Returns undefined when fewer
 * than two tabs are open.
 */
export function adjacentTab(state: TabSetState, direction: -1 | 1): TerminalTab | undefined {
  tabSetInvariants(state);
  require(direction === -1 || direction === 1, 'direction must be -1 or 1');
  const count = state.tabs.length;
  if (count < 2) return undefined;
  const currentIdx = state.tabs.findIndex(t => t.id === state.activeId);
  invariant(currentIdx >= 0 && currentIdx < count, 'active tab must exist in tab list');
  const nextIdx = (currentIdx + direction + count) % count;
  const target = state.tabs[nextIdx];
  ensure(target !== undefined && target.id !== state.activeId, 'adjacentTab must resolve a different tab when multiple tabs exist');
  return target;
}

/** One character cell. Monospace advance is ~0.6em for the code stack. */
const FONT_SIZE = 14;
const CELL_W = 8.4;
const CELL_H = 18;

/** The tab strip's band and the height of a control inside it. */
const STRIP_H = 44;
const TAB_H = 28;
const RENAME_H = 32;

/** Repaint coalescing: the session already throttles its own output events. */
const REPAINT_MS = 16;

/** How much retained output to scan per frame when watching for mouse modes. */
const MOUSE_SCAN_CHARS = 65536;

/** Opening a tab can wait while the person reads a permission prompt. */
const PERMISSION_WAIT_MS = 31 * 60 * 1000;

const MIN_COLS = 2;
const MAX_COLS = 500;
const MIN_ROWS = 2;
const MAX_ROWS = 200;

// ── The screen, as the session reports it ────────────────────────────────

/** One styled cell. Omitted fields mean "the default". */
export interface TerminalCell {
  text: string;
  width: 1 | 2;
  fg?: string;
  bg?: string;
  ulColor?: string;
  bold?: true;
  italic?: true;
  dim?: true;
  inverse?: true;
  hidden?: true;
  strike?: true;
  underline?: string;
  link?: string;
}

export interface TerminalRow { wrapped: boolean; cells: TerminalCell[] }

export interface TerminalCursor {
  x: number;
  y: number;
  visible: boolean;
  shape?: string;
  blinking?: boolean;
}

/** What `TerminalSession.screen` answers. */
export interface TerminalScreen {
  sessionId: AbjectId;
  seq: number;
  revision?: number;
  ready: boolean;
  cols: number;
  rows: number;
  title?: string;
  screen: TerminalRow[];
  totalRows?: number;
  startRow?: number;
  visibleRows?: number;
  synchronizedOutputActive?: boolean;
  cursor: TerminalCursor | null;
  foreground?: string;
  background?: string;
  cursorColor?: string;
  palette?: string[];
  exitCode?: number;
  screenError?: string;
  unchanged?: true;
}

/** A canvas draw command, in the batch vocabulary WidgetManager documents. */
export interface DrawCommand { type: string; surfaceId: string; params: Record<string, unknown> }

/** Everything the painter needs that does not come from the screen itself. */
export interface FrameOptions {
  cellW: number;
  cellH: number;
  fontSize: number;
  fontFamily: string;
  defaultFg: string;
  defaultBg: string;
  /** Inclusive character range highlighted as a selection, in cell coordinates. */
  selection?: { fromCol: number; fromRow: number; toCol: number; toRow: number } | null;
  selectionColor?: string;
}

// ── Painting ─────────────────────────────────────────────────────────────

/** The font for a run of text, from the code stack. */
function fontFor(opts: FrameOptions, bold: boolean, italic: boolean): string {
  const style = `${italic ? 'italic ' : ''}${bold ? '600 ' : ''}`;
  return `${style}${opts.fontSize}px ${opts.fontFamily}`;
}

/** The cell at a character column, or undefined past the end of the row. */
function cellAt(cells: readonly TerminalCell[], col: number): TerminalCell | undefined {
  let at = 0;
  for (const cell of cells) {
    if (at === col) return cell;
    if (at > col) return undefined;
    at += cell.width;
  }
  return undefined;
}

/**
 * Compose one complete frame: a clear, then the styled cells, then the cursor.
 *
 * Selection endpoints as dragged on the terminal grid (inclusive of both ends).
 */
export interface SelectionSpan {
  fromCol: number;
  fromRow: number;
  toCol: number;
  toRow: number;
}

export interface NormalizedSelection {
  topRow: number;
  bottomRow: number;
  topCol: number;
  bottomCol: number;
}

/** Order a drag selection top-to-bottom and left-to-right (including same-row RTL drags). */
export function normalizeSelection(sel: SelectionSpan): NormalizedSelection {
  const forward = sel.fromRow < sel.toRow || (sel.fromRow === sel.toRow && sel.fromCol <= sel.toCol);
  return {
    topRow: forward ? sel.fromRow : sel.toRow,
    bottomRow: forward ? sel.toRow : sel.fromRow,
    topCol: forward ? sel.fromCol : sel.toCol,
    bottomCol: forward ? sel.toCol : sel.fromCol,
  };
}

/** Extract the inclusive text covered by a drag selection from a terminal screen. */
export function extractSelectionText(
  screen: TerminalScreen | undefined,
  sel: SelectionSpan | undefined,
): string {
  if (!screen || !sel) return '';

  const { topRow, bottomRow, topCol, bottomCol } = normalizeSelection(sel);

  const lines: string[] = [];
  for (let r = topRow; r <= bottomRow && r < screen.screen.length; r += 1) {
    const cells = screen.screen[r]?.cells ?? [];
    const startCol = r === topRow ? topCol : 0;
    const endCol = r === bottomRow ? bottomCol : Math.max(0, screen.cols - 1);
    let line = '';
    let col = 0;
    for (const cell of cells) {
      if (col > endCol) break;
      if (col + cell.width - 1 >= startCol && !cell.hidden) line += cell.text;
      col += cell.width;
    }
    lines.push(line);
  }
  return lines.join('\n').replace(/\s+$/, '');
}

/**
 * This is the whole painter, kept pure so it can be exercised against real
 * libghostty cells without a desktop. Every repaint starts from a clear, so a
 * redraw replaces the previous frame instead of painting on top of it - which
 * is what makes switching tabs show the new session's screen rather than a
 * blend of two.
 */
export function composeTerminalFrame(screen: TerminalScreen | undefined, opts: FrameOptions): DrawCommand[] {
  require(opts.cellW > 0, 'a cell must have a width');
  require(opts.cellH > 0, 'a cell must have a height');

  const baseBg = screen?.background ?? opts.defaultBg;
  const baseFg = screen?.foreground ?? opts.defaultFg;
  const commands: DrawCommand[] = [{ type: 'clear', surfaceId: 'c', params: { color: baseBg } }];

  const rows = screen?.screen ?? [];
  if (!screen || !screen.ready || rows.length === 0) {
    if (screen?.screenError) {
      commands.push({
        type: 'text',
        surfaceId: 'c',
        params: {
          text: `Terminal screen emulator error: ${screen.screenError}`,
          x: opts.cellW,
          y: opts.cellH * 1.5,
          fill: baseFg,
          font: fontFor(opts, false, false),
          baseline: 'middle',
        },
      });
    }
    ensure(commands[0].type === 'clear', 'every frame opens with a clear');
    return commands;
  }

  const { cellW, cellH } = opts;

  for (let r = 0; r < rows.length; r += 1) {
    const cells = rows[r]?.cells ?? [];
    if (cells.length === 0) continue;
    const y = r * cellH;

    // Backgrounds first, merged into runs so a plain row costs nothing.
    let bgRun: { start: number; color: string } | null = null;
    let col = 0;
    const flushBg = (endCol: number): void => {
      if (!bgRun) return;
      commands.push({
        type: 'rect', surfaceId: 'c',
        params: { x: bgRun.start * cellW, y, width: (endCol - bgRun.start) * cellW, height: cellH, fill: bgRun.color },
      });
      bgRun = null;
    };
    for (const cell of cells) {
      const wanted = cell.inverse ? (cell.fg ?? baseFg) : cell.bg;
      const color = wanted && wanted !== baseBg ? wanted : undefined;
      if (bgRun && bgRun.color !== color) flushBg(col);
      if (!bgRun && color) bgRun = { start: col, color };
      col += cell.width;
    }
    flushBg(col);

    // The selection sits above the backgrounds and below the glyphs.
    const sel = opts.selection;
    if (sel) {
      const norm = normalizeSelection(sel);
      if (r >= norm.topRow && r <= norm.bottomRow) {
        const lastCol = Math.max(0, (screen.cols ?? col) - 1);
        const startCol = r === norm.topRow ? norm.topCol : 0;
        const endCol = r === norm.bottomRow ? norm.bottomCol : lastCol;
        // The end column is part of the selection, so the span is inclusive.
        const width = Math.max(1, endCol - startCol + 1) * cellW;
        commands.push({
          type: 'rect', surfaceId: 'c',
          params: { x: startCol * cellW, y, width, height: cellH, fill: opts.selectionColor ?? 'rgba(120,160,255,0.30)' },
        });
      }
    }

    // Glyphs, merged into runs of one style. A wide character gets its own
    // command at its own column so a proportional advance cannot shift the
    // rest of the line.
    interface TextRun { start: number; text: string; fg: string; bold: boolean; italic: boolean; strike: boolean; underline?: string; ulColor?: string }
    let run: TextRun | null = null;
    col = 0;
    const flushText = (endCol: number): void => {
      if (!run) return;
      const { start, text, fg, bold, italic, strike, underline, ulColor } = run;
      run = null;
      if (text.length === 0) return;
      commands.push({
        type: 'text', surfaceId: 'c',
        params: { text, x: start * cellW, y: y + cellH / 2, fill: fg, font: fontFor(opts, bold, italic), baseline: 'middle' },
      });
      if (strike) {
        commands.push({ type: 'line', surfaceId: 'c', params: { x1: start * cellW, y1: y + cellH / 2, x2: endCol * cellW, y2: y + cellH / 2, stroke: fg, lineWidth: 1 } });
      }
      if (underline) {
        commands.push({ type: 'line', surfaceId: 'c', params: { x1: start * cellW, y1: y + cellH - 1, x2: endCol * cellW, y2: y + cellH - 1, stroke: ulColor ?? fg, lineWidth: 1 } });
      }
    };

    for (const cell of cells) {
      if (cell.hidden || cell.text.length === 0) {
        col += cell.width;
        continue;
      }
      const fg = cell.inverse ? (cell.bg ?? baseBg) : (cell.fg ?? baseFg);
      if (cell.width === 2) {
        flushText(col);
        commands.push({
          type: 'text', surfaceId: 'c',
          params: { text: cell.text, x: col * cellW, y: y + cellH / 2, fill: fg, font: fontFor(opts, !!cell.bold, !!cell.italic), baseline: 'middle' },
        });
        col += cell.width;
        continue;
      }
      const same = run && run.fg === fg && run.bold === !!cell.bold && run.italic === !!cell.italic
        && run.strike === !!cell.strike && run.underline === cell.underline && run.ulColor === cell.ulColor;
      if (!same) {
        flushText(col);
        run = { start: col, text: '', fg, bold: !!cell.bold, italic: !!cell.italic, strike: !!cell.strike, underline: cell.underline, ulColor: cell.ulColor };
      }
      (run as TextRun).text += cell.text;
      col += cell.width;
    }
    flushText(col);
  }

  // The cursor, drawn last so it reads on top of whatever it sits on.
  const cursor = screen.cursor;
  if (cursor && cursor.visible) {
    const cx = cursor.x * cellW;
    const cy = cursor.y * cellH;
    const color = screen.cursorColor ?? baseFg;
    commands.push({ type: 'rect', surfaceId: 'c', params: { x: cx, y: cy, width: cellW, height: cellH, fill: color } });
    const under = cellAt(rows[cursor.y]?.cells ?? [], cursor.x);
    if (under && under.text.length > 0 && !under.hidden) {
      commands.push({
        type: 'text', surfaceId: 'c',
        params: { text: under.text, x: cx, y: cy + cellH / 2, fill: baseBg, font: fontFor(opts, !!under.bold, !!under.italic), baseline: 'middle' },
      });
    }
  }

  ensure(commands[0].type === 'clear', 'every frame opens with a clear');
  return commands;
}

// ── Key encoding ─────────────────────────────────────────────────────────

export interface KeyModifiers { shift?: boolean; ctrl?: boolean; alt?: boolean; meta?: boolean }

/** xterm's modifier parameter: 1 + shift + 2*alt + 4*ctrl + 8*meta. */
function modifierParam(mods: KeyModifiers): number {
  return 1 + (mods.shift ? 1 : 0) + (mods.alt ? 2 : 0) + (mods.ctrl ? 4 : 0) + (mods.meta ? 8 : 0);
}

/** A CSI sequence, carrying the modifier parameter only when there is one. */
function csi(final: string, mods: KeyModifiers): string {
  const param = modifierParam(mods);
  return param > 1 ? `\x1b[1;${param}${final}` : `\x1b[${final}`;
}

/** A CSI ~ sequence (Insert, Delete, PageUp, function keys). */
function csiTilde(number: number, mods: KeyModifiers): string {
  const param = modifierParam(mods);
  return param > 1 ? `\x1b[${number};${param}~` : `\x1b[${number}~`;
}

/** F1-F4 are SS3 P..S in xterm and GNOME Terminal (terminfo kf1=\EOP); the rest are CSI ~. */
const SS3_FUNCTION_KEYS: Readonly<Record<string, string>> = { F1: 'P', F2: 'Q', F3: 'R', F4: 'S' };

/** Modes the running program switched on that change what a key sends. */
export interface KeyModes {
  /**
   * DECCKM (DEC private mode 1): cursor keys send SS3 (ESC O A). ncurses
   * programs such as htop, less and vim ask for it with smkx, and xterm's
   * terminfo then lists the arrows only in that form.
   */
  applicationCursor?: boolean;
}

/** Keys whose bytes depend on the application cursor mode. */
const CURSOR_KEYS: ReadonlySet<string> = new Set(['ArrowUp', 'ArrowDown', 'ArrowRight', 'ArrowLeft', 'Home', 'End']);

/** A cursor key: SS3 in application cursor mode when unmodified, CSI otherwise (xterm's rule). */
function cursorKey(final: string, mods: KeyModifiers, modes: KeyModes): string {
  if (modes.applicationCursor && modifierParam(mods) === 1) return '\x1bO' + final;
  return csi(final, mods);
}

/** Control folded onto characters outside @.._ the way xterm and VTE fold them. */
const CTRL_EXTRA: Readonly<Record<string, string>> = {
  ' ': '\x00', '2': '\x00', '3': '\x1b', '4': '\x1c', '5': '\x1d', '6': '\x1e', '7': '\x1f', '8': '\x7f',
  '/': '\x1f', '?': '\x7f',
};

/** The C0 byte Control makes of one character, or null when it makes none. */
function ctrlFold(ch: string): string | null {
  if (ch.length !== 1) return null;
  const at = ch.toUpperCase().charCodeAt(0);
  if (at >= 64 && at <= 95) return String.fromCharCode(at - 64);
  return CTRL_EXTRA[ch] ?? null;
}

const FUNCTION_KEYS: Readonly<Record<string, number>> = {
  F5: 15, F6: 17, F7: 18, F8: 19, F9: 20, F10: 21, F11: 23, F12: 24,
};

/**
 * Encode a browser key event as the bytes a terminal program expects.
 *
 * Returns null for keys that produce nothing (bare modifiers, composition
 * keys) so the caller can drop them without guessing.
 */
export function encodeKey(
  key: string | undefined,
  code: string | undefined,
  mods: KeyModifiers = {},
  modes: KeyModes = {},
): string | null {
  if (!key) return null;

  switch (key) {
    case 'Enter': return mods.alt ? '\x1b\r' : '\r';
    case 'Tab': return mods.shift ? '\x1b[Z' : '\t';
    case 'Backspace': return (mods.alt ? '\x1b' : '') + (mods.ctrl ? '\x08' : '\x7f');
    case 'Escape': return mods.alt ? '\x1b\x1b' : '\x1b';
    case 'ArrowUp': return cursorKey('A', mods, modes);
    case 'ArrowDown': return cursorKey('B', mods, modes);
    case 'ArrowRight': return cursorKey('C', mods, modes);
    case 'ArrowLeft': return cursorKey('D', mods, modes);
    case 'Home': return cursorKey('H', mods, modes);
    case 'End': return cursorKey('F', mods, modes);
    case 'Insert': return csiTilde(2, mods);
    case 'Delete': return csiTilde(3, mods);
    case 'PageUp': return csiTilde(5, mods);
    case 'PageDown': return csiTilde(6, mods);
    case 'Shift': case 'Control': case 'Alt': case 'Meta': case 'CapsLock': case 'Dead': return null;
    default: break;
  }

  const ss3 = SS3_FUNCTION_KEYS[key];
  if (ss3 !== undefined) {
    const param = modifierParam(mods);
    return param > 1 ? '\x1b[1;' + param + ss3 : '\x1bO' + ss3;
  }
  const fn = FUNCTION_KEYS[key];
  if (fn !== undefined) return csiTilde(fn, mods);

  // A single character is text. Control folds it into C0; alt prefixes ESC.
  // One character (an astral one counts as one) is text.
  if ([...key].length === 1) {
    const prefix = mods.alt ? '\x1b' : '';
    if (mods.ctrl) {
      // On a non-Latin layout the physical key decides, as in GNOME Terminal.
      const physical = code && /^Key[A-Z]$/.test(code) ? code[3] : '';
      const folded = ctrlFold(key) ?? ctrlFold(physical);
      return folded === null ? null : prefix + folded;
    }
    return mods.alt ? `\x1b${key}` : key;
  }

  // Fall back to the physical key for anything else printable.
  if (code && code.startsWith('Key') && code.length === 4) {
    const ch = mods.shift ? code[3] : code[3].toLowerCase();
    return mods.alt ? `\x1b${ch}` : ch;
  }
  return null;
}

// ── Mouse reporting ──────────────────────────────────────────────────────

/**
 * Track whether the running program asked for mouse reports.
 *
 * libghostty-vt's snapshot exposes no mouse-mode flag, so the modes are read
 * from the terminal's own output: the last DEC private mode set for 1000/1002/
 * 1003 decides. A program that never asked gets no synthetic mouse events.
 */
export function scanMouseMode(current: boolean, text: string): boolean {
  const re = /\x1b\[\?(1000|1002|1003)([hl])/g;
  let mode = current;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) mode = match[2] === 'h';
  return mode;
}

/** Which pointer motion the running program asked to hear about. */
export type MouseMotion = 'none' | 'button' | 'any';

/**
 * Track which motion the running program asked for. As in xterm, the mouse
 * modes replace one another: ?1000h reports presses only, ?1002h adds motion
 * while a button is held, ?1003h adds every motion, and resetting any of them
 * turns reporting off.
 */
export function scanMouseMotion(current: MouseMotion, text: string): MouseMotion {
  const re = /\x1b\[\?(1000|1002|1003)([hl])/g;
  let motion = current;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    motion = match[2] === 'l' ? 'none' : match[1] === '1003' ? 'any' : match[1] === '1002' ? 'button' : 'none';
  }
  return motion;
}

/** Whether a pointer move is reported under the program's motion mode. */
export function shouldReportMotion(motion: MouseMotion, buttonHeld: boolean): boolean {
  return motion === 'any' || (motion === 'button' && buttonHeld);
}

/**
 * Track DECCKM (DEC private mode 1, application cursor keys) from the
 * program's output. A full or soft reset (ESC c, ESC [ ! p) returns to
 * normal mode; other private modes leave it alone.
 */
export function scanCursorKeyMode(current: boolean, text: string): boolean {
  const re = /\x1bc|\x1b\[!p|\x1b\[\?([0-9;]+)([hl])/g;
  let mode = current;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[1] === undefined) { mode = false; continue; }
    if (match[1].split(';').includes('1')) mode = match[2] === 'h';
  }
  return mode;
}

/**
 * How many characters at the end of a read may begin a mode sequence that the
 * next read finishes; the scan leaves them for that read to see whole.
 */
export function partialModeTail(text: string): number {
  const match = /\x1b(?:\[(?:!|\?[0-9;]*)?)?$/.exec(text);
  return match ? match[0].length : 0;
}

/** An SGR mouse report (1006 mode), the encoding every modern TUI understands. */
export function encodeMouse(
  kind: 'down' | 'up' | 'move' | 'wheel',
  button: number,
  col: number,
  row: number,
  mods: KeyModifiers = {},
  deltaY = 0,
): string {
  let code: number;
  if (kind === 'wheel') code = deltaY < 0 ? 64 : 65;
  else {
    code = button & 7;
    if (kind === 'move') code += 32;
  }
  if (mods.shift) code += 4;
  if (mods.meta) code += 8;
  if (mods.ctrl) code += 16;
  const final = kind === 'up' ? 'm' : 'M';
  return `\x1b[<${code};${col + 1};${row + 1}${final}`;
}

// ── The view ─────────────────────────────────────────────────────────────

interface InputPayload {
  type?: string;
  key?: string;
  code?: string;
  modifiers?: KeyModifiers;
  x?: number;
  y?: number;
  button?: number;
  deltaY?: number;
  pasteText?: string;
  image?: string;
  name?: string;
  mimeType?: string;
  width?: number;
  height?: number;
}

/** The widgets that belong to one tab, so a close can destroy exactly those. */
interface TabWidgets { buttonId: AbjectId; closeId: AbjectId }

/** What a session is doing, from this view's point of view. */
export interface TerminalViewTab {
  tabId: string;
  name: string;
  sessionId: string;
  active: boolean;
  renamed: boolean;
}

/** Public snapshot of one open terminal window and its tabs. */
export interface TerminalViewWindow {
  windowId: AbjectId;
  active: boolean;
  tabs: TerminalViewTab[];
  activeTabId: string | null;
  tabCount: number;
  cols: number;
  rows: number;
  canvas: { width: number; height: number };
}

/** Per-window chrome, tab set, rendering, and selection state. */
interface TerminalWindowState {
  windowId: AbjectId;
  rootLayoutId?: AbjectId;
  stripLayoutId?: AbjectId;
  renameRowId?: AbjectId;
  canvasId?: AbjectId;

  newTabBtnId?: AbjectId;
  newWindowBtnId?: AbjectId;
  renameBtnId?: AbjectId;
  renameInputId?: AbjectId;
  renameSaveBtnId?: AbjectId;
  renameCancelBtnId?: AbjectId;

  /** The tabs in this window, as the model keeps them. */
  tabs: TabSetState;
  /** Each tab's own strip widgets, so one close touches one tab. */
  tabWidgets: Map<string, TabWidgets>;
  /** The last screen each session reported, kept so a switch repaints instantly. */
  screens: Map<string, TerminalScreen>;
  /** The emulator revision drawn per tab, so an unchanged session costs no draw. */
  revisions: Map<string, number>;
  /** Mouse-mode tracking is per session: each program asks for itself. */
  mouse: Map<string, { tracking: boolean; motion: MouseMotion; appCursor: boolean; offset: number }>;

  shellCwd?: string;

  canvasW: number;
  canvasH: number;
  cols: number;
  rows: number;

  /** Inclusive cell-coordinate selection of the shown tab, and drag state. */
  selection?: { fromCol: number; fromRow: number; toCol: number; toRow: number };
  dragging: boolean;
  /** Where the current mouse-down landed, in cells: the anchor of a drag. */
  dragAnchor?: { col: number; row: number };

  repaintTimer?: ReturnType<typeof setTimeout>;
  drawInFlight: boolean;
  drawQueued: boolean;

  /** The button held while the shown program tracks the mouse (SGR number). */
  mouseButton?: number;
  /** The cell the last mouse report named, so motion inside one cell is not repeated. */
  lastMotionCell?: { col: number; row: number };
  /** At most one motion report is in flight; the newest waiting one replaces older ones. */
  motionInFlight: boolean;
  pendingMotion?: string;
}

export class TerminalView extends Abject {
  private widgetManagerId?: AbjectId;
  private terminalId?: AbjectId;
  private clipboardId?: AbjectId;
  private uiTheme?: ThemeData;

  /** Every open terminal window, keyed by its WidgetManager windowId. */
  private windowsMap = new Map<AbjectId, TerminalWindowState>();
  /** The currently focused / active terminal window. */
  private activeWindowId?: AbjectId;
  /** Counter used to cascade newly created terminal windows on the display. */
  private nextWindowIndex = 0;
  /** Default working directory remembered from show(cwd) or newWindow(cwd). */
  private defaultShellCwd?: string;

  constructor() {
    super({
      manifest: {
        name: 'TerminalView',
        description: 'Multiple independent terminal windows, each with its own tabs: several approved shells at once, painted from libghostty cells and typed into through each window\u2019s canvas.',
        version: '2.0.0',
        interface: {
          id: TERMINAL_VIEW_INTERFACE,
          name: 'TerminalView',
          description: 'Opens one or more tabbed terminal windows on approved shells. The view holds no shell capability of its own.',
          methods: [
            {
              name: 'show',
              description: 'Open the first terminal window and its first shell, or raise the active terminal window if one is already open.',
              parameters: [
                { name: 'cwd', type: { kind: 'primitive', primitive: 'string' }, description: 'Working directory to scope the shells to. Defaults to the home directory.', optional: true },
              ],
              returns: { kind: 'primitive', primitive: 'boolean' },
            },
            { name: 'hide', description: 'Close every open terminal window and all their shells.', parameters: [], returns: { kind: 'primitive', primitive: 'boolean' } },
            {
              name: 'newWindow',
              description: 'Open a new independent terminal window with its own tab strip and first shell (asks permission through Terminal).',
              parameters: [
                { name: 'cwd', type: { kind: 'primitive', primitive: 'string' }, description: 'Working directory for this window\u2019s shells. Defaults to the active window\u2019s.', optional: true },
              ],
              returns: { kind: 'object', properties: {} },
            },
            {
              name: 'closeWindow',
              description: 'Close one terminal window and all its shells without disrupting other open terminal windows.',
              parameters: [
                { name: 'windowId', type: { kind: 'primitive', primitive: 'string' }, description: 'Window id from windows(); closes the active window when omitted.', optional: true },
              ],
              returns: { kind: 'object', properties: {} },
            },
            { name: 'windows', description: 'All open terminal windows, their ids, active state, and tabs.', parameters: [], returns: { kind: 'object', properties: {} } },
            {
              name: 'newTab',
              description: 'Open another shell in a new tab and show it (asks permission through Terminal).',
              parameters: [
                { name: 'cwd', type: { kind: 'primitive', primitive: 'string' }, description: 'Working directory for this shell. Defaults to the window\u2019s.', optional: true },
                { name: 'name', type: { kind: 'primitive', primitive: 'string' }, description: 'A name for the tab instead of the default', optional: true },
                { name: 'windowId', type: { kind: 'primitive', primitive: 'string' }, description: 'Target terminal window id; the active window when omitted.', optional: true },
              ],
              returns: { kind: 'object', properties: {} },
            },
            {
              name: 'closeTab',
              description: 'Close one tab\u2019s shell and remove that tab. Closing a window\u2019s last tab closes only that window.',
              parameters: [
                { name: 'tabId', type: { kind: 'primitive', primitive: 'string' }, description: 'Tab id from tabs()' },
                { name: 'windowId', type: { kind: 'primitive', primitive: 'string' }, description: 'Target terminal window id; resolved from tabId or active window when omitted.', optional: true },
              ],
              returns: { kind: 'object', properties: {} },
            },
            {
              name: 'selectTab',
              description: 'Show one tab\u2019s screen in its window; the others keep running.',
              parameters: [
                { name: 'tabId', type: { kind: 'primitive', primitive: 'string' }, description: 'Tab id from tabs()' },
                { name: 'windowId', type: { kind: 'primitive', primitive: 'string' }, description: 'Target terminal window id; resolved from tabId or active window when omitted.', optional: true },
              ],
              returns: { kind: 'object', properties: {} },
            },
            {
              name: 'renameTab',
              description: 'Name a tab. The name lasts for as long as the tab does.',
              parameters: [
                { name: 'tabId', type: { kind: 'primitive', primitive: 'string' }, description: 'Tab id from tabs(); the active tab when omitted', optional: true },
                { name: 'name', type: { kind: 'primitive', primitive: 'string' }, description: 'The new name' },
                { name: 'windowId', type: { kind: 'primitive', primitive: 'string' }, description: 'Target terminal window id; resolved from tabId or active window when omitted.', optional: true },
              ],
              returns: { kind: 'object', properties: {} },
            },
            {
              name: 'tabs',
              description: 'The open tabs, their names, their ids and which one is showing for a window.',
              parameters: [
                { name: 'windowId', type: { kind: 'primitive', primitive: 'string' }, description: 'Target terminal window id; the active window when omitted.', optional: true },
              ],
              returns: { kind: 'object', properties: {} },
            },
            {
              name: 'getState',
              description: 'What the terminal view is showing: windows, active window tabs, active tab, grid size, cursor.',
              parameters: [
                { name: 'windowId', type: { kind: 'primitive', primitive: 'string' }, description: 'Optional window id to inspect instead of the active window.', optional: true },
              ],
              returns: { kind: 'reference', reference: 'TerminalViewState' },
            },
            { name: 'input', description: 'Keyboard, mouse and paste events forwarded from a window canvas.', parameters: [{ name: 'type', type: { kind: 'primitive', primitive: 'string' }, description: 'keydown | mousedown | mouseup | mousemove | wheel | paste | canvasResize' }] },
          ],
        },
        tags: ['system', 'ui', 'terminal'],
      },
    });
    this.setupHandlers();
  }

  private setupHandlers(): void {
    this.on('show', async (msg: AbjectMessage) => {
      const { cwd } = (msg.payload ?? {}) as { cwd?: string };
      return this.show(cwd);
    });
    this.on('hide', async () => this.hide());
    this.on('newWindow', async (msg: AbjectMessage) => {
      const { cwd } = (msg.payload ?? {}) as { cwd?: string };
      return this.newWindow(cwd);
    });
    this.on('closeWindow', async (msg: AbjectMessage) => {
      const { windowId } = (msg.payload ?? {}) as { windowId?: AbjectId };
      return this.closeWindow(windowId);
    });
    this.on('windows', async () => this.windows());
    this.on('windowCloseRequested', async (msg: AbjectMessage) => {
      const { windowId } = (msg.payload ?? {}) as { windowId?: AbjectId };
      if (windowId) {
        await this.closeWindow(windowId);
      } else if (this.activeWindowId) {
        await this.closeWindow(this.activeWindowId);
      } else {
        await this.hide();
      }
    });
    this.on('windowRestored', async (msg: AbjectMessage) => {
      const { windowId } = (msg.payload ?? {}) as { windowId?: AbjectId };
      if (windowId && this.windowsMap.has(windowId)) this.activeWindowId = windowId;
    });
    this.on('getState', async (msg: AbjectMessage) => {
      const { windowId } = (msg.payload ?? {}) as { windowId?: AbjectId };
      return this.getState(windowId);
    });
    this.on('input', async (msg: AbjectMessage) => { await this.onInput(msg); });

    this.on('newTab', async (msg: AbjectMessage) => {
      const { cwd, name, windowId } = (msg.payload ?? {}) as { cwd?: string; name?: string; windowId?: AbjectId };
      return this.newTab(cwd, name, windowId);
    });
    this.on('closeTab', async (msg: AbjectMessage) => {
      const { tabId, windowId } = (msg.payload ?? {}) as { tabId?: string; windowId?: AbjectId };
      return this.closeTab(tabId, windowId);
    });
    this.on('selectTab', async (msg: AbjectMessage) => {
      const { tabId, windowId } = (msg.payload ?? {}) as { tabId?: string; windowId?: AbjectId };
      return this.selectTab(tabId, windowId);
    });
    this.on('renameTab', async (msg: AbjectMessage) => {
      const { tabId, name, windowId } = (msg.payload ?? {}) as { tabId?: string; name?: string; windowId?: AbjectId };
      return this.renameTab(name, tabId, windowId);
    });
    this.on('tabs', async (msg: AbjectMessage) => {
      const { windowId } = (msg.payload ?? {}) as { windowId?: AbjectId };
      return this.tabSnapshotFor(this.resolveWindow(windowId));
    });

    // Chrome events: which widget fired, and what it did.
    this.on('changed', async (msg: AbjectMessage) => {
      const { aspect, value } = (msg.payload ?? {}) as { aspect?: string; value?: unknown };
      await this.onWidgetEvent(msg.routing.from, aspect ?? '', value);
    });

    // Session events carry the session they came from, because several are open.
    this.on('output', async (msg: AbjectMessage) => {
      const { sessionId } = (msg.payload ?? {}) as { sessionId?: string };
      if (!sessionId) return;
      const win = this.findWindowBySession(sessionId);
      if (win && sessionId === this.activeSessionIdFor(win)) this.scheduleRepaint(win);
    });
    this.on('exit', async (msg: AbjectMessage) => {
      const { sessionId } = (msg.payload ?? {}) as { sessionId?: string };
      const sid = sessionId ?? msg.routing.from;
      const win = sid ? this.findWindowBySession(sid) : undefined;
      if (win) { this.scheduleRepaint(win); return; }
      for (const w of this.windowsMap.values()) this.scheduleRepaint(w);
    });
  }

  protected override async onInit(): Promise<void> {
    this.widgetManagerId = await this.discoverDep('WidgetManager') ?? undefined;
    this.terminalId = await this.discoverDep('Terminal') ?? undefined;
    this.clipboardId = await this.discoverDep('Clipboard') ?? undefined;
    try { this.uiTheme = await this.fetchTheme(); } catch { this.uiTheme = undefined; }
  }

  // ── Window and tab lookup helpers ──

  private createWindowState(windowId: AbjectId, cwd?: string): TerminalWindowState {
    return {
      windowId,
      tabs: emptyTabSet(),
      tabWidgets: new Map(),
      screens: new Map(),
      revisions: new Map(),
      mouse: new Map(),
      shellCwd: cwd,
      canvasW: 0,
      canvasH: 0,
      cols: 80,
      rows: 24,
      dragging: false,
      drawInFlight: false,
      motionInFlight: false,
      drawQueued: false,
    };
  }

  private resolveWindow(windowId?: AbjectId): TerminalWindowState | undefined {
    if (windowId !== undefined) return this.windowsMap.get(windowId);
    if (this.activeWindowId !== undefined) {
      const active = this.windowsMap.get(this.activeWindowId);
      if (active) return active;
    }
    const first = this.windowsMap.values().next();
    return first.done ? undefined : first.value;
  }

  private findWindowByTab(tabId: string | undefined, windowId?: AbjectId): TerminalWindowState | undefined {
    if (windowId !== undefined) return this.windowsMap.get(windowId);
    if (!tabId) return this.resolveWindow();
    const active = this.resolveWindow();
    if (active && findTab(active.tabs, tabId)) return active;
    for (const win of this.windowsMap.values()) {
      if (findTab(win.tabs, tabId)) return win;
    }
    return undefined;
  }

  private findWindowByCanvas(canvasId: AbjectId): TerminalWindowState | undefined {
    for (const win of this.windowsMap.values()) {
      if (win.canvasId === canvasId) return win;
    }
    return undefined;
  }

  private findWindowByWidget(widgetId: AbjectId): TerminalWindowState | undefined {
    for (const win of this.windowsMap.values()) {
      if (
        widgetId === win.newTabBtnId ||
        widgetId === win.newWindowBtnId ||
        widgetId === win.renameBtnId ||
        widgetId === win.renameInputId ||
        widgetId === win.renameSaveBtnId ||
        widgetId === win.renameCancelBtnId
      ) {
        return win;
      }
      for (const widgets of win.tabWidgets.values()) {
        if (widgets.buttonId === widgetId || widgets.closeId === widgetId) return win;
      }
    }
    return undefined;
  }

  private findWindowBySession(sessionId: string): TerminalWindowState | undefined {
    for (const win of this.windowsMap.values()) {
      if (win.tabs.tabs.some(tab => tab.sessionId === sessionId)) return win;
    }
    return undefined;
  }

  /** The session a window's canvas is showing, if any. */
  private activeSessionIdFor(win: TerminalWindowState): AbjectId | undefined {
    const tab = activeTab(win.tabs);
    return tab ? (tab.sessionId as AbjectId) : undefined;
  }

  private tabSnapshotFor(win?: TerminalWindowState): { windowId?: AbjectId; tabs: TerminalViewTab[]; activeTabId: string | null; open: boolean } {
    if (!win) {
      return { tabs: [], activeTabId: null, open: false };
    }
    return {
      windowId: win.windowId,
      tabs: win.tabs.tabs.map(tab => ({
        tabId: tab.id,
        name: tab.name,
        sessionId: tab.sessionId,
        active: tab.id === win.tabs.activeId,
        renamed: tab.renamed,
      })),
      activeTabId: win.tabs.activeId,
      open: this.windowsMap.has(win.windowId),
    };
  }

  windows(): { windows: TerminalViewWindow[]; activeWindowId: AbjectId | null; windowCount: number } {
    const list: TerminalViewWindow[] = [];
    for (const win of this.windowsMap.values()) {
      list.push({
        windowId: win.windowId,
        active: win.windowId === this.activeWindowId,
        tabs: this.tabSnapshotFor(win).tabs,
        activeTabId: win.tabs.activeId,
        tabCount: win.tabs.tabs.length,
        cols: win.cols,
        rows: win.rows,
        canvas: { width: win.canvasW, height: win.canvasH },
      });
    }
    return {
      windows: list,
      activeWindowId: this.activeWindowId ?? null,
      windowCount: list.length,
    };
  }

  // ── Window lifecycle ──

  async show(cwd?: string): Promise<boolean> {
    if (this.windowsMap.size > 0) {
      const target = this.resolveWindow();
      if (target && this.widgetManagerId) {
        try {
          await this.request(request(this.id, this.widgetManagerId, 'raiseWindow', { windowId: target.windowId }));
        } catch { /* display may not implement raiseWindow */ }
      }
      if (target) await this.focusCanvas(target);
      return true;
    }
    await this.openWindow(cwd);
    return true;
  }

  async newWindow(cwd?: string): Promise<{ success: boolean; windowId?: AbjectId; tabId?: string; sessionId?: string; name?: string; error?: string }> {
    try {
      const opened = await this.openWindow(cwd);
      return { success: true, ...opened };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async openWindow(cwd?: string): Promise<{ windowId: AbjectId; tabId: string; sessionId: string; name: string }> {
    const activeWin = this.resolveWindow();
    const resolvedCwd = cwd ?? activeWin?.shellCwd ?? this.defaultShellCwd;
    if (cwd) this.defaultShellCwd = cwd;

    if (!this.widgetManagerId) this.widgetManagerId = await this.discoverDep('WidgetManager') ?? undefined;
    if (!this.terminalId) this.terminalId = await this.discoverDep('Terminal') ?? undefined;
    require(!!this.widgetManagerId, 'TerminalView needs WidgetManager: there is no display to draw on');
    require(!!this.terminalId, 'TerminalView needs the Terminal capability: no object here can start a shell');

    const display = await this.request<{ width: number; height: number }>(
      request(this.id, this.widgetManagerId, 'getDisplayInfo', {}),
    );
    const wasEmpty = this.windowsMap.size === 0;
    if (wasEmpty) this.nextWindowIndex = 0;
    const cascadeStep = this.nextWindowIndex % 6;
    this.nextWindowIndex += 1;
    const offset = cascadeStep * 28;

    const baseX = Math.max(20, Math.floor((display.width - WIN_W) / 2));
    const baseY = Math.max(20, Math.floor((display.height - WIN_H) / 2));
    const maxX = Math.max(20, display.width - WIN_W - 20);
    const maxY = Math.max(20, display.height - WIN_H - 20);
    const x = Math.max(20, Math.min(maxX, baseX + offset));
    const y = Math.max(20, Math.min(maxY, baseY + offset));

    const windowId = await this.request<AbjectId>(
      request(this.id, this.widgetManagerId, 'createWindowAbject', {
        title: 'Terminal',
        rect: { x, y, width: WIN_W, height: WIN_H },
        zIndex: 150,
        resizable: true,
      }),
    );

    const prevActiveWindowId = this.activeWindowId;
    const win = this.createWindowState(windowId, resolvedCwd);
    this.windowsMap.set(windowId, win);
    this.activeWindowId = windowId;

    let opened: { success: boolean; tabId?: string; sessionId?: string; name?: string; error?: string };
    try {
      await this.buildChrome(win);
      // The first tab is the one step that asks the person anything: the shell
      // approval. A refusal must not leave an empty window behind.
      opened = await this.newTab(win.shellCwd, undefined, windowId);
      if (!opened.success || !opened.tabId || !opened.sessionId || !opened.name) {
        throw new Error(opened.error ?? 'the first terminal tab could not be opened');
      }
    } catch (err) {
      log.warn('could not open a terminal window', err);
      await this.teardownWindow(win);
      if (prevActiveWindowId && this.windowsMap.has(prevActiveWindowId)) {
        this.activeWindowId = prevActiveWindowId;
      }
      throw err;
    }

    if (wasEmpty) this.changed('visibility', true);
    this.changed('windows', this.windows());
    this.checkInvariants();
    return { windowId, tabId: opened.tabId, sessionId: opened.sessionId, name: opened.name };
  }

  /**
   * Build everything that outlives a tab for one window: the root column, the
   * strip, the rename row (collapsed until asked for) and the canvas.
   */
  private async buildChrome(win: TerminalWindowState): Promise<void> {
    const wm = this.widgetManagerId!;
    const theme = this.uiTheme;
    const windowId = win.windowId;

    win.rootLayoutId = await this.request<AbjectId>(
      request(this.id, wm, 'createVBox', {
        windowId,
        margins: { top: 6, right: 6, bottom: 6, left: 6 },
        spacing: 6,
      }),
    );

    // The strip: a named band across the window, one cell per open tab.
    win.stripLayoutId = await this.request<AbjectId>(
      request(this.id, wm, 'createNestedHBox', {
        parentLayoutId: win.rootLayoutId,
        margins: { top: 4, right: 6, bottom: 4, left: 6 },
        spacing: 4,
        style: { background: theme?.windowBg ?? '#13141f', radius: 6 },
      }),
    );
    await this.request(request(this.id, win.rootLayoutId, 'updateLayoutChild', {
      widgetId: win.stripLayoutId,
      sizePolicy: { vertical: 'fixed', horizontal: 'expanding' },
      preferredSize: { height: STRIP_H },
    }));

    // The rename row: hidden outright until the person asks to rename. A
    // zero-height slot is not hidden — the row's own children keep their
    // preferred height, so their borders still painted and peeked out from
    // under the strip. A hidden widget takes no room in its parent AND draws
    // nothing, and the row's children never run because the row never renders.
    win.renameRowId = await this.request<AbjectId>(
      request(this.id, wm, 'createNestedHBox', {
        parentLayoutId: win.rootLayoutId,
        margins: { top: 0, right: 6, bottom: 0, left: 6 },
        spacing: 4,
      }),
    );
    await this.setRenameRowShown(win, false);

    const created = await this.request<{ widgetIds: AbjectId[] }>(
      request(this.id, wm, 'create', {
        specs: [
          { type: 'button', windowId, text: '+ New tab', style: { fontSize: 12 } },
          { type: 'button', windowId, text: '+ Window', style: { fontSize: 12 } },
          { type: 'button', windowId, text: 'Rename', style: { fontSize: 12 } },
          { type: 'textInput', windowId, placeholder: 'Tab name', value: '' },
          { type: 'button', windowId, text: 'Save', style: { fontSize: 12 } },
          { type: 'button', windowId, text: 'Cancel', style: { fontSize: 12 } },
        ],
      }),
    );
    const ids = created.widgetIds;
    [win.newTabBtnId, win.newWindowBtnId, win.renameBtnId, win.renameInputId, win.renameSaveBtnId, win.renameCancelBtnId] = ids;

    await this.request(request(this.id, win.renameRowId, 'addLayoutChildren', {
      children: [
        { widgetId: win.renameInputId, sizePolicy: { horizontal: 'expanding', vertical: 'fixed' }, preferredSize: { height: 28 } },
        { widgetId: win.renameSaveBtnId, sizePolicy: { horizontal: 'fixed', vertical: 'fixed' }, preferredSize: { width: 60, height: 28 } },
        { widgetId: win.renameCancelBtnId, sizePolicy: { horizontal: 'fixed', vertical: 'fixed' }, preferredSize: { width: 70, height: 28 } },
      ],
    }));

    // The grid itself. Input comes back to this object, tagged with the canvas id.
    win.canvasId = await this.request<AbjectId>(
      request(this.id, wm, 'createCanvas', { windowId, inputTargetId: this.id }),
    );
    await this.request(request(this.id, win.rootLayoutId, 'addLayoutChild', {
      widgetId: win.canvasId,
      sizePolicy: { vertical: 'expanding', horizontal: 'expanding' },
    }));

    const size = await this.request<{ width: number; height: number }>(
      request(this.id, win.canvasId, 'getCanvasSize', {}),
    );
    this.applyCanvasSize(win, size.width, size.height);

    for (const id of [win.newTabBtnId, win.newWindowBtnId, win.renameBtnId, win.renameInputId, win.renameSaveBtnId, win.renameCancelBtnId]) {
      if (id) await this.request(request(this.id, id, 'addDependent', {}));
    }
  }

  async closeWindow(windowId?: AbjectId): Promise<{ success: boolean; windowId?: AbjectId; closedAll?: boolean; error?: string }> {
    const win = this.resolveWindow(windowId);
    if (!win) return { success: false, error: 'no such terminal window' };
    const targetId = win.windowId;
    await this.teardownWindow(win);
    if (this.windowsMap.size === 0) {
      this.changed('visibility', false);
    }
    this.changed('windows', this.windows());
    this.checkInvariants();
    return { success: true, windowId: targetId, closedAll: this.windowsMap.size === 0 };
  }

  async hide(): Promise<boolean> {
    if (this.windowsMap.size === 0) return true;
    const all = [...this.windowsMap.values()];
    for (const win of all) {
      await this.teardownWindow(win);
    }
    this.changed('visibility', false);
    this.changed('windows', this.windows());
    this.checkInvariants();
    return true;
  }

  /**
   * Close every shell in one window and destroy that window.
   *
   * The approvals were for this window, so closing it ends all of its shells:
   * each session is closed through the capability that keeps the map, then the
   * window goes through WidgetManager, leaving all other terminal windows intact.
   */
  private async teardownWindow(win: TerminalWindowState): Promise<void> {
    const windowId = win.windowId;
    const sessions = win.tabs.tabs.map(tab => tab.sessionId as AbjectId);

    this.windowsMap.delete(windowId);
    if (this.activeWindowId === windowId) {
      const remaining = [...this.windowsMap.keys()];
      this.activeWindowId = remaining.length > 0 ? remaining[remaining.length - 1] : undefined;
    }

    win.rootLayoutId = undefined;
    win.stripLayoutId = undefined;
    win.renameRowId = undefined;
    win.canvasId = undefined;
    win.newTabBtnId = undefined;
    win.newWindowBtnId = undefined;
    win.renameBtnId = undefined;
    win.renameInputId = undefined;
    win.renameSaveBtnId = undefined;
    win.renameCancelBtnId = undefined;
    win.tabs = emptyTabSet();
    win.tabWidgets.clear();
    win.screens.clear();
    win.revisions.clear();
    win.mouse.clear();
    win.selection = undefined;
    win.dragging = false;
    win.dragAnchor = undefined;
    win.canvasW = 0;
    win.canvasH = 0;
    this.cancelRepaint(win);

    if (this.terminalId) {
      for (const sessionId of sessions) {
        try { await this.request(request(this.id, this.terminalId, 'close', { sessionId })); }
        catch (err) { log.warn('could not close a terminal session', err); }
      }
    }
    if (windowId && this.widgetManagerId) {
      try { await this.request(request(this.id, this.widgetManagerId, 'destroyWindowAbject', { windowId })); }
      catch (err) { log.warn('could not destroy the terminal window', err); }
    }
  }

  async getState(windowId?: AbjectId): Promise<Record<string, unknown>> {
    const win = this.resolveWindow(windowId);
    const tab = win ? activeTab(win.tabs) : undefined;
    const screen = win && tab ? win.screens.get(tab.sessionId) : undefined;
    const winSnap = this.windows();
    return {
      visible: this.windowsMap.size > 0,
      windowId: win?.windowId,
      activeWindowId: this.activeWindowId ?? null,
      windowCount: winSnap.windowCount,
      windows: winSnap.windows,
      tabs: this.tabSnapshotFor(win).tabs,
      activeTabId: win?.tabs.activeId ?? null,
      tabCount: win?.tabs.tabs.length ?? 0,
      sessionId: tab?.sessionId,
      cols: win?.cols ?? 80,
      rows: win?.rows ?? 24,
      canvas: { width: win?.canvasW ?? 0, height: win?.canvasH ?? 0 },
      title: screen?.title,
      cursor: screen?.cursor ?? null,
      mouseTracking: win ? this.mouseTrackingFor(win, tab?.sessionId) : false,
      hasSelection: !!win?.selection,
      exitCode: screen?.exitCode,
      seq: screen?.seq,
    };
  }

  // ── Tabs ──

  /**
   * Open another shell in a new tab and show it.
   *
   * The session is opened first, because that is the step that asks the person
   * (directory, then the session-wide shell approval); the strip is only added
   * to once a session really exists.
   */
  async newTab(
    cwd?: string,
    name?: string,
    windowId?: AbjectId,
  ): Promise<{ success: boolean; windowId?: AbjectId; tabId?: string; sessionId?: string; name?: string; error?: string }> {
    const win = this.resolveWindow(windowId);
    if (!win) {
      return { success: false, error: windowId !== undefined ? 'no such terminal window' : 'the terminal window is not open' };
    }
    if (win.tabs.tabs.length >= MAX_TABS) {
      return { success: false, error: `a terminal window holds at most ${MAX_TABS} tabs` };
    }
    if (!this.terminalId) this.terminalId = await this.discoverDep('Terminal') ?? undefined;
    if (!this.terminalId) return { success: false, error: 'no Terminal capability to open a shell' };

    let opened: { sessionId: AbjectId; cwd?: string; cols?: number; rows?: number };
    try {
      opened = await this.request<{ sessionId: AbjectId }>(
        request(this.id, this.terminalId, 'open', {
          cwd: cwd ?? win.shellCwd,
          cols: win.cols,
          rows: win.rows,
        }),
        PERMISSION_WAIT_MS,
      );
    } catch (err) {
      log.info('a terminal tab was not approved', err);
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }

    const sessionId = opened.sessionId;
    if (!this.windowsMap.has(win.windowId)) {
      try { await this.request(request(this.id, this.terminalId, 'close', { sessionId })); }
      catch { /* best effort cleanup for a window closed during approval */ }
      return { success: false, error: 'the terminal window closed before the tab could be opened' };
    }

    const added = addTab(win.tabs, sessionId, { name });
    win.tabs = added.state;
    tabSetInvariants(win.tabs);

    try {
      await this.request(request(this.id, sessionId, 'addDependent', {}));
      await this.createTabWidgets(win, added.tab);
      await this.rebuildStrip(win);
      await this.activateTab(win, added.tab.id);
    } catch (err) {
      log.warn('could not build a tab for the new session', err);
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }

    return { success: true, windowId: win.windowId, tabId: added.tab.id, sessionId, name: added.tab.name };
  }

  /** The two widgets a tab owns in its window's strip. */
  private async createTabWidgets(win: TerminalWindowState, tab: TerminalTab): Promise<void> {
    if (!this.widgetManagerId) return;
    const created = await this.request<{ widgetIds: AbjectId[] }>(
      request(this.id, this.widgetManagerId, 'create', {
        specs: [
          { type: 'button', windowId: win.windowId, text: tab.name, style: { fontSize: 12 } },
          { type: 'button', windowId: win.windowId, text: '×', style: { fontSize: 14 } },
        ],
      }),
    );
    const [buttonId, closeId] = created.widgetIds;
    win.tabWidgets.set(tab.id, { buttonId, closeId });
    await this.request(request(this.id, buttonId, 'addDependent', {}));
    await this.request(request(this.id, closeId, 'addDependent', {}));
  }

  /**
   * Lay a window's strip out again: every tab in order, then the window-level
   * actions (+ New tab, + Window, Rename) pinned to the right by expanding tabs.
   *
   * Composed layouts only append, so the strip is laid out from scratch each
   * time the set of tabs changes; the widgets are kept, not recreated.
   */
  private async rebuildStrip(win: TerminalWindowState): Promise<void> {
    const stripId = win.stripLayoutId;
    if (!stripId) return;

    await this.request(request(this.id, stripId, 'clearLayoutChildren', { keep: true }));

    const children: Array<{ widgetId: AbjectId; sizePolicy: Record<string, string>; preferredSize: Record<string, number> }> = [];
    for (const tab of win.tabs.tabs) {
      const widgets = win.tabWidgets.get(tab.id);
      if (!widgets) continue;
      children.push({
        widgetId: widgets.buttonId,
        sizePolicy: { horizontal: 'expanding', vertical: 'fixed' },
        preferredSize: { width: 96, height: TAB_H },
      });
      children.push({
        widgetId: widgets.closeId,
        sizePolicy: { horizontal: 'fixed', vertical: 'fixed' },
        preferredSize: { width: 22, height: TAB_H },
      });
    }
    if (win.newTabBtnId) {
      children.push({ widgetId: win.newTabBtnId, sizePolicy: { horizontal: 'fixed', vertical: 'fixed' }, preferredSize: { width: 96, height: TAB_H } });
    }
    if (win.newWindowBtnId) {
      children.push({ widgetId: win.newWindowBtnId, sizePolicy: { horizontal: 'fixed', vertical: 'fixed' }, preferredSize: { width: 88, height: TAB_H } });
    }
    if (win.renameBtnId) {
      children.push({ widgetId: win.renameBtnId, sizePolicy: { horizontal: 'fixed', vertical: 'fixed' }, preferredSize: { width: 76, height: TAB_H } });
    }
    if (children.length > 0) {
      await this.request(request(this.id, stripId, 'addLayoutChildren', { children }));
    }
    await this.refreshStripLabels(win);
  }

  /**
   * Say each tab's name, cut to the room the strip has, and style the shown
   * tab so the strip reads as one selected tab among several.
   */
  private async refreshStripLabels(win: TerminalWindowState): Promise<void> {
    const theme = this.uiTheme;
    const stripWidth = win.canvasW > 0 ? win.canvasW + 12 : WIN_W;
    const budget = labelBudget(stripWidth, win.tabs.tabs.length);
    for (const tab of win.tabs.tabs) {
      const widgets = win.tabWidgets.get(tab.id);
      if (!widgets) continue;
      const active = tab.id === win.tabs.activeId;
      await this.request(request(this.id, widgets.buttonId, 'update', {
        text: tabLabel(tab.name, budget),
        style: {
          fontSize: 12,
          color: active ? (theme?.canvasBg ?? '#101014') : (theme?.textSecondary ?? '#9a98a8'),
          background: active ? (theme?.accent ?? '#5be5a0') : (theme?.buttonBg ?? '#1f2030'),
          radius: 4,
        },
      }));
      await this.request(request(this.id, widgets.closeId, 'update', {
        style: {
          fontSize: 14,
          color: active ? (theme?.canvasBg ?? '#101014') : (theme?.textSecondary ?? '#9a98a8'),
          background: active ? (theme?.accent ?? '#5be5a0') : (theme?.buttonBg ?? '#1f2030'),
          radius: 4,
        },
      }));
    }
    if (this.windowsMap.has(win.windowId)) {
      const tab = activeTab(win.tabs);
      const title = tab ? `Terminal — ${tab.name}` : 'Terminal';
      this.send(request(this.id, win.windowId, 'setTitle', { title }));
    }
  }

  /** Show one tab in its window: resize its shell to the grid, then repaint from its screen. */
  private async activateTab(win: TerminalWindowState, tabId: string): Promise<void> {
    const tab = findTab(win.tabs, tabId);
    if (!tab) return;
    win.tabs = selectTab(win.tabs, tabId);
    win.selection = undefined;
    win.dragging = false;

    // Each shell may have been sized for a different grid; the window's canvas is one.
    const sessionId = tab.sessionId as AbjectId;
    try {
      await this.request(request(this.id, sessionId, 'resize', { cols: win.cols, rows: win.rows }));
    } catch (err) { log.info('could not size the newly shown shell', err); }

    await this.refreshStripLabels(win);
    win.revisions.delete(tab.sessionId);
    await this.refreshFrame(win, true);
    await this.focusCanvas(win);
    this.changed('activeTab', { windowId: win.windowId, tabId: tab.id, sessionId: tab.sessionId });
  }

  async selectTab(
    tabId: string | undefined,
    windowId?: AbjectId,
  ): Promise<{ success: boolean; error?: string; windowId?: AbjectId; activeTabId?: string | null }> {
    const win = windowId !== undefined ? this.windowsMap.get(windowId) : (this.findWindowByTab(tabId) ?? this.resolveWindow());
    if (!win) {
      return { success: false, error: windowId !== undefined ? 'no such terminal window' : 'the terminal window is not open' };
    }
    const tab = findTab(win.tabs, tabId);
    if (!tab) return { success: false, error: 'no such tab' };
    await this.activateTab(win, tab.id);
    return { success: true, windowId: win.windowId, activeTabId: win.tabs.activeId };
  }

  /**
   * Switch to the previous (-1) or next (+1) tab, wrapping around at the ends.
   * Always keeps keyboard focus on the terminal canvas.
   */
  private async cycleTab(win: TerminalWindowState, direction: -1 | 1): Promise<void> {
    require(direction === -1 || direction === 1, 'direction must be -1 or 1');
    tabSetInvariants(win.tabs);
    const target = adjacentTab(win.tabs, direction);
    if (!target) {
      await this.focusCanvas(win);
      return;
    }
    await this.activateTab(win, target.id);
    if (this.windowsMap.has(win.windowId)) tabSetInvariants(win.tabs);
  }

  /**
   * Close one tab's shell, leaving the others running.
   *
   * A tab that is not showing closes silently; the shown one hands the canvas to
   * its neighbour, and the last tab closing takes only its own window down.
   */
  async closeTab(
    tabId: string | undefined,
    windowId?: AbjectId,
  ): Promise<{ success: boolean; error?: string; windowId?: AbjectId; closedWindow?: boolean; activeTabId?: string | null }> {
    const win = windowId !== undefined ? this.windowsMap.get(windowId) : (this.findWindowByTab(tabId) ?? this.resolveWindow());
    if (!win) {
      return { success: false, error: windowId !== undefined ? 'no such terminal window' : 'no such tab' };
    }
    const tab = findTab(win.tabs, tabId);
    if (!tab) return { success: false, error: 'no such tab' };

    const sessionId = tab.sessionId as AbjectId;
    if (this.terminalId) {
      try { await this.request(request(this.id, this.terminalId, 'close', { sessionId })); }
      catch (err) { log.warn('could not close the tab\u2019s shell', err); }
    }

    const removed = removeTab(win.tabs, tab.id);
    win.tabs = removed.state;
    tabSetInvariants(win.tabs);
    win.screens.delete(tab.sessionId);
    win.revisions.delete(tab.sessionId);
    win.mouse.delete(tab.sessionId);

    const widgets = win.tabWidgets.get(tab.id);
    win.tabWidgets.delete(tab.id);
    for (const id of widgets ? [widgets.buttonId, widgets.closeId] : []) {
      try { await this.request(request(this.id, id, 'destroy', {})); }
      catch (err) { log.info('could not destroy a closed tab\u2019s widgets', err); }
    }

    // The last tab closing ends only this window; other open terminal windows stay intact.
    if (win.tabs.tabs.length === 0) {
      await this.closeWindow(win.windowId);
      return { success: true, windowId: win.windowId, closedWindow: true, activeTabId: null };
    }

    await this.rebuildStrip(win);
    if (removed.wasActive && win.tabs.activeId) await this.activateTab(win, win.tabs.activeId);
    else await this.refreshStripLabels(win);

    this.changed('tabs', this.tabSnapshotFor(win));
    return { success: true, windowId: win.windowId, activeTabId: win.tabs.activeId };
  }

  /**
   * Name a tab.
   *
   * The name is the tab's for as long as it lives: the strip shows it, nothing
   * recomputes a default, and it survives switching and hiding behind another.
   */
  async renameTab(
    name: string | undefined,
    tabId?: string,
    windowId?: AbjectId,
  ): Promise<{ success: boolean; error?: string; windowId?: AbjectId; tabId?: string; name?: string }> {
    const win = windowId !== undefined
      ? this.windowsMap.get(windowId)
      : (tabId ? this.findWindowByTab(tabId) : undefined) ?? this.resolveWindow();
    if (!win) {
      return { success: false, error: windowId !== undefined ? 'no such terminal window' : 'no tab to rename' };
    }
    const target = tabId ?? win.tabs.activeId;
    const tab = findTab(win.tabs, target);
    if (!tab) return { success: false, error: 'no tab to rename' };
    if (typeof name !== 'string' || name.trim().length === 0) {
      return { success: false, error: 'a tab keeps a name: an empty name is refused' };
    }
    try {
      win.tabs = renameTabInSet(win.tabs, tab.id, name);
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
    tabSetInvariants(win.tabs);
    await this.refreshStripLabels(win);
    this.changed('tabs', this.tabSnapshotFor(win));
    return { success: true, windowId: win.windowId, tabId: tab.id, name: findTab(win.tabs, tab.id)?.name };
  }

  /** Reveal a window's rename row with its shown tab's name in it. */
  private async openRenameRow(win: TerminalWindowState): Promise<void> {
    const tab = activeTab(win.tabs);
    if (!tab || !win.renameRowId || !win.rootLayoutId) return;
    await this.request(request(this.id, win.renameInputId!, 'update', { value: tab.name }));
    await this.setRenameRowShown(win, true);
  }

  private async closeRenameRow(win: TerminalWindowState): Promise<void> {
    await this.setRenameRowShown(win, false);
    await this.focusCanvas(win);
  }

  /**
   * Return window keyboard and paste focus to the terminal canvas so typing
   * and paste immediately reach the active tab without an extra canvas click.
   */
  private async focusCanvas(win: TerminalWindowState): Promise<void> {
    if (!win.canvasId) return;
    try {
      await this.request(request(this.id, win.windowId, 'focusChild', {
        widgetId: win.canvasId,
        parentChildId: win.rootLayoutId,
      }));
    } catch {
      /* display fixture may not implement focusChild */
    }
  }

  /**
   * Show or hide one window's rename row.
   *
   * Hiding is the only thing that makes the row contribute nothing: a fixed
   * zero-height slot still leaves the row's children at their own preferred
   * height and still draws them, which is the sliver that showed beneath the
   * strip's right-hand buttons. A hidden widget takes no room in the parent's
   * flow (no height, no spacing) and draws no commands, so the canvas gets the
   * space back and the strip and canvas stay where they belong.
   */
  private async setRenameRowShown(win: TerminalWindowState, shown: boolean): Promise<void> {
    if (!win.renameRowId || !win.rootLayoutId) return;
    // Hide before resizing on the way out and show only after resizing on the
    // way in, so no frame ever paints a half-laid-out row.
    if (!shown) await this.request(request(this.id, win.renameRowId, 'update', { visible: false }));
    await this.request(request(this.id, win.rootLayoutId, 'updateLayoutChild', {
      widgetId: win.renameRowId,
      sizePolicy: { vertical: 'fixed', horizontal: 'expanding' },
      preferredSize: { height: shown ? RENAME_H : 0 },
    }));
    if (shown) await this.request(request(this.id, win.renameRowId, 'update', { visible: true }));
  }

  /** Read the name field and commit it to the window's shown tab. */
  private async commitRename(win: TerminalWindowState): Promise<void> {
    if (!win.renameInputId) return;
    let text = '';
    try { text = await this.request<string>(request(this.id, win.renameInputId, 'getValue', {})); }
    catch (err) { log.info('could not read the rename field', err); }
    if (typeof text !== 'string' || text.trim().length === 0) { await this.closeRenameRow(win); return; }
    await this.renameTab(text, undefined, win.windowId);
    await this.closeRenameRow(win);
  }

  /** Which tab a strip widget belongs to within its window, or other for window-level buttons. */
  private tabForWidget(win: TerminalWindowState, widgetId: AbjectId): { tabId?: string; kind: 'tab' | 'close' | 'other' } {
    for (const [tabId, widgets] of win.tabWidgets) {
      if (widgets.buttonId === widgetId) return { tabId, kind: 'tab' };
      if (widgets.closeId === widgetId) return { tabId, kind: 'close' };
    }
    return { kind: 'other' };
  }

  /** All chrome events land here: a tab, its close button, or a window action. */
  private async onWidgetEvent(fromId: AbjectId, aspect: string, _value: unknown): Promise<void> {
    const win = this.findWindowByWidget(fromId);
    if (!win) return;
    this.activeWindowId = win.windowId;

    if (aspect === 'submit') { if (fromId === win.renameInputId) await this.commitRename(win); return; }
    if (aspect !== 'click') return;

    if (fromId === win.newTabBtnId) {
      const opened = await this.newTab(win.shellCwd, undefined, win.windowId);
      if (!opened.success) await this.focusCanvas(win);
      return;
    }
    if (fromId === win.newWindowBtnId) { await this.newWindow(win.shellCwd); return; }
    if (fromId === win.renameBtnId) { await this.openRenameRow(win); return; }
    if (fromId === win.renameSaveBtnId) { await this.commitRename(win); return; }
    if (fromId === win.renameCancelBtnId) { await this.closeRenameRow(win); return; }

    const where = this.tabForWidget(win, fromId);
    if (where.kind === 'tab' && where.tabId) {
      if (where.tabId === win.tabs.activeId) {
        await this.focusCanvas(win);
        return;
      }
      await this.selectTab(where.tabId, win.windowId);
      return;
    }
    if (where.kind === 'close' && where.tabId) {
      await this.closeTab(where.tabId, win.windowId);
      if (this.windowsMap.has(win.windowId)) await this.focusCanvas(win);
    }
  }

  // ── Frame feed ──

  private scheduleRepaint(win: TerminalWindowState): void {
    if (win.repaintTimer || !this.windowsMap.has(win.windowId)) return;
    win.repaintTimer = setTimeout(() => {
      win.repaintTimer = undefined;
      void this.onOutputFrame(win);
    }, REPAINT_MS);
  }

  private cancelRepaint(win: TerminalWindowState): void {
    if (!win.repaintTimer) return;
    clearTimeout(win.repaintTimer);
    win.repaintTimer = undefined;
  }

  private async onOutputFrame(win: TerminalWindowState): Promise<void> {
    if (!this.windowsMap.has(win.windowId)) return;
    await this.refreshMouseMode(win);
    await this.refreshFrame(win, false);
  }

  private mouseTrackingFor(win: TerminalWindowState, sessionId: string | undefined): boolean {
    if (!sessionId) return false;
    return win.mouse.get(sessionId)?.tracking ?? false;
  }

  private mouseMotionFor(win: TerminalWindowState, sessionId: string | undefined): MouseMotion {
    if (!sessionId) return 'none';
    return win.mouse.get(sessionId)?.motion ?? 'none';
  }

  /** The key modes the window's shown program asked for. */
  private keyModesFor(win: TerminalWindowState): KeyModes {
    const tab = activeTab(win.tabs);
    return { applicationCursor: tab ? (win.mouse.get(tab.sessionId)?.appCursor ?? false) : false };
  }

  /**
   * Read one window's shown session's screen and, when it really changed, repaint it.
   *
   * `revision` is the emulator's own output counter: it moves only when that
   * terminal's content moved, so an idle tab costs one message and no draw.
   */
  private async refreshFrame(win: TerminalWindowState, force: boolean): Promise<void> {
    if (!this.windowsMap.has(win.windowId)) return;
    const tab = activeTab(win.tabs);
    if (!tab || !win.canvasId) return;
    let screen: TerminalScreen;
    try {
      screen = await this.request<TerminalScreen>(
        request(this.id, tab.sessionId as AbjectId, 'screen', {}),
      );
    } catch (err) { log.info('could not read the shown screen', err); return; }
    if (!this.windowsMap.has(win.windowId)) return;

    const known = win.revisions.get(tab.sessionId);
    if (!force && screen.revision !== undefined && screen.revision === known) return;
    if (screen.revision !== undefined) win.revisions.set(tab.sessionId, screen.revision);

    // Only the shown screen is kept for painting, so a switch never paints one
    // tab's cells into the other's frame.
    win.screens.clear();
    win.screens.set(tab.sessionId, screen);
    this.draw(win);
  }

  private draw(win: TerminalWindowState): void {
    if (!win.canvasId || !this.windowsMap.has(win.windowId)) return;
    if (win.drawInFlight) { win.drawQueued = true; return; }
    win.drawInFlight = true;
    void this.flushDraw(win);
  }

  private async flushDraw(win: TerminalWindowState): Promise<void> {
    try {
      do {
        win.drawQueued = false;
        const canvasId = win.canvasId;
        if (!canvasId || !this.windowsMap.has(win.windowId)) break;
        const tab = activeTab(win.tabs);
        const screen = tab ? win.screens.get(tab.sessionId) : undefined;
        const theme = this.uiTheme;
        const commands = composeTerminalFrame(screen, {
          cellW: CELL_W,
          cellH: CELL_H,
          fontSize: FONT_SIZE,
          fontFamily: fontStacks(theme).mono,
          defaultFg: theme?.textPrimary ?? '#e6e6e6',
          defaultBg: theme?.canvasBg ?? '#101014',
          selection: win.selection,
          selectionColor: theme ? `${theme.accent}55` : undefined,
        });
        try { await this.request(request(this.id, canvasId, 'draw', { commands })); }
        catch (err) { log.warn('terminal frame draw failed', err); break; }
      } while (win.drawQueued);
    } finally {
      win.drawInFlight = false;
    }
  }

  // ── Input ──

  private async onInput(msg: AbjectMessage): Promise<void> {
    const payload = (msg.payload ?? {}) as InputPayload & { windowId?: AbjectId };
    const type = payload.type;
    const win = payload.windowId !== undefined
      ? this.windowsMap.get(payload.windowId)
      : (this.findWindowByCanvas(msg.routing.from) ?? this.resolveWindow());
    if (!win) return;

    if (type === 'keydown') {
      const mods = payload.modifiers ?? {};
      const isCtrlOnly = Boolean(mods.ctrl) && !mods.shift && !mods.alt && !mods.meta;
      const key = payload.key || payload.code;
      if (isCtrlOnly && (key === 'PageUp' || key === 'PageDown')) {
        await this.cycleTab(win, key === 'PageUp' ? -1 : 1);
        return;
      }
    }

    if (type === 'canvasResize') {
      this.applyCanvasSize(win, payload.width ?? 0, payload.height ?? 0);
      await this.onCanvasResize(win);
      return;
    }
    if (type === 'keydown' || type === 'mousedown' || type === 'paste') {
      this.activeWindowId = win.windowId;
    }
    if (!this.activeSessionIdFor(win)) return;

    switch (type) {
      case 'keydown': await this.onKey(win, payload); return;
      case 'paste': await this.onPaste(win, payload); return;
      case 'mousedown': case 'mousemove': case 'mouseup': case 'wheel':
        await this.onMouse(win, payload); return;
      default: return;
    }
  }

  private async onKey(win: TerminalWindowState, payload: InputPayload): Promise<void> {
    const mods = payload.modifiers ?? {};
    const key = payload.key ?? '';

    // The clipboard shortcuts are the view's, not the program's: both go
    // through the Clipboard capability, which asks the person. Ctrl+Shift+T
    // opens a tab, Ctrl+Shift+N opens a new terminal window, and Ctrl+Shift+W
    // closes the shown tab in this window.
    if (mods.ctrl && mods.shift && (key === 'V' || key === 'v')) { await this.pasteFromClipboard(win); return; }
    if (mods.ctrl && mods.shift && (key === 'C' || key === 'c')) { await this.copySelection(win); return; }
    if (mods.ctrl && mods.shift && (key === 'T' || key === 't')) { await this.newTab(win.shellCwd, undefined, win.windowId); return; }
    if (mods.ctrl && mods.shift && (key === 'N' || key === 'n')) { await this.newWindow(win.shellCwd); return; }
    if (mods.ctrl && mods.shift && (key === 'W' || key === 'w')) { await this.closeTab(win.tabs.activeId ?? undefined, win.windowId); return; }

    // A cursor key's bytes depend on the mode the program set, which may have
    // arrived since the last repaint: catch up before encoding it.
    if (CURSOR_KEYS.has(key)) await this.refreshMouseMode(win);
    const bytes = encodeKey(payload.key, payload.code, mods, this.keyModesFor(win));
    if (bytes === null || bytes.length === 0) return;
    await this.type(win, bytes);
  }

  private async type(win: TerminalWindowState, text: string): Promise<void> {
    const sessionId = this.activeSessionIdFor(win);
    if (!sessionId) return;
    try { await this.request(request(this.id, sessionId, 'write', { text })); }
    catch (err) { log.warn('typing into the terminal failed', err); }
  }

  /**
   * Send one mouse-motion report without holding up the input handler. While a
   * report is in flight only the newest one waits behind it; older ones are
   * superseded, the way a terminal coalesces motion it has not delivered yet.
   */
  private sendMotion(win: TerminalWindowState, bytes: string): void {
    if (win.motionInFlight) { win.pendingMotion = bytes; return; }
    win.motionInFlight = true;
    void (async () => {
      try {
        let next: string | undefined = bytes;
        while (next !== undefined) {
          win.pendingMotion = undefined;
          await this.type(win, next);
          next = win.pendingMotion as string | undefined;
        }
      } finally {
        win.motionInFlight = false;
        win.pendingMotion = undefined;
      }
    })();
  }

  private async onPaste(win: TerminalWindowState, payload: InputPayload): Promise<void> {
    if (payload.image !== undefined) {
      await this.pasteImage(win, payload.image, payload.name, payload.mimeType);
      return;
    }
    const text = payload.pasteText;
    if (typeof text === 'string' && text.length > 0) { await this.pasteText(win, text); return; }
    await this.pasteFromClipboard(win);
  }

  private async pasteText(win: TerminalWindowState, text: string): Promise<void> {
    const sessionId = this.activeSessionIdFor(win);
    if (!sessionId) return;
    try { await this.request(request(this.id, sessionId, 'paste', { text })); }
    catch (err) { log.warn('paste into the terminal failed', err); }
  }

  private async pasteImage(
    win: TerminalWindowState,
    image: string,
    name?: string,
    mimeType?: string,
  ): Promise<void> {
    require(typeof image === 'string' && image.length > 0, 'pasted image must be a non-empty data URL');
    require(image.startsWith('data:image/'), 'pasted image must be a data:image/ URL');
    if (name !== undefined) require(typeof name === 'string', 'pasted image name must be a string');
    if (mimeType !== undefined) require(typeof mimeType === 'string' && mimeType.length > 0, 'pasted image mimeType must be a non-empty string');

    const sessionId = this.activeSessionIdFor(win);
    if (!sessionId) return;

    const reqPayload: { image: string; name?: string; mimeType?: string } = { image };
    if (name !== undefined) reqPayload.name = name;
    if (mimeType !== undefined) reqPayload.mimeType = mimeType;

    try {
      const reply = await this.request<{ success: boolean; path?: string; error?: string }>(
        request(this.id, sessionId, 'pasteImage', reqPayload),
      );
      if (reply && reply.success) {
        ensure(typeof reply.path === 'string' && reply.path.length > 0, 'successful pasteImage must return a non-empty file path');
      } else if (reply && !reply.success) {
        log.warn('image paste into the terminal failed', reply.error ?? 'unknown error');
      }
    } catch (err) {
      log.warn('image paste into the terminal failed', err);
      throw err;
    }
  }

  /**
   * Read the clipboard and paste it into a window's active tab.
   *
   * The read is the Clipboard capability's, so PermissionBroker is asked with
   * type 'clipboard' — a terminal program cannot reach the person's clipboard
   * through this view without that answer.
   */
  private async pasteFromClipboard(win: TerminalWindowState): Promise<void> {
    if (!this.clipboardId) this.clipboardId = await this.discoverDep('Clipboard') ?? undefined;
    if (!this.clipboardId) { log.warn('no Clipboard capability to paste from'); return; }
    try {
      const reply = await this.request<string | { text?: string }>(request(this.id, this.clipboardId, 'read', {}));
      const text = typeof reply === 'string'
        ? reply
        : (reply && typeof reply === 'object' && typeof reply.text === 'string' ? reply.text : '');
      if (text.length > 0) await this.pasteText(win, text);
    } catch (err) {
      log.info('clipboard read was not granted', err);
    }
  }

  /** Copy the window's current selection, asking PermissionBroker through Clipboard. */
  private async copySelection(win: TerminalWindowState): Promise<void> {
    const text = this.selectionText(win);
    if (text.length === 0) return;
    if (!this.clipboardId) this.clipboardId = await this.discoverDep('Clipboard') ?? undefined;
    if (!this.clipboardId) { log.warn('no Clipboard capability to copy to'); return; }
    try { await this.request(request(this.id, this.clipboardId, 'write', { text })); }
    catch (err) { log.info('clipboard write was not granted', err); }
  }

  private selectionText(win: TerminalWindowState): string {
    const tab = activeTab(win.tabs);
    const screen = tab ? win.screens.get(tab.sessionId) : undefined;
    return extractSelectionText(screen, win.selection);
  }

  private async onMouse(win: TerminalWindowState, payload: InputPayload): Promise<void> {
    const col = Math.max(0, Math.min(win.cols - 1, Math.floor((payload.x ?? 0) / CELL_W)));
    const row = Math.max(0, Math.min(win.rows - 1, Math.floor((payload.y ?? 0) / CELL_H)));
    const mods = payload.modifiers ?? {};
    const button = payload.button ?? 0;
    const tracking = this.mouseTrackingFor(win, activeTab(win.tabs)?.sessionId);

    if (payload.type === 'wheel') {
      if (tracking) await this.type(win, encodeMouse('wheel', 0, col, row, mods, payload.deltaY ?? 0));
      else await this.scroll(win, (payload.deltaY ?? 0) > 0 ? 3 : -3);
      return;
    }

    if (tracking) {
      if (payload.type === 'mousedown' || payload.type === 'mouseup') {
        // A press or release supersedes any motion still waiting to go out.
        win.pendingMotion = undefined;
        win.mouseButton = payload.type === 'mousedown' ? (button & 3) : undefined;
        win.lastMotionCell = { col, row };
        await this.type(win, encodeMouse(payload.type === 'mousedown' ? 'down' : 'up', button, col, row, mods));
        return;
      }
      // Motion: only what the program's mode asks for, once per cell, and never
      // more than one write in flight. Claude Code asks for any-event tracking
      // (?1003h); answering every pointer pixel with its own awaited write, as
      // a left-button drag, queued keys and repaints behind the flood and froze
      // the window. Under tmux the mode never reached this view.
      const motion = this.mouseMotionFor(win, activeTab(win.tabs)?.sessionId);
      if (!shouldReportMotion(motion, win.mouseButton !== undefined)) return;
      const last = win.lastMotionCell;
      if (last && last.col === col && last.row === row) return;
      win.lastMotionCell = { col, row };
      // Motion with no button held is SGR button 3 (code 35), not a drag.
      this.sendMotion(win, encodeMouse('move', win.mouseButton ?? 3, col, row, mods));
      return;
    }

    // No program asked for the mouse, so a DRAG selects text. A plain click is
    // not a selection: it clears one, and a selection only appears once the
    // pointer has moved to another cell from where the button went down —
    // otherwise every click left a highlight on the terminal and the window
    // read as permanently in select mode.
    if (payload.type === 'mousedown') {
      win.dragging = true;
      win.dragAnchor = { col, row };
      if (win.selection) {
        win.selection = undefined;
        this.draw(win);
      }
      return;
    }
    if (payload.type === 'mousemove' && win.dragging) {
      const from = win.dragAnchor;
      if (!from) return;
      if (!win.selection && from.col === col && from.row === row) return;
      win.selection = { fromCol: from.col, fromRow: from.row, toCol: col, toRow: row };
      this.draw(win);
      return;
    }
    if (payload.type === 'mouseup' && win.dragging) {
      win.dragging = false;
      win.dragAnchor = undefined;
      if (win.selection) {
        win.selection = { ...win.selection, toCol: col, toRow: row };
        this.draw(win);
      }
    }
  }

  private async scroll(win: TerminalWindowState, delta: number): Promise<void> {
    const sessionId = this.activeSessionIdFor(win);
    if (!sessionId) return;
    try {
      await this.request(request(this.id, sessionId, 'scroll', { delta }));
      const tab = activeTab(win.tabs);
      if (tab) win.revisions.delete(tab.sessionId);
      await this.refreshFrame(win, true);
    } catch (err) { log.warn('scrolling the terminal failed', err); }
  }

  // ── Grid ──

  private applyCanvasSize(win: TerminalWindowState, width: number, height: number): void {
    if (width > 0) win.canvasW = width;
    if (height > 0) win.canvasH = height;
    if (win.canvasW <= 0 || win.canvasH <= 0) return;
    win.cols = Math.max(MIN_COLS, Math.min(MAX_COLS, Math.floor(win.canvasW / CELL_W)));
    win.rows = Math.max(MIN_ROWS, Math.min(MAX_ROWS, Math.floor(win.canvasH / CELL_H)));
  }

  /** A window grew or shrank: size its shown shell, and re-cut its tab labels. */
  private async onCanvasResize(win: TerminalWindowState): Promise<void> {
    const sessionId = this.activeSessionIdFor(win);
    if (sessionId) {
      try {
        await this.request(request(this.id, sessionId, 'resize', { cols: win.cols, rows: win.rows }));
      } catch (err) { log.warn('resizing the terminal failed', err); }
    }
    await this.refreshStripLabels(win);
    const tab = activeTab(win.tabs);
    if (tab) win.revisions.delete(tab.sessionId);
    await this.refreshFrame(win, true);
  }

  /** Follow one window's shown program's own mouse-mode requests from its output. */
  private async refreshMouseMode(win: TerminalWindowState): Promise<void> {
    const tab = activeTab(win.tabs);
    if (!tab) return;
    const state = win.mouse.get(tab.sessionId) ?? { tracking: false, motion: 'none' as MouseMotion, appCursor: false, offset: 0 };
    try {
      const reply = await this.request<{ text: string; nextOffset: number }>(
        request(this.id, tab.sessionId as AbjectId, 'readOutput', { offset: state.offset, length: MOUSE_SCAN_CHARS }),
      );
      if (!reply.text || reply.text.length === 0) { win.mouse.set(tab.sessionId, state); return; }
      // A sequence cut by the read's end is left for the next read to see whole.
      const tail = partialModeTail(reply.text);
      const seen = reply.text.slice(0, reply.text.length - tail);
      win.mouse.set(tab.sessionId, {
        tracking: scanMouseMode(state.tracking, seen),
        motion: scanMouseMotion(state.motion, seen),
        appCursor: scanCursorKeyMode(state.appCursor, seen),
        offset: reply.nextOffset - tail,
      });
    } catch { /* the session may be gone; the next frame will find out */ }
  }

  // ── Lifecycle ──

  protected override async onStop(): Promise<void> {
    for (const win of [...this.windowsMap.values()]) {
      this.cancelRepaint(win);
      await this.teardownWindow(win);
    }
    await super.onStop();
  }

  protected override checkInvariants(): void {
    super.checkInvariants();
    invariant(
      this.activeWindowId === undefined || this.windowsMap.has(this.activeWindowId),
      'activeWindowId always refers to an open window',
    );
    for (const [windowId, win] of this.windowsMap) {
      invariant(win.windowId === windowId, 'window map key matches window state id');
      tabSetInvariants(win.tabs);
      invariant(win.tabs.tabs.length <= MAX_TABS, 'the strip holds no more tabs than the cap');
      invariant(
        win.tabs.tabs.every(tab => win.tabWidgets.has(tab.id)) || win.tabs.tabs.length === 0,
        'every open tab has strip widgets',
      );
      ensure(win.rootLayoutId === undefined || this.windowsMap.has(windowId), 'a layout never outlives its window');
      invariant(win.cols >= MIN_COLS && win.cols <= MAX_COLS, 'the grid width stays in range');
      invariant(win.rows >= MIN_ROWS && win.rows <= MAX_ROWS, 'the grid height stays in range');
    }
  }
}

