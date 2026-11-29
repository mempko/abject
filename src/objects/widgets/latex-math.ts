/**
 * Synchronous LaTeX math rendering engine for Canvas-based markdown widgets.
 *
 * Converts TeX expressions to Compositor 2D vector draw commands via
 * mathjax-full (TeX input -> SVG output with liteAdaptor, fontCache: 'none').
 * Desktop/UI-only module: never import from headless server/worker bundles
 * or from pure-TS markdown.ts.
 */

import { mathjax } from 'mathjax-full/js/mathjax.js';
import { TeX } from 'mathjax-full/js/input/tex.js';
import { AllPackages } from 'mathjax-full/js/input/tex/AllPackages.js';
import { SVG } from 'mathjax-full/js/output/svg.js';
import { liteAdaptor } from 'mathjax-full/js/adaptors/liteAdaptor.js';
import { RegisterHTMLHandler } from 'mathjax-full/js/handlers/html.js';
import type { LiteAdaptor } from 'mathjax-full/js/adaptors/liteAdaptor.js';
import type { LiteElement, LiteNode } from 'mathjax-full/js/adaptors/lite/Element.js';
import type { LiteText } from 'mathjax-full/js/adaptors/lite/Text.js';
import { require as contractRequire, ensure } from '../../core/contracts.js';
import type {
  MathDrawCommand,
  RenderedMath,
  SurfaceDrawCommand,
} from './widget-types.js';

// ── Constants ──────────────────────────────────────────────────────────────

/** Sentinel color emitted in cached commands and replaced with theme ink at draw time. */
export const MATH_CURRENT_COLOR = 'currentColor';

/** Ratio of TeX 1ex to CSS fontSize in px (tuned for body humanist sans + TeX math). */
export const MATH_EX_RATIO = 0.52;

/** MathJax TeX SVG internal units per 1ex (fallback when width/viewBox ratio is absent). */
export const MATH_SVG_UNITS_PER_EX = 442;

/** Maximum number of cached RenderedMath entries in the LRU cache. */
export const MATH_CACHE_MAX_ENTRIES = 512;

/** Default cap on emitted commands per single expression to stay safely inside draw log bounds. */
const MAX_MATH_COMMANDS = 8000;

// ── Options & Internal State ───────────────────────────────────────────────

export interface RenderLatexMathOptions {
  /** True for display math ($$...$$, \\[...\\]), false for inline math ($...$, \\(...\\)). */
  display?: boolean;
  /** Base CSS font size in px (default 14). */
  fontSize?: number;
  /** Optional explicit ink color to substitute for 'currentColor' in returned commands. */
  color?: string;
}

interface MathJaxEngine {
  adaptor: LiteAdaptor;
  tex: TeX<LiteElement, LiteText, unknown>;
  doc: ReturnType<typeof mathjax.document>;
}

interface InheritedSvgStyle {
  color: string;
  fill: string;
  stroke: string;
  strokeWidth: number;
  lineCap?: string;
  lineJoin?: string;
  fontFamily: string;
  fontSize: string;
  fontStyle: string;
  fontWeight: string;
}

let cachedEngine: MathJaxEngine | null = null;
const mathCache = new Map<string, RenderedMath>();

function getEngine(): MathJaxEngine {
  if (cachedEngine) return cachedEngine;
  const adaptor = liteAdaptor();
  RegisterHTMLHandler(adaptor);
  // Exclude 'noundefined' so unknown control sequences trigger formatError instead of red text boxes.
  const packages = AllPackages.filter((pkg) => pkg !== 'noundefined');
  const tex = new TeX<LiteElement, LiteText, unknown>({
    packages,
    formatError(_jax: unknown, err: Error) {
      throw err;
    },
  });
  const svg = new SVG<LiteElement, LiteText, unknown>({
    fontCache: 'none',
  });
  const doc = mathjax.document('', {
    InputJax: tex,
    OutputJax: svg,
  });
  cachedEngine = { adaptor, tex, doc };
  return cachedEngine;
}

// ── LRU Cache Helpers ──────────────────────────────────────────────────────

function makeCacheKey(tex: string, display: boolean, fontSize: number): string {
  return `${display ? 'D' : 'I'}:${Math.round(fontSize * 100)}:${tex}`;
}

function cacheGet(key: string): RenderedMath | undefined {
  const existing = mathCache.get(key);
  if (!existing) return undefined;
  // Promote to most-recently-used
  mathCache.delete(key);
  mathCache.set(key, existing);
  return existing;
}

function cacheSet(key: string, value: RenderedMath): void {
  if (mathCache.has(key)) {
    mathCache.delete(key);
  } else if (mathCache.size >= MATH_CACHE_MAX_ENTRIES) {
    const oldestKey = mathCache.keys().next().value;
    if (oldestKey !== undefined) {
      mathCache.delete(oldestKey);
    }
  }
  mathCache.set(key, value);
}

/** Clear the internal LaTeX render LRU cache (useful in tests). */
export function clearLatexMathCache(): void {
  mathCache.clear();
}

/** Current number of entries in the LaTeX render LRU cache. */
export function getLatexMathCacheSize(): number {
  return mathCache.size;
}

// ── SVG Parsing & Translation Helpers ──────────────────────────────────────

function isLiteElement(adaptor: LiteAdaptor, node: LiteNode): node is LiteElement {
  const kind = adaptor.kind(node);
  return kind !== '#text' && kind !== '#comment' && kind !== '#doctype';
}

function parseExValue(raw: string | undefined | null): number | null {
  if (!raw) return null;
  const m = raw.trim().match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)ex$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function parseNumericAttr(raw: string | undefined | null, fallback = 0): number {
  if (!raw) return fallback;
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : fallback;
}

function parseViewBox(raw: string | undefined | null): [number, number, number, number] | null {
  if (!raw) return null;
  const parts = raw.trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  return [parts[0], parts[1], parts[2], parts[3]];
}

function getAttrOrStyle(adaptor: LiteAdaptor, el: LiteElement, name: string): string | undefined {
  const styleVal = adaptor.getStyle(el, name);
  if (styleVal && styleVal.trim().length > 0) return styleVal.trim();
  if (adaptor.hasAttribute(el, name)) {
    const attrVal = String(adaptor.getAttribute(el, name) ?? '').trim();
    if (attrVal.length > 0) return attrVal;
  }
  return undefined;
}

function resolvePaint(value: string, inheritedColor: string): string {
  const trimmed = value.trim();
  if (trimmed === 'none' || trimmed === 'transparent') return 'none';
  if (trimmed === MATH_CURRENT_COLOR || trimmed === 'inherit') return inheritedColor;
  return trimmed;
}

function parsePoints(raw: string): Array<{ x: number; y: number }> {
  const nums = raw.trim().match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi);
  if (!nums || nums.length < 2) return [];
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    const x = Number(nums[i]);
    const y = Number(nums[i + 1]);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      pts.push({ x, y });
    }
  }
  return pts;
}

/**
 * Parse an SVG transform attribute into DPR-safe Compositor commands.
 * Uses only relative translate/scale/rotate operations so existing canvas DPR
 * scaling is never overwritten.
 */
function parseSvgTransform(raw: string): MathDrawCommand[] {
  const cmds: MathDrawCommand[] = [];
  const regex = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    const fn = match[1].toLowerCase();
    const args = (match[2].match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi) ?? [])
      .map(Number)
      .filter((n) => Number.isFinite(n));
    if (fn === 'translate' && args.length >= 1) {
      const tx = args[0];
      const ty = args.length >= 2 ? args[1] : 0;
      if (tx !== 0 || ty !== 0) {
        cmds.push({ type: 'translate', params: { x: tx, y: ty } });
      }
    } else if (fn === 'scale' && args.length >= 1) {
      const sx = args[0];
      const sy = args.length >= 2 ? args[1] : sx;
      if (sx !== 1 || sy !== 1) {
        cmds.push({ type: 'scale', params: { x: sx, y: sy } });
      }
    } else if (fn === 'rotate' && args.length >= 1) {
      const rad = (args[0] * Math.PI) / 180;
      if (args.length >= 3) {
        const cx = args[1];
        const cy = args[2];
        if (cx !== 0 || cy !== 0) cmds.push({ type: 'translate', params: { x: cx, y: cy } });
        if (rad !== 0) cmds.push({ type: 'rotate', params: { angle: rad } });
        if (cx !== 0 || cy !== 0) cmds.push({ type: 'translate', params: { x: -cx, y: -cy } });
      } else if (rad !== 0) {
        cmds.push({ type: 'rotate', params: { angle: rad } });
      }
    } else if (fn === 'matrix' && args.length === 6) {
      const [a, b, c, d, e, f] = args;
      if (e !== 0 || f !== 0) {
        cmds.push({ type: 'translate', params: { x: e, y: f } });
      }
      if (Math.abs(b) < 1e-9 && Math.abs(c) < 1e-9) {
        if (a !== 1 || d !== 1) {
          cmds.push({ type: 'scale', params: { x: a, y: d } });
        }
      } else {
        // Orthogonal decomposition into rotate + scale (DPR-safe)
        const angle = Math.atan2(b, a);
        const sx = Math.hypot(a, b);
        const det = a * d - b * c;
        const sy = (det < 0 ? -1 : 1) * Math.hypot(c, d);
        if (angle !== 0) cmds.push({ type: 'rotate', params: { angle } });
        if (sx !== 1 || sy !== 1) cmds.push({ type: 'scale', params: { x: sx, y: sy } });
      }
    }
  }
  return cmds;
}

function collectDefs(adaptor: LiteAdaptor, root: LiteElement): Map<string, LiteElement> {
  const defs = new Map<string, LiteElement>();
  const visit = (el: LiteElement): void => {
    for (const child of adaptor.childNodes(el)) {
      if (!isLiteElement(adaptor, child)) continue;
      if (adaptor.hasAttribute(child, 'id')) {
        const id = String(adaptor.getAttribute(child, 'id') ?? '');
        if (id) defs.set(id, child);
      }
      visit(child);
    }
  };
  visit(root);
  return defs;
}

function deriveStyle(
  adaptor: LiteAdaptor,
  el: LiteElement,
  parent: InheritedSvgStyle,
): InheritedSvgStyle {
  const rawColor = getAttrOrStyle(adaptor, el, 'color');
  const color = rawColor && rawColor !== 'inherit' && rawColor !== MATH_CURRENT_COLOR
    ? rawColor
    : parent.color;

  const rawFill = getAttrOrStyle(adaptor, el, 'fill');
  const fill = rawFill !== undefined
    ? resolvePaint(rawFill, color)
    : (parent.fill === MATH_CURRENT_COLOR ? color : parent.fill);

  const rawStroke = getAttrOrStyle(adaptor, el, 'stroke');
  const stroke = rawStroke !== undefined
    ? resolvePaint(rawStroke, color)
    : (parent.stroke === MATH_CURRENT_COLOR ? color : parent.stroke);

  const rawStrokeWidth = getAttrOrStyle(adaptor, el, 'stroke-width');
  const strokeWidth = rawStrokeWidth !== undefined
    ? parseNumericAttr(rawStrokeWidth, parent.strokeWidth)
    : parent.strokeWidth;

  const lineCap = getAttrOrStyle(adaptor, el, 'stroke-linecap') ?? parent.lineCap;
  const lineJoin = getAttrOrStyle(adaptor, el, 'stroke-linejoin') ?? parent.lineJoin;
  const fontFamily = getAttrOrStyle(adaptor, el, 'font-family') ?? parent.fontFamily;
  const fontSize = getAttrOrStyle(adaptor, el, 'font-size') ?? parent.fontSize;
  const fontStyle = getAttrOrStyle(adaptor, el, 'font-style') ?? parent.fontStyle;
  const fontWeight = getAttrOrStyle(adaptor, el, 'font-weight') ?? parent.fontWeight;

  return {
    color,
    fill,
    stroke,
    strokeWidth,
    lineCap,
    lineJoin,
    fontFamily,
    fontSize,
    fontStyle,
    fontWeight,
  };
}

function buildPaintParams(style: InheritedSvgStyle, includeFill: boolean): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  if (includeFill && style.fill !== 'none') {
    params.fill = style.fill;
  }
  if (style.stroke !== 'none' && style.strokeWidth > 0) {
    params.stroke = style.stroke;
    params.lineWidth = style.strokeWidth;
    if (style.lineCap) params.lineCap = style.lineCap;
    if (style.lineJoin) params.lineJoin = style.lineJoin;
  }
  return params;
}

function translateSvgNode(
  adaptor: LiteAdaptor,
  el: LiteElement,
  parentStyle: InheritedSvgStyle,
  defs: Map<string, LiteElement>,
  out: MathDrawCommand[],
  depth: number,
): void {
  if (out.length >= MAX_MATH_COMMANDS || depth > 64) return;

  const tag = adaptor.kind(el).toLowerCase();
  if (tag === 'defs' || tag === 'title' || tag === 'desc' || tag === 'metadata' || tag === 'style') {
    return;
  }

  const style = deriveStyle(adaptor, el, parentStyle);
  const transformAttr = adaptor.hasAttribute(el, 'transform')
    ? String(adaptor.getAttribute(el, 'transform') ?? '')
    : '';
  const transformCmds = transformAttr ? parseSvgTransform(transformAttr) : [];
  const rawOpacity = getAttrOrStyle(adaptor, el, 'opacity');
  const opacity = rawOpacity !== undefined ? parseNumericAttr(rawOpacity, 1) : 1;
  const hasOpacity = opacity < 1 && opacity >= 0;

  const startLen = out.length;
  const needsWrapper = transformCmds.length > 0 || hasOpacity;
  if (needsWrapper) {
    out.push({ type: 'save', params: {} });
    for (const cmd of transformCmds) out.push(cmd);
    if (hasOpacity) out.push({ type: 'globalAlpha', params: { alpha: opacity } });
  }
  const bodyStart = out.length;

  if (tag === 'g' || tag === 'a') {
    for (const child of adaptor.childNodes(el)) {
      if (isLiteElement(adaptor, child)) {
        translateSvgNode(adaptor, child, style, defs, out, depth + 1);
      }
    }
  } else if (tag === 'svg') {
    // Nested <svg> element (e.g. stretchy delimiters/arrows)
    const x = parseNumericAttr(adaptor.getAttribute(el, 'x'), 0);
    const y = parseNumericAttr(adaptor.getAttribute(el, 'y'), 0);
    const w = parseNumericAttr(adaptor.getAttribute(el, 'width'), 0);
    const h = parseNumericAttr(adaptor.getAttribute(el, 'height'), 0);
    const vb = parseViewBox(adaptor.getAttribute(el, 'viewBox'));

    const nestedStart = out.length;
    const needsNestedSave = x !== 0 || y !== 0 || vb !== null;
    if (needsNestedSave) {
      out.push({ type: 'save', params: {} });
      if (x !== 0 || y !== 0) {
        out.push({ type: 'translate', params: { x, y } });
      }
      if (vb && vb[2] > 0 && vb[3] > 0) {
        const sx = w > 0 ? w / vb[2] : 1;
        const sy = h > 0 ? h / vb[3] : 1;
        if (sx !== 1 || sy !== 1) {
          out.push({ type: 'scale', params: { x: sx, y: sy } });
        }
        if (vb[0] !== 0 || vb[1] !== 0) {
          out.push({ type: 'translate', params: { x: -vb[0], y: -vb[1] } });
        }
      }
    }
    const nestedBodyStart = out.length;
    for (const child of adaptor.childNodes(el)) {
      if (isLiteElement(adaptor, child)) {
        translateSvgNode(adaptor, child, style, defs, out, depth + 1);
      }
    }
    if (needsNestedSave) {
      if (out.length === nestedBodyStart) {
        out.length = nestedStart;
      } else {
        out.push({ type: 'restore', params: {} });
      }
    }
  } else if (tag === 'use') {
    const href = String(
      adaptor.getAttribute(el, 'href') ?? adaptor.getAttribute(el, 'xlink:href') ?? '',
    ).trim();
    const refId = href.startsWith('#') ? href.slice(1) : href;
    const target = refId ? defs.get(refId) : undefined;
    if (target) {
      const ux = parseNumericAttr(adaptor.getAttribute(el, 'x'), 0);
      const uy = parseNumericAttr(adaptor.getAttribute(el, 'y'), 0);
      if (ux !== 0 || uy !== 0) {
        out.push({ type: 'save', params: {} });
        out.push({ type: 'translate', params: { x: ux, y: uy } });
        translateSvgNode(adaptor, target, style, defs, out, depth + 1);
        out.push({ type: 'restore', params: {} });
      } else {
        translateSvgNode(adaptor, target, style, defs, out, depth + 1);
      }
    }
  } else if (tag === 'path') {
    const d = String(adaptor.getAttribute(el, 'd') ?? '').trim();
    if (d.length > 0) {
      const paint = buildPaintParams(style, true);
      if (paint.fill || paint.stroke) {
        out.push({ type: 'path', params: { path: d, ...paint } });
      }
    }
  } else if (tag === 'rect') {
    const x = parseNumericAttr(adaptor.getAttribute(el, 'x'), 0);
    const y = parseNumericAttr(adaptor.getAttribute(el, 'y'), 0);
    const width = parseNumericAttr(adaptor.getAttribute(el, 'width'), 0);
    const height = parseNumericAttr(adaptor.getAttribute(el, 'height'), 0);
    if (width > 0 && height > 0) {
      const paint = buildPaintParams(style, true);
      if (paint.fill || paint.stroke) {
        const rx = parseNumericAttr(adaptor.getAttribute(el, 'rx'), 0);
        const ry = parseNumericAttr(adaptor.getAttribute(el, 'ry'), 0);
        const radius = Math.max(rx, ry);
        const params: Record<string, unknown> = { x, y, width, height, ...paint };
        if (radius > 0) params.radius = radius;
        out.push({ type: 'rect', params });
      }
    }
  } else if (tag === 'line') {
    const x1 = parseNumericAttr(adaptor.getAttribute(el, 'x1'), 0);
    const y1 = parseNumericAttr(adaptor.getAttribute(el, 'y1'), 0);
    const x2 = parseNumericAttr(adaptor.getAttribute(el, 'x2'), 0);
    const y2 = parseNumericAttr(adaptor.getAttribute(el, 'y2'), 0);
    const stroke = style.stroke !== 'none' ? style.stroke : style.color;
    const lineWidth = style.strokeWidth > 0 ? style.strokeWidth : 1;
    if (stroke !== 'none') {
      const params: Record<string, unknown> = { x1, y1, x2, y2, stroke, lineWidth };
      if (style.lineCap) params.lineCap = style.lineCap;
      out.push({ type: 'line', params });
    }
  } else if (tag === 'polygon' || tag === 'polyline') {
    const rawPts = String(adaptor.getAttribute(el, 'points') ?? '');
    const points = parsePoints(rawPts);
    if (points.length >= 2) {
      const paint = buildPaintParams(style, tag === 'polygon');
      if (paint.fill || paint.stroke) {
        out.push({
          type: 'polygon',
          params: { points, closePath: tag === 'polygon', ...paint },
        });
      }
    }
  } else if (tag === 'circle') {
    const cx = parseNumericAttr(adaptor.getAttribute(el, 'cx'), 0);
    const cy = parseNumericAttr(adaptor.getAttribute(el, 'cy'), 0);
    const r = parseNumericAttr(adaptor.getAttribute(el, 'r'), 0);
    if (r > 0) {
      const paint = buildPaintParams(style, true);
      if (paint.fill || paint.stroke) {
        out.push({ type: 'circle', params: { cx, cy, r, ...paint } });
      }
    }
  } else if (tag === 'ellipse') {
    const cx = parseNumericAttr(adaptor.getAttribute(el, 'cx'), 0);
    const cy = parseNumericAttr(adaptor.getAttribute(el, 'cy'), 0);
    const rx = parseNumericAttr(adaptor.getAttribute(el, 'rx'), 0);
    const ry = parseNumericAttr(adaptor.getAttribute(el, 'ry'), 0);
    if (rx > 0 && ry > 0) {
      const paint = buildPaintParams(style, true);
      if (paint.fill || paint.stroke) {
        out.push({ type: 'ellipse', params: { cx, cy, rx, ry, ...paint } });
      }
    }
  } else if (tag === 'text') {
    const text = adaptor.textContent(el);
    if (text.length > 0) {
      const x = parseNumericAttr(adaptor.getAttribute(el, 'x'), 0);
      const y = parseNumericAttr(adaptor.getAttribute(el, 'y'), 0);
      const variant = String(adaptor.getAttribute(el, 'data-variant') ?? '');
      const fontStyle = style.fontStyle !== 'normal'
        ? style.fontStyle
        : (variant.includes('italic') ? 'italic' : 'normal');
      const fontWeight = style.fontWeight !== 'normal'
        ? style.fontWeight
        : (variant.includes('bold') ? 'bold' : 'normal');
      const fontSize = style.fontSize || '884px';
      const fontFamily = style.fontFamily || 'serif';
      const font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`;
      const fill = style.fill !== 'none' ? style.fill : style.color;
      if (fill !== 'none') {
        out.push({
          type: 'text',
          params: { x, y, text, font, fill, align: 'left', baseline: 'alphabetic' },
        });
      }
    }
  }

  if (needsWrapper) {
    if (out.length === bodyStart) {
      // Prune empty save/transform wrappers
      out.length = startLen;
    } else {
      out.push({ type: 'restore', params: {} });
    }
  }
}

// ── Public API ─────────────────────────────────────────────────────────────

/**
 * Replace 'currentColor' sentinel strings in cached MathDrawCommands with an
 * explicit theme ink color. Returns a new command array without mutating input.
 */
export function resolveMathCommandsColor(
  commands: readonly MathDrawCommand[],
  color: string,
): MathDrawCommand[] {
  return commands.map((cmd) => {
    const fill = cmd.params.fill;
    const stroke = cmd.params.stroke;
    if (fill !== MATH_CURRENT_COLOR && stroke !== MATH_CURRENT_COLOR) {
      return cmd;
    }
    const nextParams: Record<string, unknown> = { ...cmd.params };
    if (fill === MATH_CURRENT_COLOR) nextParams.fill = color;
    if (stroke === MATH_CURRENT_COLOR) nextParams.stroke = color;
    return { type: cmd.type, params: nextParams };
  });
}

/**
 * Render a TeX expression synchronously into local-coordinate Compositor
 * vector draw commands and exact baseline/width/height metrics.
 *
 * Results are cached in a 512-entry LRU cache using 'currentColor' sentinels.
 * On any TeX syntax error, unknown command, or MathJax runtime error, returns
 * a deterministic error fallback (`ok: false`, empty commands) so callers can
 * cleanly fall back to drawing the raw LaTeX source text.
 */
export function renderLatexMath(
  tex: string,
  options: RenderLatexMathOptions = {},
): RenderedMath {
  const display = options.display ?? false;
  const fontSize = options.fontSize ?? 14;
  contractRequire(
    Number.isFinite(fontSize) && fontSize > 0,
    'renderLatexMath: fontSize must be a positive finite number',
  );

  const trimmed = tex.trim();
  if (trimmed.length === 0) {
    return {
      tex,
      display,
      fontSize,
      width: 0,
      height: 0,
      ascent: 0,
      descent: 0,
      verticalAlign: 0,
      commands: [],
      ok: false,
      error: 'Empty LaTeX expression',
    };
  }

  const cacheKey = makeCacheKey(trimmed, display, fontSize);
  let result = cacheGet(cacheKey);

  if (!result) {
    try {
      const engine = getEngine();
      engine.tex.reset();
      const container = engine.doc.convert(trimmed, { display }) as LiteElement;
      const svgs = engine.adaptor.tags(container, 'svg');
      if (svgs.length === 0) {
        throw new Error('MathJax produced no SVG output');
      }
      const svgEl = svgs[0];
      const vb = parseViewBox(engine.adaptor.getAttribute(svgEl, 'viewBox'));
      const widthEx = parseExValue(engine.adaptor.getAttribute(svgEl, 'width'));
      const heightEx = parseExValue(engine.adaptor.getAttribute(svgEl, 'height'));
      const valignEx = parseExValue(engine.adaptor.getStyle(svgEl, 'vertical-align'));

      const pxPerEx = fontSize * MATH_EX_RATIO;
      const minX = vb ? vb[0] : 0;
      const minY = vb ? vb[1] : 0;
      const vbWidth = vb ? vb[2] : (widthEx ?? 0) * MATH_SVG_UNITS_PER_EX;
      const vbHeight = vb ? vb[3] : (heightEx ?? 0) * MATH_SVG_UNITS_PER_EX;

      const scale = vbWidth > 0 && widthEx !== null && widthEx > 0
        ? (widthEx * pxPerEx) / vbWidth
        : pxPerEx / MATH_SVG_UNITS_PER_EX;

      const width = Math.max(0, vbWidth * scale);
      const height = Math.max(0, vbHeight * scale);
      // In MathJax SVG viewBox space, y = 0 is the math baseline.
      const ascent = -minY * scale;
      const descent = (minY + vbHeight) * scale;
      const verticalAlign = valignEx !== null ? valignEx * pxPerEx : -descent;

      const defs = collectDefs(engine.adaptor, svgEl);
      const rawCommands: MathDrawCommand[] = [];
      const rootStyle: InheritedSvgStyle = {
        color: MATH_CURRENT_COLOR,
        fill: MATH_CURRENT_COLOR,
        stroke: 'none',
        strokeWidth: 1,
        fontFamily: 'serif',
        fontSize: '884px',
        fontStyle: 'normal',
        fontWeight: 'normal',
      };

      for (const child of engine.adaptor.childNodes(svgEl)) {
        if (isLiteElement(engine.adaptor, child)) {
          translateSvgNode(engine.adaptor, child, rootStyle, defs, rawCommands, 0);
        }
      }

      const commands: MathDrawCommand[] = [];
      if (rawCommands.length > 0 && scale > 0) {
        commands.push({ type: 'save', params: {} });
        commands.push({ type: 'scale', params: { x: scale, y: scale } });
        if (minX !== 0 || minY !== 0) {
          commands.push({ type: 'translate', params: { x: -minX, y: -minY } });
        }
        for (const cmd of rawCommands) {
          commands.push(cmd);
        }
        commands.push({ type: 'restore', params: {} });
      }

      result = {
        tex: trimmed,
        display,
        fontSize,
        width,
        height,
        ascent,
        descent,
        verticalAlign,
        commands,
        ok: true,
      };
    } catch (err) {
      let message: string;
      if (err instanceof Error) {
        message = err.message;
      } else if (
        typeof err === 'object' &&
        err !== null &&
        'message' in err &&
        typeof (err as { message: unknown }).message === 'string'
      ) {
        message = (err as { message: string }).message;
      } else {
        message = String(err);
      }
      result = {
        tex: trimmed,
        display,
        fontSize,
        width: 0,
        height: 0,
        ascent: 0,
        descent: 0,
        verticalAlign: 0,
        commands: [],
        ok: false,
        error: message,
      };
    }
    cacheSet(cacheKey, result);
  }

  ensure(Number.isFinite(result.width) && result.width >= 0, 'RenderedMath width must be non-negative finite');
  ensure(Number.isFinite(result.height) && result.height >= 0, 'RenderedMath height must be non-negative finite');

  if (options.color && result.ok && result.commands.length > 0) {
    return {
      ...result,
      commands: resolveMathCommandsColor(result.commands, options.color),
    };
  }
  return result;
}

/**
 * Bind a RenderedMath's local draw commands to a concrete surfaceId, origin
 * (x, y = top-left of the math box), and theme ink color. Optionally scales
 * uniformly to fit within maxWidth (useful for wide display equations).
 *
 * All transforms are relative (save/translate/scale/restore) and DPR-safe.
 */
export function buildMathDrawCommands(
  rendered: RenderedMath,
  surfaceId: string,
  x: number,
  y: number,
  color: string,
  maxWidth?: number,
): SurfaceDrawCommand[] {
  if (!rendered.ok || rendered.commands.length === 0) return [];
  const fitScale = maxWidth !== undefined && maxWidth > 0 && rendered.width > maxWidth
    ? maxWidth / rendered.width
    : 1;

  const out: SurfaceDrawCommand[] = [
    { type: 'save', surfaceId, params: {} },
    { type: 'translate', surfaceId, params: { x, y } },
  ];
  if (fitScale < 1) {
    out.push({ type: 'scale', surfaceId, params: { x: fitScale, y: fitScale } });
  }
  for (const cmd of rendered.commands) {
    const fill = cmd.params.fill;
    const stroke = cmd.params.stroke;
    if (fill === MATH_CURRENT_COLOR || stroke === MATH_CURRENT_COLOR) {
      const nextParams: Record<string, unknown> = { ...cmd.params };
      if (fill === MATH_CURRENT_COLOR) nextParams.fill = color;
      if (stroke === MATH_CURRENT_COLOR) nextParams.stroke = color;
      out.push({ type: cmd.type, surfaceId, params: nextParams });
    } else {
      out.push({ type: cmd.type, surfaceId, params: cmd.params });
    }
  }
  out.push({ type: 'restore', surfaceId, params: {} });
  return out;
}
