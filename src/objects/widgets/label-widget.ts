/**
 * LabelWidget — a text label with optional read-only text selection.
 *
 * Renders text with optional background and configurable alignment.
 * When style.wordWrap is true, text is wrapped to fit the widget width
 * and rendered as multiple lines. Emits 'click' to dependents on mousedown
 * (useful for clickable lists, cards, and interactive label grids).
 * When href is set, renders with theme link color and underline; clicking
 * opens the URL in the user's browser (via the base class openUrl protocol).
 * When style.selectable is true, additionally enables click-drag, double-click
 * word select, triple-click line select, Shift+click, Ctrl+A, and Ctrl+C for
 * read-only selection.
 * When style.markdown is true, parses text as markdown and renders with
 * rich formatting (bold, italic, code, headings, bullets, blockquotes).
 */

import { WidgetAbject, WidgetConfig, buildFont } from './widget-abject.js';
import { wrapText } from './word-wrap.js';
import { event } from '../../core/message.js';
import { parseMarkdown } from './markdown.js';
import { fontStacks } from './widget-types.js';
import { layoutRichText, type RichTextLayout, type StyledRun } from './rich-text-layout.js';
import { renderRichTextCommands } from './markdown-render.js';
import { shapeOf } from '../../core/theme-data.js';

export class LabelWidget extends WidgetAbject {
  // Word-wrap cache
  private cachedWrappedLines: string[] | null = null;
  private cachedWrapText: string = '';
  private cachedWrapWidth: number = 0;
  private cachedWrapFontSize: number | undefined = undefined;
  private cachedWrapFont = '';
  /** The cached wrap was measured without client metrics; redo it next pass. */
  private cachedWrapProvisional = false;

  // Markdown layout cache
  private cachedRichLayout: RichTextLayout | null = null;
  private cachedRichText: string = '';
  private cachedRichWidth: number = 0;
  private cachedRichFontSize: number | undefined = undefined;
  private cachedRichFontKey = '';
  /** The cached rich layout was measured without client metrics; redo it next pass. */
  private cachedRichProvisional = false;

  // Selection state (only used when style.selectable is true)
  private cursorPos = 0;
  private selAnchor: number | null = null;
  private dragging = false;
  private lastClickTime = 0;
  private lastClickPos = 0;
  /** Clicks in quick succession at one spot: 2 selects a word, 3 a line. */
  private clickCount = 0;
  private lastSurfaceId = '';  // cached from render for use in processInput

  constructor(config: WidgetConfig) {
    super(config);
  }

  // ── Selection helpers ────────────────────────────────────────────────

  private getSelection(): { start: number; end: number } | null {
    if (this.selAnchor === null) return null;
    const a = this.selAnchor;
    const b = this.cursorPos;
    if (a === b) return null;
    return { start: Math.min(a, b), end: Math.max(a, b) };
  }

  private getSelectedText(): string {
    const sel = this.getSelection();
    if (!sel) return '';
    return this.text.substring(sel.start, sel.end);
  }

  private clearSelection(): void {
    this.selAnchor = null;
  }

  private async notifySelectionChanged(): Promise<void> {
    const selectedText = this.getSelectedText();
    this.send(event(
      this.id, this.uiServerId,
      'selectionChanged',
      { selectedText },
    ));
  }

  /**
   * Convert a click's pixel coordinates to a character offset in this.text.
   * For word-wrapped text, walks through wrapped lines to find the right position.
   * For markdown text, walks through the rich layout's runs to find the source offset.
   */
  /**
   * X offset (from the widget's left edge) where a rendered line starts,
   * honoring the label's alignment. Selection highlights and click-to-column
   * mapping must both use this — measuring from the left edge alone puts
   * them in the wrong place for right/center-aligned labels (e.g. the chat's
   * right-justified user bubbles).
   */
  private lineStartOffset(align: string, w: number, lineWidth: number, textPadding: number): number {
    if (align === 'right') return w - textPadding - lineWidth;
    if (align === 'center') return (w - lineWidth) / 2;
    return textPadding;
  }

  private async posFromClick(clickX: number, clickY: number, surfaceId: string, ox: number, oy: number): Promise<number> {
    const font = buildFont(this.style, this.theme);
    const textPadding = 4;
    const align = this.style.align ?? 'left';

    // Markdown mode: use cached rich layout to map click to source offset
    if (this.style.markdown && this.cachedRichLayout) {
      return this.posFromClickMarkdown(clickX, clickY, surfaceId, ox, oy);
    }

    if (this.style.wordWrap && this.rect.width > 0) {
      const fontSize = this.style.fontSize ?? 14;
      const lineHeight = fontSize + 4;
      const lines = await this.getWrappedLines(surfaceId, font, this.text, this.rect.width, fontSize);
      // Mirror the vertical-centering offset applied in buildDrawCommands so
      // clicks land on the right line.
      const totalTextHeight = lines.length * lineHeight;
      const yShift = Math.max(0, Math.floor((this.rect.height - totalTextHeight) / 2));
      const lineIndex = Math.max(0, Math.min(Math.floor((clickY - oy - yShift) / lineHeight), lines.length - 1));

      // Find character offset within this line, honoring alignment
      const lineText = lines[lineIndex];
      const lineWidth = lineText.length > 0 ? await this.measureText(surfaceId, lineText, font) : 0;
      const localX = clickX - ox - this.lineStartOffset(align, this.rect.width, lineWidth, textPadding);
      const colPos = await this.colFromX(localX, lineText, surfaceId, font);

      return this.wrappedPosToTextPos(lines, lineIndex, colPos);
    } else {
      // Single-line (drawn with 0 padding, aligned within the full width)
      const lineWidth = this.text.length > 0 ? await this.measureText(surfaceId, this.text, font) : 0;
      const localX = clickX - ox - this.lineStartOffset(align, this.rect.width, lineWidth, 0);
      return this.colFromX(localX, this.text, surfaceId, font);
    }
  }

  /**
   * Map click coordinates to a source text offset using the markdown layout.
   */
  private async posFromClickMarkdown(clickX: number, clickY: number, surfaceId: string, ox: number, oy: number): Promise<number> {
    const layout = this.cachedRichLayout!;
    const textPadding = 4;

    // Mirror the vertical-centering offset applied in buildMarkdownDrawCommands.
    const yShift = Math.max(0, Math.floor((this.rect.height - layout.totalHeight) / 2));
    const localY = clickY - oy - yShift;

    // Find the clicked line
    let targetLine = layout.lines[layout.lines.length - 1]; // default to last
    for (const line of layout.lines) {
      if (localY < line.y + line.height) {
        targetLine = line;
        break;
      }
    }

    // Image line: return the source offset of the image block (no text inside)
    if (targetLine.image) {
      return targetLine.image.sourceStart;
    }

    // Walk runs to find the clicked run and character offset within it
    let runX = textPadding + targetLine.indent;
    for (const run of targetLine.runs) {
      if (run.text.length === 0 && !run.math?.ok) continue;
      if (clickX - ox < runX + run.width || run === targetLine.runs[targetLine.runs.length - 1]) {
        // Click is within this run (or past the last run)
        const localX = clickX - ox - runX;
        if (run.math?.ok) {
          return localX < run.width / 2 ? run.sourceStart : run.sourceEnd;
        }
        const col = await this.colFromX(Math.max(0, localX), run.text, surfaceId, run.font);
        return Math.min(run.sourceStart + col, run.sourceEnd);
      }
      runX += run.width;
    }

    // Fallback: end of text
    return this.text.length;
  }

  /**
   * Convert (wrappedLineIndex, col) to a flat offset in this.text.
   * Walks the original text, consuming characters that match each wrapped line.
   */
  private wrappedPosToTextPos(lines: string[], targetLine: number, col: number): number {
    let textPos = 0;
    for (let i = 0; i < targetLine; i++) {
      const lineLen = lines[i].length;
      textPos += lineLen;
      // Skip whitespace between wrapped lines (the wrap boundary)
      if (textPos < this.text.length && this.text[textPos] === ' ') {
        textPos++; // consumed space at wrap boundary
      } else if (textPos < this.text.length && this.text[textPos] === '\n') {
        textPos++; // consumed newline
      }
    }
    return Math.min(textPos + col, this.text.length);
  }

  /**
   * Convert a flat text offset to (wrappedLineIndex, col) for highlight rendering.
   */
  private textPosToWrapped(lines: string[], pos: number): { line: number; col: number } {
    let textPos = 0;
    for (let i = 0; i < lines.length; i++) {
      const lineLen = lines[i].length;
      if (pos <= textPos + lineLen) {
        return { line: i, col: pos - textPos };
      }
      textPos += lineLen;
      // Skip wrap boundary character
      if (textPos < this.text.length && (this.text[textPos] === ' ' || this.text[textPos] === '\n')) {
        textPos++;
      }
    }
    return { line: lines.length - 1, col: lines[lines.length - 1]?.length ?? 0 };
  }

  /**
   * Binary search for the character column closest to a given pixel X offset.
   */
  private async colFromX(localX: number, lineText: string, surfaceId: string, font: string): Promise<number> {
    if (localX <= 0 || lineText.length === 0) return 0;

    const fullWidth = await this.measureText(surfaceId, lineText, font);
    if (localX >= fullWidth) return lineText.length;

    // Binary search
    let lo = 0;
    let hi = lineText.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const w = await this.measureText(surfaceId, lineText.substring(0, mid), font);
      if (w < localX) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    // Check if closer to lo or lo-1
    if (lo > 0) {
      const wPrev = await this.measureText(surfaceId, lineText.substring(0, lo - 1), font);
      const wCurr = await this.measureText(surfaceId, lineText.substring(0, lo), font);
      if (Math.abs(localX - wPrev) < Math.abs(localX - wCurr)) {
        return lo - 1;
      }
    }
    return lo;
  }

  /**
   * The line (between newlines in the text, not a wrapped row) around a
   * position, for triple-click selection: an address or a command on a line
   * of its own copies whole.
   */
  private lineBoundaries(pos: number): { start: number; end: number } {
    const start = pos === 0 ? 0 : this.text.lastIndexOf('\n', pos - 1) + 1;
    const next = this.text.indexOf('\n', pos);
    return { start, end: next === -1 ? this.text.length : next };
  }

  /**
   * Find word boundaries around a position for double-click word selection.
   */
  private wordBoundaries(pos: number): { start: number; end: number } {
    const isWordChar = (ch: string) => /\w/.test(ch);
    let start = pos;
    let end = pos;
    if (pos < this.text.length && isWordChar(this.text[pos])) {
      while (start > 0 && isWordChar(this.text[start - 1])) start--;
      while (end < this.text.length && isWordChar(this.text[end])) end++;
    } else {
      // Non-word character: select just that char (or adjacent non-word chars)
      while (start > 0 && !isWordChar(this.text[start - 1]) && this.text[start - 1] !== ' ') start--;
      while (end < this.text.length && !isWordChar(this.text[end]) && this.text[end] !== ' ') end++;
    }
    return { start, end };
  }

  private async getWrappedLines(surfaceId: string, font: string, text: string, width: number, fontSize: number): Promise<string[]> {
    const textPadding = 4;
    const maxWidth = width - textPadding * 2;

    if (
      this.cachedWrappedLines === null ||
      this.cachedWrapText !== text ||
      this.cachedWrapWidth !== maxWidth ||
      this.cachedWrapFontSize !== fontSize ||
      this.cachedWrapFont !== font ||
      this.cachedWrapProvisional
    ) {
      const measureFn = (t: string) => this.measureText(surfaceId, t, font);
      this.measuredWithoutMetrics = false;
      this.cachedWrappedLines = await wrapText(text, maxWidth, measureFn);
      this.cachedWrapProvisional = this.measuredWithoutMetrics;
      this.cachedWrapText = text;
      this.cachedWrapWidth = maxWidth;
      this.cachedWrapFontSize = fontSize;
      this.cachedWrapFont = font;
    }
    return this.cachedWrappedLines;
  }

  // ── Markdown layout ─────────────────────────────────────────────────

  private async getRichLayout(surfaceId: string, text: string, width: number, fontSize: number, fill: string): Promise<RichTextLayout> {
    const textPadding = 4;
    const maxWidth = width - textPadding * 2;

    if (
      this.cachedRichLayout === null ||
      this.cachedRichText !== text ||
      this.cachedRichWidth !== maxWidth ||
      this.cachedRichFontSize !== fontSize ||
      this.cachedRichFontKey !== this.richFontKey() ||
      this.cachedRichProvisional
    ) {
      const parsed = parseMarkdown(text);
      const measureFn = (t: string, font: string) => this.measureText(surfaceId, t, font);
      this.measuredWithoutMetrics = false;
      this.cachedRichLayout = await layoutRichText(
        parsed, maxWidth, measureFn, this.theme, fontSize, fill, this.imageResolver.resolveDims,
      );
      this.cachedRichProvisional = this.measuredWithoutMetrics;
      this.cachedRichText = text;
      this.cachedRichWidth = maxWidth;
      this.cachedRichFontSize = fontSize;
      this.cachedRichFontKey = this.richFontKey();
    }
    return this.cachedRichLayout;
  }

  /** The font families a rich layout was measured with (changes with the theme). */
  private richFontKey(): string {
    const f = fontStacks(this.theme);
    return `${f.body}|${f.display}|${f.mono}`;
  }

  /**
   * Drop the cached rich-text layout when a markdown image finishes resolving,
   * so the next layout pass picks up its real (decoded) dimensions instead of
   * the placeholder. The resolver callback also requests a redraw.
   */
  protected override onImageResolved(): void {
    this.cachedRichLayout = null;
  }

  /**
   * Build draw commands for markdown-rendered text.
   */
  private async buildMarkdownDrawCommands(
    surfaceId: string, ox: number, oy: number, w: number, h: number, fill: string,
  ): Promise<unknown[]> {
    const commands: unknown[] = [];
    const style = this._renderStyle;
    const text = this._renderText;
    const fontSize = style.fontSize ?? 14;
    const textPadding = 4;

    const layout = await this.getRichLayout(surfaceId, text, w, fontSize, fill);
    // Show the selection regardless of focus; otherwise the highlight blinks
    // away the moment the user moves focus to copy or click elsewhere.
    const sel = this.style.selectable ? this.getSelection() : null;

    // Clip to prevent overflow
    commands.push({ type: 'save', surfaceId, params: {} });
    commands.push({ type: 'clip', surfaceId, params: { x: ox, y: oy, width: w, height: h } });

    // Vertically center the text block within the label rect when the rect
    // has extra height (e.g., bubble-style labels with surrounding padding).
    const yShift = Math.max(0, Math.floor((h - layout.totalHeight) / 2));

    // Viewport-level culling: a parent scrolling layout may pass an absolute
    // surface clip so we can skip emitting commands for lines outside the
    // visible scroll area. Big win for tall markdown bubbles partly visible
    // at the top/bottom of the scroll viewport.
    const clip = this._renderViewportClip;

    const lineCommands = await renderRichTextCommands(layout, {
      surfaceId, ox, oy, width: w, height: h,
      theme: this.theme,
      drawableUrl: (u) => this.imageResolver.drawableUrl(u),
      yShift, textPadding,
      viewportClip: clip,
      selection: sel,
      measure: (t, font) => this.measureText(surfaceId, t, font),
    });
    for (const c of lineCommands) commands.push(c);

    commands.push({ type: 'restore', surfaceId, params: {} });
    return commands;
  }

  // ── Draw commands ────────────────────────────────────────────────────

  protected async buildDrawCommands(surfaceId: string, ox: number, oy: number): Promise<unknown[]> {
    // Cache surfaceId so processInput can use it for measureText
    this.lastSurfaceId = surfaceId;

    // Use render-time snapshots for consistency across await points
    const text = this._renderText;
    const commands: unknown[] = [];
    const w = this._renderRect.width;
    const h = this._renderRect.height;
    const style = this._renderStyle;
    const font = buildFont(style, this.theme);
    const radius = style.radius ?? this.theme.widgetRadius;

    if (style.background) {
      commands.push({
        type: 'rect',
        surfaceId,
        params: { x: ox, y: oy, width: w, height: h, fill: style.background, radius },
      });
    }

    const align = style.align ?? 'left';
    const isLink = !!this.href;
    const fill = isLink ? (style.color ?? this.theme.linkColor) : (style.color ?? this.theme.textPrimary);
    const sel = this.style.selectable ? this.getSelection() : null;

    // Markdown rendering path
    if (style.markdown && w > 0) {
      if (style.background) {
        // background already pushed above
      }
      const mdCommands = await this.buildMarkdownDrawCommands(surfaceId, ox, oy, w, h, fill);
      commands.push(...mdCommands);
      return commands;
    }

    if (style.wordWrap && w > 0) {
      // Multi-line word-wrap rendering
      const fontSize = style.fontSize ?? 14;
      const lineHeight = fontSize + 4;
      const textPadding = 4;

      const lines = await this.getWrappedLines(surfaceId, font, text, w, fontSize);

      // Clip to prevent overflow
      commands.push({ type: 'save', surfaceId, params: {} });
      commands.push({
        type: 'clip',
        surfaceId,
        params: { x: ox, y: oy, width: w, height: h },
      });

      // Compute selection line/col positions for highlight.
      // We intentionally don't gate on `this.focused` — once the user has
      // selected text they expect the highlight to remain visible while
      // they move the mouse over to a Copy button, switch focus to a
      // sibling, etc. A future "dim selection while unfocused" tweak can
      // multiply the fill alpha; right now keeping the selection visible
      // is the more important fix.
      let selStart: { line: number; col: number } | null = null;
      let selEnd: { line: number; col: number } | null = null;
      if (sel) {
        selStart = this.textPosToWrapped(lines, sel.start);
        selEnd = this.textPosToWrapped(lines, sel.end);
      }

      // Vertically center the text block when the label rect has extra height
      // (so bubble-style labels with surrounding padding look balanced).
      const totalTextHeight = lines.length * lineHeight;
      const yShift = Math.max(0, Math.floor((h - totalTextHeight) / 2));

      // Viewport-level culling — see comments in buildMarkdownDrawCommands.
      const clip = this._renderViewportClip;

      for (let i = 0; i < lines.length; i++) {
        const lineY = oy + yShift + i * lineHeight;
        const textY = lineY + lineHeight * 0.7;
        if (textY - lineHeight > oy + h) break; // past bottom edge
        if (clip && (lineY + lineHeight < clip.top || lineY > clip.bottom)) continue;

        // Selection highlight for this line, anchored where the aligned
        // line actually renders (not the widget's left edge)
        if (selStart && selEnd && i >= selStart.line && i <= selEnd.line) {
          const lineWidth = lines[i].length > 0
            ? await this.measureText(surfaceId, lines[i], font) : 0;
          const lineX = ox + this.lineStartOffset(align, w, lineWidth, textPadding);
          let selStartX = lineX;
          let selEndX = lineX + lineWidth;

          if (i === selStart.line) {
            const beforeStart = lines[i].substring(0, selStart.col);
            selStartX = lineX + (beforeStart.length > 0
              ? await this.measureText(surfaceId, beforeStart, font) : 0);
          }
          if (i === selEnd.line) {
            const beforeEnd = lines[i].substring(0, selEnd.col);
            selEndX = lineX + (beforeEnd.length > 0
              ? await this.measureText(surfaceId, beforeEnd, font) : 0);
          }

          if (selEndX > selStartX) {
            commands.push({
              type: 'rect',
              surfaceId,
              params: {
                x: selStartX, y: lineY,
                width: selEndX - selStartX, height: lineHeight,
                fill: this.theme.selectionBg,
              },
            });
          }
        }

        let textX: number;
        if (align === 'center') {
          textX = ox + w / 2;
        } else if (align === 'right') {
          textX = ox + w - textPadding;
        } else {
          textX = ox + textPadding;
        }

        commands.push({
          type: 'text',
          surfaceId,
          params: {
            x: textX,
            y: textY,
            text: lines[i],
            font,
            fill,
            align,
            baseline: 'alphabetic',
          },
        });

        // Underline for link labels (word-wrapped)
        if (isLink && lines[i].length > 0) {
          const lineWidth = await this.measureText(surfaceId, lines[i], font);
          let lineX = textX;
          if (align === 'center') lineX -= lineWidth / 2;
          else if (align === 'right') lineX -= lineWidth;
          const underY = textY + 2;
          commands.push({
            type: 'line',
            surfaceId,
            params: { x1: lineX, y1: underY, x2: lineX + lineWidth, y2: underY, stroke: fill, lineWidth: 2 },
          });
        }
      }

      commands.push({ type: 'restore', surfaceId, params: {} });
    } else {
      // Single-line rendering

      // Selection highlight (single-line). Same focus-gate removal as
      // the wrapped path above; anchored to the aligned text start.
      if (sel) {
        const fullWidth = this.text.length > 0
          ? await this.measureText(surfaceId, this.text, font) : 0;
        const lineX = ox + this.lineStartOffset(align, w, fullWidth, 0);
        const beforeStart = this.text.substring(0, sel.start);
        const beforeEnd = this.text.substring(0, sel.end);
        const startX = lineX + (beforeStart.length > 0
          ? await this.measureText(surfaceId, beforeStart, font) : 0);
        const endX = lineX + (beforeEnd.length > 0
          ? await this.measureText(surfaceId, beforeEnd, font) : 0);
        if (endX > startX) {
          commands.push({
            type: 'rect',
            surfaceId,
            params: {
              x: startX, y: oy + 2,
              width: endX - startX, height: h - 4,
              fill: this.theme.selectionBg,
            },
          });
        }
      }

      let textX: number;
      if (align === 'center') {
        textX = ox + w / 2;
      } else if (align === 'right') {
        textX = ox + w;
      } else {
        textX = ox;
      }

      // Display-face labels (section headings) get poster tracking; the
      // text itself stays exactly as supplied.
      // Selectable labels keep default spacing so hit-testing stays exact.
      const tracked = style.fontFamily === 'display' && !this.style.selectable && !isLink;
      if (tracked) {
        commands.push({ type: 'save', surfaceId, params: {} });
        commands.push({ type: 'letterSpacing', surfaceId, params: { value: `${shapeOf(this.theme).titleTracking * 0.5}px` } });
      }
      commands.push({
        type: 'text',
        surfaceId,
        params: {
          x: textX,
          y: oy + h / 2,
          text: this.text,
          font,
          fill,
          align,
          baseline: 'middle',
        },
      });
      if (tracked) commands.push({ type: 'restore', surfaceId, params: {} });

      // Underline for link labels
      if (isLink && text.length > 0) {
        const textWidth = await this.measureText(surfaceId, text, font);
        let lineX = textX;
        if (align === 'center') lineX -= textWidth / 2;
        else if (align === 'right') lineX -= textWidth;
        const lineY = oy + h / 2 + (style.fontSize ?? 14) * 0.35;
        commands.push({
          type: 'line',
          surfaceId,
          params: { x1: lineX, y1: lineY, x2: lineX + textWidth, y2: lineY, stroke: fill, lineWidth: 2 },
        });
      }
    }

    return commands;
  }

  // ── Markdown hit-testing ────────────────────────────────────────────

  /**
   * Find the styled run at the given click coordinates in the cached markdown layout.
   * Returns the run if found, or null.
   */
  private runAtClick(clickX: number, clickY: number): StyledRun | null {
    const layout = this.cachedRichLayout;
    if (!layout) return null;
    const textPadding = 4;

    // Account for the vertical-centering offset applied in buildMarkdownDrawCommands.
    const yShift = Math.max(0, Math.floor((this.rect.height - layout.totalHeight) / 2));
    const localY = clickY - yShift;

    for (const line of layout.lines) {
      if (localY < line.y || localY >= line.y + line.height) continue;
      let runX = textPadding + line.indent;
      for (const run of line.runs) {
        if (run.text.length === 0 && !run.math?.ok) continue;
        if (clickX >= runX && clickX < runX + run.width) {
          return run;
        }
        runX += run.width;
      }
      return null; // clicked on this line but past all runs
    }
    return null;
  }

  // ── Input handling ───────────────────────────────────────────────────

  protected async processInput(input: Record<string, unknown>): Promise<{ consumed: boolean }> {
    if (!this.style.selectable) {
      // Emit click to dependents so Abjects that called addDependent
      // can react to label clicks (e.g. clickable contact card lists)
      if (input.type === 'mousedown') {
        this.changed('click', this.text);
        // Markdown inline link: open URL on click
        if (this.style.markdown && this.cachedRichLayout) {
          const x = input.x as number ?? 0;
          const y = input.y as number ?? 0;
          const run = this.runAtClick(x, y);
          if (run?.href) {
            this.send(event(this.id, this.uiServerId, 'openUrl', { url: run.href }));
            return { consumed: true };
          }
        }
      }
      return { consumed: false };
    }

    const type = input.type as string;
    const surfaceId = this.lastSurfaceId;
    const modifiers = input.modifiers as { shift: boolean; ctrl: boolean; alt: boolean; meta: boolean } | undefined;

    if (type === 'mousedown') {
      const x = input.x as number ?? 0;
      const y = input.y as number ?? 0;

      // We need ox/oy for posFromClick — use 0,0 since coordinates are already local to widget
      const clickPos = await this.posFromClick(x, y, surfaceId, 0, 0);

      const now = Date.now();
      const repeated = (now - this.lastClickTime) < 400 && Math.abs(clickPos - this.lastClickPos) <= 1;
      this.clickCount = repeated ? this.clickCount + 1 : 1;
      this.lastClickTime = now;
      this.lastClickPos = clickPos;

      if (this.clickCount >= 3) {
        // Triple-click: select the line
        const { start, end } = this.lineBoundaries(clickPos);
        this.selAnchor = start;
        this.cursorPos = end;
        await this.notifySelectionChanged();
      } else if (this.clickCount === 2) {
        // Double-click: select word
        const { start, end } = this.wordBoundaries(clickPos);
        this.selAnchor = start;
        this.cursorPos = end;
        await this.notifySelectionChanged();
      } else if (modifiers?.shift) {
        // Shift+click: extend selection
        if (this.selAnchor === null) {
          this.selAnchor = this.cursorPos;
        }
        this.cursorPos = clickPos;
        await this.notifySelectionChanged();
      } else {
        // Regular click: set cursor, clear selection
        this.clearSelection();
        this.cursorPos = clickPos;
        this.selAnchor = clickPos; // anchor for drag
        this.dragging = true;
        await this.notifySelectionChanged();

        // Markdown inline link: open URL on single click
        if (this.style.markdown && this.cachedRichLayout) {
          const run = this.runAtClick(x, y);
          if (run?.href) {
            this.send(event(this.id, this.uiServerId, 'openUrl', { url: run.href }));
          }
        }
      }

      await this.requestRedraw();
      return { consumed: true };
    }

    if (type === 'mousemove') {
      if (!this.dragging) return { consumed: false };

      const x = input.x as number ?? 0;
      const y = input.y as number ?? 0;
      const clickPos = await this.posFromClick(x, y, surfaceId, 0, 0);
      this.cursorPos = clickPos;
      await this.notifySelectionChanged();
      await this.requestRedraw();
      return { consumed: true };
    }

    if (type === 'mouseup') {
      if (this.dragging) {
        this.dragging = false;
        // If anchor equals cursor after drag, clear selection (was just a click)
        if (this.selAnchor === this.cursorPos) {
          this.clearSelection();
          await this.notifySelectionChanged();
        }
      }
      return { consumed: true };
    }

    if (type === 'keydown') {
      const key = input.key as string;
      const ctrl = modifiers?.ctrl ?? false;
      const meta = modifiers?.meta ?? false;
      const shift = modifiers?.shift ?? false;

      // Ctrl+A: select all
      if (key === 'a' && (ctrl || meta)) {
        this.selAnchor = 0;
        this.cursorPos = this.text.length;
        await this.notifySelectionChanged();
        await this.requestRedraw();
        return { consumed: true };
      }

      // Ctrl+C: consumed (UIServer handles actual clipboard via selectionChanged)
      if (key === 'c' && (ctrl || meta)) {
        return { consumed: true };
      }

      // Arrow keys with shift: extend selection
      if (key === 'ArrowLeft') {
        if (shift) {
          if (this.selAnchor === null) this.selAnchor = this.cursorPos;
          if (this.cursorPos > 0) this.cursorPos--;
          await this.notifySelectionChanged();
        } else if (this.getSelection()) {
          this.cursorPos = this.getSelection()!.start;
          this.clearSelection();
          await this.notifySelectionChanged();
        }
        await this.requestRedraw();
        return { consumed: true };
      }

      if (key === 'ArrowRight') {
        if (shift) {
          if (this.selAnchor === null) this.selAnchor = this.cursorPos;
          if (this.cursorPos < this.text.length) this.cursorPos++;
          await this.notifySelectionChanged();
        } else if (this.getSelection()) {
          this.cursorPos = this.getSelection()!.end;
          this.clearSelection();
          await this.notifySelectionChanged();
        }
        await this.requestRedraw();
        return { consumed: true };
      }

      // Home/End with shift
      if (key === 'Home') {
        if (shift) {
          if (this.selAnchor === null) this.selAnchor = this.cursorPos;
          this.cursorPos = 0;
          await this.notifySelectionChanged();
        } else {
          this.cursorPos = 0;
          this.clearSelection();
          await this.notifySelectionChanged();
        }
        await this.requestRedraw();
        return { consumed: true };
      }

      if (key === 'End') {
        if (shift) {
          if (this.selAnchor === null) this.selAnchor = this.cursorPos;
          this.cursorPos = this.text.length;
          await this.notifySelectionChanged();
        } else {
          this.cursorPos = this.text.length;
          this.clearSelection();
          await this.notifySelectionChanged();
        }
        await this.requestRedraw();
        return { consumed: true };
      }

      return { consumed: false };
    }

    return { consumed: false };
  }

  /**
   * Natural height of the current text at the current width, or null before
   * the first layout pass has populated a cache. Includes the 4px text padding
   * on both edges so a rect of exactly this height renders without clipping.
   * Consumed by ContentBlockWidget's contentHeight reporting.
   */
  protected naturalContentHeight(): number | null {
    const textPadding = 4;
    if (this.style.markdown && this.cachedRichLayout) {
      return this.cachedRichLayout.totalHeight + textPadding * 2;
    }
    if (this.style.wordWrap && this.cachedWrappedLines) {
      const fontSize = this.style.fontSize ?? 14;
      return this.cachedWrappedLines.length * (fontSize + 4) + textPadding * 2;
    }
    return null;
  }

  protected getWidgetValue(): string {
    return this.text;
  }

  protected applyUpdate(updates: Record<string, unknown>): void {
    // Geometry-only updates (rect moves/resizes) keep the caches: both are
    // keyed on (text, width, fontSize), so an unchanged width reuses the
    // layout as-is and a changed width recomputes on the next render.
    // Invalidating here made every window resize re-flow every label,
    // including vertical-only resizes where nothing changed.
    if (updates.text === undefined && updates.style === undefined) return;
    this.cachedWrappedLines = null;
    this.cachedRichLayout = null;
    // Clear selection when text changes
    this.cursorPos = 0;
    this.selAnchor = null;
    this.dragging = false;
  }
}
