/**
 * Which framebuffers hold depth written since their last depth clear, so a
 * depth clear that would change nothing can be skipped.
 *
 * The compositor gives every window its own depth range by clearing depth
 * before the window's 3D content. Most windows have none, and on a large
 * screen each clear is a full-screen pass over the multisampled depth buffer
 * (measured 2026-12-18: ten a frame, ~29 ms of GPU time per frame on a 4K
 * desktop, nearly half the frame). Depth is only written while DEPTH_TEST is
 * enabled, or by a blit that copies depth, so a framebuffer whose depth test
 * has stayed off since it was cleared still holds the cleared depth.
 *
 * Self-contained render modules (lines, particles, post effects) use the same
 * context directly, so the tracker watches the context itself: install()
 * wraps enable, disable, bindFramebuffer, blitFramebuffer and clear on this
 * one context object. It errs toward "dirty": a framebuffer it has not seen
 * cleared, a context it has just been installed on or restored, a scissored
 * clear, a clear with depth writes masked, and any offscreen target after new
 * depth storage or a new attachment all count as holding depth.
 */

type Fb = WebGLFramebuffer | null;

/** DEPTH_COMPONENT, DEPTH_STENCIL and their sized formats (16, 24, 32F, 24_8, 32F_8). */
const DEPTH_FORMATS = new Set([0x1902, 0x84f9, 0x81a5, 0x81a6, 0x8cac, 0x88f0, 0x8cad]);

/** Calls that give a framebuffer new depth, with the argument holding the format (undefined: always). */
const STORAGE_CALLS: Array<[string, number | undefined]> = [
  ['texImage2D', 2],
  ['texStorage2D', 2],
  ['renderbufferStorage', undefined],
  ['renderbufferStorageMultisample', undefined],
  ['framebufferTexture2D', undefined],
  ['framebufferTextureLayer', undefined],
  ['framebufferRenderbuffer', undefined],
];

/** The GL calls the tracker reads (a WebGL2 context, or a test double). */
export interface DepthGl {
  readonly DEPTH_TEST: number;
  readonly SCISSOR_TEST: number;
  readonly DEPTH_BUFFER_BIT: number;
  readonly FRAMEBUFFER: number;
  readonly DRAW_FRAMEBUFFER: number;
  readonly DEPTH_WRITEMASK: number;
  readonly DRAW_FRAMEBUFFER_BINDING: number;
  enable(cap: number): void;
  disable(cap: number): void;
  isEnabled(cap: number): boolean;
  bindFramebuffer(target: number, fb: Fb): void;
  blitFramebuffer(...args: number[]): void;
  clear(mask: number): void;
  getParameter(pname: number): unknown;
}

export class DepthTracker {
  private depthTest = false;
  private scissor = false;
  private drawFb: Fb = null;
  /** Framebuffers known to hold only cleared depth; any other is dirty. */
  private cleanFbs = new WeakSet<WebGLFramebuffer>();
  private cleanDefault = false;

  constructor(private gl: DepthGl) {
    this.reset();
  }

  /** Forget everything (install, context restored): every framebuffer may hold depth. */
  reset(): void {
    this.cleanFbs = new WeakSet();
    this.cleanDefault = false;
    this.depthTest = this.gl.isEnabled(this.gl.DEPTH_TEST);
    this.scissor = this.gl.isEnabled(this.gl.SCISSOR_TEST);
    this.drawFb = (this.gl.getParameter(this.gl.DRAW_FRAMEBUFFER_BINDING) as Fb) ?? null;
  }

  private setClean(clean: boolean): void {
    if (this.drawFb === null) this.cleanDefault = clean;
    else if (clean) this.cleanFbs.add(this.drawFb);
    else this.cleanFbs.delete(this.drawFb);
  }

  /** Whether the bound draw framebuffer may hold depth written since its last clear. */
  get dirty(): boolean {
    return !(this.drawFb === null ? this.cleanDefault : this.cleanFbs.has(this.drawFb));
  }

  /** Wrap the context's state calls so every user of it is seen. */
  install(): this {
    const gl = this.gl as DepthGl & Record<string, unknown>;
    const enable = gl.enable.bind(gl);
    const disable = gl.disable.bind(gl);
    const bind = gl.bindFramebuffer.bind(gl);
    const blit = gl.blitFramebuffer.bind(gl);
    const clear = gl.clear.bind(gl);
    gl.enable = (cap: number) => { enable(cap); this.onEnable(cap, true); };
    gl.disable = (cap: number) => { disable(cap); this.onEnable(cap, false); };
    gl.bindFramebuffer = (target: number, fb: Fb) => { bind(target, fb); this.onBind(target, fb); };
    gl.blitFramebuffer = (...args: number[]) => { blit(...args); this.onBlit(args[8]); };
    gl.clear = (mask: number) => { clear(mask); this.onClear(mask); };
    // New depth storage (a resized offscreen target) is zero-filled, not
    // cleared, and a new attachment brings depth of its own: either way an
    // offscreen target marked clean may no longer be. Forget them all.
    for (const [name, formatArg] of STORAGE_CALLS) {
      const fn = gl[name];
      if (typeof fn !== 'function') continue;
      const call = (fn as (...a: unknown[]) => unknown).bind(gl);
      gl[name] = (...args: unknown[]) => {
        const out = call(...args);
        if (formatArg === undefined || DEPTH_FORMATS.has(args[formatArg] as number)) this.cleanFbs = new WeakSet();
        return out;
      };
    }
    return this;
  }

  private onEnable(cap: number, on: boolean): void {
    if (cap === this.gl.DEPTH_TEST) {
      this.depthTest = on;
      if (on) this.setClean(false);
    } else if (cap === this.gl.SCISSOR_TEST) {
      this.scissor = on;
    }
  }

  private onBind(target: number, fb: Fb): void {
    if (target !== this.gl.FRAMEBUFFER && target !== this.gl.DRAW_FRAMEBUFFER) return;
    this.drawFb = fb ?? null;
    // Draws into it from here on write depth while the test stays on.
    if (this.depthTest) this.setClean(false);
  }

  private onBlit(mask: number | undefined): void {
    if (mask === undefined || mask & this.gl.DEPTH_BUFFER_BIT) this.setClean(false);
  }

  private onClear(mask: number): void {
    if (!(mask & this.gl.DEPTH_BUFFER_BIT)) return;
    // A scissored clear leaves depth outside the box, and a masked one clears nothing.
    if (this.scissor || this.gl.getParameter(this.gl.DEPTH_WRITEMASK) === false) return;
    // Still dirty if the depth test stays on: the next draw writes depth with no call we see.
    this.setClean(!this.depthTest);
  }
}
