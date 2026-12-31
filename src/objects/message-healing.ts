/**
 * Provider-fault self-healing passes and compaction circuit-breaker (Takeaway 4).
 *
 * Pure, isolated helpers designed to run before model dispatch, on TaskSession
 * resume, and during reactive provider error recovery without mutating caller
 * arrays or compromising KV-cache prefixes, the learning system, or Scrum
 * parent/child delegation state.
 */

import {
  ensure,
  invariant,
  require as contractRequire,
  requireNonNegative,
  requirePositive,
} from '../core/contracts.js';
import {
  isContextOverflowError,
  isContextOverflowMessage,
  isImageRejectionError,
  isRoleOrderError,
  isThinkingPart,
  type ContentPart,
  type ExtendedContentPart,
  type ImagePart,
  type LLMMessage,
  type ModelTier,
  type ReasoningPart,
  type TextPart,
} from '../llm/provider.js';

// ── Shared Types ────────────────────────────────────────────────────────────

export interface ModelKey {
  provider?: string;
  model?: string;
  tier?: ModelTier | string;
}

export interface HealableMessage {
  role: LLMMessage['role'];
  content: string | ReadonlyArray<ContentPart | ExtendedContentPart>;
  thinking?: ReasoningPart[];
  cacheBreakpoint?: boolean;
  /** Canonical or structured origin key for the model/tier that produced this turn. */
  modelKey?: string | ModelKey;
  /** Optional flat origin metadata when callers store provider/model/tier separately. */
  provider?: string;
  model?: string;
  tier?: ModelTier | string;
}

function isContentParts(
  content: HealableMessage['content'],
): content is ReadonlyArray<ContentPart | ExtendedContentPart> {
  return Array.isArray(content);
}

function requireArray(value: unknown, message: string): void {
  contractRequire(Array.isArray(value), message);
}

export type ProviderFaultKind = 'context_overflow' | 'image_rejection' | 'role_order' | 'other';

function faultErrorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return String(error ?? '');
}

/** Classify a provider error into a self-healing pass using provider.ts classifiers. */
export function classifyProviderFault(error: unknown): ProviderFaultKind {
  const text = faultErrorText(error);
  if (isContextOverflowError(error) || (text.length > 0 && isContextOverflowMessage(text))) {
    return 'context_overflow';
  }
  if (isImageRejectionError(error) || /image[_ -]?url\b.*not supported/i.test(text)) {
    return 'image_rejection';
  }
  if (isRoleOrderError(error)) return 'role_order';
  return 'other';
}

// ── Pass 1: stripReasoning (tier / model switches) ──────────────────────────

export const REASONING_OMITTED_MARKER = '[reasoning omitted on model switch]';

export interface StripReasoningOptions {
  /**
   * Keep reasoning blocks on assistant messages that carry no origin metadata.
   * Defaults to false (fail-closed) when a targetModelKey is provided so
   * unknown-origin signatures cannot trigger provider 400 errors.
   */
  preserveUntagged?: boolean;
  /** Replacement text used only if an assistant array message contained exclusively thinking blocks. */
  emptyFallbackText?: string;
}

export interface StripReasoningResult<T extends HealableMessage = HealableMessage> {
  messages: T[];
  strippedMessages: number;
  strippedBlocks: number;
  changed: boolean;
}

/** Normalize a string or structured ModelKey into a comparable canonical key. */
export function formatModelKey(key: string | ModelKey | undefined | null): string | undefined {
  if (key === undefined || key === null) return undefined;
  if (typeof key === 'string') {
    const trimmed = key.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  const provider = key.provider?.trim() ?? '';
  const model = key.model?.trim() ?? '';
  const tier = key.tier?.trim() ?? '';
  if (!provider && !model && !tier) return undefined;
  return `${provider}|${model}|${tier}`;
}

function extractMessageModelKey(msg: HealableMessage): string | undefined {
  if (msg.modelKey !== undefined) {
    return formatModelKey(msg.modelKey);
  }
  return formatModelKey({ provider: msg.provider, model: msg.model, tier: msg.tier });
}

/**
 * Strip thinking / redacted_thinking blocks from assistant messages whose
 * `(provider, model, tier)` key differs from `targetModelKey`.
 *
 * Same-key assistant messages are returned by reference untouched so prompt
 * cache prefixes and same-tier reasoning continuity remain intact. When
 * `targetModelKey` is omitted, all assistant reasoning blocks are stripped.
 */
export function stripReasoning<T extends HealableMessage>(
  messages: readonly T[],
  targetModelKey?: string | ModelKey,
  options: StripReasoningOptions = {},
): StripReasoningResult<T> {
  requireArray(messages, 'stripReasoning requires a messages array');

  const normalizedTarget = formatModelKey(targetModelKey);
  const preserveUntagged = options.preserveUntagged === true;
  const emptyFallbackText = options.emptyFallbackText ?? REASONING_OMITTED_MARKER;

  let strippedMessages = 0;
  let strippedBlocks = 0;
  const out: T[] = new Array(messages.length);

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== 'assistant') {
      out[i] = msg;
      continue;
    }

    const hasFieldThinking = Array.isArray(msg.thinking) && msg.thinking.length > 0;
    const inlineThinkingCount = isContentParts(msg.content)
      ? msg.content.reduce<number>((n, part) => n + (isThinkingPart(part) ? 1 : 0), 0)
      : 0;

    if (!hasFieldThinking && inlineThinkingCount === 0) {
      out[i] = msg;
      continue;
    }

    if (normalizedTarget !== undefined) {
      const msgKey = extractMessageModelKey(msg);
      if (msgKey === normalizedTarget || (msgKey === undefined && preserveUntagged)) {
        out[i] = msg;
        continue;
      }
    }

    const removedCount = (hasFieldThinking ? msg.thinking!.length : 0) + inlineThinkingCount;
    strippedBlocks += removedCount;
    strippedMessages += 1;

    const cloned: Record<string, unknown> = { ...(msg as unknown as Record<string, unknown>) };
    if ('thinking' in cloned) {
      delete cloned.thinking;
    }

    if (inlineThinkingCount > 0 && isContentParts(msg.content)) {
      const remaining = msg.content.filter((part) => !isThinkingPart(part));
      cloned.content = remaining.length > 0
        ? remaining
        : [{ type: 'text', text: emptyFallbackText } satisfies TextPart];
    }

    out[i] = cloned as T;
  }

  ensure(out.length === messages.length, 'stripReasoning must preserve message count');
  ensure(strippedMessages >= 0 && strippedBlocks >= 0, 'strip counts must be non-negative');

  return {
    messages: out,
    strippedMessages,
    strippedBlocks,
    changed: strippedBlocks > 0,
  };
}

// ── Pass 2: stripImages (rejected / oversized image recovery) ───────────────

export const DEFAULT_IMAGE_STRIP_REASON = 'provider rejected image';

export interface StripImagesOptions {
  reason?: string;
  /** When set, only strip images whose estimated decoded byte size exceeds this limit. */
  maxImageBytes?: number;
  /** Optional custom diagnostic marker formatter. Defaults to `[image omitted: <reason>]`. */
  formatMarker?: (part: ImagePart, reason: string, estimatedBytes: number) => string;
}

export interface StripImagesResult<T extends HealableMessage = HealableMessage> {
  messages: T[];
  strippedImages: number;
  strippedMessages: number;
  changed: boolean;
}

/** Estimate decoded binary size in bytes of a base64-encoded ImagePart. */
export function estimateImageBytes(part: Pick<ImagePart, 'data'>): number {
  contractRequire(typeof part?.data === 'string', 'estimateImageBytes requires base64 string data');
  let raw = part.data.trim();
  const commaIdx = raw.indexOf(',');
  if (raw.startsWith('data:') && commaIdx !== -1) {
    raw = raw.slice(commaIdx + 1);
  }
  const compact = raw.replace(/\s+/g, '');
  if (compact.length === 0) return 0;
  let padding = 0;
  if (compact.endsWith('==')) padding = 2;
  else if (compact.endsWith('=')) padding = 1;
  const bytes = Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
  ensure(bytes >= 0, 'estimated image bytes must be non-negative');
  return bytes;
}

/** Return true if any message in the array contains an ImagePart. */
export function hasImageParts(messages: readonly HealableMessage[]): boolean {
  requireArray(messages, 'hasImageParts requires a messages array');
  for (const msg of messages) {
    if (isContentParts(msg.content) && msg.content.some((p) => p.type === 'image')) {
      return true;
    }
  }
  return false;
}

/**
 * Replace rejected or oversized image ContentParts with diagnostic text markers
 * (`[image omitted: <reason>]`). Untouched messages keep their original reference.
 */
export function stripImages<T extends HealableMessage>(
  messages: readonly T[],
  reasonOrOptions?: string | StripImagesOptions,
): StripImagesResult<T> {
  requireArray(messages, 'stripImages requires a messages array');

  const opts: StripImagesOptions = typeof reasonOrOptions === 'string'
    ? { reason: reasonOrOptions }
    : (reasonOrOptions ?? {});
  const reason = (opts.reason?.trim() || DEFAULT_IMAGE_STRIP_REASON);
  if (opts.maxImageBytes !== undefined) {
    requireNonNegative(opts.maxImageBytes, 'maxImageBytes');
  }
  const formatMarker = opts.formatMarker ?? ((_part, r) => `[image omitted: ${r}]`);

  let strippedImages = 0;
  let strippedMessages = 0;
  const out: T[] = new Array(messages.length);

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!isContentParts(msg.content)) {
      out[i] = msg;
      continue;
    }

    let msgStripped = 0;
    let nextParts: Array<ContentPart | ExtendedContentPart> | undefined;

    for (let j = 0; j < msg.content.length; j++) {
      const part = msg.content[j];
      if (part.type === 'image') {
        const estBytes = estimateImageBytes(part);
        const shouldStrip = opts.maxImageBytes === undefined || estBytes > opts.maxImageBytes;
        if (shouldStrip) {
          const parts = nextParts ?? msg.content.slice(0, j);
          nextParts = parts;
          parts.push({ type: 'text', text: formatMarker(part, reason, estBytes) } satisfies TextPart);
          msgStripped += 1;
          continue;
        }
      }
      if (nextParts) { nextParts.push(part); }
    }

    if (msgStripped > 0 && nextParts) {
      strippedImages += msgStripped;
      strippedMessages += 1;
      out[i] = { ...msg, content: nextParts } as T;
    } else {
      out[i] = msg;
    }
  }

  ensure(out.length === messages.length, 'stripImages must preserve message count');
  if (opts.maxImageBytes === undefined) {
    ensure(!hasImageParts(out), 'stripImages without maxImageBytes must remove all image parts');
  }

  return {
    messages: out,
    strippedImages,
    strippedMessages,
    changed: strippedImages > 0,
  };
}

// ── Pass 3: repairToolPairs (TaskSession resume & pre-flight role repair) ───

export const INTERRUPTED_CHILD_ERROR = 'Interrupted child: inspect its session before continuing';

export interface ChildDelegationRecord {
  taskId: string;
  agentId?: string;
  agentName?: string;
  status: string; // 'pending' | 'running' | 'done' | 'error' | ...
  error?: string;
  result?: unknown;
  sessionId?: string;
}

export interface ReconcileChildrenResult<C extends ChildDelegationRecord = ChildDelegationRecord> {
  children: C[];
  interrupted: C[];
  preservedDone: number;
  changed: boolean;
}

/**
 * Reconcile persisted parent/child delegation records on TaskSession resume.
 *
 * Completed ('done') children and already-failed ('error' with error detail)
 * children are preserved intact so Scrum and multi-agent parent tasks do not
 * lose prior outcomes; unfinished children are marked 'error' with
 * INTERRUPTED_CHILD_ERROR.
 */
export function reconcileChildren<C extends ChildDelegationRecord>(
  children: readonly C[],
): ReconcileChildrenResult<C> {
  requireArray(children, 'reconcileChildren requires a children array');

  const out: C[] = new Array(children.length);
  const interrupted: C[] = [];
  let preservedDone = 0;
  let changed = false;

  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    contractRequire(typeof child.taskId === 'string' && child.taskId.length > 0, 'child.taskId must be non-empty');

    if (child.status === 'done') {
      preservedDone += 1;
      if (child.error !== undefined) {
        const cleaned = { ...child, error: undefined } as C;
        out[i] = cleaned;
        changed = true;
      } else {
        out[i] = child;
      }
      continue;
    }

    if (child.status === 'error' && typeof child.error === 'string' && child.error.trim().length > 0) {
      out[i] = child;
      continue;
    }

    const reconciled: C = {
      ...child,
      status: 'error',
      error: INTERRUPTED_CHILD_ERROR,
    };
    out[i] = reconciled;
    interrupted.push(reconciled);
    changed = true;
  }

  ensure(out.length === children.length, 'reconcileChildren must preserve child count');
  return { children: out, interrupted, preservedDone, changed };
}

export interface RepairToolPairsOptions {
  /** Synthetic observation text appended when a conversation ends on an assistant turn. */
  danglingAssistantNotice?: string;
  /** Synthetic observation inserted between two consecutive assistant turns. */
  missingObservationNotice?: string;
  /** Leading user prompt inserted if non-system history begins with an assistant turn. */
  leadingUserNotice?: string;
}

export interface RepairToolPairsReport {
  repairedDanglingAssistant: number;
  mergedConsecutiveUsers: number;
  insertedMissingObservations: number;
  insertedLeadingUser: number;
  relocatedSystemMessages: number;
  notifiedInterruptedChildren: number;
}

export interface RepairToolPairsResult<
  T extends HealableMessage = HealableMessage,
  C extends ChildDelegationRecord = ChildDelegationRecord,
> {
  messages: T[];
  reconciledChildren: C[];
  interruptedChildren: C[];
  repairs: RepairToolPairsReport;
  changed: boolean;
}

const DEFAULT_DANGLING_ASSISTANT_NOTICE =
  '[Recovered session state: the previous assistant turn had no recorded observation before interruption. Re-verify live state before repeating actions.]';
const DEFAULT_MISSING_OBSERVATION_NOTICE =
  '[Recovered state: missing observation between consecutive assistant turns. Re-verify live state before repeating actions.]';
const DEFAULT_LEADING_USER_NOTICE = '[Resumed session context]';

function contentToText(content: HealableMessage['content']): string {
  if (typeof content === 'string') return content;
  return content
    .map((p) => (p.type === 'text' ? p.text : ''))
    .filter(Boolean)
    .join('\n');
}

function mergeMessageContent(
  first: HealableMessage['content'],
  second: HealableMessage['content'],
): HealableMessage['content'] {
  if (typeof first === 'string' && typeof second === 'string') {
    if (first.length === 0) return second;
    if (second.length === 0) return first;
    return `${first}\n\n${second}`;
  }
  const left: Array<ContentPart | ExtendedContentPart> = typeof first === 'string'
    ? (first.length > 0 ? [{ type: 'text', text: first }] : [])
    : [...first];
  const right: Array<ContentPart | ExtendedContentPart> = typeof second === 'string'
    ? (second.length > 0 ? [{ type: 'text', text: second }] : [])
    : [...second];
  if (left.length > 0 && right.length > 0) {
    const lastLeft = left[left.length - 1];
    const firstRight = right[0];
    if (lastLeft.type === 'text' && firstRight.type === 'text') {
      left[left.length - 1] = { type: 'text', text: `${lastLeft.text}\n\n${firstRight.text}` };
      return [...left, ...right.slice(1)];
    }
  }
  return [...left, ...right];
}

function formatInterruptedChildrenNote(children: readonly ChildDelegationRecord[]): string {
  const lines = children.map((c) => {
    const label = c.agentName ? `${c.agentName} (${c.taskId})` : c.taskId;
    const sessionSuffix = c.sessionId ? ` [session ${c.sessionId}]` : '';
    return `- ${label}${sessionSuffix}: ${c.error ?? INTERRUPTED_CHILD_ERROR}`;
  });
  return `[Interrupted child delegations reconciled on resume:\n${lines.join('\n')}]`;
}

/**
 * Repair conversation structure on TaskSession resume and pre-flight before
 * model dispatch:
 * - Reconciles unfinished parent/child `stored.children` records.
 * - Relocates stray mid-conversation system messages while preserving all
 *   leading system messages (static + dynamic/knowledge prompts).
 * - Enforces strict user/assistant alternation (merges adjacent user turns,
 *   inserts missing observations between adjacent assistant turns, and ensures
 *   the first non-system turn is a user turn).
 * - Appends a synthetic user observation when the conversation ends on a
 *   dangling assistant turn or has newly interrupted child delegations.
 *
 * Pure and idempotent: an already-valid conversation with no unfinished
 * children is returned untouched (`changed: false`).
 */
export function repairToolPairs<
  T extends HealableMessage = HealableMessage,
  C extends ChildDelegationRecord = ChildDelegationRecord,
>(
  messages: readonly T[],
  pendingChildren?: readonly C[],
  options: RepairToolPairsOptions = {},
): RepairToolPairsResult<T, C> {
  requireArray(messages, 'repairToolPairs requires a messages array');
  if (pendingChildren !== undefined) {
    requireArray(pendingChildren, 'pendingChildren must be an array when provided');
  }

  const danglingNotice = options.danglingAssistantNotice ?? DEFAULT_DANGLING_ASSISTANT_NOTICE;
  const missingObsNotice = options.missingObservationNotice ?? DEFAULT_MISSING_OBSERVATION_NOTICE;
  const leadingUserNotice = options.leadingUserNotice ?? DEFAULT_LEADING_USER_NOTICE;

  const childResult = pendingChildren
    ? reconcileChildren(pendingChildren)
    : { children: [] as C[], interrupted: [] as C[], preservedDone: 0, changed: false };

  const repairs: RepairToolPairsReport = {
    repairedDanglingAssistant: 0,
    mergedConsecutiveUsers: 0,
    insertedMissingObservations: 0,
    insertedLeadingUser: 0,
    relocatedSystemMessages: 0,
    notifiedInterruptedChildren: 0,
  };

  // 1. Preserve all contiguous leading system messages verbatim.
  let systemEnd = 0;
  while (systemEnd < messages.length && messages[systemEnd].role === 'system') {
    systemEnd += 1;
  }
  const leadingSystems = messages.slice(0, systemEnd);

  // 2. Repair non-system body for role order and alternation.
  const body: T[] = [];
  let messagesChanged = false;

  for (let i = systemEnd; i < messages.length; i++) {
    let current = messages[i];

    if (current.role === 'system') {
      const prefixedContent = typeof current.content === 'string'
        ? `[System note] ${current.content}`
        : [{ type: 'text', text: '[System note]' } satisfies TextPart, ...current.content];
      current = { ...current, role: 'user', content: prefixedContent } as T;
      repairs.relocatedSystemMessages += 1;
      messagesChanged = true;
    }

    if (body.length === 0) {
      if (current.role === 'assistant') {
        body.push({ role: 'user', content: leadingUserNotice } as T);
        repairs.insertedLeadingUser += 1;
        messagesChanged = true;
      }
      body.push(current);
      continue;
    }

    const prev = body[body.length - 1];
    if (prev.role === 'user' && current.role === 'user') {
      const merged: T = {
        ...prev,
        content: mergeMessageContent(prev.content, current.content),
        ...(prev.cacheBreakpoint || current.cacheBreakpoint ? { cacheBreakpoint: true } : {}),
      } as T;
      body[body.length - 1] = merged;
      repairs.mergedConsecutiveUsers += 1;
      messagesChanged = true;
      continue;
    }

    if (prev.role === 'assistant' && current.role === 'assistant') {
      body.push({ role: 'user', content: missingObsNotice } as T);
      repairs.insertedMissingObservations += 1;
      messagesChanged = true;
      body.push(current);
      continue;
    }

    body.push(current);
  }

  // 3. Reconcile dangling trailing assistant turn and interrupted children.
  const unmentionedInterrupted = childResult.interrupted.filter((child) => {
    const last = body[body.length - 1];
    if (!last || last.role !== 'user') return true;
    return !contentToText(last.content).includes(child.taskId);
  });
  const childNote = unmentionedInterrupted.length > 0
    ? formatInterruptedChildrenNote(unmentionedInterrupted)
    : undefined;

  const endsWithAssistant = body.length > 0 && body[body.length - 1].role === 'assistant';
  if (endsWithAssistant) {
    const combined = childNote ? `${danglingNotice}\n\n${childNote}` : danglingNotice;
    body.push({ role: 'user', content: combined } as T);
    repairs.repairedDanglingAssistant += 1;
    if (childNote) repairs.notifiedInterruptedChildren = unmentionedInterrupted.length;
    messagesChanged = true;
  } else if (childNote) {
    if (body.length > 0 && body[body.length - 1].role === 'user') {
      const last = body[body.length - 1];
      body[body.length - 1] = {
        ...last,
        content: mergeMessageContent(last.content, childNote),
      } as T;
    } else {
      body.push({ role: 'user', content: childNote } as T);
    }
    repairs.notifiedInterruptedChildren = unmentionedInterrupted.length;
    messagesChanged = true;
  }

  const out: T[] = messagesChanged ? [...leadingSystems, ...body] : [...messages];

  // Postcondition checks: leading systems intact, strict alternation, no dangling assistant.
  for (let i = leadingSystems.length; i < out.length; i++) {
    ensure(out[i].role !== 'system', 'repairToolPairs must not leave stray system messages in body');
    if (i > leadingSystems.length) {
      ensure(out[i].role !== out[i - 1].role, 'repairToolPairs must enforce strict role alternation');
    }
  }
  if (out.length > leadingSystems.length) {
    ensure(out[leadingSystems.length].role === 'user', 'first non-system turn must be user');
    ensure(out[out.length - 1].role === 'user', 'conversation must not end on a dangling assistant turn');
  }

  return {
    messages: out,
    reconciledChildren: childResult.children,
    interruptedChildren: childResult.interrupted,
    repairs,
    changed: messagesChanged || childResult.changed,
  };
}

// ── Pass 4: CompactionCircuitBreaker ('rejected_compaction') ────────────────

export const DEFAULT_MIN_COMPACTION_REDUCTION = 0.15;
export const DEFAULT_MAX_CONSECUTIVE_OVERFLOWS = 2;
const REDUCTION_EPSILON = 1e-9;

export interface CompactionCircuitBreakerConfig {
  /** Minimum fractional token/char reduction required (default 0.15 = 15%). */
  minReductionRatio?: number;
  /** Consecutive overflow-after-compaction cycles before tripping (default 2). */
  maxConsecutiveOverflows?: number;
}

export type CompactionTripTrigger =
  | 'compression_error'
  | 'insufficient_reduction'
  | 'consecutive_overflows';

export interface CompactionDecision {
  allowed: boolean;
  reason?: 'rejected_compaction';
  trigger?: CompactionTripTrigger;
  detail?: string;
  fallback: 'llm' | 'local_truncation';
}

export interface CompactionTripState {
  tripped: boolean;
  reason?: 'rejected_compaction';
  trigger?: CompactionTripTrigger;
  detail?: string;
  fallback: 'llm' | 'local_truncation';
  attempts: number;
  consecutiveOverflows: number;
  lastReductionRatio?: number;
  trippedAt?: number;
}

export interface CompactionCircuitBreakerSnapshot {
  version: 1;
  tripped: boolean;
  reason?: 'rejected_compaction';
  trigger?: CompactionTripTrigger;
  detail?: string;
  attempts: number;
  consecutiveOverflows: number;
  compactedSinceLastTurn: boolean;
  lastReductionRatio?: number;
  trippedAt?: number;
}

/**
 * Circuit-breaker that halts LLM.compress billing loops when summarization is
 * failing, ineffective (<15% reduction), or followed by repeated context
 * overflows, switching callers to deterministic local truncation.
 */
export class CompactionCircuitBreaker {
  readonly minReductionRatio: number;
  readonly maxConsecutiveOverflows: number;

  private tripped = false;
  private reason?: 'rejected_compaction';
  private trigger?: CompactionTripTrigger;
  private detail?: string;
  private attempts = 0;
  private consecutiveOverflows = 0;
  private compactedSinceLastTurn = false;
  private lastReductionRatio?: number;
  private trippedAt?: number;

  constructor(config: CompactionCircuitBreakerConfig = {}) {
    const minRatio = config.minReductionRatio ?? DEFAULT_MIN_COMPACTION_REDUCTION;
    const maxOverflows = config.maxConsecutiveOverflows ?? DEFAULT_MAX_CONSECUTIVE_OVERFLOWS;
    contractRequire(minRatio > 0 && minRatio < 1, 'minReductionRatio must be in (0, 1)');
    contractRequire(
      Number.isInteger(maxOverflows) && maxOverflows >= 1,
      'maxConsecutiveOverflows must be a positive integer',
    );
    this.minReductionRatio = minRatio;
    this.maxConsecutiveOverflows = maxOverflows;
    this.checkInvariants();
  }

  /** Check whether another LLM.compress call is allowed or should fall back to local truncation. */
  canCompact(): CompactionDecision {
    this.checkInvariants();
    if (this.tripped) {
      return {
        allowed: false,
        reason: 'rejected_compaction',
        trigger: this.trigger,
        detail: this.detail,
        fallback: 'local_truncation',
      };
    }
    return { allowed: true, fallback: 'llm' };
  }

  isTripped(): boolean {
    return this.tripped;
  }

  getState(): CompactionTripState {
    this.checkInvariants();
    return {
      tripped: this.tripped,
      reason: this.reason,
      trigger: this.trigger,
      detail: this.detail,
      fallback: this.tripped ? 'local_truncation' : 'llm',
      attempts: this.attempts,
      consecutiveOverflows: this.consecutiveOverflows,
      lastReductionRatio: this.lastReductionRatio,
      trippedAt: this.trippedAt,
    };
  }

  /** Record an LLM.compress call that completed with before/after token or character sizes. */
  recordCompactionSuccess(beforeSize: number, afterSize: number): CompactionTripState {
    requirePositive(beforeSize, 'beforeSize');
    requireNonNegative(afterSize, 'afterSize');

    this.attempts += 1;
    const reductionRatio = (beforeSize - afterSize) / beforeSize;
    this.lastReductionRatio = reductionRatio;
    this.compactedSinceLastTurn = true;

    if (reductionRatio + REDUCTION_EPSILON < this.minReductionRatio) {
      const pct = (reductionRatio * 100).toFixed(1);
      const minPct = (this.minReductionRatio * 100).toFixed(0);
      this.trip(
        'insufficient_reduction',
        `LLM.compress reduced context by ${pct}% (${beforeSize} -> ${afterSize}), below ${minPct}% threshold`,
      );
    }

    this.checkInvariants();
    return this.getState();
  }

  /** Record an LLM.compress failure; trips immediately to prevent retry billing loops. */
  recordCompactionFailure(error: unknown): CompactionTripState {
    this.attempts += 1;
    const message = error instanceof Error ? error.message : String(error ?? 'unknown error');
    this.trip('compression_error', `LLM.compress failed: ${message}`);
    this.checkInvariants();
    return this.getState();
  }

  /**
   * Record a provider context-overflow error. When it follows a compaction
   * attempt (`afterCompaction` defaults to whether a compaction ran since the
   * last successful turn), increments the consecutive overflow counter and
   * trips once `maxConsecutiveOverflows` is reached.
   */
  recordContextOverflow(options?: { afterCompaction?: boolean }): CompactionTripState {
    const afterCompaction = options?.afterCompaction ?? this.compactedSinceLastTurn;
    if (afterCompaction) {
      this.consecutiveOverflows += 1;
      this.compactedSinceLastTurn = false;
      if (this.consecutiveOverflows >= this.maxConsecutiveOverflows) {
        this.trip(
          'consecutive_overflows',
          `Context overflow persisted across ${this.consecutiveOverflows} consecutive compaction cycles`,
        );
      }
    }
    this.checkInvariants();
    return this.getState();
  }

  /** Record a successful model turn, resetting the consecutive overflow streak. */
  recordTurnSuccess(): void {
    this.consecutiveOverflows = 0;
    this.compactedSinceLastTurn = false;
    this.checkInvariants();
  }

  /** Explicitly clear tripped state and counters. */
  reset(): void {
    this.tripped = false;
    this.reason = undefined;
    this.trigger = undefined;
    this.detail = undefined;
    this.attempts = 0;
    this.consecutiveOverflows = 0;
    this.compactedSinceLastTurn = false;
    this.lastReductionRatio = undefined;
    this.trippedAt = undefined;
    this.checkInvariants();
  }

  /** Serialize state for TaskSession checkpointing. */
  toSnapshot(): CompactionCircuitBreakerSnapshot {
    this.checkInvariants();
    return {
      version: 1,
      tripped: this.tripped,
      reason: this.reason,
      trigger: this.trigger,
      detail: this.detail,
      attempts: this.attempts,
      consecutiveOverflows: this.consecutiveOverflows,
      compactedSinceLastTurn: this.compactedSinceLastTurn,
      lastReductionRatio: this.lastReductionRatio,
      trippedAt: this.trippedAt,
    };
  }

  /** Restore a breaker from a TaskSession snapshot. */
  static fromSnapshot(
    snapshot: CompactionCircuitBreakerSnapshot,
    config: CompactionCircuitBreakerConfig = {},
  ): CompactionCircuitBreaker {
    contractRequire(snapshot !== null && typeof snapshot === 'object', 'snapshot must be an object');
    contractRequire(snapshot.version === 1, 'unsupported CompactionCircuitBreaker snapshot version');
    const breaker = new CompactionCircuitBreaker(config);
    breaker.tripped = snapshot.tripped === true;
    breaker.reason = breaker.tripped ? (snapshot.reason ?? 'rejected_compaction') : undefined;
    breaker.trigger = breaker.tripped ? (snapshot.trigger ?? 'compression_error') : undefined;
    breaker.detail = breaker.tripped ? (snapshot.detail ?? 'Restored tripped circuit-breaker') : undefined;
    breaker.attempts = Math.max(0, Math.floor(snapshot.attempts ?? 0));
    breaker.consecutiveOverflows = Math.max(0, Math.floor(snapshot.consecutiveOverflows ?? 0));
    breaker.compactedSinceLastTurn = snapshot.compactedSinceLastTurn === true;
    breaker.lastReductionRatio = typeof snapshot.lastReductionRatio === 'number'
      ? snapshot.lastReductionRatio
      : undefined;
    breaker.trippedAt = breaker.tripped && typeof snapshot.trippedAt === 'number'
      ? snapshot.trippedAt
      : undefined;
    breaker.checkInvariants();
    return breaker;
  }

  checkInvariants(): void {
    invariant(this.minReductionRatio > 0 && this.minReductionRatio < 1, 'minReductionRatio must stay in (0, 1)');
    invariant(
      Number.isInteger(this.maxConsecutiveOverflows) && this.maxConsecutiveOverflows >= 1,
      'maxConsecutiveOverflows must remain a positive integer',
    );
    invariant(this.attempts >= 0, 'attempts must be non-negative');
    invariant(this.consecutiveOverflows >= 0, 'consecutiveOverflows must be non-negative');
    if (this.tripped) {
      invariant(this.reason === 'rejected_compaction', 'tripped breaker must carry reason rejected_compaction');
      invariant(this.trigger !== undefined, 'tripped breaker must carry a trigger');
      invariant(typeof this.detail === 'string' && this.detail.length > 0, 'tripped breaker must carry detail');
    } else {
      invariant(this.reason === undefined && this.trigger === undefined, 'closed breaker must have no trip metadata');
    }
  }

  private trip(trigger: CompactionTripTrigger, detail: string): void {
    if (this.tripped) return; // Preserve the original root-cause trip reason.
    this.tripped = true;
    this.reason = 'rejected_compaction';
    this.trigger = trigger;
    this.detail = detail;
    this.trippedAt = Date.now();
  }
}
