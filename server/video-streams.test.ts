/** What each screen is sent of a live video stream (video-streams.ts). */
import { test as nodeTest, mock } from 'node:test';
import assert from 'node:assert/strict';

import {
  VideoStreams, VIDEO_KEY_ASK_MS, VIDEO_LATE_MS, VIDEO_MAX_WAITING_BYTES, VIDEO_SCREENS_MS,
  VIDEO_SLACK_BYTES, VIDEO_STALLED_MS, type VideoStreamMsg,
} from './video-streams.js';
import type { AbjectId } from '../src/core/types.js';

const OWNER = 'owner' as AbjectId;
const OTHER = 'other' as AbjectId;
const KEY_BYTES = 10_000;

/**
 * A test whose clock only moves when told to. Not a beforeEach: the files run
 * in one process, where a hook out here would stop the clock for all of them.
 */
function test(name: string, run: () => void): void {
  void nodeTest(name, () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try { run(); } finally { mock.timers.reset(); }
  });
}

type Packet = Extract<VideoStreamMsg, { type: 'viewerVideoChunk' }>;

function world(...screenIds: string[]) {
  const screens = new Set(screenIds);
  const out: Array<{ screen: string; msg: VideoStreamMsg }> = [];
  const told: Array<{ owner: string; event: string; payload: Record<string, unknown> }> = [];
  const streams = new VideoStreams({
    screens: () => [...screens].map((id) => ({
      id, kind: id.startsWith('phone') ? 'webrtc' as const : 'websocket' as const, mobile: id.startsWith('phone'),
    })),
    deliver: (screen, msg) => { out.push({ screen, msg }); },
    notify: (owner, event, payload) => { told.push({ owner, event, payload }); },
  });
  for (const id of screenIds) streams.setSupport(id, { acks: true });
  let timestamp = 0;
  return {
    streams, screens, out, told,
    send(streamId: string, type: 'key' | 'delta', bytes = type === 'key' ? KEY_BYTES : 100, only?: string[], size = 640) {
      return streams.send(OWNER, streamId, {
        codec: 'vp8', width: size, height: 480,
        chunks: [{ type, timestamp: timestamp++, data: new Uint8Array(bytes) }],
      }, only);
    },
    packets: (screen: string) => out.filter((o) => o.screen === screen && o.msg.type === 'viewerVideoChunk').map((o) => o.msg as Packet),
    /** Acknowledge everything this screen was sent. */
    takeAll(screen: string) {
      streams.acknowledge(screen, this.packets(screen).map((p) => p.seq!));
    },
    asks: () => told.filter((t) => t.event === 'videoKeyFrameNeeded'),
  };
}

/** Send deltas, unacknowledged by `screen`, until it is skipped. */
function pileUp(w: ReturnType<typeof world>, streamId: string, screen: string): void {
  for (let i = 0; i < 40; i++) {
    mock.timers.tick(50);
    const before = w.packets(screen).length;
    w.send(streamId, 'delta', 4_000);
    for (const other of w.screens) if (other !== screen) w.takeAll(other);
    if (w.packets(screen).length === before) return;
  }
  assert.fail(`${screen} was never skipped`);
}

test('only its owner can send to a stream or close it', () => {
  const w = world('a');
  const { streamId } = w.streams.open(OWNER);
  const packet = { codec: 'vp8', width: 2, height: 2, chunks: [{ type: 'key' as const, timestamp: 0, data: new Uint8Array(1) }] };
  assert.throws(() => w.streams.send(OTHER, streamId, packet), /no open stream/);
  assert.throws(() => w.streams.close(OTHER, streamId), /no open stream/);
  assert.equal(w.out.length, 0);
  assert.notEqual(w.streams.open(OWNER).streamId, streamId);
});

test('closing a stream, or its owner going, tells the screens that had it', () => {
  const w = world('a', 'b');
  const one = w.streams.open(OWNER).streamId;
  const two = w.streams.open(OWNER).streamId;
  const closed = () => w.out.filter((o) => o.msg.type === 'videoStreamClosed').map((o) => [o.screen, (o.msg as { videoId: string }).videoId]);
  w.send(one, 'key', KEY_BYTES, ['a']);
  w.send(two, 'key');
  w.streams.close(OWNER, one);
  assert.deepEqual(closed(), [['a', one]]);
  w.streams.closeAllOf(OTHER);
  assert.ok(w.streams.has(two));
  w.streams.closeAllOf(OWNER);
  assert.deepEqual(closed().slice(1), [['a', two], ['b', two]]);
  assert.throws(() => w.send(two, 'key'), /no open stream/);
});

test('a screen gets nothing before a key frame, and its stream is asked for one', () => {
  const w = world('a');
  const { streamId } = w.streams.open(OWNER);
  assert.equal(w.send(streamId, 'delta'), 0);
  mock.timers.tick(0);
  assert.deepEqual(w.asks().map((t) => [t.owner, t.payload]), [[OWNER, { streamId, screens: ['a'] }]]);
  assert.equal(w.send(streamId, 'key'), 1);
  assert.equal(w.send(streamId, 'delta'), 1);
  assert.deepEqual(w.packets('a').map((p) => [p.key, p.seq]), [[true, 1], [false, 2]]);
});

test('a screen that joins asks once, and only waits itself', () => {
  const w = world('a');
  const { streamId } = w.streams.open(OWNER);
  w.send(streamId, 'key');
  w.screens.add('b');
  w.streams.setSupport('b', { acks: true });
  w.streams.screenReady('b');
  mock.timers.tick(0);
  assert.deepEqual(w.asks().map((t) => t.payload.screens), [['b']]);
  assert.equal(w.send(streamId, 'delta'), 1);
  assert.equal(w.packets('b').length, 0);
  // Skipped again at once, it is asked again only a second after the last time.
  w.send(streamId, 'delta');
  mock.timers.tick(VIDEO_KEY_ASK_MS - 1);
  assert.equal(w.asks().length, 1);
  mock.timers.tick(1);
  assert.equal(w.asks().length, 2);
  assert.equal(w.send(streamId, 'key'), 2);
});

test('a new size or codec needs a key frame', () => {
  const w = world('a');
  const { streamId } = w.streams.open(OWNER);
  w.send(streamId, 'key');
  assert.equal(w.send(streamId, 'delta', 100, undefined, 800), 0);
  assert.equal(w.send(streamId, 'delta'), 0, 'nor does the old size continue');
  assert.equal(w.send(streamId, 'key', KEY_BYTES, undefined, 800), 1);
  assert.equal(w.send(streamId, 'delta', 100, undefined, 800), 1);
});

test('a slow screen is skipped until it catches up, and slows no other', () => {
  const w = world('desk', 'phone');
  const { streamId } = w.streams.open(OWNER);
  w.send(streamId, 'key');
  w.takeAll('desk');
  w.takeAll('phone');
  pileUp(w, streamId, 'phone');
  const waiting = w.packets('phone').slice(1).reduce((n, p) => n + p.chunks[0]!.data.byteLength, 0);
  assert.ok(waiting <= VIDEO_SLACK_BYTES + KEY_BYTES + 4_000, `${waiting} bytes were left waiting`);

  const shown = w.packets('phone').length;
  const desk = w.packets('desk').length;
  // Not even a key frame goes to it while the rest is on its way.
  assert.equal(w.send(streamId, 'key'), 1);
  assert.equal(w.packets('phone').length, shown);
  assert.equal(w.packets('desk').length, desk + 1);
  w.takeAll('desk');
  mock.timers.tick(VIDEO_KEY_ASK_MS);
  assert.equal(w.asks().length, 0, 'nor is a key frame wanted for it yet');
  mock.timers.tick(VIDEO_SCREENS_MS);
  const behind = () => (w.told.filter((t) => t.event === 'videoScreensChanged').at(-1)!.payload.screens as Array<{ screenId: string; behind: boolean }>)
    .filter((s) => s.behind).map((s) => s.screenId);
  assert.deepEqual(behind(), ['phone']);

  // Some of it is not enough.
  w.streams.acknowledge('phone', [w.packets('phone')[1]!.seq!]);
  assert.equal(w.send(streamId, 'delta'), 1);
  w.takeAll('phone');
  mock.timers.tick(VIDEO_SCREENS_MS);
  assert.deepEqual(w.asks().map((t) => t.payload.screens), [['phone']]);
  assert.deepEqual(behind(), []);
  assert.equal(w.send(streamId, 'delta'), 1, 'it still needs the key frame');
  assert.equal(w.send(streamId, 'key'), 2);
  assert.equal(w.send(streamId, 'delta'), 2);
});

test('a key frame still on its way does not make a screen behind', () => {
  const w = world('phone');
  const { streamId } = w.streams.open(OWNER);
  w.send(streamId, 'key', 400_000);
  // Two seconds of it, with small pictures following.
  for (let t = 0; t < 2_000; t += 100) {
    mock.timers.tick(100);
    assert.equal(w.send(streamId, 'delta', 2_000), 1, `skipped after ${t} ms`);
  }
  w.takeAll('phone');
  mock.timers.tick(VIDEO_KEY_ASK_MS);
  assert.equal(w.asks().length, 0);
});

test('a link that is only far away is not behind', () => {
  const w = world('phone');
  const { streamId } = w.streams.open(OWNER);
  w.send(streamId, 'key');
  mock.timers.tick(900);
  w.takeAll('phone');
  // 900 ms each way round: what waits is what the distance explains.
  for (let i = 0; i < 12; i++) {
    assert.equal(w.send(streamId, 'delta', 10_000), 1);
    mock.timers.tick(100);
  }
  assert.ok(12 * 100 > VIDEO_LATE_MS);
});

test('a screen that takes nothing at all is behind, however little waits', () => {
  const w = world('hidden');
  const { streamId } = w.streams.open(OWNER);
  w.send(streamId, 'key');
  mock.timers.tick(VIDEO_STALLED_MS + 1);
  assert.equal(w.send(streamId, 'delta'), 0);
});

test('a burst cannot queue without limit', () => {
  const w = world('a');
  const { streamId } = w.streams.open(OWNER);
  w.send(streamId, 'key');
  let sent = 0;
  while (w.send(streamId, 'delta', 1_000_000) === 1) {
    sent += 1_000_000;
    assert.ok(sent <= VIDEO_MAX_WAITING_BYTES + 1_000_000);
  }
});

test('a stream that sent nothing meanwhile needs no key frame', () => {
  const w = world('a');
  const still = w.streams.open(OWNER).streamId;
  const moving = w.streams.open(OWNER).streamId;
  w.send(still, 'key');
  w.send(moving, 'key');
  w.takeAll('a');
  pileUp(w, moving, 'a');
  w.takeAll('a');
  mock.timers.tick(VIDEO_KEY_ASK_MS);
  assert.deepEqual(w.asks().map((t) => t.payload.streamId), [moving]);
  assert.equal(w.send(still, 'delta'), 1);
});

test('nothing is skipped for a client that cannot acknowledge', () => {
  const w = world('old');
  w.streams.setSupport('old', undefined);
  const { streamId } = w.streams.open(OWNER);
  w.send(streamId, 'key');
  for (let i = 0; i < 100; i++) {
    mock.timers.tick(100);
    assert.equal(w.send(streamId, 'delta', 100_000), 1);
  }
});

test('packets can go to some screens only', () => {
  const w = world('desk', 'phone');
  const { streamId } = w.streams.open(OWNER);
  assert.equal(w.send(streamId, 'key', KEY_BYTES, ['desk']), 1);
  assert.equal(w.send(streamId, 'key', 1_000, ['phone'], 320), 1);
  assert.equal(w.send(streamId, 'delta', 100, ['desk']), 1);
  assert.equal(w.send(streamId, 'delta', 50, ['phone'], 320), 1);
  assert.deepEqual(w.packets('desk').map((p) => p.width), [640, 640]);
  assert.deepEqual(w.packets('phone').map((p) => p.width), [320, 320]);
});

test('screens say which codecs they decode, and get no others', () => {
  const w = world('desk', 'phone');
  const vp9 = 'vp09.01.51.08.03.01.01.01.00';
  const { streamId, screens } = w.streams.open(OWNER, [vp9, 'vp8']);
  assert.deepEqual(screens.map((s) => [s.screenId, s.kind, s.mobile, s.codecs]),
    [['desk', 'websocket', false, ['vp8']], ['phone', 'webrtc', true, ['vp8']]]);
  assert.deepEqual(w.out.map((o) => [o.screen, o.msg]),
    ['desk', 'phone'].map((s) => [s, { type: 'videoProbe', codecs: [vp9] }]));

  w.streams.setDecodes('desk', { [vp9]: true, 'never.asked': true });
  w.streams.setDecodes('phone', { [vp9]: false, vp8: false });
  mock.timers.tick(VIDEO_SCREENS_MS);
  const now = w.told.at(-1)!;
  assert.equal(now.event, 'videoScreensChanged');
  assert.deepEqual((now.payload.screens as Array<{ codecs: string[] }>).map((s) => s.codecs), [[vp9, 'vp8'], ['vp8']]);

  const sent = w.streams.send(OWNER, streamId, {
    codec: vp9, width: 2, height: 2, chunks: [{ type: 'key', timestamp: 0, data: new Uint8Array(1) }],
  });
  assert.equal(sent, 1);
  assert.equal(w.packets('phone').length, 0);
  mock.timers.tick(VIDEO_KEY_ASK_MS);
});

test('packets and streams are checked', () => {
  const w = world('a');
  assert.throws(() => w.streams.open(OWNER, []), /codecs/);
  assert.throws(() => w.streams.open(OWNER, ['vp8; rm']), /not a codec/);
  const { streamId } = w.streams.open(OWNER);
  const good = { codec: 'vp8', width: 2, height: 2, chunks: [{ type: 'key' as const, timestamp: 0, data: new Uint8Array(1) }] };
  for (const bad of [
    { ...good, width: 0 }, { ...good, height: 1.5 }, { ...good, codec: 7 }, { ...good, chunks: [] },
    { ...good, chunks: [{ ...good.chunks[0], type: 'b' }] }, { ...good, chunks: [{ ...good.chunks[0], timestamp: NaN }] },
    { ...good, chunks: [{ ...good.chunks[0], data: 'text' }] },
  ]) {
    assert.throws(() => w.streams.send(OWNER, streamId, bad as never), /sendVideo/);
  }
  assert.equal(w.out.length, 0);
  for (let i = 1; i < 64; i++) w.streams.open(OWNER);
  assert.throws(() => w.streams.open(OWNER), /at most 64/);
  w.streams.open(OTHER);
});
