/**
 * Per-task token, prompt-cache, cost, and wall-time telemetry accumulator
 * with a compact single-line resource footer for agent turns.
 */

import { ensure, invariant, requireNonNegative } from '../core/contracts.js';

export interface TurnTelemetrySample {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  model?: string;
  /** Optional explicit turn number; defaults to sequential count. */
  turn?: number;
  /** Optional timestamp in ms; defaults to Date.now(). */
  timestampMs?: number;
}

export interface TaskTelemetrySnapshot {
  turns: number;
  /** Latest turn total prompt context tokens (input + cacheRead + cacheWrite). */
  contextTokens: number;
  /** Latest turn cache read tokens. */
  lastCacheReadTokens: number;
  /** Latest turn cache hit percentage (0-100), or null if no prompt tokens were recorded. */
  lastCacheHitPct: number | null;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalReasoningTokens: number;
  /** Cumulative cache hit percentage across all recorded turns (0-100), or null if none. */
  cumulativeCacheHitPct: number | null;
  totalCostUsd: number;
  hasCost: boolean;
  elapsedMs: number;
  lastModel?: string;
}

/** Format a token count compactly (e.g. 850, 1.5k, 128k, 1.25M). */
export function formatTokenCount(tokens: number): string {
  requireNonNegative(tokens, 'tokens');
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 1_000_000) {
    const k = tokens / 1000;
    const formatted = k >= 100 ? k.toFixed(0) : k.toFixed(1).replace(/\.0$/, '');
    return `${formatted}k`;
  }
  const m = tokens / 1_000_000;
  return `${m.toFixed(2).replace(/\.?0+$/, '')}M`;
}

/** Format a USD cost compactly (e.g. $0.00, $0.0024, $0.042, $1.25). */
export function formatCostUsd(costUsd: number): string {
  requireNonNegative(costUsd, 'costUsd');
  if (costUsd === 0) return '$0.00';
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  if (costUsd < 1) return `$${costUsd.toFixed(3)}`;
  return `$${costUsd.toFixed(2)}`;
}

/** Format elapsed milliseconds compactly (e.g. 0s, 2.5s, 42s, 2m15s). */
export function formatElapsed(elapsedMs: number): string {
  requireNonNegative(elapsedMs, 'elapsedMs');
  const totalSeconds = elapsedMs / 1000;
  if (totalSeconds < 60) {
    const formatted = totalSeconds < 10
      ? totalSeconds.toFixed(1).replace(/\.0$/, '')
      : Math.round(totalSeconds).toString();
    return `${formatted}s`;
  }
  const wholeSeconds = Math.floor(totalSeconds);
  const hours = Math.floor(wholeSeconds / 3600);
  const minutes = Math.floor((wholeSeconds % 3600) / 60);
  const seconds = wholeSeconds % 60;
  if (hours > 0) {
    return seconds > 0 ? `${hours}h${minutes}m${seconds}s` : `${hours}h${minutes}m`;
  }
  return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`;
}

/**
 * Emit the compact 1-line resource footer:
 * `[turn N | ctx Xk | cached P% (Yk) | $Z | Ts]`
 */
export function formatResourceFooter(snapshot: TaskTelemetrySnapshot): string {
  const pct = snapshot.lastCacheHitPct ?? 0;
  const cachedStr = `cached ${pct}% (${formatTokenCount(snapshot.lastCacheReadTokens)})`;
  const costStr = snapshot.hasCost ? formatCostUsd(snapshot.totalCostUsd) : '$—';
  const footer = `[turn ${snapshot.turns} | ctx ${formatTokenCount(snapshot.contextTokens)} | ${cachedStr} | ${costStr} | ${formatElapsed(snapshot.elapsedMs)}]`;
  ensure(!footer.includes('\n'), 'resource footer must be single-line');
  return footer;
}

/**
 * Accumulates per-turn LLM usage, prompt-cache warmth, cost, and wall time
 * for a single agent task.
 */
export class TaskTelemetryAccumulator {
  private startedAtMs: number;
  private turns = 0;
  private contextTokens = 0;
  private lastCacheReadTokens = 0;
  private lastCacheHitPct: number | null = null;
  private totalInputTokens = 0;
  private totalOutputTokens = 0;
  private totalCacheReadTokens = 0;
  private totalCacheWriteTokens = 0;
  private totalReasoningTokens = 0;
  private totalCostUsd = 0;
  private hasCost = false;
  private lastModel: string | undefined;

  constructor(startedAtMs: number = Date.now()) {
    requireNonNegative(startedAtMs, 'startedAtMs');
    this.startedAtMs = startedAtMs;
    this.checkInvariants();
  }

  record(sample: TurnTelemetrySample): TaskTelemetrySnapshot {
    requireNonNegative(sample.inputTokens, 'sample.inputTokens');
    requireNonNegative(sample.outputTokens, 'sample.outputTokens');
    const cacheRead = sample.cacheReadTokens ?? 0;
    const cacheWrite = sample.cacheWriteTokens ?? 0;
    const reasoning = sample.reasoningTokens ?? 0;
    requireNonNegative(cacheRead, 'sample.cacheReadTokens');
    requireNonNegative(cacheWrite, 'sample.cacheWriteTokens');
    requireNonNegative(reasoning, 'sample.reasoningTokens');
    if (sample.costUsd !== undefined) {
      requireNonNegative(sample.costUsd, 'sample.costUsd');
    }
    if (sample.turn !== undefined) {
      requireNonNegative(sample.turn, 'sample.turn');
    }

    this.turns = sample.turn !== undefined ? sample.turn : this.turns + 1;
    const turnPromptTokens = sample.inputTokens + cacheRead + cacheWrite;
    this.contextTokens = turnPromptTokens;
    this.lastCacheReadTokens = cacheRead;
    this.lastCacheHitPct = turnPromptTokens > 0
      ? Math.round((cacheRead / turnPromptTokens) * 100)
      : null;

    this.totalInputTokens += sample.inputTokens;
    this.totalOutputTokens += sample.outputTokens;
    this.totalCacheReadTokens += cacheRead;
    this.totalCacheWriteTokens += cacheWrite;
    this.totalReasoningTokens += reasoning;

    if (sample.costUsd !== undefined) {
      this.totalCostUsd += sample.costUsd;
      this.hasCost = true;
    }
    if (sample.model) {
      this.lastModel = sample.model;
    }

    this.checkInvariants();
    return this.snapshot(sample.timestampMs);
  }

  snapshot(nowMs: number = Date.now()): TaskTelemetrySnapshot {
    const elapsedMs = Math.max(0, nowMs - this.startedAtMs);
    const cumulativePrompt = this.totalInputTokens + this.totalCacheReadTokens + this.totalCacheWriteTokens;
    const cumulativeCacheHitPct = cumulativePrompt > 0
      ? Math.round((this.totalCacheReadTokens / cumulativePrompt) * 100)
      : null;
    return {
      turns: this.turns,
      contextTokens: this.contextTokens,
      lastCacheReadTokens: this.lastCacheReadTokens,
      lastCacheHitPct: this.lastCacheHitPct,
      totalInputTokens: this.totalInputTokens,
      totalOutputTokens: this.totalOutputTokens,
      totalCacheReadTokens: this.totalCacheReadTokens,
      totalCacheWriteTokens: this.totalCacheWriteTokens,
      totalReasoningTokens: this.totalReasoningTokens,
      cumulativeCacheHitPct,
      totalCostUsd: this.totalCostUsd,
      hasCost: this.hasCost,
      elapsedMs,
      lastModel: this.lastModel,
    };
  }

  formatFooter(nowMs: number = Date.now()): string {
    return formatResourceFooter(this.snapshot(nowMs));
  }

  reset(startedAtMs: number = Date.now()): void {
    requireNonNegative(startedAtMs, 'startedAtMs');
    this.startedAtMs = startedAtMs;
    this.turns = 0;
    this.contextTokens = 0;
    this.lastCacheReadTokens = 0;
    this.lastCacheHitPct = null;
    this.totalInputTokens = 0;
    this.totalOutputTokens = 0;
    this.totalCacheReadTokens = 0;
    this.totalCacheWriteTokens = 0;
    this.totalReasoningTokens = 0;
    this.totalCostUsd = 0;
    this.hasCost = false;
    this.lastModel = undefined;
    this.checkInvariants();
  }

  checkInvariants(): void {
    invariant(this.turns >= 0, 'turns must be non-negative');
    invariant(this.contextTokens >= 0, 'contextTokens must be non-negative');
    invariant(this.totalInputTokens >= 0, 'totalInputTokens must be non-negative');
    invariant(this.totalOutputTokens >= 0, 'totalOutputTokens must be non-negative');
    invariant(this.totalCacheReadTokens >= 0, 'totalCacheReadTokens must be non-negative');
    invariant(this.totalCacheWriteTokens >= 0, 'totalCacheWriteTokens must be non-negative');
    invariant(this.totalReasoningTokens >= 0, 'totalReasoningTokens must be non-negative');
    invariant(this.totalCostUsd >= 0, 'totalCostUsd must be non-negative');
  }
}
