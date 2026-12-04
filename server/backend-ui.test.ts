/**
 * BackendUI with several screens: where links, pasted text and video go, and
 * what a press on a scene node does to the focus. The screens are stand-ins
 * speaking the real wire protocol.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BackendUI } from './backend-ui.js';
import type { UITransport, UIWireData } from './ui-transport.js';
import type { BackendToFrontendMsg, FrontendToBackendMsg } from './ws-protocol.js';
import { Abject } from '../src/core/abject.js';
import { event, request } from '../src/core/message.js';
import type { AbjectId, AbjectMessage, InterfaceId } from '../src/core/types.js';
import { MessageBus } from '../src/runtime/message-bus.js';
import { Registry } from '../src/objects/registry.js';
import { WireDecoder, WireEncoder } from '../src/network/wire-codec.js';

class App extends Abject {
  readonly heard: Array<{ method: string; payload: Record<string, unknown> }> = [];

  constructor(name: string) {
    super({
      manifest: {
        name, description: 'test', version: '1.0.0',
        interface: { id: `test:${name}` as InterfaceId, name, description: 'test', methods: [] },
        tags: [],
      },
    });
    for (const method of ['nodeInput', 'input', 'focus', 'raiseWindow', 'fileUploaded', 'videoKeyFrameNeeded', 'videoScreensChanged']) {
      this.on(method, async (msg: AbjectMessage) => {
        this.heard.push({ method, payload: msg.payload as Record<string, unknown> });
        return true;
      });
    }
    this.on('surfaceMouseDown', async () => ({ grab: false }));
  }

  ask<T>(to: AbjectId, method: string, payload: unknown): Promise<T> {
    return this.request<T>(request(this.id, to, method, payload));
  }

  tell(to: AbjectId, method: string, payload: unknown): void {
    this.send(event(this.id, to, method, payload));
  }

  types(method: string): unknown[] {
    return this.heard.filter((h) => h.method === method).map((h) => h.payload.type);
  }
}

class Screen implements UITransport {
  readonly got: BackendToFrontendMsg[] = [];
  readonly gotVideo: BackendToFrontendMsg[] = [];
  readonly sendVideo?: (data: Uint8Array) => void;
  ready = true;
  private readonly enc = new WireEncoder();
  private readonly dec = new WireDecoder();
  private handler: (data: UIWireData) => void = () => {};
  private closed: () => void = () => {};
  private frames = 0;

  constructor(options: { video?: boolean } = {}) {
    if (options.video) this.sendVideo = (data) => { this.gotVideo.push(new WireDecoder().decodeFrame(data) as BackendToFrontendMsg); };
  }

  send(data: UIWireData): void {
    const msg = this.dec.decodeFrame(data as Uint8Array) as BackendToFrontendMsg | BackendToFrontendMsg[];
    this.got.push(...(Array.isArray(msg) ? msg : [msg]));
    // Later, as over any connection: never while the frame is being sent.
    const n = ++this.frames;
    setImmediate(() => this.say({ type: 'frameAck', n }));
  }

  onMessage(handler: (data: UIWireData) => void): void { this.handler = handler; }
  onClose(handler: () => void): void { this.closed = handler; }
  close(): void { this.ready = false; this.closed(); }

  say(msg: FrontendToBackendMsg): void { this.handler(this.enc.encodeFrame(msg, false)); }

  hello(video?: { acks: boolean; channel: boolean }): void {
    this.say({ type: 'hello', client: { bundle: 'test', userAgent: 'test', video } });
    this.say({ type: 'ready' });
  }

  press(where: { surfaceId?: string; nodeId?: string; nodeScope?: 'window' | 'world'; nodeOwnerId?: string }, button = 0): void {
    this.say({
      type: 'input', inputType: 'mousedown', x: 1, y: 1, button,
      modifiers: { shift: false, ctrl: false, alt: false, meta: false }, ...where,
    } as FrontendToBackendMsg);
  }

  type(inputType: 'keydown' | 'paste', surfaceId: string | undefined, more: Record<string, unknown>): void {
    this.say({ type: 'input', inputType, surfaceId, ...more } as FrontendToBackendMsg);
  }

  urls(): string[] {
    return this.got.filter((m) => m.type === 'openUrl').map((m) => (m as unknown as { url: string }).url);
  }
}

async function settle(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function desktop(run: (w: {
  ui: BackendUI;
  app(name: string): Promise<App>;
  screen(meta?: { kind?: 'websocket' | 'webrtc' }, video?: { acks: boolean; channel: boolean }): Screen;
}) => Promise<void>): Promise<void> {
  const bus = new MessageBus();
  const registry = new Registry();
  await registry.init(bus);
  const objects: Abject[] = [registry];
  const spawn = async <T extends Abject>(object: T): Promise<T> => {
    object.setRegistryHint(registry.id);
    await object.init(bus);
    registry.registerObject(object.id, object.manifest);
    objects.push(object);
    return object;
  };
  const ui = await spawn(new BackendUI());
  try {
    await run({
      ui,
      app: (name) => spawn(new App(name)),
      screen: (meta = {}, video) => {
        const screen = new Screen({ video: meta.kind === 'webrtc' });
        ui.addTransport(screen, meta);
        screen.hello(video);
        return screen;
      },
    });
  } finally {
    for (const object of objects.reverse()) await object.stop();
  }
}

const rect = { x: 0, y: 0, width: 100, height: 100 };
const canvas = (id: string, params: Record<string, unknown> = {}) => ({
  op: 'add', id, kind: 'canvas', transform: { position: [0, 0, 1] },
  params: { width: 10, height: 10, interactive: true, ...params },
});

test('a link opens on the screen that was clicked, and only there', async () => {
  await desktop(async ({ ui, app, screen }) => {
    const owner = await app('Owner');
    const [desk, phone] = [screen(), screen({ kind: 'webrtc' })];
    await settle();

    owner.tell(ui.id, 'openUrl', { url: 'https://first.test/' });
    await settle();
    assert.deepEqual([desk.urls(), phone.urls()], [['https://first.test/'], ['https://first.test/']],
      'with nothing clicked yet there is no telling which');

    phone.press({});
    // Scrolling elsewhere meanwhile is not a click.
    desk.say({ type: 'input', inputType: 'wheel', x: 0, y: 0, deltaY: 1 } as FrontendToBackendMsg);
    await settle();
    assert.equal(await owner.ask(ui.id, 'openUrl', { url: 'https://phone.test/' }), true);
    await settle();
    assert.deepEqual([desk.urls().slice(1), phone.urls().slice(1)], [[], ['https://phone.test/']]);

    const clients = await owner.ask<Array<{ clientId: string; kind: string }>>(ui.id, 'listFrontendClients', {});
    const deskId = clients.find((c) => c.kind === 'websocket')!.clientId;
    await owner.ask(ui.id, 'openUrl', { url: 'https://named.test/', clientId: deskId });
    assert.equal(await owner.ask(ui.id, 'openUrl', { url: 'https://gone.test/', clientId: 'client-99' }), false);
    await settle();
    assert.deepEqual([desk.urls().slice(1), phone.urls().slice(2)], [['https://named.test/'], []]);
  });
});

test('a press on a node in a window focuses and raises the window', async () => {
  await desktop(async ({ ui, app, screen }) => {
    const [chat, picture, manager] = [await app('Chat'), await app('Picture'), await app('Manager')];
    const desk = screen();
    await manager.ask(ui.id, 'registerWindowManager', {});
    const chatWindow = await chat.ask<string>(ui.id, 'createSurface', { rect });
    const pictureWindow = await picture.ask<string>(ui.id, 'createSurface', { rect });
    await picture.ask(ui.id, 'scene', { surfaceId: pictureWindow, ops: [canvas('plain')] });
    await chat.ask(ui.id, 'focus', { surfaceId: chatWindow });

    desk.press({ surfaceId: pictureWindow, nodeId: 'plain', nodeScope: 'window' });
    await settle();
    assert.deepEqual(chat.heard.filter((h) => h.method === 'focus').map((h) => h.payload.focused), [true, false]);
    assert.deepEqual(picture.heard.filter((h) => h.method === 'focus').map((h) => h.payload.focused), [true]);
    assert.deepEqual(manager.heard.map((h) => [h.method, h.payload.surfaceId]), [['raiseWindow', pictureWindow]]);
    assert.equal((desk.got.filter((m) => m.type === 'setFocused').at(-1) as unknown as { surfaceId: string }).surfaceId, pictureWindow);

    // Pressed again, it has the focus already, but may no longer be in front.
    desk.press({ surfaceId: pictureWindow, nodeId: 'plain', nodeScope: 'window' });
    await settle();
    assert.equal(picture.heard.filter((h) => h.method === 'focus').length, 1);
    assert.equal(manager.heard.length, 2);
  });
});

test('a click-through surface never takes the focus', async () => {
  await desktop(async ({ ui, app, screen }) => {
    const [chat, overlay] = [await app('Chat'), await app('Overlay')];
    const desk = screen();
    const chatWindow = await chat.ask<string>(ui.id, 'createSurface', { rect });
    const glass = await overlay.ask<string>(ui.id, 'createSurface', { rect, inputPassthrough: true });
    await overlay.ask(ui.id, 'scene', { surfaceId: glass, ops: [canvas('toy')] });
    await chat.ask(ui.id, 'focus', { surfaceId: chatWindow });
    desk.press({ surfaceId: glass, nodeId: 'toy', nodeScope: 'window' });
    await settle();
    assert.deepEqual(overlay.types('nodeInput'), ['focus', 'mousedown']);
    assert.ok(!overlay.heard.some((h) => h.method === 'focus'));
    assert.deepEqual(chat.heard.map((h) => h.payload.focused), [true]);
  });
});

test('what is pasted goes to the focusable node that has the keys, not the window before it', async () => {
  for (const scope of ['window', 'world'] as const) {
    await desktop(async ({ ui, app, screen }) => {
      const [chat, owner] = [await app('Chat'), await app('Owner')];
      const desk = screen();
      const chatWindow = await chat.ask<string>(ui.id, 'createSurface', { rect });
      const surfaceId = await owner.ask<string>(ui.id, 'createSurface', { rect });
      const ops = [canvas('keys', { focusable: true }), canvas('plain')];
      await owner.ask(ui.id, 'scene', scope === 'world' ? { world: true, ops } : { surfaceId, ops });
      await chat.ask(ui.id, 'focus', { surfaceId: chatWindow });
      const node = (nodeId: string) => scope === 'world'
        ? { nodeId, nodeScope: scope, nodeOwnerId: owner.id }
        : { nodeId, nodeScope: scope, surfaceId };

      desk.press(node('keys'));
      desk.type('keydown', chatWindow, { key: 'a' });
      desk.type('paste', chatWindow, { pasteText: 'secret' });
      const upload = { type: 'fileUpload', uploadId: 'u', name: 'p.png', mimeType: 'image/png', base64: '', chunkIndex: 0, chunkCount: 1 } as const;
      desk.say({ ...upload, surfaceId: chatWindow, toFocusedWidget: true });
      await settle();
      assert.deepEqual(owner.types('nodeInput'), ['focus', 'mousedown', 'keydown', 'paste'], scope);
      assert.equal(owner.heard.find((h) => h.payload.type === 'paste')!.payload.pasteText, 'secret');
      assert.deepEqual(chat.types('input'), [], scope);
      assert.ok(!chat.heard.some((h) => h.method === 'fileUploaded'), scope);

      // A node that does not take the keys does not take pastes either.
      desk.press(node('plain'));
      desk.type('paste', chatWindow, { pasteText: 'text' });
      desk.say({ ...upload, uploadId: 'v', surfaceId: chatWindow, toFocusedWidget: true });
      await settle();
      assert.deepEqual(chat.types('input'), ['paste'], scope);
      assert.ok(chat.heard.some((h) => h.method === 'fileUploaded'), scope);
    });
  }
});

test('a node gives the keys up when the focus moves to something else', async () => {
  await desktop(async ({ ui, app, screen }) => {
    const [dialog, owner] = [await app('Dialog'), await app('Owner')];
    const desk = screen();
    const own = await owner.ask<string>(ui.id, 'createSurface', { rect });
    const spare = await owner.ask<string>(ui.id, 'createSurface', { rect });
    const asking = await dialog.ask<string>(ui.id, 'createSurface', { rect });
    await owner.ask(ui.id, 'scene', { world: true, ops: [canvas('keys', { focusable: true })] });
    desk.press({ nodeId: 'keys', nodeScope: 'world', nodeOwnerId: owner.id });

    // Between surfaces of its own object, the node keeps them.
    await owner.ask(ui.id, 'focus', { surfaceId: own });
    await owner.ask(ui.id, 'focus', { surfaceId: spare });
    desk.type('keydown', spare, { key: 'a' });
    await settle();
    assert.deepEqual(owner.types('nodeInput'), ['focus', 'mousedown', 'keydown']);

    await dialog.ask(ui.id, 'focus', { surfaceId: asking });
    desk.type('keydown', asking, { key: 'b' });
    desk.type('paste', asking, { pasteText: 'secret' });
    await settle();
    assert.deepEqual(owner.types('nodeInput').slice(3), ['blur']);
    assert.deepEqual(dialog.types('input'), ['keydown', 'paste']);
  });
});

test('video uses a channel of its own only when both ends have one', async () => {
  await desktop(async ({ ui, app, screen }) => {
    const owner = await app('Owner');
    const old = screen({ kind: 'webrtc' });
    const desk = screen({}, { acks: true, channel: true });
    const phone = screen({ kind: 'webrtc' }, { acks: true, channel: true });
    await settle();
    const { streamId, screens } = await owner.ask<{ streamId: string; screens: unknown[] }>(ui.id, 'openVideoStream', {});
    assert.equal(screens.length, 3);
    const packet = {
      streamId, codec: 'vp8', width: 2, height: 2,
      chunks: [{ type: 'key', timestamp: 0, data: Buffer.from([1, 2, 3]).toString('base64') }],
    };
    assert.deepEqual(await owner.ask(ui.id, 'sendVideo', packet), { screens: 3 });
    await settle();
    const video = (msgs: BackendToFrontendMsg[]) => msgs.filter((m) => m.type === 'viewerVideoChunk');
    assert.deepEqual([old, desk, phone].map((s) => [video(s.got).length, video(s.gotVideo).length]), [[1, 0], [1, 0], [0, 1]]);
    const got = video(phone.gotVideo)[0] as unknown as { videoId: string; chunks: Array<{ data: Uint8Array }> };
    assert.equal(got.videoId, streamId);
    assert.deepEqual([...got.chunks[0]!.data], [1, 2, 3]);

    // Another object cannot send to it, by the older route either.
    const thief = await app('Thief');
    await assert.rejects(thief.ask(ui.id, 'sendVideo', packet), /no open stream/);
    await assert.rejects(thief.ask(ui.id, 'viewerVideoChunk', { ...packet, videoId: streamId, key: true }), /openVideoStream/);
    await assert.rejects(thief.ask(ui.id, 'closeVideoStream', { streamId }), /no open stream/);

    await owner.ask(ui.id, 'closeVideoStream', { streamId });
    await settle();
    assert.deepEqual(phone.gotVideo.map((m) => m.type), ['viewerVideoChunk', 'videoStreamClosed']);
    assert.equal(desk.got.at(-1)!.type, 'videoStreamClosed');
  });
});

test('the older video route still works, whoever sends', async () => {
  await desktop(async ({ ui, app, screen }) => {
    const [one, two] = [await app('One'), await app('Two')];
    const desk = screen({}, { acks: true, channel: false });
    await settle();
    for (const sender of [one, two]) {
      await sender.ask(ui.id, 'viewerVideoChunk', {
        videoId: 'linux-app-1', codec: 'vp8', width: 2, height: 2, key: false,
        chunks: [{ type: 'delta', timestamp: 0, data: 'AQID' }],
      });
    }
    await settle();
    const got = desk.got.filter((m) => m.type === 'viewerVideoChunk') as unknown as Array<{ seq?: number }>;
    assert.deepEqual(got.map((m) => m.seq), [undefined, undefined]);
  });
});

test('a screen that joins gets its key frame, and an object that goes takes its streams with it', async () => {
  await desktop(async ({ ui, app, screen }) => {
    const owner = await app('Owner');
    const desk = screen({}, { acks: true, channel: false });
    await settle();
    const { streamId } = await owner.ask<{ streamId: string }>(ui.id, 'openVideoStream', {});
    const chunk = (type: 'key' | 'delta') => ({
      streamId, codec: 'vp8', width: 2, height: 2, chunks: [{ type, timestamp: 0, data: 'AQID' }],
    });
    await owner.ask(ui.id, 'sendVideo', chunk('key'));
    const late = screen({}, { acks: true, channel: false });
    await settle();
    assert.equal(owner.heard.filter((h) => h.method === 'videoKeyFrameNeeded').length, 1);
    assert.deepEqual(await owner.ask(ui.id, 'sendVideo', chunk('delta')), { screens: 1 });
    assert.deepEqual(await owner.ask(ui.id, 'sendVideo', chunk('key')), { screens: 2 });
    late.close();
    await settle(250);
    const told = owner.heard.filter((h) => h.method === 'videoScreensChanged').at(-1)!;
    assert.equal((told.payload.screens as unknown[]).length, 1);

    (await app('Registry stand-in')).tell(ui.id, 'objectUnregistered', owner.id);
    await settle();
    assert.equal(desk.got.at(-1)!.type, 'videoStreamClosed');
    await assert.rejects(owner.ask(ui.id, 'sendVideo', chunk('key')), /no open stream/);
  });
});
