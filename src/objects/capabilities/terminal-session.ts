/**
 * One program in a pseudo-terminal, addressed and controlled through Abject
 * messages: a shell the person approved for a terminal view, or the CLI of a
 * model provider they chose, run for the LLM object (see Terminal).
 *
 * The pseudo-terminal is `@lydell/node-pty` (loaded lazily, so importing this
 * module never touches a native addon) and the screen is libghostty's VT
 * engine - `@slopus/ghostty-wasm`, the prebuilt wasm build of libghostty-vt -
 * so the same emulator runs on every platform with no per-platform artifact.
 *
 * This object holds no policy of its own. It exists because a `Terminal`
 * capability decided the person approved one shell in one directory, and every
 * method admits only the session's owner (the view that opened it) and its
 * supervisor (`Terminal`). Nothing else can type into it or read it.
 *
 * Clipboard: this object never reads or writes a clipboard. OSC 52 replies from
 * the emulator are dropped rather than answered, and paste arrives as text or
 * image data the owner view explicitly sends. A program inside the session
 * therefore cannot reach the person's clipboard through the terminal.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { ensure, invariant, require as contractRequire } from '../../core/contracts.js';
import { Abject } from '../../core/abject.js';
import type { AbjectId, AbjectMessage, InterfaceId } from '../../core/types.js';
import { trackChild, untrackIfGone } from '../../runtime/child-processes.js';
import type { GhosttyColor, GhosttyRow, GhosttyStyle, GhosttyTerminal } from '@slopus/ghostty-wasm/node';

export const TERMINAL_SESSION_INTERFACE = 'abjects:terminal-session' as InterfaceId;

/** Everything one session needs; settled by the Terminal capability before it exists. */
export interface TerminalSessionSpec {
  /** The program to run in the pty (an absolute path, or a name the pty resolves). */
  command: string;
  args?: string[];
  /** The approved working directory; the whole session is scoped to it by consent. */
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /**
   * Inherited environment variables the program must not see, by name
   * prefix. Named here and removed in this process, so an environment never
   * travels in a message.
   */
  dropEnvPrefixes?: readonly string[];
  /** What the process is, for the list of children stopped at shutdown. */
  label?: string;
  cols: number;
  rows: number;
  maxScrollback?: number;
  /** The object that opened the session (the view). Only it and the supervisor may drive it. */
  owner: AbjectId;
  /** The Terminal capability that approved it. */
  supervisor: AbjectId;
  taskId?: string;
}

// The pty binding's shape, declared here so the native addon is only ever
// reached through a dynamic import.
interface PtyExitEvent { exitCode: number; signal?: number }
interface PtyProcess {
  readonly pid: number;
  onData(handler: (data: string) => void): void;
  onExit(handler: (event: PtyExitEvent) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}
interface PtyModule { spawn(file: string, args: string[], options: Record<string, unknown>): PtyProcess }

/** Raw pty output kept for readOutput. The screen is the record of what was drawn. */
const MAX_RETAINED_CHARS = 1 << 20;
const DEFAULT_SCROLLBACK = 5000;
const MAX_COLS = 500;
const MAX_ROWS = 200;
/**
 * The most cells a screen may have. libghostty-vt 1.3.6 traps (a wasm
 * `unreachable`, after which the emulator is dead) when a program clears
 * lines and then enters the alternate screen on a screen of roughly 90,000
 * to 170,000 cells, which is what Claude Code does at startup; smaller
 * screens, the sizes terminals normally have, take the same bytes without
 * trouble. Found at 400x400; this stays clear of the range.
 */
export const MAX_SCREEN_CELLS = 80_000;
const MAX_READ_CHARS = 65536;
/** One repaint event per frame at most, however many pty chunks arrive. */
const OUTPUT_EVENT_MS = 16;

const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';
const MAX_MODE_SCAN_TAIL = 64;
const DEC_MODE_SEQ_RE = /\x1bc|\x1b\[!p|\x1b\[\?([0-9;]+)([hl])/g;
const DEC_MODE_TAIL_RE = /\x1b(?:\[(?:!|\?[0-9;]*)?)?$/;

/** Raster image MIME types accepted for clipboard image paste, mapped to file extension. */
export const ALLOWED_IMAGE_MIME_TYPES: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
};

/** Maximum decoded byte size accepted for a single pasted clipboard image (20 MiB). */
export const MAX_PASTED_IMAGE_BYTES = 20 * 1024 * 1024;
/** Maximum number of retained paste image files kept in the temp directory. */
export const MAX_PASTED_IMAGE_FILES = 64;
/** Maximum total bytes retained across paste image files in the temp directory (200 MiB). */
export const MAX_PASTED_IMAGE_TOTAL_BYTES = 200 * 1024 * 1024;
/** Maximum age of a retained paste image file before opportunistic pruning (24 hours). */
export const MAX_PASTED_IMAGE_AGE_MS = 24 * 60 * 60 * 1000;

const MAX_IMAGE_NAME_STEM_LEN = 24;
const PASTE_FILE_PATTERN = /^paste-\d+-[a-f0-9]{12}(?:-[a-zA-Z0-9_-]{1,24})?\.(?:png|jpg|gif|webp|bmp|avif)$/;

export interface BracketedPasteScanState {
  enabled: boolean;
  tail: string;
}

export interface PasteImagePayload {
  image: string;
  name?: string;
  mimeType?: string;
}

export interface DecodedPastedImage {
  bytes: Buffer;
  mimeType: string;
  ext: string;
}

export interface MaterializedPastedImage {
  path: string;
  mimeType: string;
  bytes: number;
}

export interface PasteImageResult {
  success: boolean;
  path?: string;
  mimeType?: string;
  bytes?: number;
  bracketed?: boolean;
  error?: string;
}

export interface PrunePastedImagesOptions {
  keepFileName?: string;
  maxFiles?: number;
  maxTotalBytes?: number;
  maxAgeMs?: number;
  nowMs?: number;
}

/**
 * Track DEC private mode 2004 (bracketed paste) across PTY output chunks.
 * Recognises DECSET/DECRST (?2004h / ?2004l, including multi-parameter CSI
 * sequences) as well as full/soft terminal resets (ESC c, ESC [ ! p).
 */
export function scanBracketedPasteMode(
  chunk: string,
  state: BracketedPasteScanState,
): BracketedPasteScanState {
  contractRequire(typeof chunk === 'string', 'terminal output chunk must be a string');
  contractRequire(typeof state.enabled === 'boolean', 'bracketed paste state must be boolean');
  contractRequire(
    typeof state.tail === 'string' && state.tail.length <= MAX_MODE_SCAN_TAIL,
    'mode scan tail must stay bounded',
  );

  if (state.tail.length === 0 && !chunk.includes('\x1b')) return state;

  const combined = state.tail + chunk;
  let enabled = state.enabled;
  DEC_MODE_SEQ_RE.lastIndex = 0;
  let lastMatchEnd = 0;
  let match: RegExpExecArray | null;
  while ((match = DEC_MODE_SEQ_RE.exec(combined)) !== null) {
    lastMatchEnd = match.index + match[0].length;
    if (match[1] !== undefined && match[2] !== undefined) {
      const params = match[1].split(';');
      if (params.includes('2004')) {
        enabled = match[2] === 'h';
      }
    } else {
      enabled = false;
    }
  }

  const remainder = combined.slice(lastMatchEnd);
  const tailMatch = DEC_MODE_TAIL_RE.exec(remainder);
  const tail = tailMatch && tailMatch[0].length <= MAX_MODE_SCAN_TAIL ? tailMatch[0] : '';

  ensure(typeof enabled === 'boolean', 'scanned bracketed paste state must be boolean');
  ensure(tail.length <= MAX_MODE_SCAN_TAIL, 'scanned mode tail must stay bounded');
  return { enabled, tail };
}

/**
 * Format text (or an image file path) for PTY paste delivery, applying
 * bracketed paste framing only when the active terminal program enabled
 * DEC private mode 2004.
 */
export function formatTerminalPaste(text: string, bracketedPasteMode: boolean): string {
  contractRequire(typeof text === 'string' && text.length > 0, 'paste text must be non-empty');
  contractRequire(typeof bracketedPasteMode === 'boolean', 'bracketedPasteMode must be boolean');
  if (!bracketedPasteMode) return text;
  const safeBody = text.replaceAll(BRACKETED_PASTE_END, '');
  const formatted = `${BRACKETED_PASTE_START}${safeBody}${BRACKETED_PASTE_END}`;
  ensure(
    formatted.startsWith(BRACKETED_PASTE_START)
      && formatted.endsWith(BRACKETED_PASTE_END)
      && !safeBody.includes(BRACKETED_PASTE_END),
    'bracketed paste payload must be cleanly framed',
  );
  return formatted;
}

function normalizeImageMime(raw: string): string {
  const base = raw.split(';')[0].trim().toLowerCase();
  return base === 'image/jpg' ? 'image/jpeg' : base;
}

/**
 * Validate and decode a clipboard image data URL (`data:image/<type>;base64,...`).
 * Enforces raster MIME allowlist, optional declared MIME agreement, strict
 * base64 syntax, and bounded non-empty decoded byte size.
 */
export function decodePastedImage(payload: PasteImagePayload): DecodedPastedImage {
  contractRequire(payload !== null && typeof payload === 'object', 'pasted image payload is required');
  contractRequire(typeof payload.image === 'string' && payload.image.length > 0, 'pasted image data URL is required');

  const commaIdx = payload.image.indexOf(',');
  contractRequire(commaIdx > 0, 'pasted image must be a base64 data URL');

  const header = payload.image.slice(0, commaIdx);
  const headerMatch = /^data:([a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+);base64$/i.exec(header);
  contractRequire(headerMatch !== null, 'pasted image must use data:image/<type>;base64,... encoding');

  const dataUrlMime = normalizeImageMime(headerMatch[1]);
  const ext = ALLOWED_IMAGE_MIME_TYPES[dataUrlMime];
  contractRequire(ext !== undefined, `unsupported clipboard image MIME type: ${dataUrlMime}`);

  if (payload.mimeType !== undefined) {
    contractRequire(
      typeof payload.mimeType === 'string' && payload.mimeType.trim().length > 0,
      'mimeType must be a non-empty string when provided',
    );
    const declaredMime = normalizeImageMime(payload.mimeType);
    contractRequire(
      declaredMime === dataUrlMime,
      `declared mimeType (${declaredMime}) does not match data URL MIME type (${dataUrlMime})`,
    );
  }

  const rawEncoded = payload.image.slice(commaIdx + 1);
  const maxEncodedWithOverhead = Math.ceil(MAX_PASTED_IMAGE_BYTES / 3) * 4 + 1024;
  contractRequire(rawEncoded.length > 0, 'pasted image base64 payload must be non-empty');
  contractRequire(
    rawEncoded.length <= maxEncodedWithOverhead,
    `pasted image exceeds ${MAX_PASTED_IMAGE_BYTES} byte limit`,
  );

  const cleanBase64 = rawEncoded.replace(/\s+/g, '');
  const maxCleanBase64 = Math.ceil(MAX_PASTED_IMAGE_BYTES / 3) * 4;
  contractRequire(cleanBase64.length > 0, 'pasted image base64 payload must be non-empty');
  contractRequire(
    cleanBase64.length <= maxCleanBase64,
    `pasted image exceeds ${MAX_PASTED_IMAGE_BYTES} byte limit`,
  );
  contractRequire(
    cleanBase64.length % 4 !== 1 && /^[A-Za-z0-9+/]+={0,2}$/.test(cleanBase64),
    'pasted image contains invalid base64 data',
  );

  const bytes = Buffer.from(cleanBase64, 'base64');
  contractRequire(bytes.length > 0, 'pasted image decoded to zero bytes');
  contractRequire(
    bytes.length <= MAX_PASTED_IMAGE_BYTES,
    `pasted image exceeds ${MAX_PASTED_IMAGE_BYTES} byte limit`,
  );

  ensure(bytes.length > 0 && bytes.length <= MAX_PASTED_IMAGE_BYTES, 'decoded image bytes must be bounded and non-empty');
  ensure(ALLOWED_IMAGE_MIME_TYPES[dataUrlMime] === ext, 'decoded image MIME type must remain allowlisted');
  return { bytes, mimeType: dataUrlMime, ext };
}

/** Private per-user directory under os.tmpdir() used for pasted clipboard images. */
export function pastedImagesDir(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const leaf = uid !== undefined ? `abject-terminal-images-${uid}` : 'abject-terminal-images';
  const dir = path.join(path.resolve(os.tmpdir()), leaf);
  ensure(isPathInsideDir(dir, os.tmpdir()), 'pasted images directory must stay inside os.tmpdir()');
  return dir;
}

function isPathInsideDir(candidate: string, parentDir: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidate);
  const rel = path.relative(resolvedParent, resolvedCandidate);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Check that a file path is a safe private paste image file inside the paste directory under os.tmpdir(). */
export function isSafePastedImagePath(filePath: string, dir: string = pastedImagesDir()): boolean {
  if (typeof filePath !== 'string' || filePath.length === 0) return false;
  if (!path.isAbsolute(filePath)) return false;
  if (/[\x00-\x1f\x7f]/.test(filePath)) return false;
  const resolvedDir = path.resolve(dir);
  const resolvedFile = path.resolve(filePath);
  if (!isPathInsideDir(resolvedDir, os.tmpdir())) return false;
  if (path.dirname(resolvedFile) !== resolvedDir) return false;
  return PASTE_FILE_PATTERN.test(path.basename(resolvedFile));
}

function sanitizeImageStem(name?: string): string {
  if (typeof name !== 'string' || name.trim().length === 0) return '';
  const base = path.basename(name.trim());
  const ext = path.extname(base);
  const rawStem = ext.length > 0 && ext.length < base.length ? base.slice(0, -ext.length) : base;
  return rawStem
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_IMAGE_NAME_STEM_LEN);
}

async function ensurePrivatePastedImagesDir(dir: string): Promise<string> {
  const resolvedDir = path.resolve(dir);
  contractRequire(isPathInsideDir(resolvedDir, os.tmpdir()), 'pasted images directory must stay inside os.tmpdir()');
  await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 });
  let stat = await fs.lstat(resolvedDir);
  ensure(!stat.isSymbolicLink() && stat.isDirectory(), 'pasted images directory must be a real directory');
  if (typeof process.getuid === 'function') {
    ensure(stat.uid === process.getuid(), 'pasted images directory must be owned by the current user');
    if ((stat.mode & 0o077) !== 0) {
      await fs.chmod(resolvedDir, 0o700);
      stat = await fs.lstat(resolvedDir);
    }
    ensure((stat.mode & 0o077) === 0, 'pasted images directory must be private (0700)');
  }
  return resolvedDir;
}

/**
 * Opportunistically prune old or excess paste image files in the private temp
 * directory while preserving the most recent files (so running or detached tmux
 * panes can continue reading pasted images after a tab closes).
 */
export async function prunePastedImages(
  dir: string = pastedImagesDir(),
  options: PrunePastedImagesOptions = {},
): Promise<number> {
  const resolvedDir = path.resolve(dir);
  contractRequire(isPathInsideDir(resolvedDir, os.tmpdir()), 'prune directory must stay inside os.tmpdir()');
  const maxFiles = options.maxFiles ?? MAX_PASTED_IMAGE_FILES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_PASTED_IMAGE_TOTAL_BYTES;
  const maxAgeMs = options.maxAgeMs ?? MAX_PASTED_IMAGE_AGE_MS;
  const nowMs = options.nowMs ?? Date.now();
  contractRequire(Number.isInteger(maxFiles) && maxFiles >= 1, 'maxFiles must be a positive integer');
  contractRequire(Number.isFinite(maxTotalBytes) && maxTotalBytes >= 1, 'maxTotalBytes must be positive');
  contractRequire(Number.isFinite(maxAgeMs) && maxAgeMs >= 0, 'maxAgeMs must be non-negative');

  let entries: string[];
  try {
    entries = await fs.readdir(resolvedDir);
  } catch {
    return 0;
  }

  const candidates: Array<{ name: string; fullPath: string; mtimeMs: number; size: number }> = [];
  let removed = 0;

  for (const name of entries) {
    if (!PASTE_FILE_PATTERN.test(name)) continue;
    const fullPath = path.join(resolvedDir, name);
    let stat;
    try {
      stat = await fs.lstat(fullPath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    if (name !== options.keepFileName && nowMs - stat.mtimeMs > maxAgeMs) {
      try {
        await fs.unlink(fullPath);
        removed += 1;
      } catch {
        /* raced with another session */
      }
      continue;
    }
    candidates.push({ name, fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
  }

  // Keep newest files first; always retain keepFileName.
  candidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));

  let keptFiles = 0;
  let keptBytes = 0;
  for (const entry of candidates) {
    const isPinned = entry.name === options.keepFileName;
    const withinLimits = keptFiles + 1 <= maxFiles && keptBytes + entry.size <= maxTotalBytes;
    if (isPinned || withinLimits) {
      keptFiles += 1;
      keptBytes += entry.size;
      continue;
    }
    try {
      await fs.unlink(entry.fullPath);
      removed += 1;
    } catch {
      /* raced with another session */
    }
  }

  ensure(removed >= 0, 'pruned file count must be non-negative');
  return removed;
}

/**
 * Write a decoded clipboard image to a private file (0600, O_EXCL) inside
 * the per-user temp directory under os.tmpdir() and run bounded pruning.
 */
export async function materializePastedImage(
  decoded: DecodedPastedImage,
  name?: string,
  dir: string = pastedImagesDir(),
): Promise<MaterializedPastedImage> {
  contractRequire(Buffer.isBuffer(decoded.bytes) && decoded.bytes.length > 0, 'decoded image bytes must be non-empty');
  contractRequire(decoded.bytes.length <= MAX_PASTED_IMAGE_BYTES, `pasted image exceeds ${MAX_PASTED_IMAGE_BYTES} byte limit`);
  contractRequire(ALLOWED_IMAGE_MIME_TYPES[decoded.mimeType] === decoded.ext, 'decoded image MIME type must be allowlisted');

  const resolvedDir = await ensurePrivatePastedImagesDir(dir);
  const stem = sanitizeImageStem(name);
  const randomId = randomUUID().replace(/-/g, '').slice(0, 12);
  const fileName = `paste-${Date.now()}-${randomId}${stem ? `-${stem}` : ''}.${decoded.ext}`;
  const filePath = path.join(resolvedDir, fileName);
  contractRequire(isSafePastedImagePath(filePath, resolvedDir), 'generated image path must be a safe private temp file');

  await fs.writeFile(filePath, decoded.bytes, { flag: 'wx', mode: 0o600 });
  const stat = await fs.lstat(filePath);
  ensure(!stat.isSymbolicLink() && stat.isFile(), 'pasted image must be written as a regular file');
  ensure(stat.size === decoded.bytes.length, 'written image size must match decoded byte count');
  if (typeof process.getuid === 'function') {
    ensure((stat.mode & 0o077) === 0, 'pasted image file must be private (0600)');
  }
  ensure(isSafePastedImagePath(filePath, resolvedDir), 'materialized image path must stay inside private temp dir');

  await prunePastedImages(resolvedDir, { keepFileName: fileName });
  return { path: filePath, mimeType: decoded.mimeType, bytes: decoded.bytes.length };
}

/** One styled cell as the view receives it. Omitted fields mean "the default". */
interface CellPayload {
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
interface RowPayload { wrapped: boolean; cells: CellPayload[] }

export class TerminalSession extends Abject {
  private proc?: PtyProcess;
  private term?: GhosttyTerminal;
  private pty?: PtyModule;

  private cols: number;
  private rows: number;
  private title = '';
  private seq = 0;

  private outputChars = 0;
  private retained = '';
  private screenError?: string;
  private bracketedPasteMode = false;
  private modeScanTail = '';
  private pastedImageCount = 0;
  private lastPastedImagePath?: string;

  private stopping = false;
  private closed = false;
  private exitCode?: number;
  private exitSignal?: number;
  /** The screen as text, kept until output, a resize or a scroll changes it. */
  private textCache?: { outputChars: number; lines: string[]; wrapped: boolean[] };
  private sessionStartedAt = Date.now();
  private lastDataAt = 0;

  private static readonly MAX_CONSECUTIVE_RECOVERIES = 3;
  private ghosttyModule?: typeof import('@slopus/ghostty-wasm/node');
  private recoveryPromise?: Promise<boolean>;
  private pendingRecoveryChunks: string[] = [];
  private pendingRecoveryChars = 0;
  private consecutiveRecoveries = 0;
  private termCols = 0;
  private termRows = 0;
  private revisionOffset = 0;
  private lastRevision = 0;

  private outputTimer?: ReturnType<typeof setTimeout>;
  private killTimer?: ReturnType<typeof setTimeout>;
  private resolveCompletion!: () => void;
  private completion = new Promise<void>(resolve => { this.resolveCompletion = resolve; });

  constructor(private readonly spec: TerminalSessionSpec) {
    contractRequire(typeof spec.command === 'string' && spec.command.length > 0, 'a terminal session needs a program to run');
    contractRequire(typeof spec.cwd === 'string' && spec.cwd.length > 0, 'a terminal session needs a working directory');
    contractRequire(Number.isInteger(spec.cols) && spec.cols > 1, 'a terminal session needs at least two columns');
    contractRequire(Number.isInteger(spec.rows) && spec.rows > 1, 'a terminal session needs at least two rows');
    contractRequire(spec.cols * spec.rows <= MAX_SCREEN_CELLS, `a terminal session's screen holds at most ${MAX_SCREEN_CELLS} cells`);
    super({
      manifest: {
        name: 'TerminalSession',
        version: '1.0.0',
        description: 'One approved interactive shell in a pseudo-terminal. Read its screen, type into it, resize it, or close it through messages.',
        interface: {
          id: TERMINAL_SESSION_INTERFACE,
          name: 'TerminalSession',
          description: 'Owner- and supervisor-only control of one shell session',
          methods: [
            { name: 'status', description: 'Session state, size, title, pid and retained output size', parameters: [], returns: { kind: 'object', properties: {} } },
            { name: 'screen', description: 'The visible screen as styled rows with a cursor, palette and default colours', parameters: [{ name: 'sinceSeq', type: { kind: 'primitive', primitive: 'number' }, description: 'Only answer when the revision is newer than this', optional: true }], returns: { kind: 'object', properties: {} } },
            { name: 'text', description: 'The visible screen as plain text lines', parameters: [], returns: { kind: 'object', properties: {} } },
            { name: 'read', description: 'For a program driving the session: every visible row as text, which rows the terminal soft-wrapped onto the next, how long the program has been quiet, and whether it has exited', parameters: [], returns: { kind: 'object', properties: {} } },
            { name: 'write', description: 'Send keyboard input exactly as typed (an escape-sequence string)', parameters: [{ name: 'text', type: { kind: 'primitive', primitive: 'string' }, description: 'Bytes to type' }], returns: { kind: 'object', properties: {} } },
            { name: 'paste', description: 'Paste text, bracketed when the program asked for it', parameters: [{ name: 'text', type: { kind: 'primitive', primitive: 'string' }, description: 'Text to paste' }], returns: { kind: 'object', properties: {} } },
            { name: 'pasteImage', description: 'Save a pasted clipboard image to a private temporary file and paste its absolute path into the terminal, bracketed when the program asked for it', parameters: [{ name: 'image', type: { kind: 'primitive', primitive: 'string' }, description: 'Base64 image data URL (data:image/<type>;base64,...)' }, { name: 'name', type: { kind: 'primitive', primitive: 'string' }, description: 'Optional original filename hint', optional: true }, { name: 'mimeType', type: { kind: 'primitive', primitive: 'string' }, description: 'Optional MIME type; must match the data URL MIME type when provided', optional: true }], returns: { kind: 'object', properties: {} } },
            { name: 'resize', description: 'Resize the pty and the screen together (cols/rows come from the view\u2019s cell metrics)', parameters: [{ name: 'cols', type: { kind: 'primitive', primitive: 'number' }, description: 'Columns' }, { name: 'rows', type: { kind: 'primitive', primitive: 'number' }, description: 'Rows' }], returns: { kind: 'object', properties: {} } },
            { name: 'scroll', description: 'Scroll the viewport by a number of rows (negative scrolls up)', parameters: [{ name: 'delta', type: { kind: 'primitive', primitive: 'number' }, description: 'Rows to scroll' }], returns: { kind: 'object', properties: {} } },
            { name: 'readOutput', description: 'Read recently retained raw output using character offset and length (maximum 64 Ki characters)', parameters: [{ name: 'offset', type: { kind: 'primitive', primitive: 'number' }, description: 'Character offset into the retained tail', optional: true }, { name: 'length', type: { kind: 'primitive', primitive: 'number' }, description: 'Character count', optional: true }], returns: { kind: 'object', properties: {} } },
            { name: 'close', description: 'Terminate the shell and release the pty; safe to repeat', parameters: [], returns: { kind: 'object', properties: {} } },
            { name: 'wait', description: 'Wait until the shell exits', parameters: [], returns: { kind: 'object', properties: {} } },
          ],
        },
        tags: ['capability', 'terminal'],
      },
    });
    this.cols = spec.cols;
    this.rows = spec.rows;
    this.setupHandlers();
  }

  private setupHandlers(): void {
    this.on('status', (msg: AbjectMessage) => { this.authorize(msg); return this.sessionStatus(); });
    this.on('screen', async (msg: AbjectMessage) => {
      this.authorize(msg);
      const { sinceSeq } = msg.payload as { sinceSeq?: number };
      const screen = await this.screenPayload();
      if (typeof sinceSeq === 'number' && sinceSeq >= this.seq) return { ...screen, unchanged: true };
      return screen;
    });
    this.on('text', async (msg: AbjectMessage) => { this.authorize(msg); return { lines: await this.plainLines() }; });
    this.on('read', async (msg: AbjectMessage) => {
      this.authorize(msg);
      const { lines, wrapped } = await this.screenText();
      return {
        lines, wrapped,
        idleMs: this.lastDataAt > 0 ? Date.now() - this.lastDataAt : 0,
        exited: this.closed,
        // The emulator failed: what is on the screen can no longer be trusted.
        ...(this.screenError ? { screenError: this.screenError } : {}),
        ...(this.exitCode !== undefined ? { exitCode: this.exitCode } : {}),
        ...(this.exitSignal ? { signal: this.exitSignal } : {}),
      };
    });
    this.on('write', (msg: AbjectMessage) => {
      this.authorize(msg);
      const { text } = msg.payload as { text?: string };
      if (typeof text !== 'string' || text.length === 0) return { success: false, error: 'nothing to type' };
      if (this.closed || !this.proc) return { success: false, error: 'the shell has exited' };
      try { this.proc.write(text); } catch (err) { return { success: false, error: message(err) }; }
      return { success: true };
    });
    this.on('paste', (msg: AbjectMessage) => {
      this.authorize(msg);
      const { text } = msg.payload as { text?: string };
      if (typeof text !== 'string' || text.length === 0) return { success: false, error: 'nothing to paste' };
      if (this.closed || !this.proc) return { success: false, error: 'the shell has exited' };
      // A program that asked for bracketed paste (DEC mode 2004) gets it, so a
      // paste cannot be mistaken for typed keys by an editor or a shell prompt.
      const payload = formatTerminalPaste(text, this.bracketedPasteMode);
      try { this.proc.write(payload); } catch (err) { return { success: false, error: message(err) }; }
      return { success: true, bracketed: this.bracketedPasteMode };
    });
    this.on('pasteImage', async (msg: AbjectMessage) => {
      this.authorize(msg);
      const payload = (msg.payload ?? {}) as PasteImagePayload;
      return this.pasteImage(payload);
    });
    this.on('resize', async (msg: AbjectMessage) => {
      this.authorize(msg);
      const { cols, rows } = msg.payload as { cols?: number; rows?: number };
      await this.applyResize(cols, rows);
      return { success: true, cols: this.cols, rows: this.rows };
    });
    this.on('scroll', async (msg: AbjectMessage) => {
      this.authorize(msg);
      const { delta } = msg.payload as { delta?: number };
      const rows = Math.trunc(delta ?? 0);
      if (this.recoveryPromise) await this.recoveryPromise;
      if (!this.term || this.screenError) {
        return { success: false, scrolled: 0, cursor: null, ...(this.screenError ? { screenError: this.screenError } : {}) };
      }
      try {
        if (rows !== 0) { this.term.scrollBy(rows); this.textCache = undefined; }
        const cursor = this.term.snapshot().cursor ?? null;
        this.consecutiveRecoveries = 0;
        return { success: true, scrolled: rows, cursor };
      } catch (err) {
        const recovered = await this.recoverScreen(err, { countTowardsLimit: true, nudgePty: true });
        if (recovered && this.term && !this.screenError) {
          try {
            const cursor = this.term.snapshot().cursor ?? null;
            return { success: true, scrolled: 0, cursor };
          } catch (retryErr) {
            this.latchScreenError(message(retryErr));
          }
        }
        return { success: false, scrolled: 0, cursor: null, screenError: this.screenError ?? message(err) };
      }
    });
    this.on('readOutput', (msg: AbjectMessage) => {
      this.authorize(msg);
      const p = msg.payload as { offset?: number; length?: number };
      const offset = Math.max(0, Math.floor(p.offset ?? 0));
      const length = Math.max(1, Math.min(MAX_READ_CHARS, Math.floor(p.length ?? 8192)));
      const text = this.retained.slice(offset, offset + length);
      return { text, offset, nextOffset: offset + text.length, retainedChars: this.retained.length, totalChars: this.outputChars };
    });
    this.on('close', async (msg: AbjectMessage) => { this.authorize(msg); await this.close(); return this.sessionStatus(); });
    this.on('wait', async (msg: AbjectMessage) => { this.authorize(msg); await this.completion; return this.sessionStatus(); });
  }

  /**
   * Only the object that opened this session and the Terminal capability that
   * approved it may touch it. Same rule as RunningProcess: ownership is the
   * authorisation, and a name in a payload proves nothing.
   */
  private authorize(msg: AbjectMessage): void {
    if (msg.routing.from !== this.spec.owner && msg.routing.from !== this.spec.supervisor) {
      throw new Error('Terminal session belongs to another caller');
    }
  }

  protected override async onInit(): Promise<void> {
    const ptyImport = await import('@lydell/node-pty');
    this.pty = ((ptyImport as unknown as { default?: unknown }).default ?? ptyImport) as PtyModule;
    if (!this.pty?.spawn) throw new Error('@lydell/node-pty does not expose spawn()');

    this.term = await this.createScreen(this.cols, this.rows);
    this.termCols = this.cols;
    this.termRows = this.rows;

    const inherited: NodeJS.ProcessEnv = { ...process.env };
    const drop = this.spec.dropEnvPrefixes ?? [];
    if (drop.length > 0) {
      for (const key of Object.keys(inherited)) if (drop.some(prefix => key.startsWith(prefix))) delete inherited[key];
    }
    const proc = this.pty.spawn(this.spec.command, this.spec.args ?? [], {
      name: 'xterm-256color',
      cols: this.cols,
      rows: this.rows,
      cwd: this.spec.cwd,
      env: { ...inherited, ...this.spec.env, TERM: 'xterm-256color' },
    });
    this.proc = proc;
    // A pty child leads its own session, so the whole group is signalled at shutdown.
    trackChild(proc.pid, this.spec.label ?? `terminal: ${this.spec.command}`, { group: true });
    this.lastDataAt = Date.now();

    proc.onData(data => {
      this.lastDataAt = Date.now();
      this.retain(data);
      const modeUpdate = scanBracketedPasteMode(data, {
        enabled: this.bracketedPasteMode,
        tail: this.modeScanTail,
      });
      this.bracketedPasteMode = modeUpdate.enabled;
      this.modeScanTail = modeUpdate.tail;
      // Buffer output while a trapped emulator is being replaced, and trigger
      // recovery if ghostty-wasm traps during a write.
      if (this.recoveryPromise) {
        this.bufferDuringRecovery(data);
      } else if (!this.screenError && this.term) {
        try {
          this.term.write(data);
        } catch (err) {
          void this.recoverScreen(err, { countTowardsLimit: true, nudgePty: true });
        }
      }
      this.scheduleOutputEvent();
    });
    proc.onExit(event => {
      this.exitCode = event.exitCode;
      this.exitSignal = event.signal;
      this.closed = true;
      if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = undefined; }
      untrackIfGone(proc.pid);
      this.changed('exit', this.sessionStatus());
      this.resolveCompletion();
      this.checkInvariants();
    });
  }

  private scheduleOutputEvent(): void {
    if (this.outputTimer) return;
    this.outputTimer = setTimeout(() => {
      this.outputTimer = undefined;
      this.changed('output', { sessionId: this.id, seq: this.seq, cols: this.cols, rows: this.rows });
    }, OUTPUT_EVENT_MS);
    this.outputTimer.unref?.();
  }

  private retain(data: string): void {
    this.outputChars += data.length;
    this.retained += data;
    if (this.retained.length > MAX_RETAINED_CHARS) {
      this.retained = this.retained.slice(this.retained.length - MAX_RETAINED_CHARS);
    }
  }

  private async createScreen(cols: number, rows: number): Promise<Awaited<ReturnType<typeof import('@slopus/ghostty-wasm/node')['createGhosttyTerminal']>>> {
    if (!this.ghosttyModule) {
      this.ghosttyModule = await import('@slopus/ghostty-wasm/node');
    }
    const term = await this.ghosttyModule.createGhosttyTerminal({
      cols,
      rows,
      maxScrollback: this.spec.maxScrollback ?? DEFAULT_SCROLLBACK,
    });
    // The emulator answers terminal queries (device attributes, cursor reports).
    // Those go back to the program - except anything about the clipboard, which
    // this session must never answer for the person on its own.
    term.onPtyWrite(bytes => {
      if (this.term !== term) return;
      const reply = Buffer.from(bytes).toString('utf8');
      if (reply.length === 0 || reply.includes('\x1b]52')) return;
      try { this.proc?.write(reply); } catch { /* the shell is gone */ }
    });
    return term;
  }

  private bufferDuringRecovery(data: string): void {
    if (data.length === 0) return;
    if (data.length >= MAX_RETAINED_CHARS) {
      const tail = data.slice(data.length - MAX_RETAINED_CHARS);
      this.pendingRecoveryChunks = [tail];
      this.pendingRecoveryChars = tail.length;
      return;
    }
    this.pendingRecoveryChunks.push(data);
    this.pendingRecoveryChars += data.length;
    while (this.pendingRecoveryChars > MAX_RETAINED_CHARS && this.pendingRecoveryChunks.length > 1) {
      const dropped = this.pendingRecoveryChunks.shift()!;
      this.pendingRecoveryChars -= dropped.length;
    }
  }

  private latchScreenError(errMsg: string): void {
    this.screenError = errMsg;
    this.disposeScreen();
    this.textCache = undefined;
    this.pendingRecoveryChunks = [];
    this.pendingRecoveryChars = 0;
    if (!this.stopping && !this.closed) this.scheduleOutputEvent();
  }

  private nudgePtyRedraw(): void {
    if (!this.proc || this.closed || this.stopping) return;
    // Bouncing the PTY winsize triggers TIOCSWINSZ -> SIGWINCH on the PTY's
    // actual foreground process group (e.g. codex inside a shell), while
    // restoring the real dimensions immediately so TIOCGWINSZ reads (cols, rows).
    const bounceCols = this.cols > 2 ? this.cols - 1 : this.cols + 1;
    try {
      this.proc.resize(bounceCols, this.rows);
      this.proc.resize(this.cols, this.rows);
      return;
    } catch { /* fall through */ }
    if (this.proc.pid) {
      try { process.kill(-this.proc.pid, 'SIGWINCH'); return; } catch { /* fall through */ }
      try { process.kill(this.proc.pid, 'SIGWINCH'); } catch { /* exiting */ }
    }
  }

  private async recoverScreen(
    err: unknown,
    options: { countTowardsLimit?: boolean; nudgePty?: boolean } = {},
  ): Promise<boolean> {
    const errMsg = message(err);
    if (this.recoveryPromise) return this.recoveryPromise;
    if (this.stopping || this.closed) {
      this.latchScreenError(errMsg);
      return false;
    }
    const countTowardsLimit = options.countTowardsLimit ?? true;
    if (countTowardsLimit && this.consecutiveRecoveries >= TerminalSession.MAX_CONSECUTIVE_RECOVERIES) {
      this.latchScreenError(errMsg);
      return false;
    }
    if (countTowardsLimit) this.consecutiveRecoveries += 1;

    // Release the trapped WASM instance immediately so no caller touches it again.
    this.disposeScreen();
    this.textCache = undefined;
    this.revisionOffset = this.lastRevision + 1;

    const task = (async (): Promise<boolean> => {
      try {
        while (!this.stopping && !this.closed) {
          const targetCols = this.cols;
          const targetRows = this.rows;
          const nextTerm = await this.createScreen(targetCols, targetRows);
          if (this.cols !== targetCols || this.rows !== targetRows) {
            try { nextTerm.dispose(); } catch { /* ignore */ }
            continue;
          }
          if (this.stopping || this.closed) {
            try { nextTerm.dispose(); } catch { /* ignore */ }
            return false;
          }
          this.term = nextTerm;
          this.termCols = targetCols;
          this.termRows = targetRows;
          this.screenError = undefined;
          this.textCache = undefined;

          const buffered = this.pendingRecoveryChunks;
          this.pendingRecoveryChunks = [];
          this.pendingRecoveryChars = 0;
          for (const chunk of buffered) {
            try {
              this.term.write(chunk);
            } catch (writeErr) {
              this.latchScreenError(message(writeErr));
              return false;
            }
          }

          if (options.nudgePty) this.nudgePtyRedraw();
          this.scheduleOutputEvent();
          this.checkInvariants();
          return true;
        }
        return false;
      } catch (recoveryErr) {
        this.latchScreenError(message(recoveryErr) || errMsg);
        return false;
      } finally {
        this.recoveryPromise = undefined;
      }
    })();

    this.recoveryPromise = task;
    return task;
  }

  private async applyResize(cols?: number, rows?: number): Promise<void> {
    const rawCols = typeof cols === 'number' && Number.isFinite(cols) ? Math.trunc(cols) : this.cols;
    const rawRows = typeof rows === 'number' && Number.isFinite(rows) ? Math.trunc(rows) : this.rows;
    const nextCols = Math.max(2, Math.min(MAX_COLS, rawCols));
    const nextRows = Math.max(2, Math.min(MAX_ROWS, Math.floor(MAX_SCREEN_CELLS / nextCols), rawRows));
    if (nextCols === this.cols && nextRows === this.rows) return;
    this.cols = nextCols;
    this.rows = nextRows;
    this.textCache = undefined;
    if (this.recoveryPromise) await this.recoveryPromise;
    if (this.term && !this.screenError && (this.termCols !== this.cols || this.termRows !== this.rows)) {
      const targetCols = this.cols;
      const targetRows = this.rows;
      try {
        this.term.resize(targetCols, targetRows);
        // Probe snapshot() immediately: @slopus/ghostty-wasm can leave WASM
        // memory corrupted after resize() and trap only on the next snapshot().
        this.term.snapshot();
        this.termCols = targetCols;
        this.termRows = targetRows;
        this.consecutiveRecoveries = 0;
      } catch (err) {
        // @slopus/ghostty-wasm can trap with WebAssembly.RuntimeError (unreachable
        // or memory access out of bounds) during resize reflow or snapshot.
        // Recreate a fresh emulator instance at the new size before resizing the
        // PTY so the program's SIGWINCH redraw lands cleanly.
        await this.recoverScreen(err, { countTowardsLimit: false, nudgePty: false });
      }
    }
    try { this.proc?.resize(this.cols, this.rows); } catch { /* exiting */ }
    this.checkInvariants();
    this.changed('resize', { sessionId: this.id, cols: this.cols, rows: this.rows });
  }

  private async pasteImage(payload: PasteImagePayload): Promise<PasteImageResult> {
    contractRequire(!this.closed && this.proc !== undefined, 'cannot paste image into a closed terminal session');
    const decoded = decodePastedImage(payload);
    const materialized = await materializePastedImage(decoded, payload.name);
    if (this.closed || !this.proc) {
      await fs.unlink(materialized.path).catch(() => { /* best effort cleanup for undelivered paste */ });
      contractRequire(false, 'cannot paste image into a closed terminal session');
    }
    const bracketed = this.bracketedPasteMode;
    const ptyInput = formatTerminalPaste(materialized.path, bracketed);
    try {
      this.proc.write(ptyInput);
    } catch (err) {
      return { success: false, path: materialized.path, error: message(err) };
    }
    this.pastedImageCount += 1;
    this.lastPastedImagePath = materialized.path;
    this.checkInvariants();
    ensure(isSafePastedImagePath(materialized.path), 'delivered image path must remain a safe private temp file');
    return {
      success: true,
      path: materialized.path,
      mimeType: materialized.mimeType,
      bytes: materialized.bytes,
      bracketed,
    };
  }

  private sessionStatus(): Record<string, unknown> {
    return {
      sessionId: this.id,
      taskId: this.spec.taskId,
      state: this.closed ? 'exited' : this.stopping ? 'stopping' : 'running',
      pid: this.proc?.pid,
      cwd: this.spec.cwd,
      cols: this.cols,
      rows: this.rows,
      title: this.title,
      exitCode: this.exitCode,
      elapsedMs: Date.now() - this.sessionStartedAt,
      idleMs: this.lastDataAt > 0 ? Date.now() - this.lastDataAt : undefined,
      outputChars: this.outputChars,
      retainedChars: this.retained.length,
      bracketedPasteMode: this.bracketedPasteMode,
      pastedImageCount: this.pastedImageCount,
      screenError: this.screenError,
    };
  }

  /** The visible screen, in the form the view paints: styled cells, a cursor, a palette. */
  private async screenPayload(): Promise<Record<string, unknown>> {
    if (this.recoveryPromise) await this.recoveryPromise;
    this.seq += 1;
    if (!this.term || this.screenError) {
      return {
        sessionId: this.id,
        seq: this.seq,
        ...(this.screenError ? { revision: -1 } : {}),
        cols: this.cols,
        rows: this.rows,
        ready: false,
        screenError: this.screenError,
        exitCode: this.exitCode,
      };
    }
    let snapshot;
    try {
      snapshot = this.term.snapshot();
      this.consecutiveRecoveries = 0;
    } catch (err) {
      const recovered = await this.recoverScreen(err, { countTowardsLimit: true, nudgePty: true });
      if (recovered && this.term && !this.screenError) {
        try {
          snapshot = this.term.snapshot();
        } catch (retryErr) {
          this.latchScreenError(message(retryErr));
        }
      }
      if (!snapshot) {
        return {
          sessionId: this.id,
          seq: this.seq,
          revision: -1,
          cols: this.cols,
          rows: this.rows,
          ready: false,
          screenError: this.screenError ?? message(err),
          exitCode: this.exitCode,
        };
      }
    }
    const revision = this.revisionOffset + snapshot.outputRevision;
    if (revision > this.lastRevision) this.lastRevision = revision;
    this.title = snapshot.title;
    const palette = snapshot.palette;
    const rows: RowPayload[] = snapshot.rows.map(row => this.rowPayload(row, palette));
    return {
      sessionId: this.id,
      seq: this.seq,
      revision,
      ready: true,
      cols: snapshot.cols,
      rows: rows.length,
      title: snapshot.title,
      rowsData: undefined,
      screen: rows,
      totalRows: snapshot.totalRows,
      startRow: snapshot.startRow,
      visibleRows: snapshot.visibleRows,
      synchronizedOutputActive: snapshot.synchronizedOutputActive,
      cursor: snapshot.cursor ? { x: snapshot.cursor.x, y: snapshot.cursor.y, visible: snapshot.cursor.visible, shape: snapshot.cursor.shape, blinking: snapshot.cursor.blinking } : null,
      foreground: this.css(snapshot.defaultForeground, palette),
      background: this.css(snapshot.defaultBackground, palette),
      cursorColor: this.css(snapshot.cursorColor, palette),
      palette: palette.map(color => this.css(color, palette) ?? '#000000'),
      exitCode: this.exitCode,
    };
  }

  private rowPayload(row: GhosttyRow, palette: readonly GhosttyColor[]): RowPayload {
    // The emulator lists only the cells a program wrote, each with its
    // column. A program that moves the cursor over a gap instead of printing
    // spaces (most full-screen UIs do) leaves that gap out, so it is filled
    // here: the receiver lays cells out one after another.
    const cells: CellPayload[] = [];
    let column = 0;
    for (const cell of row.cells) {
      for (; column < cell.x; column++) cells.push({ text: ' ', width: 1 });
      const cellPayload = this.cellPayload(cell.text, cell.width, cell.style, cell.hyperlink, palette);
      cells.push(cellPayload);
      column = cell.x + cell.width;
    }
    // Trailing default-styled spaces carry no information; dropping them keeps
    // a full-screen repaint small without shifting any earlier cell.
    while (cells.length > 0) {
      const last = cells[cells.length - 1];
      if (last.text === ' ' && Object.keys(last).length === 2) cells.pop();
      else break;
    }
    return { wrapped: row.wrapped, cells };
  }

  private cellPayload(text: string, width: 1 | 2, style: GhosttyStyle, hyperlink: string | null, palette: readonly GhosttyColor[]): CellPayload {
    const payload: CellPayload = { text, width };
    const fg = this.css(style.foreground, palette);
    const bg = this.css(style.background, palette);
    const ulColor = this.css(style.underlineColor, palette);
    if (fg !== undefined) payload.fg = fg;
    if (bg !== undefined) payload.bg = bg;
    if (ulColor !== undefined) payload.ulColor = ulColor;
    if (style.bold) payload.bold = true;
    if (style.italic) payload.italic = true;
    if (style.dim) payload.dim = true;
    if (style.inverse) payload.inverse = true;
    if (style.invisible) payload.hidden = true;
    if (style.strikethrough) payload.strike = true;
    if (style.underline !== 'none') payload.underline = style.underline;
    if (hyperlink) payload.link = hyperlink;
    return payload;
  }

  /** A libghostty colour as a CSS string, resolving palette indices through the snapshot palette. */
  private css(color: GhosttyColor | null | undefined, palette: readonly GhosttyColor[], depth = 4): string | undefined {
    if (!color) return undefined;
    if (color.kind === 'rgb') return rgbCss(color.red, color.green, color.blue);
    if (depth <= 0) return undefined;
    const entry = palette[color.index];
    return entry ? this.css(entry, palette, depth - 1) : undefined;
  }

  /**
   * Every visible row as text, with the rows the terminal soft-wrapped onto
   * the next. A wrapped row keeps its trailing spaces (they belong to the
   * line it is part of); any other row loses them. Read from the emulator
   * only when something changed: a program polling a large screen for a
   * reply asks many times between outputs.
   */
  private async screenText(): Promise<{ lines: string[]; wrapped: boolean[] }> {
    if (this.recoveryPromise) await this.recoveryPromise;
    if (!this.term) return { lines: [], wrapped: [] };
    if (this.textCache?.outputChars === this.outputChars) return this.textCache;
    // An emulator that failed unrecoverably stays failed; do not ask it again.
    if (this.screenError) return this.textCache ?? { lines: [], wrapped: [] };
    let snapshot;
    try {
      snapshot = this.term.snapshot();
      this.consecutiveRecoveries = 0;
    } catch (err) {
      const recovered = await this.recoverScreen(err, { countTowardsLimit: true, nudgePty: true });
      if (recovered && this.term && !this.screenError) {
        try {
          snapshot = this.term.snapshot();
        } catch (retryErr) {
          this.latchScreenError(message(retryErr));
        }
      }
      if (!snapshot) return this.textCache ?? { lines: [], wrapped: [] };
    }
    const lines: string[] = [];
    const wrapped: boolean[] = [];
    for (const row of snapshot.rows) {
      // Cells carry their column, and the ones a program skipped with a
      // cursor move are not listed: put the spaces back.
      let text = '';
      let column = 0;
      for (const cell of row.cells) {
        if (cell.x > column) text += ' '.repeat(cell.x - column);
        text += cell.text;
        column = cell.x + cell.width;
      }
      lines.push(row.wrapped ? text : text.replace(/\s+$/, ''));
      wrapped.push(row.wrapped);
    }
    this.textCache = { outputChars: this.outputChars, lines, wrapped };
    return this.textCache;
  }

  /** The visible screen as plain lines, for a caller that wants text rather than cells. */
  private async plainLines(): Promise<string[]> {
    const lines = (await this.screenText()).lines.map(line => line.replace(/\s+$/, ''));
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines;
  }

  /** Terminate the shell and release the screen. Safe to call more than once. */
  async close(): Promise<void> {
    if (this.stopping) { await this.completion; return; }
    if (this.closed) { this.disposeScreen(); return; }
    this.stopping = true;
    try { this.proc?.kill(); } catch { /* already gone */ }
    // A shell that ignores the hangup gets a hard signal after a grace period.
    this.killTimer = setTimeout(() => {
      if (!this.proc?.pid) return;
      try { process.kill(-this.proc.pid, 'SIGKILL'); } catch { /* already gone */ }
    }, 2000);
    this.killTimer.unref?.();
    await this.completion;
    this.disposeScreen();
  }

  private disposeScreen(): void {
    try { this.term?.dispose(); } catch { /* nothing to release */ }
    this.term = undefined;
    this.termCols = 0;
    this.termRows = 0;
  }

  protected override async onStop(): Promise<void> {
    if (this.outputTimer) { clearTimeout(this.outputTimer); this.outputTimer = undefined; }
    if (!this.closed) {
      this.stopping = true;
      try { this.proc?.kill(); } catch { /* already gone */ }
      await this.completion;
    }
    if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = undefined; }
    untrackIfGone(this.proc?.pid);
    this.disposeScreen();
    this.resolveCompletion();
  }

  protected override checkInvariants(): void {
    super.checkInvariants();
    invariant(this.cols > 1 && this.rows > 1, 'a session always has a usable size');
    invariant(this.retained.length <= MAX_RETAINED_CHARS, 'retained output stays bounded');
    invariant(this.modeScanTail.length <= MAX_MODE_SCAN_TAIL, 'DEC private mode scan buffer stays bounded');
    invariant(typeof this.bracketedPasteMode === 'boolean', 'bracketedPasteMode must be boolean');
    invariant(this.pastedImageCount >= 0, 'pastedImageCount must be non-negative');
    invariant(this.pendingRecoveryChars <= MAX_RETAINED_CHARS, 'pending recovery buffer stays bounded');
    invariant(this.consecutiveRecoveries >= 0, 'consecutiveRecoveries must be non-negative');
    if (this.lastPastedImagePath !== undefined) {
      invariant(isSafePastedImagePath(this.lastPastedImagePath), 'lastPastedImagePath must be a safe private temp file path');
    }
  }
}

function rgbCss(red: number, green: number, blue: number): string {
  const channel = (value: number) => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0');
  return `#${channel(red)}${channel(green)}${channel(blue)}`;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
