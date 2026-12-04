/**
 * Default persistent user profile for WebBrowserViewer tabs.
 *
 * Verifies that:
 * 1. WebBrowserViewer opens user tabs (both openNewTab and navigateToAddress
 *    from empty state) with DEFAULT_VIEWER_PROFILE ('default').
 * 2. Login state (cookies and localStorage) survives closing a tab via
 *    viewerClosePage and opening a new tab with DEFAULT_VIEWER_PROFILE — both
 *    while the persistent context stays live and after a full context relaunch
 *    from the on-disk profile directory.
 * 3. Ephemeral callers (openPage({})) and callers using a distinct explicit
 *    profile remain isolated from the viewer's default profile.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';

import { MessageBus } from '../runtime/message-bus.js';
import { Registry } from './registry.js';
import { Abject } from '../core/abject.js';
import { request } from '../core/message.js';
import { WebBrowser } from './capabilities/web-browser.js';
import { WebBrowserViewer, DEFAULT_VIEWER_PROFILE } from './web-browser-viewer.js';
import type { AbjectId, AbjectManifest, InterfaceId } from '../core/types.js';

function manifestFor(name: string): AbjectManifest {
  return {
    name,
    description: `${name} test double`,
    version: '1.0.0',
    interface: { id: `test:${name}` as InterfaceId, name, description: `${name} test double`, methods: [] },
    tags: ['test'],
  };
}

class Caller extends Abject {
  constructor(name: string) {
    super({ manifest: manifestFor(name) });
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  call(to: AbjectId, method: string, payload: unknown = {}, timeoutMs = 30000): Promise<any> {
    return this.request(request(this.id, to, method, payload), timeoutMs);
  }
}

class StubBrowser extends Abject {
  readonly openPagePayloads: Array<Record<string, unknown>> = [];
  readonly navigated: Array<{ pageId: string; url: string }> = [];
  readonly closed: string[] = [];
  private pages: Array<{ pageId: string; url: string; title: string }> = [];
  private nextId = 1;

  constructor() {
    super({ manifest: manifestFor('WebBrowser') });
    this.on('openPage', (msg) => {
      this.openPagePayloads.push((msg.payload ?? {}) as Record<string, unknown>);
      const page = { pageId: `stub-page-${this.nextId++}`, url: 'about:blank', title: '' };
      this.pages.push(page);
      return page;
    });
    this.on('listPages', () => [...this.pages]);
    this.on('viewerNavigateTo', (msg) => {
      const { pageId, url } = msg.payload as { pageId: string; url: string };
      this.navigated.push({ pageId, url });
      const page = this.pages.find((p) => p.pageId === pageId);
      if (page) page.url = url;
      return { url, title: 'Example' };
    });
    this.on('navigateTo', (msg) => {
      const { pageId, url } = msg.payload as { pageId: string; url: string };
      this.navigated.push({ pageId, url });
      const page = this.pages.find((p) => p.pageId === pageId);
      if (page) page.url = url;
      return { url, title: 'Example' };
    });
    this.on('viewerClosePage', (msg) => {
      const { pageId } = msg.payload as { pageId: string };
      this.closed.push(pageId);
      this.pages = this.pages.filter((p) => p.pageId !== pageId);
      return { success: true };
    });
    this.on('viewerVideoFrame', () => ({ unchanged: true }));
    this.on('getPageInfo', () => ({ url: 'about:blank', title: '' }));
  }
}

interface TestHarness {
  bus: MessageBus;
  registry: Registry;
  spawn<T extends Abject>(object: T, name?: string): Promise<T>;
  stop(): Promise<void>;
}

async function createHarness(): Promise<TestHarness> {
  const bus = new MessageBus();
  const registry = new Registry();
  await registry.init(bus);
  const objects: Abject[] = [registry];

  const spawn = async <T extends Abject>(object: T, name?: string): Promise<T> => {
    (object as unknown as { onInit: () => Promise<void> }).onInit = async () => {};
    object.setRegistryHint(registry.id);
    await object.init(bus);
    registry.registerObject(object.id, object.manifest, undefined, undefined, undefined, name);
    objects.push(object);
    return object;
  };

  return {
    bus,
    registry,
    spawn,
    async stop() {
      for (const object of objects.reverse()) await object.stop();
    },
  };
}

test('viewer: openNewTab and navigateToAddress open tabs with DEFAULT_VIEWER_PROFILE', async () => {
  assert.equal(DEFAULT_VIEWER_PROFILE, 'default');
  const h = await createHarness();
  try {
    const stubBrowser = await h.spawn(new StubBrowser(), 'WebBrowser');
    const viewer = await h.spawn(new WebBrowserViewer(), 'WebBrowserViewer');
    const internals = viewer as unknown as Record<string, unknown> & {
      webBrowserId?: AbjectId;
      windowId?: AbjectId;
      pages: Array<{ pageId: string; url: string; title: string }>;
      selectedPageIndex: number;
      openNewTab: () => Promise<void>;
      navigateToAddress: (raw: string) => Promise<void>;
    };
    internals.webBrowserId = stubBrowser.id;
    internals.windowId = 'window-test' as AbjectId;
    for (const method of [
      'refreshScreenshot', 'updateAddressField', 'updateStatusLabel', 'updateNavButtons',
      'syncTabSelection', 'focusAddressField', 'blurAddressField', 'focusCanvas', 'playEffect',
    ]) {
      internals[method] = async () => {};
    }

    await internals.openNewTab();
    assert.equal(stubBrowser.openPagePayloads.length, 1);
    assert.deepEqual(stubBrowser.openPagePayloads[0], {
      options: { profile: DEFAULT_VIEWER_PROFILE },
    });
    assert.equal(internals.pages.length, 1);

    // Simulate closing the tab and opening a URL from the empty state via the address bar.
    internals.pages = [];
    internals.selectedPageIndex = 0;
    await internals.navigateToAddress('https://example.com');
    assert.equal(stubBrowser.openPagePayloads.length, 2);
    assert.deepEqual(stubBrowser.openPagePayloads[1], {
      options: { profile: DEFAULT_VIEWER_PROFILE },
    });
    assert.ok(
      stubBrowser.navigated.some((n) => n.pageId === 'stub-page-2' && n.url === 'https://example.com'),
      'navigateToAddress navigated the newly opened default-profile tab',
    );
  } finally {
    await h.stop();
  }
});

test('viewer: default persistent profile preserves cookies and localStorage across tab close/reopen and isolates other contexts', async () => {
  let lastCheckCookie = '';
  let resolveReport: ((ls: string) => void) | undefined;

  const waitForReport = (): Promise<string> => new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      resolveReport = undefined;
      reject(new Error('Timed out waiting for /report from test page'));
    }, 10000);
    resolveReport = (ls: string) => {
      clearTimeout(timer);
      resolveReport = undefined;
      resolve(ls);
    };
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/login') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': 'session=alice-token; Path=/; Max-Age=3600',
      });
      res.end('<!doctype html><html><body><script>localStorage.setItem("viewerUser", "alice");</script>Logged in</body></html>');
      return;
    }
    if (url.pathname === '/check') {
      lastCheckCookie = req.headers.cookie ?? '';
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(
        '<!doctype html><html><body><script>' +
        'fetch("/report?ls=" + encodeURIComponent(localStorage.getItem("viewerUser") || "none"));' +
        '</script>Check</body></html>',
      );
      return;
    }
    if (url.pathname === '/report') {
      const ls = url.searchParams.get('ls') ?? '';
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      res.end('ok');
      resolveReport?.(ls);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpProfiles = await fs.mkdtemp(path.join(os.tmpdir(), 'abjects-viewer-profile-'));

  const h = await createHarness();
  try {
    const browser = await h.spawn(new WebBrowser(), 'WebBrowser');
    const viewer = await h.spawn(new Caller('WebBrowserViewer'), 'WebBrowserViewer');
    const ephemeralCaller = await h.spawn(new Caller('EphemeralCaller'), 'EphemeralCaller');
    const otherProfileCaller = await h.spawn(new Caller('OtherProfileCaller'), 'OtherProfileCaller');

    (browser as unknown as { profilesRoot: string }).profilesRoot = tmpProfiles;

    // 1. Open a viewer tab with the default profile and log in.
    const tab1 = await viewer.call(browser.id, 'openPage', {
      options: { profile: DEFAULT_VIEWER_PROFILE },
    });
    await viewer.call(browser.id, 'navigateTo', { pageId: tab1.pageId, url: `${baseUrl}/login` });

    // 2. Close the tab the same way the viewer's tab bar does.
    const closeResult = await viewer.call(browser.id, 'viewerClosePage', { pageId: tab1.pageId });
    assert.deepEqual(closeResult, { success: true });
    assert.deepEqual(await viewer.call(browser.id, 'listPages', {}), []);

    // 3. Reopen a new viewer tab with the default profile and verify cookies + localStorage survived.
    const tab2 = await viewer.call(browser.id, 'openPage', {
      options: { profile: DEFAULT_VIEWER_PROFILE },
    });
    assert.notEqual(tab2.pageId, tab1.pageId);
    lastCheckCookie = '';
    const report2 = waitForReport();
    await viewer.call(browser.id, 'navigateTo', { pageId: tab2.pageId, url: `${baseUrl}/check` });
    const ls2 = await report2;
    assert.ok(lastCheckCookie.includes('session=alice-token'), `expected login cookie after tab reopen, got: ${lastCheckCookie}`);
    assert.equal(ls2, 'alice', 'expected localStorage login state to survive closing and reopening tab');

    // 4. Close the tab and shut down the cached persistent context to verify disk persistence across relaunch.
    await viewer.call(browser.id, 'viewerClosePage', { pageId: tab2.pageId });
    const profileContexts = (browser as unknown as {
      profileContexts: Map<string, { context: { close: () => Promise<void> } }>;
    }).profileContexts;
    for (const entry of [...profileContexts.values()]) {
      await entry.context.close();
    }
    assert.equal(profileContexts.size, 0, 'closing persistent context clears the live cache entry');

    const tab3 = await viewer.call(browser.id, 'openPage', {
      options: { profile: DEFAULT_VIEWER_PROFILE },
    });
    lastCheckCookie = '';
    const report3 = waitForReport();
    await viewer.call(browser.id, 'navigateTo', { pageId: tab3.pageId, url: `${baseUrl}/check` });
    const ls3 = await report3;
    assert.ok(lastCheckCookie.includes('session=alice-token'), `expected login cookie after context relaunch, got: ${lastCheckCookie}`);
    assert.equal(ls3, 'alice', 'expected localStorage login state to survive persistent context relaunch');
    await viewer.call(browser.id, 'viewerClosePage', { pageId: tab3.pageId });

    // 5. Ephemeral openPage({}) stays isolated from the viewer's default profile.
    const ephemeralPage = await ephemeralCaller.call(browser.id, 'openPage', {});
    lastCheckCookie = '';
    const reportEph = waitForReport();
    await ephemeralCaller.call(browser.id, 'navigateTo', { pageId: ephemeralPage.pageId, url: `${baseUrl}/check` });
    const lsEph = await reportEph;
    assert.ok(!lastCheckCookie.includes('session=alice-token'), 'ephemeral context must not inherit default profile cookies');
    assert.equal(lsEph, 'none', 'ephemeral context must not inherit default profile localStorage');
    await ephemeralCaller.call(browser.id, 'closePage', { pageId: ephemeralPage.pageId });

    // 6. Explicit distinct profile stays isolated from the viewer's default profile.
    const workPage = await otherProfileCaller.call(browser.id, 'openPage', {
      options: { profile: 'work' },
    });
    lastCheckCookie = '';
    const reportWork = waitForReport();
    await otherProfileCaller.call(browser.id, 'navigateTo', { pageId: workPage.pageId, url: `${baseUrl}/check` });
    const lsWork = await reportWork;
    assert.ok(!lastCheckCookie.includes('session=alice-token'), 'explicit profile must not inherit default profile cookies');
    assert.equal(lsWork, 'none', 'explicit profile must not inherit default profile localStorage');
    await otherProfileCaller.call(browser.id, 'closePage', { pageId: workPage.pageId });
  } finally {
    await h.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmpProfiles, { recursive: true, force: true });
  }
});
