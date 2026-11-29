/**
 * Lightweight markdown parser for Canvas-based text rendering.
 *
 * Pure TypeScript (no UI or MathJax runtime imports) so it remains safe for
 * headless bundles. Parses markdown into blocks (paragraphs, headings, bullets,
 * code blocks, blockquotes, tables, images, display math) containing inline
 * spans (normal, bold, italic, code, links, math). Tracks exact source offsets
 * for each span so selection and copy map back to the original markdown/LaTeX.
 */

import type { MathBlockData, MathSpanData } from './widget-types.js';

// ── Types ──────────────────────────────────────────────────────────────

export type SpanStyle = 'normal' | 'bold' | 'italic' | 'bold-italic' | 'code' | 'link' | 'math';

export interface TextSpan {
  text: string;
  style: SpanStyle;
  href?: string;
  /** LaTeX math metadata when style === 'math'. */
  math?: MathSpanData;
  /** Start offset in the original markdown source. */
  sourceStart: number;
  /** End offset in the original markdown source. */
  sourceEnd: number;
}

export type BlockType = 'paragraph' | 'heading' | 'bullet' | 'code-block' | 'blockquote' | 'table' | 'image' | 'math';

export interface MarkdownBlock {
  type: BlockType;
  /** Heading level (1-6) or bullet nesting (always 1). */
  level?: number;
  /**
   * List marker rendered before a bullet block's content. Unset for plain
   * bullets (the renderer draws •); ordered-list items carry their number
   * ("3. ") so numbering survives rendering.
   */
  marker?: string;
  spans: TextSpan[];
  /** Optional language hint for code blocks. */
  language?: string;
  /** Table cells: rows of cell strings (for type 'table'). */
  cells?: string[][];
  /** Parsed inline spans for each table cell, parallel to `cells` (for type 'table'). */
  cellSpans?: TextSpan[][][];
  /** Display-math payload for standalone math blocks (type === 'math'). */
  math?: MathBlockData;
  /** Image source URL (http(s) or data: URI) for type 'image'. */
  imageUrl?: string;
  /** Alt text for type 'image'. */
  imageAlt?: string;
  /** Optional explicit display width in CSS pixels (from `|WxH` hint). */
  imageWidth?: number;
  /** Optional explicit display height in CSS pixels (from `|WxH` hint). */
  imageHeight?: number;
  sourceStart: number;
  sourceEnd: number;
}

export interface ParsedMarkdown {
  blocks: MarkdownBlock[];
  sourceText: string;
}

// ── Math & Delimiter Helpers ───────────────────────────────────────────

function isAsciiWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

/** Returns true if the character at `index` is preceded by an odd number of backslashes. */
function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let k = index - 1; k >= 0 && text[k] === '\\'; k--) {
    backslashes++;
  }
  return (backslashes & 1) === 1;
}

/**
 * Find the closing backtick fence matching an opening run starting at `start`.
 * Supports both single-backtick `` `code` `` and multi-backtick fences.
 */
function findClosingBackticks(text: string, start: number): { fenceLen: number; closeIdx: number } | null {
  let fenceLen = 0;
  while (start + fenceLen < text.length && text[start + fenceLen] === '`') {
    fenceLen++;
  }
  let pos = start + fenceLen;
  while (pos < text.length) {
    const idx = text.indexOf('`', pos);
    if (idx === -1) return null;
    let runLen = 0;
    while (idx + runLen < text.length && text[idx + runLen] === '`') {
      runLen++;
    }
    if (runLen === fenceLen) {
      return { fenceLen, closeIdx: idx };
    }
    pos = idx + runLen;
  }
  return null;
}

/**
 * Find the next unescaped occurrence of a 2-character delimiter (such as `$$`,
 * `\)`, or `\]`) starting at `start`, stopping at `limit` (default `text.length`).
 * Aborts on blank lines (`\n\n`) when `stopAtBlankLine` is true.
 */
function findUnescapedPair(
  text: string,
  delim: string,
  start: number,
  limit = text.length,
  stopAtBlankLine = false,
): number {
  const d0 = delim[0];
  const d1 = delim[1];
  for (let j = start; j + 1 < limit; j++) {
    if (stopAtBlankLine && text[j] === '\n' && text[j + 1] === '\n') {
      return -1;
    }
    if (text[j] === d0 && text[j + 1] === d1 && !isEscaped(text, j)) {
      return j;
    }
  }
  return -1;
}

/**
 * Find the closing `$` for an inline math span opened at `openIdx`.
 * Applies Pandoc/GitHub currency guards:
 * - opening `$` cannot be followed by whitespace,
 * - closing `$` cannot be preceded by whitespace,
 * - closing `$` cannot be followed by an ASCII digit (`$5 and $10`, `$5-$10`),
 * - escaped `\$` inside math is ignored,
 * - any unescaped `$` that fails the closing check (or `$$`) aborts the match
 *   so an unmatched currency `$5` never swallows a later `$x$`.
 */
function findClosingSingleDollar(text: string, openIdx: number, limit = text.length): number {
  if (openIdx + 1 >= limit) return -1;
  if (isAsciiWhitespace(text[openIdx + 1])) return -1;

  for (let j = openIdx + 1; j < limit; j++) {
    const ch = text[j];
    if (ch === '\n' && j + 1 < limit && text[j + 1] === '\n') {
      return -1;
    }
    if (ch === '\\') {
      // Skip the escaped character so \$ inside math does not close it,
      // while \\$ advances past both backslashes and sees the unescaped $.
      j++;
      continue;
    }
    if (ch === '$') {
      if (j + 1 < limit && text[j + 1] === '$') {
        return -1;
      }
      if (j === openIdx + 1) {
        return -1;
      }
      if (isAsciiWhitespace(text[j - 1])) {
        return -1;
      }
      if (j + 1 < limit && isAsciiDigit(text[j + 1])) {
        return -1;
      }
      return j;
    }
  }
  return -1;
}

// ── Inline Parser ──────────────────────────────────────────────────────

/**
 * Parse inline markdown (bold, italic, code, links, LaTeX math) within a
 * block's text. `baseOffset` is the source offset where `text` starts in the
 * original string.
 */
export function parseInline(text: string, baseOffset: number): TextSpan[] {
  const spans: TextSpan[] = [];
  let i = 0;
  let normalStart = 0;

  const flush = (end: number) => {
    if (end > normalStart) {
      spans.push({
        text: text.slice(normalStart, end),
        style: 'normal',
        sourceStart: baseOffset + normalStart,
        sourceEnd: baseOffset + end,
      });
    }
  };

  while (i < text.length) {
    // Inline code: `text` or ``text`` (highest precedence — ignores math inside)
    if (text[i] === '`') {
      const match = findClosingBackticks(text, i);
      if (match) {
        flush(i);
        let codeText = text.slice(i + match.fenceLen, match.closeIdx);
        if (
          match.fenceLen > 1 &&
          codeText.length >= 2 &&
          codeText.startsWith(' ') &&
          codeText.endsWith(' ') &&
          codeText.trim().length > 0
        ) {
          codeText = codeText.slice(1, -1);
        }
        const spanEnd = match.closeIdx + match.fenceLen;
        spans.push({
          text: codeText,
          style: 'code',
          sourceStart: baseOffset + i,
          sourceEnd: baseOffset + spanEnd,
        });
        i = spanEnd;
        normalStart = i;
        continue;
      }
      // Unmatched backtick run: skip the whole run as literal text
      let runEnd = i + 1;
      while (runEnd < text.length && text[runEnd] === '`') runEnd++;
      i = runEnd;
      continue;
    }

    // Escaped dollar sign: \$ -> literal '$' without opening math
    if (text[i] === '\\' && text[i + 1] === '$' && !isEscaped(text, i)) {
      flush(i);
      spans.push({
        text: '$',
        style: 'normal',
        sourceStart: baseOffset + i,
        sourceEnd: baseOffset + i + 2,
      });
      i += 2;
      normalStart = i;
      continue;
    }

    // Inline-embedded display math: $$...$$
    if (text[i] === '$' && text[i + 1] === '$' && !isEscaped(text, i)) {
      const closeIdx = findUnescapedPair(text, '$$', i + 2, text.length, true);
      if (closeIdx !== -1) {
        const tex = text.slice(i + 2, closeIdx).trim();
        const spanEnd = closeIdx + 2;
        if (tex.length > 0) {
          const raw = text.slice(i, spanEnd);
          flush(i);
          spans.push({
            text: raw,
            style: 'math',
            math: { tex, display: true, raw },
            sourceStart: baseOffset + i,
            sourceEnd: baseOffset + spanEnd,
          });
          i = spanEnd;
          normalStart = i;
          continue;
        }
        i = spanEnd;
        continue;
      }
      // Unclosed $$: advance past both '$' so single-$ parser does not misread them
      i += 2;
      continue;
    }

    // Inline math: \(...\)
    if (text[i] === '\\' && text[i + 1] === '(' && !isEscaped(text, i)) {
      const closeIdx = findUnescapedPair(text, '\\)', i + 2, text.length, true);
      if (closeIdx !== -1) {
        const tex = text.slice(i + 2, closeIdx).trim();
        const spanEnd = closeIdx + 2;
        if (tex.length > 0) {
          const raw = text.slice(i, spanEnd);
          flush(i);
          spans.push({
            text: raw,
            style: 'math',
            math: { tex, display: false, raw },
            sourceStart: baseOffset + i,
            sourceEnd: baseOffset + spanEnd,
          });
          i = spanEnd;
          normalStart = i;
          continue;
        }
      }
    }

    // Inline-embedded display math: \[...\]
    if (text[i] === '\\' && text[i + 1] === '[' && !isEscaped(text, i)) {
      const closeIdx = findUnescapedPair(text, '\\]', i + 2, text.length, true);
      if (closeIdx !== -1) {
        const tex = text.slice(i + 2, closeIdx).trim();
        const spanEnd = closeIdx + 2;
        if (tex.length > 0) {
          const raw = text.slice(i, spanEnd);
          flush(i);
          spans.push({
            text: raw,
            style: 'math',
            math: { tex, display: true, raw },
            sourceStart: baseOffset + i,
            sourceEnd: baseOffset + spanEnd,
          });
          i = spanEnd;
          normalStart = i;
          continue;
        }
      }
    }

    // Inline math: $...$ (with currency false-positive guards)
    if (text[i] === '$' && text[i + 1] !== '$' && !isEscaped(text, i)) {
      const closeIdx = findClosingSingleDollar(text, i);
      if (closeIdx !== -1) {
        const tex = text.slice(i + 1, closeIdx).trim();
        const spanEnd = closeIdx + 1;
        if (tex.length > 0) {
          const raw = text.slice(i, spanEnd);
          flush(i);
          spans.push({
            text: raw,
            style: 'math',
            math: { tex, display: false, raw },
            sourceStart: baseOffset + i,
            sourceEnd: baseOffset + spanEnd,
          });
          i = spanEnd;
          normalStart = i;
          continue;
        }
      }
    }

    // Inline image: ![alt](url) — block-level images are handled by the
    // block parser; inline images degrade to alt text so the syntax doesn't
    // get mis-matched as a link below.
    if (text[i] === '!' && text[i + 1] === '[') {
      const closeBracket = text.indexOf(']', i + 2);
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2);
        if (closeParen !== -1) {
          flush(i);
          const altText = text.slice(i + 2, closeBracket);
          spans.push({
            text: altText,
            style: 'normal',
            sourceStart: baseOffset + i,
            sourceEnd: baseOffset + closeParen + 1,
          });
          i = closeParen + 1;
          normalStart = i;
          continue;
        }
      }
    }

    // Link: [text](url)
    if (text[i] === '[') {
      const closeBracket = text.indexOf(']', i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2);
        if (closeParen !== -1) {
          flush(i);
          const linkText = text.slice(i + 1, closeBracket);
          const href = text.slice(closeBracket + 2, closeParen);
          spans.push({
            text: linkText,
            style: 'link',
            href,
            sourceStart: baseOffset + i,
            sourceEnd: baseOffset + closeParen + 1,
          });
          i = closeParen + 1;
          normalStart = i;
          continue;
        }
      }
    }

    // Bold-italic: ***text***
    if (text[i] === '*' && text[i + 1] === '*' && text[i + 2] === '*') {
      const closeIdx = text.indexOf('***', i + 3);
      if (closeIdx !== -1) {
        flush(i);
        spans.push({
          text: text.slice(i + 3, closeIdx),
          style: 'bold-italic',
          sourceStart: baseOffset + i,
          sourceEnd: baseOffset + closeIdx + 3,
        });
        i = closeIdx + 3;
        normalStart = i;
        continue;
      }
    }

    // Bold: **text**
    if (text[i] === '*' && text[i + 1] === '*') {
      const closeIdx = text.indexOf('**', i + 2);
      if (closeIdx !== -1) {
        flush(i);
        spans.push({
          text: text.slice(i + 2, closeIdx),
          style: 'bold',
          sourceStart: baseOffset + i,
          sourceEnd: baseOffset + closeIdx + 2,
        });
        i = closeIdx + 2;
        normalStart = i;
        continue;
      }
    }

    // Italic: *text* (but not mid-word like my_var)
    if (text[i] === '*' && text[i + 1] !== '*') {
      // Avoid matching mid-word asterisks
      const isWordBefore = i > 0 && /\w/.test(text[i - 1]);
      if (!isWordBefore) {
        const closeIdx = findClosingDelimiter(text, '*', i + 1);
        if (closeIdx !== -1) {
          flush(i);
          spans.push({
            text: text.slice(i + 1, closeIdx),
            style: 'italic',
            sourceStart: baseOffset + i,
            sourceEnd: baseOffset + closeIdx + 1,
          });
          i = closeIdx + 1;
          normalStart = i;
          continue;
        }
      }
    }

    i++;
  }

  flush(text.length);
  return spans;
}

/**
 * Find the closing single delimiter, avoiding double-delimiter matches.
 */
function findClosingDelimiter(text: string, delim: string, start: number): number {
  for (let i = start; i < text.length; i++) {
    if (text[i] === delim && (delim !== '*' || text[i + 1] !== '*')) {
      return i;
    }
  }
  return -1;
}

// ── Block & Table Math Helpers ─────────────────────────────────────────

interface DisplayMathBlockMatch {
  endLineIdx: number;
  nextOffset: number;
  sourceStart: number;
  sourceEnd: number;
  tex: string;
  raw: string;
}

/**
 * Match a standalone single-line or multi-line display math block (`$$...$$` or
 * `\[...\]`) starting at `lines[startIdx]`. Returns null if the line does not
 * open a standalone display math block or if the delimiter is never closed.
 */
function matchDisplayMathBlock(
  lines: string[],
  startIdx: number,
  startOffset: number,
  sourceText: string,
): DisplayMathBlockMatch | null {
  const firstLine = lines[startIdx];
  const trimmedStart = firstLine.trimStart();
  const lead = firstLine.length - trimmedStart.length;

  let closeDelim: string;
  if (trimmedStart.startsWith('$$')) {
    closeDelim = '$$';
  } else if (trimmedStart.startsWith('\\[')) {
    closeDelim = '\\]';
  } else {
    return null;
  }

  const afterOpen = trimmedStart.slice(2);
  const firstLineEnd = startOffset + firstLine.length;

  // Single-line form: $$ ... $$ or \[ ... \] with nothing non-whitespace after
  const sameLineClose = findUnescapedPair(afterOpen, closeDelim, 0);
  if (sameLineClose !== -1) {
    if (afterOpen.slice(sameLineClose + 2).trim() !== '') {
      // Trailing text (or another math span) on the same line -> paragraph inline
      return null;
    }
    const tex = afterOpen.slice(0, sameLineClose).trim();
    if (tex.length === 0) return null;
    const trail = firstLine.length - firstLine.trimEnd().length;
    const sourceStart = startOffset + lead;
    const sourceEnd = firstLineEnd - trail;
    return {
      endLineIdx: startIdx,
      nextOffset: firstLineEnd + 1,
      sourceStart,
      sourceEnd,
      tex,
      raw: sourceText.slice(sourceStart, sourceEnd),
    };
  }

  // Multi-line form: scan forward for a line closing with `closeDelim`
  let curOffset = firstLineEnd + 1;
  for (let j = startIdx + 1; j < lines.length; j++) {
    const curLine = lines[j];
    const curLineEnd = curOffset + curLine.length;
    const closeIdx = findUnescapedPair(curLine, closeDelim, 0);
    if (closeIdx !== -1) {
      if (curLine.slice(closeIdx + 2).trim() !== '') {
        return null;
      }
      const parts: string[] = [];
      if (afterOpen.length > 0) parts.push(afterOpen);
      for (let k = startIdx + 1; k < j; k++) {
        parts.push(lines[k]);
      }
      const beforeClose = curLine.slice(0, closeIdx);
      if (beforeClose.length > 0) parts.push(beforeClose);
      const tex = parts.join('\n').trim();
      if (tex.length === 0) return null;
      const trail = curLine.length - curLine.trimEnd().length;
      const sourceStart = startOffset + lead;
      const sourceEnd = curLineEnd - trail;
      return {
        endLineIdx: j,
        nextOffset: curLineEnd + 1,
        sourceStart,
        sourceEnd,
        tex,
        raw: sourceText.slice(sourceStart, sourceEnd),
      };
    }
    curOffset = curLineEnd + 1;
  }

  // Unclosed delimiter: fall through to paragraph text
  return null;
}

interface TableCellSlice {
  text: string;
  sourceStart: number;
}

/**
 * Split a markdown table row on unescaped `|` while preserving `|` inside
 * inline code spans and LaTeX math spans (`$...$`, `$$...$$`, `\(...\)`,
 * `\[...\]`) and tracking exact source offsets for each cell.
 */
function splitTableRow(line: string, lineStart: number): TableCellSlice[] {
  let start = 0;
  while (start < line.length && isAsciiWhitespace(line[start])) start++;
  let end = line.length;
  while (end > start && isAsciiWhitespace(line[end - 1])) end--;

  if (start < end && line[start] === '|') start++;
  if (end > start && line[end - 1] === '|' && !isEscaped(line, end - 1)) end--;

  const cells: TableCellSlice[] = [];
  let segStart = start;

  const pushCell = (segEnd: number) => {
    let cs = segStart;
    let ce = segEnd;
    while (cs < ce && isAsciiWhitespace(line[cs])) cs++;
    while (ce > cs && isAsciiWhitespace(line[ce - 1])) ce--;
    cells.push({
      text: line.slice(cs, ce),
      sourceStart: lineStart + cs,
    });
  };

  let p = start;
  while (p < end) {
    const ch = line[p];
    // Inline code span
    if (ch === '`') {
      const match = findClosingBackticks(line, p);
      if (match && match.closeIdx + match.fenceLen <= end) {
        p = match.closeIdx + match.fenceLen;
        continue;
      }
      let runEnd = p + 1;
      while (runEnd < end && line[runEnd] === '`') runEnd++;
      p = runEnd;
      continue;
    }
    // Backslash escape, \(...\), or \[...\]
    if (ch === '\\' && p + 1 < end) {
      const next = line[p + 1];
      if (next === '(') {
        const closeIdx = findUnescapedPair(line, '\\)', p + 2, end);
        if (closeIdx !== -1) {
          p = closeIdx + 2;
          continue;
        }
      } else if (next === '[') {
        const closeIdx = findUnescapedPair(line, '\\]', p + 2, end);
        if (closeIdx !== -1) {
          p = closeIdx + 2;
          continue;
        }
      }
      p += 2;
      continue;
    }
    // Inline $$...$$ or $...$ math span
    if (ch === '$') {
      if (p + 1 < end && line[p + 1] === '$') {
        const closeIdx = findUnescapedPair(line, '$$', p + 2, end);
        if (closeIdx !== -1) {
          p = closeIdx + 2;
          continue;
        }
        p += 2;
        continue;
      }
      const closeIdx = findClosingSingleDollar(line, p, end);
      if (closeIdx !== -1) {
        p = closeIdx + 1;
        continue;
      }
    }
    if (ch === '|') {
      pushCell(p);
      segStart = p + 1;
      p++;
      continue;
    }
    p++;
  }

  pushCell(end);
  return cells;
}

// ── Block Parser ───────────────────────────────────────────────────────

/**
 * Parse markdown text into blocks with inline spans.
 */
export function parseMarkdown(text: string): ParsedMarkdown {
  const blocks: MarkdownBlock[] = [];
  const lines = text.split('\n');
  let offset = 0; // current position in source text
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const lineStart = offset;
    const lineEnd = offset + line.length;

    // Fenced code block: ```
    if (line.trimStart().startsWith('```')) {
      const indent = line.length - line.trimStart().length;
      const language = line.trimStart().slice(3).trim() || undefined;
      const codeLines: string[] = [];
      const blockStart = offset;
      i++;
      offset = lineEnd + 1; // skip opening fence + newline

      while (i < lines.length) {
        const codeLine = lines[i];
        const codeLineEnd = offset + codeLine.length;
        if (codeLine.trimStart().startsWith('```')) {
          offset = codeLineEnd + 1;
          i++;
          break;
        }
        codeLines.push(codeLine);
        offset = codeLineEnd + 1;
        i++;
      }

      const codeText = codeLines.join('\n');
      // For code blocks, the source range covers the entire fenced block
      blocks.push({
        type: 'code-block',
        language,
        spans: [{
          text: codeText,
          style: 'code',
          sourceStart: blockStart,
          sourceEnd: offset - 1,
        }],
        sourceStart: blockStart,
        sourceEnd: offset - 1,
      });
      continue;
    }

    // Empty line: skip (adds spacing between blocks)
    if (line.trim() === '') {
      offset = lineEnd + 1;
      i++;
      continue;
    }

    // Standalone display math block: $$...$$ or \[...\] (single-line or multi-line)
    const mathMatch = matchDisplayMathBlock(lines, i, offset, text);
    if (mathMatch) {
      const mathData: MathBlockData = {
        tex: mathMatch.tex,
        display: true,
        raw: mathMatch.raw,
      };
      blocks.push({
        type: 'math',
        math: mathData,
        spans: [{
          text: mathMatch.raw,
          style: 'math',
          math: mathData,
          sourceStart: mathMatch.sourceStart,
          sourceEnd: mathMatch.sourceEnd,
        }],
        sourceStart: mathMatch.sourceStart,
        sourceEnd: mathMatch.sourceEnd,
      });
      i = mathMatch.endLineIdx + 1;
      offset = mathMatch.nextOffset;
      continue;
    }

    // Heading: # text
    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const contentText = headingMatch[2];
      const contentOffset = lineStart + headingMatch[1].length + 1; // after "# "
      blocks.push({
        type: 'heading',
        level,
        spans: parseInline(contentText, contentOffset),
        sourceStart: lineStart,
        sourceEnd: lineEnd,
      });
      offset = lineEnd + 1;
      i++;
      continue;
    }

    // Bullet: - text or * text (at start of line)
    const bulletMatch = line.match(/^(\s*[-*])\s+(.*)$/);
    if (bulletMatch) {
      const contentText = bulletMatch[2];
      const contentOffset = lineStart + bulletMatch[1].length + 1;
      blocks.push({
        type: 'bullet',
        level: 1,
        spans: parseInline(contentText, contentOffset),
        sourceStart: lineStart,
        sourceEnd: lineEnd,
      });
      offset = lineEnd + 1;
      i++;
      continue;
    }

    // Ordered list item: "1. text" or "23) text"
    const orderedMatch = line.match(/^\s*(\d{1,3})[.)]\s+(.*)$/);
    if (orderedMatch) {
      const contentText = orderedMatch[2];
      const contentOffset = lineStart + (line.length - contentText.length);
      blocks.push({
        type: 'bullet',
        level: 1,
        marker: `${orderedMatch[1]}. `,
        spans: parseInline(contentText, contentOffset),
        sourceStart: lineStart,
        sourceEnd: lineEnd,
      });
      offset = lineEnd + 1;
      i++;
      continue;
    }

    // Image block: ![alt](url) or ![alt|WxH](url) on its own line.
    // The `|WxH` hint lets height estimation stay synchronous; without it
    // the layout uses placeholder dims until the widget probes the image.
    const imageMatch = line.match(/^\s*!\[([^\]]*)\]\(([^)]+)\)\s*$/);
    if (imageMatch) {
      const altPart = imageMatch[1];
      const url = imageMatch[2];
      const sizeMatch = altPart.match(/^(.*?)\|(\d+)x(\d+)$/);
      const alt = sizeMatch ? sizeMatch[1] : altPart;
      const width = sizeMatch ? Number(sizeMatch[2]) : undefined;
      const height = sizeMatch ? Number(sizeMatch[3]) : undefined;
      blocks.push({
        type: 'image',
        spans: [],
        imageUrl: url,
        imageAlt: alt,
        imageWidth: width,
        imageHeight: height,
        sourceStart: lineStart,
        sourceEnd: lineEnd,
      });
      offset = lineEnd + 1;
      i++;
      continue;
    }

    // Blockquote: > text
    if (line.startsWith('> ')) {
      const contentText = line.slice(2);
      const contentOffset = lineStart + 2;
      blocks.push({
        type: 'blockquote',
        spans: parseInline(contentText, contentOffset),
        sourceStart: lineStart,
        sourceEnd: lineEnd,
      });
      offset = lineEnd + 1;
      i++;
      continue;
    }

    // Table: lines starting with |
    if (line.trimStart().startsWith('|')) {
      const tableStart = offset;
      const tableEntries: Array<{ line: string; lineStart: number }> = [{ line, lineStart: offset }];
      let tableEnd = lineEnd;
      i++;
      offset = lineEnd + 1;

      while (i < lines.length && lines[i].trimStart().startsWith('|')) {
        tableEntries.push({ line: lines[i], lineStart: offset });
        tableEnd = offset + lines[i].length;
        offset = tableEnd + 1;
        i++;
      }

      // Parse cells: split each row by | (respecting code/math), skip separator rows
      const rows: string[][] = [];
      const cellSpans: TextSpan[][][] = [];
      for (const entry of tableEntries) {
        const slices = splitTableRow(entry.line, entry.lineStart);
        const cells = slices.map(s => s.text);
        // Skip separator rows like |---|---|
        if (cells.length > 0 && cells.every(c => /^[-:]+$/.test(c))) continue;
        rows.push(cells);
        cellSpans.push(slices.map(s => parseInline(s.text, s.sourceStart)));
      }

      if (rows.length > 0) {
        blocks.push({
          type: 'table',
          cells: rows,
          cellSpans,
          spans: [], // not used for tables; layout reads cells / cellSpans
          sourceStart: tableStart,
          sourceEnd: tableEnd,
        });
      }
      continue;
    }

    // Paragraph: merge adjacent non-empty, non-special lines
    const paraLines: string[] = [line];
    let paraEnd = lineEnd;
    i++;
    offset = lineEnd + 1;

    while (i < lines.length) {
      const nextLine = lines[i];
      if (
        nextLine.trim() === '' ||
        nextLine.match(/^#{1,6}\s/) ||
        nextLine.match(/^\s*[-*]\s+/) ||
        nextLine.match(/^\s*\d{1,3}[.)]\s+/) ||
        nextLine.startsWith('> ') ||
        nextLine.trimStart().startsWith('```') ||
        nextLine.trimStart().startsWith('|') ||
        nextLine.match(/^\s*!\[[^\]]*\]\([^)]+\)\s*$/) ||
        matchDisplayMathBlock(lines, i, offset, text) !== null
      ) {
        break;
      }
      paraLines.push(nextLine);
      paraEnd = offset + nextLine.length;
      offset = paraEnd + 1;
      i++;
    }

    const paraText = paraLines.join(' ');
    blocks.push({
      type: 'paragraph',
      spans: parseInline(paraText, lineStart),
      sourceStart: lineStart,
      sourceEnd: paraEnd,
    });
  }

  return { blocks, sourceText: text };
}

// ── Height Estimation ──────────────────────────────────────────────────

/**
 * Synchronous heuristic to estimate the rendered height of markdown text.
 * Used by Chat for label sizing before async layout runs.
 */
export function estimateMarkdownHeight(
  text: string,
  maxWidthPx: number,
  baseFontSize: number,
): number {
  if (!text || maxWidthPx <= 0) return 20;

  const lines = text.split('\n');
  let totalHeight = 0;
  let i = 0;
  let prevBlock = false;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (line.trimStart().startsWith('```')) {
      if (prevBlock) totalHeight += 4;
      i++;
      let codeLineCount = 0;
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
        codeLineCount++;
        i++;
      }
      if (i < lines.length) i++; // skip closing fence
      const codeFontSize = baseFontSize - 1;
      totalHeight += codeLineCount * (codeFontSize + 4) + 8; // 4px padding top+bottom
      prevBlock = true;
      continue;
    }

    // Empty line
    if (line.trim() === '') {
      i++;
      continue;
    }

    if (prevBlock) totalHeight += 4;

    // Display math block ($$...$$ or \[...\])
    const estMathMatch = matchDisplayMathBlock(lines, i, 0, text);
    if (estMathMatch) {
      const texRows = Math.max(1, estMathMatch.tex.split(/\n|\\\\/).filter(r => r.trim().length > 0).length);
      const hasTall = /\\(frac|dfrac|tfrac|sum|int|prod|lim|binom|begin\{)/.test(estMathMatch.tex);
      const rowHeight = Math.round(baseFontSize * (hasTall ? 2.4 : 1.7));
      totalHeight += Math.max(Math.round(baseFontSize * 2.2), texRows * rowHeight) + 12;
      prevBlock = true;
      i = estMathMatch.endLineIdx + 1;
      continue;
    }

    // Heading
    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const scale = level === 1 ? 1.4 : level === 2 ? 1.25 : 1.1;
      const headingFontSize = baseFontSize * scale;
      totalHeight += 8; // top margin before heading
      totalHeight += headingFontSize + 4;
      prevBlock = true;
      i++;
      continue;
    }

    // Bullet (unordered or ordered list item)
    if (line.match(/^\s*[-*]\s+/) || line.match(/^\s*\d{1,3}[.)]\s+/)) {
      const bulletText = line.replace(/^\s*[-*]\s+/, '').replace(/^\s*\d{1,3}[.)]\s+/, '');
      const availWidth = maxWidthPx - 16; // indent
      totalHeight += estimateTextHeight(bulletText, availWidth, baseFontSize);
      prevBlock = true;
      i++;
      continue;
    }

    // Blockquote
    if (line.startsWith('> ')) {
      const quoteText = line.slice(2);
      const availWidth = maxWidthPx - 12; // indent
      totalHeight += estimateTextHeight(quoteText, availWidth, baseFontSize);
      prevBlock = true;
      i++;
      continue;
    }

    // Image block: explicit dims if provided, otherwise 16:9 at full width.
    const estImageMatch = line.match(/^\s*!\[([^\]]*)\]\([^)]+\)\s*$/);
    if (estImageMatch) {
      const altPart = estImageMatch[1];
      const sizeMatch = altPart.match(/\|(\d+)x(\d+)$/);
      let h: number;
      if (sizeMatch) {
        const w = Number(sizeMatch[1]);
        const hh = Number(sizeMatch[2]);
        if (w > maxWidthPx) {
          h = Math.round(hh * (maxWidthPx / w));
        } else {
          h = hh;
        }
      } else {
        h = Math.round(maxWidthPx * 9 / 16);
      }
      totalHeight += h + 8;
      prevBlock = true;
      i++;
      continue;
    }

    // Table: lines starting with |
    if (line.trimStart().startsWith('|')) {
      if (prevBlock) totalHeight += 4;
      const tableRows: string[][] = [];
      while (i < lines.length && lines[i].trimStart().startsWith('|')) {
        const cells = splitTableRow(lines[i], 0).map(s => s.text);
        if (!(cells.length > 0 && cells.every(c => /^[-:]+$/.test(c)))) tableRows.push(cells);
        i++;
      }

      const codeFontSize = baseFontSize - 1;
      const lineH = codeFontSize + 4;

      // Mirror layoutTable's column-width math so the height estimate
      // matches the wrapped row count produced at render time.
      const colCount = Math.max(1, ...tableRows.map(r => r.length));
      const charPxApprox = Math.max(1, codeFontSize * 0.6);
      const SEP_CHARS = 2;
      const MIN_COL_CHARS = 8;
      const INDENT_PX = 8;
      const minTotal = MIN_COL_CHARS * colCount;
      const budgetChars = Math.max(
        minTotal + SEP_CHARS * (colCount - 1),
        Math.floor((maxWidthPx - INDENT_PX) / charPxApprox),
      );
      const usableChars = budgetChars - SEP_CHARS * Math.max(0, colCount - 1);

      // Strip simple inline syntax for char-length measurement.
      const stripSyntax = (s: string): string =>
        s.replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
         .replace(/\*\*([^*]+)\*\*/g, '$1')
         .replace(/\*([^*]+)\*/g, '$1')
         .replace(/`([^`]+)`/g, '$1')
         .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');

      const naturalWidths: number[] = new Array(colCount).fill(0);
      for (const row of tableRows) {
        for (let c = 0; c < row.length; c++) {
          naturalWidths[c] = Math.max(naturalWidths[c], stripSyntax(row[c]).length);
        }
      }
      const totalNatural = naturalWidths.reduce((a, b) => a + b, 0);
      let colWidths: number[];
      if (totalNatural <= usableChars) {
        colWidths = naturalWidths.slice();
      } else {
        const elastic = Math.max(1, usableChars - minTotal);
        const extraPool = Math.max(1, totalNatural - minTotal);
        colWidths = naturalWidths.map(w => {
          const above = Math.max(0, w - MIN_COL_CHARS);
          return MIN_COL_CHARS + Math.floor((above / extraPool) * elastic);
        });
      }

      let renderedRowLines = 0;
      for (const row of tableRows) {
        let maxCellLines = 1;
        for (let c = 0; c < row.length; c++) {
          const len = stripSyntax(row[c]).length;
          const colW = Math.max(1, colWidths[c] ?? MIN_COL_CHARS);
          maxCellLines = Math.max(maxCellLines, Math.ceil(len / colW));
        }
        renderedRowLines += maxCellLines;
      }

      totalHeight += renderedRowLines * lineH + 8;
      prevBlock = true;
      continue;
    }

    // Paragraph (merge adjacent lines)
    let paraText = line;
    i++;
    while (i < lines.length) {
      const nextLine = lines[i];
      if (
        nextLine.trim() === '' ||
        nextLine.match(/^#{1,6}\s/) ||
        nextLine.match(/^\s*[-*]\s+/) ||
        nextLine.match(/^\s*\d{1,3}[.)]\s+/) ||
        nextLine.startsWith('> ') ||
        nextLine.trimStart().startsWith('```') ||
        nextLine.trimStart().startsWith('|') ||
        nextLine.match(/^\s*!\[[^\]]*\]\([^)]+\)\s*$/) ||
        matchDisplayMathBlock(lines, i, 0, text) !== null
      ) break;
      paraText += ' ' + nextLine;
      i++;
    }
    totalHeight += estimateTextHeight(paraText, maxWidthPx, baseFontSize);
    prevBlock = true;
  }

  return Math.max(20, totalHeight);
}

function estimateTextHeight(text: string, maxWidthPx: number, fontSize: number): number {
  const avgCharWidth = fontSize * 0.55;
  const charsPerLine = Math.max(1, Math.floor(maxWidthPx / avgCharWidth));
  // Strip markdown delimiters for length estimate
  const stripped = text.replace(/\*{1,3}|`|(?:\[([^\]]*)\]\([^)]*\))/g, '$1');
  const lineCount = Math.max(1, Math.ceil(stripped.length / charsPerLine));
  return lineCount * (fontSize + 4);
}
