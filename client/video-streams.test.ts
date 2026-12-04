/** Live video on the client: decoding, acknowledging and closing (video-streams.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ClientVideoStreams, probeVideoCodecs } from './video-streams.js';
import type { ViewerVideoChunkMsg } from '../server/ws-protocol.js';

/** A stand-in for WebCodecs, which Node does not have. */
class FakeDecoder {
  static all: FakeDecoder[] = [];
  static async isConfigSupported(config: VideoDecoderConfig) {
    if (config.codec === 'nonsense') throw new TypeError('unknown codec');
    return { supported: config.codec !== 'av01', config };
  }
  state = 'unconfigured';
  decodeQueueSize = 0;
  config?: VideoDecoderConfig;
  decoded: Array<{ type: string; timestamp: number }> = [];
  private dequeue: () => void = () => {};
  private needsKey = true;

  constructor(readonly init: { output: (frame: unknown) => void; error: () => void }) { FakeDecoder.all.push(this); }
  addEventListener(_type: string, run: () => void) { this.dequeue = run; }
  configure(config: VideoDecoderConfig) {
    if (this.state === 'closed') throw new Error('closed');
    this.config = config;
    this.state = 'configured';
    this.needsKey = true;
  }
  reset() {
    if (this.state === 'closed') throw new Error('closed');
    this.state = 'unconfigured';
    this.decodeQueueSize = 0;
  }
  decode(chunk: { type: string; timestamp: number }) {
    if (this.state !== 'configured') throw new Error('not configured');
    if (this.needsKey && chunk.type !== 'key') throw new Error('needs a key frame');
    this.needsKey = false;
    this.decoded.push(chunk);
    this.decodeQueueSize++;
  }
  close() { this.state = 'closed'; this.decodeQueueSize = 0; }
  /** Finish `n` pictures. */
  finish(n: number) {
    for (let i = 0; i < n; i++) {
      this.decodeQueueSize--;
      this.dequeue();
      this.init.output({ displayWidth: 64, displayHeight: 48, close() {} });
    }
  }
}

function client() {
  FakeDecoder.all = [];
  Object.assign(globalThis, {
    VideoDecoder: FakeDecoder,
    EncodedVideoChunk: class { constructor(init: object) { Object.assign(this, init); } },
    OffscreenCanvas: class { constructor(public width: number, public height: number) {} getContext() { return { drawImage() {} }; } },
  });
  const log: string[] = [];
  const acks: number[] = [];
  const streams = new ClientVideoStreams({
    show: (id) => log.push(`show ${id}`),
    drawn: (id) => log.push(`drawn ${id}`),
    remove: (id) => log.push(`remove ${id}`),
    acknowledge: (seqs) => acks.push(...seqs),
  });
  const packet = (seq: number | undefined, key: boolean, more: Partial<ViewerVideoChunkMsg> = {}) =>
    streams.handlePacket({
      type: 'viewerVideoChunk', videoId: 'v', codec: 'vp8', width: 64, height: 48, key,
      chunks: [{ type: key ? 'key' : 'delta', timestamp: seq ?? 0, data: new Uint8Array(1) }], seq, ...more,
    });
  return { streams, log, acks, packet };
}

test('VP8 is decoded as BT.709, and other codecs as they say', () => {
  const c = client();
  c.packet(1, true);
  assert.equal(FakeDecoder.all[0]!.config!.colorSpace!.matrix, 'bt709');
  assert.equal(FakeDecoder.all[0]!.config!.colorSpace!.fullRange, false);
  c.packet(2, true, { videoId: 'w', codec: 'vp09.00.10.08' });
  assert.equal(FakeDecoder.all[1]!.config!.colorSpace, undefined);
});

test('packets are acknowledged at once while the decoder has room', () => {
  const c = client();
  c.packet(1, true);
  c.packet(2, false);
  c.packet(undefined, false);
  assert.deepEqual(c.acks, [1, 2], 'and one with no number is not');
  FakeDecoder.all[0]!.finish(1);
  assert.deepEqual(c.log, ['show v', 'drawn v']);
});

test('a full decoder holds the acknowledgements back until it has room', () => {
  const c = client();
  c.packet(1, true);
  for (let seq = 2; seq <= 8; seq++) c.packet(seq, false);
  assert.deepEqual(c.acks, [1, 2, 3, 4]);
  FakeDecoder.all[0]!.finish(3);
  assert.deepEqual(c.acks, [1, 2, 3, 4]);
  FakeDecoder.all[0]!.finish(1);
  assert.deepEqual(c.acks, [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('no packet goes unacknowledged, whatever becomes of its decoder', () => {
  const c = client();
  const fill = (from: number) => {
    c.packet(from, true);
    for (let seq = from + 1; seq < from + 7; seq++) c.packet(seq, false);
  };
  fill(1);
  c.packet(8, true, { width: 128 });  // another size: another decoder
  assert.equal(FakeDecoder.all.length, 2);
  assert.deepEqual([...c.acks].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8]);

  c.streams.close('v');
  fill(11);
  c.streams.close('v');               // closed while full
  fill(21);
  const failing = FakeDecoder.all.at(-1)!;
  failing.close();                    // what a decoding error does
  failing.init.error();
  assert.equal(new Set(c.acks).size, 8 + 7 + 7);

  c.packet(31, true);
  assert.notEqual(FakeDecoder.all.at(-1), failing, 'a failed decoder is replaced');
  assert.equal(c.acks.at(-1), 31);

  Object.assign(globalThis, { VideoDecoder: undefined });
  c.packet(32, true);
  assert.equal(c.acks.at(-1), 32, 'nor without WebCodecs');
});

test('a delta that cannot be decoded waits for the next key frame', () => {
  const c = client();
  c.packet(1, false);
  c.packet(2, false);
  assert.equal(FakeDecoder.all[0]!.decoded.length, 0);
  c.packet(3, true);
  c.packet(4, false, { chunks: [{ type: 'delta', timestamp: 0, data: new Uint8Array(1) }] });
  assert.deepEqual(FakeDecoder.all[0]!.decoded.map((d) => d.timestamp), [3, 4], 'and timestamps rise');
  assert.deepEqual(c.acks, [1, 2, 3, 4]);
});

test('closing frees the decoder and removes the picture', () => {
  const c = client();
  c.packet(1, true);
  c.packet(2, true, { videoId: 'w' });
  c.streams.close('v');
  c.streams.close('never opened');
  assert.deepEqual(FakeDecoder.all.map((d) => d.state), ['closed', 'configured']);
  // A frame that was on its way out of the decoder shows nothing.
  FakeDecoder.all[0]!.init.output({ displayWidth: 64, displayHeight: 48, close() {} });
  assert.deepEqual(c.log, ['show v', 'show w', 'remove v']);
});

test('a new connection starts over, and answers nothing from the last one', () => {
  const c = client();
  c.packet(1, true);
  for (let seq = 2; seq <= 8; seq++) c.packet(seq, false);
  const before = [...c.acks];
  c.streams.closeAll();
  assert.deepEqual(c.acks, before);
  assert.deepEqual(c.log, ['show v', 'remove v']);
});

test('a probe says which codecs are decoded', async () => {
  client();
  assert.deepEqual(await probeVideoCodecs(['vp8', 'av01', 'nonsense']), { vp8: true, av01: false, nonsense: false });
});
