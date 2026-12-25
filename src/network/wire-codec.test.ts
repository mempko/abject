import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FRAME_WIRE, FRAME_WIRE_DEFLATE, WireDecoder, WireEncoder } from './wire-codec.js';

test('wire strings keep the UTF-8 byte count across the varint boundary', () => {
  const enc = new WireEncoder();
  const dec = new WireDecoder();
  for (const text of ['', 'a'.repeat(127), 'é'.repeat(64), '文'.repeat(127), '🦋'.repeat(63),
    'a'.repeat(128), '文'.repeat(129), 'x\ud800y']) {
    const bytes = new TextEncoder().encode(text);
    const n = bytes.length;
    const prefix = n < 128 ? [n] : [(n & 127) | 128, n >>> 7];
    const frame = enc.encodeFrame(text, false);
    assert.deepEqual(frame, Uint8Array.of(FRAME_WIRE, 7, ...prefix, ...bytes));
    assert.equal(dec.decodeFrame(frame), new TextDecoder().decode(bytes));
  }
});

test('wire frames preserve floats through buffer growth, omitted fields, compression and string references', () => {
  const enc = new WireEncoder();
  const dec = new WireDecoder();
  const value = {
    first: Math.PI, omit: undefined, bytes: new Uint8Array(8192), skip: () => {},
    nested: { missing: Symbol(), keep: [null, 0.25, Infinity, -0.5] }, last: -1.25,
  };
  const first = enc.encodeFrame(value, false);
  const second = enc.encodeFrame(value, true);
  assert.equal(second[0], FRAME_WIRE_DEFLATE);
  const expected = { first: value.first, bytes: value.bytes, nested: { keep: value.nested.keep }, last: value.last };
  assert.deepEqual(dec.decodeFrame(first), expected);
  assert.deepEqual(dec.decodeFrame(second), expected);
  assert.throws(() => new WireDecoder().decodeFrame(second), /wire string ref/);
});
