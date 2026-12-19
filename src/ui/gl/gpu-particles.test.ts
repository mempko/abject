import test from 'node:test';
import assert from 'node:assert/strict';
import { isAmbientEmitter } from './gpu-particles.js';

const LIMIT = 60; // px/s, the compositor's ambient speed

test('a slow stream of motes is ambient', () => {
  // The Sidebar busy light's motes.
  assert.equal(isAmbientEmitter({ rate: 5, lifetime: 1400, speed: [6, 14], spread: 0.6 }, LIMIT), true);
});

test('fast sparks, gravity and turbulence keep full rate', () => {
  assert.equal(isAmbientEmitter({ rate: 200, speed: [120, 220] }, LIMIT), false);
  assert.equal(isAmbientEmitter({ rate: 5, speed: [6, 14], gravity: 300, lifetime: 1000 }, LIMIT), false, 'falls 300 px/s by the end');
  assert.equal(isAmbientEmitter({ rate: 5, speed: [6, 14], turbulence: 80 }, LIMIT), false);
});

test('a burst-only emitter is never ambient', () => {
  assert.equal(isAmbientEmitter({ burst: 40, speed: [6, 14] }, LIMIT), false);
  assert.equal(isAmbientEmitter({ rate: 0, burst: 40, speed: [6, 14] }, LIMIT), false);
});

test('the default speed range sits at the limit', () => {
  assert.equal(isAmbientEmitter({ rate: 10 }, LIMIT), true);
  assert.equal(isAmbientEmitter({ rate: 10 }, 59), false);
});
