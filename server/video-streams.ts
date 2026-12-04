/**
 * Live video streams: who owns each one, and what each screen is sent.
 *
 * An abject opens a stream, sends it encoded packets and closes it. Every
 * screen decodes the packets itself. A delta packet only makes sense after
 * the packets before it, so a screen that misses one can show nothing more
 * until the next key frame.
 *
 * Screens differ: one is on this machine, another is a phone on a slow link.
 * Screens acknowledge the packets they have taken. One that falls behind is
 * sent no more video until it has caught up, and then the stream's owner is
 * asked for a key frame. So a slow screen shows fewer pictures, instead of
 * older ones and a desktop stuck behind them, and no screen slows another.
 *
 * Skipping costs that screen a key frame from every stream it shows. It is
 * therefore done only once more than that is waiting (or nothing has moved
 * for a while): a key frame still on its way over a slow link must not cause
 * the next one.
 *
 * Nothing here sends anything: BackendUI does, through VideoStreamHost.
 */

import { v4 as uuidv4 } from 'uuid';
import { require, requireNonEmpty, requireNonEmptyArray } from '../src/core/contracts.js';
import type { AbjectId } from '../src/core/types.js';

/** A picture older than this, beyond the link's own delay, is late. */
export const VIDEO_LATE_MS = 500;
/** A screen that took nothing for this long is behind, however little waits. */
export const VIDEO_STALLED_MS = 4_000;
/** What may always wait for a screen, on top of one key frame per stream. */
export const VIDEO_SLACK_BYTES = 64 * 1024;
/** Never more than this waits for a screen, however fast it was sent. */
export const VIDEO_MAX_WAITING_BYTES = 8 * 1024 * 1024;
/** A stream's owner is asked for a key frame at most this often. */
export const VIDEO_KEY_ASK_MS = 1_000;
/** Changes to the screens are gathered this long before owners are told. */
export const VIDEO_SCREENS_MS = 200;

const MAX_STREAMS_PER_OWNER = 64;
const MAX_PACKET_BYTES = 16 * 1024 * 1024;
const MAX_PACKET_CHUNKS = 256;
const MAX_CODECS = 8;
const MAX_SIDE = 16_384;

/** Every client decodes VP8; another codec is used only once a screen says it can. */
const ALWAYS_DECODED = 'vp8';

export interface VideoChunk {
  type: 'key' | 'delta';
  /** Microseconds, rising within a stream. */
  timestamp: number;
  data: Uint8Array;
}

export interface VideoPacket {
  /** WebCodecs codec string. */
  codec: string;
  width: number;
  height: number;
  /** At least one chunk; the first is a key chunk when the packet starts (or restarts) the picture. */
  chunks: VideoChunk[];
}

/** A connected screen, as a stream's owner sees it. */
export interface VideoScreen {
  /** The clientId of listFrontendClients. */
  screenId: string;
  kind: 'websocket' | 'webrtc';
  mobile: boolean;
  /** Which of the stream's codecs it decodes ('vp8' always). */
  codecs: string[];
  /** It cannot keep up, and is being sent no video for now. */
  behind: boolean;
}

/** What a client said it can do when it connected. Older clients say nothing. */
export interface VideoClientSupport {
  /** It acknowledges packets. Without that nothing is skipped for it. */
  acks?: boolean;
}

export type VideoStreamMsg =
  | { type: 'viewerVideoChunk'; videoId: string; codec: string; width: number; height: number; key: boolean; chunks: VideoChunk[]; seq?: number }
  | { type: 'videoStreamClosed'; videoId: string }
  | { type: 'videoProbe'; codecs: string[] };

export interface VideoStreamHost {
  /** The screens that are ready to be sent to. */
  screens(): Iterable<{ id: string; kind: 'websocket' | 'webrtc'; mobile: boolean }>;
  /** Send to one screen. All of a screen's messages must arrive in order. */
  deliver(screenId: string, msg: VideoStreamMsg): void;
  /** Tell a stream's owner something. */
  notify(ownerId: AbjectId, event: 'videoKeyFrameNeeded' | 'videoScreensChanged', payload: Record<string, unknown>): void;
}

/** Packets on their way to one screen, for all streams together. */
interface Lane {
  acks: boolean;
  nextSeq: number;
  /** In the order sent, so the first entry is the oldest. */
  waiting: Map<number, { at: number; bytes: number; key: boolean }>;
  waitingBytes: number;
  /** Waiting bytes that are not key frames. */
  deltaBytes: number;
  /** The quickest acknowledgement so far: roughly the link's own delay. */
  quickest: number;
  behind: boolean;
  /** Codec string -> whether this screen decodes it; absent until it has answered. */
  decodes: Map<string, boolean>;
}

/** What one screen has of one stream. */
interface View {
  /** It has every packet since a key frame, so a delta packet makes sense to it. */
  current: boolean;
  keyBytes: number;
  codec: string;
  width: number;
  height: number;
}

interface Stream {
  id: string;
  ownerId: AbjectId;
  codecs: string[];
  views: Map<string, View>;
  askedAt: number;
  askTimer?: ReturnType<typeof setTimeout>;
}

export class VideoStreams {
  private readonly streams = new Map<string, Stream>();
  private readonly lanes = new Map<string, Lane>();
  private screensTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly host: VideoStreamHost) {}

  // ── Owners ──────────────────────────────────────────────────────────

  /** Open a stream. Screens are asked which of `codecs` they decode. */
  open(ownerId: AbjectId, codecs: string[] = [ALWAYS_DECODED]): { streamId: string; screens: VideoScreen[] } {
    requireNonEmptyArray(codecs, 'openVideoStream: codecs');
    require(codecs.length <= MAX_CODECS, `openVideoStream: at most ${MAX_CODECS} codecs`);
    for (const codec of codecs) requireCodec(codec, 'openVideoStream');
    const owned = [...this.streams.values()].filter((s) => s.ownerId === ownerId).length;
    require(owned < MAX_STREAMS_PER_OWNER, `openVideoStream: at most ${MAX_STREAMS_PER_OWNER} streams may be open; close one first`);

    const stream: Stream = {
      id: `video-${uuidv4()}`, ownerId, codecs: [...new Set(codecs)], views: new Map(), askedAt: -Infinity,
    };
    this.streams.set(stream.id, stream);
    for (const screen of this.host.screens()) this.probe(screen.id, stream.codecs);
    return { streamId: stream.id, screens: this.screensOf(stream) };
  }

  /**
   * Send one packet to every screen that can use it, or only to
   * `screenIds`. Returns how many it went to.
   */
  send(ownerId: AbjectId, streamId: string, packet: VideoPacket, screenIds?: string[]): number {
    const stream = this.owned(ownerId, streamId, 'sendVideo');
    const bytes = requirePacket(packet);
    require(screenIds === undefined || (Array.isArray(screenIds) && screenIds.every((id) => typeof id === 'string')),
      'sendVideo: screens must be a list of screen ids');
    const key = packet.chunks[0]!.type === 'key';
    const now = Date.now();
    let sent = 0;
    let ask = false;

    for (const screen of this.host.screens()) {
      if (screenIds && !screenIds.includes(screen.id)) continue;
      const lane = this.laneFor(screen.id);
      if (lane.decodes.get(packet.codec) === false) continue;
      const view = this.viewFor(stream, screen.id);
      // A new size or codec starts over, whatever came before it.
      const restarts = view.codec !== packet.codec || view.width !== packet.width || view.height !== packet.height;
      if (restarts && !key) view.current = false;

      if (!lane.behind && this.overloaded(screen.id, lane, now)) {
        lane.behind = true;
        this.screensChanged();
      }
      // Only a stream that is skipped needs a key frame later. One that sends
      // nothing meanwhile keeps the picture it has.
      if (lane.behind) { view.current = false; continue; }
      if (!view.current && !key) { ask = true; continue; }

      view.current = true;
      view.codec = packet.codec;
      view.width = packet.width;
      view.height = packet.height;
      if (key) view.keyBytes = bytes;
      const seq = lane.nextSeq++;
      if (lane.acks) {
        lane.waiting.set(seq, { at: now, bytes, key });
        lane.waitingBytes += bytes;
        if (!key) lane.deltaBytes += bytes;
      }
      this.host.deliver(screen.id, {
        type: 'viewerVideoChunk', videoId: stream.id, codec: packet.codec,
        width: packet.width, height: packet.height, key, chunks: packet.chunks, seq,
      });
      sent++;
    }
    if (ask) this.askForKey(stream);
    return sent;
  }

  close(ownerId: AbjectId, streamId: string): void {
    this.remove(this.owned(ownerId, streamId, 'closeVideoStream'));
  }

  /** An abject is gone, and its streams with it. */
  closeAllOf(ownerId: AbjectId): void {
    for (const stream of [...this.streams.values()]) {
      if (stream.ownerId === ownerId) this.remove(stream);
    }
  }

  has(streamId: string): boolean {
    return this.streams.has(streamId);
  }

  // ── Screens ─────────────────────────────────────────────────────────

  /** A client said what it can do. This comes before it is ready. */
  setSupport(screenId: string, support: VideoClientSupport | undefined): void {
    this.laneFor(screenId).acks = support?.acks === true;
  }

  /** A screen is ready: it has nothing yet, and needs a key frame of every stream. */
  screenReady(screenId: string): void {
    for (const stream of this.streams.values()) {
      stream.views.delete(screenId);
      this.askForKey(stream);
    }
    this.probe(screenId, [...new Set([...this.streams.values()].flatMap((s) => s.codecs))]);
    this.screensChanged();
  }

  screenGone(screenId: string): void {
    this.lanes.delete(screenId);
    for (const stream of this.streams.values()) stream.views.delete(screenId);
    this.screensChanged();
  }

  /** A screen's answer to a probe: which codecs it decodes. */
  setDecodes(screenId: string, codecs: Record<string, unknown>): void {
    const lane = this.lanes.get(screenId);
    if (!lane) return;
    const asked = new Set([...this.streams.values()].flatMap((s) => s.codecs));
    for (const [codec, yes] of Object.entries(codecs)) {
      // Only codecs some stream asked about: a client cannot grow the list.
      if (codec !== ALWAYS_DECODED && asked.has(codec)) lane.decodes.set(codec, yes === true);
    }
    this.screensChanged();
  }

  /** A screen has taken these packets. */
  acknowledge(screenId: string, seqs: number[]): void {
    const lane = this.lanes.get(screenId);
    if (!lane) return;
    const now = Date.now();
    for (const seq of seqs) {
      const packet = lane.waiting.get(seq);
      if (!packet) continue;
      lane.waiting.delete(seq);
      lane.waitingBytes -= packet.bytes;
      if (!packet.key) lane.deltaBytes -= packet.bytes;
      lane.quickest = Math.min(lane.quickest, now - packet.at);
    }
    if (lane.behind && lane.waiting.size === 0) {
      lane.behind = false;
      for (const stream of this.streams.values()) {
        if (stream.views.get(screenId)?.current === false) this.askForKey(stream);
      }
      this.screensChanged();
    }
  }

  /** Drop every timer (BackendUI is stopping). */
  stop(): void {
    clearTimeout(this.screensTimer);
    this.screensTimer = undefined;
    for (const stream of this.streams.values()) clearTimeout(stream.askTimer);
    this.streams.clear();
    this.lanes.clear();
  }

  // ── Internal ────────────────────────────────────────────────────────

  private owned(ownerId: AbjectId, streamId: string, what: string): Stream {
    requireNonEmpty(streamId, `${what}: streamId`);
    const stream = this.streams.get(streamId);
    require(stream !== undefined && stream.ownerId === ownerId, `${what}: you have no open stream '${streamId}'`);
    return stream;
  }

  private remove(stream: Stream): void {
    clearTimeout(stream.askTimer);
    this.streams.delete(stream.id);
    for (const screen of this.host.screens()) {
      if (stream.views.has(screen.id)) this.host.deliver(screen.id, { type: 'videoStreamClosed', videoId: stream.id });
    }
  }

  private laneFor(screenId: string): Lane {
    let lane = this.lanes.get(screenId);
    if (!lane) {
      lane = {
        acks: false, nextSeq: 1, waiting: new Map(), waitingBytes: 0, deltaBytes: 0,
        quickest: Infinity, behind: false, decodes: new Map(),
      };
      this.lanes.set(screenId, lane);
    }
    return lane;
  }

  private viewFor(stream: Stream, screenId: string): View {
    let view = stream.views.get(screenId);
    if (!view) {
      view = { current: false, keyBytes: 0, codec: '', width: 0, height: 0 };
      stream.views.set(screenId, view);
    }
    return view;
  }

  private overloaded(screenId: string, lane: Lane, now: number): boolean {
    if (lane.waitingBytes > VIDEO_MAX_WAITING_BYTES) return true;
    const oldest = lane.waiting.values().next().value;
    if (!oldest) return false;
    const late = now - oldest.at - (Number.isFinite(lane.quickest) ? lane.quickest : 0);
    if (late > VIDEO_STALLED_MS) return true;
    if (late <= VIDEO_LATE_MS) return false;
    let catchingUp = VIDEO_SLACK_BYTES;
    for (const stream of this.streams.values()) {
      const view = stream.views.get(screenId);
      if (view?.current) catchingUp += view.keyBytes;
    }
    return lane.deltaBytes > catchingUp;
  }

  private probe(screenId: string, codecs: string[]): void {
    const lane = this.laneFor(screenId);
    const ask = codecs.filter((c) => c !== ALWAYS_DECODED && !lane.decodes.has(c));
    if (ask.length > 0) this.host.deliver(screenId, { type: 'videoProbe', codecs: ask });
  }

  /** Screens that can take a key frame of this stream and need one. */
  private needKey(stream: Stream): string[] {
    const ids: string[] = [];
    for (const screen of this.host.screens()) {
      if (this.lanes.get(screen.id)?.behind) continue;
      if (!stream.views.get(screen.id)?.current) ids.push(screen.id);
    }
    return ids;
  }

  private askForKey(stream: Stream): void {
    if (stream.askTimer !== undefined) return;
    const wait = Math.max(0, stream.askedAt + VIDEO_KEY_ASK_MS - Date.now());
    stream.askTimer = setTimeout(() => {
      stream.askTimer = undefined;
      if (this.streams.get(stream.id) !== stream) return;
      const screens = this.needKey(stream);
      if (screens.length === 0) return;
      stream.askedAt = Date.now();
      this.host.notify(stream.ownerId, 'videoKeyFrameNeeded', { streamId: stream.id, screens });
    }, wait);
  }

  private screensOf(stream: Stream): VideoScreen[] {
    return [...this.host.screens()].map((screen) => {
      const lane = this.laneFor(screen.id);
      return {
        screenId: screen.id,
        kind: screen.kind,
        mobile: screen.mobile,
        codecs: stream.codecs.filter((c) => c === ALWAYS_DECODED || lane.decodes.get(c) === true),
        behind: lane.behind,
      };
    });
  }

  private screensChanged(): void {
    if (this.screensTimer !== undefined || this.streams.size === 0) return;
    this.screensTimer = setTimeout(() => {
      this.screensTimer = undefined;
      for (const stream of this.streams.values()) {
        this.host.notify(stream.ownerId, 'videoScreensChanged', { streamId: stream.id, screens: this.screensOf(stream) });
      }
    }, VIDEO_SCREENS_MS);
  }
}

function requireCodec(codec: unknown, what: string): void {
  require(typeof codec === 'string' && /^[\w.]{1,64}$/.test(codec), `${what}: not a codec string: ${String(codec)}`);
}

/** Check one packet and return its size in bytes. */
function requirePacket(packet: VideoPacket): number {
  requireCodec(packet.codec, 'sendVideo');
  for (const side of [packet.width, packet.height]) {
    require(Number.isInteger(side) && side > 0 && side <= MAX_SIDE, `sendVideo: width and height must be 1 to ${MAX_SIDE}`);
  }
  requireNonEmptyArray(packet.chunks, 'sendVideo: chunks');
  require(packet.chunks.length <= MAX_PACKET_CHUNKS, `sendVideo: at most ${MAX_PACKET_CHUNKS} chunks`);
  let bytes = 0;
  for (const chunk of packet.chunks) {
    require(chunk.type === 'key' || chunk.type === 'delta', "sendVideo: a chunk's type is 'key' or 'delta'");
    require(Number.isFinite(chunk.timestamp), 'sendVideo: a chunk needs a timestamp in microseconds');
    require(chunk.data instanceof Uint8Array && chunk.data.byteLength > 0, 'sendVideo: a chunk needs data');
    bytes += chunk.data.byteLength;
  }
  require(bytes <= MAX_PACKET_BYTES, `sendVideo: at most ${MAX_PACKET_BYTES} bytes`);
  return bytes;
}
