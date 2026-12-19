import test from 'node:test';
import assert from 'node:assert/strict';
import { DepthTracker, type DepthGl } from './depth-tracker.js';

/** A WebGL stand-in with just the state the tracker reads. */
function fakeGl() {
  const caps = new Set<number>();
  let drawFb: object | null = null;
  let depthMask = true;
  const gl = {
    DEPTH_TEST: 0x0b71, SCISSOR_TEST: 0x0c11, DEPTH_BUFFER_BIT: 0x100, COLOR_BUFFER_BIT: 0x4000,
    FRAMEBUFFER: 0x8d40, DRAW_FRAMEBUFFER: 0x8ca9, READ_FRAMEBUFFER: 0x8ca8,
    DEPTH_WRITEMASK: 0x0b72, DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
    clears: 0,
    enable(cap: number) { caps.add(cap); },
    disable(cap: number) { caps.delete(cap); },
    isEnabled(cap: number) { return caps.has(cap); },
    bindFramebuffer(target: number, fb: object | null) { if (target !== gl.READ_FRAMEBUFFER) drawFb = fb; },
    blitFramebuffer(..._args: number[]) {},
    clear(mask: number) { if (mask & gl.DEPTH_BUFFER_BIT) gl.clears++; },
    depthMask(on: boolean) { depthMask = on; },
    getParameter(p: number) { return p === gl.DEPTH_WRITEMASK ? depthMask : p === gl.DRAW_FRAMEBUFFER_BINDING ? drawFb : null; },
  };
  return gl;
}

/** What GlRenderer.clearDepth does. */
function clearDepth(gl: ReturnType<typeof fakeGl>, t: DepthTracker): void {
  gl.disable(gl.SCISSOR_TEST);
  if (t.dirty) gl.clear(gl.DEPTH_BUFFER_BIT);
}

test('depth clears between windows with no 3D content are skipped', () => {
  const gl = fakeGl();
  const t = new DepthTracker(gl as unknown as DepthGl).install();
  assert.equal(t.dirty, true, 'nothing known yet: may hold depth');
  gl.clear(gl.DEPTH_BUFFER_BIT | gl.COLOR_BUFFER_BIT); // the frame's own clear
  assert.equal(t.dirty, false);
  for (let i = 0; i < 10; i++) clearDepth(gl, t); // ten 2D windows
  assert.equal(gl.clears, 1, 'only the frame clear reached the GPU');
});

test('a window that draws with the depth test makes the next clear happen', () => {
  const gl = fakeGl();
  const t = new DepthTracker(gl as unknown as DepthGl).install();
  gl.clear(gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST); // 3D content
  gl.disable(gl.DEPTH_TEST);
  clearDepth(gl, t);
  assert.equal(gl.clears, 2);
  clearDepth(gl, t);
  assert.equal(gl.clears, 2, 'clean again after it');
});

test('a depth test left on keeps the buffer dirty: later draws write with no call to see', () => {
  const gl = fakeGl();
  const t = new DepthTracker(gl as unknown as DepthGl).install();
  gl.enable(gl.DEPTH_TEST);
  gl.clear(gl.DEPTH_BUFFER_BIT);
  assert.equal(t.dirty, true);
  clearDepth(gl, t);
  assert.equal(gl.clears, 2);
});

test('scissored and masked clears do not count as clearing', () => {
  const gl = fakeGl();
  const t = new DepthTracker(gl as unknown as DepthGl).install();
  gl.enable(gl.SCISSOR_TEST);
  gl.clear(gl.DEPTH_BUFFER_BIT);
  assert.equal(t.dirty, true, 'only the scissor box was cleared');
  gl.disable(gl.SCISSOR_TEST);
  gl.depthMask(false);
  gl.clear(gl.DEPTH_BUFFER_BIT);
  assert.equal(t.dirty, true, 'depth writes were masked');
  gl.depthMask(true);
  gl.clear(gl.DEPTH_BUFFER_BIT);
  assert.equal(t.dirty, false);
});

test('each framebuffer is tracked on its own, and binding with the test on dirties it', () => {
  const gl = fakeGl();
  const t = new DepthTracker(gl as unknown as DepthGl).install();
  const post = {};
  gl.clear(gl.DEPTH_BUFFER_BIT); // the screen is clean
  gl.bindFramebuffer(gl.FRAMEBUFFER, post);
  assert.equal(t.dirty, true, 'an offscreen target it has not seen cleared');
  gl.clear(gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  assert.equal(t.dirty, true, 'bound with the depth test on: the screen gets depth');
  gl.disable(gl.DEPTH_TEST);
  gl.clear(gl.DEPTH_BUFFER_BIT);
  gl.bindFramebuffer(gl.FRAMEBUFFER, post);
  assert.equal(t.dirty, true, 'the target took depth while the test was on');
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  assert.equal(t.dirty, true, 'a read binding does not change where draws go');
});

test('a blit that copies depth dirties its destination; a colour blit does not', () => {
  const gl = fakeGl();
  const t = new DepthTracker(gl as unknown as DepthGl).install();
  gl.clear(gl.DEPTH_BUFFER_BIT);
  gl.blitFramebuffer(0, 0, 8, 8, 0, 0, 8, 8, gl.COLOR_BUFFER_BIT, 0);
  assert.equal(t.dirty, false);
  gl.blitFramebuffer(0, 0, 8, 8, 0, 0, 8, 8, gl.DEPTH_BUFFER_BIT, 0);
  assert.equal(t.dirty, true);
});

test('new depth storage or a new attachment makes offscreen targets dirty; colour uploads do not', () => {
  const gl = Object.assign(fakeGl(), {
    texImage2D(..._args: unknown[]) {},
    renderbufferStorageMultisample(..._args: unknown[]) {},
    framebufferRenderbuffer(..._args: unknown[]) {},
  });
  const t = new DepthTracker(gl as unknown as DepthGl).install();
  const post = {};
  gl.bindFramebuffer(gl.FRAMEBUFFER, post);
  gl.clear(gl.DEPTH_BUFFER_BIT);
  gl.texImage2D(0x0de1, 0, 0x8058 /* RGBA8 */, 4, 4, 0, 0x1908, 0x1401, null);
  assert.equal(t.dirty, false, 'a colour texture upload leaves depth alone');
  gl.texImage2D(0x0de1, 0, 0x88f0 /* DEPTH24_STENCIL8 */, 4, 4, 0, 0x84f9, 0x84fa, null);
  assert.equal(t.dirty, true, 'resized depth storage is zero-filled, not cleared');
  gl.clear(gl.DEPTH_BUFFER_BIT);
  gl.renderbufferStorageMultisample(0x8d41, 4, 0x88f0, 4, 4);
  assert.equal(t.dirty, true);
  gl.clear(gl.DEPTH_BUFFER_BIT);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, 0x821a, 0x8d41, {});
  assert.equal(t.dirty, true);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.clear(gl.DEPTH_BUFFER_BIT);
  gl.texImage2D(0x0de1, 0, 0x88f0, 4, 4, 0, 0x84f9, 0x84fa, null);
  assert.equal(t.dirty, false, 'the screen\'s own depth is not reallocated by it');
});

test('a restored context forgets what was clean', () => {
  const gl = fakeGl();
  const t = new DepthTracker(gl as unknown as DepthGl).install();
  gl.clear(gl.DEPTH_BUFFER_BIT);
  assert.equal(t.dirty, false);
  t.reset();
  assert.equal(t.dirty, true);
});
