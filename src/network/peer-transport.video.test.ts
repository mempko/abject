/**
 * Video's own DataChannel (PeerTransport.sendVideo), between two real
 * connections in this process.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { cleanup as cleanupDataChannel } from 'node-datachannel';
import { RTCPeerConnection, RTCIceCandidate, RTCSessionDescription } from 'node-datachannel/polyfill';

import { PeerTransport } from './peer-transport.js';
import type { SignalingRelay } from './signaling.js';
import { derivePeerIdFromJwk, exportKeyToJwk } from '../core/identity.js';

// What the P2P worker does (workers/p2p-worker-runtime.ts).
Object.assign(globalThis, { RTCPeerConnection, RTCIceCandidate, RTCSessionDescription });

// Join native libdatachannel RTC threads after the suite completes so Node
// exits cleanly (see workers/p2p-worker-runtime.ts).
after(() => {
  cleanupDataChannel();
});

async function identity() {
  const sign = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const exchange = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey', 'deriveBits']);
  const signKey = await exportKeyToJwk(sign.publicKey as CryptoKey);
  return {
    peerId: await derivePeerIdFromJwk(signKey),
    signKey,
    exKey: await exportKeyToJwk(exchange.publicKey as CryptoKey),
    exPrivate: exchange.privateKey as CryptoKey,
  };
}

async function until(what: string, done: () => boolean): Promise<void> {
  const end = Date.now() + 10_000;
  while (!done()) {
    assert.ok(Date.now() < end, `timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A browser (which calls) and a desktop (which answers), connected. */
async function connected(run: (browser: PeerTransport, desktop: PeerTransport, closed: string[]) => Promise<void>): Promise<void> {
  const [b, d] = [await identity(), await identity()];
  let browser: PeerTransport;
  let desktop: PeerTransport;
  const to = (id: string) => (id === b.peerId ? browser : desktop);
  const signaling: SignalingRelay = {
    sendSdpOffer: (_from, target, sdp) => { void to(target).handleSdpOffer(sdp); },
    sendSdpAnswer: (_from, target, sdp) => { void to(target).handleSdpAnswer(sdp); },
    sendIceCandidate: (_from, target, candidate) => { void to(target).handleIceCandidate(candidate); },
  };
  const make = (local: typeof b, remote: typeof b) => new PeerTransport({
    localPeerId: local.peerId, remotePeerId: remote.peerId, signalingClient: signaling,
    localPublicSigningKey: local.signKey, localPublicExchangeKey: local.exKey,
    localExchangePrivateKey: local.exPrivate, iceServers: [],
  });
  browser = make(b, d);
  desktop = make(d, b);
  const closed: string[] = [];
  browser.on({ onDisconnect: (why) => closed.push(`browser: ${why}`) });
  desktop.on({ onDisconnect: (why) => closed.push(`desktop: ${why}`) });
  try {
    await browser.connect('webrtc');
    await until('the handshake', () => browser.isEncrypted && desktop.isEncrypted);
    await run(browser, desktop, closed);
  } finally {
    await browser.disconnect();
    await desktop.disconnect();
  }
}

type Inside = { videoChannel?: RTCDataChannel; dataChannel?: RTCDataChannel; peerConnection?: RTCPeerConnection };
const inside = (peer: PeerTransport) => peer as unknown as Inside;

/** A payload that starts with its number, so order and content can be checked. */
function payload(n: number, bytes: number): Uint8Array {
  const out = new Uint8Array(bytes).fill(n);
  out[bytes - 1] = 255 - n;
  return out;
}

test('video has a channel of its own, in order, and the main one carries on', async () => {
  await connected(async (browser, desktop, closed) => {
    const video: Uint8Array[] = [];
    const raw: string[] = [];
    browser.onVideoMessage((data) => video.push(data));
    browser.onRawMessage((data) => raw.push(new TextDecoder().decode(data)));
    // Sent at once, before the channel can be open; some need chunks.
    const sizes = [10, 900_000, 50, 250_000, 5];
    const sent = sizes.map((bytes, n) => desktop.sendVideo(payload(n, bytes)));
    await desktop.sendRaw('desktop');
    await Promise.all(sent);
    await until('the video', () => video.length === sizes.length);
    assert.deepEqual(video.map((v) => [v[0], v.byteLength, v[v.byteLength - 1]]), sizes.map((bytes, n) => [n, bytes, 255 - n]));
    await until('the rest', () => raw.length === 1);

    for (const peer of [browser, desktop]) {
      assert.equal(inside(peer).videoChannel?.label, 'abjects-video');
      assert.equal(inside(peer).dataChannel?.label, 'abjects');
    }
    const back: string[] = [];
    desktop.onRawMessage((data) => back.push(new TextDecoder().decode(data)));
    await browser.sendRaw('browser');
    await until('the answer', () => back.length === 1);
    assert.deepEqual(closed, []);
  });
});

test('without a second channel video uses the main one', async () => {
  await connected(async (browser, desktop, closed) => {
    inside(desktop).peerConnection!.createDataChannel = () => { throw new Error('no more channels'); };
    const video: number[] = [];
    browser.onVideoMessage((data) => video.push(data[0]!));
    await Promise.all([1, 2, 3].map((n) => desktop.sendVideo(payload(n, 300_000))));
    await until('the video', () => video.length === 3);
    assert.deepEqual(video, [1, 2, 3]);
    assert.equal(inside(browser).videoChannel, undefined);
    assert.deepEqual(closed, []);
  });
});

test('losing the video channel ends the session, so that the client reconnects', async () => {
  await connected(async (browser, desktop, closed) => {
    let got = 0;
    browser.onVideoMessage(() => { got++; });
    await desktop.sendVideo(payload(1, 10));
    await until('the video', () => got === 1);
    inside(browser).videoChannel!.close();
    await until('both to disconnect', () => closed.length >= 2);
    assert.ok(closed.some((why) => why.includes('Video channel closed')), closed.join('; '));
    await assert.rejects(desktop.sendVideo(payload(2, 10)), /Session key/);
  });
});
