/**
 * Shared types and constants for widget Abjects.
 */

import { AbjectId, InterfaceId } from '../../core/types.js';
import type { ThemeData } from '../../core/theme-data.js';

// Re-export ThemeData and default theme constants from core (canonical source)
export type { ThemeData } from '../../core/theme-data.js';
export { MIDNIGHT_BLOOM, ARCANE_GRIMOIRE, AGITPROP, RED_WEDGE, DEFAULT_THEME } from '../../core/theme-data.js';

// ── Interface IDs ──────────────────────────────────────────────────────────

export const WIDGET_INTERFACE: InterfaceId = 'abjects:widget' as InterfaceId;
export const WINDOW_INTERFACE: InterfaceId = 'abjects:window' as InterfaceId;
export const LAYOUT_INTERFACE: InterfaceId = 'abjects:layout' as InterfaceId;
export const CANVAS_INTERFACE: InterfaceId = 'abjects:canvas' as InterfaceId;

// ── Types ──────────────────────────────────────────────────────────────────

/**
 * A button's trailing icon action (a row's favorite star, say). It shows
 * while the pointer is over the row, or always with `atRest`; a press on it
 * fires the 'accessory' aspect instead of 'click'.
 */
export interface ButtonAccessory {
  /** A built-in vector icon name (ui/icons.ts IconName). */
  icon: string;
  /** Tooltip shown while the pointer is over the accessory. */
  tooltip?: string;
  /** Keep it visible when the pointer is elsewhere (a state worth seeing, like a set favorite). */
  atRest?: boolean;
  /** Ink at rest; defaults to the theme's accent. */
  color?: string;
}

export interface WidgetStyle {
  color?: string;
  background?: string;
  borderColor?: string;
  fontSize?: number;
  fontWeight?: 'normal' | 'bold';
  align?: 'left' | 'center' | 'right';
  fontFamily?: 'body' | 'display' | 'mono';  // font stack to use; defaults to body
  radius?: number;
  wordWrap?: boolean;
  disabled?: boolean;
  visible?: boolean;  // default true; when false, widget renders nothing and ignores input
  selectable?: boolean;  // labels only: enable text selection (read-only)
  markdown?: boolean;    // labels only: parse text as markdown and render with rich formatting
  syntaxHighlight?: boolean;  // textArea only: colorize JavaScript tokens
  flat?: boolean;  // buttons only: quiet row (sidebar/toolbar item) — no depth gradient, bevel, or border; hover/press feedback only
  tooltip?: string;  // buttons: hover tooltip text, shown after a dwell as a pop-out beside the button (popout.ts) that may cross the window edge
  icon?: string;  // buttons and single-line text inputs: a built-in vector icon name (ui/icons.ts IconName) drawn before the text; unknown names are ignored
  accessory?: ButtonAccessory;  // buttons only: a small icon action at the row's right end; clicking it fires 'accessory' instead of 'click'
  clearable?: boolean;  // single-line text inputs: a clear mark at the right end while there is text; it, and Escape, empty the field
  caption?: string;  // buttons only: a smaller second line under the text (a tile's subtitle); the text then sits on the first line
  enter?: 'rise';  // any widget: fade in and rise a few pixels the first time it is drawn
}

export type WidgetType = 'label' | 'markdown' | 'contentBlock' | 'button' | 'textInput' | 'textArea' | 'checkbox' | 'progress' | 'divider' | 'select' | 'canvas' | 'tabBar' | 'slider' | 'image' | 'themeSwatch' | 'goalProgress' | 'list' | 'tree' | 'splitPane' | 'table' | 'form' | 'chart' | 'video' | 'nodeGraph' | 'slot' | 'modePicker';

// ── Size/rect input normalization ───────────────────────────────────────────
// Across the UI, `w`/`h` are the canonical size fields (the canvas draw schema
// uses them). `width`/`height` are accepted everywhere as backwards-compatible
// aliases. Callers may send either; these helpers resolve to the internal Rect
// representation, which keeps width/height. Internals are unchanged.

/** A size/rect from a caller: w/h preferred, width/height accepted. */
export interface SizeInput {
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  width?: number;
  height?: number;
}

/** Resolve caller w/h (preferred) or width/height (legacy) to a partial size. */
export function resolveWH(o: SizeInput | undefined): { width?: number; height?: number } {
  if (!o) return {};
  const width = o.w ?? o.width;
  const height = o.h ?? o.height;
  const out: { width?: number; height?: number } = {};
  if (width !== undefined) out.width = width;
  if (height !== undefined) out.height = height;
  return out;
}

/** Resolve a caller rect (w/h or width/height) to a full Rect; missing → 0. */
export function coerceRect(r: SizeInput | undefined): { x: number; y: number; width: number; height: number } {
  const s = resolveWH(r);
  return { x: r?.x ?? 0, y: r?.y ?? 0, width: s.width ?? 0, height: s.height ?? 0 };
}

/**
 * Main-axis fallback for a fixed/preferred layout child that supplied no
 * preferredSize. Layout children default to the 'preferred' policy, so a bare
 * { widgetId } entry used to resolve to 0px — every such sibling rendered
 * invisible, stacked at the container origin (the classic LLM-built "crunched
 * window"). A small visible default turns that authoring mistake into a
 * squeezed-but-readable UI instead of a blank one. Explicit sizes are still
 * the correct way to lay out children.
 */
export const DEFAULT_CHILD_HEIGHT = 24;
export const DEFAULT_CHILD_WIDTH = 100;

// ── Draw commands ──────────────────────────────────────────────────────────

/**
 * The complete draw-command vocabulary executed by the Compositor. Single
 * source of truth: the Compositor derives its DrawCommand type from it, and
 * CanvasWidget validates incoming `draw` calls against it (the Compositor
 * skips unknown types silently, which used to produce blank canvases).
 *
 * Two dialects coexist:
 * - High-level self-contained shapes (rect, text, circle, ...) where one
 *   command carries geometry plus fill/stroke styling.
 * - The standard HTML5 Canvas 2D API: every context method is a command
 *   (params named after the MDN argument names — see CANVAS_CTX_METHODS)
 *   and every settable context property is a command taking { value }
 *   (see CANVAS_CTX_PROPERTIES). Commands execute in order against a
 *   stateful context, so beginPath/moveTo/lineTo/fill works as in a
 *   browser.
 */
export const DRAW_COMMAND_TYPES = [
  // High-level self-contained shapes
  'rect', 'text', 'markdown', 'line', 'image', 'imageUrl', 'videoFrame', 'clear', 'path',
  'save', 'restore', 'clip', 'translate',
  'circle', 'arc', 'ellipse', 'polygon', 'rotate', 'scale',
  'globalAlpha', 'shadow', 'setLineDash', 'linearGradient', 'radialGradient',
  'conicGradient', 'bezierCurve', 'quadraticCurve',
  // Canvas 2D API methods
  'clearRect', 'fillRect', 'strokeRect',
  'fillText', 'strokeText',
  'beginPath', 'closePath', 'moveTo', 'lineTo',
  'bezierCurveTo', 'quadraticCurveTo', 'arcTo', 'roundRect',
  'fill', 'stroke',
  'transform', 'setTransform', 'resetTransform', 'reset',
  'drawImage', 'putImageData',
  // Canvas 2D API settable properties, as { value } commands
  'fillStyle', 'strokeStyle', 'lineWidth', 'lineCap', 'lineJoin',
  'miterLimit', 'lineDashOffset',
  'font', 'textAlign', 'textBaseline', 'direction',
  'letterSpacing', 'wordSpacing', 'fontKerning', 'fontStretch', 'textRendering',
  'globalCompositeOperation', 'filter',
  'imageSmoothingEnabled', 'imageSmoothingQuality',
  'shadowColor', 'shadowBlur', 'shadowOffsetX', 'shadowOffsetY',
] as const;

export type DrawCommandType = typeof DRAW_COMMAND_TYPES[number];

/**
 * Canvas 2D context methods executed by generic pass-through: each entry maps
 * the method name to its ordered argument names (MDN names). The command's
 * params object supplies arguments by name; trailing undefined optionals are
 * dropped before the call. Methods with bespoke handling in the Compositor
 * (arc, ellipse, clip, fill, stroke, drawImage, ...) are not listed here.
 */
export const CANVAS_CTX_METHODS: Partial<Record<DrawCommandType, readonly string[]>> = {
  clearRect: ['x', 'y', 'width', 'height'],
  fillRect: ['x', 'y', 'width', 'height'],
  strokeRect: ['x', 'y', 'width', 'height'],
  fillText: ['text', 'x', 'y', 'maxWidth'],
  strokeText: ['text', 'x', 'y', 'maxWidth'],
  beginPath: [],
  closePath: [],
  moveTo: ['x', 'y'],
  lineTo: ['x', 'y'],
  bezierCurveTo: ['cp1x', 'cp1y', 'cp2x', 'cp2y', 'x', 'y'],
  quadraticCurveTo: ['cpx', 'cpy', 'x', 'y'],
  arcTo: ['x1', 'y1', 'x2', 'y2', 'radius'],
  roundRect: ['x', 'y', 'width', 'height', 'radii'],
  transform: ['a', 'b', 'c', 'd', 'e', 'f'],
  setTransform: ['a', 'b', 'c', 'd', 'e', 'f'],
  resetTransform: [],
};

/**
 * Canvas 2D context settable properties accepted as commands with a single
 * { value } param, e.g. { type: 'fillStyle', params: { value: '#f00' } }.
 * fillStyle/strokeStyle also accept a gradient descriptor object as value
 * ({ x0, y0, x1, y1, stops } linear; { cx0, cy0, r0, cx1, cy1, r1, stops }
 * radial; { startAngle, cx, cy, stops } conic).
 */
export const CANVAS_CTX_PROPERTIES: readonly DrawCommandType[] = [
  'fillStyle', 'strokeStyle', 'lineWidth', 'lineCap', 'lineJoin',
  'miterLimit', 'lineDashOffset',
  'font', 'textAlign', 'textBaseline', 'direction',
  'letterSpacing', 'wordSpacing', 'fontKerning', 'fontStretch', 'textRendering',
  'globalCompositeOperation', 'filter',
  'imageSmoothingEnabled', 'imageSmoothingQuality',
  'shadowColor', 'shadowBlur', 'shadowOffsetX', 'shadowOffsetY',
];

/**
 * Canvas API names that cannot be commands (they return values, which a
 * fire-and-forget draw batch has no way to deliver), mapped to the closest
 * supported equivalent. Used to build actionable rejection messages.
 */
export const DRAW_COMMAND_ALIASES: Record<string, string> = {
  measureText: 'no equivalent — estimate from font size, or pass maxWidth to fillText/text',
  getImageData: 'no equivalent — draw commands cannot return pixel data',
  createImageData: 'putImageData with params {data: <RGBA number array>, width, height, dx, dy}',
  createPattern: 'no equivalent — use imageUrl, or a gradient value on fillStyle',
  createLinearGradient: 'linearGradient with params {x0, y0, x1, y1, stops}, or fillStyle with a gradient descriptor value',
  createRadialGradient: 'radialGradient with params {cx0, cy0, r0, cx1, cy1, r1, stops}, or fillStyle with a gradient descriptor value',
  createConicGradient: 'conicGradient with params {startAngle, cx, cy, stops}, or fillStyle with a gradient descriptor value',
  isPointInPath: 'no equivalent — draw commands cannot return values; hit-test in your own code',
  isPointInStroke: 'no equivalent — draw commands cannot return values; hit-test in your own code',
  getTransform: 'no equivalent — track your transform in your own code',
  getLineDash: 'no equivalent — track dash state in your own code',
};

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

// ── Constants ──────────────────────────────────────────────────────────────

// The design's three font families: a humanist sans body, a condensed display
// face for titles and headings, and a mono. Defined once here so every widget
// that builds an ad-hoc font string stays in the same family. Themes carry the
// same faces in their type tokens; these are the fallbacks when no theme is at hand.
export const BODY_FONT_STACK = '"PT Sans", "Helvetica Neue", Arial, sans-serif';
export const DISPLAY_FONT_STACK = '"Oswald", "PT Sans Narrow", "Arial Narrow", sans-serif';
export const MONO_FONT_STACK = '"JetBrains Mono", "Spline Sans Mono", monospace';

export const WIDGET_FONT = `14px ${BODY_FONT_STACK}`;
export const TITLE_FONT = `600 15px ${DISPLAY_FONT_STACK}`;
export const CODE_FONT = `13px ${MONO_FONT_STACK}`;

/** The three font families a theme renders with. */
export interface FontStacks {
  body: string;
  display: string;
  mono: string;
}

/** A theme's font families, read from its type tokens. */
export function fontStacks(theme?: ThemeData): FontStacks {
  const t = theme?.tokens?.type;
  return {
    body: t?.body.font ?? BODY_FONT_STACK,
    display: t?.display.font ?? DISPLAY_FONT_STACK,
    mono: t?.code.font ?? MONO_FONT_STACK,
  };
}

/** Default widget text font for a theme. */
export function widgetFont(theme?: ThemeData): string {
  return `14px ${fontStacks(theme).body}`;
}

/** Window title font for a theme, from its title type token. */
export function titleFont(theme?: ThemeData): string {
  const t = theme?.tokens?.type?.title;
  return t ? `${t.weight} ${t.size}px ${t.font}` : TITLE_FONT;
}

/** Code font for a theme. */
export function codeFont(theme?: ThemeData): string {
  return `13px ${fontStacks(theme).mono}`;
}

export const DEFAULT_LINE_HEIGHT = 18;
export const TITLE_BAR_HEIGHT = 36;
export const EDGE_SIZE = 10;

// ── Layout Types ──────────────────────────────────────────────────────────

export type SizePolicy = 'fixed' | 'preferred' | 'expanding';

export interface LayoutChildConfig {
  widgetId: AbjectId;
  sizePolicy?: { horizontal?: SizePolicy; vertical?: SizePolicy };
  preferredSize?: { width?: number; height?: number };
  alignment?: 'left' | 'center' | 'right';
  stretch?: number;
}

export interface SpacerConfig {
  type: 'spacer';
  stretch?: number;
}

/**
 * Optional card/panel styling for a layout container. When set, the layout
 * paints a rounded background and/or border spanning its full rect before
 * delegating to children. Field names match WidgetStyle so the existing
 * theme-remap path (remapStyleColors) handles `background`/`borderColor` on a
 * theme change. `borderWidth` is width-only (not theme-dependent). With no
 * LayoutStyle set, a layout stays invisible exactly as before. Card padding is
 * the layout's existing `margins` — there is no separate padding field.
 */
export interface LayoutStyle {
  background?: string;
  borderColor?: string;
  borderWidth?: number;
  radius?: number;
}

// ── Color Utilities ───────────────────────────────────────────────────

/**
 * Lighten a hex color by bumping each RGB channel. The amount is rounded so
 * fractional values stay valid hex.
 */
export function lightenColor(hex: string, amount = 20): string {
  const amt = Math.round(amount);
  const c = hex.replace('#', '');
  const r = Math.min(255, parseInt(c.substring(0, 2), 16) + amt);
  const g = Math.min(255, parseInt(c.substring(2, 4), 16) + amt);
  const b = Math.min(255, parseInt(c.substring(4, 6), 16) + amt);
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

/**
 * Darken a hex color by reducing each RGB channel. The amount is rounded so
 * fractional values stay valid hex.
 */
export function darkenColor(hex: string, amount = 20): string {
  const amt = Math.round(amount);
  const c = hex.replace('#', '');
  const r = Math.max(0, parseInt(c.substring(0, 2), 16) - amt);
  const g = Math.max(0, parseInt(c.substring(2, 4), 16) - amt);
  const b = Math.max(0, parseInt(c.substring(4, 6), 16) - amt);
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

/**
 * Convert a hex color (#rgb or #rrggbb) into an `rgba(...)` string at the given
 * alpha. Lets theme-driven chrome (window accent line, focus rings) derive
 * translucent strokes from a solid `theme.accent` instead of hardcoding colors.
 * If the input is already an rgb()/rgba() string it is returned unchanged.
 */
export interface GradientStopSpec {
  offset: number;
  color: string;
}

/**
 * Gradient descriptor accepted as a fillStyle/strokeStyle value by the
 * Compositor: { x0, y0, x1, y1, stops } linear, { cx0, cy0, r0, cx1, cy1,
 * r1, stops } radial, { startAngle, cx, cy, stops } conic.
 */
export type GradientSpec = Record<string, unknown> & { stops: GradientStopSpec[] };

/**
 * Command sequence that fills (and optionally strokes) a rounded rectangle
 * with a gradient. Uses the canvas-API dialect because a gradient descriptor
 * set via fillStyle survives for the fill() call, whereas a shape command's
 * own fill param would overwrite it with a solid color. radii may be a single
 * number or per-corner [topLeft, topRight, bottomRight, bottomLeft].
 */
export function gradientRect(surfaceId: string, opts: {
  x: number;
  y: number;
  width: number;
  height: number;
  radii?: number | number[];
  gradient: GradientSpec;
  stroke?: string;
  lineWidth?: number;
}): unknown[] {
  const commands: unknown[] = [
    { type: 'save', surfaceId, params: {} },
    { type: 'fillStyle', surfaceId, params: { value: opts.gradient } },
    { type: 'beginPath', surfaceId, params: {} },
    { type: 'roundRect', surfaceId, params: { x: opts.x, y: opts.y, width: opts.width, height: opts.height, radii: opts.radii ?? 0 } },
    { type: 'fill', surfaceId, params: {} },
  ];
  if (opts.stroke) {
    commands.push({ type: 'stroke', surfaceId, params: { strokeStyle: opts.stroke, lineWidth: opts.lineWidth ?? 1 } });
  }
  commands.push({ type: 'restore', surfaceId, params: {} });
  return commands;
}

export function withAlpha(color: string, alpha: number): string {
  if (!color.startsWith('#')) return color;
  let c = color.slice(1);
  if (c.length === 3) c = c.split('').map((ch) => ch + ch).join('');
  const r = parseInt(c.substring(0, 2), 16);
  const g = parseInt(c.substring(2, 4), 16);
  const b = parseInt(c.substring(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// ── Design draw vocabulary ──────────────────────────────────────────────
//
// Shared command builders for the design's shape language (see ShapeTokens in
// core/theme-data.ts). Every helper stays inside the rect
// it is given: a widget's surface slot is exactly its rect, so anything drawn
// outside would be clipped or would paint over a neighbour.

type Cmd = { type: string; surfaceId: string; params: Record<string, unknown> };

/**
 * A stroked frame whose outer edge sits exactly on the rect (canvas strokes
 * straddle the path, so the path is inset by half the line width).
 */
export function inkFrame(
  surfaceId: string,
  r: { x: number; y: number; width: number; height: number },
  color: string,
  lineWidth: number,
): Cmd[] {
  const h = lineWidth / 2;
  return [{
    type: 'rect', surfaceId,
    params: { x: r.x + h, y: r.y + h, width: Math.max(0, r.width - lineWidth), height: Math.max(0, r.height - lineWidth), stroke: color, lineWidth },
  }];
}

/**
 * A raised print block: a solid shadow slab offset down-right, and the face
 * rect shrunk by the offset so both fit inside the given rect. Returns the
 * shadow commands and the face rect the caller paints on. `pressed` sinks the
 * face into its shadow (the design's press, in place of a scale shrink).
 */
export function raisedBlock(
  surfaceId: string,
  r: { x: number; y: number; width: number; height: number },
  shadowColor: string,
  offset: number,
  pressed = false,
): { commands: Cmd[]; face: { x: number; y: number; width: number; height: number } } {
  const o = Math.max(0, Math.min(offset, Math.floor(Math.min(r.width, r.height) / 4)));
  const faceW = r.width - o;
  const faceH = r.height - o;
  if (o === 0) return { commands: [], face: { ...r } };
  if (pressed) {
    return { commands: [], face: { x: r.x + o, y: r.y + o, width: faceW, height: faceH } };
  }
  return {
    commands: [{
      type: 'rect', surfaceId,
      params: { x: r.x + o, y: r.y + o, width: faceW, height: faceH, fill: shadowColor },
    }],
    face: { x: r.x, y: r.y, width: faceW, height: faceH },
  };
}

/** A filled polygon (wedges, slanted bars, triangles). */
export function wedge(surfaceId: string, points: Array<{ x: number; y: number }>, fill: string): Cmd[] {
  return [{ type: 'polygon', surfaceId, params: { points, fill, closePath: true } }];
}

/**
 * Diagonal hatching (45°, rising left to right) clipped to a rect: the
 * design's stand-in for indeterminate progress, scrims, and disabled
 * fills. `phase` (px) slides the pattern for animation.
 */
export function hatch(
  surfaceId: string,
  r: { x: number; y: number; width: number; height: number },
  color: string,
  spacing = 6,
  lineWidth = 1.5,
  phase = 0,
): Cmd[] {
  const cmds: Cmd[] = [
    { type: 'save', surfaceId, params: {} },
    { type: 'clip', surfaceId, params: { x: r.x, y: r.y, width: r.width, height: r.height } },
  ];
  const start = r.x - r.height + (((phase % spacing) + spacing) % spacing) - spacing;
  for (let x = start; x < r.x + r.width; x += spacing) {
    cmds.push({
      type: 'line', surfaceId,
      params: { x1: x, y1: r.y + r.height, x2: x + r.height, y2: r.y, stroke: color, lineWidth, lineCap: 'butt' },
    });
  }
  cmds.push({ type: 'restore', surfaceId, params: {} });
  return cmds;
}

/** A solid square marker (list bullets, rule terminators, active-row tabs). */
export function squareMark(surfaceId: string, cx: number, cy: number, size: number, fill: string): Cmd[] {
  return [{ type: 'rect', surfaceId, params: { x: Math.round(cx - size / 2), y: Math.round(cy - size / 2), width: size, height: size, fill } }];
}

// ── LaTeX Math Types ───────────────────────────────────────────────────────

/** Display style of a LaTeX math expression inside markdown. */
export type MathDisplayMode = 'inline' | 'display';

/** Metadata carried by an inline or display LaTeX math span. */
export interface MathSpanData {
  /** Raw TeX expression without surrounding delimiters ($...$, $$...$$, \\(...\\), \\[...\\]). */
  tex: string;
  /** True for display math ($$...$$, \\[...\\]), false for inline math ($...$, \\(...\\)). */
  display: boolean;
  /** Original source text including delimiters, preserved for error fallback and selection/copy. */
  raw: string;
}

/** Metadata carried by a standalone display-math markdown block (block.type === 'math'). */
export interface MathBlockData extends MathSpanData {
  display: true;
}

/** Surface-agnostic compositor draw command emitted by the LaTeX math engine. */
export interface MathDrawCommand {
  type: DrawCommandType;
  params: Record<string, unknown>;
}

/** Surface-bound compositor draw command ready to enqueue on a surface. */
export interface SurfaceDrawCommand {
  type: DrawCommandType;
  surfaceId: string;
  params: Record<string, unknown>;
}

/** Pre-rendered LaTeX math layout metrics and vector draw commands at a specific fontSize. */
export interface RenderedMath {
  /** Raw TeX expression without surrounding delimiters. */
  tex: string;
  /** True when rendered in display mode, false for inline mode. */
  display: boolean;
  /** CSS font size in px used to compute metrics and command coordinates. */
  fontSize: number;
  /** Total rendered width in CSS pixels. */
  width: number;
  /** Total rendered height in CSS pixels (ascent + descent). */
  height: number;
  /** Distance in CSS pixels from the top of the box to the math baseline (y = 0 in MathJax). */
  ascent: number;
  /** Distance in CSS pixels from the math baseline to the bottom of the box. */
  descent: number;
  /** CSS vertical-align offset in px (negative extends below baseline). */
  verticalAlign: number;
  /** Local-coordinate vector draw commands with origin (0, 0) at box top-left; uses 'currentColor' sentinel for theme ink. */
  commands: MathDrawCommand[];
  /** True when MathJax rendered cleanly; false on parse/runtime error (caller should fall back to raw LaTeX text). */
  ok: boolean;
  /** Diagnostic error message when ok is false. */
  error?: string;
}

/** Math payload attached to a RichTextLayout StyledRun when style === 'math'. */
export interface MathRunData {
  /** Raw TeX expression without surrounding delimiters. */
  tex: string;
  /** True for display math, false for inline math. */
  display: boolean;
  /** Original source text including delimiters (used for fallback rendering and selection/copy). */
  raw: string;
  /** Rendered box width in px (0 if fallback). */
  width: number;
  /** Rendered box height in px (0 if fallback). */
  height: number;
  /** Distance in px from box top to math baseline (0 if fallback). */
  ascent: number;
  /** Distance in px from math baseline to box bottom (0 if fallback). */
  descent: number;
  /** True when math rendered cleanly; false when falling back to raw text. */
  ok: boolean;
  /** Diagnostic error message when ok is false. */
  error?: string;
}
