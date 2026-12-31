/**
 * One truncation contract for every capability that hands bulk text back to an
 * agent.
 *
 * Two independent limits, whichever is hit first wins: a line count and a byte
 * count. A file read truncates from the HEAD (you want the top of the file and
 * a way to continue); a command's output truncates from the TAIL (the error is
 * at the end). Neither ever returns a partial line, except where a single line
 * is itself larger than the whole byte budget.
 *
 * Callers that genuinely need everything pass `maxLines: 0` / `maxBytes: 0`,
 * which disables that limit. Anything oversized should ride back through the
 * agent runtime's payload handle (see `bulkAwareResult` in agent-abject.ts) so
 * the agent can grep it rather than re-read it.
 */

import { require as contractRequire, ensure, invariant } from './contracts.js';

/** Line budget: enough to read a whole ordinary source file in one call. */
export const DEFAULT_MAX_LINES = 2000;
/** Byte budget: roughly 12k tokens of source, which is a fair single bite. */
export const DEFAULT_MAX_BYTES = 50 * 1024;
/** In-memory head+tail buffer budget per stream: 4 MiB (2 MiB head + 2 MiB tail). */
export const DEFAULT_HEAD_TAIL_BUFFER_BYTES = 4 * 1024 * 1024;
/** Default character budget for middle-truncated command output (20K head + 20K tail). */
export const DEFAULT_MIDDLE_TRUNCATE_CHARS = 40_000;

export interface TruncationOptions {
  /** Maximum lines to return; 0 disables the line limit. */
  maxLines?: number;
  /** Maximum bytes to return; 0 disables the byte limit. */
  maxBytes?: number;
}

export interface TruncationResult {
  /** The kept text. */
  content: string;
  /** Whether anything was dropped. */
  truncated: boolean;
  /** Which budget ran out first. */
  truncatedBy: 'lines' | 'bytes' | null;
  /** Lines in the original text. */
  totalLines: number;
  /** Bytes in the original text. */
  totalBytes: number;
  /** Lines in `content`. */
  outputLines: number;
  /**
   * Set when the very first kept line alone blows the byte budget, so the
   * caller can say "use a different tool" instead of returning half a line.
   */
  firstLineExceedsLimit: boolean;
}

/** Human-readable byte size, for notices the agent reads. */
export function formatSize(bytes: number): string {
  contractRequire(Number.isFinite(bytes) && bytes >= 0, 'bytes must be a non-negative number');
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** Split into lines without inventing a trailing empty one. */
function splitLines(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split('\n');
  if (content.endsWith('\n')) lines.pop();
  return lines;
}

function byteLen(s: string): number {
  return Buffer.byteLength(s, 'utf-8');
}

function resolveLimits(opts?: TruncationOptions): { maxLines: number; maxBytes: number } {
  const maxLines = opts?.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_BYTES;
  contractRequire(maxLines >= 0, 'maxLines must be non-negative (0 disables the limit)');
  contractRequire(maxBytes >= 0, 'maxBytes must be non-negative (0 disables the limit)');
  return { maxLines, maxBytes };
}

function baseResult(content: string, lines: string[]): TruncationResult {
  return {
    content,
    truncated: false,
    truncatedBy: null,
    totalLines: lines.length,
    totalBytes: byteLen(content),
    outputLines: lines.length,
    firstLineExceedsLimit: false,
  };
}

/** Keep the beginning. Used for file reads, where you continue with an offset. */
export function truncateHead(content: string, opts?: TruncationOptions): TruncationResult {
  contractRequire(typeof content === 'string', 'content must be a string');
  const { maxLines, maxBytes } = resolveLimits(opts);
  const lines = splitLines(content);
  const result = baseResult(content, lines);

  if (lines.length === 0) return result;

  const kept: string[] = [];
  let bytes = 0;
  let truncatedBy: 'lines' | 'bytes' | null = null;

  for (const line of lines) {
    if (maxLines > 0 && kept.length >= maxLines) { truncatedBy = 'lines'; break; }
    // +1 for the newline that will rejoin this line to the previous one.
    const cost = byteLen(line) + (kept.length > 0 ? 1 : 0);
    if (maxBytes > 0 && bytes + cost > maxBytes) {
      truncatedBy = 'bytes';
      if (kept.length === 0) result.firstLineExceedsLimit = true;
      break;
    }
    kept.push(line);
    bytes += cost;
  }

  if (truncatedBy === null) return result;

  result.content = kept.join('\n');
  result.truncated = true;
  result.truncatedBy = truncatedBy;
  result.outputLines = kept.length;
  ensure(result.outputLines <= lines.length, 'truncation cannot invent lines');
  return result;
}

/** Keep the end. Used for command output, where the failure is at the bottom. */
export function truncateTail(content: string, opts?: TruncationOptions): TruncationResult {
  contractRequire(typeof content === 'string', 'content must be a string');
  const { maxLines, maxBytes } = resolveLimits(opts);
  const lines = splitLines(content);
  const result = baseResult(content, lines);

  if (lines.length === 0) return result;

  const kept: string[] = [];
  let bytes = 0;
  let truncatedBy: 'lines' | 'bytes' | null = null;

  for (let i = lines.length - 1; i >= 0; i--) {
    if (maxLines > 0 && kept.length >= maxLines) { truncatedBy = 'lines'; break; }
    const cost = byteLen(lines[i]) + (kept.length > 0 ? 1 : 0);
    if (maxBytes > 0 && bytes + cost > maxBytes) {
      truncatedBy = 'bytes';
      if (kept.length === 0) result.firstLineExceedsLimit = true;
      break;
    }
    kept.push(lines[i]);
    bytes += cost;
  }

  if (truncatedBy === null) return result;

  kept.reverse();
  result.content = kept.join('\n');
  result.truncated = true;
  result.truncatedBy = truncatedBy;
  result.outputLines = kept.length;
  return result;
}

/**
 * The notice that turns a truncated read into an actionable one: it says where
 * the window sits and exactly what to pass to continue. Without this an agent
 * either assumes it saw the whole file or re-reads it from the top.
 */
export function continuationNotice(
  t: TruncationResult,
  startLine: number,
  totalLines: number,
): string {
  const endLine = startLine + t.outputLines - 1;
  const nextOffset = endLine + 1;
  const why = t.truncatedBy === 'bytes' ? ` (${formatSize(DEFAULT_MAX_BYTES)} limit)` : '';
  return `\n\n[Showing lines ${startLine}-${endLine} of ${totalLines}${why}. Use offset=${nextOffset} to continue.]`;
}

/** The tail-truncation equivalent: what was dropped off the front. */
export function droppedNotice(t: TruncationResult): string {
  if (!t.truncated) return '';
  const droppedLines = t.totalLines - t.outputLines;
  return `\n[... ${droppedLines} earlier line${droppedLines === 1 ? '' : 's'} dropped; ` +
    `showing the last ${t.outputLines} of ${t.totalLines} lines, ${formatSize(t.totalBytes)} total]\n`;
}

export interface HeadTailBufferStats {
  maxBytes: number;
  totalBytes: number;
  keptBytes: number;
  headBytes: number;
  tailBytes: number;
  droppedBytes: number;
  droppedLines: number;
  truncated: boolean;
}

function countNewlines(buf: Buffer, start = 0, end = buf.length): number {
  let count = 0;
  for (let i = start; i < end; i++) {
    if (buf[i] === 0x0a) count++;
  }
  return count;
}

/** Trim an incomplete trailing multi-byte UTF-8 sequence at the end of a head slice. */
function trimIncompleteUtf8End(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  const minIdx = Math.max(0, buf.length - 4);
  while (i > minIdx && (buf[i] & 0xc0) === 0x80) {
    i--;
  }
  const lead = buf[i];
  if ((lead & 0xc0) === 0x80) {
    // Only continuation bytes in the final window; drop them.
    return buf.subarray(0, i);
  }
  let expectedLen = 1;
  if ((lead & 0x80) === 0) expectedLen = 1;
  else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  if (buf.length - i < expectedLen) {
    return buf.subarray(0, i);
  }
  return buf;
}

/** Skip orphaned UTF-8 continuation bytes at the start of a tail slice. */
function trimIncompleteUtf8Start(buf: Buffer): Buffer {
  let start = 0;
  const limit = Math.min(buf.length, 3);
  while (start < limit && (buf[start] & 0xc0) === 0x80) {
    start++;
  }
  return start > 0 ? buf.subarray(start) : buf;
}

/**
 * Bounded streaming buffer that retains up to `maxBytes / 2` from the head
 * and up to `maxBytes - headCapacity` from the rolling tail, dropping the
 * middle while tracking exact dropped byte and line counts.
 */
export class HeadTailBuffer {
  private readonly maxBytes: number;
  private readonly headCapacity: number;
  private readonly tailCapacity: number;
  private headChunks: Buffer[] = [];
  private tailChunks: Buffer[] = [];
  private headBytes = 0;
  private tailBytes = 0;
  private totalBytes = 0;
  private droppedBytes = 0;
  private droppedLines = 0;

  constructor(maxBytes: number = DEFAULT_HEAD_TAIL_BUFFER_BYTES) {
    contractRequire(
      Number.isInteger(maxBytes) && maxBytes >= 1,
      'maxBytes must be a positive integer',
    );
    this.maxBytes = maxBytes;
    this.headCapacity = Math.floor(maxBytes / 2);
    this.tailCapacity = maxBytes - this.headCapacity;
    this.checkInvariants();
  }

  append(chunk: Buffer | string): void {
    contractRequire(
      typeof chunk === 'string' || Buffer.isBuffer(chunk),
      'chunk must be a Buffer or string',
    );
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : chunk;
    if (buf.length === 0) return;

    this.totalBytes += buf.length;
    let offset = 0;

    if (this.headBytes < this.headCapacity) {
      const take = Math.min(this.headCapacity - this.headBytes, buf.length);
      this.headChunks.push(Buffer.from(buf.subarray(0, take)));
      this.headBytes += take;
      offset = take;
    }

    if (offset < buf.length) {
      const rest = buf.subarray(offset);
      if (this.tailCapacity === 0) {
        this.droppedBytes += rest.length;
        this.droppedLines += countNewlines(rest);
      } else if (rest.length >= this.tailCapacity) {
        for (const existing of this.tailChunks) {
          this.droppedBytes += existing.length;
          this.droppedLines += countNewlines(existing);
        }
        this.tailChunks = [];
        this.tailBytes = 0;
        const excess = rest.length - this.tailCapacity;
        if (excess > 0) {
          this.droppedBytes += excess;
          this.droppedLines += countNewlines(rest, 0, excess);
        }
        const kept = Buffer.from(rest.subarray(excess));
        this.tailChunks.push(kept);
        this.tailBytes = kept.length;
      } else {
        this.tailChunks.push(Buffer.from(rest));
        this.tailBytes += rest.length;
        while (this.tailBytes > this.tailCapacity) {
          const overflow = this.tailBytes - this.tailCapacity;
          const first = this.tailChunks[0];
          if (first.length <= overflow) {
            this.tailChunks.shift();
            this.tailBytes -= first.length;
            this.droppedBytes += first.length;
            this.droppedLines += countNewlines(first);
          } else {
            this.droppedBytes += overflow;
            this.droppedLines += countNewlines(first, 0, overflow);
            this.tailChunks[0] = first.subarray(overflow);
            this.tailBytes -= overflow;
          }
        }
      }
    }

    this.checkInvariants();
  }

  stats(): HeadTailBufferStats {
    return {
      maxBytes: this.maxBytes,
      totalBytes: this.totalBytes,
      keptBytes: this.headBytes + this.tailBytes,
      headBytes: this.headBytes,
      tailBytes: this.tailBytes,
      droppedBytes: this.droppedBytes,
      droppedLines: this.droppedLines,
      truncated: this.droppedBytes > 0,
    };
  }

  toString(): string {
    if (this.totalBytes === 0) return '';
    if (this.droppedBytes === 0) {
      return Buffer.concat([...this.headChunks, ...this.tailChunks]).toString('utf-8');
    }
    const headStr = this.headBytes > 0
      ? trimIncompleteUtf8End(Buffer.concat(this.headChunks)).toString('utf-8')
      : '';
    const tailStr = this.tailBytes > 0
      ? trimIncompleteUtf8Start(Buffer.concat(this.tailChunks)).toString('utf-8')
      : '';
    const sepBefore = headStr.length > 0 && !headStr.endsWith('\n') ? '\n' : '';
    const sepAfter = tailStr.length > 0 && !tailStr.startsWith('\n') ? '\n' : '';
    const lineWord = this.droppedLines === 1 ? 'line' : 'lines';
    return `${headStr}${sepBefore}[... ${formatSize(this.droppedBytes)} (${this.droppedLines} ${lineWord}) omitted from in-memory buffer ...]${sepAfter}${tailStr}`;
  }

  private checkInvariants(): void {
    invariant(this.headBytes >= 0 && this.headBytes <= this.headCapacity, 'headBytes within capacity');
    invariant(this.tailBytes >= 0 && this.tailBytes <= this.tailCapacity, 'tailBytes within capacity');
    invariant(this.droppedBytes >= 0, 'droppedBytes must be non-negative');
    invariant(this.droppedLines >= 0, 'droppedLines must be non-negative');
    invariant(
      this.headBytes + this.tailBytes + this.droppedBytes === this.totalBytes,
      'head + tail + dropped bytes must equal totalBytes',
    );
  }
}

export interface MiddleTruncationOptions {
  /** Maximum character budget for kept head + tail content; 0 disables char limit. */
  maxChars?: number;
  /** Maximum line budget for kept head + tail content; 0 disables line limit. */
  maxLines?: number;
  /** Optional pointer hint embedded in the middle elision marker (e.g. read_output command or log path). */
  pointerHint?: string;
}

export interface MiddleTruncationResult {
  text: string;
  truncated: boolean;
  droppedChars: number;
  droppedLines: number;
  totalChars: number;
  totalLines: number;
}

function sliceSafeStart(s: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (maxLen >= s.length) return s;
  let end = maxLen;
  const code = s.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return s.slice(0, end);
}

function sliceSafeEnd(s: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (maxLen >= s.length) return s;
  let start = s.length - maxLen;
  const code = s.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start++;
  return s.slice(start);
}

/**
 * Keep both the beginning and the end of command output, eliding the middle
 * with a deterministic marker and optional pointer hint. Preserves complete
 * lines where possible and falls back cleanly for single oversized lines.
 */
export function truncateMiddle(text: string, opts?: MiddleTruncationOptions): MiddleTruncationResult {
  contractRequire(typeof text === 'string', 'text must be a string');
  const maxChars = opts?.maxChars ?? DEFAULT_MIDDLE_TRUNCATE_CHARS;
  const maxLines = opts?.maxLines ?? 0;
  contractRequire(Number.isFinite(maxChars) && maxChars >= 0, 'maxChars must be a non-negative finite number');
  contractRequire(Number.isFinite(maxLines) && maxLines >= 0, 'maxLines must be a non-negative finite number');

  const totalChars = text.length;
  const lines = splitLines(text);
  const totalLines = lines.length;

  const exceedsChars = maxChars > 0 && totalChars > maxChars;
  const exceedsLines = maxLines > 0 && totalLines > maxLines;
  if (!exceedsChars && !exceedsLines) {
    return {
      text,
      truncated: false,
      droppedChars: 0,
      droppedLines: 0,
      totalChars,
      totalLines,
    };
  }

  const headCharBudget = maxChars > 0 ? Math.floor(maxChars / 2) : Number.POSITIVE_INFINITY;
  const tailCharBudget = maxChars > 0 ? maxChars - headCharBudget : Number.POSITIVE_INFINITY;
  const headLineBudget = maxLines > 0 ? Math.ceil(maxLines / 2) : Number.POSITIVE_INFINITY;
  const tailLineBudget = maxLines > 0 ? Math.floor(maxLines / 2) : Number.POSITIVE_INFINITY;

  const headLines: string[] = [];
  let headChars = 0;
  let headEnd = 0;
  while (headEnd < lines.length && headLines.length < headLineBudget) {
    const line = lines[headEnd];
    const cost = line.length + (headLines.length > 0 ? 1 : 0);
    if (headChars + cost > headCharBudget) break;
    headLines.push(line);
    headChars += cost;
    headEnd++;
  }

  const tailLines: string[] = [];
  let tailChars = 0;
  let tailStart = lines.length;
  while (tailStart > headEnd && tailLines.length < tailLineBudget) {
    const line = lines[tailStart - 1];
    const cost = line.length + (tailLines.length > 0 ? 1 : 0);
    if (tailChars + cost > tailCharBudget) break;
    tailLines.push(line);
    tailChars += cost;
    tailStart--;
  }
  tailLines.reverse();

  if (headEnd === tailStart) {
    // Only a trailing newline pushed totalChars 1 char over maxChars.
    return {
      text,
      truncated: false,
      droppedChars: 0,
      droppedLines: 0,
      totalChars,
      totalLines,
    };
  }

  let headText = headLines.join('\n');
  let tailText = tailLines.join('\n');
  let droppedLines = tailStart - headEnd;

  if (headLines.length === 0 && tailLines.length === 0 && maxChars > 0) {
    // Single oversized line or both edge lines exceed half-budgets.
    headText = sliceSafeStart(text, headCharBudget);
    const remainingTailBudget = Math.min(tailCharBudget, Math.max(0, totalChars - headText.length));
    tailText = sliceSafeEnd(text, remainingTailBudget);
    const omittedSlice = text.slice(headText.length, totalChars - tailText.length);
    droppedLines = (omittedSlice.match(/\n/g) ?? []).length;
  } else if (headLines.length === 0 && maxChars > 0 && headCharBudget > 0 && headLineBudget > 0) {
    headText = sliceSafeStart(lines[0], headCharBudget);
    droppedLines = Math.max(0, tailStart - 1);
  } else if (tailLines.length === 0 && maxChars > 0 && tailCharBudget > 0 && tailLineBudget > 0) {
    tailText = sliceSafeEnd(lines[tailStart - 1], tailCharBudget);
    droppedLines = Math.max(0, (tailStart - 1) - headEnd);
  }

  const droppedChars = Math.max(0, totalChars - headText.length - tailText.length);
  const hint = opts?.pointerHint?.trim();
  const linePart = droppedLines > 0 ? `${droppedLines} line${droppedLines === 1 ? '' : 's'}, ` : '';
  const marker = hint
    ? `[... ${linePart}${droppedChars} chars omitted from middle (${totalChars} chars, ${totalLines} lines total). ${hint} ...]`
    : `[... ${linePart}${droppedChars} chars omitted from middle (${totalChars} chars, ${totalLines} lines total) ...]`;

  const parts: string[] = [];
  if (headText.length > 0) parts.push(headText);
  parts.push(marker);
  if (tailText.length > 0) parts.push(tailText);

  ensure(droppedChars >= 0 && droppedLines >= 0, 'dropped counts must be non-negative');
  return {
    text: parts.join('\n'),
    truncated: true,
    droppedChars,
    droppedLines,
    totalChars,
    totalLines,
  };
}
