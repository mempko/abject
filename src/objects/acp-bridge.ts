/**
 * AcpBridge -- the backend half of `abject acp`, the Agent Client Protocol
 * agent mode an outside harness (Chief, an editor) drives over stdio.
 *
 * An ACP session IS a conversation: the sessionId is the conversationId, so a
 * session is kept, listed and replayed exactly as the conversation is. The
 * bridge holds only what ACP adds: the session's working directory (kept
 * under `acp:session:<conversationId>` in Storage), the one prompt in flight,
 * and whether it was cancelled. It drives each session's Chat by message
 * (sendMessage, stopGoal, setMode; getHistory through ChatManager) and turns
 * the Chat's events (messageAdded, goalActivity, turnEnded) into its own:
 *
 *   acpUpdate     { sessionId, workspaceId, update }   during a prompt:
 *                 update.kind 'agent_message_chunk' { messageId, text } |
 *                 'goal' { goalId?, active }
 *   acpTurnEnded  { sessionId, workspaceId, stopReason, outcome, turnId,
 *                   text, error?, goalId? }   stopReason null means failed
 *
 * CliServer is its only caller and dependent: it exposes these methods as the
 * gateway's acp* ops and pushes the events to the terminal that holds the
 * session; the `abject acp` command speaks ACP JSON-RPC over them.
 */

import { AbjectId, AbjectMessage, InterfaceId } from '../core/types.js';
import { Abject } from '../core/abject.js';
import { request } from '../core/message.js';
import { require as contractRequire, requireNonEmpty, invariant } from '../core/contracts.js';
import { Log } from '../core/timed-log.js';
import { MODE_PRESETS, type PresetName } from '../core/permission-modes.js';
import { ACP_TITLE_PREFIX } from './chat-manager.js';

const log = new Log('AcpBridge');

export const ACP_BRIDGE_ID = 'abjects:acp-bridge' as AbjectId;
const ACP_BRIDGE_INTERFACE = 'abjects:acp-bridge' as InterfaceId;

/** ACP stop reasons this bridge reports; a failed turn has none (null). */
export type AcpStopReason = 'end_turn' | 'cancelled';
export type AcpTurnOutcome = 'completed' | 'cancelled' | 'failed';

/** How a turn's end reads to ACP. After a cancel ACP requires `cancelled`, whatever the turn did. */
export function stopReasonFor(outcome: AcpTurnOutcome, cancelRequested: boolean): AcpStopReason | null {
  if (outcome === 'cancelled' || cancelRequested) return 'cancelled';
  return outcome === 'completed' ? 'end_turn' : null;
}

/** A mode name or label (`plan`, `Accept edits`, `full-access`) as a chat permission preset. */
export function presetFor(mode: string): PresetName | undefined {
  const norm = mode.toLowerCase().replace(/[\s_-]/g, '');
  return MODE_PRESETS.find(p => p.name.toLowerCase() === norm
    || p.label.toLowerCase().replace(/\s/g, '') === norm)?.name;
}

export interface AcpHistoryEntry { role: 'user' | 'assistant'; text: string; id?: string }

/** Stored conversation entries as ACP replays them: the person's and the agent's words only. */
export function historyForReplay(entries: unknown): AcpHistoryEntry[] {
  if (!Array.isArray(entries)) return [];
  const out: AcpHistoryEntry[] = [];
  for (const raw of entries) {
    const e = (raw ?? {}) as { role?: unknown; content?: unknown; id?: unknown };
    if (e.role !== 'user' && e.role !== 'assistant') continue;
    const text = typeof e.content === 'string' ? e.content
      : Array.isArray(e.content)
        ? e.content.map(p => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string')
          ? (p as { text: string }).text : '').join('')
        : '';
    if (!text.trim()) continue;
    out.push({ role: e.role, text, ...(typeof e.id === 'string' ? { id: e.id } : {}) });
  }
  return out;
}

export function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
}

/** The title a new session's conversation starts with (ChatManager adds the '[ACP] ' mark). */
export function titleForCwd(cwd: string, title?: string): string | undefined {
  if (title && title.trim()) return title.trim();
  const base = cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
  return base || undefined;
}

interface AcpPrompt { cancelRequested: boolean; streamed: boolean; startedAt: number }

interface AcpSession {
  sessionId: string;
  workspaceId: string;
  chatId: AbjectId;
  cwd: string;
  mode?: PresetName;
  /** The goal the conversation is running, from its goalActivity events. */
  goalId?: string;
  prompt?: AcpPrompt;
}

interface SessionRecord { workspaceId: string; cwd: string; createdAt: number }

const STR = { kind: 'primitive', primitive: 'string' } as const;
const OBJ = { kind: 'object', properties: {} } as const;
const param = (name: string, description: string, optional = false) =>
  ({ name, type: STR, description, ...(optional ? { optional: true } : {}) });

export class AcpBridge extends Abject {
  private sessions: Map<string, AcpSession> = new Map();
  private chatToSession: Map<AbjectId, string> = new Map();
  private chatManagers: Map<string, AbjectId> = new Map();
  private storageId?: AbjectId;

  constructor() {
    super({
      manifest: {
        name: 'AcpBridge',
        description:
          'Backend half of the `abject acp` agent mode (Agent Client Protocol). An ACP session is a ' +
          'conversation (sessionId = conversationId); the bridge records its working directory, sends ' +
          'prompts to its Chat, and reports each turn\'s end with a stop reason. Serves CliServer only.',
        version: '1.0.0',
        interface: {
          id: ACP_BRIDGE_INTERFACE,
          name: 'AcpBridge',
          description: 'ACP sessions over conversations',
          methods: [
            { name: 'newSession', description: 'Start a conversation marked [ACP] for a working directory; returns its session view.',
              parameters: [param('cwd', 'Absolute working directory'), param('workspaceId', 'Workspace (default: the active one)', true),
                param('title', 'Starting title (default: the directory name)', true), param('mode', 'Permission preset name or label', true)],
              returns: OBJ },
            { name: 'loadSession', description: 'Open an existing conversation as a session and return its replayable history.',
              parameters: [param('sessionId', 'The conversationId'), param('workspaceId', 'Workspace', true), param('cwd', 'Absolute working directory', true)],
              returns: OBJ },
            { name: 'prompt', description: 'Send the person\'s words to the session; its end arrives as the acpTurnEnded event.',
              parameters: [param('sessionId', 'The conversationId'), param('text', 'The prompt text'), param('workspaceId', 'Workspace', true)],
              returns: OBJ },
            { name: 'cancel', description: 'Cancel the session\'s prompt: stop its goal; the turn ends as cancelled.',
              parameters: [param('sessionId', 'The conversationId'), param('workspaceId', 'Workspace', true)], returns: OBJ },
            { name: 'setMode', description: 'Set the session\'s permission preset (plan, manual, acceptEdits, auto, unattended, fullAccess).',
              parameters: [param('sessionId', 'The conversationId'), param('mode', 'Preset name or label'), param('workspaceId', 'Workspace', true)],
              returns: OBJ },
            { name: 'listSessions', description: 'Conversations made by ACP clients, newest first, optionally for one working directory.',
              parameters: [param('workspaceId', 'Workspace', true), param('cwd', 'Only sessions for this directory', true)],
              returns: { kind: 'array', elementType: OBJ } },
            { name: 'sessionForGoal', description: 'The session whose conversation runs a goal, or null.',
              parameters: [param('goalId', 'Goal id')], returns: OBJ },
          ],
        },
        tags: ['system', 'acp'],
      },
    });
    this.setupHandlers();
  }

  /** Who may drive sessions and receive their events: the terminal gateway. */
  protected async admitsCaller(callerId: AbjectId): Promise<boolean> {
    return this.isBuiltInCaller(callerId, ['CliServer']);
  }

  protected override async admitsDependent(callerId: AbjectId): Promise<boolean> {
    return this.admitsCaller(callerId);
  }

  private async requireCaller(msg: AbjectMessage): Promise<void> {
    if (!(await this.admitsCaller(msg.routing.from))) throw new Error('AcpBridge serves the terminal gateway only');
  }

  private setupHandlers(): void {
    this.on('newSession', async (msg: AbjectMessage) => {
      await this.requireCaller(msg);
      const p = (msg.payload ?? {}) as { workspaceId?: string; cwd?: string; title?: string; mode?: string };
      const cwd = this.requireCwd(p.cwd);
      const preset = p.mode ? this.requirePreset(p.mode) : undefined;
      const workspaceId = p.workspaceId || await this.activeWorkspace();
      const opened = await this.chatManagerRequest<{ conversationId: string; chatId: string }>(workspaceId,
        'newConversation', { origin: 'acp', title: titleForCwd(cwd, p.title), show: false }, 20000);
      if (!opened?.chatId) throw new Error('Failed to create conversation');
      const session = await this.track(workspaceId, opened.conversationId, opened.chatId as AbjectId, cwd);
      await this.saveRecord(session);
      if (preset) await this.applyMode(session, preset);
      return this.view(session);
    });

    this.on('loadSession', async (msg: AbjectMessage) => {
      await this.requireCaller(msg);
      const p = (msg.payload ?? {}) as { workspaceId?: string; sessionId?: string; cwd?: string };
      requireNonEmpty(p.sessionId ?? '', 'sessionId');
      const cwd = p.cwd ? this.requireCwd(p.cwd) : undefined;
      const record = await this.loadRecord(p.sessionId!);
      const workspaceId = p.workspaceId || record?.workspaceId || await this.activeWorkspace();
      const session = await this.open(workspaceId, p.sessionId!, cwd ?? record?.cwd ?? '');
      if (cwd && cwd !== record?.cwd) await this.saveRecord(session);
      const history = await this.chatManagerRequest<unknown>(workspaceId, 'getHistory', { conversationId: session.sessionId });
      return { ...this.view(session), history: historyForReplay(history) };
    });

    this.on('prompt', async (msg: AbjectMessage) => {
      await this.requireCaller(msg);
      const p = (msg.payload ?? {}) as { workspaceId?: string; sessionId?: string; text?: string };
      requireNonEmpty(p.sessionId ?? '', 'sessionId');
      requireNonEmpty((p.text ?? '').trim(), 'text');
      const session = await this.sessionFor(p.sessionId!, p.workspaceId);
      if (session.prompt) throw new Error('A prompt is already running in this session');
      session.prompt = { cancelRequested: false, streamed: false, startedAt: Date.now() };
      let accepted: boolean;
      try {
        accepted = await this.request<boolean>(request(this.id, session.chatId, 'sendMessage', { message: p.text }), 15000);
      } catch (err) {
        session.prompt = undefined;
        throw err;
      }
      if (!accepted) {
        session.prompt = undefined;
        throw new Error('The conversation did not take the prompt (a turn is already running)');
      }
      this.checkInvariants();
      return { accepted: true, sessionId: session.sessionId };
    });

    this.on('cancel', async (msg: AbjectMessage) => {
      await this.requireCaller(msg);
      const p = (msg.payload ?? {}) as { workspaceId?: string; sessionId?: string };
      requireNonEmpty(p.sessionId ?? '', 'sessionId');
      const session = this.sessions.get(p.sessionId!);
      if (!session?.prompt) return { cancelled: false };
      session.prompt.cancelRequested = true;
      // A goal stops at once; a plain chat turn runs to its end and reads as cancelled.
      const stopped = await this.request<boolean>(request(this.id, session.chatId, 'stopGoal', {}), 15000)
        .catch((err: unknown) => { log.warn(`stopGoal failed for ${session.sessionId.slice(0, 8)}: ${String(err)}`); return false; });
      return { cancelled: true, goalStopped: stopped === true };
    });

    this.on('setMode', async (msg: AbjectMessage) => {
      await this.requireCaller(msg);
      const p = (msg.payload ?? {}) as { workspaceId?: string; sessionId?: string; mode?: string };
      requireNonEmpty(p.sessionId ?? '', 'sessionId');
      const preset = this.requirePreset(p.mode ?? '');
      const session = await this.sessionFor(p.sessionId!, p.workspaceId);
      await this.applyMode(session, preset);
      return { sessionId: session.sessionId, mode: preset };
    });

    this.on('listSessions', async (msg: AbjectMessage) => {
      await this.requireCaller(msg);
      const p = (msg.payload ?? {}) as { workspaceId?: string; cwd?: string };
      const workspaceId = p.workspaceId || await this.activeWorkspace();
      const roster = await this.chatManagerRequest<Array<{ conversationId: string; title: string; lastActiveAt: number; private?: boolean }>>(
        workspaceId, 'listConversations', {});
      const rows = [];
      for (const row of roster ?? []) {
        if (row.private || !row.title?.startsWith(ACP_TITLE_PREFIX)) continue;
        const cwd = this.sessions.get(row.conversationId)?.cwd || (await this.loadRecord(row.conversationId))?.cwd || '';
        if (p.cwd && cwd !== p.cwd) continue;
        rows.push({ sessionId: row.conversationId, workspaceId, title: row.title, cwd, updatedAt: row.lastActiveAt });
      }
      return rows.sort((a, b) => b.updatedAt - a.updatedAt);
    });

    this.on('sessionForGoal', async (msg: AbjectMessage) => {
      await this.requireCaller(msg);
      const { goalId } = (msg.payload ?? {}) as { goalId?: string };
      if (!goalId) return null;
      for (const s of this.sessions.values()) {
        if (s.goalId === goalId) return { sessionId: s.sessionId, workspaceId: s.workspaceId };
      }
      return null;
    });

    // ── Events from the sessions' Chats ──

    this.on('messageAdded', (msg: AbjectMessage) => {
      const session = this.sessionOfChat(msg.routing.from);
      const m = (msg.payload ?? {}) as { id?: string; role?: string; text?: string };
      if (!session?.prompt || m.role !== 'assistant' || !m.text) return;
      session.prompt.streamed = true;
      this.emitUpdate(session, { kind: 'agent_message_chunk', messageId: m.id, text: m.text });
    });

    this.on('goalActivity', (msg: AbjectMessage) => {
      const session = this.sessionOfChat(msg.routing.from);
      if (!session) return;
      const g = (msg.payload ?? {}) as { active?: boolean; goalId?: string };
      session.goalId = g.active ? g.goalId : undefined;
      if (session.prompt) this.emitUpdate(session, { kind: 'goal', active: g.active === true, ...(g.goalId ? { goalId: g.goalId } : {}) });
    });

    this.on('turnEnded', (msg: AbjectMessage) => {
      const session = this.sessionOfChat(msg.routing.from);
      if (!session?.prompt) return;
      const end = (msg.payload ?? {}) as { turnId?: string; outcome?: AcpTurnOutcome; text?: string; error?: string; goalId?: string };
      const outcome: AcpTurnOutcome = end.outcome === 'completed' || end.outcome === 'cancelled' ? end.outcome : 'failed';
      const prompt = session.prompt;
      const text = typeof end.text === 'string' ? end.text : '';
      // The final words reach the client as a chunk even when no message carried them.
      if (!prompt.streamed && text.trim() && outcome === 'completed') {
        this.emitUpdate(session, { kind: 'agent_message_chunk', text });
      }
      session.prompt = undefined;
      this.changed('acpTurnEnded', {
        sessionId: session.sessionId,
        workspaceId: session.workspaceId,
        stopReason: stopReasonFor(outcome, prompt.cancelRequested),
        outcome,
        turnId: end.turnId ?? '',
        text,
        ...(end.error ? { error: end.error } : {}),
        ...(end.goalId ? { goalId: end.goalId } : {}),
      });
    });
  }

  protected override checkInvariants(): void {
    super.checkInvariants();
    for (const [chatId, sessionId] of this.chatToSession) {
      invariant(this.sessions.get(sessionId)?.chatId === chatId, 'every tracked chat maps to its own session');
    }
  }

  // ── Sessions ──

  private view(s: AcpSession) {
    return {
      sessionId: s.sessionId, conversationId: s.sessionId, workspaceId: s.workspaceId,
      chatId: s.chatId, cwd: s.cwd, ...(s.mode ? { mode: s.mode } : {}),
    };
  }

  private emitUpdate(s: AcpSession, update: Record<string, unknown>): void {
    this.changed('acpUpdate', { sessionId: s.sessionId, workspaceId: s.workspaceId, update });
  }

  private sessionOfChat(chatId: AbjectId): AcpSession | undefined {
    const id = this.chatToSession.get(chatId);
    return id ? this.sessions.get(id) : undefined;
  }

  private async sessionFor(sessionId: string, workspaceId?: string): Promise<AcpSession> {
    const known = this.sessions.get(sessionId);
    if (known && (!workspaceId || known.workspaceId === workspaceId)) return known;
    const record = await this.loadRecord(sessionId);
    return this.open(workspaceId || record?.workspaceId || await this.activeWorkspace(), sessionId, record?.cwd ?? '');
  }

  private async open(workspaceId: string, sessionId: string, cwd: string): Promise<AcpSession> {
    const opened = await this.chatManagerRequest<{ conversationId: string; chatId: string } | false>(
      workspaceId, 'openConversation', { conversationId: sessionId }, 20000);
    if (!opened || !opened.chatId) throw new Error(`Unknown session: ${sessionId}`);
    return this.track(workspaceId, sessionId, opened.chatId as AbjectId, cwd);
  }

  private async track(workspaceId: string, sessionId: string, chatId: AbjectId, cwd: string): Promise<AcpSession> {
    contractRequire(sessionId.length > 0, 'sessionId must be non-empty');
    const previous = this.sessions.get(sessionId);
    if (previous && previous.chatId !== chatId) this.chatToSession.delete(previous.chatId);
    const session: AcpSession = previous
      ? { ...previous, workspaceId, chatId, cwd: cwd || previous.cwd }
      : { sessionId, workspaceId, chatId, cwd };
    this.sessions.set(sessionId, session);
    if (this.chatToSession.get(chatId) !== sessionId) {
      this.chatToSession.set(chatId, sessionId);
      this.send(request(this.id, chatId, 'addDependent', {}));
    }
    this.checkInvariants();
    return session;
  }

  private async applyMode(session: AcpSession, preset: PresetName): Promise<void> {
    const r = await this.request<{ success?: boolean; error?: string } | null>(
      request(this.id, session.chatId, 'setMode', { mode: preset }), 15000);
    if (r && r.success === false) throw new Error(r.error ?? 'mode not changed');
    session.mode = preset;
  }

  private requireCwd(cwd: unknown): string {
    if (typeof cwd !== 'string' || !isAbsolutePath(cwd)) throw new Error('cwd must be an absolute path');
    return cwd;
  }

  private requirePreset(mode: string): PresetName {
    const preset = presetFor(mode);
    if (!preset) throw new Error(`Unknown mode ${mode}. Modes: ${MODE_PRESETS.map(p => p.name).join(', ')}`);
    return preset;
  }

  // ── Session records (working directory) ──

  private async storage(): Promise<AbjectId | undefined> {
    if (!this.storageId) this.storageId = (await this.discoverDep('Storage')) ?? undefined;
    return this.storageId;
  }

  private async saveRecord(s: AcpSession): Promise<void> {
    const storageId = await this.storage();
    if (!storageId) return;
    const value: SessionRecord = { workspaceId: s.workspaceId, cwd: s.cwd, createdAt: Date.now() };
    await this.request(request(this.id, storageId, 'set', { key: `acp:session:${s.sessionId}`, value }))
      .catch((err: unknown) => log.warn(`could not keep session ${s.sessionId.slice(0, 8)}: ${String(err)}`));
  }

  private async loadRecord(sessionId: string): Promise<SessionRecord | null> {
    const storageId = await this.storage();
    if (!storageId) return null;
    const value = await this.request<SessionRecord | null>(
      request(this.id, storageId, 'get', { key: `acp:session:${sessionId}` })).catch(() => null);
    return value && typeof value.cwd === 'string' ? value : null;
  }

  // ── Workspaces ──

  private async activeWorkspace(): Promise<string> {
    const wsm = await this.requireDep('WorkspaceManager');
    const active = await this.request<{ id: string } | null>(request(this.id, wsm, 'getActiveWorkspace', {}));
    if (!active?.id) throw new Error('No active workspace');
    return active.id;
  }

  private async chatManagerOf(workspaceId: string): Promise<AbjectId> {
    const cached = this.chatManagers.get(workspaceId);
    if (cached) return cached;
    const wsm = await this.requireDep('WorkspaceManager');
    const detailed = await this.request<Array<{ workspaceId: string; registryId: AbjectId }>>(
      request(this.id, wsm, 'listWorkspacesDetailed', {}));
    const entry = detailed.find(w => w.workspaceId === workspaceId);
    if (!entry) throw new Error(`Unknown workspace: ${workspaceId}`);
    const found = await this.request<Array<{ id: AbjectId }>>(request(this.id, entry.registryId, 'discover', { name: 'ChatManager' }));
    if (found.length === 0) throw new Error(`ChatManager not found in workspace ${workspaceId}`);
    this.chatManagers.set(workspaceId, found[0].id);
    return found[0].id;
  }

  private async chatManagerRequest<T>(workspaceId: string, method: string, payload: unknown, timeoutMs = 30000): Promise<T> {
    const id = await this.chatManagerOf(workspaceId);
    try {
      return await this.request<T>(request(this.id, id, method, payload), timeoutMs);
    } catch (err) {
      // A respawned ChatManager has a new id: look it up once more.
      this.chatManagers.delete(workspaceId);
      const again = await this.chatManagerOf(workspaceId);
      if (again === id) throw err;
      return this.request<T>(request(this.id, again, method, payload), timeoutMs);
    }
  }
}
