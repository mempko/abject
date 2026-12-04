/**
 * Peer-to-peer transport using WebRTC DataChannel.
 *
 * Connection flow:
 * 1. WebRTC connection established via signaling (SDP + ICE)
 * 2. Exchange public keys over DataChannel, verify PeerId matches
 * 3. ECDH key agreement → derive AES-256-GCM session key
 * 4. All subsequent messages encrypted with session key
 */

import { AbjectMessage } from '../core/types.js';
import { require as precondition, ContractViolation } from '../core/contracts.js';
import { serialize, deserialize, validateMessageShape } from '../core/message.js';
import { WireEncoder, WireDecoder } from './wire-codec.js';
import { Transport, TransportConfig, type AuthenticatedSessionMetadata } from './transport.js';
import type { PeerId } from '../core/identity.js';
import {
  importExchangePublicKey,
  importSigningPublicKey,
  derivePeerIdFromJwk,
  deriveSessionKey,
  aesEncryptBytes,
  aesDecryptBytes,
} from '../core/identity.js';
import type { SignalingRelay } from './signaling.js';
import { deflateSync, inflateSync } from 'fflate';
import { Log } from '../core/timed-log.js';

// ── Binary frame format for encrypted DataChannel traffic ───────────────
//
// All encrypted payloads ride as Uint8Array frames. This avoids base64
// inflation (~33%) and the JSON envelope overhead that plagued the old
// gz+base64-in-JSON wrapping. Handshake and ping/pong stay as small JSON
// strings — they predate the session key anyway.
//
// Complete frame:
//   byte 0:        type (0x01–0x04 or 0x06 — see FRAME_* below)
//   bytes 1–12:    IV (12 bytes for AES-GCM)
//   bytes 13+:     ciphertext (compressed-then-encrypted if type even)
//
// Chunk frame (when a complete frame exceeds MAX_CHUNK_SIZE):
//   byte 0:        0x05
//   bytes 1–4:     chunk id (uint32 BE)
//   bytes 5–6:     idx       (uint16 BE)
//   bytes 7–8:     total     (uint16 BE)
//   bytes 9+:      slice of the original complete-frame bytes
//
// Reassembled chunks concat into a complete-frame byte sequence starting
// at byte 0 — which is then parsed by the same code path.
const FRAME_ENC_MSG       = 0x01; // encrypted AbjectMessage, plaintext uncompressed
const FRAME_ENC_MSG_GZ    = 0x02; // encrypted AbjectMessage, plaintext deflate-compressed
const FRAME_ENC_RAW       = 0x03; // encrypted raw UI payload, plaintext uncompressed
const FRAME_ENC_RAW_GZ    = 0x04; // encrypted raw UI payload, plaintext deflate-compressed
const FRAME_CHUNK         = 0x05;
const FRAME_ENC_VIDEO     = 0x06; // encrypted UI video, never compressed again
const COMPRESS_THRESHOLD  = 256;  // bytes — skip deflate for small payloads

const log = new Log('PeerTransport');

const PONG_MISS_LIMIT = 3;
const MAX_CHUNK_SIZE = 200_000; // 200KB per chunk (safe under 256KB SCTP limit)
const CHUNK_REASSEMBLY_TIMEOUT = 30_000; // 30s to receive all chunks
const CHUNK_REASSEMBLY_WARN_AT = 8_000;  // warn after 8s if still waiting
const CONNECTION_TIMEOUT = 20_000; // 20s max to establish DataChannel
const VIDEO_CHANNEL = 'abjects-video'; // label of the second DataChannel (see sendVideo)
const VIDEO_CHANNEL_TIMEOUT = 5_000; // after this, video uses the main channel

// Epochs are receiver-local and peer-scoped rather than transport-instance
// scoped: PeerRegistry may replace a PeerTransport object during reconnect.
const sessionEpochs = new Map<string, number>();

function nextSessionEpoch(localPeerId: PeerId, remotePeerId: PeerId): number {
  const key = `${localPeerId}\0${remotePeerId}`;
  const next = (sessionEpochs.get(key) ?? 0) + 1;
  sessionEpochs.set(key, next);
  return next;
}

export interface PeerTransportConfig extends TransportConfig {
  localPeerId: PeerId;
  remotePeerId: PeerId;
  signalingClient: SignalingRelay;
  localPublicSigningKey: string;   // JWK
  localPublicExchangeKey: string;  // JWK
  localExchangePrivateKey: CryptoKey;
  iceServers?: RTCIceServer[];
}

type HandshakeState = 'none' | 'awaiting-keys' | 'verified' | 'encrypted';

/**
 * WebRTC DataChannel transport for peer-to-peer communication.
 * Provides application-layer encryption on top of DTLS.
 */
export class PeerTransport extends Transport {
  readonly localPeerId: PeerId;
  readonly remotePeerId: PeerId;

  private peerConnection?: RTCPeerConnection;
  private dataChannel?: RTCDataChannel;
  private videoChannel?: RTCDataChannel;
  /** Where video is sent, settled by the first sendVideo of a session. */
  private videoRoute?: Promise<RTCDataChannel>;
  private signalingClient: SignalingRelay;
  private localPublicSigningKey: string;
  private localPublicExchangeKey: string;
  private localExchangePrivateKey: CryptoKey;
  private sessionKey?: CryptoKey;
  private handshakeState: HandshakeState = 'none';
  private iceServers: RTCIceServer[];
  private pendingCandidates: RTCIceCandidateInit[] = [];
  private offerGeneration = 0;  // incremented on each new SDP offer/answer cycle
  private pingInterval?: ReturnType<typeof setInterval>;
  private authenticatedSession?: AuthenticatedSessionMetadata;
  private authenticatedChannel?: RTCDataChannel;
  private lastAuthenticatedTrafficAt = 0;
  private leaseDisconnectEpoch?: number;
  private lastDisconnectedSessionEpoch = 0;
  private chunkCounter = 0;
  private pendingChunks: Map<string, { total: number; parts: Map<number, Uint8Array>; size: number; timer: ReturnType<typeof setTimeout>; warnTimer: ReturnType<typeof setTimeout> }> = new Map();
  private connectionTimer?: ReturnType<typeof setTimeout>;

  // Throttled recv logging — per-message logs at 60fps UI traffic drown the
  // log, so aggregate and emit a summary at most once per window.
  private recvLogCount = 0;
  private recvLogLastEmit = 0;
  private droppedNoConsumerCount = 0;
  private droppedNoConsumerLastEmit = 0;
  private static readonly RECV_LOG_INTERVAL_MS = 5_000;

  constructor(config: PeerTransportConfig) {
    super({ ...config, heartbeatInterval: config.heartbeatInterval ?? 10_000 });
    this.localPeerId = config.localPeerId;
    this.remotePeerId = config.remotePeerId;
    this.signalingClient = config.signalingClient;
    this.localPublicSigningKey = config.localPublicSigningKey;
    this.localPublicExchangeKey = config.localPublicExchangeKey;
    this.localExchangePrivateKey = config.localExchangePrivateKey;
    this.iceServers = config.iceServers ?? [
      { urls: 'stun:stun.l.google.com:19302' },
    ];
  }

  /**
   * Initiate a connection to the remote peer (caller side).
   * Creates SDP offer and sends it via signaling.
   */
  async connect(_endpoint: string): Promise<void> {
    this.setState('connecting');
    this.offerGeneration++;
    this.createPeerConnection();

    // Create DataChannel (caller creates it)
    this.dataChannel = this.peerConnection!.createDataChannel('abjects', {
      ordered: true,
    });
    this.setupDataChannel(this.dataChannel);

    // Create and send SDP offer
    const offer = await this.peerConnection!.createOffer();
    await this.peerConnection!.setLocalDescription(offer);
    this.signalingClient.sendSdpOffer(
      this.localPeerId,
      this.remotePeerId,
      offer,
    );

    // Auto-disconnect if DataChannel doesn't open within timeout
    this.connectionTimer = setTimeout(() => {
      if (this.state === 'connecting') {
        log.warn(`Connection timeout for ${this.remotePeerId.slice(0, 16)} (${CONNECTION_TIMEOUT / 1000}s)`);
        this.disconnect();
      }
    }, CONNECTION_TIMEOUT);
  }

  /**
   * Handle an incoming SDP offer (callee side).
   * Creates SDP answer and sends it via signaling.
   */
  async handleSdpOffer(sdp: RTCSessionDescriptionInit): Promise<void> {
    if (!this.peerConnection) {
      this.setState('connecting');
      this.createPeerConnection();
    }

    // New negotiation context — increment generation so stale candidates are ignored
    this.offerGeneration++;
    const gen = this.offerGeneration;

    try {
      await this.peerConnection!.setRemoteDescription(new RTCSessionDescription(sdp));
    } catch (err) {
      log.warn(`Failed to set remote offer for ${this.remotePeerId.slice(0, 16)}: ${err instanceof Error ? err.message : err}`);
      // Reset the PeerConnection so the next attempt starts clean
      this.resetForGlare();
      throw err;
    }

    // Apply only ICE candidates from the current generation
    for (const candidate of this.pendingCandidates) {
      const candidateGen = (candidate as RTCIceCandidateInit & { _generation?: number })._generation;
      if (candidateGen !== undefined && candidateGen !== gen) continue; // stale
      try {
        await this.peerConnection!.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        // Stale candidates from ICE glare — safe to discard
      }
    }
    this.pendingCandidates = [];

    const answer = await this.peerConnection!.createAnswer();
    await this.peerConnection!.setLocalDescription(answer);
    this.signalingClient.sendSdpAnswer(
      this.localPeerId,
      this.remotePeerId,
      answer,
    );
  }

  /**
   * Handle an incoming SDP answer (caller side).
   */
  async handleSdpAnswer(sdp: RTCSessionDescriptionInit): Promise<void> {
    precondition(this.peerConnection !== undefined, 'No peer connection');

    // Stale-transport guard: an answer only applies while the offer it answers
    // is still pending ('have-local-offer'). After resetForGlare() or a
    // re-offer, the connection returns to 'stable' — an answer arriving then
    // belongs to an abandoned offer cycle (the reconnect race that produced
    // "Unexpected remote answer description in signaling state stable" at
    // boot). Drop it instead of erroring; the live negotiation proceeds on
    // its own path.
    if (this.peerConnection!.signalingState !== 'have-local-offer') {
      log.warn(`Ignoring stale SDP answer for ${this.remotePeerId.slice(0, 16)} (signaling state ${this.peerConnection!.signalingState}, expected have-local-offer)`);
      return;
    }

    const gen = this.offerGeneration;

    try {
      await this.peerConnection!.setRemoteDescription(new RTCSessionDescription(sdp));
    } catch (err) {
      log.error(`Failed to set remote answer for ${this.remotePeerId.slice(0, 16)}:`, err);
      throw err;
    }

    // Apply only ICE candidates from the current generation
    for (const candidate of this.pendingCandidates) {
      const candidateGen = (candidate as RTCIceCandidateInit & { _generation?: number })._generation;
      if (candidateGen !== undefined && candidateGen !== gen) continue; // stale
      try {
        await this.peerConnection!.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        // Stale candidates from ICE glare — safe to discard
      }
    }
    this.pendingCandidates = [];
  }

  /**
   * Handle an incoming ICE candidate from the signaling server.
   */
  async handleIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    // [ICE-DIAG] Log remote candidate type (what the peer is offering).
    {
      const c = candidate.candidate ?? '';
      const typ = /typ (\w+)/.exec(c)?.[1] ?? '?';
      log.info(`[ICE-DIAG] REMOTE cand from ${this.remotePeerId.slice(0, 12)}: typ=${typ} ${c.slice(0, 80)}`);
    }
    if (!this.peerConnection ||
        !this.peerConnection.remoteDescription ||
        this.peerConnection.signalingState === 'have-local-offer') {
      // Queue if remote description not yet set (includes ICE glare scenarios
      // where candidates arrive for a rejected offer).
      // Tag with current generation so stale candidates can be filtered later.
      (candidate as RTCIceCandidateInit & { _generation?: number })._generation = this.offerGeneration;
      this.pendingCandidates.push(candidate);
      return;
    }
    try {
      await this.peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
    } catch {
      // During ICE glare recovery, stale candidates may arrive — safe to discard
    }
  }

  /**
   * Reset the PeerConnection for ICE glare recovery (loser side).
   * Destroys the current PeerConnection without triggering disconnect events,
   * preserving queued pendingCandidates so the remote peer's trickled ICE
   * candidates survive into the new connection.
   *
   * Note: We can't use SDP rollback because node-datachannel's polyfill
   * silently ignores setLocalDescription({type: 'rollback'}).
   */
  resetForGlare(): void {
    // Detach ALL event handlers BEFORE close() so the 'closed'/'close'
    // events don't trigger handleDisconnect and cascade to onDisconnect
    // (which would delete the transport from PeerRegistry's map).
    if (this.dataChannel) {
      this.dataChannel.onopen = null;
      this.dataChannel.onclose = null;
      this.dataChannel.onerror = null;
      this.dataChannel.onmessage = null;
      this.dataChannel.close();
      this.dataChannel = undefined;
    }
    this.dropVideoChannel();

    if (this.peerConnection) {
      this.peerConnection.oniceconnectionstatechange = null;
      this.peerConnection.ondatachannel = null;
      this.peerConnection.onicecandidate = null;
      this.peerConnection.close();
      this.peerConnection = undefined;
    }

    this.stopPing();
    if (this.connectionTimer) { clearTimeout(this.connectionTimer); this.connectionTimer = undefined; }
    this.sessionKey = undefined;
    this.handshakeState = 'none';
    this.authenticatedSession = undefined;
    this.authenticatedChannel = undefined;
    this.leaseDisconnectEpoch = undefined;
    // Clear stale candidates from previous negotiation context.
    // Old candidates have ufrag/pwd that won't match the new offer,
    // causing libdatachannel to reject the SDP with "Invalid ICE settings".
    // Fresh candidates will arrive after the new offer/answer exchange.
    this.pendingCandidates = [];
  }

  async disconnect(): Promise<void> {
    this.disconnectCurrentSession('Client disconnect');
  }

  /** Close the current connection and funnel cleanup/events through handleDisconnect. */
  private disconnectCurrentSession(reason: string): void {
    const session = this.authenticatedSession;
    this.stopPing();
    if (this.connectionTimer) { clearTimeout(this.connectionTimer); this.connectionTimer = undefined; }
    this.pendingCandidates = [];
    if (this.dataChannel) {
      const dc = this.dataChannel;
      this.dataChannel = undefined;
      dc.onopen = null;
      dc.onclose = null;
      dc.onerror = null;
      dc.onmessage = null;
      dc.close();
    }
    this.dropVideoChannel();
    if (this.peerConnection) {
      const pc = this.peerConnection;
      this.peerConnection = undefined;
      pc.oniceconnectionstatechange = null;
      pc.ondatachannel = null;
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.close();
    }
    this.handleDisconnect(reason, session);
  }

  /**
   * Send a message to the remote peer.
   * Post-handshake, messages ride as encrypted binary wire-codec frames.
   * Pre-handshake (no session key yet) they ride as plaintext JSON strings —
   * the handshake exchange itself predates the codec pair.
   */
  async send(message: AbjectMessage): Promise<void> {
    precondition(this.dataChannel !== undefined, 'DataChannel not open');
    precondition(this.dataChannel!.readyState === 'open', 'DataChannel not open');

    if (this.sessionKey) {
      // Encode inside the ordered send chain: the wire codec is stateful, so
      // table mutations must happen in wire order.
      await this.enqueueSend(() =>
        this.sendEncryptedBytes(this.wireEnc.encodeFrame(message, false), false));
    } else if (!this.trySend(serialize(message))) {
      throw new Error('DataChannel send failed (channel closed or native throw)');
    }
  }

  /**
   * Serialize encrypted sends. AES-GCM encryption is async with no cross-call
   * ordering guarantee; without this chain two in-flight sends could hit the
   * DataChannel out of encode order and desync the remote wire decoder.
   */
  private enqueueSend(task: () => Promise<void>): Promise<void> {
    const run = this.sendChain.then(task);
    this.sendChain = run.catch(() => { /* next send proceeds; caller sees the error via `run` */ });
    return run;
  }

  private sendChain: Promise<void> = Promise.resolve();

  /**
   * Serialize inbound handling. onmessage fires in channel order, but decrypt
   * and decode are async, so without this chain two in-flight frames could
   * reach the stateful wire decoder out of arrival order and desync its
   * string-intern table ('wire string ref N out of range'). The mirror image
   * of enqueueSend.
   */
  private enqueueRecv(task: () => Promise<void>): void {
    this.recvChain = this.recvChain.then(task).catch((err) => {
      log.error('Failed to handle inbound frame:', err);
      this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
    });
  }

  private recvChain: Promise<void> = Promise.resolve();
  /** Wire codec pair for AbjectMessage frames, per-connection like the session key. */
  private wireEnc = new WireEncoder();
  private wireDec = new WireDecoder();

  /**
   * Centralized DataChannel send. Re-checks readyState immediately before
   * the native call and wraps the call in try/catch so a synchronous throw
   * from libdatachannel (which can otherwise propagate as Napi::Error into
   * a noexcept native frame and terminate the process) lands on a single
   * catchable path. Triggers a clean disconnect on any failure.
   */
  private trySend(data: string | Uint8Array<ArrayBuffer>, dc = this.dataChannel): boolean {
    try {
      if (!dc || dc.readyState !== 'open') return false;
      // Branched call: RTCDataChannel.send is overloaded per payload type
      // and rejects a string | Uint8Array union.
      if (typeof data === 'string') {
        dc.send(data);
      } else {
        dc.send(data);
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`DataChannel send failed for ${this.remotePeerId.slice(0, 16)}: ${msg}`);
      this.handleDisconnect(`Send threw: ${msg}`);
      return false;
    }
  }

  /**
   * Send a raw payload (UI protocol wire frame or pre-auth JSON string) over
   * the encrypted DataChannel, bypassing AbjectMessage serialize/deserialize.
   * Compression and chunking still apply. Used by WebRTCUITransport for
   * browser ↔ server UI traffic.
   */
  async sendRaw(data: string | Uint8Array): Promise<void> {
    precondition(this.dataChannel !== undefined, 'DataChannel not open');
    precondition(this.dataChannel!.readyState === 'open', 'DataChannel not open');
    precondition(this.sessionKey !== undefined, 'Session key not established');
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    // Chained for the same ordering reason as send(): the UI wire codec on
    // top of this path is stateful too.
    await this.enqueueSend(() => this.sendEncryptedBytes(bytes, true));
  }

  /**
   * Register a handler for raw payloads received post-handshake — bytes sent
   * via sendRaw (UI protocol wire frames or pre-auth JSON as UTF-8), not
   * AbjectMessages. Consumers decode; the transport does not interpret.
   */
  onRawMessage(handler: (data: Uint8Array) => void): void {
    this.rawMessageHandler = handler;
  }

  private rawMessageHandler?: (data: Uint8Array) => void;

  // ── Video ─────────────────────────────────────────────────────────────

  /**
   * Send UI video. It has a DataChannel of its own, so a lost packet of
   * video holds up only video. Video stays in order with video, and not
   * with anything else, so each payload must stand alone.
   *
   * Send it only to a peer known to understand it: an older one takes any
   * second channel for its main one. If the channel does not open, video
   * uses the main channel for the rest of the session.
   */
  async sendVideo(data: Uint8Array): Promise<void> {
    precondition(this.sessionKey !== undefined, 'Session key not established');
    const session = this.authenticatedSession;
    const run = this.videoSendChain.then(async () => {
      const channel = await (this.videoRoute ??= this.openVideoChannel());
      // Meant for a session that has ended: the next one starts afresh.
      if (!this.sessionKey || this.authenticatedSession !== session) return;
      const { iv, ciphertext } = await aesEncryptBytes(this.sessionKey, data);
      if (this.authenticatedSession !== session) return;
      this.sendFrame(FRAME_ENC_VIDEO, iv, ciphertext, channel);
    });
    this.videoSendChain = run.catch(() => { /* the caller sees the error via `run` */ });
    return run;
  }

  /** Register a handler for what the peer sent with sendVideo. */
  onVideoMessage(handler: (data: Uint8Array) => void): void {
    this.videoMessageHandler = handler;
  }

  private videoMessageHandler?: (data: Uint8Array) => void;
  private videoSendChain: Promise<void> = Promise.resolve();
  private videoRecvChain: Promise<void> = Promise.resolve();

  /** Open the video channel; resolves to it, or to the main one if it does not open in time. */
  private openVideoChannel(): Promise<RTCDataChannel> {
    const main = this.dataChannel;
    precondition(main !== undefined && this.peerConnection !== undefined, 'DataChannel not open');
    return new Promise((resolve) => {
      let channel: RTCDataChannel | undefined;
      const fallBack = (why: string) => {
        clearTimeout(timer);
        if (channel) { channel.onopen = null; channel.onclose = null; channel.onerror = null; channel.close(); }
        log.warn(`no video channel to ${this.remotePeerId.slice(0, 16)} (${why}); video uses the main channel`);
        resolve(main);
      };
      const timer = setTimeout(() => fallBack('it did not open in time'), VIDEO_CHANNEL_TIMEOUT);
      try {
        channel = this.peerConnection!.createDataChannel(VIDEO_CHANNEL, { ordered: true });
      } catch (err) {
        fallBack(err instanceof Error ? err.message : String(err));
        return;
      }
      const opened = channel;
      opened.onclose = () => fallBack('it closed');
      opened.onerror = () => fallBack('it failed');
      opened.onopen = () => {
        clearTimeout(timer);
        if (this.dataChannel !== main) { opened.onclose = null; opened.close(); resolve(main); return; }
        this.useVideoChannel(opened);
        resolve(opened);
      };
    });
  }

  /** Both ends: receive on the video channel, and end the session if it closes. */
  private useVideoChannel(channel: RTCDataChannel): void {
    const session = this.authenticatedSession;
    this.videoChannel = channel;
    try { channel.binaryType = 'arraybuffer'; } catch { /* not supported on this stack */ }
    channel.onerror = null;
    // What was on its way is lost, and the sender would wait for it for
    // ever. Reconnecting sends everything again.
    channel.onclose = () => {
      if (this.videoChannel !== channel || this.authenticatedSession !== session) return;
      this.disconnectCurrentSession('Video channel closed');
    };
    channel.onmessage = (event) => {
      if (this.videoChannel !== channel) return;
      const d = event.data as unknown;
      const bytes = d instanceof ArrayBuffer ? new Uint8Array(d)
        : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength)
          : undefined;
      const main = this.dataChannel;
      if (!bytes || !main) return;
      // A chain of its own: decrypting a large picture does not hold up the
      // desktop's messages.
      this.videoRecvChain = this.videoRecvChain.then(async () => {
        if (this.videoChannel === channel) await this.handleIncomingBinary(bytes, main, true);
      });
    };
  }

  private dropVideoChannel(): void {
    const channel = this.videoChannel;
    this.videoChannel = undefined;
    this.videoRoute = undefined;
    this.videoSendChain = Promise.resolve();
    this.videoRecvChain = Promise.resolve();
    if (!channel) return;
    channel.onclose = null;
    channel.onmessage = null;
    channel.close();
  }

  /**
   * Internal: compress (if worthwhile) → encrypt → frame → chunk → send.
   * Encrypted payloads ride as binary Uint8Array frames over the DataChannel;
   * see the FRAME_* layout at the top of this file. The raw flag distinguishes
   * UI-protocol bytes (delivered via onRawMessage) from AbjectMessage wire
   * frames.
   */
  private async sendEncryptedString(data: string, raw = false): Promise<void> {
    await this.sendEncryptedBytes(new TextEncoder().encode(data), raw);
  }

  private async sendEncryptedBytes(payload: Uint8Array, raw: boolean): Promise<void> {
    let plaintext: Uint8Array = payload;
    let compressed = false;
    if (plaintext.byteLength >= COMPRESS_THRESHOLD) {
      const deflated = deflateSync(plaintext) as Uint8Array;
      // Only adopt the compressed form if it actually shrank — for already
      // dense payloads deflate can grow them slightly.
      if (deflated.byteLength < plaintext.byteLength) {
        plaintext = deflated;
        compressed = true;
      }
    }

    const { iv, ciphertext } = await aesEncryptBytes(this.sessionKey!, plaintext);

    const type = raw
      ? (compressed ? FRAME_ENC_RAW_GZ : FRAME_ENC_RAW)
      : (compressed ? FRAME_ENC_MSG_GZ : FRAME_ENC_MSG);

    this.sendFrame(type, iv, ciphertext);
  }

  /** Send one encrypted frame, in chunks when it is too large for one message. */
  private sendFrame(type: number, iv: Uint8Array, ciphertext: Uint8Array, channel = this.dataChannel): void {
    const frame = new Uint8Array(1 + iv.byteLength + ciphertext.byteLength);
    frame[0] = type;
    frame.set(iv, 1);
    frame.set(ciphertext, 1 + iv.byteLength);

    if (frame.byteLength <= MAX_CHUNK_SIZE) {
      if (!this.trySend(frame, channel)) {
        throw new Error('DataChannel send failed');
      }
      return;
    }

    const chunkId = this.chunkCounter++;
    const payloadPerChunk = MAX_CHUNK_SIZE - 9; // 1 type + 4 id + 2 idx + 2 total
    const total = Math.ceil(frame.byteLength / payloadPerChunk);
    for (let i = 0; i < total; i++) {
      const slice = frame.subarray(i * payloadPerChunk, (i + 1) * payloadPerChunk);
      const chunkFrame = new Uint8Array(9 + slice.byteLength);
      const dv = new DataView(chunkFrame.buffer);
      chunkFrame[0] = FRAME_CHUNK;
      dv.setUint32(1, chunkId, false);
      dv.setUint16(5, i, false);
      dv.setUint16(7, total, false);
      chunkFrame.set(slice, 9);
      if (!this.trySend(chunkFrame, channel)) {
        throw new Error(`DataChannel send failed mid-chunk (${i + 1}/${total})`);
      }
    }
    // Video does this many times a second.
    if (type !== FRAME_ENC_VIDEO) log.info(`sent ${total} chunks (${frame.byteLength} bytes binary) to ${this.remotePeerId.slice(0, 16)}`);
  }

  /**
   * Whether the handshake is complete and messages are encrypted.
   */
  get isEncrypted(): boolean {
    return this.handshakeState === 'encrypted';
  }

  /**
   * Current signaling state of the underlying RTCPeerConnection.
   * Used by PeerRegistry for ICE glare detection.
   */
  get signalingState(): string {
    return this.peerConnection?.signalingState ?? 'closed';
  }

  /**
   * Get the underlying RTCPeerConnection for media track management.
   * Used by MediaStream capability to add/remove audio/video tracks.
   */
  get rtcPeerConnection(): RTCPeerConnection | undefined {
    return this.peerConnection;
  }

  /**
   * Set a handler for remote media tracks received via RTCPeerConnection.
   */
  onRemoteTrack(handler: (track: MediaStreamTrack, streams: readonly MediaStream[]) => void): void {
    this.remoteTrackHandler = handler;
  }

  private remoteTrackHandler?: (track: MediaStreamTrack, streams: readonly MediaStream[]) => void;

  // ==========================================================================
  // Internal
  // ==========================================================================

  private createPeerConnection(): void {
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
    });
    this.peerConnection = pc;

    // [ICE-DIAG] Log the ICE servers actually applied to this connection so we
    // can confirm TURN creds reached the transport.
    const turnUrls = this.iceServers.flatMap(s => {
      const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
      return urls.filter(u => u.startsWith('turn'));
    });
    log.info(`[ICE-DIAG] PC for ${this.remotePeerId.slice(0, 12)}: ${this.iceServers.length} iceServers, turn=[${turnUrls.join(',')}], hasUser=${this.iceServers.some(s => !!s.username)}`);

    // Forward ICE candidates to the remote peer via signaling.
    //
    // node-datachannel fires this from its native gathering thread, so there is
    // no JS caller above us to catch anything. The relay throws ContractViolation
    // whenever the signaling socket is down, and gathering does not stop because
    // signaling did, so a mid-gather WebSocket drop killed the process: a
    // Napi::Error abort (libc++abi) in the worker, an uncaught exception on the
    // main thread (issue #14). Fence exactly that: the one call that can hit the
    // precondition, and only the precondition. A candidate we cannot relay is
    // dropped, the attempt fails through its own timeout, and PeerRegistry's
    // reconnect path takes it from there. Anything else that throws here is a
    // bug and still fails loudly.
    this.peerConnection.onicecandidate = (event) => {
      if (event.candidate) {
        // [ICE-DIAG] Log local candidate type (host/srflx/relay).
        const c = event.candidate.candidate;
        const typ = /typ (\w+)/.exec(c)?.[1] ?? '?';
        log.info(`[ICE-DIAG] LOCAL cand to ${this.remotePeerId.slice(0, 12)}: typ=${typ} ${c.slice(0, 80)}`);
        try {
          this.signalingClient.sendIceCandidate(
            this.localPeerId,
            this.remotePeerId,
            event.candidate.toJSON(),
          );
        } catch (err) {
          if (!(err instanceof ContractViolation)) throw err;
          log.warn(`Dropped local ICE candidate for ${this.remotePeerId.slice(0, 16)} (signaling unavailable): ${err.message}`);
        }
      } else {
        log.info(`[ICE-DIAG] LOCAL gathering complete for ${this.remotePeerId.slice(0, 12)}`);
      }
    };

    // Handle ICE connection state changes
    pc.oniceconnectionstatechange = () => {
      if (this.peerConnection !== pc) return;
      const state = pc.iceConnectionState;
      if (state === 'failed' || state === 'closed') {
        this.handleDisconnect(`ICE ${state}`, this.authenticatedSession);
      } else if (state === 'disconnected') {
        // Temporary disconnection (network blip, laptop sleep/wake).
        // Wait 3s, then disconnect if still not recovered.
        // ICE restart would be ideal but node-datachannel doesn't support
        // iceRestart in createOffer options reliably, so we fall back to
        // a timed disconnect that triggers fast reconnect in PeerRegistry.
        log.info(`ICE disconnected for ${this.remotePeerId.slice(0, 16)}, waiting 3s for recovery...`);
        setTimeout(() => {
          if (this.peerConnection === pc && pc.iceConnectionState === 'disconnected') {
            this.handleDisconnect('ICE disconnected (no recovery)', this.authenticatedSession);
          }
        }, 3_000);
      }
    };

    // Callee side: handle incoming DataChannel
    pc.ondatachannel = (event) => {
      if (this.peerConnection !== pc) return;
      if (event.channel.label === VIDEO_CHANNEL) {
        // Opened by the peer once the session is up, never before.
        if (this.authenticatedSession && !this.videoChannel) this.useVideoChannel(event.channel);
        else event.channel.close();
        return;
      }
      this.dataChannel = event.channel;
      this.setupDataChannel(event.channel);
    };

    // Handle incoming media tracks (for MediaStream capability)
    this.peerConnection.ontrack = (event) => {
      this.remoteTrackHandler?.(event.track, event.streams);
    };
  }

  private setupDataChannel(dc: RTCDataChannel): void {
    // Receive binary frames as ArrayBuffer (default in browsers is 'blob',
    // which forces an async .arrayBuffer() round-trip per message).
    try { dc.binaryType = 'arraybuffer'; } catch { /* not supported on this stack */ }

    let opened = false;
    const onOpen = () => {
      if (opened || this.dataChannel !== dc) return;
      opened = true;
      // Clear connection timeout — DataChannel is open
      if (this.connectionTimer) {
        clearTimeout(this.connectionTimer);
        this.connectionTimer = undefined;
      }
      log.info(`DataChannel open with ${this.remotePeerId.slice(0, 16)}`);
      // Don't call handleConnect() here — defer until handshake completes
      // so PeerRouter knows about the connection before messages arrive.
      this.startHandshake(dc);
    };

    dc.onopen = onOpen;

    dc.onclose = () => {
      if (this.dataChannel !== dc) return;
      this.handleDisconnect('DataChannel closed', this.currentSessionFor(dc));
    };

    dc.onerror = (event) => {
      if (this.dataChannel !== dc) return;
      this.handleError(new Error(`DataChannel error: ${event}`));
    };

    dc.onmessage = (event) => {
      // Reject a superseded channel synchronously, before Blob conversion,
      // chunk assembly, crypto, codec state, or higher-level dispatch.
      if (this.dataChannel !== dc) return;
      const d = event.data as unknown;
      // onmessage fires in channel order, but handling is async (AES-GCM
      // decrypt has no cross-call ordering guarantee). The wire codec is
      // stateful, so decode must happen in arrival order — serialize handling
      // through the receive chain, mirroring enqueueSend on the send side.
      if (typeof d === 'string') {
        this.enqueueRecv(() => this.handleIncomingString(d, dc));
      } else if (d instanceof ArrayBuffer) {
        this.enqueueRecv(() => this.handleIncomingBinary(new Uint8Array(d), dc));
      } else if (ArrayBuffer.isView(d)) {
        this.enqueueRecv(() => this.handleIncomingBinary(new Uint8Array((d as ArrayBufferView).buffer, (d as ArrayBufferView).byteOffset, (d as ArrayBufferView).byteLength), dc));
      } else if (d && typeof (d as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer === 'function') {
        // Blob fallback (some WebRTC stacks deliver binary as Blob)
        this.enqueueRecv(async () => {
          if (this.dataChannel !== dc) return;
          const bytes = new Uint8Array(await (d as Blob).arrayBuffer());
          if (this.dataChannel !== dc) return;
          await this.handleIncomingBinary(bytes, dc);
        });
      } else {
        log.warn(`unexpected DataChannel message type: ${typeof d}`);
      }
    };

    // Callee may receive a DataChannel already in 'open' state via ondatachannel,
    // in which case onopen won't fire. Trigger manually.
    if (dc.readyState === 'open') {
      onOpen();
    }
  }

  /**
   * Start the identity handshake by sending our public keys.
   */
  private startHandshake(dc: RTCDataChannel): void {
    if (this.dataChannel !== dc) return;
    this.handshakeState = 'awaiting-keys';
    const handshakeMsg = JSON.stringify({
      handshake: true,
      peerId: this.localPeerId,
      publicSigningKey: this.localPublicSigningKey,
      publicExchangeKey: this.localPublicExchangeKey,
    });
    this.trySend(handshakeMsg);
  }

  /**
   * Log an inbound routed message, throttled: the first message logs
   * immediately, then at most one summary line per RECV_LOG_INTERVAL_MS
   * carrying the count of messages received since the last line.
   */
  private logRecv(kind: 'encrypted' | 'unencrypted', message: AbjectMessage): void {
    this.recvLogCount++;
    const now = Date.now();
    if (now - this.recvLogLastEmit < PeerTransport.RECV_LOG_INTERVAL_MS) return;
    const suppressed = this.recvLogCount - 1;
    const tail = suppressed > 0 ? ` (+${suppressed} more in last ${Math.round((now - this.recvLogLastEmit) / 1000)}s)` : '';
    log.info(`recv ${kind} from ${this.remotePeerId.slice(0, 16)}: to=${message.routing.to.slice(0, 20)} type=${message.header.type} method=${message.routing.method ?? '?'}${tail}`);
    this.recvLogCount = 0;
    this.recvLogLastEmit = now;
  }

  /**
   * A routed AbjectMessage arrived but no onMessage consumer is wired (e.g. a
   * RemoteUIAccess transport, which only handles raw UI traffic). The message
   * is dropped; warn (throttled) so this never becomes a silent black hole.
   */
  private logDroppedNoConsumer(message: AbjectMessage): void {
    this.droppedNoConsumerCount++;
    const now = Date.now();
    if (now - this.droppedNoConsumerLastEmit < PeerTransport.RECV_LOG_INTERVAL_MS) return;
    log.warn(`dropping routed message from ${this.remotePeerId.slice(0, 16)} — no onMessage consumer on this transport (to=${message.routing.to.slice(0, 20)} method=${message.routing.method ?? '?'}, ${this.droppedNoConsumerCount} dropped since last report)`);
    this.droppedNoConsumerCount = 0;
    this.droppedNoConsumerLastEmit = now;
  }

  /**
   * Handle an incoming JSON-string DataChannel message: handshake, ping/pong,
   * or (during handshake) an unencrypted AbjectMessage. All encrypted payloads
   * arrive as binary frames via handleIncomingBinary().
   */
  private async handleIncomingString(data: string, dc: RTCDataChannel): Promise<void> {
    try {
      if (this.dataChannel !== dc) return;
      const parsed = JSON.parse(data);

      if (parsed.handshake) {
        await this.handleHandshakeMessage(parsed, dc);
        return;
      }

      const session = this.currentSessionFor(dc);
      if (!session) {
        log.warn(`dropping unauthenticated DataChannel traffic from ${this.remotePeerId.slice(0, 16)}`);
        return;
      }

      if (parsed.ping) {
        this.refreshAuthenticatedLease(dc, session);
        this.trySend(JSON.stringify({ pong: true, ts: parsed.ts }));
        return;
      }
      if (parsed.pong) {
        this.refreshAuthenticatedLease(dc, session);
        return;
      }

      const message = deserialize(data);
      if (!this.refreshAuthenticatedLease(dc, session)) return;
      this.logRecv('unencrypted', message);
      if (this.events.onMessage) {
        this.events.onMessage(message, session);
      } else {
        this.logDroppedNoConsumer(message);
      }
    } catch (err) {
      log.error('Failed to handle string message:', err);
      this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * Handle an incoming binary DataChannel frame — see FRAME_* layout at the
   * top of this file. Reassembles chunks, decrypts, decompresses, and
   * dispatches via onMessage (AbjectMessage), onRawMessage (UI bytes) or
   * onVideoMessage. `dc` is always the main channel, whose session this is;
   * `videoOnly` marks a frame from the video channel, where only video is
   * taken: the rest must keep the main channel's order.
   */
  private async handleIncomingBinary(frame: Uint8Array, dc: RTCDataChannel, videoOnly = false): Promise<void> {
    try {
      const session = this.currentSessionFor(dc);
      if (!session) return;
      if (frame.byteLength === 0) return;
      const type = frame[0];

      if (type === FRAME_CHUNK) {
        const reassembled = this.handleChunk(frame);
        if (!reassembled) return;
        await this.handleIncomingBinary(reassembled, dc, videoOnly);
        return;
      }

      if (videoOnly ? type !== FRAME_ENC_VIDEO
        : type !== FRAME_ENC_MSG && type !== FRAME_ENC_MSG_GZ
          && type !== FRAME_ENC_RAW && type !== FRAME_ENC_RAW_GZ && type !== FRAME_ENC_VIDEO) {
        log.warn(`unknown binary frame type 0x${type.toString(16)} from ${this.remotePeerId.slice(0, 16)}`);
        return;
      }

      const sessionKey = this.sessionKey;
      if (!sessionKey) {
        log.warn(`recv encrypted binary from ${this.remotePeerId.slice(0, 16)} but no session key yet — dropping`);
        return;
      }

      const iv = frame.subarray(1, 13);
      const ciphertext = frame.subarray(13);
      let plaintext = await aesDecryptBytes(sessionKey, iv, ciphertext);
      // Authentication/decryption is asynchronous. Re-check before any codec,
      // decompression, lease, or dispatch mutation in case reconnect won.
      if (!this.isCurrentSession(dc, session)) return;
      this.refreshAuthenticatedLease(dc, session);
      if (type === FRAME_ENC_VIDEO) {
        this.videoMessageHandler?.(plaintext);
        return;
      }
      if (type === FRAME_ENC_MSG_GZ || type === FRAME_ENC_RAW_GZ) {
        plaintext = inflateSync(plaintext);
      }

      if (type === FRAME_ENC_RAW || type === FRAME_ENC_RAW_GZ) {
        this.rawMessageHandler?.(plaintext);
        return;
      }

      const message = validateMessageShape(this.wireDec.decodeFrame(plaintext));
      this.logRecv('encrypted', message);
      if (this.events.onMessage) {
        this.events.onMessage(message, session);
      } else {
        this.logDroppedNoConsumer(message);
      }
    } catch (err) {
      log.error('Failed to handle binary frame:', err);
      this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * Handle a binary chunk frame — see FRAME_CHUNK layout at the top of this
   * file. Returns the reassembled complete-frame bytes when all chunks have
   * arrived, or null if still waiting.
   */
  private handleChunk(frame: Uint8Array): Uint8Array | null {
    const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const chunkId = String(dv.getUint32(1, false));
    const idx = dv.getUint16(5, false);
    const total = dv.getUint16(7, false);
    const slice = frame.subarray(9);

    let entry = this.pendingChunks.get(chunkId);
    if (!entry) {
      const timer = setTimeout(() => {
        log.warn(`chunk reassembly timeout for id=${chunkId}, discarding`);
        this.pendingChunks.delete(chunkId);
      }, CHUNK_REASSEMBLY_TIMEOUT);
      const warnTimer = setTimeout(() => {
        const current = this.pendingChunks.get(chunkId);
        if (!current) return;
        log.warn(
          `chunk reassembly slow for id=${chunkId}: ${current.parts.size}/${current.total} after ${CHUNK_REASSEMBLY_WARN_AT}ms from ${this.remotePeerId.slice(0, 16)}`
        );
      }, CHUNK_REASSEMBLY_WARN_AT);
      entry = { total, parts: new Map(), size: 0, timer, warnTimer };
      this.pendingChunks.set(chunkId, entry);
    }

    if (!entry.parts.has(idx)) {
      // subarray shares the backing ArrayBuffer with the original event; copy
      // so the entry survives independent of future incoming frames.
      const copy = new Uint8Array(slice.byteLength);
      copy.set(slice);
      entry.parts.set(idx, copy);
      entry.size += copy.byteLength;
    }

    if (entry.parts.size < entry.total) return null;

    clearTimeout(entry.timer);
    clearTimeout(entry.warnTimer);
    this.pendingChunks.delete(chunkId);

    const out = new Uint8Array(entry.size);
    let off = 0;
    for (let i = 0; i < entry.total; i++) {
      const part = entry.parts.get(i)!;
      out.set(part, off);
      off += part.byteLength;
    }
    if (out[0] !== FRAME_ENC_VIDEO) log.info(`reassembled ${entry.total} chunks (${out.byteLength} bytes binary) from ${this.remotePeerId.slice(0, 16)}`);
    return out;
  }

  /**
   * Handle identity handshake message — verify PeerId matches public key.
   */
  private async handleHandshakeMessage(msg: {
    peerId: string;
    publicSigningKey: string;
    publicExchangeKey: string;
  }, dc: RTCDataChannel): Promise<void> {
    if (this.dataChannel !== dc || this.authenticatedChannel === dc) return;
    // Verify the peer's identity
    const computedPeerId = await derivePeerIdFromJwk(msg.publicSigningKey);
    if (this.dataChannel !== dc) return;
    if (computedPeerId !== msg.peerId) {
      log.error(`PeerId verification failed for ${msg.peerId.slice(0, 16)}`);
      await this.disconnect();
      return;
    }

    if (msg.peerId !== this.remotePeerId) {
      log.error(`Unexpected peer: expected ${this.remotePeerId.slice(0, 16)}, got ${msg.peerId.slice(0, 16)}`);
      await this.disconnect();
      return;
    }

    // Import remote exchange key and derive session key
    const remoteExchangeKey = await importExchangePublicKey(msg.publicExchangeKey);
    const sessionKey = await deriveSessionKey(this.localExchangePrivateKey, remoteExchangeKey);
    if (this.dataChannel !== dc) return;
    this.sessionKey = sessionKey;

    // Reset the wire codec pair for this session. The codec is stateful and the
    // two peers share a growing intern table that must start empty together.
    // On reconnect a PeerTransport is reused (resetForGlare + handleSdpOffer)
    // while the remote side builds a fresh one, so a stale table here would
    // send string-refs the remote's empty decoder can't resolve ("wire string
    // ref N out of range"), desyncing every frame. The handshake is the one
    // sync point that runs on both peers for every session; reset here so both
    // start from empty tables in lockstep. (Receive ordering — see enqueueRecv
    // — guarantees this runs before any encrypted frame of the new session is
    // decoded.)
    this.wireEnc = new WireEncoder();
    this.wireDec = new WireDecoder();

    this.handshakeState = 'encrypted';
    const session: AuthenticatedSessionMetadata = {
      authenticatedPeerId: this.remotePeerId,
      sessionEpoch: nextSessionEpoch(this.localPeerId, this.remotePeerId),
    };
    this.authenticatedSession = session;
    this.authenticatedChannel = dc;
    this.leaseDisconnectEpoch = undefined;
    this.lastAuthenticatedTrafficAt = Date.now();
    log.info(`Handshake complete with ${this.remotePeerId.slice(0, 16)}, AES-256-GCM session established (epoch ${session.sessionEpoch})`);

    // NOW signal connected — after identity is verified and encryption
    // is established. This ensures PeerRouter learns about the connection
    // (via contactConnected) before any application-level messages arrive.
    this.handleConnect(session);
    this.startPing(session, dc);
  }

  /**
   * Start periodic ping to detect dead connections.
   */
  private startPing(session: AuthenticatedSessionMetadata, dc: RTCDataChannel): void {
    this.stopPing();
    this.lastAuthenticatedTrafficAt = Date.now();

    this.pingInterval = setInterval(() => {
      if (!this.isCurrentSession(dc, session)) {
        this.stopPing();
        return;
      }
      if (Date.now() - this.lastAuthenticatedTrafficAt > this.config.heartbeatInterval * PONG_MISS_LIMIT) {
        if (this.leaseDisconnectEpoch === session.sessionEpoch) return;
        this.leaseDisconnectEpoch = session.sessionEpoch;
        log.warn(`Authenticated traffic lease expired for ${this.remotePeerId.slice(0, 16)} at epoch ${session.sessionEpoch}, disconnecting`);
        this.disconnectCurrentSession('Authenticated traffic lease expired');
        return;
      }

      this.trySend(JSON.stringify({ ping: true, ts: Date.now() }));
    }, this.config.heartbeatInterval);
  }

  private currentSessionFor(dc: RTCDataChannel): AuthenticatedSessionMetadata | undefined {
    if (this.dataChannel !== dc || this.authenticatedChannel !== dc) return undefined;
    return this.authenticatedSession;
  }

  private isCurrentSession(dc: RTCDataChannel, session: AuthenticatedSessionMetadata): boolean {
    const current = this.currentSessionFor(dc);
    return current?.sessionEpoch === session.sessionEpoch
      && current.authenticatedPeerId === session.authenticatedPeerId;
  }

  private refreshAuthenticatedLease(dc: RTCDataChannel, session: AuthenticatedSessionMetadata): boolean {
    if (!this.isCurrentSession(dc, session)) return false;
    this.lastAuthenticatedTrafficAt = Date.now();
    return true;
  }

  /**
   * Stop the ping keepalive timer.
   */
  private stopPing(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = undefined;
    }
  }

  /**
   * Override to clean up ping timer on any disconnection path.
   */
  protected override handleDisconnect(reason?: string, session?: AuthenticatedSessionMetadata): void {
    if (session) {
      if (this.authenticatedSession && this.authenticatedSession.sessionEpoch !== session.sessionEpoch) return;
      if (session.sessionEpoch <= this.lastDisconnectedSessionEpoch) return;
      this.lastDisconnectedSessionEpoch = session.sessionEpoch;
    } else if (this.state === 'disconnected') {
      return;
    }
    this.stopPing();
    this.dropVideoChannel();
    for (const [, entry] of this.pendingChunks) {
      clearTimeout(entry.timer);
      clearTimeout(entry.warnTimer);
    }
    this.pendingChunks.clear();
    this.sessionKey = undefined;
    this.handshakeState = 'none';
    if (!session || this.authenticatedSession?.sessionEpoch === session.sessionEpoch) {
      this.authenticatedSession = undefined;
      this.authenticatedChannel = undefined;
    }
    super.handleDisconnect(reason, session);
  }
}
