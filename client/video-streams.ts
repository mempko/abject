/**
 * Live video on this screen: one WebCodecs decoder per stream.
 *
 * Each decoded frame is drawn into an offscreen canvas, which the compositor
 * copies wherever a 'videoFrame' draw command shows the stream. Because a
 * real codec does it, the picture is whole at every step.
 *
 * Packets that carry a `seq` are acknowledged, which is how the backend
 * learns that this screen keeps up (server/video-streams.ts). The answer
 * waits while the decoder is full, so a slow decoder counts like a slow link.
 */

import type { ViewerVideoChunkMsg } from '../server/ws-protocol.js';

/** With more than this waiting to be decoded, packets go unacknowledged. */
const MAX_DECODE_QUEUE = 4;

/**
 * VP8 cannot say which colours it holds, and browsers differ in what they
 * assume, so they are told. Other codecs carry their own.
 */
const VP8_COLOURS: VideoColorSpaceInit = {
  primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false,
};

export interface ClientVideoHost {
  /** A stream has a new canvas (its first, or one for a new size). */
  show(videoId: string, canvas: OffscreenCanvas): void;
  /** A new frame is in the stream's canvas. */
  drawn(videoId: string): void;
  remove(videoId: string): void;
  acknowledge(seqs: number[]): void;
}

interface Decoding {
  decoder: VideoDecoder;
  canvas: OffscreenCanvas;
  configured: boolean;
  /** The last timestamp handed to the decoder: they must rise. */
  lastTimestamp: number;
  width: number;
  height: number;
  /** Packets to acknowledge once the decoder has room. */
  unanswered: number[];
}

function decoderConfig(codec: string): VideoDecoderConfig {
  return {
    codec,
    // The stream is shown as it arrives: without this the decoder may hold
    // frames back.
    optimizeForLatency: true,
    ...(codec === 'vp8' ? { colorSpace: VP8_COLOURS } : {}),
  };
}

/** Which of these codecs this browser decodes. */
export async function probeVideoCodecs(codecs: string[]): Promise<Record<string, boolean>> {
  const answers: Record<string, boolean> = {};
  for (const codec of codecs) {
    try {
      answers[codec] = typeof VideoDecoder !== 'undefined'
        && (await VideoDecoder.isConfigSupported(decoderConfig(codec))).supported === true;
    } catch {
      answers[codec] = false; // not a codec this browser has heard of
    }
  }
  return answers;
}

export class ClientVideoStreams {
  private readonly streams = new Map<string, Decoding>();

  constructor(private readonly host: ClientVideoHost) {}

  handlePacket(msg: ViewerVideoChunkMsg): void {
    const stream = this.decode(msg);
    if (msg.seq === undefined) return;
    if (!stream) {
      this.host.acknowledge([msg.seq]);
      return;
    }
    stream.unanswered.push(msg.seq);
    this.answer(stream);
  }

  close(videoId: string): void {
    const stream = this.streams.get(videoId);
    if (!stream) return;
    this.streams.delete(videoId);
    this.release(stream);
    this.host.remove(videoId);
  }

  /** The connection is new: what was sent on the last one no longer counts. */
  closeAll(): void {
    for (const [videoId, stream] of this.streams) {
      stream.unanswered = [];
      this.release(stream);
      this.host.remove(videoId);
    }
    this.streams.clear();
  }

  /** Decode a packet. Returns its stream, or undefined when there is nothing to wait for. */
  private decode(msg: ViewerVideoChunkMsg): Decoding | undefined {
    if (typeof VideoDecoder === 'undefined') return undefined;
    const stream = this.streamFor(msg);
    if (!stream) return undefined;

    if (msg.key || !stream.configured) {
      // A key frame restarts the stream, so that nothing is predicted from
      // frames of an interrupted or differently sized one.
      try { stream.decoder.reset(); } catch { /* not configured yet */ }
      try {
        stream.decoder.configure({
          ...decoderConfig(msg.codec), codedWidth: stream.width, codedHeight: stream.height,
        });
        stream.configured = true;
        // Timestamps are per stream, and start again when the sender does.
        stream.lastTimestamp = -1;
      } catch {
        stream.configured = false;
        return stream;
      }
    }
    for (const chunk of msg.chunks) {
      try {
        // Even after a restart they must rise within what this decoder got.
        const timestamp = Math.max(chunk.timestamp, stream.lastTimestamp + 1);
        stream.decoder.decode(new EncodedVideoChunk({
          type: chunk.type === 'key' ? 'key' : 'delta', timestamp, data: chunk.data,
        }));
        stream.lastTimestamp = timestamp;
      } catch {
        // Nothing more can be decoded before the next key frame.
        stream.configured = false;
        break;
      }
    }
    return stream;
  }

  private streamFor(msg: ViewerVideoChunkMsg): Decoding | undefined {
    const width = Math.max(2, msg.width);
    const height = Math.max(2, msg.height);
    const known = this.streams.get(msg.videoId);
    // A decoder that failed is closed for good, so it is replaced.
    if (known && known.decoder.state !== 'closed' && known.width === width && known.height === height) return known;
    if (known) this.release(known);

    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      this.streams.delete(msg.videoId);
      return undefined;
    }
    const stream: Decoding = {
      decoder: new VideoDecoder({
        output: (frame) => {
          try {
            if (this.streams.get(msg.videoId) !== stream) return;
            if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
              canvas.width = frame.displayWidth;
              canvas.height = frame.displayHeight;
            }
            ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
            this.host.drawn(msg.videoId);
          } finally {
            frame.close();
          }
          this.answer(stream);
        },
        // A bad packet closes the decoder; the next key frame starts another.
        error: () => this.answer(stream),
      }),
      canvas, configured: false, lastTimestamp: -1, width, height, unanswered: [],
    };
    stream.decoder.addEventListener('dequeue', () => this.answer(stream));
    this.streams.set(msg.videoId, stream);
    this.host.show(msg.videoId, canvas);
    return stream;
  }

  private release(stream: Decoding): void {
    try { stream.decoder.close(); } catch { /* already closed */ }
    this.answer(stream);
  }

  /** Acknowledge what the stream has taken, unless its decoder is full. */
  private answer(stream: Decoding): void {
    if (stream.unanswered.length === 0) return;
    if (stream.decoder.state !== 'closed' && stream.decoder.decodeQueueSize > MAX_DECODE_QUEUE) return;
    this.host.acknowledge(stream.unanswered.splice(0));
  }
}
