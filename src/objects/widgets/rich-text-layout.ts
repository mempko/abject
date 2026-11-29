/**
 * Rich text layout engine for markdown-parsed content.
 *
 * Takes parsed markdown blocks and performs multi-font word wrapping,
 * producing positioned styled runs ready for Canvas draw commands.
 */

import type { ParsedMarkdown, MarkdownBlock, TextSpan, SpanStyle, BlockType } from './markdown.js';
import { parseInline } from './markdown.js';
import type { ThemeData, MathRunData } from './widget-types.js';
import { fontStacks } from './widget-types.js';
import { renderLatexMath } from './latex-math.js';
import { wrapText } from './word-wrap.js';

// ── Types ──────────────────────────────────────────────────────────────

/** Space reserved under a ruled heading for its rule. */
export const HEADING_RULE_PAD = 6;

export interface StyledRun {
  text: string;
  font: string;
  fill: string;
  href?: string;
  /** Measured pixel width (cached during layout). */
  width: number;
  sourceStart: number;
  sourceEnd: number;
  /** Present for LaTeX math runs (inline or display). Atomic during wrapping and hit-testing. */
  math?: MathRunData;
  /** Font size in px used to render `math`, so the renderer hits the exact LRU cache entry. */
  mathFontSize?: number;
}

export interface LayoutLine {
  runs: StyledRun[];
  /** Y position (top of line). */
  y: number;
  /** Line height in pixels. */
  height: number;
  /** Baseline offset in pixels from the top of the line (defaults to height * 0.7 when omitted). */
  baseline?: number;
  /** Left indent in pixels (for bullets, blockquotes). */
  indent: number;
  blockType: BlockType;
  /** True for the first line of a block. */
  blockStart: boolean;
  /** True for code-block lines that need a background rect. */
  codeBackground?: boolean;
  /** True for blockquote lines that need a left border. */
  quoteBorder?: boolean;
  /**
   * Set on the last line of a heading block when the theme rules its
   * headings: the heading level (1-6). The renderer draws a
   * rule in the padding reserved below that line.
   */
  headingRule?: number;
  /** Image data for image lines (drawn instead of `runs`). */
  image?: {
    url: string;
    alt: string;
    width: number;
    height: number;
    sourceStart: number;
    sourceEnd: number;
  };
}

export interface RichTextLayout {
  lines: LayoutLine[];
  totalHeight: number;
}

export type MeasureFn = (text: string, font: string) => Promise<number>;

/**
 * Resolve the natural pixel dimensions of an image URL, or null if unknown
 * (e.g., still loading). Implementations typically cache results and trigger
 * a relayout when a probe completes.
 */
export type ImageResolver = (url: string) => { width: number; height: number } | null;

// ── Font / Color Mapping ───────────────────────────────────────────────

function buildFontForStyle(
  style: SpanStyle,
  baseFontSize: number,
  headingScale: number,
  isBold: boolean,
  theme?: ThemeData,
): string {
  const stacks = fontStacks(theme);
  // Headings take the display face.
  const family = style === 'code'
    ? stacks.mono
    : (headingScale > 1 ? stacks.display : stacks.body);
  const size = style === 'code' ? baseFontSize - 1 : Math.round(baseFontSize * headingScale);
  const weight = (style === 'bold' || style === 'bold-italic' || isBold) ? 'bold' : 'normal';
  const italic = (style === 'italic' || style === 'bold-italic') ? 'italic ' : '';
  return `${italic}${weight} ${size}px ${family}`;
}

function fillForStyle(
  style: SpanStyle,
  baseFill: string,
  theme: ThemeData,
): string {
  if (style === 'code') return theme.accent;
  if (style === 'link') return theme.linkColor;
  return baseFill;
}

// ── Word Segment ───────────────────────────────────────────────────────

interface WordSegment {
  text: string;
  font: string;
  fill: string;
  href?: string;
  sourceStart: number;
  sourceEnd: number;
  isWhitespace: boolean;
  math?: MathRunData;
  mathFontSize?: number;
}

// ── Math Helpers ───────────────────────────────────────────────────────

function buildMathRunData(tex: string, display: boolean, raw: string, fontSize: number): MathRunData {
  const rendered = renderLatexMath(tex, { display, fontSize });
  if (rendered.ok) {
    return {
      tex,
      display,
      raw,
      width: rendered.width,
      height: rendered.height,
      ascent: rendered.ascent,
      descent: rendered.descent,
      ok: true,
    };
  }
  return {
    tex,
    display,
    raw,
    width: 0,
    height: 0,
    ascent: 0,
    descent: 0,
    ok: false,
    error: rendered.error,
  };
}

function scaleMathRunData(math: MathRunData, maxWidth: number): MathRunData {
  if (!math.ok || maxWidth <= 0 || math.width <= maxWidth) return math;
  const fitScale = maxWidth / math.width;
  return {
    ...math,
    width: math.width * fitScale,
    height: math.height * fitScale,
    ascent: math.ascent * fitScale,
    descent: math.descent * fitScale,
  };
}

function computeLineMetrics(
  runs: StyledRun[],
  baseLineHeight: number,
): { height: number; baseline?: number } {
  const baseAscent = baseLineHeight * 0.7;
  const baseDescent = baseLineHeight - baseAscent;
  let maxAscent = baseAscent;
  let maxDescent = baseDescent;
  let hasMath = false;

  for (const run of runs) {
    if (run.math?.ok) {
      hasMath = true;
      maxAscent = Math.max(maxAscent, run.math.ascent + 2);
      maxDescent = Math.max(maxDescent, run.math.descent + 2);
    }
  }

  if (!hasMath) {
    return { height: baseLineHeight };
  }
  const height = Math.max(baseLineHeight, Math.ceil(maxAscent + maxDescent));
  return { height, baseline: maxAscent };
}

/**
 * Split a span's text into word segments at whitespace boundaries.
 */
function splitIntoSegments(
  text: string,
  font: string,
  fill: string,
  href: string | undefined,
  sourceStart: number,
  sourceEnd: number,
): WordSegment[] {
  const segments: WordSegment[] = [];
  // Split preserving whitespace as separate tokens
  const parts = text.split(/(\s+)/);
  let pos = 0;

  for (const part of parts) {
    if (part === '') continue;
    const isWs = /^\s+$/.test(part);
    // Map position within display text back to source position
    // This is approximate for styled spans where source includes delimiters
    const segSourceStart = sourceStart + Math.min(pos, sourceEnd - sourceStart);
    const segSourceEnd = sourceStart + Math.min(pos + part.length, sourceEnd - sourceStart);
    segments.push({
      text: part,
      font,
      fill,
      href,
      sourceStart: segSourceStart,
      sourceEnd: segSourceEnd,
      isWhitespace: isWs,
    });
    pos += part.length;
  }
  return segments;
}

// ── Layout Engine ──────────────────────────────────────────────────────

/**
 * Layout parsed markdown into positioned styled runs.
 */
export async function layoutRichText(
  parsed: ParsedMarkdown,
  maxWidth: number,
  measureFn: MeasureFn,
  theme: ThemeData,
  baseFontSize: number,
  baseFill: string,
  imageResolver?: ImageResolver,
  maxImageHeight?: number,
): Promise<RichTextLayout> {
  const lines: LayoutLine[] = [];
  let y = 0;

  for (let bi = 0; bi < parsed.blocks.length; bi++) {
    const block = parsed.blocks[bi];

    // Inter-block spacing
    if (bi > 0) {
      if (block.type === 'heading') {
        y += 8;
      } else {
        y += 4;
      }
    }

    if (block.type === 'code-block') {
      y += 4; // top padding
      await layoutCodeBlock(block, lines, y, maxWidth, baseFontSize, theme, measureFn);
      y = lines.length > 0 ? lines[lines.length - 1].y + lines[lines.length - 1].height : y;
      y += 4; // bottom padding
      continue;
    }

    if (block.type === 'table' && block.cells) {
      y += 4; // top padding
      await layoutTable(block, lines, y, maxWidth, baseFontSize, theme, measureFn);
      y = lines.length > 0 ? lines[lines.length - 1].y + lines[lines.length - 1].height : y;
      y += 4; // bottom padding
      continue;
    }

    if (block.type === 'image' && block.imageUrl) {
      y += 4; // top padding
      const dims = computeImageDims(block, maxWidth, imageResolver, maxImageHeight);
      lines.push({
        runs: [],
        y,
        height: dims.height,
        indent: 0,
        blockType: 'image',
        blockStart: true,
        image: {
          url: block.imageUrl,
          alt: block.imageAlt ?? '',
          width: dims.width,
          height: dims.height,
          sourceStart: block.sourceStart,
          sourceEnd: block.sourceEnd,
        },
      });
      y += dims.height + 4; // include bottom padding
      continue;
    }

    if (block.type === 'math') {
      y += 4; // top padding
      await layoutMathBlock(block, lines, y, maxWidth, baseFontSize, baseFill, theme, measureFn);
      y = lines.length > 0 ? lines[lines.length - 1].y + lines[lines.length - 1].height : y;
      y += 4; // bottom padding
      continue;
    }

    const headingScale = block.type === 'heading'
      ? (block.level === 1 ? 1.4 : block.level === 2 ? 1.25 : 1.1)
      : 1;
    const isHeadingBold = block.type === 'heading';
    const indent = block.type === 'bullet' ? 16 : block.type === 'blockquote' ? 12 : 0;
    const blockFill = block.type === 'blockquote' ? theme.textSecondary : baseFill;
    const availWidth = maxWidth - indent;
    const lineHeight = Math.round(baseFontSize * headingScale) + 4;

    // Build word segments from all spans in this block
    const segments: WordSegment[] = [];

    // Prepend the list marker: \u25AA for plain bullets, the item's own number
    // ("3. ") for ordered lists.
    if (block.type === 'bullet') {
      const bulletFont = buildFontForStyle('normal', baseFontSize, 1, false, theme);
      segments.push({
        // Bullets are small squares.
        text: block.marker ?? '\u25AA ',
        font: bulletFont,
        fill: blockFill,
        sourceStart: block.sourceStart,
        sourceEnd: block.sourceStart,
        isWhitespace: false,
      });
    }

    for (const span of block.spans) {
      if (span.style === 'math' && span.math) {
        const mathFontSize = Math.round(baseFontSize * headingScale);
        const raw = span.math.raw || span.text;
        const mathData = buildMathRunData(span.math.tex, span.math.display, raw, mathFontSize);
        const font = buildFontForStyle(mathData.ok ? 'normal' : 'code', baseFontSize, headingScale, isHeadingBold, theme);
        const fill = mathData.ok ? (span.href ? theme.linkColor : blockFill) : theme.accent;
        segments.push({
          text: raw,
          font,
          fill,
          href: span.href,
          sourceStart: span.sourceStart,
          sourceEnd: span.sourceEnd,
          isWhitespace: false,
          math: mathData,
          mathFontSize,
        });
        continue;
      }
      const font = buildFontForStyle(span.style, baseFontSize, headingScale, isHeadingBold, theme);
      const fill = fillForStyle(span.style, blockFill, theme);
      const segs = splitIntoSegments(span.text, font, fill, span.href, span.sourceStart, span.sourceEnd);
      segments.push(...segs);
    }

    // Word-wrap segments into lines
    const linesBefore = lines.length;
    await wrapSegments(segments, availWidth, indent, lineHeight, block.type, block.type === 'blockquote', measureFn, lines, y);

    if (lines.length > 0) {
      y = lines[lines.length - 1].y + lines[lines.length - 1].height;
    }

    // Headings sit on a rule: reserve room for it below the heading's last line.
    if (block.type === 'heading' && lines.length > linesBefore) {
      lines[lines.length - 1].headingRule = block.level ?? 1;
      y += HEADING_RULE_PAD;
    }
  }

  return { lines, totalHeight: y };
}

function computeImageDims(
  block: MarkdownBlock,
  maxWidth: number,
  imageResolver: ImageResolver | undefined,
  maxImageHeight?: number,
): { width: number; height: number } {
  let width: number;
  let height: number;

  // Explicit `|WxH` hint wins; fit to maxWidth if larger.
  if (block.imageWidth && block.imageHeight) {
    if (block.imageWidth > maxWidth) {
      const scale = maxWidth / block.imageWidth;
      width = maxWidth;
      height = Math.round(block.imageHeight * scale);
    } else {
      width = block.imageWidth;
      height = block.imageHeight;
    }
  } else {
    // Probed natural dimensions (resolver returns null while loading).
    const probed = imageResolver && block.imageUrl ? imageResolver(block.imageUrl) : null;
    if (probed && probed.width > 0 && probed.height > 0) {
      width = Math.min(probed.width, maxWidth);
      height = Math.round(probed.height * (width / probed.width));
    } else {
      // Placeholder: full width at 16:9 until natural dims are known.
      width = maxWidth;
      height = Math.round(maxWidth * 9 / 16);
    }
  }

  // Optional height cap (composer thumbnails) — scale width to preserve aspect.
  if (maxImageHeight && height > maxImageHeight && height > 0) {
    width = Math.round(width * (maxImageHeight / height));
    height = maxImageHeight;
  }
  return { width, height };
}

async function layoutMathBlock(
  block: MarkdownBlock,
  lines: LayoutLine[],
  startY: number,
  maxWidth: number,
  baseFontSize: number,
  baseFill: string,
  theme: ThemeData,
  measureFn: MeasureFn,
): Promise<void> {
  const mathInfo = block.math;
  const raw = mathInfo?.raw ?? block.spans[0]?.text ?? '';
  const tex = mathInfo?.tex ?? raw;
  const mathData = buildMathRunData(tex, true, raw, baseFontSize);

  if (mathData.ok) {
    const fitted = scaleMathRunData(mathData, maxWidth);
    const indent = maxWidth > 0 ? Math.max(0, Math.floor((maxWidth - fitted.width) / 2)) : 0;
    const minLineHeight = baseFontSize + 4;
    const lineHeight = Math.max(minLineHeight, Math.ceil(fitted.height + 4));
    const topPad = (lineHeight - fitted.height) / 2;
    const baseline = topPad + fitted.ascent;
    const font = buildFontForStyle('normal', baseFontSize, 1, false, theme);

    lines.push({
      runs: [{
        text: raw,
        font,
        fill: baseFill,
        width: fitted.width,
        sourceStart: block.sourceStart,
        sourceEnd: block.sourceEnd,
        math: fitted,
        mathFontSize: baseFontSize,
      }],
      y: startY,
      height: lineHeight,
      baseline,
      indent,
      blockType: 'math',
      blockStart: true,
    });
    return;
  }

  // Invalid LaTeX fallback: display wrapped raw LaTeX text.
  const fallbackFontSize = baseFontSize - 1;
  const lineHeight = fallbackFontSize + 4;
  const font = `${fallbackFontSize}px ${fontStacks(theme).mono}`;
  const fill = theme.accent;
  const availWidth = Math.max(1, maxWidth - 8);
  const rawLines = raw.split('\n');
  let y = startY;

  for (let i = 0; i < rawLines.length; i++) {
    const wrapped = await wrapText(rawLines[i], availWidth, (t) => measureFn(t, font));
    for (let j = 0; j < wrapped.length; j++) {
      const text = wrapped[j];
      const width = text.length > 0 ? await measureFn(text, font) : 0;
      lines.push({
        runs: [{
          text,
          font,
          fill,
          width,
          sourceStart: block.sourceStart,
          sourceEnd: block.sourceEnd,
          math: mathData,
          mathFontSize: baseFontSize,
        }],
        y,
        height: lineHeight,
        indent: 4,
        blockType: 'math',
        blockStart: i === 0 && j === 0,
      });
      y += lineHeight;
    }
  }
}

async function layoutCodeBlock(
  block: MarkdownBlock,
  lines: LayoutLine[],
  startY: number,
  maxWidth: number,
  baseFontSize: number,
  theme: ThemeData,
  measureFn: MeasureFn,
): Promise<void> {
  const codeFontSize = baseFontSize - 1;
  const lineHeight = codeFontSize + 4;
  const font = `${codeFontSize}px ${fontStacks(theme).mono}`;
  const fill = theme.textPrimary;
  const codeText = block.spans[0]?.text ?? '';
  const codeLines = codeText.split('\n');
  const indent = 8; // code left padding
  const availWidth = maxWidth - indent - 8; // leave a small right gutter
  let y = startY;

  for (let i = 0; i < codeLines.length; i++) {
    // Soft-wrap each source line so long lines stay visible instead of being
    // clipped at the right edge. Preserves leading indent on the first row.
    const wrapped = await wrapText(codeLines[i], availWidth, (t) => measureFn(t, font));
    for (let j = 0; j < wrapped.length; j++) {
      const text = wrapped[j];
      const width = text.length > 0 ? await measureFn(text, font) : 0;
      lines.push({
        runs: [{
          text,
          font,
          fill,
          width,
          sourceStart: block.sourceStart,
          sourceEnd: block.sourceEnd,
        }],
        y,
        height: lineHeight,
        indent,
        blockType: 'code-block',
        blockStart: i === 0 && j === 0,
        codeBackground: true,
      });
      y += lineHeight;
    }
  }
}

function tableFontForSpan(style: SpanStyle, size: number, isHeader: boolean, theme?: ThemeData): string {
  const italic = (style === 'italic' || style === 'bold-italic') ? 'italic ' : '';
  const weight = (isHeader || style === 'bold' || style === 'bold-italic') ? 'bold' : 'normal';
  // Use monospace for the whole table so fixed-width column padding still aligns.
  return `${italic}${weight} ${size}px ${fontStacks(theme).mono}`;
}

/** Word-wrap plain text into monospace lines of at most `maxChars`. */
function wrapCellByChars(text: string, maxChars: number): string[] {
  if (maxChars <= 0 || text.length <= maxChars) return [text];
  const out: string[] = [];
  let current = '';
  const parts = text.split(/(\s+)/);

  for (const part of parts) {
    if (part === '') continue;

    if ((current + part).length <= maxChars) {
      current += part;
      continue;
    }

    // Flush whatever we had before this too-long part.
    if (current.length > 0) {
      out.push(current);
      current = '';
    }

    if (part.length <= maxChars) {
      current = part.trimStart();
    } else {
      // Part alone is wider than the column — break at char boundaries.
      for (let i = 0; i < part.length; i += maxChars) {
        const chunk = part.slice(i, i + maxChars);
        if (i + maxChars >= part.length) {
          current = chunk;
        } else {
          out.push(chunk);
        }
      }
    }
  }

  if (current.length > 0) out.push(current);
  return out.length > 0 ? out : [''];
}

async function layoutTable(
  block: MarkdownBlock,
  lines: LayoutLine[],
  startY: number,
  maxWidth: number,
  baseFontSize: number,
  theme: ThemeData,
  measureFn: MeasureFn,
): Promise<void> {
  const rows = block.cells ?? [];
  if (rows.length === 0) return;

  const codeFontSize = baseFontSize - 1;
  const lineHeight = codeFontSize + 4;
  const defaultFill = theme.textPrimary;
  const headerFill = theme.accent;
  const COL_SEPARATOR = '  ';
  const SEPARATOR_CHARS = COL_SEPARATOR.length;
  const INDENT_PX = 8;
  const MIN_COL_CHARS = 8;

  // Parse each cell's inline markdown so **text** and $math$ become styled spans.
  const rowsSpans: TextSpan[][][] = block.cellSpans ?? rows.map(row =>
    row.map(cell => parseInline(cell, 0)),
  );
  const plainCellText = (cellSpans: TextSpan[]): string =>
    cellSpans.map(s => s.text).join('');
  const cellHasMath = (cellSpans: TextSpan[]): boolean =>
    cellSpans.some(s => s.style === 'math' && s.math !== undefined);

  const colCount = Math.max(...rowsSpans.map(r => r.length));

  // Measure a single monospace char so we can budget the available width
  // in character columns.
  const probeFont = tableFontForSpan('normal', codeFontSize, false, theme);
  const charPixelWidth = Math.max(1, await measureFn('M', probeFont));
  const sepPixelWidth = await measureFn(COL_SEPARATOR, probeFont);
  const budgetChars = Math.max(
    MIN_COL_CHARS * colCount + SEPARATOR_CHARS * (colCount - 1),
    Math.floor((maxWidth - INDENT_PX) / charPixelWidth),
  );

  const cellCharEstimate = (cellSpans: TextSpan[]): number => {
    if (!cellHasMath(cellSpans)) return plainCellText(cellSpans).length;
    let total = 0;
    for (const s of cellSpans) {
      if (s.style === 'math' && s.math) {
        const raw = s.math.raw || s.text;
        const m = buildMathRunData(s.math.tex, s.math.display, raw, codeFontSize);
        total += m.ok ? Math.ceil(m.width / charPixelWidth) : raw.length;
      } else {
        total += s.text.length;
      }
    }
    return total;
  };

  // Natural (widest) column widths in chars.
  const naturalWidths: number[] = new Array(colCount).fill(0);
  for (const rowSpans of rowsSpans) {
    for (let c = 0; c < rowSpans.length; c++) {
      naturalWidths[c] = Math.max(naturalWidths[c], cellCharEstimate(rowSpans[c]));
    }
  }

  // Shrink columns proportionally to fit the character budget. Keep a
  // minimum width per column so no column collapses.
  const usableChars = budgetChars - SEPARATOR_CHARS * Math.max(0, colCount - 1);
  const totalNatural = naturalWidths.reduce((a, b) => a + b, 0);
  let colWidths: number[];
  if (totalNatural <= usableChars) {
    colWidths = naturalWidths.slice();
  } else {
    const minTotal = MIN_COL_CHARS * colCount;
    const elastic = Math.max(1, usableChars - minTotal);
    const extraPool = Math.max(1, totalNatural - minTotal);
    colWidths = naturalWidths.map(w => {
      const above = Math.max(0, w - MIN_COL_CHARS);
      return MIN_COL_CHARS + Math.floor((above / extraPool) * elastic);
    });
    // Re-absorb rounding drift into the widest column.
    const drift = usableChars - colWidths.reduce((a, b) => a + b, 0);
    if (drift !== 0) {
      let widestIdx = 0;
      for (let c = 1; c < colWidths.length; c++) {
        if (colWidths[c] > colWidths[widestIdx]) widestIdx = c;
      }
      colWidths[widestIdx] = Math.max(MIN_COL_CHARS, colWidths[widestIdx] + drift);
    }
  }

  // Fast lookup: which cells fit on one line and can use per-span styling.
  const fitsOnOneLine = (cellSpans: TextSpan[], cIdx: number): boolean =>
    plainCellText(cellSpans).length <= (colWidths[cIdx] ?? 0);

  let y = startY;
  for (let ri = 0; ri < rowsSpans.length; ri++) {
    const rowSpans = rowsSpans[ri];
    const isHeader = ri === 0;
    const baseFill = isHeader ? headerFill : defaultFill;

    // Pre-wrap each cell to its column's width. Cells with math keep atomic
    // math runs; one-line cells retain styled runs; multi-line text cells wrap plainly.
    type MathCellLine = { runs: StyledRun[]; widthPx: number };
    type WrapResult =
      | { styled: StyledRun[]; plainLen: number }
      | { plain: string[] }
      | { mathLines: MathCellLine[] };
    const wraps: WrapResult[] = [];

    for (let c = 0; c < rowSpans.length; c++) {
      const cellSpans = rowSpans[c];
      const colW = colWidths[c] ?? 0;
      const colPx = Math.max(charPixelWidth, colW * charPixelWidth);

      if (cellHasMath(cellSpans)) {
        const mathLines: MathCellLine[] = [];
        let curRuns: StyledRun[] = [];
        let curPx = 0;
        const flushCellLine = () => {
          while (
            curRuns.length > 0 &&
            !curRuns[curRuns.length - 1].math &&
            curRuns[curRuns.length - 1].text.trim() === ''
          ) {
            const popped = curRuns.pop()!;
            curPx = Math.max(0, curPx - popped.width);
          }
          mathLines.push({ runs: curRuns, widthPx: curPx });
          curRuns = [];
          curPx = 0;
        };

        for (const span of cellSpans) {
          if (span.style === 'math' && span.math) {
            const raw = span.math.raw || span.text;
            const mathData = buildMathRunData(span.math.tex, span.math.display, raw, codeFontSize);
            const font = tableFontForSpan(mathData.ok ? 'normal' : 'code', codeFontSize, isHeader, theme);
            const fill = mathData.ok ? (span.href ? theme.linkColor : baseFill) : theme.accent;
            if (mathData.ok) {
              const fitted = scaleMathRunData(mathData, colPx);
              if (curRuns.length > 0 && curPx + fitted.width > colPx) {
                flushCellLine();
              }
              curRuns.push({
                text: raw,
                font,
                fill,
                href: span.href,
                width: fitted.width,
                sourceStart: block.sourceStart,
                sourceEnd: block.sourceEnd,
                math: fitted,
                mathFontSize: codeFontSize,
              });
              curPx += fitted.width;
            } else {
              const fallbackWidth = await measureFn(raw, font);
              if (curRuns.length > 0 && curPx + fallbackWidth > colPx) {
                flushCellLine();
              }
              curRuns.push({
                text: raw,
                font,
                fill,
                href: span.href,
                width: fallbackWidth,
                sourceStart: block.sourceStart,
                sourceEnd: block.sourceEnd,
                math: mathData,
                mathFontSize: codeFontSize,
              });
              curPx += fallbackWidth;
            }
            continue;
          }
          if (span.text.length === 0) continue;
          const font = tableFontForSpan(span.style, codeFontSize, isHeader, theme);
          const fill = span.style === 'link'
            ? theme.linkColor
            : span.style === 'code'
              ? theme.accent
              : baseFill;
          const segs = splitIntoSegments(span.text, font, fill, span.href, block.sourceStart, block.sourceEnd);
          for (const seg of segs) {
            if (seg.isWhitespace && curRuns.length === 0) continue;
            const w = await measureFn(seg.text, seg.font);
            if (curRuns.length > 0 && curPx + w > colPx) {
              flushCellLine();
              if (seg.isWhitespace) continue;
            }
            curRuns.push({
              text: seg.text,
              font: seg.font,
              fill: seg.fill,
              href: seg.href,
              width: w,
              sourceStart: block.sourceStart,
              sourceEnd: block.sourceEnd,
            });
            curPx += w;
          }
        }
        if (curRuns.length > 0 || mathLines.length === 0) {
          flushCellLine();
        }
        wraps.push({ mathLines });
      } else if (fitsOnOneLine(cellSpans, c)) {
        const runs: StyledRun[] = [];
        for (const span of cellSpans) {
          if (span.text.length === 0) continue;
          const font = tableFontForSpan(span.style, codeFontSize, isHeader, theme);
          const fill = span.style === 'link'
            ? theme.linkColor
            : span.style === 'code'
              ? theme.accent
              : baseFill;
          const width = await measureFn(span.text, font);
          runs.push({
            text: span.text,
            font,
            fill,
            href: span.href,
            width,
            sourceStart: block.sourceStart,
            sourceEnd: block.sourceEnd,
          });
        }
        wraps.push({ styled: runs, plainLen: plainCellText(cellSpans).length });
      } else {
        wraps.push({ plain: wrapCellByChars(plainCellText(cellSpans), colW) });
      }
    }

    // Row height = tallest wrapped cell.
    const rowLineCount = Math.max(
      1,
      ...wraps.map(w => 'plain' in w ? w.plain.length : 'mathLines' in w ? w.mathLines.length : 1),
    );

    for (let li = 0; li < rowLineCount; li++) {
      const lineRuns: StyledRun[] = [];

      for (let c = 0; c < wraps.length; c++) {
        const wrap = wraps[c];
        const colW = colWidths[c] ?? 0;
        const isLastCol = c === wraps.length - 1;

        if ('mathLines' in wrap) {
          const cellLine = wrap.mathLines[li];
          let usedPx = 0;
          if (cellLine) {
            for (const run of cellLine.runs) lineRuns.push(run);
            usedPx = cellLine.widthPx;
          }
          const colPx = colW * charPixelWidth;
          const padPx = Math.max(0, colPx - usedPx);
          const totalPadPx = padPx + (isLastCol ? 0 : sepPixelWidth);
          if (totalPadPx > 0) {
            const padSpaces = Math.max(0, Math.round(padPx / charPixelWidth));
            const trailing = ' '.repeat(padSpaces) + (isLastCol ? '' : COL_SEPARATOR);
            const font = tableFontForSpan('normal', codeFontSize, isHeader, theme);
            lineRuns.push({
              text: trailing.length > 0 ? trailing : ' ',
              font,
              fill: baseFill,
              width: totalPadPx,
              sourceStart: block.sourceStart,
              sourceEnd: block.sourceEnd,
            });
          }
          continue;
        }

        let visibleLen = 0;

        if ('styled' in wrap) {
          // One-line styled cell: emit runs only on the first line;
          // subsequent wrap lines (from other cells) just see padding.
          if (li === 0) {
            for (const run of wrap.styled) lineRuns.push(run);
            visibleLen = wrap.plainLen;
          }
        } else {
          // Multi-line plain cell: pick the wrapped line for this index.
          const lineText = wrap.plain[li] ?? '';
          if (lineText.length > 0) {
            const font = tableFontForSpan('normal', codeFontSize, isHeader, theme);
            const width = await measureFn(lineText, font);
            lineRuns.push({
              text: lineText,
              font,
              fill: baseFill,
              width,
              sourceStart: block.sourceStart,
              sourceEnd: block.sourceEnd,
            });
          }
          visibleLen = lineText.length;
        }

        // Pad to column width and append the separator (unless last column).
        const padChars = Math.max(0, colW - visibleLen);
        const trailing = ' '.repeat(padChars) + (isLastCol ? '' : COL_SEPARATOR);
        if (trailing.length > 0) {
          const font = tableFontForSpan('normal', codeFontSize, isHeader, theme);
          const width = await measureFn(trailing, font);
          lineRuns.push({
            text: trailing,
            font,
            fill: baseFill,
            width,
            sourceStart: block.sourceStart,
            sourceEnd: block.sourceEnd,
          });
        }
      }

      const metrics = computeLineMetrics(lineRuns, lineHeight);
      lines.push({
        runs: lineRuns,
        y,
        height: metrics.height,
        ...(metrics.baseline !== undefined ? { baseline: metrics.baseline } : {}),
        indent: INDENT_PX,
        blockType: 'table',
        blockStart: li === 0 && ri === 0,
      });
      y += metrics.height;
    }
  }
}

async function wrapSegments(
  segments: WordSegment[],
  maxWidth: number,
  indent: number,
  lineHeight: number,
  blockType: BlockType,
  quoteBorder: boolean,
  measureFn: MeasureFn,
  lines: LayoutLine[],
  startY: number,
): Promise<void> {
  if (maxWidth <= 0 || segments.length === 0) return;

  let currentRuns: StyledRun[] = [];
  let currentWidth = 0;
  let y = startY;
  let isFirstLine = true;

  const emitLine = () => {
    // Trim trailing whitespace runs (never trim atomic math runs)
    while (
      currentRuns.length > 0 &&
      !currentRuns[currentRuns.length - 1].math &&
      currentRuns[currentRuns.length - 1].text.trim() === ''
    ) {
      currentRuns.pop();
    }
    let advance = lineHeight;
    if (currentRuns.length > 0) {
      const metrics = computeLineMetrics(currentRuns, lineHeight);
      advance = metrics.height;
      lines.push({
        runs: currentRuns,
        y,
        height: metrics.height,
        ...(metrics.baseline !== undefined ? { baseline: metrics.baseline } : {}),
        indent,
        blockType,
        blockStart: isFirstLine,
        quoteBorder: quoteBorder && isFirstLine,
      });
    }
    currentRuns = [];
    currentWidth = 0;
    y += advance;
    isFirstLine = false;
  };

  const makeRun = (seg: WordSegment, width: number, math?: MathRunData): StyledRun => ({
    text: seg.text,
    font: seg.font,
    fill: seg.fill,
    href: seg.href,
    width,
    sourceStart: seg.sourceStart,
    sourceEnd: seg.sourceEnd,
    ...(math ? { math } : {}),
    ...(seg.mathFontSize !== undefined ? { mathFontSize: seg.mathFontSize } : {}),
  });

  for (const seg of segments) {
    if (seg.isWhitespace) {
      // Skip leading whitespace on a new line
      if (currentRuns.length === 0) continue;
      const w = await measureFn(seg.text, seg.font);
      if (currentWidth + w > maxWidth) {
        emitLine();
        continue; // drop whitespace at line break
      }
      currentRuns.push(makeRun(seg, w));
      currentWidth += w;
      continue;
    }

    const w = seg.math?.ok ? seg.math.width : await measureFn(seg.text, seg.font);

    if (currentWidth + w <= maxWidth) {
      currentRuns.push(makeRun(seg, w, seg.math));
      currentWidth += w;
    } else if (currentRuns.length === 0) {
      if (seg.math?.ok) {
        // Atomic math run wider than the line: scale uniformly to fit maxWidth.
        const fitted = scaleMathRunData(seg.math, maxWidth);
        currentRuns.push(makeRun(seg, fitted.width, fitted));
        emitLine();
      } else {
        // Single word wider than line: character-level break
        await charBreakRun(seg, maxWidth, measureFn, lines, y, lineHeight, indent, blockType, isFirstLine, quoteBorder);
        y = lines.length > 0 ? lines[lines.length - 1].y + lines[lines.length - 1].height : y;
        isFirstLine = false;
      }
    } else {
      // Line is full: emit and retry this segment
      emitLine();
      // Re-process this segment on the new line
      const w2 = seg.math?.ok ? seg.math.width : await measureFn(seg.text, seg.font);
      if (w2 <= maxWidth) {
        currentRuns.push(makeRun(seg, w2, seg.math));
        currentWidth = w2;
      } else if (seg.math?.ok) {
        // Atomic math run still wider than line: scale uniformly to fit maxWidth.
        const fitted = scaleMathRunData(seg.math, maxWidth);
        currentRuns.push(makeRun(seg, fitted.width, fitted));
        emitLine();
      } else {
        // Still too wide: character-level break
        await charBreakRun(seg, maxWidth, measureFn, lines, y, lineHeight, indent, blockType, isFirstLine, quoteBorder);
        y = lines.length > 0 ? lines[lines.length - 1].y + lines[lines.length - 1].height : y;
        isFirstLine = false;
      }
    }
  }

  // Emit remaining runs
  if (currentRuns.length > 0) {
    emitLine();
  }
}

async function charBreakRun(
  seg: WordSegment,
  maxWidth: number,
  measureFn: MeasureFn,
  lines: LayoutLine[],
  startY: number,
  lineHeight: number,
  indent: number,
  blockType: BlockType,
  isFirstLine: boolean,
  quoteBorder: boolean,
): Promise<void> {
  const chars = Array.from(seg.text);
  let charLine = '';
  let charWidth = 0;
  let y = startY;

  for (const ch of chars) {
    const candidate = charLine + ch;
    const candidateWidth = await measureFn(candidate, seg.font);
    if (candidateWidth > maxWidth && charLine !== '') {
      lines.push({
        runs: [{
          text: charLine,
          font: seg.font,
          fill: seg.fill,
          href: seg.href,
          width: charWidth,
          sourceStart: seg.sourceStart,
          sourceEnd: seg.sourceEnd,
          ...(seg.math ? { math: seg.math } : {}),
          ...(seg.mathFontSize !== undefined ? { mathFontSize: seg.mathFontSize } : {}),
        }],
        y,
        height: lineHeight,
        indent,
        blockType,
        blockStart: isFirstLine && lines.length === 0,
        quoteBorder: quoteBorder && isFirstLine && lines.length === 0,
      });
      y += lineHeight;
      charLine = ch;
      charWidth = await measureFn(ch, seg.font);
      isFirstLine = false;
    } else {
      charLine = candidate;
      charWidth = candidateWidth;
    }
  }

  if (charLine) {
    lines.push({
      runs: [{
        text: charLine,
        font: seg.font,
        fill: seg.fill,
        href: seg.href,
        width: charWidth,
        sourceStart: seg.sourceStart,
        sourceEnd: seg.sourceEnd,
        ...(seg.math ? { math: seg.math } : {}),
        ...(seg.mathFontSize !== undefined ? { mathFontSize: seg.mathFontSize } : {}),
      }],
      y,
      height: lineHeight,
      indent,
      blockType,
      blockStart: isFirstLine && lines.length === 0,
      quoteBorder: quoteBorder && isFirstLine && lines.length === 0,
    });
  }
}
