/**
 * The `abject` command's conversation views: the tabbed full-screen TUI
 * (prefix-chord navigation, Ctrl+A by default, see ABJECT_PREFIX) and a line-oriented REPL for dumb
 * terminals and pipes. Both talk to a backend through the CLI gateway, on the
 * desktop and the headless editions alike.
 *
 * Questions to the person (permission prompts, confirmations) arrive here
 * from DialogBroker: each takes over the input line in turn, `/questions`
 * lists every open one, and they wait for an answer as long as it takes.
 */

import * as readline from 'node:readline';
import {
  AbjectClient, PushedEvent, WorkspaceRow, ConversationRow, MessageEvent, DialogInfo, GoalTask,
  SnapshotEntry, SnapshotRestoreResult, SnapshotDiffResult,
} from './client.js';
import { Screen, parseKeys, Key, Line, LineColor, TabInfo } from './tui.js';
import { renderMarkdown, stripAnsi } from './markdown.js';
import { extractImages, renderImage } from './image.js';
import {
  SETTINGS_HELP, SettingsSnapshot, SettingsSectionSchema, SettingField, ResolvedPath,
  buildUpdate, editText, formatValue, isSettingsCommand, loadSettings, readField, resolvePath,
  runSettingsCommand, settingsErrorText,
} from './settings.js';
import { makeCredentialProvider } from './connect.js';
import { saveToken } from './config.js';
import type { BackendTarget } from './locate.js';
// Shared with the windowed surfaces so the terminal and the desktop cannot
// drift into disagreeing about the shape of one round.
import { orderTopologically, blockedOn, indexById } from '../src/core/task-graph.js';

function helpLines(p: string): string[] {
  const P = `C-${p}`;
  return [
    'commands:',
    '  /new [title]      new chat in this tab\'s workspace (opens a tab)',
    '  /private [title]  new private chat: nothing in it is learned, its goals are deleted when done',
    '  /open             pick a workspace and chat to open in a new tab',
    '  /tabs             list open tabs',
    `  /tab N|next|prev  switch tab        (also ${P} 1..9, ${P} n/p, ${P} arrows)`,
    `  /close            close this tab    (also ${P} x; chat keeps running)`,
    '  /rename <title>   rename this conversation',
    '  /delete           delete this conversation and close the tab',
    '  /history          re-fetch this conversation\'s transcript',
    '  /stop /pause /resume   control the running goal',
    '  /mode [name]      show this chat\'s permission mode, or set it:',
    '                    plan, manual, accept-edits, auto, unattended (up to its ceiling)',
    '  /ws               list workspaces',
    '  /ws <n|name>      set the active workspace (what the desktop shows)',
    '  /ws new <name>    create a workspace',
    '  /undo             restore the latest workspace snapshot',
    '  /undo list [proj] list workspace snapshots',
    '  /undo diff <id> [proj]  show diffstat and diff for a snapshot',
    '  /undo <id> [proj] restore a specific workspace snapshot',
    `  /quit             exit             (also ${P} d, or double Ctrl+C)`,
    `anything else is sent to the active chat. ${P} c opens the chat picker,`,
    `${P} ${P} jumps to line start. Set ABJECT_PREFIX=ctrl+x (etc.) to change the prefix.`,
    'desktop dialogs appear here too: y/n or Enter/Esc answers them, and prompts',
    'type into the input line. Toasts show briefly in the top bar.',
    ...SETTINGS_HELP,
  ];
}

export type UndoCommand =
  | { kind: 'restore'; snapshotId?: string; project?: string }
  | { kind: 'list'; project?: string }
  | { kind: 'diff'; snapshotId: string; project?: string }
  | { kind: 'error'; message: string };

export type UndoClient = Pick<
  AbjectClient,
  'listWorkspaceSnapshots' | 'undoWorkspaceSnapshot' | 'diffWorkspaceSnapshot'
>;

/** Parse arguments after `/undo` into a structured command. */
export function parseUndoArgs(rawArgs: string[]): UndoCommand {
  const args = rawArgs.map(a => a.trim()).filter(Boolean);
  if (args.length === 0) return { kind: 'restore' };
  if (args[0] === 'list') {
    const project = args.slice(1).join(' ').trim() || undefined;
    return project ? { kind: 'list', project } : { kind: 'list' };
  }
  if (args[0] === 'diff') {
    if (!args[1]) return { kind: 'error', message: 'usage: /undo diff <id> [project]' };
    const project = args.slice(2).join(' ').trim() || undefined;
    return project
      ? { kind: 'diff', snapshotId: args[1], project }
      : { kind: 'diff', snapshotId: args[1] };
  }
  const project = args.slice(1).join(' ').trim() || undefined;
  return project
    ? { kind: 'restore', snapshotId: args[0], project }
    : { kind: 'restore', snapshotId: args[0] };
}

function formatSnapshotTime(createdAt: number): string {
  const d = new Date(createdAt);
  return Number.isNaN(d.getTime()) ? String(createdAt) : d.toISOString().replace('T', ' ').slice(0, 19);
}

export function formatSnapshotList(entries: SnapshotEntry[]): Line[] {
  if (entries.length === 0) return [{ text: 'no snapshots found', color: 'dim' }];
  return [
    { text: 'workspace snapshots:', color: 'bold' },
    ...entries.map((e, i) => {
      const filesLabel = e.changedFiles === 1 ? 'file' : 'files';
      const proj = e.projectName ? `  (${e.projectName})` : '';
      const note = e.note ? `  ${e.note}` : '';
      return {
        text: `  ${i + 1}. ${e.id}  ${formatSnapshotTime(e.createdAt)}  [${e.kind}]  ${e.changedFiles} ${filesLabel}${proj}${note}`,
        color: 'normal' as LineColor,
      };
    }),
  ];
}

export function formatUndoRestore(result: SnapshotRestoreResult): Line[] {
  const lines: Line[] = [
    {
      text: `restored snapshot ${result.restoredId} (${result.restoredFiles} restored, ${result.removedFiles} removed)`,
      color: 'green',
    },
  ];
  if (result.preUndoSnapshotId) {
    lines.push({
      text: `safety snapshot saved: ${result.preUndoSnapshotId} (run /undo ${result.preUndoSnapshotId} to reverse)`,
      color: 'dim',
    });
  }
  return lines;
}

export function formatSnapshotDiff(result: SnapshotDiffResult): Line[] {
  const lines: Line[] = [{ text: `diff for snapshot ${result.snapshotId}:`, color: 'bold' }];
  if (result.stat.trim()) {
    for (const l of result.stat.trimEnd().split('\n')) {
      lines.push({ text: l, color: 'dim' });
    }
  }
  if (result.diff.trim()) {
    for (const l of result.diff.trimEnd().split('\n')) {
      const color: LineColor =
        l.startsWith('+++') || l.startsWith('---') ? 'bold' :
        l.startsWith('@@') ? 'cyan' :
        l.startsWith('+') ? 'green' :
        l.startsWith('-') ? 'red' : 'normal';
      lines.push({ text: l, color });
    }
  } else if (!result.stat.trim()) {
    lines.push({ text: '(no differences)', color: 'dim' });
  }
  return lines;
}

export async function runUndoCommand(
  client: UndoClient,
  workspaceId: string,
  args: string[],
): Promise<Line[]> {
  const parsed = parseUndoArgs(args);
  switch (parsed.kind) {
    case 'error':
      return [{ text: parsed.message, color: 'yellow' }];
    case 'list': {
      const entries = await client.listWorkspaceSnapshots(
        workspaceId,
        parsed.project ? { project: parsed.project } : undefined,
      );
      return formatSnapshotList(entries);
    }
    case 'diff': {
      const diff = await client.diffWorkspaceSnapshot(workspaceId, parsed.snapshotId, parsed.project);
      return formatSnapshotDiff(diff);
    }
    case 'restore': {
      const opts = (parsed.snapshotId || parsed.project)
        ? {
          ...(parsed.snapshotId ? { snapshotId: parsed.snapshotId } : {}),
          ...(parsed.project ? { project: parsed.project } : {}),
        }
        : undefined;
      const res = await client.undoWorkspaceSnapshot(workspaceId, opts);
      return formatUndoRestore(res);
    }
  }
}

/** Parse ABJECT_PREFIX ("ctrl+a", "C-x", "^b") down to its letter; default 'a'. */
/** How listings mark a private conversation (the tab bar uses PRIVATE_TAB_MARK). */
const PRIVATE_MARK = ' [private]';
const PRIVATE_TAB_MARK = '[p] ';

function parsePrefixKey(spec?: string): string {
  const m = /(?:ctrl\+|c-|\^)?([a-z])$/i.exec((spec ?? '').trim());
  const ch = m ? m[1].toLowerCase() : 'a';
  return ch === 'c' ? 'a' : ch; // Ctrl+C is reserved for quit
}

// ── Shared formatting ──────────────────────────────────────────────────

/** Cells available for inline image art, leaving room for the indent. */
function artWidth(): number {
  return Math.max(16, Math.min((process.stdout.columns || 80) - 4, 76));
}

function formatMessage(role: string, sender: string, text: string, markdown = false, art = true, choices?: string[], card?: string): Line[] {
  const color: LineColor =
    role === 'user' ? 'cyan' :
    role === 'error' ? 'red' :
    role === 'system' ? 'dim' : 'normal';
  const prefix = `${sender || role}: `;
  // Data-URI images become an inline "⧉ name" marker plus ANSI art below;
  // the base64 itself never reaches the transcript.
  const { text: stripped, images } = extractImages(text);
  const lines: Line[] = markdown
    ? renderMarkdown(stripped).map((line, i) => ({
        text: (i === 0 ? prefix : '  ') + line.text,
        color: line.dim ? 'dim' : color,
      }))
    : stripped.split('\n').map((line, i) => ({
        text: i === 0 ? prefix + line : '  ' + line,
        color,
      }));
  for (const image of images) {
    const rendered = art ? renderImage(image, artWidth(), 40) : null;
    if (rendered) {
      lines.push(...rendered.map(row => ({ text: '  ' + row, color: 'normal' as LineColor })));
    }
  }
  if (card) {
    // A card, as text: a ruled block under the message.
    lines.push({ text: '  ┌─', color: 'dim' });
    for (const line of card.split('\n')) lines.push({ text: `  │ ${line}`, color: 'normal' });
    lines.push({ text: '  └─', color: 'dim' });
  }
  if (choices && choices.length > 0) {
    lines.push({ text: `  Answer with: ${choices.join(' · ')} (or type your own)`, color: 'yellow' });
  }
  return lines;
}

/** Agents write markdown; user/system/error text renders literally. */
function isMarkdownMessage(role: string, markdownFlag?: unknown): boolean {
  return role === 'assistant' || markdownFlag === true;
}

function formatGoal(data: Record<string, unknown>): { line: Line | null; busy: boolean | null } {
  const aspect = String(data.aspect ?? '');
  const clip = (v: unknown, n = 200) => String(v ?? '').replace(/\s+/g, ' ').slice(0, n);
  switch (aspect) {
    case 'goalCreated':
      return { line: { text: `· goal started: ${clip(data.title, 120)}`, color: 'dim' }, busy: true };
    case 'goalUpdated': {
      const message = clip(data.message, 160);
      return { line: message ? { text: `· ${message}`, color: 'dim' } : null, busy: true };
    }
    case 'scrumPlanned':
      return { line: { text: '· plan ready, working…', color: 'dim' }, busy: true };
    case 'goalCompleted':
      return { line: { text: '· goal completed', color: 'green' }, busy: false };
    case 'goalFailed':
      return { line: { text: `· goal failed: ${clip(data.error, 160)}`, color: 'red' }, busy: false };
    case 'goalPaused':
      return { line: { text: '· goal paused', color: 'yellow' }, busy: null };
    case 'goalResumed':
      return { line: { text: '· goal resumed', color: 'dim' }, busy: true };
    case 'goalClarificationRequested':
      return { line: { text: `? ${clip(data.question, 500)} (type to answer)`, color: 'yellow' }, busy: null };
    default:
      return { line: null, busy: null };
  }
}

// ── Tabbed TUI ─────────────────────────────────────────────────────────

interface Tab {
  workspaceId: string;
  wsName: string;
  conversationId: string;
  title: string;
  lines: Line[];
  scroll: number;
  unread: boolean;
  busy: boolean;
  /** A private conversation (marked in the tab bar and listings). */
  private?: boolean;
  /**
   * The running goal's live panel — the terminal counterpart of the visual
   * chat's goal tree. Rendered under the transcript while a goal runs:
   * title, task list with statuses, and a mutating activity line. Durable
   * milestones (goal started/completed/failed) go into `lines`; everything
   * else only mutates this.
   */
  goal?: {
    goalId: string;
    title: string;
    description?: string;
    activity?: string;
    tasks: GoalTask[];
    refreshTimer?: ReturnType<typeof setTimeout>;
  };
}

/** One line of the settings view: a section heading, or a field that can be edited. */
type SettingsRow =
  | { kind: 'heading'; text: string }
  | { kind: 'field'; scope: 'global' | 'workspace'; section: SettingsSectionSchema; field: SettingField; value: unknown };

type Mode =
  | { kind: 'normal' }
  | { kind: 'pickWorkspace'; items: WorkspaceRow[] }
  | { kind: 'pickChat'; ws: WorkspaceRow; items: ConversationRow[] }
  | {
    kind: 'settings';
    snap: SettingsSnapshot;
    rows: SettingsRow[];
    /** Index into rows of the selected field. */
    selected: number;
    /** Set while the input line edits the selected field. */
    editing: boolean;
    /** The last save's outcome, shown under the list. */
    message?: Line;
  };

const MAX_TAB_LINES = 2000;

class TuiApp {
  private client: AbjectClient;
  private screen = new Screen();
  private tabs: Tab[] = [];
  private active = 0;
  private mode: Mode = { kind: 'normal' };
  private input = '';
  private cursor = 0;
  private status = '';
  private ctrlCArmed = false;
  /** False between a dropped link and a successful reconnect. */
  private connected = true;
  /** Guards against rival reconnect loops from repeated disconnect events. */
  private reconnecting = false;
  private quitting = false;
  private url: string;
  private wsNames = new Map<string, string>();
  private pendingOpens = new Set<string>();
  private prefixKey = parsePrefixKey(process.env.ABJECT_PREFIX ?? process.env.COMMUNE_PREFIX);
  private prefixArmed = false;
  private prefixTimer?: ReturnType<typeof setTimeout>;
  private dialogQueue: DialogInfo[] = [];
  private stashedInput?: { input: string; cursor: number };
  private toastQueue: string[] = [];
  private currentToast?: string;
  private toastTimer?: ReturnType<typeof setTimeout>;

  /** Printed after the screen is restored, on the way out. */
  private readonly farewell?: string;

  constructor(target: BackendTarget, opts: { farewell?: string } = {}) {
    this.url = target.url;
    this.farewell = opts.farewell;
    this.client = new AbjectClient({
      url: target.url,
      getCredentials: makeCredentialProvider(target),
      onToken: (token) => saveToken(target.url, token),
      onEvent: (event) => this.handleEvent(event),
      onClose: (reason) => this.handleDisconnect(reason),
    });
  }

  async run(): Promise<void> {
    await this.client.connect();

    // Mirror the desktop: one tab per chat whose window is currently open,
    // across every workspace (active workspace's tabs first). If nothing is
    // open anywhere, fall back to the most recent chat in the active
    // workspace, or create one.
    const workspaces = await this.workspaces();
    if (workspaces.length === 0) throw new Error('No workspaces available');
    const active = workspaces.find(w => w.active) ?? workspaces[0];
    const ordered = [active, ...workspaces.filter(w => w !== active)];
    for (const ws of ordered) {
      const chats = await this.client.listChats(ws.id).catch(() => []);
      for (const chat of chats.filter(c => c.open)) {
        await this.openTab(ws, chat.conversationId).catch(() => { /* skip broken chat */ });
      }
    }
    if (this.tabs.length === 0) {
      const chats = await this.client.listChats(active.id);
      if (chats.length > 0) await this.openTab(active, chats[0].conversationId);
      else await this.openTab(active);
    }
    this.active = 0;
    await this.replayDialogs();

    this.screen.enter();
    process.stdin.on('data', (buf: Buffer) => {
      for (const key of parseKeys(buf)) this.handleKey(key);
    });
    process.stdout.on('resize', () => this.render());
    this.render();
    await new Promise(() => { /* runs until quit() calls process.exit */ });
  }

  private quit(): void {
    this.quitting = true;
    this.screen.exit();
    this.client.close();
    if (this.farewell) process.stdout.write(`${this.farewell}\n`);
    process.exit(0);
  }

  /**
   * Questions that opened before this terminal connected (or while it was
   * away) are still waiting: queue them so they are answered here.
   */
  private async replayDialogs(): Promise<void> {
    try {
      const open = await this.client.listDialogs();
      for (const dialog of open) {
        if (this.dialogQueue.some(d => d.dialogId === dialog.dialogId)) continue;
        this.dialogQueue.push(dialog);
      }
      if (this.dialogQueue.length > 0) this.activateDialog();
    } catch { /* an older backend without the op */ }
  }

  // ── Tabs ─────────────────────────────────────────────────────────────

  private tab(): Tab | undefined {
    return this.tabs[this.active];
  }

  private hasTab(workspaceId: string, conversationId: string): boolean {
    return this.tabs.some(t => t.workspaceId === workspaceId && t.conversationId === conversationId);
  }

  /** listWorkspaces that also refreshes the id -> name map used for tab labels. */
  private async workspaces(): Promise<WorkspaceRow[]> {
    const list = await this.client.listWorkspaces();
    for (const w of list) this.wsNames.set(w.id, w.name);
    return list;
  }

  private async openTab(
    ws: WorkspaceRow | { id: string; name: string },
    conversationId?: string,
    title?: string,
    opts: { focus?: boolean; private?: boolean } = {},
  ): Promise<void> {
    const focus = opts.focus !== false;
    // Guard against a concurrent open of the same conversation (e.g. our own
    // /new racing the conversationOpened event it triggers).
    let key = conversationId ? `${ws.id}:${conversationId}` : undefined;
    if (key) {
      if (this.pendingOpens.has(key)) return;
      this.pendingOpens.add(key);
    }
    try {
      const opened = conversationId
        ? await this.client.openChat(ws.id, conversationId)
        : await this.client.newChat(ws.id, title, { private: opts.private === true });
      if (!key) {
        key = `${ws.id}:${opened.conversationId}`;
        this.pendingOpens.add(key);
      }

      const existing = this.tabs.findIndex(
        t => t.workspaceId === ws.id && t.conversationId === opened.conversationId);
      if (existing >= 0) {
        if (focus) this.active = existing;
        this.render();
        return;
      }

      const chats = await this.client.listChats(ws.id);
      const row = chats.find(c => c.conversationId === opened.conversationId);
      const tab: Tab = {
        workspaceId: ws.id,
        wsName: ws.name,
        conversationId: opened.conversationId,
        title: row?.title ?? title ?? 'chat',
        lines: [],
        scroll: 0,
        unread: !focus,
        busy: false,
        ...(row?.private || (!conversationId && opts.private) ? { private: true } : {}),
      };
      await this.loadHistory(tab);
      this.tabs.push(tab);
      if (focus) this.active = this.tabs.length - 1;
      this.render();
    } finally {
      if (key) this.pendingOpens.delete(key);
    }
  }

  private async loadHistory(tab: Tab): Promise<void> {
    tab.lines = [];
    try {
      const history = await this.client.history(tab.workspaceId, tab.conversationId);
      for (const entry of history) {
        tab.lines.push(...formatMessage(entry.error ? 'error' : entry.role, entry.sender ?? entry.role, entry.content,
          isMarkdownMessage(entry.role), true, entry.answered ? undefined : entry.choices, entry.card?.text));
      }
      if (history.length > 0) {
        tab.lines.push({ text: '── live ──', color: 'dim' });
      }
    } catch (err) {
      tab.lines.push({ text: `failed to load history: ${String(err)}`, color: 'red' });
    }
  }

  private closeTab(index: number): void {
    const tab = this.tabs[index];
    if (!tab) return;
    this.clearGoal(tab);
    void this.client.closeChat(tab.workspaceId, tab.conversationId).catch(() => { /* best effort */ });
    this.tabs.splice(index, 1);
    if (this.tabs.length === 0) {
      void this.startPicker();
      return;
    }
    if (this.active >= this.tabs.length) this.active = this.tabs.length - 1;
    this.render();
  }

  private appendTo(tab: Tab, lines: Line[]): void {
    tab.lines.push(...lines);
    if (tab.lines.length > MAX_TAB_LINES) {
      tab.lines.splice(0, tab.lines.length - MAX_TAB_LINES);
    }
    if (tab !== this.tab()) tab.unread = true;
  }

  private note(text: string, color: LineColor = 'dim'): void {
    const tab = this.tab();
    if (tab) this.appendTo(tab, [{ text, color }]);
    this.render();
  }

  // ── Events from the server ───────────────────────────────────────────

  private handleEvent(event: PushedEvent): void {
    if (this.quitting) return;
    if (event.event === 'settingsChanged') {
      if (this.mode.kind === 'settings' && !this.mode.editing) void this.reloadSettings();
      return;
    }
    switch (event.event) {
      case 'message': {
        const data = event.data as unknown as MessageEvent;
        const tab = this.tabs.find(
          t => t.workspaceId === event.workspaceId && t.conversationId === event.conversationId);
        if (!tab) return;
        this.appendTo(tab, formatMessage(data.role, data.sender, data.text,
          isMarkdownMessage(data.role, data.markdown), true, data.choices, data.card?.text));
        break;
      }
      case 'goalProgress': {
        const data = event.data;
        const aspect = String(data.aspect ?? '');
        const goalId = String(data.goalId ?? '');
        const clip = (v: unknown, n: number) => String(v ?? '').replace(/\s+/g, ' ').slice(0, n);
        for (const tab of this.tabs) {
          if (tab.workspaceId !== event.workspaceId) continue;
          switch (aspect) {
            case 'goalCreated':
              // Sub-goals (parentId set) stay inside the root goal's panel.
              if (data.parentId || (tab.goal && tab.goal.goalId !== goalId)) break;
              this.appendTo(tab, [{ text: `· goal started: ${clip(data.title, 120)}`, color: 'dim' }]);
              tab.goal = {
                goalId,
                title: clip(data.title, 120),
                description: clip(data.description, 600) || undefined,
                activity: 'planning…',
                tasks: [],
              };
              tab.busy = true;
              this.scheduleGoalRefresh(tab);
              break;
            case 'goalUpdated': {
              if (!tab.goal || tab.goal.goalId !== goalId) break;
              const message = clip(data.message, 160);
              const agent = typeof data.agentName === 'string' && data.agentName ? `[${data.agentName}] ` : '';
              if (message) tab.goal.activity = agent + message;
              tab.busy = true;
              break;
            }
            case 'scrumPlanned':
            case 'taskCompleted':
            case 'taskPermanentlyFailed':
            case 'taskUnblocked':
              if (!tab.goal || tab.goal.goalId !== goalId) break;
              tab.busy = true;
              this.scheduleGoalRefresh(tab);
              break;
            case 'goalCompleted':
              if (tab.goal && tab.goal.goalId !== goalId) break;
              this.appendTo(tab, [{ text: '· goal completed', color: 'green' }]);
              this.clearGoal(tab);
              break;
            case 'goalFailed':
              if (tab.goal && tab.goal.goalId !== goalId) break;
              this.appendTo(tab, [{ text: `· goal failed: ${clip(data.error, 160)}`, color: 'red' }]);
              this.clearGoal(tab);
              break;
            case 'goalPaused':
              if (tab.goal) tab.goal.activity = 'paused — type to interject, /resume to continue';
              break;
            case 'goalResumed':
              if (tab.goal) tab.goal.activity = 'working…';
              tab.busy = true;
              break;
            case 'goalInterjection':
              // A note (ours or the GUI's) reached the goal — acknowledge.
              if (tab.goal && tab.goal.goalId === goalId) {
                tab.goal.activity = 'note queued — the scrum master will weigh it';
              }
              break;
            case 'goalClarificationRequested':
              if (tab.goal && tab.goal.goalId !== goalId) break;
              this.appendTo(tab, [{ text: `? ${clip(data.question, 500)}`, color: 'yellow' }]);
              if (tab.goal) tab.goal.activity = 'waiting for your answer — type to reply';
              break;
          }
        }
        break;
      }
      case 'titleChanged':
      case 'conversationRenamed': {
        const { conversationId, title } = event.data as { conversationId: string; title: string };
        for (const tab of this.tabs) {
          if (tab.workspaceId === event.workspaceId && tab.conversationId === conversationId) {
            tab.title = title;
          }
        }
        break;
      }
      case 'conversationDeleted': {
        const { conversationId } = event.data as { conversationId: string };
        const index = this.tabs.findIndex(
          t => t.workspaceId === event.workspaceId && t.conversationId === conversationId);
        if (index >= 0) {
          this.appendTo(this.tabs[index], [{ text: 'conversation was deleted', color: 'red' }]);
        }
        break;
      }
      case 'toast': {
        const { message, level } = event.data as { message: string; level: string };
        const wsName = this.wsNames.get(event.workspaceId);
        const mark = level === 'error' ? 'x' : level === 'warn' ? '!' : '*';
        this.pushToast(`${mark} ${wsName ? `[${wsName}] ` : ''}${message}`);
        break;
      }
      case 'dialog': {
        this.dialogQueue.push(event.data as unknown as DialogInfo);
        if (this.dialogQueue.length === 1) this.activateDialog();
        break;
      }
      case 'dialogClosed': {
        const { dialogId } = event.data as { dialogId: string };
        const index = this.dialogQueue.findIndex(d => d.dialogId === dialogId);
        if (index === -1) break; // already answered here
        this.dialogQueue.splice(index, 1);
        if (index === 0) {
          this.pushToast('* dialog was answered elsewhere');
          this.deactivateDialog();
        }
        break;
      }
      case 'conversationOpened': {
        // A chat window opened somewhere (desktop or another terminal) —
        // mirror it as a background tab. The short delay lets an open we
        // initiated ourselves win the race and register its tab first.
        const { conversationId, title } = event.data as { conversationId: string; title: string };
        const key = `${event.workspaceId}:${conversationId}`;
        setTimeout(() => {
          if (this.quitting) return;
          if (this.hasTab(event.workspaceId, conversationId) || this.pendingOpens.has(key)) return;
          const name = this.wsNames.get(event.workspaceId) ?? event.workspaceId.slice(0, 8);
          void this.openTab({ id: event.workspaceId, name }, conversationId, title, { focus: false })
            .catch(() => { /* chat may have closed again already */ });
        }, 500);
        break;
      }
      default:
        return;
    }
    this.render();
  }

  private handleDisconnect(reason: string): void {
    if (this.quitting) return;
    this.connected = false;
    this.setStatus('reconnecting… (Ctrl+C quits)');
    // One loop at a time: a second disconnect while reconnecting would
    // otherwise start a rival loop, doubling the status churn and racing
    // the first one's openChat replay.
    if (this.reconnecting) return;
    void this.reconnectLoop();
  }

  private async reconnectLoop(): Promise<void> {
    this.reconnecting = true;
    let delay = 1000;
    try {
      for (;;) {
        await new Promise(r => setTimeout(r, delay));
        delay = Math.min(delay * 2, 15000);
        if (this.quitting) return;
        try {
          await this.client.connect();
          for (const tab of this.tabs) {
            try { await this.client.openChat(tab.workspaceId, tab.conversationId); } catch { /* retried on send */ }
          }
          await this.replayDialogs();
          this.connected = true;
          this.setStatus('');
          this.note('reconnected', 'green');
          return;
        } catch {
          this.setStatus('reconnecting… (Ctrl+C quits)');
        }
      }
    } finally {
      this.reconnecting = false;
    }
  }

  /**
   * Write the status line, except when a transient prompt owns it.
   * Background writers (the reconnect loop above all) would otherwise erase
   * "Ctrl+C again to quit" the instant it appears, leaving the user pressing
   * a key that looks like it does nothing.
   */
  private setStatus(text: string): void {
    if (this.ctrlCArmed || this.prefixArmed) return;
    this.status = text;
    this.render();
  }

  // ── Goal panel ───────────────────────────────────────────────────────

  private clearGoal(tab: Tab): void {
    if (tab.goal?.refreshTimer) clearTimeout(tab.goal.refreshTimer);
    tab.goal = undefined;
    tab.busy = false;
  }

  /** Debounced fetch of the goal's task list (events just mark it stale). */
  private scheduleGoalRefresh(tab: Tab): void {
    const goal = tab.goal;
    if (!goal || goal.refreshTimer) return;
    goal.refreshTimer = setTimeout(() => {
      goal.refreshTimer = undefined;
      void this.client.goalStatus(tab.workspaceId, goal.goalId).then((status) => {
        if (!status || tab.goal !== goal) return;
        goal.title = status.title || goal.title;
        if (status.description) goal.description = status.description.replace(/\s+/g, ' ').slice(0, 600);
        goal.tasks = status.tasks;
        this.render();
      }).catch(() => { /* goal may be gone */ });
    }, 1000);
  }

  private goalPanelLines(tab: Tab): Line[] {
    const goal = tab.goal;
    if (!goal) return [];
    const lines: Line[] = [{ text: `▶ ${goal.title}`, color: 'yellow' }];
    if (goal.description && goal.description !== goal.title) {
      lines.push({ text: `   ⓘ ${goal.description}`, color: 'dim' });
    }
    // Dependencies before dependents, and the same blocked-on annotation the
    // windowed surfaces show. Shared with them via task-graph so the terminal
    // and the desktop cannot drift into disagreeing about one round.
    const ordered = orderTopologically(goal.tasks);
    const byId = indexById(goal.tasks);
    const label = (id: string): string => {
      const dep = byId.get(id);
      if (!dep) return id.slice(0, 8);
      const text = dep.description.replace(/\s+/g, ' ').trim();
      return text.length > 28 ? `${text.slice(0, 28)}…` : text || id.slice(0, 8);
    };

    for (const task of ordered) {
      const description = task.description.replace(/\s+/g, ' ').slice(0, 140);
      const agent = task.agentName ? `  [${task.agentName}]` : '';
      const waiting = task.status === 'pending' ? blockedOn(task, byId) : [];
      switch (task.status) {
        case 'done':
          lines.push({ text: `   ✓ ${description}`, color: 'dim' });
          break;
        case 'failed':
        case 'permanently_failed':
          lines.push({ text: `   ✗ ${description}`, color: 'red' });
          break;
        case 'pending':
          // Waiting on work reads differently from waiting on a free slot, and
          // only the first has a reason worth naming.
          if (waiting.length > 0) {
            lines.push({
              text: `   ◷ ${description}${agent} — waiting on ${waiting.map(label).join(', ')}`,
              color: 'dim',
            });
          } else {
            lines.push({ text: `   ○ ${description}${agent}`, color: 'dim' });
          }
          break;
        default: // claimed / in progress
          lines.push({ text: `   ▸ ${description}${agent}`, color: 'normal' });
          break;
      }
    }
    if (goal.activity) lines.push({ text: ` · ${goal.activity}`, color: 'dim' });
    return lines;
  }

  // ── Toasts ───────────────────────────────────────────────────────────

  private pushToast(text: string): void {
    this.toastQueue.push(text);
    if (!this.currentToast) this.advanceToast();
    else this.render();
  }

  private advanceToast(): void {
    if (this.toastTimer) { clearTimeout(this.toastTimer); this.toastTimer = undefined; }
    this.currentToast = this.toastQueue.shift();
    if (this.currentToast) {
      this.toastTimer = setTimeout(() => this.advanceToast(), 5000);
    }
    this.render();
  }

  // ── Dialogs ──────────────────────────────────────────────────────────

  /** The head of the dialog queue takes over the message area and input line. */
  private activateDialog(): void {
    const dialog = this.dialogQueue[0];
    if (!dialog) return;
    if (!this.stashedInput) this.stashedInput = { input: this.input, cursor: this.cursor };
    this.input = dialog.kind === 'prompt' ? (dialog.defaultValue ?? '') : '';
    this.cursor = this.input.length;
    this.render();
  }

  private deactivateDialog(): void {
    if (this.dialogQueue.length > 0) {
      this.activateDialog();
      return;
    }
    if (this.stashedInput) {
      this.input = this.stashedInput.input;
      this.cursor = this.stashedInput.cursor;
      this.stashedInput = undefined;
    }
    this.render();
  }

  private dialogLines(): Line[] {
    const dialog = this.dialogQueue[0]!;
    const lines: Line[] = [
      { text: `── ${dialog.title} ──`, color: dialog.destructive ? 'red' : 'yellow' },
      ...dialog.message.split('\n').map(t => ({ text: t, color: 'normal' as LineColor })),
    ];
    if (dialog.askedBy && dialog.topic !== 'permission') {
      lines.push({ text: `asked by ${dialog.askedBy}`, color: 'dim' });
    }
    if (dialog.summary) {
      lines.push({ text: '', color: 'normal' });
      lines.push({ text: dialog.summary, color: 'normal' });
      lines.push({ text: 'Explained by AI, which can be wrong. The exact command:', color: 'dim' });
    }
    if (dialog.resource) {
      lines.push({ text: `  ${dialog.resource}`, color: 'yellow' });
    }
    for (const detail of dialog.detail ?? []) {
      lines.push({ text: `  ${detail}`, color: 'dim' });
    }
    if (dialog.card?.text) {
      lines.push({ text: '  ┌─', color: 'dim' });
      for (const line of dialog.card.text.split('\n')) lines.push({ text: `  │ ${line}`, color: 'normal' });
      lines.push({ text: '  └─', color: 'dim' });
    }
    lines.push({ text: '', color: 'normal' });
    if (dialog.kind === 'options' && dialog.options) {
      let group: string | undefined;
      dialog.options.forEach((option, i) => {
        if (option.group && option.group !== group) {
          group = option.group;
          lines.push({ text: ` ${group}`, color: 'dim' });
        }
        const color: LineColor = option.tone === 'bad' ? 'red' : option.tone === 'good' ? 'green' : 'normal';
        lines.push({ text: `   [${i + 1}] ${option.label}`, color });
      });
      lines.push({ text: 'press a number to choose, Esc denies', color: 'dim' });
    } else {
      const confirmLabel = dialog.confirmLabel ?? 'Confirm';
      const cancelLabel = dialog.cancelLabel ?? 'Cancel';
      lines.push(dialog.kind === 'prompt'
        ? { text: `type your answer below — [Enter] ${confirmLabel}   [Esc] ${cancelLabel}`, color: 'dim' }
        : { text: `[y/Enter] ${confirmLabel}   [n/Esc] ${cancelLabel}`, color: 'dim' });
    }
    if (this.dialogQueue.length > 1) {
      lines.push({ text: `(${this.dialogQueue.length - 1} more waiting; /questions lists them)`, color: 'dim' });
    }
    return lines;
  }

  private handleDialogKey(key: Key): void {
    const dialog = this.dialogQueue[0];
    if (!dialog) return;
    const respond = (confirmed: boolean, value?: string, option?: string) => {
      this.dialogQueue.shift();
      void this.client.respondDialog(dialog.dialogId, confirmed, value, option)
        .catch(() => { /* already resolved elsewhere */ });
      this.deactivateDialog();
    };

    if (key.type === 'esc') { respond(false); return; }
    if (dialog.kind === 'options') {
      if (key.type === 'char') {
        const index = key.ch.charCodeAt(0) - '1'.charCodeAt(0);
        const option = dialog.options?.[index];
        if (option) respond(true, undefined, option.id);
      }
      return;
    }
    if (dialog.kind === 'confirm') {
      if (key.type === 'enter' || (key.type === 'char' && key.ch.toLowerCase() === 'y')) respond(true);
      else if (key.type === 'char' && key.ch.toLowerCase() === 'n') respond(false);
      return;
    }
    // Prompt: the input line is the dialog's text field.
    if (key.type === 'enter') { respond(true, this.input); return; }
    if (this.applyEditKey(key)) this.render();
  }

  /**
   * Answer one open question by text: an option number for an options
   * dialog, yes/no for a confirmation, the text itself for a prompt.
   */
  private async answerDialog(dialog: DialogInfo, choice: string): Promise<void> {
    const no = /^(n|no|deny|cancel)$/i.test(choice);
    if (dialog.kind === 'options') {
      const option = dialog.options?.[parseInt(choice, 10) - 1];
      if (no) await this.client.respondDialog(dialog.dialogId, false);
      else if (option) await this.client.respondDialog(dialog.dialogId, true, undefined, option.id);
      else { this.note('pick an option number, or no', 'yellow'); return; }
    } else if (dialog.kind === 'confirm') {
      await this.client.respondDialog(dialog.dialogId, !no && /^(y|yes|ok|)$/i.test(choice));
    } else {
      await this.client.respondDialog(dialog.dialogId, !no, no ? undefined : choice);
    }
    const index = this.dialogQueue.findIndex(d => d.dialogId === dialog.dialogId);
    if (index >= 0) {
      this.dialogQueue.splice(index, 1);
      if (index === 0) this.deactivateDialog();
    }
    this.note(`answered: ${dialog.title}`, 'green');
  }

  // ── Keys ─────────────────────────────────────────────────────────────

  /** Shared input-line editing. Returns true if the key was consumed. */
  private applyEditKey(key: Key): boolean {
    switch (key.type) {
      case 'char':
        this.input = this.input.slice(0, this.cursor) + key.ch + this.input.slice(this.cursor);
        this.cursor++;
        return true;
      case 'backspace':
        if (this.cursor > 0) {
          this.input = this.input.slice(0, this.cursor - 1) + this.input.slice(this.cursor);
          this.cursor--;
        }
        return true;
      case 'delete':
        this.input = this.input.slice(0, this.cursor) + this.input.slice(this.cursor + 1);
        return true;
      case 'left': if (this.cursor > 0) this.cursor--; return true;
      case 'right': if (this.cursor < this.input.length) this.cursor++; return true;
      case 'home': this.cursor = 0; return true;
      case 'end': this.cursor = this.input.length; return true;
      case 'ctrl':
        if (key.ch === 'u') { this.input = this.input.slice(this.cursor); this.cursor = 0; return true; }
        if (key.ch === 'w') {
          const head = this.input.slice(0, this.cursor).replace(/\S+\s*$/, '');
          this.input = head + this.input.slice(this.cursor);
          this.cursor = head.length;
          return true;
        }
        return false;
      default:
        return false;
    }
  }

  private handleKey(key: Key): void {
    if (key.type === 'ctrl' && key.ch === 'c') {
      // The two-press guard protects a live session from a fat finger. While
      // the link is down there is no session to protect, and this is exactly
      // when someone most wants out, so a single press leaves.
      if (this.ctrlCArmed || !this.connected) this.quit();
      this.ctrlCArmed = true;
      this.status = 'Ctrl+C again to quit';
      this.render();
      setTimeout(() => {
        this.ctrlCArmed = false;
        this.status = '';
        this.render();
      }, 3000);
      return;
    }

    // tmux-style chord: prefix (default Ctrl+A), then a command key.
    if (this.prefixArmed) {
      this.prefixArmed = false;
      if (this.prefixTimer) clearTimeout(this.prefixTimer);
      this.status = '';
      this.handleChord(key);
      this.render();
      return;
    }
    if (key.type === 'ctrl' && key.ch === this.prefixKey) {
      this.prefixArmed = true;
      this.status = `C-${this.prefixKey} …`;
      this.prefixTimer = setTimeout(() => {
        this.prefixArmed = false;
        this.status = '';
        this.render();
      }, 3000);
      this.render();
      return;
    }

    // A pending dialog owns the keys (and the input line for prompts).
    if (this.dialogQueue.length > 0) {
      this.handleDialogKey(key);
      return;
    }

    if (this.mode.kind === 'settings') {
      this.handleSettingsKey(key);
      return;
    }
    if (this.mode.kind !== 'normal') {
      this.handlePickerKey(key);
      return;
    }

    if (key.type === 'enter') {
      const text = this.input.trim();
      this.input = '';
      this.cursor = 0;
      if (text) void this.submit(text);
      this.render();
      return;
    }
    if (this.applyEditKey(key)) {
      this.render();
      return;
    }
    switch (key.type) {
      case 'up': this.scrollBy(1); break;
      case 'down': this.scrollBy(-1); break;
      case 'pageup': this.scrollBy(this.screen.contentRows - 1); break;
      case 'pagedown': this.scrollBy(-(this.screen.contentRows - 1)); break;
      case 'alt': this.handleAlt(key.ch); break;
      case 'altleft': this.cycleTab(-1); break;
      case 'altright': this.cycleTab(1); break;
      default: break;
    }
    this.render();
  }

  /** The command key pressed after the prefix. */
  private handleChord(key: Key): void {
    // Double prefix passes through as line-home (screen/tmux convention).
    if (key.type === 'ctrl' && key.ch === this.prefixKey) {
      this.cursor = 0;
      return;
    }
    if (key.type === 'left') { this.mode = { kind: 'normal' }; this.cycleTab(-1); return; }
    if (key.type === 'right') { this.mode = { kind: 'normal' }; this.cycleTab(1); return; }
    if (key.type !== 'char') return; // Esc or anything else cancels
    const ch = key.ch.toLowerCase();
    if (ch === 'd') { this.quit(); return; }
    if (ch !== 'c') this.mode = { kind: 'normal' }; // tab moves leave a picker
    this.handleAlt(ch);
  }

  private handleAlt(ch: string): void {
    if (ch >= '1' && ch <= '9') {
      const index = ch.charCodeAt(0) - '1'.charCodeAt(0);
      if (index < this.tabs.length) { this.active = index; this.tab()!.unread = false; }
      return;
    }
    switch (ch) {
      case 'c': void this.startPicker(); break;
      case 'n': this.cycleTab(1); break;
      case 'p': this.cycleTab(-1); break;
      case 'x': this.closeTab(this.active); break;
      case 'w': this.listTabs(); break;
    }
  }

  private cycleTab(delta: number): void {
    if (this.tabs.length === 0) return;
    this.active = (this.active + delta + this.tabs.length) % this.tabs.length;
    this.tab()!.unread = false;
  }

  private scrollBy(delta: number): void {
    const tab = this.tab();
    if (!tab) return;
    tab.scroll = Math.max(0, Math.min(tab.lines.length * 4, tab.scroll + delta));
  }

  private listTabs(): void {
    const lines: Line[] = [{ text: 'open tabs:', color: 'bold' }];
    this.tabs.forEach((tab, i) => {
      const marker = i === this.active ? '*' : ' ';
      lines.push({ text: ` ${marker}${i + 1}: ${tab.wsName}/${tab.title}${tab.private ? PRIVATE_MARK : ''}`, color: 'normal' });
    });
    const tab = this.tab();
    if (tab) this.appendTo(tab, lines);
  }

  // ── Pickers ──────────────────────────────────────────────────────────

  private async startPicker(): Promise<void> {
    try {
      const items = await this.workspaces();
      this.mode = { kind: 'pickWorkspace', items };
    } catch (err) {
      this.note(`failed to list workspaces: ${String(err)}`, 'red');
    }
    this.render();
  }

  private handlePickerKey(key: Key): void {
    if (key.type === 'esc') {
      this.mode = { kind: 'normal' };
      if (this.tabs.length === 0) void this.startPicker();
      else this.render();
      return;
    }
    if (key.type !== 'char') return;
    const ch = key.ch;

    if (this.mode.kind === 'pickWorkspace') {
      const index = ch.charCodeAt(0) - '1'.charCodeAt(0);
      const ws = this.mode.items[index];
      if (!ws) return;
      void (async () => {
        try {
          const chats = await this.client.listChats(ws.id);
          this.mode = { kind: 'pickChat', ws, items: chats };
        } catch (err) {
          this.mode = { kind: 'normal' };
          this.note(`failed to list chats: ${String(err)}`, 'red');
        }
        this.render();
      })();
      return;
    }

    if (this.mode.kind === 'pickChat') {
      const { ws, items } = this.mode;
      if (ch === 'n' || ch === '0') {
        this.mode = { kind: 'normal' };
        void this.openTab(ws).catch(err => this.note(String(err), 'red'));
        return;
      }
      if (ch === 'p') {
        this.mode = { kind: 'normal' };
        void this.openTab(ws, undefined, undefined, { private: true }).catch(err => this.note(String(err), 'red'));
        return;
      }
      const index = ch.charCodeAt(0) - '1'.charCodeAt(0);
      const row = items[index];
      if (!row) return;
      this.mode = { kind: 'normal' };
      void this.openTab(ws, row.conversationId).catch(err => this.note(String(err), 'red'));
    }
  }

  private pickerLines(): Line[] {
    if (this.mode.kind === 'pickWorkspace') {
      const lines: Line[] = [{ text: 'open a chat — pick a workspace (Esc to cancel):', color: 'bold' }];
      this.mode.items.forEach((ws, i) => {
        lines.push({ text: ` ${i + 1}: ${ws.name}${ws.active ? ' (active)' : ''}`, color: 'normal' });
      });
      return lines;
    }
    if (this.mode.kind === 'pickChat') {
      const lines: Line[] = [{ text: `chats in ${this.mode.ws.name}: pick one, n for new, p for private (Esc to cancel):`, color: 'bold' }];
      this.mode.items.slice(0, 9).forEach((c, i) => {
        lines.push({ text: ` ${i + 1}: ${c.title}${c.private ? PRIVATE_MARK : ''}${c.open ? ' (open)' : ''}`, color: 'normal' });
      });
      lines.push({ text: ' n: new chat', color: 'cyan' });
      lines.push({ text: ' p: new private chat', color: 'cyan' });
      return lines;
    }
    return [];
  }

  // ── Input submission ─────────────────────────────────────────────────

  private async submit(text: string): Promise<void> {
    if (text.startsWith('/')) {
      await this.command(text);
      return;
    }
    const tab = this.tab();
    if (!tab) { this.note(`no open tab — C-${this.prefixKey} c to open a chat`, 'yellow'); return; }
    try {
      await this.client.send(tab.workspaceId, tab.conversationId, text);
    } catch (err) {
      this.appendTo(tab, [{ text: `send failed: ${String(err)}`, color: 'red' }]);
      this.render();
    }
  }

  private async command(text: string): Promise<void> {
    const [cmd, ...rest] = text.slice(1).split(/\s+/);
    const arg = rest.join(' ').trim();
    const tab = this.tab();
    try {
      switch (cmd) {
        case 'help':
          if (tab) this.appendTo(tab, helpLines(this.prefixKey).map(l => ({ text: l, color: 'dim' as LineColor })));
          break;
        case 'new':
          if (!tab) { void this.startPicker(); break; }
          await this.openTab({ id: tab.workspaceId, name: tab.wsName }, undefined, arg || undefined);
          break;
        case 'private':
          if (!tab) { void this.startPicker(); break; }
          await this.openTab({ id: tab.workspaceId, name: tab.wsName }, undefined, arg || undefined, { private: true });
          break;
        case 'open':
          await this.startPicker();
          break;
        case 'tabs':
          this.listTabs();
          break;
        case 'tab':
          if (arg === 'next') this.cycleTab(1);
          else if (arg === 'prev') this.cycleTab(-1);
          else {
            const n = parseInt(arg, 10);
            if (n >= 1 && n <= this.tabs.length) { this.active = n - 1; this.tab()!.unread = false; }
          }
          break;
        case 'close':
          this.closeTab(this.active);
          break;
        case 'rename':
          if (tab && arg) {
            await this.client.renameChat(tab.workspaceId, tab.conversationId, arg);
            tab.title = arg;
          }
          break;
        case 'delete':
          if (tab) {
            await this.client.deleteChat(tab.workspaceId, tab.conversationId);
            this.closeTab(this.active);
          }
          break;
        case 'history':
          if (tab) await this.loadHistory(tab);
          break;
        case 'mode':
          // Design 9.1: read this chat's permission mode, or set it (`/mode auto`).
          if (tab) {
            const v = await this.client.chatMode(tab.workspaceId, tab.conversationId, arg || undefined);
            this.note(this.client.describeMode(v), 'dim');
          }
          break;
        case 'stop':
        case 'pause':
        case 'resume':
          if (tab) {
            const op = cmd === 'stop' ? 'stopGoal' : cmd === 'pause' ? 'pauseGoal' : 'resumeGoal';
            await this.client.goalControl(op, tab.workspaceId, tab.conversationId);
            this.note(`${cmd} requested`, 'yellow');
          }
          break;
        case 'ws':
          if (rest[0] === 'new' && rest.slice(1).join(' ').trim()) {
            const name = rest.slice(1).join(' ').trim();
            await this.client.createWorkspace(name);
            this.note(`workspace created: ${name}`, 'green');
          } else if (arg) {
            const workspaces = await this.workspaces();
            const n = parseInt(arg, 10);
            const target = Number.isInteger(n)
              ? workspaces[n - 1]
              : workspaces.find(w => w.name.toLowerCase() === arg.toLowerCase());
            if (!target) {
              this.note(`no such workspace: ${arg} (try /ws to list)`, 'yellow');
            } else {
              await this.client.switchWorkspace(target.id);
              this.note(`active workspace: ${target.name}`, 'green');
            }
          } else {
            const workspaces = await this.workspaces();
            if (tab) {
              this.appendTo(tab, [
                { text: 'workspaces:', color: 'bold' },
                ...workspaces.map((w, i) => ({
                  text: `  ${i + 1}: ${w.name}${w.active ? ' (active)' : ''}`,
                  color: 'normal' as LineColor,
                })),
              ]);
            }
          }
          break;
        case 'settings':
          await this.openSettings();
          break;
        case 'questions': {
          const open = await this.client.listDialogs();
          if (tab) {
            this.appendTo(tab, open.length === 0
              ? [{ text: 'no questions are waiting', color: 'dim' }]
              : [{ text: 'waiting on you:', color: 'bold' }, ...open.map((d, i) => {
                const about = d.summary || d.resource;
                return {
                  text: `  ${i + 1}: ${d.title}${about ? ` — ${about.slice(0, 80)}` : ''}`,
                  color: 'yellow' as LineColor,
                };
              })]);
          }
          // Anything missed while away joins the queue that takes the input line.
          await this.replayDialogs();
          break;
        }
        case 'answer': {
          const open = await this.client.listDialogs();
          const n = parseInt(rest[0] ?? '', 10);
          const dialog = open[n - 1];
          if (!dialog) { this.note('no such question (try /questions)', 'yellow'); break; }
          const choice = rest.slice(1).join(' ').trim();
          await this.answerDialog(dialog, choice);
          break;
        }
        case 'projects': {
          if (!tab) break;
          const projects = await this.client.listProjects(tab.workspaceId);
          this.appendTo(tab, projects.length === 0
            ? [{ text: 'no external projects in this workspace', color: 'dim' }]
            : projects.map(p => ({ text: `  ${p.name}  ${p.trusted ? `trusted, ${p.autonomy}` : 'untrusted'}  ${p.root}`, color: 'normal' as LineColor })));
          break;
        }
        case 'trust': {
          if (!tab || !rest[0]) { this.note('usage: /trust <project> [ask|read|edit|full], or /trust <project> off', 'yellow'); break; }
          const name = rest[0];
          const level = rest[1];
          if (level === 'off') {
            await this.client.setProjectTrusted(tab.workspaceId, name, false);
            this.note(`${name} is no longer trusted`, 'green');
            break;
          }
          await this.client.setProjectTrusted(tab.workspaceId, name, true);
          if (level) await this.client.setProjectAutonomy(tab.workspaceId, name, level);
          this.note(`${name} is trusted${level ? ` at ${level}` : ''}`, 'green');
          break;
        }
        case 'undo': {
          if (!tab) break;
          const lines = await runUndoCommand(this.client, tab.workspaceId, rest);
          this.appendTo(tab, lines);
          break;
        }
        case 'quit':
        case 'exit':
          this.quit();
          break;
        default:
          if (isSettingsCommand(cmd)) {
            const lines = await runSettingsCommand(this.client, cmd, rest,
              tab ? { id: tab.workspaceId, name: tab.wsName } : undefined);
            if (tab) this.appendTo(tab, lines);
            break;
          }
          this.note(`unknown command: /${cmd} (try /help)`, 'yellow');
      }
    } catch (err) {
      this.note(settingsErrorText(err), 'red');
    }
    this.render();
  }

  // ── Settings view ────────────────────────────────────────────────────

  private settingsRows(snap: SettingsSnapshot): SettingsRow[] {
    const rows: SettingsRow[] = [];
    const add = (scope: 'global' | 'workspace', schema: SettingsSectionSchema[], values: SettingsSnapshot['values'], prefix: string) => {
      for (const section of schema) {
        rows.push({ kind: 'heading', text: `${prefix}${section.label}: ${section.description}` });
        for (const field of section.fields) {
          rows.push({ kind: 'field', scope, section, field, value: readField(values[section.id], field.key) });
        }
      }
    };
    add('global', snap.schema, snap.values, '');
    if (snap.workspace) add('workspace', snap.workspace.schema, snap.workspace.values, `Workspace ${snap.workspace.name} · `);
    return rows;
  }

  private async openSettings(): Promise<void> {
    const tab = this.tab();
    const snap = await loadSettings(this.client, tab ? { id: tab.workspaceId, name: tab.wsName } : undefined);
    const rows = this.settingsRows(snap);
    if (!this.stashedInput) this.stashedInput = { input: this.input, cursor: this.cursor };
    this.input = '';
    this.cursor = 0;
    this.mode = { kind: 'settings', snap, rows, selected: rows.findIndex(r => r.kind === 'field'), editing: false };
    this.render();
  }

  /** Re-read every setting, keeping the selection on the same field. */
  private async reloadSettings(message?: Line): Promise<void> {
    if (this.mode.kind !== 'settings') return;
    const current = this.mode.rows[this.mode.selected];
    const ws = this.mode.snap.workspace;
    try {
      const snap = await loadSettings(this.client, ws ? { id: ws.id, name: ws.name } : undefined);
      if (this.mode.kind !== 'settings') return;
      const rows = this.settingsRows(snap);
      const same = current?.kind === 'field'
        ? rows.findIndex(r => r.kind === 'field' && r.scope === current.scope && r.section.id === current.section.id && r.field.key === current.field.key)
        : -1;
      this.mode = { ...this.mode, snap, rows, selected: same >= 0 ? same : this.mode.selected, ...(message ? { message } : {}) };
    } catch (err) {
      this.mode = { ...this.mode, message: { text: settingsErrorText(err), color: 'red' } };
    }
    this.render();
  }

  private leaveSettings(): void {
    this.mode = { kind: 'normal' };
    if (this.stashedInput) {
      this.input = this.stashedInput.input;
      this.cursor = this.stashedInput.cursor;
      this.stashedInput = undefined;
    }
    this.render();
  }

  private handleSettingsKey(key: Key): void {
    const mode = this.mode;
    if (mode.kind !== 'settings') return;
    const row = mode.rows[mode.selected];
    if (mode.editing) {
      if (key.type === 'esc') {
        this.mode = { ...mode, editing: false, message: { text: 'edit cancelled', color: 'dim' } };
        this.input = '';
        this.cursor = 0;
        this.render();
        return;
      }
      if (key.type === 'enter' && row?.kind === 'field') {
        const text = this.input;
        this.input = '';
        this.cursor = 0;
        this.mode = { ...mode, editing: false };
        void this.saveSettingsField(row, text);
        return;
      }
      if (this.applyEditKey(key)) this.render();
      return;
    }
    const step = (delta: number) => {
      let i = mode.selected;
      do { i += delta; } while (i >= 0 && i < mode.rows.length && mode.rows[i].kind !== 'field');
      if (i >= 0 && i < mode.rows.length) this.mode = { ...mode, selected: i, message: undefined };
    };
    switch (key.type) {
      case 'esc': this.leaveSettings(); return;
      case 'up': step(-1); break;
      case 'down': step(1); break;
      case 'pageup': for (let n = 0; n < 10; n++) step(-1); break;
      case 'pagedown': for (let n = 0; n < 10; n++) step(1); break;
      case 'enter':
        if (row?.kind === 'field') {
          const mapField = row.field.type === 'rules' || row.field.type === 'grants';
          this.input = mapField ? '' : editText(row.field, row.value);
          this.cursor = this.input.length;
          this.mode = { ...mode, editing: true, message: { text: this.editHint(row.field), color: 'cyan' } };
        }
        break;
      case 'char':
        if (key.ch === 'r') void this.reloadSettings({ text: 'reloaded', color: 'dim' });
        else if (key.ch === 'q') { this.leaveSettings(); return; }
        break;
      default: break;
    }
    this.render();
  }

  private editHint(field: SettingField): string {
    switch (field.type) {
      case 'secret': return `type the new ${field.label} (hidden as you type); Enter saves, Esc cancels, none clears`;
      case 'boolean': return 'on or off, Enter saves, Esc cancels';
      case 'number': return `a number${field.min !== undefined ? ` from ${field.min}` : ''}${field.max !== undefined ? ` to ${field.max}` : ''}; Enter saves, Esc cancels`;
      case 'enum': return `one of ${field.options?.join(', ')}; Enter saves, Esc cancels`;
      case 'list': return 'comma-separated, none for empty; Enter saves, Esc cancels';
      case 'model': return `<provider> <model> [effort], or none; providers: ${field.options?.join(', ')}`;
      case 'rules': return field.key === 'entries'
        ? '<Abject> public|authenticated|none; Enter saves, Esc cancels'
        : '<Object> allow a,b deny c (either part), or <Object> none';
      case 'grants': return '<skill> cmd1,cmd2, or <skill> none';
      default: return 'Enter saves, Esc cancels';
    }
  }

  private async saveSettingsField(row: Extract<SettingsRow, { kind: 'field' }>, text: string): Promise<void> {
    const mode = this.mode;
    if (mode.kind !== 'settings') return;
    try {
      const mapField = row.field.type === 'rules' || row.field.type === 'grants';
      let target: ResolvedPath = { section: row.section as never, field: row.field };
      let valueText = text;
      if (mapField) {
        const [name, ...rest] = text.trim().split(/\s+/);
        if (!name || rest.length === 0) throw new Error(this.editHint(row.field));
        target = { ...target, subKey: name };
        valueText = rest.join(' ');
      }
      const scopeValues = row.scope === 'global' ? mode.snap.values : mode.snap.workspace!.values;
      if (row.scope === 'global') {
        const values = buildUpdate(target, valueText, scopeValues[row.section.id]);
        await this.client.request('setSettings', { section: row.section.id, values }, 60_000);
      } else {
        const ws = mode.snap.workspace!;
        const values = row.section.id === 'appearance'
          ? { theme: valueText.trim() }
          : buildUpdate(target, valueText, scopeValues[row.section.id]);
        await this.client.request('setWorkspaceSettings', { workspaceId: ws.id, section: row.section.id, values }, 60_000);
      }
      await this.reloadSettings({ text: `saved ${row.section.id}.${row.field.key}`, color: 'green' });
    } catch (err) {
      if (this.mode.kind === 'settings') this.mode = { ...this.mode, message: { text: settingsErrorText(err), color: 'red' } };
      this.render();
    }
  }

  /**
   * The settings view as exactly one screen: the key help pinned on top, the
   * last message or edit hint pinned at the bottom, and the list scrolled in
   * between so the selected field stays in view. Lines are clipped to the
   * width so none wraps and the arithmetic holds.
   */
  private settingsLines(): Line[] {
    const mode = this.mode;
    if (mode.kind !== 'settings') return [];
    const width = Math.max(20, (process.stdout.columns ?? 80) - 1);
    const clip = (t: string) => (t.length > width ? `${t.slice(0, width - 1)}…` : t);
    const body: Line[] = [];
    let selectedLine = 0;
    mode.rows.forEach((row, i) => {
      if (row.kind === 'heading') {
        if (body.length > 0) body.push({ text: '', color: 'normal' });
        body.push({ text: clip(row.text), color: 'bold' });
        return;
      }
      const selected = i === mode.selected;
      if (selected) selectedLine = body.length;
      const label = `${row.section.id}.${row.field.key}`;
      body.push({
        text: clip(`${selected ? '›' : ' '} ${label.padEnd(30)} ${formatValue(row.field, row.value)}`),
        color: selected ? (mode.editing ? 'yellow' : 'cyan') : 'normal',
      });
    });
    const footer: Line = mode.message
      ? { ...mode.message, text: clip(mode.message.text) }
      : { text: '', color: 'normal' };
    const header: Line = { text: clip('settings · ↑/↓ select · Enter edits · r reloads · Esc leaves'), color: 'dim' };
    const room = Math.max(1, this.screen.contentRows - 3);
    const top = Math.max(0, Math.min(body.length - room, selectedLine - Math.floor(room / 2)));
    return [header, ...body.slice(top, top + room), { text: '', color: 'normal' }, footer];
  }

  /** The input line as drawn: hidden while it holds a key or password. */
  private maskedInput(): string {
    const mode = this.mode;
    if (mode.kind !== 'settings' || !mode.editing) return this.input;
    const row = mode.rows[mode.selected];
    return row?.kind === 'field' && row.field.type === 'secret' ? '•'.repeat(this.input.length) : this.input;
  }

  // ── Render ───────────────────────────────────────────────────────────

  private render(): void {
    const tab = this.tab();
    const tabs: TabInfo[] = this.tabs.map((t, i) => ({
      label: `${t.private ? PRIVATE_TAB_MARK : ''}${t.wsName}/${t.title}`.slice(0, 24),
      active: i === this.active,
      unread: t.unread,
      busy: t.busy,
    }));
    if (tab && this.mode.kind === 'normal') tab.unread = false;
    const dialogActive = this.dialogQueue.length > 0;
    const tabLines = tab
      ? (tab.goal ? [...tab.lines, ...this.goalPanelLines(tab)] : tab.lines)
      : [];
    const settingsLines = this.mode.kind === 'settings' && !dialogActive ? this.settingsLines() : [];
    this.screen.render({
      tabs,
      lines: dialogActive ? this.dialogLines()
        : this.mode.kind === 'normal' ? tabLines
        : this.mode.kind === 'settings' ? settingsLines : this.pickerLines(),
      scrollOffset: dialogActive ? 0
        : this.mode.kind === 'normal' ? (tab?.scroll ?? 0)
        : 0,
      input: this.maskedInput(),
      cursor: this.cursor,
      status: this.status || undefined,
      toast: this.currentToast,
    });
  }
}

// ── Plain REPL (dumb terminals, pipes, debugging) ──────────────────────

/** The line-oriented REPL: one conversation at a time, every event as a line. */
export async function runPlain(target: BackendTarget): Promise<void> {
  let workspace: WorkspaceRow | null = null;
  let conversationId: string | null = null;
  let pendingDialog: DialogInfo | null = null;
  // Piped output gets image markers only; art needs a color-capable terminal.
  const art = process.stdout.isTTY === true;

  const print = (line: Line) => {
    const codes: Record<LineColor, string> = {
      normal: '', bold: '\x1b[1m', dim: '\x1b[2m', cyan: '\x1b[36m',
      green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m',
    };
    if (!process.stdout.isTTY) {
      process.stdout.write(stripAnsi(line.text) + '\n');
      return;
    }
    process.stdout.write(codes[line.color] + line.text + '\x1b[0m\n');
  };

  const client = new AbjectClient({
    url: target.url,
    getCredentials: makeCredentialProvider(target),
    onToken: (token) => saveToken(target.url, token),
    onEvent: (event) => {
      if (event.event === 'message' && event.conversationId === conversationId) {
        const data = event.data as unknown as MessageEvent;
        for (const line of formatMessage(data.role, data.sender, data.text,
          isMarkdownMessage(data.role, data.markdown), art, data.choices, data.card?.text)) print(line);
      } else if (event.event === 'goalProgress' && event.workspaceId === workspace?.id) {
        // Milestones only — the step-by-step goalUpdated chatter would flood a
        // line-oriented log.
        if (String((event.data as { aspect?: unknown }).aspect) !== 'goalUpdated') {
          const { line } = formatGoal(event.data);
          if (line) print(line);
        }
      } else if (event.event === 'toast') {
        const { message, level } = event.data as { message: string; level: string };
        print({ text: `[toast] ${message}`, color: level === 'error' ? 'red' : 'yellow' });
      } else if (event.event === 'dialog') {
        pendingDialog = event.data as unknown as DialogInfo;
        print({ text: `[dialog] ${pendingDialog.title}: ${pendingDialog.message}`, color: 'yellow' });
        if (pendingDialog.summary) print({ text: `  ${pendingDialog.summary} (explained by AI)`, color: 'normal' });
        if (pendingDialog.resource) print({ text: `  ${pendingDialog.resource}`, color: 'yellow' });
        for (const line of pendingDialog.card?.text.split('\n') ?? []) print({ text: `  │ ${line}`, color: 'normal' });
        if (pendingDialog.kind === 'options' && pendingDialog.options) {
          pendingDialog.options.forEach((option, i) =>
            print({ text: `  ${i + 1}: ${option.label}`, color: 'normal' }));
          print({ text: 'respond with /answer <number> or /no', color: 'dim' });
        } else {
          print({
            text: pendingDialog.kind === 'prompt'
              ? 'respond with /answer <text> or /no'
              : 'respond with /yes or /no',
            color: 'dim',
          });
        }
      } else if (event.event === 'dialogClosed') {
        const { dialogId } = event.data as { dialogId: string };
        if (pendingDialog?.dialogId === dialogId) {
          pendingDialog = null;
          print({ text: '[dialog] answered elsewhere', color: 'dim' });
        }
      } else if (event.event === 'settingsChanged') {
        const { section } = event.data as { section?: string };
        print({ text: `[settings] ${section ?? 'settings'} changed`, color: 'dim' });
      }
    },
    onClose: (reason) => {
      print({ text: `disconnected: ${reason}`, color: 'red' });
      process.exit(1);
    },
  });

  await client.connect();
  const workspaces = await client.listWorkspaces();
  if (workspaces.length === 0) throw new Error('No workspaces available');
  workspace = workspaces.find(w => w.active) ?? workspaces[0];
  // Questions already waiting: the latest becomes the one /yes and /no answer.
  for (const dialog of await client.listDialogs().catch(() => [] as DialogInfo[])) {
    pendingDialog = dialog;
    print({ text: `[dialog] ${dialog.title}: ${dialog.message}`, color: 'yellow' });
  }

  const openLatestOrNew = async (): Promise<void> => {
    const chats = await client.listChats(workspace!.id);
    const opened = chats.length > 0
      ? await client.openChat(workspace!.id, chats[0].conversationId)
      : await client.newChat(workspace!.id);
    conversationId = opened.conversationId;
    const history = await client.history(workspace!.id, conversationId);
    for (const entry of history) {
      for (const line of formatMessage(entry.error ? 'error' : entry.role, entry.sender ?? entry.role, entry.content,
        isMarkdownMessage(entry.role), art, entry.answered ? undefined : entry.choices, entry.card?.text)) print(line);
    }
    const row = chats.find(c => c.conversationId === conversationId);
    print({ text: `— ${workspace!.name} / ${row?.title ?? 'new chat'}${row?.private ? PRIVATE_MARK : ''} —`, color: 'dim' });
  };
  await openLatestOrNew();

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' });
  rl.prompt();

  rl.on('line', (raw: string) => {
    const text = raw.trim();
    void (async () => {
      try {
        if (text === '/quit' || text === '/exit') { rl.close(); return; }
        if (text === '/chats') {
          const chats = await client.listChats(workspace!.id);
          chats.forEach((c, i) => print({ text: ` ${i + 1}: ${c.title}${c.private ? PRIVATE_MARK : ''}`, color: 'normal' }));
        } else if (text.startsWith('/open ')) {
          const n = parseInt(text.slice(6).trim(), 10);
          const chats = await client.listChats(workspace!.id);
          const row = chats[n - 1];
          if (!row) { print({ text: 'no such chat', color: 'yellow' }); }
          else {
            const opened = await client.openChat(workspace!.id, row.conversationId);
            conversationId = opened.conversationId;
            print({ text: `opened: ${row.title}${row.private ? PRIVATE_MARK : ''}`, color: 'dim' });
          }
        } else if (text === '/private' || text.startsWith('/private ')) {
          const title = text.slice(8).trim() || undefined;
          const opened = await client.newChat(workspace!.id, title, { private: true });
          conversationId = opened.conversationId;
          print({ text: 'new private chat opened: nothing in it is learned', color: 'dim' });
        } else if (text.startsWith('/new')) {
          const title = text.slice(4).trim() || undefined;
          const opened = await client.newChat(workspace!.id, title);
          conversationId = opened.conversationId;
          print({ text: 'new chat opened', color: 'dim' });
        } else if (text === '/ws') {
          (await client.listWorkspaces()).forEach((w, i) =>
            print({ text: ` ${i + 1}: ${w.name}${w.active ? ' (active)' : ''}`, color: 'normal' }));
        } else if (text.startsWith('/ws ')) {
          const arg = text.slice(4).trim();
          const all = await client.listWorkspaces();
          const n = parseInt(arg, 10);
          const target = Number.isInteger(n)
            ? all[n - 1]
            : all.find(w => w.name.toLowerCase() === arg.toLowerCase());
          if (!target) print({ text: `no such workspace: ${arg}`, color: 'yellow' });
          else {
            await client.switchWorkspace(target.id);
            print({ text: `active workspace: ${target.name}`, color: 'green' });
          }
        } else if (text.startsWith('/use ')) {
          const n = parseInt(text.slice(5).trim(), 10);
          const all = await client.listWorkspaces();
          if (all[n - 1]) {
            workspace = all[n - 1];
            print({ text: `workspace: ${workspace.name}`, color: 'dim' });
            await openLatestOrNew();
          }
        } else if (text === '/mode' || text.startsWith('/mode ')) {
          const v = await client.chatMode(workspace!.id, conversationId!, text.slice(5).trim() || undefined);
          print({ text: client.describeMode(v), color: 'dim' });
        } else if (text === '/stop') {
          await client.goalControl('stopGoal', workspace!.id, conversationId!);
        } else if (text === '/undo' || text.startsWith('/undo ')) {
          if (!workspace) {
            print({ text: 'no active workspace', color: 'yellow' });
          } else {
            const args = text.slice(5).trim().split(/\s+/).filter(Boolean);
            for (const line of await runUndoCommand(client, workspace.id, args)) print(line);
          }
        } else if (text === '/yes' || text === '/no' || text.startsWith('/answer ')) {
          if (!pendingDialog) {
            print({ text: 'no dialog waiting', color: 'yellow' });
          } else if (text === '/no') {
            await client.respondDialog(pendingDialog.dialogId, false);
            pendingDialog = null;
          } else if (pendingDialog.kind === 'options') {
            const n = parseInt(text.startsWith('/answer ') ? text.slice(8).trim() : '', 10);
            const option = pendingDialog.options?.[n - 1];
            if (!option) {
              print({ text: 'pick an option number with /answer <number>', color: 'yellow' });
            } else {
              await client.respondDialog(pendingDialog.dialogId, true, undefined, option.id);
              pendingDialog = null;
            }
          } else {
            const value = text.startsWith('/answer ') ? text.slice(8) : undefined;
            await client.respondDialog(pendingDialog.dialogId, true, value);
            pendingDialog = null;
          }
        } else if (text === '/help') {
          print({ text: 'plain mode: /chats /open N /new [title] /private [title] /ws [n|name] /use N /stop /mode [name] /undo [list|diff <id>|<id>] [project] /yes /no /answer <text> /quit; anything else is sent to the chat. /ws N sets the active workspace; /use N only retargets this REPL', color: 'dim' });
          for (const line of SETTINGS_HELP.filter(l => !l.includes('/settings'))) print({ text: line, color: 'dim' });
        } else if (text.startsWith('/') && isSettingsCommand(text.slice(1).split(/\s+/)[0])) {
          const [cmd, ...args] = text.slice(1).split(/\s+/);
          try {
            for (const line of await runSettingsCommand(client, cmd, args, workspace ?? undefined)) print(line);
          } catch (err) {
            print({ text: settingsErrorText(err), color: 'red' });
          }
        } else if (text) {
          await client.send(workspace!.id, conversationId!, text);
        }
      } catch (err) {
        print({ text: String(err instanceof Error ? err.message : err), color: 'red' });
      }
      rl.prompt();
    })();
  });

  rl.on('close', () => {
    client.close();
    process.exit(0);
  });
}

// ── Entry ──────────────────────────────────────────────────────────────

/** The full-screen tabbed TUI. Runs until the person quits (which exits the process). */
export async function runTui(target: BackendTarget, opts: { farewell?: string } = {}): Promise<void> {
  const app = new TuiApp(target, opts);
  await app.run();
}
