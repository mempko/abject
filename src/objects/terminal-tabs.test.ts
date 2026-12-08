/**
 * Several shells in one window, proven against the real objects.
 *
 * The tab model is exercised on its own, and the window is driven with real
 * `TerminalSession`s behind it: real ptys and the real libghostty screen. The
 * stand-ins are only the display (a WidgetManager that hands out widget ids) and
 * the consent step (a Terminal that starts a session without asking), so what a
 * person clicks in the strip is what an assertion checks here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Abject, type MessageHandlerFn } from '../core/abject.js';
import { MessageBus } from '../runtime/message-bus.js';
import { request } from '../core/message.js';
import type { AbjectId, InterfaceId } from '../core/types.js';
import { TerminalSession } from './capabilities/terminal-session.js';
import { TerminalView } from './terminal-view.js';
import {
  addTab,
  emptyTabSet,
  labelBudget,
  removeTab,
  renameTab,
  selectTab,
  tabLabel,
  tabSetInvariants,
  MAX_TABS,
} from './terminal-tabs.js';

// ── The tab model on its own ─────────────────────────────────────────────

test('the tab set: add, name, switch, close, and the neighbour rule', () => {
  let state = emptyTabSet();

  const first = addTab(state, 's1');
  state = first.state;
  assert.equal(first.tab.name, 'Terminal 1', 'a new tab is named sensibly');
  assert.equal(first.tab.renamed, false);
  assert.equal(state.activeId, first.tab.id, 'a new tab becomes the one showing');

  const second = addTab(state, 's2');
  state = second.state;
  assert.equal(second.tab.name, 'Terminal 2');
  assert.deepEqual(state.tabs.map(t => t.sessionId), ['s1', 's2'], 'tabs keep the order they were opened in');

  // Renaming lasts: nothing recomputes the default afterwards.
  state = renameTab(state, first.tab.id, '  build  ');
  assert.equal(state.tabs[0].name, 'build', 'the name is trimmed and kept');
  assert.equal(state.tabs[0].renamed, true);
  const third = addTab(state, 's3');
  state = third.state;
  state = renameTab(state, first.tab.id, 'build again');
  assert.equal(state.tabs[0].name, 'build again', 'a later change does not reset a renamed tab');

  // Switching does not disturb any name.
  state = selectTab(state, second.tab.id);
  assert.equal(state.activeId, second.tab.id);
  assert.equal(state.tabs[0].name, 'build again');

  // Closing a background tab leaves the shown one alone.
  const background = removeTab(state, third.tab.id);
  state = background.state;
  assert.equal(background.wasActive, false);
  assert.equal(state.activeId, second.tab.id, 'closing a background tab keeps the shown one');

  // Closing the shown tab hands over to its neighbour.
  const shown = removeTab(state, second.tab.id);
  state = shown.state;
  assert.equal(shown.wasActive, true);
  assert.equal(state.activeId, first.tab.id, 'the neighbour takes over the canvas');

  // The last one leaving empties the set.
  const last = removeTab(state, first.tab.id);
  assert.equal(last.state.tabs.length, 0);
  assert.equal(last.state.activeId, null, 'nothing is showing when nothing is open');
  tabSetInvariants(last.state);
});

test('the tab set refuses what a strip cannot show', () => {
  let state = emptyTabSet();
  for (let i = 0; i < MAX_TABS; i += 1) state = addTab(state, `s${i}`).state;
  assert.throws(() => addTab(state, 'one-too-many'), /at most/);
  assert.throws(() => renameTab(state, state.tabs[0].id, '   '), /keeps a name/);
  assert.throws(() => renameTab(state, 'no-such-tab', 'x'), /open tab/);
  // A session appears in one tab only, checked on a set with room to spare.
  const two = addTab(addTab(emptyTabSet(), 'a').state, 'b').state;
  assert.throws(() => addTab(two, 'a'), /exactly one tab/);

  // Long names are cut for the strip rather than drawn past the edge.
  assert.equal(tabLabel('a-very-long-tab-name', 6), 'a-ver…');
  assert.equal(tabLabel('short', 20), 'short');
  // More tabs share the same strip, so each gets less room, down to a floor.
  // The width is chosen where the crowding shows: at 900px both counts sit on
  // the ceiling, which says nothing about shrinking.
  const roomy = labelBudget(500, 3);
  const crowded = labelBudget(500, 12);
  assert.ok(roomy > crowded, 'the strip gives each tab less room as more open');
  assert.ok(crowded >= 4, 'a label never collapses to nothing');
  // With + Window added to the strip (reserved 280px), widths below the ceiling
  // shrink smoothly with tab count and grow with available width.
  assert.equal(labelBudget(280, 1), 4, 'strip width equal to reserved chrome hits the minimum label floor');
  assert.equal(labelBudget(430, 3), 20, 'unclamped 3-tab budget at 430px strip width');
  assert.equal(labelBudget(430, 4), 7, 'unclamped 4-tab budget at 430px strip width');
  assert.equal(labelBudget(430, 6), 4, 'crowded 6-tab budget at 430px hits minimum floor');
  assert.ok(labelBudget(430, 3) > labelBudget(430, 4), 'four tabs get less label room than three below the clamp');
  assert.ok(labelBudget(430, 4) > labelBudget(430, 6), 'six tabs get less label room than four below the clamp');
  assert.equal(labelBudget(390, 2), 25, 'unclamped 2-tab budget at 390px strip width');
  assert.equal(labelBudget(360, 2), 10, 'unclamped 2-tab budget at 360px strip width');
  assert.ok(labelBudget(390, 2) > labelBudget(360, 2), 'wider strips allocate more label room below the clamp');
  assert.equal(labelBudget(900, 2), 30, 'wide strips clamp at MAX_LABEL_CHARS');
});

// ── The window, over real sessions ───────────────────────────────────────

class Endpoint extends Abject {
  fields: Record<string, unknown> = {};
  draws: Array<Record<string, unknown>> = [];
  layoutChildren: Array<Record<string, any>> = [];
  destroyed = false;
  value = '';

  constructor(name: string) {
    super({ manifest: { name, version: '1', description: 'Display fixture',
      interface: { id: `fixture:${name}` as InterfaceId, name, description: 'fixture', methods: [] } } });
  }

  public override on(method: string, fn: MessageHandlerFn): void { super.on(method, fn); }
  call(to: AbjectId, method: string, payload: unknown = {}): Promise<any> { return this.request(request(this.id, to, method, payload), 3000); }

  /** Act as the widget would when a person uses it. */
  fire(aspect: string, value?: unknown): void { this.changed(aspect, value); }
}

interface WindowSpecRecord {
  title?: string;
  rect?: { x: number; y: number; width: number; height: number };
  zIndex?: number;
  resizable?: boolean;
}

class Display extends Abject {
  windows: AbjectId[] = [];
  windowSpecs = new Map<AbjectId, WindowSpecRecord>();
  rootLayouts = new Map<AbjectId, Endpoint>();
  nestedHBoxes = new Map<AbjectId, Endpoint[]>();
  canvases = new Map<AbjectId, Endpoint>();
  widgetsByWindow = new Map<AbjectId, Endpoint[]>();
  widgets: Endpoint[] = [];
  destroyed: AbjectId[] = [];
  raised: AbjectId[] = [];
  focusCalls: Array<{ windowId: AbjectId; widgetId?: AbjectId; parentChildId?: AbjectId }> = [];
  endpoints: Endpoint[] = [];
  displaySize = { width: 1400, height: 900 };

  constructor() {
    super({ manifest: { name: 'WidgetManager', version: '1', description: 'Display fixture',
      interface: { id: 'fixture:wm' as InterfaceId, name: 'WidgetManager', description: 'fixture', methods: [] } } });
  }

  public override on(method: string, fn: MessageHandlerFn): void { super.on(method, fn); }
  call(to: AbjectId, method: string, payload: unknown = {}): Promise<any> { return this.request(request(this.id, to, method, payload), 3000); }

  private async endpoint(name: string): Promise<Endpoint> {
    // On the same bus as everything else, so the id these widgets hand back is
    // one the window can actually reach. Do not override Abject's built-in
    // addDependent handler so fire() delivers real 'changed' events on the bus.
    const e = new Endpoint(name);
    await e.init(this.bus, this.id);
    e.on('update', (msg: any) => { e.fields = { ...e.fields, ...(msg.payload ?? {}) }; if (typeof msg.payload?.value === 'string') e.value = msg.payload.value; return true; });
    e.on('destroy', () => { e.destroyed = true; return true; });
    e.on('getValue', () => e.value);
    e.on('draw', (msg: any) => { e.draws.push(msg.payload ?? {}); return true; });
    e.on('getCanvasSize', () => ({ width: 800, height: 480 }));
    e.on('setTitle', (msg: any) => { e.fields.title = msg.payload?.title; return true; });
    e.on('clearLayoutChildren', () => { e.layoutChildren = []; e.fields.clearLayoutChildren = true; return true; });
    e.on('addLayoutChild', (msg: any) => { e.layoutChildren.push(msg.payload ?? {}); e.fields.addLayoutChild = msg.payload; return true; });
    e.on('addLayoutChildren', (msg: any) => {
      const list = Array.isArray(msg.payload?.children) ? msg.payload.children : [];
      e.layoutChildren.push(...list);
      e.fields.addLayoutChildren = msg.payload;
      return true;
    });
    e.on('addLayoutSpacer', (msg: any) => { e.layoutChildren.push({ spacer: true, ...(msg.payload ?? {}) }); e.fields.addLayoutSpacer = msg.payload; return true; });
    e.on('updateLayoutChild', (msg: any) => {
      e.fields.updateLayoutChild = msg.payload;
      const idx = e.layoutChildren.findIndex(c => c.widgetId && c.widgetId === msg.payload?.widgetId);
      if (idx >= 0) e.layoutChildren[idx] = { ...e.layoutChildren[idx], ...msg.payload };
      return true;
    });
    this.endpoints.push(e);
    return e;
  }

  async wire(bus: MessageBus): Promise<this> {
    await this.init(bus, undefined);
    this.on('getDisplayInfo', () => ({ ...this.displaySize }));
    this.on('createWindowAbject', async (msg: any) => {
      const w = await this.endpoint('Window');
      w.on('focusChild', (fmsg: any) => {
        this.focusCalls.push({
          windowId: w.id,
          widgetId: fmsg.payload?.widgetId,
          parentChildId: fmsg.payload?.parentChildId,
        });
        return true;
      });
      this.windows.push(w.id);
      const payload = (msg.payload ?? {}) as WindowSpecRecord;
      this.windowSpecs.set(w.id, payload);
      (w as any).title = payload.title;
      return w.id;
    });
    this.on('createVBox', async (msg: any) => {
      const e = await this.endpoint('createVBox');
      e.fields.margins = msg.payload?.margins;
      e.fields.spacing = msg.payload?.spacing;
      if (msg.payload?.windowId) this.rootLayouts.set(msg.payload.windowId, e);
      return e.id;
    });
    this.on('createNestedHBox', async (msg: any) => {
      const e = await this.endpoint('createNestedHBox');
      e.fields.margins = msg.payload?.margins;
      e.fields.spacing = msg.payload?.spacing;
      e.fields.style = msg.payload?.style;
      const parentId = msg.payload?.parentLayoutId as AbjectId | undefined;
      if (parentId) {
        const list = this.nestedHBoxes.get(parentId) ?? [];
        list.push(e);
        this.nestedHBoxes.set(parentId, list);
      }
      return e.id;
    });
    this.on('createCanvas', async (msg: any) => {
      const e = await this.endpoint('createCanvas');
      if (msg.payload?.windowId) this.canvases.set(msg.payload.windowId, e);
      return e.id;
    });
    for (const m of ['createHBox', 'createNestedVBox']) {
      this.on(m, async () => (await this.endpoint(m)).id);
    }
    this.on('create', async (msg: any) => {
      const specs = (msg.payload?.specs ?? []) as Array<{ type: string; windowId?: AbjectId; text?: string; placeholder?: string; value?: string; style?: Record<string, unknown> }>;
      const out: AbjectId[] = [];
      for (const spec of specs) {
        const e = await this.endpoint(spec.type);
        e.fields.type = spec.type;
        e.fields.windowId = spec.windowId;
        e.fields.text = spec.text;
        e.fields.placeholder = spec.placeholder;
        e.fields.style = spec.style;
        if (typeof spec.value === 'string') e.value = spec.value;
        this.widgets.push(e);
        if (spec.windowId) {
          const list = this.widgetsByWindow.get(spec.windowId) ?? [];
          list.push(e);
          this.widgetsByWindow.set(spec.windowId, list);
        }
        out.push(e.id);
      }
      return { widgetIds: out };
    });
    this.on('raiseWindow', (msg: any) => { this.raised.push(msg.payload?.windowId); return true; });
    this.on('destroyWindowAbject', (msg: any) => { this.destroyed.push(msg.payload?.windowId); return true; });
    return this;
  }

  /** The strip button that is showing a given name right now. */
  buttonShowing(text: string): Endpoint | undefined {
    return this.widgets.find(w => !w.destroyed && w.fields.text === text);
  }

  /** Find a live widget in a specific window by its text label. */
  buttonInWindow(windowId: AbjectId, text: string): Endpoint | undefined {
    return (this.widgetsByWindow.get(windowId) ?? []).find(w => !w.destroyed && w.fields.text === text);
  }

  /** Find the rename textInput in a specific window. */
  inputInWindow(windowId: AbjectId): Endpoint | undefined {
    return (this.widgetsByWindow.get(windowId) ?? []).find(w => !w.destroyed && w.fields.type === 'textInput');
  }

  stripLayoutFor(windowId: AbjectId): Endpoint | undefined {
    const root = this.rootLayouts.get(windowId);
    return root ? this.nestedHBoxes.get(root.id)?.[0] : undefined;
  }

  renameRowFor(windowId: AbjectId): Endpoint | undefined {
    const root = this.rootLayouts.get(windowId);
    return root ? this.nestedHBoxes.get(root.id)?.[1] : undefined;
  }

  canvasFor(windowId: AbjectId): Endpoint | undefined {
    return this.canvases.get(windowId);
  }

  rootLayoutFor(windowId: AbjectId): Endpoint | undefined {
    return this.rootLayouts.get(windowId);
  }
}

/** Stands in for the Terminal capability: starts a session without asking, and supervises it. */
class Consent extends Abject {
  records = new Map<AbjectId, TerminalSession>();
  closed: AbjectId[] = [];

  constructor() {
    super({ manifest: { name: 'Terminal', version: '1', description: 'Consent fixture',
      interface: { id: 'fixture:terminal' as InterfaceId, name: 'Terminal', description: 'fixture', methods: [] } } });
  }

  public override on(method: string, fn: MessageHandlerFn): void { super.on(method, fn); }

  async wire(bus: MessageBus): Promise<this> {
    await this.init(bus, undefined);
    this.on('open', async (msg: any) => {
      const { cwd, cols, rows } = msg.payload ?? {};
      const session = new TerminalSession({
        command: '/bin/sh', args: ['-i'], cwd: cwd ?? process.cwd(),
        cols: cols ?? 80, rows: rows ?? 24,
        owner: msg.routing.from, supervisor: this.id,
      });
      await session.init(this.bus, this.id);
      this.records.set(session.id, session);
      return { success: true, sessionId: session.id };
    });
    this.on('close', async (msg: any) => {
      const id = msg.payload?.sessionId as AbjectId;
      const session = this.records.get(id);
      if (session) { await session.close(); this.records.delete(id); this.closed.push(id); }
      return { success: true };
    });
    return this;
  }

  /** As the supervisor, drive a session the way a program would be used. */
  async writeTo(sessionId: AbjectId, text: string): Promise<void> {
    await this.request(request(this.id, sessionId, 'write', { text }));
  }

  async screenText(sessionId: AbjectId): Promise<string> {
    const screen = await this.request<{ screen: Array<{ cells: Array<{ text: string }> }> }>(
      request(this.id, sessionId, 'screen', {}),
    );
    return screen.screen.map(row => row.cells.map(cell => cell.text).join('')).join('\n');
  }
}

/** The window, with its two collaborators replaced by the fixtures above. */
/** Stands in for the Clipboard capability: returns a raw string from read, matching src/objects/capabilities/clipboard.ts. */
class FakeClipboard extends Abject {
  text = '';
  writes: string[] = [];
  reads = 0;

  constructor() {
    super({ manifest: { name: 'Clipboard', version: '1', description: 'Clipboard fixture',
      interface: { id: 'fixture:clipboard' as InterfaceId, name: 'Clipboard', description: 'fixture', methods: [] } } });
  }

  public override on(method: string, fn: MessageHandlerFn): void { super.on(method, fn); }

  async wire(bus: MessageBus): Promise<this> {
    await this.init(bus, undefined);
    this.on('read', () => {
      this.reads += 1;
      return this.text;
    });
    this.on('write', (msg: any) => {
      const next = typeof msg.payload?.text === 'string' ? msg.payload.text : '';
      this.text = next;
      this.writes.push(next);
      return true;
    });
    return this;
  }
}

class Harness extends TerminalView {
  constructor(
    private display: Display,
    private consent: Consent,
    private clipboard?: FakeClipboard,
  ) { super(); }
  protected override async discoverDep(name: string): Promise<AbjectId | null> {
    if (name === 'WidgetManager') return this.display.id;
    if (name === 'Terminal') return this.consent.id;
    if (name === 'Clipboard') return this.clipboard?.id ?? null;
    return null;
  }
}

async function until<T>(probe: () => Promise<T | undefined>, what: string, timeoutMs = 25000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  throw new Error(`timed out waiting for ${what}`);
}

test('one window holds several shells at once: tabs switch, close and rename', async () => {
  const bus = new MessageBus();
  const display = await new Display().wire(bus);
  const consent = await new Consent().wire(bus);
  const view = new Harness(display, consent);
  await view.init(bus, undefined);

  try {
    assert.equal(await view.show(), true, 'the window opens with its first shell');
    let state = await view.getState() as any;
    assert.equal(state.tabCount, 1);
    assert.equal(state.tabs[0].name, 'Terminal 1', 'the first tab has a default name');
    const firstSession = state.sessionId as AbjectId;

    // Tab one really runs a shell.
    await consent.writeTo(firstSession, "printf 'FIRST-%s\\n' 1\n");
    await until(async () => (await consent.screenText(firstSession)).includes('FIRST-1') ? true : undefined,
      'the first shell to answer');

    // A second tab, opened from the window itself.
    const opened = await view.newTab(undefined, 'second') as any;
    assert.equal(opened.success, true, 'a second shell opens in the same window');
    state = await view.getState() as any;
    assert.equal(state.tabCount, 2, 'both tabs are open at once');
    assert.equal(state.activeTabId, opened.tabId, 'the new tab is the one showing');
    const secondSession = state.sessionId as AbjectId;
    assert.notEqual(secondSession, firstSession, 'the second tab is a different shell');
    assert.equal(consent.records.size, 2, 'two ptys are alive at the same time');

    // Both shells are live and independent.
    await consent.writeTo(secondSession, "printf 'SECOND-%s\\n' 2\n");
    await until(async () => (await consent.screenText(secondSession)).includes('SECOND-2') ? true : undefined,
      'the second shell to answer');
    const firstScreen = await consent.screenText(firstSession);
    assert.ok(firstScreen.includes('FIRST-1'), 'the first shell kept running behind the second');
    assert.ok(!firstScreen.includes('SECOND-2'), 'the shells do not share a screen');

    // Renaming: the name is what the strip shows, and it lasts.
    const renamed = await view.renameTab('build', opened.tabId) as any;
    assert.equal(renamed.success, true);
    state = await view.getState() as any;
    const named = state.tabs.find((t: any) => t.tabId === opened.tabId);
    assert.equal(named.name, 'build', 'the tab carries the name the person gave it');
    assert.equal(named.renamed, true);
    assert.ok(display.buttonShowing('build'), 'the strip button shows that name');

    // Switching shows the other shell's screen, still live.
    const firstTabId = (state.tabs as any[]).find(t => t.sessionId === firstSession).tabId;
    await view.selectTab(firstTabId);
    state = await view.getState() as any;
    assert.equal(state.activeTabId, firstTabId, 'the strip switches the canvas');
    assert.equal(state.sessionId, firstSession);

    // The name survives being hidden behind another tab.
    await view.selectTab(opened.tabId);
    state = await view.getState() as any;
    assert.equal(state.tabs.find((t: any) => t.tabId === opened.tabId).name, 'build',
      'a renamed tab keeps its name across a switch');

    // Closing one tab leaves the other running.
    const closed = await view.closeTab(firstTabId) as any;
    assert.equal(closed.success, true);
    assert.equal(closed.closedWindow, undefined, 'the window stays open with a tab left');
    state = await view.getState() as any;
    assert.equal(state.tabCount, 1, 'only the closed tab is gone');
    assert.equal(state.activeTabId, opened.tabId, 'the remaining tab takes the canvas');
    assert.equal(consent.records.size, 1, 'only that tab\u2019s shell ended');
    assert.ok(consent.closed.includes(firstSession), 'the closed tab\u2019s shell was ended');

    // The surviving shell is still usable.
    await consent.writeTo(secondSession, "printf 'STILL-%s\\n' 3\n");
    await until(async () => (await consent.screenText(secondSession)).includes('STILL-3') ? true : undefined,
      'the surviving shell to answer');

    // Closing the last tab ends the window.
    const last = await view.closeTab(opened.tabId) as any;
    assert.equal(last.closedWindow, true, 'the last tab closing closes the window');
    assert.deepEqual(display.destroyed, display.windows, 'the window was destroyed on screen');
    state = await view.getState() as any;
    assert.equal(state.visible, false);
    assert.equal(state.tabCount, 0);
    assert.equal(consent.records.size, 0, 'no shell outlives the window');
  } finally {
    await view.hide();
  }
});

test('TerminalView carries the system tag so Taskbar does not list it twice', () => {
  const view = new TerminalView();
  assert.ok(
    view.manifest.tags?.includes('system'),
    'TerminalView manifest.tags must include "system" so Taskbar.discoverShowableObjects() excludes it from the lower section',
  );
});

test('multi-window creation via newWindow(), + Window button, and Ctrl+Shift+N alongside per-window tabs', async () => {
  const bus = new MessageBus();
  const display = await new Display().wire(bus);
  const consent = await new Consent().wire(bus);
  const view = new Harness(display, consent);
  await view.init(bus, undefined);

  try {
    // First window via show().
    assert.equal(await view.show(), true);
    const firstState = await view.getState() as any;
    const w1 = firstState.windowId as AbjectId;
    assert.ok(w1, 'show() opens the first window');
    assert.equal(firstState.windowCount, 1);

    // Second window via newWindow() API.
    const w2Res = await view.newWindow();
    assert.equal(w2Res.success, true, 'newWindow() opens a second independent window');
    const w2 = w2Res.windowId!;
    assert.notEqual(w2, w1, 'newWindow() creates a distinct windowId');
    assert.equal(view.windows().windowCount, 2);
    assert.equal(view.windows().activeWindowId, w2);

    // Third window via clicking the + Window strip button in window 1.
    const plusWindowBtn = display.buttonInWindow(w1, '+ Window');
    assert.ok(plusWindowBtn, 'window 1 strip has a + Window button');
    plusWindowBtn!.fire('click');
    await until(async () => (view.windows().windowCount === 3 ? true : undefined), '+ Window click to open window 3');
    const w3 = view.windows().activeWindowId!;
    assert.notEqual(w3, w1);
    assert.notEqual(w3, w2);

    // Fourth window via Ctrl+Shift+N sent from window 2's canvas.
    const canvas2 = display.canvasFor(w2)!;
    assert.ok(canvas2, 'window 2 has its own canvas');
    await canvas2.call(view.id, 'input', {
      type: 'keydown',
      key: 'N',
      code: 'KeyN',
      modifiers: { ctrl: true, shift: true },
    });
    assert.equal(view.windows().windowCount, 4, 'Ctrl+Shift+N opens a fourth terminal window');
    const w4 = view.windows().activeWindowId!;
    assert.ok(![w1, w2, w3].includes(w4), 'Ctrl+Shift+N creates a fresh windowId');

    // Creating a tab via + New tab button in window 1 adds a tab only to window 1.
    const plusTabBtn1 = display.buttonInWindow(w1, '+ New tab');
    assert.ok(plusTabBtn1, 'window 1 strip has a + New tab button');
    plusTabBtn1!.fire('click');
    await until(async () => (((await view.getState(w1)) as any).tabCount === 2 ? true : undefined), '+ New tab click in window 1');
    assert.equal(((await view.getState(w2)) as any).tabCount, 1, 'window 2 tab count unaffected by + New tab in window 1');
    assert.equal(((await view.getState(w3)) as any).tabCount, 1, 'window 3 tab count unaffected');
    assert.equal(((await view.getState(w4)) as any).tabCount, 1, 'window 4 tab count unaffected');

    // Ctrl+Shift+T on window 2's canvas adds a tab only to window 2.
    await canvas2.call(view.id, 'input', {
      type: 'keydown',
      key: 'T',
      code: 'KeyT',
      modifiers: { ctrl: true, shift: true },
    });
    assert.equal(((await view.getState(w2)) as any).tabCount, 2, 'Ctrl+Shift+T adds a tab to window 2');
    assert.equal(((await view.getState(w1)) as any).tabCount, 2, 'window 1 tab count stays 2');
    assert.equal(consent.records.size, 6, 'all 6 tabs across 4 windows hold distinct live sessions');
  } finally {
    await view.hide();
  }
});

test('independent per-window tabs, UI rename, and isolated canvas I/O across windows', async () => {
  const bus = new MessageBus();
  const display = await new Display().wire(bus);
  const consent = await new Consent().wire(bus);
  const view = new Harness(display, consent);
  await view.init(bus, undefined);

  try {
    await view.show();
    const w1 = ((await view.getState()) as any).windowId as AbjectId;
    const w1t1 = ((await view.getState(w1)) as any).activeTabId as string;
    const w1s1 = ((await view.getState(w1)) as any).sessionId as AbjectId;

    const w2Open = await view.newWindow();
    assert.equal(w2Open.success, true);
    const w2 = w2Open.windowId!;
    const w2t1 = w2Open.tabId!;
    const w2s1 = w2Open.sessionId! as AbjectId;

    // Open a second tab in each window.
    const w1t2Res = await view.newTab(undefined, 'w1-second', w1);
    assert.equal(w1t2Res.success, true);
    const w1t2 = w1t2Res.tabId!;
    const w1s2 = w1t2Res.sessionId! as AbjectId;

    const w2t2Res = await view.newTab(undefined, 'w2-second', w2);
    assert.equal(w2t2Res.success, true);
    const w2t2 = w2t2Res.tabId!;
    const w2s2 = w2t2Res.sessionId! as AbjectId;

    assert.equal(((await view.getState(w1)) as any).tabCount, 2);
    assert.equal(((await view.getState(w2)) as any).tabCount, 2);
    assert.equal(consent.records.size, 4, 'four independent shells across two windows');

    // Switching tab in window 1 does not change window 2's active tab.
    await view.selectTab(w1t1, w1);
    assert.equal(((await view.getState(w1)) as any).activeTabId, w1t1);
    assert.equal(((await view.getState(w2)) as any).activeTabId, w2t2, 'window 2 active tab stays w2t2');

    // Rename active tab in window 1 through the UI controls (Rename -> input -> Save).
    const renameBtn1 = display.buttonInWindow(w1, 'Rename')!;
    const renameRow1 = display.renameRowFor(w1)!;
    const renameRow2 = display.renameRowFor(w2)!;
    const renameInput1 = display.inputInWindow(w1)!;
    const saveBtn1 = display.buttonInWindow(w1, 'Save')!;
    assert.equal(renameRow1.fields.visible, false, 'rename row starts hidden in window 1');
    assert.equal(renameRow2.fields.visible, false, 'rename row starts hidden in window 2');

    renameBtn1.fire('click');
    await until(async () => (renameRow1.fields.visible === true ? true : undefined), 'window 1 rename row to open');
    assert.equal(renameRow2.fields.visible, false, 'opening rename row in window 1 leaves window 2 rename row hidden');
    renameInput1.value = 'backend';
    saveBtn1.fire('click');
    await until(async () => (renameRow1.fields.visible === false ? true : undefined), 'window 1 rename row to close on Save');

    const w1State = (await view.getState(w1)) as any;
    const w2State = (await view.getState(w2)) as any;
    assert.equal(w1State.tabs.find((t: any) => t.tabId === w1t1).name, 'backend', 'window 1 tab renamed');
    assert.ok(display.buttonInWindow(w1, 'backend'), 'window 1 strip shows renamed tab');
    assert.equal(w2State.tabs.find((t: any) => t.tabId === w2t1).name, 'Terminal 1', 'window 2 tab 1 name unaffected');
    assert.equal(w2State.tabs.find((t: any) => t.tabId === w2t2).name, 'w2-second', 'window 2 tab 2 name unaffected');

    // Isolated canvas I/O: keystrokes on each window's own canvas route only to that window's active shell.
    const canvas1 = display.canvasFor(w1)!;
    const canvas2 = display.canvasFor(w2)!;
    const typeLine = async (canvas: Endpoint, line: string): Promise<void> => {
      for (const ch of line) {
        await canvas.call(view.id, 'input', { type: 'keydown', key: ch, code: '', modifiers: {} });
      }
      await canvas.call(view.id, 'input', { type: 'keydown', key: 'Enter', code: 'Enter', modifiers: {} });
    };
    await typeLine(canvas1, 'echo $((90000+101))');
    await typeLine(canvas2, 'echo $((90000+202))');

    await until(async () => ((await consent.screenText(w1s1)).includes('90101') ? true : undefined), 'window 1 active shell output');
    await until(async () => ((await consent.screenText(w2s2)).includes('90202') ? true : undefined), 'window 2 active shell output');

    const s1Text = await consent.screenText(w1s1);
    const s2Text = await consent.screenText(w1s2);
    const s3Text = await consent.screenText(w2s1);
    const s4Text = await consent.screenText(w2s2);
    assert.ok(!s1Text.includes('90202'), 'window 1 active shell never sees window 2 input');
    assert.ok(!s4Text.includes('90101'), 'window 2 active shell never sees window 1 input');
    assert.ok(!s2Text.includes('90101') && !s2Text.includes('90202'), 'window 1 background tab stays isolated');
    assert.ok(!s3Text.includes('90101') && !s3Text.includes('90202'), 'window 2 background tab stays isolated');

    // Closing a tab in window 1 does not affect window 2.
    const closedTab = await view.closeTab(w1t2, w1);
    assert.equal(closedTab.success, true);
    assert.equal(closedTab.closedWindow, undefined);
    assert.equal(((await view.getState(w1)) as any).tabCount, 1);
    assert.equal(((await view.getState(w2)) as any).tabCount, 2, 'closing a tab in window 1 preserves all window 2 tabs');
    assert.equal(((await view.getState(w2)) as any).activeTabId, w2t2);
    assert.ok(consent.closed.includes(w1s2), 'closed tab session in window 1 was terminated');
    assert.equal(consent.records.size, 3);
  } finally {
    await view.hide();
  }
});

test('closing windows cleans up per-window sessions and emits visibility=false only when the last window closes', async () => {
  const bus = new MessageBus();
  const display = await new Display().wire(bus);
  const consent = await new Consent().wire(bus);
  const view = new Harness(display, consent);
  await view.init(bus, undefined);

  const observer = new Endpoint('TaskbarObserver');
  await observer.init(bus, undefined);
  const visibilityEvents: boolean[] = [];
  const windowsEvents: Array<{ windowCount: number; activeWindowId: AbjectId | null }> = [];
  observer.on('changed', (msg: any) => {
    const p = (msg.payload ?? {}) as { aspect?: string; value?: any };
    if (p.aspect === 'visibility') visibilityEvents.push(Boolean(p.value));
    if (p.aspect === 'windows') windowsEvents.push({ windowCount: p.value.windowCount, activeWindowId: p.value.activeWindowId });
  });
  await observer.call(view.id, 'addDependent', {});

  try {
    // Open 4 windows; W1 and W2 each have 2 tabs, W3 and W4 have 1 tab.
    await view.show();
    const w1 = ((await view.getState()) as any).windowId as AbjectId;
    const w1s1 = ((await view.getState(w1)) as any).sessionId as AbjectId;
    const w1t2 = await view.newTab(undefined, 'w1-extra', w1);
    const w1s2 = w1t2.sessionId! as AbjectId;

    const w2Res = await view.newWindow();
    const w2 = w2Res.windowId!;
    const w2s1 = w2Res.sessionId! as AbjectId;
    const w2t2 = await view.newTab(undefined, 'w2-extra', w2);
    const w2s2 = w2t2.sessionId! as AbjectId;

    const w3Res = await view.newWindow();
    const w3 = w3Res.windowId!;
    const w3t1 = w3Res.tabId!;
    const w3s1 = w3Res.sessionId! as AbjectId;

    const w4Res = await view.newWindow();
    const w4 = w4Res.windowId!;
    const w4s1 = w4Res.sessionId! as AbjectId;

    await until(async () => (windowsEvents.some(e => e.windowCount === 4) ? true : undefined), 'windows event for 4 windows');
    assert.deepEqual(visibilityEvents, [true], 'visibility=true emitted once when opening the first window');
    assert.equal(consent.records.size, 6);

    // 1) Close W1 via closeWindow().
    const c1 = await view.closeWindow(w1);
    assert.equal(c1.success, true);
    assert.equal(c1.windowId, w1);
    assert.equal(c1.closedAll, false);
    assert.ok(display.destroyed.includes(w1));
    assert.ok(consent.closed.includes(w1s1) && consent.closed.includes(w1s2), 'both sessions in W1 closed');
    assert.equal(consent.records.size, 4);
    await until(async () => (windowsEvents.some(e => e.windowCount === 3) ? true : undefined), 'windows event after closeWindow(w1)');
    assert.deepEqual(visibilityEvents, [true], 'closing a non-last window does not emit visibility=false');

    // 2) Close W2 via windowCloseRequested.
    await display.call(view.id, 'windowCloseRequested', { windowId: w2 });
    assert.ok(display.destroyed.includes(w2));
    assert.ok(consent.closed.includes(w2s1) && consent.closed.includes(w2s2), 'both sessions in W2 closed');
    assert.equal(consent.records.size, 2);
    assert.equal(view.windows().windowCount, 2);
    await until(async () => (windowsEvents.some(e => e.windowCount === 2) ? true : undefined), 'windows event after windowCloseRequested(w2)');
    assert.deepEqual(visibilityEvents, [true], 'visibility remains true while W3 and W4 are open');

    // Surviving W4 shell still works cleanly.
    await consent.writeTo(w4s1, "printf 'W4-STILL-LIVE\n'\n");
    await until(async () => ((await consent.screenText(w4s1)).includes('W4-STILL-LIVE') ? true : undefined), 'W4 shell to stay live after W1/W2 closed');

    // 3) Close W3 by closing its last tab.
    const c3 = await view.closeTab(w3t1, w3);
    assert.equal(c3.success, true);
    assert.equal(c3.closedWindow, true);
    assert.ok(display.destroyed.includes(w3));
    assert.ok(consent.closed.includes(w3s1));
    assert.equal(view.windows().windowCount, 1);
    assert.equal(view.windows().activeWindowId, w4, 'activeWindowId shifts to the remaining window W4');
    await until(async () => (windowsEvents.some(e => e.windowCount === 1) ? true : undefined), 'windows event after closing W3 last tab');
    assert.deepEqual(visibilityEvents, [true], 'visibility still true while W4 remains open');

    // 4) Close last window W4 -> emits visibility=false.
    const c4 = await view.closeWindow(w4);
    assert.equal(c4.success, true);
    assert.equal(c4.closedAll, true);
    assert.ok(display.destroyed.includes(w4));
    assert.ok(consent.closed.includes(w4s1));
    assert.equal(consent.records.size, 0);
    assert.equal(((await view.getState()) as any).visible, false);
    await until(async () => (visibilityEvents.length === 2 ? true : undefined), 'visibility=false when last window closes');
    assert.deepEqual(visibilityEvents, [true, false], 'visibility=false emitted only when the last window closes');

    // 5) Reopen two windows, then hide() closes all windows and emits visibility=false once.
    await view.show();
    await view.newWindow();
    assert.equal(view.windows().windowCount, 2);
    assert.equal(consent.records.size, 2);
    await until(async () => (visibilityEvents.length === 3 ? true : undefined), 'visibility=true on reopen');
    assert.equal(await view.hide(), true);
    assert.equal(view.windows().windowCount, 0);
    assert.equal(consent.records.size, 0, 'hide() closes every session across all windows');
    await until(async () => (visibilityEvents.length === 4 ? true : undefined), 'visibility=false on hide()');
    assert.deepEqual(visibilityEvents, [true, false, true, false]);
  } finally {
    await view.hide();
  }
});

test('UI layout verification: strip controls, cascaded window bounds, and no horizontal overflow', async () => {
  const bus = new MessageBus();
  const display = await new Display().wire(bus);
  const consent = await new Consent().wire(bus);
  const view = new Harness(display, consent);
  await view.init(bus, undefined);

  try {
    // Open 7 windows to verify +28px cascade, display clamping, and % 6 wraparound.
    const openedIds: AbjectId[] = [];
    await view.show();
    openedIds.push(((await view.getState()) as any).windowId as AbjectId);
    for (let i = 1; i < 7; i += 1) {
      const r = await view.newWindow();
      assert.equal(r.success, true);
      openedIds.push(r.windowId!);
    }

    const rects = openedIds.map(id => display.windowSpecs.get(id)!.rect!);
    const baseX = Math.max(20, Math.floor((display.displaySize.width - 900) / 2));
    const baseY = Math.max(20, Math.floor((display.displaySize.height - 600) / 2));
    assert.deepEqual(rects[0], { x: baseX, y: baseY, width: 900, height: 600 }, 'first window centers cleanly');
    assert.equal(rects[1].x, rects[0].x + 28, 'second window cascades +28px in x');
    assert.equal(rects[1].y, rects[0].y + 28, 'second window cascades +28px in y');
    assert.equal(rects[2].x, rects[1].x + 28, 'third window cascades +28px in x');
    assert.equal(rects[2].y, rects[1].y + 28, 'third window cascades +28px in y');
    // Window 7 (index 6) wraps around modulo 6 back to baseX, baseY.
    assert.equal(rects[6].x, rects[0].x, 'cascade wraps modulo 6 in x');
    assert.equal(rects[6].y, rects[0].y, 'cascade wraps modulo 6 in y');
    for (const r of rects) {
      assert.ok(r.x >= 20 && r.y >= 20, 'window origin respects display margin');
      assert.ok(r.x + r.width <= display.displaySize.width - 20, 'window right edge stays inside display');
      assert.ok(r.y + r.height <= display.displaySize.height - 20, 'window bottom edge stays inside display');
    }

    // Inspect strip controls and layout geometry on window 1 (with 1 tab and then 3 tabs).
    const w1 = openedIds[0];
    const w2 = openedIds[1];
    const newTab1 = display.buttonInWindow(w1, '+ New tab')!;
    const newWin1 = display.buttonInWindow(w1, '+ Window')!;
    const rename1 = display.buttonInWindow(w1, 'Rename')!;
    const newWin2 = display.buttonInWindow(w2, '+ Window')!;
    assert.ok(newTab1 && newWin1 && rename1, 'strip includes + New tab, + Window, and Rename buttons');
    assert.notEqual(newWin1.id, newWin2.id, 'each window owns distinct strip button widgets');

    const checkStripFits = (winId: AbjectId, expectedTabCount: number) => {
      const strip = display.stripLayoutFor(winId)!;
      assert.ok(strip, 'window has a strip layout');
      const rect = display.windowSpecs.get(winId)!.rect!;
      const innerStripW = rect.width - 12 - 12; // root margins (6+6) + strip margins (6+6)
      const children = strip.layoutChildren;
      const widgetIds = children.map(c => c.widgetId).filter(Boolean);
      assert.ok(widgetIds.includes(display.buttonInWindow(winId, '+ New tab')!.id), 'strip contains + New tab');
      assert.ok(widgetIds.includes(display.buttonInWindow(winId, '+ Window')!.id), 'strip contains + Window');
      assert.ok(widgetIds.includes(display.buttonInWindow(winId, 'Rename')!.id), 'strip contains Rename');
      // Each tab contributes a tab button + close button, plus 3 window actions (+ New tab, + Window, Rename).
      assert.ok(widgetIds.length >= expectedTabCount * 2 + 3, 'strip holds every tab button, close button, and action button');
      const spacing = typeof strip.fields.spacing === 'number' ? strip.fields.spacing : 4;
      const fixedSum = children.reduce((sum, c) => sum + (typeof c.preferredSize?.width === 'number' ? c.preferredSize.width : 0), 0);
      const totalW = fixedSum + spacing * Math.max(0, children.length - 1);
      assert.ok(totalW <= innerStripW, `strip children (${totalW}px) must fit within inner strip width (${innerStripW}px) with no overflow`);
      for (const c of children) {
        if (typeof c.preferredSize?.height === 'number') {
          assert.ok(c.preferredSize.height <= 44, 'strip child height fits within STRIP_H (44px)');
        }
      }
    };

    checkStripFits(w1, 1);
    await view.newTab(undefined, 'tab-two', w1);
    await view.newTab(undefined, 'tab-three', w1);
    checkStripFits(w1, 3);

    // Closing all windows resets cascade position so the next show() centers again.
    await view.hide();
    await view.show();
    const freshId = ((await view.getState()) as any).windowId as AbjectId;
    const freshRect = display.windowSpecs.get(freshId)!.rect!;
    assert.equal(freshRect.x, baseX, 'cascade index resets after all windows close');
    assert.equal(freshRect.y, baseY, 'cascade index resets after all windows close');
  } finally {
    await view.hide();
  }
});

test('cross-tab copy and paste works through raw-string Clipboard and onPaste fallback', async () => {
  const bus = new MessageBus();
  const display = await new Display().wire(bus);
  const consent = await new Consent().wire(bus);
  const clipboard = await new FakeClipboard().wire(bus);
  const view = new Harness(display, consent, clipboard);
  await view.init(bus, undefined);

  try {
    assert.equal(await view.show(), true, 'terminal window opens');
    const state1 = (await view.getState()) as any;
    const winId = state1.windowId as AbjectId;
    const tab1Id = state1.activeTabId as string;
    const session1 = state1.sessionId as AbjectId;
    const canvas = display.canvasFor(winId)!;
    assert.ok(canvas, 'window has a canvas');

    const opened = (await view.newTab(undefined, 'target', winId)) as any;
    assert.equal(opened.success, true, 'second tab opens');
    const tab2Id = opened.tabId as string;
    const session2 = ((await view.getState(winId)) as any).sessionId as AbjectId;

    // Switch back to tab 1 and paint a clean token on row 0.
    display.buttonInWindow(winId, 'Terminal 1')!.fire('click');
    await until(async () => (((await view.getState(winId)) as any).activeTabId === tab1Id ? true : undefined), 'tab 1 to become active');

    await consent.writeTo(session1, "printf '\\033[2J\\033[HCOPY-TOKEN-%s\\n' 77\n");
    await until(async () => {
      const last = canvas.draws[canvas.draws.length - 1];
      return last && JSON.stringify(last).includes('COPY-TOKEN-77') ? true : undefined;
    }, 'canvas to draw COPY-TOKEN-77 on tab 1');

    // Drag-select cols 0..12 on row 0 (inclusive of final '7') and copy with Ctrl+Shift+C.
    await canvas.call(view.id, 'input', { type: 'mousedown', x: 2, y: 4, button: 0, modifiers: {} });
    await canvas.call(view.id, 'input', { type: 'mousemove', x: 12 * 8.4 + 2, y: 4, button: 0, modifiers: {} });
    await canvas.call(view.id, 'input', { type: 'mouseup', x: 12 * 8.4 + 2, y: 4, button: 0, modifiers: {} });
    await canvas.call(view.id, 'input', { type: 'keydown', key: 'C', code: 'KeyC', modifiers: { ctrl: true, shift: true } });
    assert.equal(clipboard.text, 'COPY-TOKEN-77', 'Ctrl+Shift+C copies the full inclusive selection to Clipboard');

    // Switch to tab 2 and paste with Ctrl+Shift+V (reads raw string from Clipboard).
    display.buttonInWindow(winId, 'target')!.fire('click');
    await until(async () => (((await view.getState(winId)) as any).activeTabId === tab2Id ? true : undefined), 'tab 2 to become active');

    const readsBeforeCtrlV = clipboard.reads;
    await consent.writeTo(session2, "printf 'GOT-%s\\n' ");
    await canvas.call(view.id, 'input', { type: 'keydown', key: 'V', code: 'KeyV', modifiers: { ctrl: true, shift: true } });
    await until(async () => (clipboard.reads === readsBeforeCtrlV + 1 ? true : undefined), 'Ctrl+Shift+V to read from Clipboard');
    await until(
      async () => ((await consent.screenText(session2)).replace(/\n/g, '').includes('COPY-TOKEN-77') ? true : undefined),
      'tab 2 to echo pasted token via Ctrl+Shift+V',
    );
    await canvas.call(view.id, 'input', { type: 'keydown', key: 'Enter', code: 'Enter', modifiers: {} });
    await until(async () => ((await consent.screenText(session2)).includes('GOT-COPY-TOKEN-77') ? true : undefined), 'tab 2 shell to receive pasted token via Ctrl+Shift+V');

    // Paste event without pasteText falls back to Clipboard.read (raw string).
    clipboard.text = 'FALLBACK-PASTE-88';
    const readsBeforeFallback = clipboard.reads;
    await consent.writeTo(session2, "printf 'FB-%s\\n' ");
    await canvas.call(view.id, 'input', { type: 'paste' });
    await until(async () => (clipboard.reads === readsBeforeFallback + 1 ? true : undefined), 'onPaste without pasteText to read from Clipboard');
    await until(
      async () => ((await consent.screenText(session2)).replace(/\n/g, '').includes('FALLBACK-PASTE-88') ? true : undefined),
      'tab 2 to echo pasted token via onPaste fallback',
    );
    await canvas.call(view.id, 'input', { type: 'keydown', key: 'Enter', code: 'Enter', modifiers: {} });
    await until(async () => ((await consent.screenText(session2)).includes('FB-FALLBACK-PASTE-88') ? true : undefined), 'tab 2 shell to receive pasted token via onPaste fallback');

    const tab1Screen = await consent.screenText(session1);
    assert.ok(!tab1Screen.includes('GOT-COPY-TOKEN-77'), 'tab 1 never receives Ctrl+Shift+V paste meant for tab 2');
    assert.ok(!tab1Screen.includes('FB-FALLBACK-PASTE-88'), 'tab 1 never receives onPaste fallback meant for tab 2');
  } finally {
    await view.hide();
  }
});

test('tab switch, active-tab click, and rename-row close refocus the terminal canvas', async () => {
  const bus = new MessageBus();
  const display = await new Display().wire(bus);
  const consent = await new Consent().wire(bus);
  const clipboard = await new FakeClipboard().wire(bus);
  const view = new Harness(display, consent, clipboard);
  await view.init(bus, undefined);

  try {
    assert.equal(await view.show(), true, 'terminal window opens');
    const state = (await view.getState()) as any;
    const winId = state.windowId as AbjectId;
    const tab1Id = state.activeTabId as string;
    const canvas = display.canvasFor(winId)!;
    const rootLayout = display.rootLayoutFor(winId)!;
    assert.ok(canvas && rootLayout, 'window has canvas and root layout');

    const canvasFocusCount = () => display.focusCalls.filter(
      c => c.windowId === winId && c.widgetId === canvas.id && c.parentChildId === rootLayout.id,
    ).length;

    assert.ok(canvasFocusCount() >= 1, 'show() focuses the terminal canvas');

    const opened = (await view.newTab(undefined, 'second', winId)) as any;
    assert.equal(opened.success, true, 'second tab opens');

    // Switching tabs via strip button refocuses the canvas.
    const beforeSwitch = canvasFocusCount();
    display.buttonInWindow(winId, 'Terminal 1')!.fire('click');
    await until(async () => (
      ((await view.getState(winId)) as any).activeTabId === tab1Id && canvasFocusCount() > beforeSwitch
        ? true : undefined
    ), 'canvas to refocus on tab switch');

    // Clicking the already-active tab also refocuses the canvas.
    const beforeActiveClick = canvasFocusCount();
    display.buttonInWindow(winId, 'Terminal 1')!.fire('click');
    await until(async () => (canvasFocusCount() > beforeActiveClick ? true : undefined), 'canvas to refocus on already-active tab click');

    // Closing the rename row via Save refocuses the canvas.
    const renameRow = display.renameRowFor(winId)!;
    display.buttonInWindow(winId, 'Rename')!.fire('click');
    await until(async () => (renameRow.fields.visible === true ? true : undefined), 'rename row to open');
    const beforeSave = canvasFocusCount();
    display.inputInWindow(winId)!.value = 'renamed';
    display.buttonInWindow(winId, 'Save')!.fire('click');
    await until(async () => (
      renameRow.fields.visible === false && canvasFocusCount() > beforeSave ? true : undefined
    ), 'canvas to refocus after saving rename');

    // Closing the rename row via Cancel also refocuses the canvas.
    display.buttonInWindow(winId, 'Rename')!.fire('click');
    await until(async () => (renameRow.fields.visible === true ? true : undefined), 'rename row to reopen');
    const beforeCancel = canvasFocusCount();
    display.buttonInWindow(winId, 'Cancel')!.fire('click');
    await until(async () => (
      renameRow.fields.visible === false && canvasFocusCount() > beforeCancel ? true : undefined
    ), 'canvas to refocus after cancelling rename');
  } finally {
    await view.hide();
  }
});

test('Ctrl+PageUp and Ctrl+PageDown switch tabs with wrap-around, preserve canvas focus, and do not leak to PTY', async () => {
  const bus = new MessageBus();
  const display = await new Display().wire(bus);
  const consent = await new Consent().wire(bus);
  const clipboard = await new FakeClipboard().wire(bus);
  const view = new Harness(display, consent, clipboard);
  await view.init(bus, undefined);

  try {
    assert.equal(await view.show(), true, 'terminal window opens');
    const state1 = (await view.getState()) as any;
    const winId = state1.windowId as AbjectId;
    const tab1Id = state1.activeTabId as string;
    const session1 = state1.sessionId as AbjectId;
    const canvas = display.canvasFor(winId)!;
    const rootLayout = display.rootLayoutFor(winId)!;
    assert.ok(canvas && rootLayout, 'window has canvas and root layout');

    const canvasFocusCount = () => display.focusCalls.filter(
      c => c.windowId === winId && c.widgetId === canvas.id && c.parentChildId === rootLayout.id,
    ).length;

    // Put tab 1's PTY into cat -v so any leaked CSI escape sequence would be printed visibly.
    await consent.writeTo(session1, "printf 'CAT-READY-%s\\n' 1 && cat -v\n");
    await until(async () => ((await consent.screenText(session1)).includes('CAT-READY-1') ? true : undefined), 'tab 1 cat -v ready');

    // Single-tab no-op still keeps focus on canvas and does not leak to PTY.
    const beforeSingle = canvasFocusCount();
    await canvas.call(view.id, 'input', { type: 'keydown', key: 'PageUp', code: 'PageUp', modifiers: { ctrl: true } });
    await canvas.call(view.id, 'input', { type: 'keydown', key: 'PageDown', code: 'PageDown', modifiers: { ctrl: true } });
    assert.equal(((await view.getState(winId)) as any).activeTabId, tab1Id, 'single tab stays active on Ctrl+PageUp/PageDown');
    assert.ok(canvasFocusCount() >= beforeSingle + 2, 'single-tab Ctrl+PageUp/PageDown keeps canvas focused');

    // Open tabs 2 and 3; active tab is now tab 3.
    const opened2 = (await view.newTab(undefined, 'second', winId)) as any;
    assert.equal(opened2.success, true, 'second tab opens');
    const tab2Id = opened2.tabId as string;
    const session2 = ((await view.getState(winId)) as any).sessionId as AbjectId;
    await consent.writeTo(session2, "printf 'CAT-READY-%s\\n' 2 && cat -v\n");
    await until(async () => ((await consent.screenText(session2)).includes('CAT-READY-2') ? true : undefined), 'tab 2 cat -v ready');

    const opened3 = (await view.newTab(undefined, 'third', winId)) as any;
    assert.equal(opened3.success, true, 'third tab opens');
    const tab3Id = opened3.tabId as string;
    const session3 = ((await view.getState(winId)) as any).sessionId as AbjectId;
    await consent.writeTo(session3, "printf 'CAT-READY-%s\\n' 3 && cat -v\n");
    await until(async () => ((await consent.screenText(session3)).includes('CAT-READY-3') ? true : undefined), 'tab 3 cat -v ready');
    assert.equal(((await view.getState(winId)) as any).activeTabId, tab3Id, 'tab 3 starts active');

    // Ctrl+PageDown wraps from tab 3 -> tab 1.
    let beforeFocus = canvasFocusCount();
    await canvas.call(view.id, 'input', { type: 'keydown', key: 'PageDown', code: 'PageDown', modifiers: { ctrl: true } });
    assert.equal(((await view.getState(winId)) as any).activeTabId, tab1Id, 'Ctrl+PageDown wraps from last tab to first tab');
    assert.ok(canvasFocusCount() > beforeFocus, 'canvas stays focused after wrap-forward switch');

    // Ctrl+PageDown advances tab 1 -> tab 2.
    beforeFocus = canvasFocusCount();
    await canvas.call(view.id, 'input', { type: 'keydown', key: 'PageDown', code: 'PageDown', modifiers: { ctrl: true } });
    assert.equal(((await view.getState(winId)) as any).activeTabId, tab2Id, 'Ctrl+PageDown moves from tab 1 to tab 2');
    assert.ok(canvasFocusCount() > beforeFocus, 'canvas stays focused after next-tab switch');

    // Ctrl+PageUp moves back tab 2 -> tab 1.
    beforeFocus = canvasFocusCount();
    await canvas.call(view.id, 'input', { type: 'keydown', key: 'PageUp', code: 'PageUp', modifiers: { ctrl: true } });
    assert.equal(((await view.getState(winId)) as any).activeTabId, tab1Id, 'Ctrl+PageUp moves from tab 2 to tab 1');
    assert.ok(canvasFocusCount() > beforeFocus, 'canvas stays focused after prev-tab switch');

    // Ctrl+PageUp wraps from tab 1 -> tab 3.
    beforeFocus = canvasFocusCount();
    await canvas.call(view.id, 'input', { type: 'keydown', key: 'PageUp', code: 'PageUp', modifiers: { ctrl: true } });
    assert.equal(((await view.getState(winId)) as any).activeTabId, tab3Id, 'Ctrl+PageUp wraps from first tab to last tab');
    assert.ok(canvasFocusCount() > beforeFocus, 'canvas stays focused after wrap-backward switch');

    // Flush each tab's cat -v stream and verify no Ctrl+PageUp/PageDown CSI bytes leaked into any PTY.
    await consent.writeTo(session1, 'FLUSH-1\n');
    await consent.writeTo(session2, 'FLUSH-2\n');
    await consent.writeTo(session3, 'FLUSH-3\n');
    await until(async () => ((await consent.screenText(session1)).includes('FLUSH-1') ? true : undefined), 'tab 1 flush');
    await until(async () => ((await consent.screenText(session2)).includes('FLUSH-2') ? true : undefined), 'tab 2 flush');
    await until(async () => ((await consent.screenText(session3)).includes('FLUSH-3') ? true : undefined), 'tab 3 flush');

    for (const [label, session] of [['tab 1', session1], ['tab 2', session2], ['tab 3', session3]] as const) {
      const screen = await consent.screenText(session);
      assert.ok(!screen.includes('5;5~') && !screen.includes('6;5~'), `${label} PTY received no leaked Ctrl+PageUp/PageDown sequence`);
    }

    // Normal typing immediately reaches the newly active tab (tab 3).
    for (const [key, code] of [['O', 'KeyO'], ['K', 'KeyK'], ['Enter', 'Enter']] as const) {
      await canvas.call(view.id, 'input', { type: 'keydown', key, code, modifiers: {} });
    }
    await until(async () => ((await consent.screenText(session3)).includes('OK') ? true : undefined), 'active tab 3 receives normal keyboard input');

    // Unmatched modifier combinations do not switch tabs.
    await canvas.call(view.id, 'input', { type: 'keydown', key: 'PageUp', code: 'PageUp', modifiers: { ctrl: true, shift: true } });
    await canvas.call(view.id, 'input', { type: 'keydown', key: 'PageDown', code: 'PageDown', modifiers: {} });
    assert.equal(((await view.getState(winId)) as any).activeTabId, tab3Id, 'Ctrl+Shift+PageUp and plain PageDown do not switch tabs');
  } finally {
    await view.hide();
  }
});

test('clipboard image paste writes byte-identical temp file, delivers path to active PTY (including bracketed paste), avoids Clipboard.read fallback, and rejects invalid payloads', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const bus = new MessageBus();
  const display = await new Display().wire(bus);
  const consent = await new Consent().wire(bus);
  const clipboard = await new FakeClipboard().wire(bus);
  const view = new Harness(display, consent, clipboard);
  await view.init(bus, undefined);

  const createdFiles: string[] = [];
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=',
    'base64',
  );
  const pngDataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`;

  try {
    assert.equal(await view.show(), true, 'terminal window opens');
    const state1 = (await view.getState()) as any;
    const winId = state1.windowId as AbjectId;
    const session1 = state1.sessionId as AbjectId;
    const canvas = display.canvasFor(winId)!;
    assert.ok(canvas, 'window has canvas');

    clipboard.text = 'STALE-TEXT-CLIPBOARD-DO-NOT-PASTE';
    const readsBefore = clipboard.reads;

    // Tab 1: plain shell read captures the exact pasted file path.
    await consent.writeTo(session1, "printf 'IMG-READY-%s\\n' 1 && IFS= read -r P && printf 'GOT_IMG=%s<%s>\\n' 'OK' \"$P\"\n");
    await until(async () => ((await consent.screenText(session1)).includes('IMG-READY-1') ? true : undefined), 'tab 1 ready for image paste');

    await canvas.call(view.id, 'input', {
      type: 'paste',
      image: pngDataUrl,
      name: 'clip-shot.png',
      mimeType: 'image/png',
    });
    await canvas.call(view.id, 'input', { type: 'keydown', key: 'Enter', code: 'Enter', modifiers: {} });

    const tab1Path = await until(async () => {
      const joined = (await consent.screenText(session1)).split('\n').map(l => l.trimEnd()).join('');
      const m = joined.match(/GOT_IMG=OK<([^>]+)>/);
      return m ? m[1] : undefined;
    }, 'tab 1 PTY to receive pasted image path');
    createdFiles.push(tab1Path);

    assert.ok(path.isAbsolute(tab1Path), 'pasted image path delivered to PTY must be absolute');
    assert.ok(tab1Path.endsWith('.png'), 'pasted image temp file preserves png extension');
    assert.ok(fs.existsSync(tab1Path), 'pasted image temp file exists on disk');
    assert.deepEqual(fs.readFileSync(tab1Path), pngBytes, 'pasted image temp file is byte-identical to source PNG');
    assert.equal(clipboard.reads, readsBefore, 'image paste does not fall back to text-only Clipboard.read');
    assert.ok(!(await consent.screenText(session1)).includes('STALE-TEXT-CLIPBOARD-DO-NOT-PASTE'), 'stale text clipboard never reaches tab 1 PTY');

    // Tab 2: enable bracketed paste mode (as tmux / Claude / Codex / Antigravity do) and verify path delivery.
    const opened2 = (await view.newTab(undefined, 'tmux-tab', winId)) as any;
    assert.equal(opened2.success, true, 'second tab opens');
    const session2 = ((await view.getState(winId)) as any).sessionId as AbjectId;
    await consent.writeTo(session2, "printf '\\033[?2004hBP-READY-%s\\n' 2 && cat -v\n");
    await until(async () => ((await consent.screenText(session2)).includes('BP-READY-2') ? true : undefined), 'tab 2 bracketed paste ready');

    await canvas.call(view.id, 'input', {
      type: 'paste',
      image: pngDataUrl,
      name: 'tmux-shot.png',
      mimeType: 'image/png',
    });
    await canvas.call(view.id, 'input', { type: 'keydown', key: 'Enter', code: 'Enter', modifiers: {} });

    const tab2Path = await until(async () => {
      const joined = (await consent.screenText(session2)).split('\n').map(l => l.trimEnd()).join('');
      const m = joined.match(/\^\[\[200~([^^\s]+?\.png)\^\[\[201~/);
      return m ? m[1] : undefined;
    }, 'tab 2 PTY to receive bracketed pasted image path');
    createdFiles.push(tab2Path);

    assert.ok(path.isAbsolute(tab2Path), 'bracketed pasted image path must be absolute');
    assert.notEqual(tab2Path, tab1Path, 'each image paste creates a distinct temp file');
    assert.deepEqual(fs.readFileSync(tab2Path), pngBytes, 'tab 2 pasted image temp file is byte-identical to source PNG');
    assert.ok(!(await consent.screenText(session1)).includes(tab2Path), 'tab 1 never receives image paste meant for active tab 2');

    // DbC rejections for invalid image payloads must fail cleanly and never fall back to Clipboard.read.
    await assert.rejects(
      () => canvas.call(view.id, 'input', { type: 'paste', image: '', mimeType: 'image/png' }),
      /non-empty|data:image/i,
      'empty image payload is rejected by contract',
    );
    await assert.rejects(
      () => canvas.call(view.id, 'input', { type: 'paste', image: 'data:text/plain;base64,aGVsbG8=', mimeType: 'text/plain' }),
      /data:image/i,
      'non-image data URL is rejected by contract',
    );
    await assert.rejects(
      () => canvas.call(view.id, 'input', { type: 'paste', image: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', name: 'vector.svg', mimeType: 'image/svg+xml' }),
      /unsupported|mime|svg|image/i,
      'disallowed image/svg+xml MIME type is rejected by TerminalSession contract',
    );
    assert.equal(clipboard.reads, readsBefore, 'rejected image payloads never fall back to text-only Clipboard.read');
  } finally {
    for (const filePath of createdFiles) {
      fs.rmSync(filePath, { force: true });
    }
    await view.hide();
  }
});
