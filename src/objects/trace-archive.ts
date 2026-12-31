/**
 * Out-of-tree immutable, append-only, sha256 content-addressed and hash-chained
 * lossless execution trace archive (Takeaway 2).
 *
 * Stored completely outside agent-readable working context (never exposed via
 * `res-N` / `obs-N` payload handles or `read_chunk`), so `AgentAbject` and
 * `TaskReviewer` always evaluate the full unpruned execution record even after
 * `prune_context` or overflow compaction.
 */

import { createHash } from 'node:crypto';
import {
  require as contractRequire,
  ensure,
  invariant,
  requireNonEmpty,
  requireNonNegative,
} from '../core/contracts.js';

export const TRACE_ARCHIVE_VERSION = 1 as const;
export const GENESIS_HASH = ('sha256:' + '0'.repeat(64)) as ContentHash;
export const DEFAULT_PRESERVE_RECENT_TURNS = 2;
export const DEFAULT_MAX_ARCHIVED_TASKS = 100;

export type ContentHash = `sha256:${string}`;

export type TraceRecordKind =
  | 'system'
  | 'observation'
  | 'assistant'
  | 'prediction'
  | 'prune'
  | 'compaction'
  | 'event';

/**
 * Structurally compatible with `ContentPart` in `src/llm/provider.ts`.
 * Kept self-contained to avoid circular imports with `agent-abject.ts`.
 */
export type TraceContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: string; data: string }
  | { type: 'thinking'; thinking: string; signature?: string; redacted?: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'reasoning'; text?: string; summary?: string; encrypted?: string }
  | { type: string; [key: string]: unknown };

export type TraceMessageContent = string | ReadonlyArray<TraceContentPart>;

export interface TraceUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
  readonly costUsd?: number;
  readonly model?: string;
  readonly provider?: string;
  readonly tier?: string;
}

/**
 * Structurally compatible with `PredictionRecord` in `src/objects/agent-abject.ts`.
 * Preserves every learning-system field verbatim.
 */
export interface TracePredictionRecord {
  readonly step: number;
  readonly expect: string;
  readonly confidence: 'sure' | 'likely' | 'guess' | string;
  readonly expectOutcome?: 'success' | 'failure' | string;
  readonly basis?: ReadonlyArray<{ readonly id: string; readonly why: string }>;
  readonly patterns?: ReadonlyArray<{ readonly id: string; readonly why: string }>;
  readonly lastPrediction?: {
    readonly verdict: 'held' | 'missed' | 'unclear' | string;
    readonly learned: string;
  };
  readonly actualSummary?: string;
}

export interface TraceSystemPayload {
  readonly blocks: ReadonlyArray<{
    readonly key: string;
    readonly stable: boolean;
    readonly contentHash: ContentHash;
    readonly charLength: number;
  }>;
  readonly taskPromptHash?: ContentHash;
}

export interface TraceObservationPayload {
  readonly role: 'user';
  readonly step: number;
  readonly contentHash: ContentHash;
  readonly charLength: number;
  readonly agentHandle?: string;
  readonly phase?: string;
  readonly hasImages: boolean;
}

export interface TraceThinkingRef {
  readonly type: string;
  readonly contentHash: ContentHash;
  readonly signature?: string;
}

export interface TraceAssistantPayload {
  readonly role: 'assistant';
  readonly step: number;
  readonly rawContentHash: ContentHash;
  readonly charLength: number;
  readonly thinkingRefs: ReadonlyArray<TraceThinkingRef>;
  readonly actions?: ReadonlyArray<Record<string, unknown>>;
  readonly usage?: TraceUsage;
}

export interface TracePredictionPayload {
  readonly prediction: TracePredictionRecord;
}

export interface TracePrunePayload {
  readonly step: number;
  readonly dropHandles: ReadonlyArray<string>;
  readonly dropBeforeStep?: number;
  readonly summary?: string;
  readonly prunedCount: number;
  readonly tombstones: ReadonlyArray<string>;
  readonly droppedContentHashes: ReadonlyArray<ContentHash>;
  readonly reason?: string;
}

export interface TraceCompactionPayload {
  readonly step: number;
  readonly strategy: string;
  readonly beforeTokens?: number;
  readonly afterTokens?: number;
  readonly summaryHash?: ContentHash;
  readonly archivedRange?: { readonly fromIndex: number; readonly toIndex: number };
}

export interface TraceEventPayload {
  readonly step?: number;
  readonly eventType: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface TracePayloadMap {
  system: TraceSystemPayload;
  observation: TraceObservationPayload;
  assistant: TraceAssistantPayload;
  prediction: TracePredictionPayload;
  prune: TracePrunePayload;
  compaction: TraceCompactionPayload;
  event: TraceEventPayload;
}

export interface TraceRecord<K extends TraceRecordKind = TraceRecordKind> {
  readonly seq: number;
  readonly timestamp: number;
  readonly taskId: string;
  readonly step?: number;
  readonly kind: K;
  readonly prevHash: ContentHash;
  readonly hash: ContentHash;
  readonly payload: TracePayloadMap[K];
}

export interface TraceArchiveSnapshot {
  readonly version: typeof TRACE_ARCHIVE_VERSION;
  readonly taskId: string;
  readonly createdAt: number;
  readonly headHash: ContentHash;
  readonly records: ReadonlyArray<TraceRecord>;
  readonly blobs: Readonly<Record<string, string>>;
}

export interface TraceIntegrityResult {
  readonly valid: boolean;
  readonly recordCount: number;
  readonly blobCount: number;
  readonly headHash: ContentHash;
  readonly errors: ReadonlyArray<string>;
}

export interface LosslessTranscriptOptions {
  readonly maxChars?: number;
  readonly includeSystem?: boolean;
  readonly includeThinking?: boolean;
  readonly includeUsage?: boolean;
  readonly includePruneEvents?: boolean;
  readonly includePredictions?: boolean;
}

export interface UnprunedTraceMessage {
  readonly seq: number;
  readonly role: 'system' | 'user' | 'assistant';
  readonly step?: number;
  readonly content: string;
  readonly thinking?: ReadonlyArray<string>;
  readonly agentHandle?: string;
  readonly usage?: TraceUsage;
}

export interface RecordSystemInput {
  readonly blocks: ReadonlyArray<{ readonly key: string; readonly stable: boolean; readonly content: string }>;
  readonly taskPrompt?: string;
  readonly timestamp?: number;
}

export interface RecordObservationInput {
  readonly step: number;
  readonly content: TraceMessageContent;
  readonly agentHandle?: string;
  readonly phase?: string;
  readonly timestamp?: number;
}

export interface RecordAssistantInput {
  readonly step: number;
  readonly content: TraceMessageContent;
  readonly actions?: ReadonlyArray<Record<string, unknown>>;
  readonly usage?: TraceUsage;
  readonly timestamp?: number;
}

export interface RecordPruneInput {
  readonly step: number;
  readonly dropHandles?: ReadonlyArray<string>;
  readonly dropBeforeStep?: number;
  readonly summary?: string;
  readonly prunedCount: number;
  readonly tombstones: ReadonlyArray<string>;
  readonly droppedContentHashes: ReadonlyArray<ContentHash>;
  readonly reason?: string;
  readonly timestamp?: number;
}

export interface RecordCompactionInput {
  readonly step: number;
  readonly strategy: string;
  readonly beforeTokens?: number;
  readonly afterTokens?: number;
  readonly summary?: string;
  readonly archivedRange?: { readonly fromIndex: number; readonly toIndex: number };
  readonly timestamp?: number;
}

export interface RecordEventInput {
  readonly step?: number;
  readonly eventType: string;
  readonly detail: Record<string, unknown>;
  readonly timestamp?: number;
}

export interface PrunableMessage {
  readonly role: 'system' | 'user' | 'assistant' | string;
  readonly content: TraceMessageContent;
  readonly step?: number;
  readonly handle?: string;
  readonly handles?: ReadonlyArray<string>;
  readonly [key: string]: unknown;
}

export interface PruneContextRequest {
  readonly dropHandles?: ReadonlyArray<string>;
  readonly dropBeforeStep?: number;
  readonly summary?: string;
  readonly reason?: string;
}

export interface PruneOptions {
  readonly currentStep: number;
  readonly preserveRecentTurns?: number;
  readonly timestamp?: number;
}

export interface PruneResult<M extends PrunableMessage = PrunableMessage> {
  readonly messages: M[];
  readonly prunedCount: number;
  readonly preservedCount: number;
  readonly tombstones: ReadonlyArray<string>;
  readonly droppedSteps: ReadonlyArray<number>;
  readonly droppedHandles: ReadonlyArray<string>;
  readonly skippedProtected: ReadonlyArray<string>;
  readonly record: TraceRecord<'prune'>;
}

const CONTENT_HASH_RE = /^sha256:[0-9a-f]{64}$/;

/**
 * Deterministic JSON serialization with lexicographically sorted object keys.
 * Omits `undefined` object properties (matching `JSON.stringify`) so hashes
 * stay stable across snapshot export/import cycles.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',') + ']';
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter(k => record[k] !== undefined)
    .sort();
  const entries = keys.map(k => `${JSON.stringify(k)}:${canonicalJson(record[k])}`);
  return '{' + entries.join(',') + '}';
}

export function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

export function contentAddress(data: string): ContentHash {
  return `sha256:${sha256Hex(data)}`;
}

export function isContentHash(value: string): value is ContentHash {
  return CONTENT_HASH_RE.test(value);
}

/**
 * Identifies archive-internal identifiers (`sha256:...` or `trace:...`) so
 * callers can enforce that agent-facing `read_chunk` / payload lookups never
 * cross into the out-of-tree archive.
 */
export function isArchiveInternalRef(ref: string): boolean {
  return ref.startsWith('sha256:') || ref.startsWith('trace:');
}

/**
 * Format the compact tombstone placed into working conversation history when
 * a message is pruned via `prune_context`.
 */
export function formatPruneTombstone(step: number, handle?: string, summary?: string): string {
  requireNonNegative(step, 'step');
  const handlePart = handle ? ` (handle ${handle})` : '';
  const base = `[pruned step ${step}${handlePart} — archived]`;
  const trimmedSummary = summary?.trim();
  return trimmedSummary ? `${base} ${trimmedSummary}` : base;
}

function deepClone<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => deepClone(item)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) out[k] = deepClone(v);
  }
  return out as T;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
  } else {
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

function serializeMessageContent(content: TraceMessageContent): {
  serialized: string;
  hasImages: boolean;
  thinkingParts: Array<{ type: string; text: string; signature?: string }>;
} {
  if (typeof content === 'string') {
    return { serialized: content, hasImages: false, thinkingParts: [] };
  }
  let hasImages = false;
  const thinkingParts: Array<{ type: string; text: string; signature?: string }> = [];
  for (const part of content) {
    if (part.type === 'image') {
      hasImages = true;
    } else if (part.type === 'thinking') {
      const text = typeof part.thinking === 'string'
        ? part.thinking
        : typeof part.redacted === 'string'
          ? `[redacted:${part.redacted}]`
          : '';
      thinkingParts.push({
        type: 'thinking',
        text,
        signature: typeof part.signature === 'string' ? part.signature : undefined,
      });
    } else if (part.type === 'redacted_thinking') {
      thinkingParts.push({
        type: 'redacted_thinking',
        text: typeof part.data === 'string' ? part.data : '[redacted]',
      });
    } else if (part.type === 'reasoning') {
      const text = typeof part.text === 'string'
        ? part.text
        : typeof part.summary === 'string'
          ? part.summary
          : '';
      thinkingParts.push({ type: 'reasoning', text });
    }
  }
  return {
    serialized: canonicalJson(content),
    hasImages,
    thinkingParts,
  };
}

function renderStoredContentForTranscript(raw: string): string {
  if (!raw.startsWith('[')) return raw;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return raw;
    const lines: string[] = [];
    for (const part of parsed as TraceContentPart[]) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string') {
        lines.push(part.text);
      } else if (part.type === 'image') {
        const media = typeof part.mediaType === 'string' ? part.mediaType : 'unknown';
        const bytes = typeof part.data === 'string' ? part.data.length : 0;
        lines.push(`[image ${media}, ${bytes} base64 chars]`);
      } else if (part.type === 'thinking' || part.type === 'redacted_thinking' || part.type === 'reasoning') {
        // Thinking parts are rendered separately when includeThinking is enabled.
        continue;
      } else {
        lines.push(canonicalJson(part));
      }
    }
    return lines.length > 0 ? lines.join('\n') : raw;
  } catch {
    return raw;
  }
}

function computeRecordHash(
  seq: number,
  timestamp: number,
  taskId: string,
  step: number | undefined,
  kind: TraceRecordKind,
  prevHash: ContentHash,
  payload: TracePayloadMap[TraceRecordKind],
): ContentHash {
  return contentAddress(
    canonicalJson({ seq, timestamp, taskId, step, kind, prevHash, payload }),
  );
}

function extractBlobRefsFromRecord(record: TraceRecord): ContentHash[] {
  const refs: ContentHash[] = [];
  switch (record.kind) {
    case 'system': {
      const p = record.payload as TraceSystemPayload;
      for (const b of p.blocks) refs.push(b.contentHash);
      if (p.taskPromptHash) refs.push(p.taskPromptHash);
      break;
    }
    case 'observation': {
      const p = record.payload as TraceObservationPayload;
      refs.push(p.contentHash);
      break;
    }
    case 'assistant': {
      const p = record.payload as TraceAssistantPayload;
      refs.push(p.rawContentHash);
      for (const t of p.thinkingRefs) refs.push(t.contentHash);
      break;
    }
    case 'prune': {
      const p = record.payload as TracePrunePayload;
      for (const h of p.droppedContentHashes) refs.push(h);
      break;
    }
    case 'compaction': {
      const p = record.payload as TraceCompactionPayload;
      if (p.summaryHash) refs.push(p.summaryHash);
      break;
    }
    case 'prediction':
    case 'event':
      break;
  }
  return refs;
}

/**
 * Append-only, immutable, hash-chained lossless trace archive for one task.
 */
export class TaskTraceArchive {
  readonly taskId: string;
  readonly createdAt: number;

  private readonly records: TraceRecord[] = [];
  private readonly blobs = new Map<ContentHash, string>();
  private currentHeadHash: ContentHash = GENESIS_HASH;

  constructor(taskId: string, createdAt = Date.now()) {
    requireNonEmpty(taskId, 'taskId');
    requireNonNegative(createdAt, 'createdAt');
    this.taskId = taskId;
    this.createdAt = createdAt;
    this.checkInvariants();
  }

  get headHash(): ContentHash {
    return this.currentHeadHash;
  }

  get size(): number {
    return this.records.length;
  }

  get blobCount(): number {
    return this.blobs.size;
  }

  /**
   * Store raw content in the content-addressed blob map and return its sha256 address.
   * Identical content deduplicates naturally; existing blobs are never overwritten.
   */
  storeBlob(content: string): ContentHash {
    contractRequire(typeof content === 'string', 'content must be a string');
    const hash = contentAddress(content);
    if (!this.blobs.has(hash)) {
      this.blobs.set(hash, content);
    }
    ensure(this.blobs.get(hash) === content, 'stored blob must match content');
    return hash;
  }

  /**
   * Read an archived blob by its sha256 content hash.
   */
  readBlob(hash: ContentHash): string | undefined {
    contractRequire(isContentHash(hash), 'hash must be a valid sha256 content hash');
    return this.blobs.get(hash);
  }

  recordSystem(input: RecordSystemInput): TraceRecord<'system'> {
    contractRequire(Array.isArray(input.blocks), 'blocks must be an array');
    const blocks = input.blocks.map(b => {
      requireNonEmpty(b.key, 'block.key');
      const contentHash = this.storeBlob(b.content);
      return {
        key: b.key,
        stable: Boolean(b.stable),
        contentHash,
        charLength: b.content.length,
      };
    });
    const taskPromptHash = input.taskPrompt !== undefined
      ? this.storeBlob(input.taskPrompt)
      : undefined;
    return this.append('system', undefined, { blocks, taskPromptHash }, input.timestamp);
  }

  recordObservation(input: RecordObservationInput): TraceRecord<'observation'> {
    requireNonNegative(input.step, 'step');
    const { serialized, hasImages } = serializeMessageContent(input.content);
    const contentHash = this.storeBlob(serialized);
    return this.append(
      'observation',
      input.step,
      {
        role: 'user',
        step: input.step,
        contentHash,
        charLength: serialized.length,
        agentHandle: input.agentHandle,
        phase: input.phase,
        hasImages,
      },
      input.timestamp,
    );
  }

  recordAssistant(input: RecordAssistantInput): TraceRecord<'assistant'> {
    requireNonNegative(input.step, 'step');
    const { serialized, thinkingParts } = serializeMessageContent(input.content);
    const rawContentHash = this.storeBlob(serialized);
    const thinkingRefs: TraceThinkingRef[] = thinkingParts.map(t => ({
      type: t.type,
      contentHash: this.storeBlob(t.text),
      ...(t.signature !== undefined ? { signature: t.signature } : {}),
    }));
    return this.append(
      'assistant',
      input.step,
      {
        role: 'assistant',
        step: input.step,
        rawContentHash,
        charLength: serialized.length,
        thinkingRefs,
        actions: input.actions ? deepClone(input.actions) : undefined,
        usage: input.usage ? deepClone(input.usage) : undefined,
      },
      input.timestamp,
    );
  }

  recordPrediction(prediction: TracePredictionRecord, timestamp?: number): TraceRecord<'prediction'> {
    requireNonNegative(prediction.step, 'prediction.step');
    requireNonEmpty(prediction.expect, 'prediction.expect');
    return this.append(
      'prediction',
      prediction.step,
      { prediction: deepClone(prediction) },
      timestamp,
    );
  }

  recordPrune(input: RecordPruneInput): TraceRecord<'prune'> {
    requireNonNegative(input.step, 'step');
    requireNonNegative(input.prunedCount, 'prunedCount');
    for (const h of input.droppedContentHashes) {
      contractRequire(isContentHash(h), `invalid droppedContentHash: ${h}`);
      contractRequire(this.blobs.has(h), `dropped content hash not archived: ${h}`);
    }
    return this.append(
      'prune',
      input.step,
      {
        step: input.step,
        dropHandles: [...(input.dropHandles ?? [])],
        dropBeforeStep: input.dropBeforeStep,
        summary: input.summary,
        prunedCount: input.prunedCount,
        tombstones: [...input.tombstones],
        droppedContentHashes: [...input.droppedContentHashes],
        reason: input.reason,
      },
      input.timestamp,
    );
  }

  recordCompaction(input: RecordCompactionInput): TraceRecord<'compaction'> {
    requireNonNegative(input.step, 'step');
    requireNonEmpty(input.strategy, 'strategy');
    const summaryHash = input.summary !== undefined ? this.storeBlob(input.summary) : undefined;
    return this.append(
      'compaction',
      input.step,
      {
        step: input.step,
        strategy: input.strategy,
        beforeTokens: input.beforeTokens,
        afterTokens: input.afterTokens,
        summaryHash,
        archivedRange: input.archivedRange ? { ...input.archivedRange } : undefined,
      },
      input.timestamp,
    );
  }

  recordEvent(input: RecordEventInput): TraceRecord<'event'> {
    requireNonEmpty(input.eventType, 'eventType');
    return this.append(
      'event',
      input.step,
      {
        step: input.step,
        eventType: input.eventType,
        detail: deepClone(input.detail),
      },
      input.timestamp,
    );
  }

  getRecord(seq: number): TraceRecord | undefined {
    if (seq < 0 || seq >= this.records.length) return undefined;
    return this.records[seq];
  }

  getRecords(): ReadonlyArray<TraceRecord> {
    return Object.freeze([...this.records]);
  }

  getPredictions(): ReadonlyArray<TracePredictionRecord> {
    const out: TracePredictionRecord[] = [];
    for (const rec of this.records) {
      if (rec.kind === 'prediction') {
        out.push((rec.payload as TracePredictionPayload).prediction);
      }
    }
    return Object.freeze(out);
  }

  getPruneEvents(): ReadonlyArray<TraceRecord<'prune'>> {
    const out: TraceRecord<'prune'>[] = [];
    for (const rec of this.records) {
      if (rec.kind === 'prune') out.push(rec as TraceRecord<'prune'>);
    }
    return Object.freeze(out);
  }

  /**
   * Reconstruct the ordered sequence of full, unpruned conversation messages
   * directly from the immutable archive (ignoring later tombstones/compactions).
   */
  getUnprunedMessages(): ReadonlyArray<UnprunedTraceMessage> {
    const messages: UnprunedTraceMessage[] = [];
    for (const rec of this.records) {
      if (rec.kind === 'system') {
        const p = rec.payload as TraceSystemPayload;
        const combined = p.blocks.map(b => this.blobs.get(b.contentHash) ?? '').join('');
        if (combined) {
          messages.push({ seq: rec.seq, role: 'system', content: combined });
        }
        if (p.taskPromptHash) {
          const taskText = this.blobs.get(p.taskPromptHash) ?? '';
          if (taskText) {
            messages.push({ seq: rec.seq, role: 'user', step: 0, content: taskText });
          }
        }
      } else if (rec.kind === 'observation') {
        const p = rec.payload as TraceObservationPayload;
        const raw = this.blobs.get(p.contentHash) ?? '';
        messages.push({
          seq: rec.seq,
          role: 'user',
          step: p.step,
          content: renderStoredContentForTranscript(raw),
          agentHandle: p.agentHandle,
        });
      } else if (rec.kind === 'assistant') {
        const p = rec.payload as TraceAssistantPayload;
        const raw = this.blobs.get(p.rawContentHash) ?? '';
        const thinking = p.thinkingRefs
          .map(t => this.blobs.get(t.contentHash) ?? '')
          .filter(Boolean);
        messages.push({
          seq: rec.seq,
          role: 'assistant',
          step: p.step,
          content: renderStoredContentForTranscript(raw),
          ...(thinking.length > 0 ? { thinking } : {}),
          ...(p.usage ? { usage: p.usage } : {}),
        });
      }
    }
    return Object.freeze(messages);
  }

  /**
   * Render a human/reviewer-readable lossless transcript backed by the archive.
   * Used by `getTaskTranscript({ taskId, lossless: true })` and `TaskReviewer`.
   */
  formatLosslessTranscript(options: LosslessTranscriptOptions = {}): string {
    const {
      maxChars,
      includeSystem = false,
      includeThinking = true,
      includeUsage = true,
      includePruneEvents = true,
      includePredictions = true,
    } = options;

    const sections: string[] = [];
    for (const rec of this.records) {
      if (rec.kind === 'system') {
        const p = rec.payload as TraceSystemPayload;
        if (includeSystem) {
          const keys = p.blocks.map(b => `${b.key}${b.stable ? '' : '*'}(${b.charLength})`).join(', ');
          sections.push(`[SYSTEM blocks: ${keys}]`);
        }
        if (p.taskPromptHash) {
          const taskText = this.blobs.get(p.taskPromptHash) ?? '';
          if (taskText) sections.push(`[TASK]\n${taskText}`);
        }
      } else if (rec.kind === 'observation') {
        const p = rec.payload as TraceObservationPayload;
        const raw = this.blobs.get(p.contentHash) ?? '';
        const handleTag = p.agentHandle ? ` handle=${p.agentHandle}` : '';
        const phaseTag = p.phase ? ` phase=${p.phase}` : '';
        sections.push(
          `[STEP ${p.step} OBSERVATION${handleTag}${phaseTag}]\n${renderStoredContentForTranscript(raw)}`,
        );
      } else if (rec.kind === 'assistant') {
        const p = rec.payload as TraceAssistantPayload;
        const raw = this.blobs.get(p.rawContentHash) ?? '';
        const parts: string[] = [`[STEP ${p.step} ASSISTANT]`];
        if (includeThinking && p.thinkingRefs.length > 0) {
          for (const t of p.thinkingRefs) {
            const text = this.blobs.get(t.contentHash) ?? '';
            if (text) parts.push(`[${t.type.toUpperCase()}]\n${text}`);
          }
        }
        parts.push(renderStoredContentForTranscript(raw));
        if (includeUsage && p.usage) {
          const u = p.usage;
          const bits: string[] = [];
          if (u.model) bits.push(`model=${u.model}`);
          if (u.tier) bits.push(`tier=${u.tier}`);
          if (u.inputTokens !== undefined) bits.push(`in=${u.inputTokens}`);
          if (u.outputTokens !== undefined) bits.push(`out=${u.outputTokens}`);
          if (u.cacheReadTokens !== undefined) bits.push(`cacheRead=${u.cacheReadTokens}`);
          if (u.reasoningTokens !== undefined) bits.push(`reasoning=${u.reasoningTokens}`);
          if (u.costUsd !== undefined) bits.push(`cost=$${u.costUsd.toFixed(4)}`);
          if (bits.length > 0) parts.push(`[USAGE ${bits.join(' ')}]`);
        }
        sections.push(parts.join('\n'));
      } else if (rec.kind === 'prediction' && includePredictions) {
        const pred = (rec.payload as TracePredictionPayload).prediction;
        const lines = [`[STEP ${pred.step} PREDICTION (${pred.confidence})] expect: ${pred.expect}`];
        if (pred.basis?.length) {
          lines.push(`  basis: ${pred.basis.map(b => `${b.id}(${b.why})`).join('; ')}`);
        }
        if (pred.patterns?.length) {
          lines.push(`  patterns: ${pred.patterns.map(p => `${p.id}(${p.why})`).join('; ')}`);
        }
        if (pred.lastPrediction) {
          lines.push(`  lastPrediction: ${pred.lastPrediction.verdict} — ${pred.lastPrediction.learned}`);
        }
        sections.push(lines.join('\n'));
      } else if (rec.kind === 'prune' && includePruneEvents) {
        const p = rec.payload as TracePrunePayload;
        const handles = p.dropHandles.length > 0 ? ` handles=[${p.dropHandles.join(', ')}]` : '';
        const before = p.dropBeforeStep !== undefined ? ` beforeStep=${p.dropBeforeStep}` : '';
        const summary = p.summary ? ` summary="${p.summary}"` : '';
        sections.push(`[STEP ${p.step} PRUNE_EVENT pruned=${p.prunedCount}${handles}${before}${summary}]`);
      } else if (rec.kind === 'compaction' && includePruneEvents) {
        const p = rec.payload as TraceCompactionPayload;
        const tokens = p.beforeTokens !== undefined && p.afterTokens !== undefined
          ? ` tokens=${p.beforeTokens}->${p.afterTokens}`
          : '';
        sections.push(`[STEP ${p.step} COMPACTION strategy=${p.strategy}${tokens}]`);
      } else if (rec.kind === 'event') {
        const p = rec.payload as TraceEventPayload;
        const stepTag = p.step !== undefined ? `STEP ${p.step} ` : '';
        sections.push(`[${stepTag}EVENT ${p.eventType}] ${canonicalJson(p.detail)}`);
      }
    }

    const full = sections.join('\n\n');
    if (maxChars === undefined || full.length <= maxChars) return full;
    requireNonNegative(maxChars, 'maxChars');
    const marker = `\n\n[... lossless archive transcript truncated to ${maxChars} of ${full.length} chars ...]\n\n`;
    if (maxChars <= marker.length + 20) return full.slice(0, maxChars);
    const budget = maxChars - marker.length;
    const head = Math.floor(budget * 0.4);
    const tail = budget - head;
    return full.slice(0, head) + marker + full.slice(full.length - tail);
  }

  /**
   * Walk the entire hash chain and every content-addressed blob to prove
   * immutability and tamper-freedom.
   */
  verifyIntegrity(): TraceIntegrityResult {
    const errors: string[] = [];
    let expectedPrevHash: ContentHash = GENESIS_HASH;

    for (let i = 0; i < this.records.length; i++) {
      const rec = this.records[i];
      if (rec.seq !== i) {
        errors.push(`record ${i}: expected seq ${i}, got ${rec.seq}`);
      }
      if (rec.taskId !== this.taskId) {
        errors.push(`record ${i}: taskId mismatch (${rec.taskId} !== ${this.taskId})`);
      }
      if (rec.prevHash !== expectedPrevHash) {
        errors.push(`record ${i}: prevHash mismatch (${rec.prevHash} !== ${expectedPrevHash})`);
      }
      const recomputed = computeRecordHash(
        rec.seq,
        rec.timestamp,
        rec.taskId,
        rec.step,
        rec.kind,
        rec.prevHash,
        rec.payload,
      );
      if (rec.hash !== recomputed) {
        errors.push(`record ${i}: hash mismatch (${rec.hash} !== ${recomputed})`);
      }
      for (const ref of extractBlobRefsFromRecord(rec)) {
        if (!this.blobs.has(ref)) {
          errors.push(`record ${i}: missing blob ${ref}`);
        }
      }
      expectedPrevHash = rec.hash;
    }

    if (expectedPrevHash !== this.currentHeadHash) {
      errors.push(`headHash mismatch (${this.currentHeadHash} !== ${expectedPrevHash})`);
    }

    for (const [hash, content] of this.blobs.entries()) {
      const actual = contentAddress(content);
      if (actual !== hash) {
        errors.push(`blob ${hash}: content hash mismatch (computed ${actual})`);
      }
    }

    return Object.freeze({
      valid: errors.length === 0,
      recordCount: this.records.length,
      blobCount: this.blobs.size,
      headHash: this.currentHeadHash,
      errors: Object.freeze(errors),
    });
  }

  exportSnapshot(): TraceArchiveSnapshot {
    const blobsObj: Record<string, string> = {};
    const sortedHashes = [...this.blobs.keys()].sort();
    for (const h of sortedHashes) {
      blobsObj[h] = this.blobs.get(h)!;
    }
    return deepFreeze({
      version: TRACE_ARCHIVE_VERSION,
      taskId: this.taskId,
      createdAt: this.createdAt,
      headHash: this.currentHeadHash,
      records: deepClone(this.records),
      blobs: blobsObj,
    });
  }

  static importSnapshot(snapshot: TraceArchiveSnapshot): TaskTraceArchive {
    contractRequire(
      snapshot !== null && typeof snapshot === 'object',
      'snapshot must be an object',
    );
    contractRequire(
      snapshot.version === TRACE_ARCHIVE_VERSION,
      `unsupported trace archive version: ${String(snapshot.version)}`,
    );
    requireNonEmpty(snapshot.taskId, 'snapshot.taskId');
    requireNonNegative(snapshot.createdAt, 'snapshot.createdAt');
    contractRequire(Array.isArray(snapshot.records), 'snapshot.records must be an array');
    contractRequire(
      snapshot.blobs !== null && typeof snapshot.blobs === 'object',
      'snapshot.blobs must be an object',
    );

    const archive = new TaskTraceArchive(snapshot.taskId, snapshot.createdAt);
    for (const [hash, content] of Object.entries(snapshot.blobs)) {
      contractRequire(isContentHash(hash), `invalid blob hash in snapshot: ${hash}`);
      contractRequire(typeof content === 'string', `blob content for ${hash} must be a string`);
      const actual = contentAddress(content);
      contractRequire(actual === hash, `corrupted blob ${hash}: computed ${actual}`);
      archive.blobs.set(hash, content);
    }

    for (const rawRec of snapshot.records) {
      const rec = deepFreeze(deepClone(rawRec));
      archive.records.push(rec);
      archive.currentHeadHash = rec.hash;
    }
    if (snapshot.records.length === 0) {
      archive.currentHeadHash = snapshot.headHash;
    }

    const check = archive.verifyIntegrity();
    contractRequire(
      check.valid,
      `trace archive snapshot failed integrity verification: ${check.errors.join('; ')}`,
    );
    contractRequire(
      archive.currentHeadHash === snapshot.headHash,
      `snapshot headHash mismatch: expected ${snapshot.headHash}, got ${archive.currentHeadHash}`,
    );
    archive.checkInvariants();
    return archive;
  }

  checkInvariants(): void {
    invariant(this.taskId.length > 0, 'taskId must be non-empty');
    invariant(isContentHash(this.currentHeadHash), 'headHash must be a valid sha256 hash');
    if (this.records.length === 0) {
      invariant(this.currentHeadHash === GENESIS_HASH, 'empty archive must have GENESIS_HASH');
    } else {
      const last = this.records[this.records.length - 1];
      invariant(last.seq === this.records.length - 1, 'last record seq must match length - 1');
      invariant(last.hash === this.currentHeadHash, 'headHash must equal last record hash');
    }
  }

  private append<K extends TraceRecordKind>(
    kind: K,
    step: number | undefined,
    payload: TracePayloadMap[K],
    timestamp = Date.now(),
  ): TraceRecord<K> {
    requireNonNegative(timestamp, 'timestamp');
    const seq = this.records.length;
    const prevHash = this.currentHeadHash;
    const cleanPayload = deepClone(payload);
    const hash = computeRecordHash(seq, timestamp, this.taskId, step, kind, prevHash, cleanPayload);
    const record = deepFreeze<TraceRecord<K>>({
      seq,
      timestamp,
      taskId: this.taskId,
      ...(step !== undefined ? { step } : {}),
      kind,
      prevHash,
      hash,
      payload: cleanPayload,
    });
    this.records.push(record);
    this.currentHeadHash = hash;
    this.checkInvariants();
    ensure(this.records.length === seq + 1, 'append must increase record count by 1');
    return record;
  }
}

/**
 * Extract all agent-facing payload handles (`res-N` / `obs-N`) referenced by a message.
 */
function extractMessageHandles(msg: PrunableMessage): string[] {
  const found = new Set<string>();
  if (msg.handle) found.add(msg.handle);
  if (msg.handles) {
    for (const h of msg.handles) found.add(h);
  }
  if (typeof msg.content === 'string') {
    const matches = msg.content.match(/\b(?:res|obs)-\d+\b/g);
    if (matches) {
      for (const m of matches) found.add(m);
    }
  }
  return [...found];
}

function isAlreadyPrunedTombstone(content: TraceMessageContent): boolean {
  return typeof content === 'string' && /^\[pruned step \d+/.test(content);
}

/**
 * Apply a controlled `prune_context` request against a task's working
 * conversation while recording every dropped message and prune event in the
 * out-of-tree `TaskTraceArchive`.
 *
 * Guardrails:
 * - Never drops system prompts (`role === 'system'`).
 * - Never drops the initial task prompt (first non-system `user` message).
 * - Never drops the last `preserveRecentTurns` turns (default 2).
 * - Never mutates the input message array or deletes `PredictionRecord` metadata.
 * - Replaces each pruned message with a compact tombstone `[pruned step K (handle res-N) — archived]`.
 */
export function pruneConversationWithArchive<M extends PrunableMessage>(
  archive: TaskTraceArchive,
  messages: ReadonlyArray<M>,
  req: PruneContextRequest,
  options: PruneOptions,
): PruneResult<M> {
  contractRequire(archive instanceof TaskTraceArchive, 'archive must be a TaskTraceArchive');
  contractRequire(Array.isArray(messages), 'messages must be an array');
  requireNonNegative(options.currentStep, 'options.currentStep');
  const preserveRecentTurns = options.preserveRecentTurns ?? DEFAULT_PRESERVE_RECENT_TURNS;
  requireNonNegative(preserveRecentTurns, 'preserveRecentTurns');

  const targetHandles = new Set((req.dropHandles ?? []).filter(Boolean));
  const dropBeforeStep = req.dropBeforeStep;
  if (dropBeforeStep !== undefined) {
    requireNonNegative(dropBeforeStep, 'dropBeforeStep');
  }

  // Identify protected indices: system prompts, initial user prompt, and last N turns.
  const protectedIndices = new Set<number>();
  let initialUserIndex = -1;
  const nonSystemIndices: number[] = [];

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'system') {
      protectedIndices.add(i);
    } else {
      nonSystemIndices.push(i);
      if (initialUserIndex === -1 && m.role === 'user') {
        initialUserIndex = i;
        protectedIndices.add(i);
      }
    }
  }

  // Protect the last `preserveRecentTurns` turns at the tail of non-system history.
  if (preserveRecentTurns > 0) {
    const tailCandidates = nonSystemIndices.filter(idx => idx !== initialUserIndex);
    const protectedSteps = new Set<number>();
    let countedTurns = 0;
    let pendingPairRole: string | undefined;

    for (let k = tailCandidates.length - 1; k >= 0; k--) {
      const idx = tailCandidates[k];
      const m = messages[idx];
      if (m.step !== undefined) {
        if (!protectedSteps.has(m.step)) {
          if (protectedSteps.size >= preserveRecentTurns) break;
          protectedSteps.add(m.step);
        }
        protectedIndices.add(idx);
      } else {
        if (countedTurns >= preserveRecentTurns) break;
        protectedIndices.add(idx);
        if (pendingPairRole === undefined) {
          pendingPairRole = m.role;
        } else if (pendingPairRole !== m.role) {
          countedTurns++;
          pendingPairRole = undefined;
        } else {
          countedTurns++;
        }
      }
    }
  }

  const outMessages: M[] = [];
  const tombstones: string[] = [];
  const droppedSteps: number[] = [];
  const droppedHandles: string[] = [];
  const droppedContentHashes: ContentHash[] = [];
  const skippedProtected: string[] = [];
  let prunedCount = 0;
  let inferredStep = 0;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'assistant') inferredStep++;
    const msgStep = m.step ?? inferredStep;
    const msgHandles = extractMessageHandles(m);
    const matchedHandle = msgHandles.find(h => targetHandles.has(h));

    const matchesHandle = matchedHandle !== undefined;
    const matchesBeforeStep = dropBeforeStep !== undefined && m.role !== 'system' && msgStep < dropBeforeStep;
    const wantsDrop = (matchesHandle || matchesBeforeStep) && !isAlreadyPrunedTombstone(m.content);

    if (!wantsDrop) {
      outMessages.push(m);
      continue;
    }

    if (protectedIndices.has(i)) {
      skippedProtected.push(
        matchedHandle
          ? `index ${i} (step ${msgStep}, handle ${matchedHandle})`
          : `index ${i} (step ${msgStep}, role ${m.role})`,
      );
      outMessages.push(m);
      continue;
    }

    const { serialized } = serializeMessageContent(m.content);
    const contentHash = archive.storeBlob(serialized);
    droppedContentHashes.push(contentHash);

    const tombstoneHandle = matchedHandle ?? msgHandles[0];
    const tombstone = formatPruneTombstone(msgStep, tombstoneHandle, req.summary);
    tombstones.push(tombstone);
    droppedSteps.push(msgStep);
    if (tombstoneHandle) droppedHandles.push(tombstoneHandle);
    prunedCount++;

    outMessages.push({
      ...m,
      content: tombstone,
    });
  }

  const record = archive.recordPrune({
    step: options.currentStep,
    dropHandles: [...targetHandles],
    dropBeforeStep,
    summary: req.summary,
    prunedCount,
    tombstones,
    droppedContentHashes,
    reason: req.reason,
    timestamp: options.timestamp,
  });

  ensure(outMessages.length === messages.length, 'tombstone pruning must preserve message count');
  return {
    messages: outMessages,
    prunedCount,
    preservedCount: outMessages.length - prunedCount,
    tombstones,
    droppedSteps,
    droppedHandles,
    skippedProtected,
    record,
  };
}

/**
 * Out-of-tree store managing per-task `TaskTraceArchive` instances with bounded
 * retention. Intended to live inside `AgentAbject` and be queried by built-in
 * `TaskReviewer` via `getTaskTranscript({ taskId, lossless: true })`.
 */
export class TraceArchiveStore {
  private readonly maxTasks: number;
  private readonly archives = new Map<string, TaskTraceArchive>();

  constructor(options: { readonly maxTasks?: number } = {}) {
    const maxTasks = options.maxTasks ?? DEFAULT_MAX_ARCHIVED_TASKS;
    contractRequire(maxTasks >= 1, 'maxTasks must be at least 1');
    this.maxTasks = maxTasks;
    this.checkInvariants();
  }

  get size(): number {
    return this.archives.size;
  }

  getOrCreate(taskId: string, createdAt?: number): TaskTraceArchive {
    requireNonEmpty(taskId, 'taskId');
    const existing = this.archives.get(taskId);
    if (existing) {
      // Refresh LRU position.
      this.archives.delete(taskId);
      this.archives.set(taskId, existing);
      return existing;
    }
    const archive = new TaskTraceArchive(taskId, createdAt);
    this.archives.set(taskId, archive);
    this.evictIfNeeded();
    this.checkInvariants();
    return archive;
  }

  get(taskId: string): TaskTraceArchive | undefined {
    return this.archives.get(taskId);
  }

  has(taskId: string): boolean {
    return this.archives.has(taskId);
  }

  listTaskIds(): string[] {
    return [...this.archives.keys()];
  }

  getLosslessTranscript(taskId: string, options?: LosslessTranscriptOptions): string | undefined {
    return this.archives.get(taskId)?.formatLosslessTranscript(options);
  }

  verifyTask(taskId: string): TraceIntegrityResult | undefined {
    return this.archives.get(taskId)?.verifyIntegrity();
  }

  exportTask(taskId: string): TraceArchiveSnapshot | undefined {
    return this.archives.get(taskId)?.exportSnapshot();
  }

  importTask(snapshot: TraceArchiveSnapshot): TaskTraceArchive {
    const archive = TaskTraceArchive.importSnapshot(snapshot);
    this.archives.delete(archive.taskId);
    this.archives.set(archive.taskId, archive);
    this.evictIfNeeded();
    this.checkInvariants();
    return archive;
  }

  delete(taskId: string): boolean {
    return this.archives.delete(taskId);
  }

  checkInvariants(): void {
    invariant(this.archives.size <= this.maxTasks, 'archive count must not exceed maxTasks');
  }

  private evictIfNeeded(): void {
    while (this.archives.size > this.maxTasks) {
      const oldestKey = this.archives.keys().next().value;
      if (oldestKey === undefined) break;
      this.archives.delete(oldestKey);
    }
  }
}
