/**
 * `abject acp`: the Agent Client Protocol (ACP) agent mode.
 *
 * A harness (Chief, an editor) starts `abject acp` and speaks newline-delimited
 * JSON-RPC 2.0, ACP protocol version 1, on its stdin and stdout. This file only
 * translates: the sessions live in the backend's AcpBridge abject, reached
 * through CliServer's `acp*` gateway ops on the ordinary gateway socket. An ACP
 * sessionId is an Abject conversationId.
 *
 *   initialize          capabilities: loadSession, text and embedded-context prompts
 *   session/new         acpNewSession {cwd}: a new "[ACP] <dir>" conversation
 *   session/load        acpLoadSession; the stored history replays as session/update
 *   session/prompt      acpPrompt; acpUpdate events stream as session/update, and
 *                       acpTurnEnded answers the prompt with its stopReason
 *   session/cancel      acpCancel
 *   session/set_mode    acpSetMode (the chat's mode presets)
 *   dialog + sessionId  session/request_permission, answered with respondDialog
 *
 * Stdout carries protocol messages only; diagnostics go to stderr.
 */

import * as path from 'node:path';
import type { PushedEvent } from './client.js';
import { connectClient } from './connect.js';
import type { BackendTarget } from './locate.js';

export const ACP_PROTOCOL_VERSION = 1;

/** The part of the gateway client the translator uses (AbjectClient, or a fake in tests). */
export interface AcpGateway {
  request<T = unknown>(op: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
}

type Json = Record<string, unknown>;
type RpcId = string | number;

/** JSON-RPC error codes. */
export const RPC = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
} as const;

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** The chat's mode presets, offered as ACP session modes. */
export const ACP_MODES: ReadonlyArray<{ id: string; name: string }> = [
  { id: 'plan', name: 'Plan' },
  { id: 'manual', name: 'Manual' },
  { id: 'acceptEdits', name: 'Accept edits' },
  { id: 'auto', name: 'Auto' },
  { id: 'unattended', name: 'Unattended' },
  { id: 'fullAccess', name: 'Full access' },
];

/** Stop reasons ACP defines; anything else from the backend is a failed turn. */
const STOP_REASONS = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']);

/** A handler's way of saying it answers later. */
const DEFERRED = Symbol('deferred');

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const isRpcId = (v: unknown): v is RpcId => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));

/** Splits a stream into lines; a partial last line waits for the rest. */
export class LineReader {
  private buffer = '';

  push(chunk: string): string[] {
    this.buffer += chunk;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() ?? '';
    return lines.map((l) => l.replace(/\r$/, '')).filter((l) => l.trim() !== '');
  }

  /** What is left when the stream ends. */
  flush(): string[] {
    const rest = this.buffer.trim();
    this.buffer = '';
    return rest ? [rest] : [];
  }
}

/**
 * A prompt's content blocks as one chat message: text as it is, a resource
 * link as a markdown link, an embedded text resource as a fenced block.
 * Images and audio are not advertised, so they are dropped.
 */
export function promptText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  const parts: string[] = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    const block = b as Json;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'resource_link' && typeof block.uri === 'string') {
      parts.push(`[${str(block.name) || block.uri}](${block.uri})`);
    } else if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
      const r = block.resource as Json;
      if (typeof r.text === 'string') parts.push((str(r.uri) || 'Attached') + ':\n```\n' + r.text + '\n```');
      else if (str(r.uri)) parts.push(str(r.uri));
    }
  }
  return parts.join('\n\n').trim();
}

export type PermissionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: PermissionKind;
}

/**
 * How ACP should present one of PermissionBroker's answers: a one-off
 * decision or a standing rule, allowing or refusing.
 */
export function permissionKind(id: string, tone?: string): PermissionKind {
  if (id === 'deny' || id === 'grant_deny_stop') return 'reject_once';
  if (id.startsWith('deny_')) return 'reject_always';
  if (id === 'accept_once' || id === 'ok' || id === 'approve_rule_change') return 'allow_once';
  if (id.startsWith('accept_') || id === 'grant_switch_unattended') return 'allow_always';
  return tone === 'bad' ? 'reject_once' : 'allow_once';
}

/** A dialog's answers as ACP permission options; none for a dialog that wants typed text. */
export function permissionOptions(dialog: Json): PermissionOption[] {
  if (dialog.kind === 'confirm') {
    return [
      { optionId: 'yes', name: str(dialog.confirmLabel) || 'Yes', kind: 'allow_once' },
      { optionId: 'no', name: str(dialog.cancelLabel) || 'No', kind: 'reject_once' },
    ];
  }
  if (dialog.kind !== 'options' || !Array.isArray(dialog.options)) return [];
  const out: PermissionOption[] = [];
  for (const o of dialog.options) {
    if (!o || typeof o !== 'object') continue;
    const opt = o as Json;
    const id = str(opt.id);
    if (!id) continue;
    out.push({ optionId: id, name: str(opt.label) || id, kind: permissionKind(id, str(opt.tone)) });
  }
  return out;
}

function modesFor(mode: unknown): Json {
  const id = str(mode);
  if (!ACP_MODES.some((m) => m.id === id)) return {};
  return { modes: { currentModeId: id, availableModes: ACP_MODES.map((m) => ({ ...m })) } };
}

interface AcpSession {
  workspaceId: string;
  /** The session/prompt request still waiting for its turn to end. */
  prompt?: { id: RpcId; chunks: number };
  /** Goal tool calls reported as in progress. */
  goals: Set<string>;
}

export interface AcpAgentOptions {
  gateway: AcpGateway;
  /** One outgoing JSON-RPC message (the caller frames it as a line). */
  write: (msg: Json) => void;
  version: string;
  log?: (text: string) => void;
}

/** The ACP agent side: JSON-RPC from the client in, gateway ops out, gateway events back as notifications. */
export class AcpAgent {
  private readonly opts: AcpAgentOptions;
  private readonly sessions = new Map<string, AcpSession>();
  private readonly clientCalls = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  /** Dialogs put to the client and not yet answered or closed, by dialogId. */
  private readonly openDialogs = new Map<string, { sessionId: string; kind: string }>();
  private nextClientId = 1;

  constructor(opts: AcpAgentOptions) {
    this.opts = opts;
  }

  /** One line from the client. Resolves once it is handled (a prompt: once the backend took it). */
  async handleLine(line: string): Promise<void> {
    if (!line.trim()) return;
    let msg: Json;
    try {
      msg = JSON.parse(line) as Json;
    } catch {
      this.replyError(null, new RpcError(RPC.parseError, 'Parse error'));
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      this.replyError(null, new RpcError(RPC.invalidRequest, 'Invalid request'));
      return;
    }
    const id = isRpcId(msg.id) ? msg.id : undefined;
    if (typeof msg.method === 'string') {
      const params = msg.params && typeof msg.params === 'object' ? (msg.params as Json) : {};
      try {
        const result = await this.dispatch(msg.method, params, id);
        if (id !== undefined && result !== DEFERRED) this.reply(id, result ?? null);
      } catch (err) {
        if (id !== undefined) this.replyError(id, err);
        else this.log(`${msg.method}: ${errText(err)}`);
      }
      return;
    }
    // A response to a request this agent sent the client.
    if (typeof id === 'number') {
      const call = this.clientCalls.get(id);
      if (!call) return;
      this.clientCalls.delete(id);
      const error = msg.error as { message?: unknown } | undefined;
      if (error) call.reject(new Error(str(error.message) || 'The client refused the request'));
      else call.resolve(msg.result);
    }
  }

  /** An event the gateway pushed. */
  handleEvent(event: PushedEvent): void {
    const data = (event.data ?? {}) as Json;
    switch (event.event) {
      case 'acpUpdate': this.onUpdate(data); break;
      case 'acpTurnEnded': this.onTurnEnded(data); break;
      case 'dialog': void this.onDialog(data); break;
      case 'dialogClosed': this.openDialogs.delete(str(data.dialogId)); break;
      default: break;
    }
  }

  /** The gateway went away: every running prompt fails. */
  handleGatewayClosed(reason: string): void {
    for (const session of this.sessions.values()) {
      const turn = session.prompt;
      if (!turn) continue;
      session.prompt = undefined;
      this.replyError(turn.id, new RpcError(RPC.internal, `Lost the Abject backend: ${reason}`));
    }
  }

  // ── Requests from the client ─────────────────────────────────────────

  private async dispatch(method: string, params: Json, id: RpcId | undefined): Promise<unknown> {
    switch (method) {
      case 'initialize': return this.initialize();
      case 'authenticate': return {};
      case 'session/new': return this.newSession(params);
      case 'session/load': return this.loadSession(params);
      case 'session/prompt': return this.prompt(params, id);
      case 'session/cancel': await this.cancel(params); return null;
      case 'session/set_mode': return this.setMode(params);
      default:
        throw new RpcError(RPC.methodNotFound, `Method not found: ${method}`);
    }
  }

  private initialize(): Json {
    return {
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
        mcpCapabilities: { http: false, sse: false },
      },
      authMethods: [],
      agentInfo: { name: 'abject', title: 'Abject', version: this.opts.version },
    };
  }

  private async newSession(params: Json): Promise<Json> {
    const cwd = str(params.cwd);
    if (!cwd || !path.isAbsolute(cwd)) throw new RpcError(RPC.invalidParams, 'cwd must be an absolute path');
    if (Array.isArray(params.mcpServers) && params.mcpServers.length > 0) {
      this.log('MCP servers from the client are not used; Abject agents use their own tools.');
    }
    const result = await this.opts.gateway.request<Json>('acpNewSession', { cwd }, 90_000);
    const sessionId = str(result?.sessionId);
    if (!sessionId) throw new RpcError(RPC.internal, 'The backend did not open a session');
    this.track(sessionId, str(result.workspaceId));
    return { sessionId, ...modesFor(result.mode) };
  }

  private async loadSession(params: Json): Promise<Json> {
    const sessionId = str(params.sessionId);
    if (!sessionId) throw new RpcError(RPC.invalidParams, 'sessionId is required');
    const cwd = str(params.cwd);
    const result = await this.opts.gateway.request<Json>('acpLoadSession', { sessionId, ...(cwd ? { cwd } : {}) }, 90_000);
    this.track(sessionId, str(result?.workspaceId));
    const history = Array.isArray(result?.history) ? result.history : [];
    for (const h of history) {
      if (!h || typeof h !== 'object') continue;
      const entry = h as Json;
      const text = str(entry.text);
      if (!text) continue;
      const kind = entry.role === 'user' ? 'user_message_chunk' : entry.role === 'assistant' ? 'agent_message_chunk' : '';
      if (kind) this.notify(sessionId, { sessionUpdate: kind, content: { type: 'text', text } });
    }
    return { ...modesFor(result?.mode) };
  }

  private async prompt(params: Json, id: RpcId | undefined): Promise<unknown> {
    if (id === undefined) throw new RpcError(RPC.invalidRequest, 'session/prompt must be a request');
    const sessionId = str(params.sessionId);
    const session = this.session(sessionId);
    const text = promptText(params.prompt);
    if (!text) throw new RpcError(RPC.invalidParams, 'The prompt has no text (images and audio are not supported)');
    if (session.prompt) throw new RpcError(RPC.internal, 'A prompt is already running in this session');
    const turn = { id, chunks: 0 };
    session.prompt = turn;
    try {
      await this.opts.gateway.request('acpPrompt', { sessionId, text, ...this.ws(session) });
    } catch (err) {
      if (session.prompt !== turn) return DEFERRED; // its end was already answered
      session.prompt = undefined;
      throw err;
    }
    return DEFERRED; // answered by acpTurnEnded
  }

  private async cancel(params: Json): Promise<void> {
    const sessionId = str(params.sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) return;
    await this.opts.gateway.request('acpCancel', { sessionId, ...this.ws(session) });
  }

  private async setMode(params: Json): Promise<Json> {
    const sessionId = str(params.sessionId);
    const session = this.session(sessionId);
    const modeId = str(params.modeId);
    if (!ACP_MODES.some((m) => m.id === modeId)) throw new RpcError(RPC.invalidParams, `Unknown mode: ${modeId}`);
    await this.opts.gateway.request('acpSetMode', { sessionId, mode: modeId, ...this.ws(session) });
    return {};
  }

  // ── Events from the backend ──────────────────────────────────────────

  private onUpdate(data: Json): void {
    const sessionId = str(data.sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const update = (data.update ?? {}) as Json;
    if (update.kind === 'agent_message_chunk') {
      const text = str(update.text);
      if (!text) return;
      // Chat sends whole messages; keep successive ones apart.
      const turn = session.prompt;
      const sep = turn && turn.chunks > 0 ? '\n\n' : '';
      if (turn) turn.chunks++;
      this.notify(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: sep + text } });
    } else if (update.kind === 'goal') {
      const goalId = str(update.goalId);
      if (update.active === true) {
        const toolCallId = `goal-${goalId || 'current'}`;
        if (session.goals.has(toolCallId)) return;
        session.goals.add(toolCallId);
        this.notify(sessionId, { sessionUpdate: 'tool_call', toolCallId, title: 'Working on a goal', kind: 'think', status: 'in_progress' });
      } else {
        this.closeGoals(sessionId, session, 'completed', goalId ? `goal-${goalId}` : undefined);
      }
    }
  }

  private onTurnEnded(data: Json): void {
    const sessionId = str(data.sessionId);
    const session = this.sessions.get(sessionId);
    const turn = session?.prompt;
    if (!session || !turn) return;
    session.prompt = undefined;
    const outcome = str(data.outcome);
    this.closeGoals(sessionId, session, outcome === 'completed' ? 'completed' : 'failed');
    const stopReason = str(data.stopReason);
    if (STOP_REASONS.has(stopReason)) {
      this.reply(turn.id, { stopReason });
      return;
    }
    const turnId = str(data.turnId);
    this.replyError(turn.id, new RpcError(RPC.internal, str(data.error) || 'The turn failed',
      { outcome: outcome || 'failed', ...(turnId ? { turnId } : {}) }));
  }

  /** A question from a goal this session runs, put to the client as a permission request. */
  private async onDialog(data: Json): Promise<void> {
    const sessionId = str(data.sessionId);
    const dialogId = str(data.dialogId);
    if (!sessionId || !dialogId || !this.sessions.has(sessionId) || this.openDialogs.has(dialogId)) return;
    const options = permissionOptions(data);
    if (options.length === 0) return; // a question wanting typed text stays with the other surfaces
    const kind = str(data.kind);
    this.openDialogs.set(dialogId, { sessionId, kind });
    const detail = Array.isArray(data.detail) ? data.detail.filter((d): d is string => typeof d === 'string') : [];
    const text = [str(data.message), str(data.summary), str(data.resource), ...detail].filter(Boolean).join('\n');
    let outcome: Json | undefined;
    try {
      const result = await this.callClient('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: `dialog-${dialogId}`,
          title: str(data.title) || 'Permission',
          kind: 'other',
          status: 'pending',
          ...(text ? { content: [{ type: 'content', content: { type: 'text', text } }] } : {}),
          ...(str(data.resource) ? { rawInput: { resource: str(data.resource) } } : {}),
        },
        options,
      });
      outcome = (result as Json | null)?.outcome as Json | undefined;
    } catch (err) {
      this.log(`permission request: ${errText(err)}`);
    }
    if (!this.openDialogs.delete(dialogId)) return; // answered elsewhere, or closed
    const chosen = outcome?.outcome === 'selected' ? options.find((o) => o.optionId === str(outcome?.optionId)) : undefined;
    const params: Json = !chosen ? { dialogId, confirmed: false }
      : kind === 'confirm' ? { dialogId, confirmed: chosen.optionId === 'yes' }
      : { dialogId, confirmed: true, option: chosen.optionId };
    try {
      await this.opts.gateway.request('respondDialog', params);
    } catch (err) {
      this.log(`answering ${dialogId}: ${errText(err)}`);
    }
  }

  // ── Plumbing ─────────────────────────────────────────────────────────

  private track(sessionId: string, workspaceId: string): void {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      if (workspaceId) existing.workspaceId = workspaceId;
      return;
    }
    this.sessions.set(sessionId, { workspaceId, goals: new Set() });
  }

  private session(sessionId: string): AcpSession {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new RpcError(RPC.invalidParams, `Unknown session: ${sessionId || '(none)'} (open it with session/new or session/load)`);
    }
    return session;
  }

  private ws(session: AcpSession): Json {
    return session.workspaceId ? { workspaceId: session.workspaceId } : {};
  }

  private closeGoals(sessionId: string, session: AcpSession, status: 'completed' | 'failed', only?: string): void {
    for (const toolCallId of [...session.goals]) {
      if (only && toolCallId !== only) continue;
      session.goals.delete(toolCallId);
      this.notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status });
    }
  }

  private callClient(method: string, params: Json): Promise<unknown> {
    const id = this.nextClientId++;
    return new Promise((resolve, reject) => {
      this.clientCalls.set(id, { resolve, reject });
      this.opts.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  private notify(sessionId: string, update: Json): void {
    this.opts.write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
  }

  private reply(id: RpcId, result: unknown): void {
    this.opts.write({ jsonrpc: '2.0', id, result });
  }

  private replyError(id: RpcId | null, err: unknown): void {
    const e = err instanceof RpcError ? err : new RpcError(RPC.internal, errText(err));
    this.opts.write({
      jsonrpc: '2.0',
      id,
      error: { code: e.code, message: e.message, ...(e.data !== undefined ? { data: e.data } : {}) },
    });
  }

  private log(text: string): void {
    this.opts.log?.(text);
  }
}

/**
 * Run the agent on this process's stdin and stdout against a running
 * backend. Resolves when stdin ends (exit 0) or the backend goes away (exit 1).
 */
export async function runAcp(target: BackendTarget, version: string): Promise<void> {
  const log = (text: string): void => { process.stderr.write(`abject acp: ${text}\n`); };
  let agent: AcpAgent | undefined;
  let finish: (code: number) => void = () => {};
  const finished = new Promise<number>((resolve) => { finish = resolve; });

  const client = await connectClient(target, {
    onEvent: (event) => agent?.handleEvent(event),
    onClose: (reason) => {
      agent?.handleGatewayClosed(reason);
      log(`lost the backend: ${reason}`);
      finish(1);
    },
  });

  // A backend from before AcpBridge has none of the acp* ops: say so now.
  try {
    await client.request('acpListSessions', {}, 10_000);
  } catch (err) {
    if (/Unknown op/.test(errText(err))) {
      client.close();
      throw new Error('abject acp: this Abject backend has no ACP bridge; update it.');
    }
    log(`probe: ${errText(err)}`);
  }

  agent = new AcpAgent({
    gateway: client,
    write: (msg) => { process.stdout.write(`${JSON.stringify(msg)}\n`); },
    version,
    log,
  });
  const reader = new LineReader();
  process.stdout.on('error', () => finish(0)); // the client went away
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    for (const line of reader.push(chunk)) void agent?.handleLine(line);
  });
  process.stdin.on('end', () => {
    for (const line of reader.flush()) void agent?.handleLine(line);
    finish(0);
  });

  const code = await finished;
  client.close();
  process.exitCode = code;
}
