import { executionProvenance, withExecutionContext, type ExecutionProvenance } from '../llm/execution-context.js';
import { describeMessages, protocolText } from '../core/protocol-description.js';
/**
 * LLM Service object - provides LLM capabilities to other objects.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { AbjectId, AbjectMessage } from '../core/types.js';
import { Abject } from '../core/abject.js';
import { require, ensure, invariant } from '../core/contracts.js';
import { isPrivatePayload, shown, PRIVATE_TEXT } from '../core/privacy.js';
import { Log } from '../core/timed-log.js';
import * as msg from '../core/message.js';
import { event } from '../core/message.js';
import {
  LLMProvider,
  LLMProviderDescription,
  FetchDelegate,
  LLMMessage,
  LLMCompletionOptions,
  LLMCompletionResult,
  LLMStreamChunk,
  ModelTier,
  ModelInfo,
  EffortLevel,
  CacheProfile,
  getTextContent,
  truncateText,
  messageTextChars,
  conversationTextChars,
  enforceConversationCharBudget,
  systemMessage,
  userMessage,
} from '../llm/provider.js';
import { isContextOverflowError, EmptyCompletionError, BaseLLMProvider, type CredentialCheck } from '../llm/provider.js';
import { LATEST_MODEL, MODEL_TIERS, hasTierRules, resolveTier } from '../llm/tier-resolver.js';
import {
  validateDecisionRequest, boundDecisionState, isDecisionProvider, summarizeAnswers, stateChars,
  type DecisionProvider, type DecisionRequest, type DecisionResult, type DecisionQuestion, type DecisionState,
  type DecisionOutcome,
} from '../llm/decision.js';
import { emulateDecision, type EmulationTransport } from '../llm/decision-emulator.js';
import { TypeSafeProvider } from '../llm/typesafe.js';
import { RemoteLLMProvider, parseRemoteProviderSpec, type RemoteProviderHost } from '../llm/remote-provider.js';
import type { TerminalHost, TerminalReading } from '../llm/pty-session.js';
import { packageNameOf } from '../core/packages.js';
import {
  DECISION_SITES, DEFAULT_DECISION_POLICY, resolveSiteMode,
  type DecisionMode, type DecisionPolicy, type DecisionGates,
} from '../core/decision-sites.js';
import {
  ModelPricing,
  estimateCostUsd,
  lookupPricing,
  listPricingOverrides,
  loadPricingOverrides,
  setPricingOverride,
} from '../llm/pricing.js';
import { conversationBudget, publicContextWindow } from '../llm/context-window.js';

export interface TierConfig {
  provider: string;
  model: string;
  /**
   * Reasoning-effort override for this tier. When set, requests routed
   * through the tier run at this effort unless the caller passed an explicit
   * `options.effort`. Omitted → the provider's per-tier default applies.
   */
  effort?: EffortLevel;
}

export interface CompressOptions {
  /** Total char budget for the compressed conversation. Default 180000. */
  targetChars?: number;
  /** Leading messages kept verbatim (system prompt, task statement). Default 2. */
  pinnedCount?: number;
  /** Trailing messages kept verbatim (current working context). Default 4. */
  keepRecent?: number;
  /** What the conversation is working on — focuses the distillation. */
  taskHint?: string;
}

export interface CompressResult {
  messages: LLMMessage[];
  originalChars: number;
  compressedChars: number;
  /** Which stages ran: 'distill-oversized', 'distill-middle', 'truncate', or 'none'. */
  methods: string[];
}

export type TierRouting = Partial<Record<ModelTier, TierConfig>>;

/**
 * Ordered substitutes per tier, tried when the tier's own model has failed
 * after its provider's retries. Outage cover, not routing: a candidate only
 * runs once the primary has thrown, the switch is logged and recorded on
 * the ledger entry, and the next call starts from the primary again.
 */
export type TierFallbacks = Partial<Record<ModelTier, TierConfig[]>>;

/** Drop malformed entries and copy the rest, so a bad settings payload cannot leave a half-usable table behind. */
function normalizeTierFallbacks(input: TierFallbacks | null | undefined): TierFallbacks {
  const out: TierFallbacks = {};
  if (!input) return out;
  for (const tier of ['smart', 'balanced', 'fast', 'code'] as ModelTier[]) {
    const list = input[tier];
    if (!Array.isArray(list)) continue;
    const kept = list
      .filter((c): c is TierConfig => !!c && typeof c.provider === 'string' && c.provider.length > 0 && typeof c.model === 'string' && c.model.length > 0)
      .map(c => ({ provider: c.provider, model: c.model, ...(c.effort ? { effort: c.effort } : {}) }));
    if (kept.length > 0) out[tier] = kept;
  }
  return out;
}

/** One concrete place a request can run: a registered provider plus the tier's model/effort overrides. */
/** A decision's usage in the ledger's shape. */
function settleUsageOf(result: DecisionResult): LLMCompletionResult['usage'] {
  return result.usage
    ? { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, ...(result.usage.costUsd !== undefined ? { costUsd: result.usage.costUsd } : {}) }
    : undefined;
}

/** Ledger attribution for a call made on another method's behalf (a decision emulated on a chat model). */
interface LedgerMeta { method?: string; site?: string }

/** Settles one goal-budget reservation against the call's real usage. */
type UsageSettle = (() => Promise<void>) & { usage?: LLMCompletionResult['usage']; failure?: string };

interface ResolvedRoute {
  provider: LLMProvider;
  modelOverride?: string;
  effortOverride?: EffortLevel;
  /**
   * Set when the model was recommended from the live catalog rather than
   * chosen: the provider's pinned default, tried next if the recommendation
   * fails (a just-released model the account cannot call yet, say).
   */
  pinnedFallback?: string;
}

/** Whether a failed attempt may still be retried elsewhere; both flip once the caller has seen anything. */
interface AttemptProgress {
  emittedChars: number;
  killed: boolean;
}

/**
 * The effective model behind one tier, with capabilities. `vision` is
 * tri-state: true = accepts image input, false = text-only, null = unknown
 * (treat as probably-capable rather than blocking).
 */
export interface TierCapability {
  provider: string;
  model: string | null;
  vision: boolean | null;
  /**
   * Total context window in tokens, or null when neither the provider nor
   * the public model catalog reports one. Null is not "small" — callers keep their own fixed budget
   * rather than deriving one from a number nobody supplied.
   */
  contextWindow: number | null;
  /** The tier's configured reasoning-effort override, when one is set. */
  effort?: EffortLevel;
  /** Effort levels the model supports ([] = no selectable effort). */
  supportedEfforts?: EffortLevel[];
}

export interface TierCapabilities {
  smart: TierCapability | null;
  balanced: TierCapability | null;
  fast: TierCapability | null;
  code: TierCapability | null;
  /**
   * Optional vision substitute: the model to use for an image-bearing step
   * when the requested tier's model is text-only. Null when not configured.
   */
  visionFallback: TierCapability | null;
  /**
   * Where `decide` requests run: a decision model (`native`) or a chat model
   * emulating one. Callers with per-step gates check `native` before spending
   * an emulated call where the gate would cost about what it saves.
   */
  decision?: { provider: string; model: string; native: boolean } | null;
}
import { AnthropicProvider } from '../llm/anthropic.js';
import { OpenAIProvider } from '../llm/openai.js';
import { ClaudeCliProvider } from '../llm/claude-cli.js';
import { CodexCliProvider } from '../llm/codex-cli.js';
import { AntigravityCliProvider } from '../llm/antigravity-cli.js';
import { OllamaProvider } from '../llm/ollama.js';
import { OpenRouterProvider } from '../llm/openrouter.js';
import { DeepSeekProvider } from '../llm/deepseek.js';
import { PeerLLMProvider } from '../llm/peerllm.js';
import { GrokProvider } from '../llm/grok.js';
import { GeminiProvider } from '../llm/google-gemini.js';
import { KimiProvider } from '../llm/kimi.js';
import { MetaProvider } from '../llm/meta.js';
import { MiniMaxProvider } from '../llm/minimax.js';

const log = new Log('LLM');

/** A call the person stopped with Kill in the LLM monitor. Never retried or routed elsewhere. */
class RequestKilledError extends Error {
  constructor() { super('Stopped with Kill in the LLM monitor'); this.name = 'RequestKilledError'; }
}

const LLM_INTERFACE = 'abjects:llm';

/** A `decide` request: typed questions about a state (see src/llm/decision.ts). */
export interface DecidePayload {
  state: DecisionState;
  questions: Record<string, DecisionQuestion>;
  /** The call point (src/core/decision-sites.ts); omitted for explicit calls, which always run. */
  site?: string;
  onBehalfOf?: string;
  goalId?: string;
  taskId?: string;
  /** Skip rather than emulate when no decision model is configured (the caller's gate is only worth a fast call). */
  nativeOnly?: boolean;
}

/** Where decisions go when routed explicitly: a decision model, or a chat model to emulate one. */
export interface DecisionRoute { provider: string; model: string }

export interface LLMQueryPayload {
  messages: LLMMessage[];
  options?: LLMCompletionOptions;
  provider?: string;
  /**
   * Who this call is really for, when the sender is calling on someone's
   * behalf. AgentAbject runs every agent's think step, so without this the
   * ledger attributes every agent's spend to AgentAbject and the one thing a
   * cost view has to answer — which agent is spending this — is unanswerable.
   * The sender's own identity is still recorded, as `via`.
   */
  onBehalfOf?: string;
}

export interface LLMGenerateCodePayload {
  language: string;
  description: string;
  context?: string;
}

export interface LLMAnalyzePayload {
  content: string;
  task: string;
}

/**
 * An in-flight call. Not a separate record: it is the same ledger entry the
 * call will finish as, still in `active` status.
 */
export type LLMActiveRequest = LLMLedgerEntry;

/**
 * Everything a provider told us about what one call consumed. Cache and
 * reasoning counts ride alongside the plain input/output pair because they
 * are separately priced, and `costUsd` is the provider's own charge when it
 * reports one (OpenRouter does) — always preferred over our arithmetic.
 */
export interface LLMUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
}

/**
 * One call, start to finish: who asked, what it ran on, what it consumed,
 * what it cost, and what was actually said. This is the ledger's unit of
 * record — the LLM object keeps every call as one of these, and everything
 * else (the monitor's active and history tabs, the stats line, the per-model
 * spend table) is a view or a rollup over them. Nothing is aggregated at
 * write time.
 *
 * `inputMessages` and `outputContent` are part of the entry, but they are
 * the one part that is not always resident: text is held in memory only for
 * the newest `residentTextEntries` calls and read back from storage on
 * demand for older ones. `hasText` says whether it is retrievable at all —
 * an entry whose text has been dropped, or that was recorded while text
 * storage was off, has `hasText: false` rather than an empty string that
 * would read as "the model said nothing".
 */
export interface LLMLedgerEntry {
  taskId?: string;
  goalId?: string;
  id: string;
  callerId: AbjectId;
  /**
   * Display name for whoever this call is attributed to: the `onBehalfOf`
   * subject when the sender named one, otherwise the sender itself.
   */
  callerName?: string;
  /**
   * The object that actually sent the request, when it differs from
   * `callerName`. Set only for on-behalf-of calls, so the machinery stays
   * visible without crowding the common case.
   */
  via?: string;
  method: string;
  provider: string;
  model: string;
  startTime: number;
  /** Undefined while the call is still running. */
  endTime?: number;
  elapsedMs: number;
  inputChars: number;
  outputChars: number;
  streaming: boolean;
  /** `active` entries are the in-flight calls the monitor's first tab shows. */
  status: 'active' | 'complete' | 'error';
  killed?: boolean;
  error?: string;
  /**
   * The tier the caller asked for (smart/balanced/fast/code), when it routed
   * by tier rather than naming a model. Without this, "what is the smart tier
   * costing me" is unanswerable from the ledger even though tier routing is
   * how most callers pick a model.
   */
  tier?: ModelTier;
  /**
   * `provider/model` this call stood in for, when it ran on a tier fallback
   * because the tier's own model had failed. Absent on ordinary calls, so
   * "how often did the fallback carry us" is one filter over the ledger.
   */
  fallbackOf?: string;
  /** Reasoning effort the call ran at. Drives token spend on reasoning models. */
  effort?: EffortLevel;
  /** The caller's output cap, for reading alongside a truncated finishReason. */
  maxTokens?: number;
  /**
   * How generation ended. `length`/`max_tokens` means the answer was cut off
   * mid-thought — a real failure that otherwise looks identical to a clean
   * completion, since the call returns normally and is billed in full.
   */
  finishReason?: string;
  usage?: LLMUsage;
  /**
   * What this call cost, in USD. Set from the provider's reported charge
   * when there is one, otherwise estimated from list prices. Undefined
   * means the model is unpriced — which is not the same as free.
   */
  costUsd?: number;
  /** True when costUsd came from a list-price estimate rather than the provider. */
  costEstimated?: boolean;
  /**
   * The prompt as sent, roles included. Present when this entry's text is
   * resident; read it back for an older entry with `getRequestDetail` or
   * `getLedger({ includeText: true })`.
   */
  inputMessages?: string;
  /** The completion as returned. Same residency rule as inputMessages. */
  outputContent?: string;
  /** Whether this entry's text is retrievable at all, resident or in storage. */
  hasText?: boolean;
  /** The decision site that asked, for `decide` calls (and emulation calls made for them). */
  site?: string;
  /** For `decide` calls: the policy mode, whether a chat model emulated it, and the answers in brief. */
  decision?: { mode: string; emulated: boolean; answers: string };
  /**
   * True for a call made in a private conversation or for a private goal or
   * task. Such an entry keeps its cost, tokens, times and route, but no
   * prompt or output text and no goal or task id.
   */
  private?: boolean;
}

/** The name the monitor's detail view speaks: an entry with its text filled in. */
export type LLMHistoryEntry = LLMLedgerEntry;

/**
 * How much of the ledger to keep, and how much of it to hold in memory.
 *
 * One clock governs everything an entry carries, text included — a call is
 * either still on the books with what it said, or it is gone. The resident
 * bound is separate and is about memory, not history: text is the bulky
 * part, so only the newest few calls keep theirs in RAM while the rest stay
 * one storage read away.
 */
export interface LLMLedgerRetention {
  /** Drop entries, text and all, older than this many days. 0 disables the age bound. */
  maxAgeDays: number;
  /**
   * Hard ceiling on retained entries regardless of age, oldest dropped
   * first. 0 disables it — a safety valve, not the primary bound.
   */
  maxEntries: number;
  /** Whether to store prompt and completion text at all. */
  keepText: boolean;
  /**
   * How many of the newest entries hold their text in memory. Older entries
   * keep their text in storage and load it on demand.
   */
  residentTextEntries: number;
}

/** Filter for reading back the ledger. */
export interface LLMLedgerQuery {
  limit?: number;
  offset?: number;
  /** Only entries started at or after this timestamp. */
  since?: number;
  /** Only entries started at or before this timestamp. */
  until?: number;
  provider?: string;
  model?: string;
  status?: 'active' | 'complete' | 'error';
  callerName?: string;
  /**
   * Fill in prompt/completion text for entries whose text is not resident.
   * Off by default: the history list renders from metadata, and paging text
   * nobody is going to read is the expensive part.
   */
  includeText?: boolean;
}

/**
 * Headline totals. A rollup over the retained ledger, recomputed from the
 * entries rather than maintained as running counters — so it can never drift
 * from the calls it claims to summarize, and it always describes exactly the
 * window the ledger still holds (`windowStart`..`windowEnd`).
 */
export interface LLMStats {
  totalRequests: number;
  totalInputChars: number;
  totalOutputChars: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalErrors: number;
  totalLatencyMs: number;
  /** Total spend across every model, in USD (reported + estimated). */
  totalCostUsd: number;
  /** Ledger entries the totals were computed from. */
  entryCount: number;
  /** Start time of the oldest retained entry (0 when the ledger is empty). */
  windowStart: number;
  /** Start time of the newest retained entry (0 when the ledger is empty). */
  windowEnd: number;
}

/**
 * Spend for one provider/model pair. Derived on demand by rolling up the
 * ledger — there is no separate stored aggregate to fall out of step with
 * the calls.
 */
export interface LLMModelSpend {
  key: string;
  provider: string;
  model: string;
  requests: number;
  errors: number;
  inputChars: number;
  outputChars: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  /** Total cost over the retained window: reportedCostUsd + estimatedCostUsd. */
  costUsd: number;
  /** Portion the provider billed us for directly. */
  reportedCostUsd: number;
  /** Portion derived from list prices. */
  estimatedCostUsd: number;
  /** Completed calls whose cost is unknown (no reported charge, no price entry). */
  unpricedRequests: number;
  totalLatencyMs: number;
  firstUsed: number;
  lastUsed: number;
  /** Cost per calendar day (local time), YYYY-MM-DD → USD. */
  byDay: Record<string, number>;
  /** Spend from calls made since this process started. */
  sessionCostUsd: number;
  /** Calls made since this process started. */
  sessionRequests: number;
}

/** The spend picture the LLM monitor renders, rolled up from the ledger. */
export interface LLMSpendReport {
  models: LLMModelSpend[];
  totals: {
    costUsd: number;
    reportedCostUsd: number;
    estimatedCostUsd: number;
    requests: number;
    errors: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    unpricedRequests: number;
  };
  todayCostUsd: number;
  sessionCostUsd: number;
  sessionStartedAt: number;
  /** Cost per day across all models, oldest first. */
  days: Array<{ day: string; costUsd: number }>;
  /**
   * Cost per routing tier. Tier is how most callers pick a model, so this is
   * usually the cut that answers "what is the expensive part of my setup".
   */
  byTier: Array<{ tier: string; costUsd: number; requests: number }>;
  /** Prices the user supplied, which override the built-in list. */
  pricingOverrides: Array<{ key: string; pricing: ModelPricing }>;
  /** How much history these totals cover. */
  retention: LLMLedgerRetention;
  entryCount: number;
  windowStart: number;
  windowEnd: number;
}

/**
 * Keepalive policy derived from a provider's CacheProfile: the economical
 * ping interval τ* (TTL minus a safety margin), the break-even idle horizon
 * I_max = τ*(w/r − 1) past which warmth costs more than the re-prefill it
 * prevents, and the per-arm ping budget that bounds total spend at roughly
 * one re-prefill even if every clock in the process lies.
 */
interface WarmPolicy {
  ttlMs: number;
  tauMs: number;
  iMaxMs: number;
  maxPings: number;
  minPrefixTokens: number;
}

/**
 * One tracked prompt-cache entry, mirroring (as well as the client can) a
 * prefix the provider currently holds warm. Identity is CONTENT — the
 * serialized (provider, model, message-prefix) — never the caller's
 * cacheKey, which is retained only for ping routing affinity and as the
 * release handle.
 *
 * Two clocks, deliberately distinct: `lastUsedAt` moves only on real
 * (paying) requests and decides whether warmth is still worth buying;
 * `lastWarmAt` moves on any successful refresh (real request or ping) and
 * tracks the provider's TTL. Pings never touch `lastUsedAt` — a keepalive
 * that could justify itself would never stop.
 */
interface WarmEntry {
  /** Short content hash for logs; identity is `serialized`. */
  id: string;
  providerName: string;
  model: string;
  messages: LLMMessage[];
  serialized: string;
  /** Last-seen routing key: replayed on pings, matched by releaseCache. */
  cacheKey?: string;
  prefixTokens: number;
  lastUsedAt: number;
  lastWarmAt: number;
  pingsRemaining: number;
  consecutiveFailures: number;
  pingInFlight: boolean;
  timer?: ReturnType<typeof setTimeout>;
  policy: WarmPolicy;
}

/**
 * The LLM object provides language model capabilities to the system.
 */
export class LLMObject extends Abject {
  private providers: Map<string, LLMProvider> = new Map();
  /**
   * Providers implemented by other abjects (registerProvider), by name. They
   * sit in `providers` like any built-in; this map records which ones may be
   * re-registered or withdrawn by message.
   */
  private remoteProviders: Map<string, RemoteLLMProvider> = new Map();
  /** Open provider streams: stream id → the backend allowed to feed it and where its chunks go. */
  private remoteStreams: Map<string, { backend: AbjectId; sink: (content: string) => void }> = new Map();
  private defaultProvider?: string;
  private tierRouting: TierRouting = {};
  private tierFallbacks: TierFallbacks = {};
  /** Optional vision substitute for image-bearing steps on text-only tiers. */
  private visionFallback?: TierConfig;

  // ── Decisions ─────────────────────────────────────────────────────
  /** Decision-only providers (TypeSafe). Chat providers that also decide are found in `providers`. */
  private decisionProviders: Map<string, DecisionProvider> = new Map();
  /** Explicit decision route from Settings; unset means auto (a keyed decision provider, else Fast). */
  private decisionRoute?: DecisionRoute;
  private decisionPolicy: DecisionPolicy = { ...DEFAULT_DECISION_POLICY, overrides: {} };
  /** Recent identical decisions, so a gate asked twice within a step pays once. */
  private decisionMemo = new Map<string, { at: number; result: DecisionResult }>();
  private static readonly DECISION_MEMO_MS = 60_000;
  private static readonly DECISION_MEMO_MAX = 200;
  /** Output cap for an emulated decision: short answer lines plus a reasoning model's thinking. */
  private static readonly EMULATION_MAX_TOKENS = 8192;

  // ── The ledger ────────────────────────────────────────────────────
  // Every call is one entry, from start to finish. Active requests are the
  // entries still in `active` status; history is the rest; the stats line
  // and the per-model spend table are rollups over the whole thing. There
  // is no second copy of any of it.
  //
  // Entries are resident for the whole retained window, because every
  // rollup scans them and metadata is cheap. Their TEXT is not: only the
  // newest `residentTextEntries` keep it in memory, and older entries load
  // it from storage on demand. Persistence is by calendar day — entries
  // chunk into one key per day (without text, so a rollup load stays cheap)
  // and each call's text gets its own key, written once and never rewritten.
  private _ledger: LLMLedgerEntry[] = [];
  private _byId: Map<string, LLMLedgerEntry> = new Map();
  /** Prompt text for in-flight calls, held until the entry completes. */
  private _pendingText: Map<string, string> = new Map();
  /** Fired by killRequest; each in-flight call stops waiting on it. */
  private _killSwitches: Map<string, AbortController> = new Map();
  /** Goal and task ids whose calls are private (markPrivate). Memory only. */
  private privateScopes: Set<string> = new Set();
  /**
   * The task a private ledger entry ran for, kept beside the entry instead of
   * on it so getTaskUsage can still total a private task's spend. Memory
   * only; dropped when the task's privacy scope ends.
   */
  private _privateTaskOf: Map<string, string> = new Map();
  private readonly _sessionStartedAt = Date.now();
  private storageId?: AbjectId;

  private _retention: LLMLedgerRetention = {
    maxAgeDays: 7,
    maxEntries: 0,
    keepText: true,
    residentTextEntries: 50,
  };

  /** Day keys whose chunk changed and needs rewriting. */
  private dirtyDays: Set<string> = new Set();
  private ledgerSaveTimer?: ReturnType<typeof setTimeout>;
  private static readonly LEDGER_SAVE_DEBOUNCE_MS = 5000;
  private static readonly LEDGER_DAY_PREFIX = 'llm:ledger:day:';
  private static readonly LEDGER_TEXT_PREFIX = 'llm:ledger:text:';
  private static readonly LEDGER_INDEX_KEY = 'llm:ledger:days';
  private static readonly RETENTION_STORAGE_KEY = 'llm:ledgerRetention';

  // ── Daily spend ────────────────────────────────────────────────────
  //
  // What each requester spent today, in USD, kept across restarts in one
  // small record. Budgets read it (TaskReviewer's daily learning budget):
  // the ledger cannot serve them, since it lives in memory unless Storage
  // was up when this object started, and it holds every call's text.
  // Storage is found when first needed, for this record only.
  private static readonly DAILY_SPEND_KEY = 'llm:daily-spend';
  /** The built-in objects that may mark a goal or task private (markPrivate). */
  // Not JobManager: every job's calls arrive from it, so job code could
  // otherwise unmark a private goal. Its own private calls carry the flag.
  private static readonly PRIVATE_SCOPE_MARKERS = ['GoalManager', 'AgentAbject', 'Chat', 'ScrumMaster'] as const;
  private dailySpend: { day: string; byCaller: Record<string, number> } = { day: '', byCaller: {} };
  private dailySpendLoad?: Promise<void>;
  private dailySpendStorageId?: AbjectId;
  private dailySpendSaveTimer?: ReturnType<typeof setTimeout>;
  private static readonly PRICING_STORAGE_KEY = 'llm:pricingOverrides';

  private _paused = false;
  private readonly _MAX_CONTENT_CHARS = 10_000;

  // ── Usage-manager resolution cache ───────────────────────────────────
  // reserveUsageFor runs on every metered goal call. Cache:
  //   Tier 1: WorkspaceManager id + callerId -> owning workspace registryId
  //           (keyed strictly by msg.routing.from, never payload/onBehalfOf).
  //   Tier 2: workspace registryId -> GoalManager id, populated ONLY after
  //           subscribing to that registry so objectUnregistered / registration
  //           events invalidate stale entries synchronously via FIFO mailbox
  //           ordering. Negative (null) lookups are never cached.
  private static readonly USAGE_CACHE_MAX_CALLERS = 2048;
  private cachedWorkspaceManagerId?: AbjectId;
  private callerWorkspaceRegistry = new Map<AbjectId, AbjectId>();
  private goalManagerByRegistry = new Map<AbjectId, AbjectId>();
  private subscribedUsageRegistries = new Set<AbjectId>();
  private usageRegistrySubscribeInFlight = new Map<AbjectId, Promise<boolean>>();
  private registryEventGen = new Map<AbjectId, number>();
  private usageCacheStopped = false;

  // ── Prompt-cache keepalive (the "cache warmer") ───────────────────────
  // Distinct from the progress-heartbeat keepaliveTimer in complete/stream:
  // this one re-reads large prompt prefixes on a timer during agent pauses
  // so the provider's prompt cache stays warm (cached reads at ~0.1× input
  // price instead of a full re-prefill after eviction). Default OFF — every
  // ping spends real money on the user's key.
  private cacheKeepaliveEnabled = false;
  /** Latched by the circuit breaker; only an explicit reconfigure resets it. */
  private cacheKeepaliveTripped = false;
  /** Content-addressed registry, small enough that identity is by string compare. */
  private warmEntries: WarmEntry[] = [];
  private _warmStats = { pings: 0, pingFailures: 0, pingInputTokens: 0, pingOutputTokens: 0, entriesDropped: 0 };
  /** Rolling window of ping send-times backing the runaway circuit breaker. */
  private _warmPingTimes: number[] = [];

  /** Max concurrently tracked prefixes; each retains a potentially large prompt. */
  private static readonly WARM_MAX_ENTRIES = 8;
  /** Safety margin under the provider TTL covering ping latency, jitter, and TTL-enforcement slack. */
  private static readonly WARM_TTL_MARGIN_S = 60;
  /** Consecutive ping failures before the entry is dropped (a failing ping means the cache is probably cold; retrying is paying to find out). */
  private static readonly WARM_MAX_PING_FAILURES = 2;
  /** Ping generation cap: a cache read, not an answer. */
  private static readonly WARM_PING_MAX_TOKENS = 8;
  /**
   * Circuit breaker: 3× the theoretical fleet maximum (8 entries pinging
   * every 240s ≈ 120/hour). Exceeding this means a bug category we didn't
   * foresee — disable the feature entirely rather than keep spending.
   */
  private static readonly WARM_MAX_PINGS_PER_HOUR = 360;

  constructor() {
    super({
      manifest: {
        name: 'LLM',
        description:
          'Language model service. Provides completion, code generation, and analysis capabilities. Use cases: generate text completions, analyze or summarize text, generate code from natural language.',
        version: '1.0.0',
        interface: {
            id: LLM_INTERFACE,
            name: 'LLM',
            description: 'Language model operations',
            methods: [
              {
                name: 'complete',
                description: 'Complete a conversation. Returns content, finishReason, resolved model, execution provenance, preserved thinking blocks when present, and full usage (inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, priced costUsd fallback).',
                parameters: [
                  {
                    name: 'messages',
                    type: {
                      kind: 'array',
                      elementType: { kind: 'reference', reference: 'LLMMessage' },
                    },
                    description: 'Conversation messages',
                  },
                  {
                    name: 'options',
                    type: { kind: 'reference', reference: 'LLMCompletionOptions' },
                    description: 'Completion options',
                    optional: true,
                  },
                  {
                    name: 'private',
                    type: { kind: 'primitive', primitive: 'boolean' },
                    description: 'true for a call made in a private conversation or for private work: metered as usual, with no prompt or output text kept in the ledger',
                    optional: true,
                  },
                ],
                returns: { kind: 'reference', reference: 'LLMCompletionResult' },
              },
              {
                name: 'generateCode',
                description: 'Generate code from description',
                parameters: [
                  {
                    name: 'language',
                    type: { kind: 'primitive', primitive: 'string' },
                    description: 'Programming language',
                  },
                  {
                    name: 'description',
                    type: { kind: 'primitive', primitive: 'string' },
                    description: 'What the code should do',
                  },
                  {
                    name: 'context',
                    type: { kind: 'primitive', primitive: 'string' },
                    description: 'Additional context (e.g., existing code)',
                    optional: true,
                  },
                  {
                    name: 'private',
                    type: { kind: 'primitive', primitive: 'boolean' },
                    description: 'true for a call made in a private conversation or for private work: metered as usual, with no prompt or output text kept in the ledger',
                    optional: true,
                  },
                ],
                returns: { kind: 'primitive', primitive: 'string' },
              },
              {
                name: 'analyze',
                description: 'Analyze content',
                parameters: [
                  {
                    name: 'content',
                    type: { kind: 'primitive', primitive: 'string' },
                    description: 'Content to analyze',
                  },
                  {
                    name: 'task',
                    type: { kind: 'primitive', primitive: 'string' },
                    description: 'Analysis task',
                  },
                  {
                    name: 'private',
                    type: { kind: 'primitive', primitive: 'boolean' },
                    description: 'true for a call made in a private conversation or for private work: metered as usual, with no prompt or output text kept in the ledger',
                    optional: true,
                  },
                ],
                returns: { kind: 'primitive', primitive: 'string' },
              },
              {
                name: 'stream',
                description: 'Stream a conversation completion. Sends llmChunk events for each token; returns full accumulated content, stopReason, resolved model, execution provenance, preserved thinking blocks when present, and full usage (inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, priced costUsd fallback).',
                parameters: [
                  {
                    name: 'messages',
                    type: {
                      kind: 'array',
                      elementType: { kind: 'reference', reference: 'LLMMessage' },
                    },
                    description: 'Conversation messages',
                  },
                  {
                    name: 'options',
                    type: { kind: 'reference', reference: 'LLMCompletionOptions' },
                    description: 'Completion options',
                    optional: true,
                  },
                  {
                    name: 'private',
                    type: { kind: 'primitive', primitive: 'boolean' },
                    description: 'true for a call made in a private conversation or for private work: metered as usual, with no prompt or output text kept in the ledger',
                    optional: true,
                  },
                ],
                returns: { kind: 'object', properties: {
                  content: { kind: 'primitive', primitive: 'string' },
                } },
              },
              {
                name: 'compress',
                description: 'Shrink an oversized conversation to fit a character budget. Oversized messages are split into chunks and distilled in parallel by a fast-tier model (preserving findings, errors, IDs, and partial results); the conversation middle is summarized next; deterministic head+tail truncation guarantees the budget as a last resort. Returns the compressed messages plus before/after sizes. Use this when a complete/stream call fails with PROMPT_TOO_LONG.',
                parameters: [
                  {
                    name: 'messages',
                    type: {
                      kind: 'array',
                      elementType: { kind: 'reference', reference: 'LLMMessage' },
                    },
                    description: 'Conversation messages to compress',
                  },
                  {
                    name: 'options',
                    type: { kind: 'reference', reference: 'CompressOptions' },
                    description: 'Optional: targetChars (default 180000), pinnedCount (leading messages kept verbatim, default 2), keepRecent (trailing messages kept verbatim, default 4), taskHint (what the conversation is working on — improves distillation relevance)',
                    optional: true,
                  },
                  {
                    name: 'private',
                    type: { kind: 'primitive', primitive: 'boolean' },
                    description: 'true for a call made in a private conversation or for private work: metered as usual, with no prompt or output text kept in the ledger',
                    optional: true,
                  },
                ],
                returns: { kind: 'object', properties: {
                  messages: { kind: 'array', elementType: { kind: 'reference', reference: 'LLMMessage' } },
                  originalChars: { kind: 'primitive', primitive: 'number' },
                  compressedChars: { kind: 'primitive', primitive: 'number' },
                  methods: { kind: 'array', elementType: { kind: 'primitive', primitive: 'string' } },
                } },
              },
              {
                name: 'listProviders',
                description: 'List available LLM providers',
                parameters: [],
                returns: {
                  kind: 'array',
                  elementType: { kind: 'primitive', primitive: 'string' },
                },
              },
              {
                name: 'listProviderDescriptions',
                description: 'List self-describing UI metadata for every known provider type (id, label, credential mode, default models, …). Returns descriptions for all known providers regardless of credential state, so settings UIs can render the full provider list before configure().',
                parameters: [],
                returns: {
                  kind: 'array',
                  elementType: { kind: 'reference', reference: 'LLMProviderDescription' },
                },
              },
              {
                name: 'probeProvider',
                description: 'Whether one provider can serve right now, without registering it: checks an API key with the provider, asks a local server at its address, looks for a CLI on PATH. Taken from SettingsManager only.',
                parameters: [
                  { name: 'provider', type: { kind: 'primitive', primitive: 'string' }, description: 'Provider id' },
                  { name: 'credential', type: { kind: 'primitive', primitive: 'string' }, description: 'The API key or address to check', optional: true },
                ],
                returns: { kind: 'reference', reference: 'CredentialCheck' },
              },
              {
                name: 'registerProvider',
                description:
                  'Register the sending abject as an LLM provider, usually from its startup handler. ' +
                  'The provider then appears beside the built-in ones (Settings → AI tier routing, listProviders, the ledger) and the calls routed to it arrive as messages to the abject: ' +
                  'providerComplete { messages, options } → reply { content, finishReason?, usage? }. ' +
                  'With streaming: true, providerStream { streamId, messages, options } instead: emit providerChunk { streamId, content } events to this LLM object for each piece, then reply { chunks, stopReason?, usage? } where chunks is how many you emitted. ' +
                  'With liveModels: true, providerModels {} → ModelInfo[]. options.model is always filled in. ' +
                  'usage is { inputTokens, outputTokens, costUsd? }; reporting costUsd prices the call in the ledger. ' +
                  'Built-in provider names are reserved. A name is held by one abject, or by every abject of one installed package (each workspace runs one; any may serve). ' +
                  'Registration lives as long as this LLM object: register again on startup. Returns { name, registered, backends }.',
                parameters: [
                  { name: 'name', type: { kind: 'primitive', primitive: 'string' }, description: 'Provider id: lowercase letters, digits, ".", "_" or "-"' },
                  { name: 'label', type: { kind: 'primitive', primitive: 'string' }, description: 'Label shown in the provider dropdown', optional: true },
                  { name: 'models', type: { kind: 'array', elementType: { kind: 'reference', reference: 'ModelInfo' } }, description: 'Models offered: [{ id, name, vision?, efforts?, contextWindow? }]', optional: true },
                  { name: 'defaultTierModels', type: { kind: 'object', properties: {} }, description: 'Model per tier when routing names none: { smart?, balanced?, fast?, code? }', optional: true },
                  { name: 'streaming', type: { kind: 'primitive', primitive: 'boolean' }, description: 'The abject implements providerStream', optional: true },
                  { name: 'liveModels', type: { kind: 'primitive', primitive: 'boolean' }, description: 'The abject implements providerModels', optional: true },
                  { name: 'timeoutMs', type: { kind: 'primitive', primitive: 'number' }, description: 'Longest a call may run without progress, 5000 to 3600000 ms (default 600000)', optional: true },
                ],
                returns: { kind: 'object', properties: {} },
              },
              {
                name: 'unregisterProvider',
                description: 'Withdraw the sending abject from a provider it serves. The provider is removed when no abject serves it. Returns true when the sender was serving it.',
                parameters: [
                  { name: 'name', type: { kind: 'primitive', primitive: 'string' }, description: 'Provider id' },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'setProvider',
                description: 'Set the default provider',
                parameters: [
                  {
                    name: 'name',
                    type: { kind: 'primitive', primitive: 'string' },
                    description: 'Provider name',
                  },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'getStats',
                description: 'Get rolled-up stats, the calls currently in flight, recent history, and paused state. The stats are recomputed from the call ledger rather than kept as running counters, so they always describe exactly the window the ledger still retains (see stats.windowStart/windowEnd and the retention policy); activeRequests and history are cuts of that same ledger, not separate records.',
                parameters: [],
                returns: { kind: 'object', properties: {
                  stats: { kind: 'reference', reference: 'LLMStats' },
                  activeRequests: { kind: 'array', elementType: { kind: 'reference', reference: 'LLMActiveRequest' } },
                  history: { kind: 'array', elementType: { kind: 'reference', reference: 'LLMLedgerEntry' } },
                  retention: { kind: 'reference', reference: 'LLMLedgerRetention' },
                  paused: { kind: 'primitive', primitive: 'boolean' },
                }},
              },
              {
                name: 'getSpend',
                description: 'Get spend broken down by provider and model, rolled up from the call ledger. Returns { models, totals, todayCostUsd, sessionCostUsd, sessionStartedAt, days, pricingOverrides, retention, entryCount, windowStart, windowEnd }. Costs are the provider-reported charge where the provider reports one, otherwise an estimate from published list prices; calls with neither are counted in unpricedRequests rather than as free. The totals cover the retained ledger window, not necessarily all time — widen retention to widen the window. Session figures cover this process only.',
                parameters: [],
                returns: { kind: 'reference', reference: 'LLMSpendReport' },
              },
              {
                name: 'getDailySpend',
                description: "Today's model spend in USD (local day), kept across restarts: the total, each requester's share, and with callerName that requester's spentUsd. Daily budgets read it.",
                parameters: [
                  { name: 'callerName', type: { kind: 'primitive', primitive: 'string' }, description: 'A requester as the ledger names it, e.g. TaskReviewer', optional: true },
                ],
                returns: { kind: 'object', properties: {
                  day: { kind: 'primitive', primitive: 'string' },
                  totalUsd: { kind: 'primitive', primitive: 'number' },
                  spentUsd: { kind: 'primitive', primitive: 'number' },
                } },
              },
              {
                name: 'setModelPricing',
                description: 'Set (or clear) the price used to estimate cost for a model whose provider does not report one. The model is matched as a prefix, so a family name covers every dated snapshot in it. Pass pricing null to clear an override and fall back to the built-in price list. Persisted.',
                parameters: [
                  { name: 'provider', type: { kind: 'primitive', primitive: 'string' }, description: 'Provider name, e.g. anthropic' },
                  { name: 'model', type: { kind: 'primitive', primitive: 'string' }, description: 'Model id or id prefix, e.g. claude-opus-5' },
                  { name: 'pricing', type: { kind: 'reference', reference: 'ModelPricing' }, description: 'USD per million tokens: { inputPerMTok, outputPerMTok, cacheReadPerMTok?, cacheWritePerMTok? }. Null clears the override.', optional: true },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'getModelPricing',
                description: 'Get the price that would be applied to a provider/model pair, including whether it came from the built-in list or a user override. Returns null when the model is unpriced.',
                parameters: [
                  { name: 'provider', type: { kind: 'primitive', primitive: 'string' }, description: 'Provider name' },
                  { name: 'model', type: { kind: 'primitive', primitive: 'string' }, description: 'Model id' },
                ],
                returns: { kind: 'reference', reference: 'ModelPricing' },
              },
              {
                name: 'getLedger',
                description: 'Read back recorded calls, newest first. Every LLM call is one ledger entry carrying caller, method, provider, model, routing (tier/effort/maxTokens), how generation ended, timings, character and token counts (including cache reads/writes and reasoning tokens), cost, and the prompt and completion text. Active requests and history are both cuts of this list — filter by status. Returns { entries, total, retention }.',
                parameters: [
                  { name: 'limit', type: { kind: 'primitive', primitive: 'number' }, description: 'Max entries to return (default 200, cap 2000)', optional: true },
                  { name: 'offset', type: { kind: 'primitive', primitive: 'number' }, description: 'Entries to skip, for paging', optional: true },
                  { name: 'since', type: { kind: 'primitive', primitive: 'number' }, description: 'Only calls started at or after this epoch-ms timestamp', optional: true },
                  { name: 'until', type: { kind: 'primitive', primitive: 'number' }, description: 'Only calls started at or before this epoch-ms timestamp', optional: true },
                  { name: 'provider', type: { kind: 'primitive', primitive: 'string' }, description: 'Only calls on this provider', optional: true },
                  { name: 'model', type: { kind: 'primitive', primitive: 'string' }, description: 'Only calls on this model', optional: true },
                  { name: 'status', type: { kind: 'primitive', primitive: 'string' }, description: "'active' | 'complete' | 'error'", optional: true },
                  { name: 'callerName', type: { kind: 'primitive', primitive: 'string' }, description: 'Only calls made by this object', optional: true },
                  { name: 'includeText', type: { kind: 'primitive', primitive: 'boolean' }, description: 'Fill in prompt/completion text for entries whose text is no longer resident. Off by default — the history list renders from metadata.', optional: true },
                ],
                returns: { kind: 'object', properties: {
                  entries: { kind: 'array', elementType: { kind: 'reference', reference: 'LLMLedgerEntry' } },
                  total: { kind: 'primitive', primitive: 'number' },
                  retention: { kind: 'reference', reference: 'LLMLedgerRetention' },
                }},
              },
              {
                name: 'getLedgerRetention',
                description: 'Get how much of the call ledger is kept and how much of it is held in memory: { maxAgeDays, maxEntries, keepText, residentTextEntries }.',
                parameters: [],
                returns: { kind: 'reference', reference: 'LLMLedgerRetention' },
              },
              {
                name: 'setLedgerRetention',
                description: 'Set how much of the call ledger to keep, and how much of it to hold in memory. One clock governs everything an entry carries, prompt and completion text included: a call is either still on the books with what it said, or it is gone. residentTextEntries is a memory bound rather than a history one — text beyond the newest N entries stays in storage and loads on demand. A tightened policy is applied immediately, not at the next call. Persisted. Returns the effective policy.',
                parameters: [
                  { name: 'maxAgeDays', type: { kind: 'primitive', primitive: 'number' }, description: 'Drop entries, text and all, older than this many days (0 = no age bound). Default 7.', optional: true },
                  { name: 'maxEntries', type: { kind: 'primitive', primitive: 'number' }, description: 'Hard ceiling on retained entries regardless of age, oldest dropped first (0 = no count bound). A safety valve; the age bound is the primary one. Default 0.', optional: true },
                  { name: 'keepText', type: { kind: 'primitive', primitive: 'boolean' }, description: 'Whether to store prompt and completion text at all. Turning this off deletes what is already stored. Default true.', optional: true },
                  { name: 'residentTextEntries', type: { kind: 'primitive', primitive: 'number' }, description: 'How many of the newest entries hold their text in memory; older ones read it back from storage on demand. Default 50.', optional: true },
                ],
                returns: { kind: 'reference', reference: 'LLMLedgerRetention' },
              },
              {
                name: 'repriceLedger',
                description: 'Recompute recorded costs against the current price list, using the token counts each call already carries. Calls the provider billed directly are left untouched. Run this after setModelPricing to apply a new price to calls that were already recorded, including ones that were unpriced at the time. Returns { repriced, nowPriced }.',
                parameters: [],
                returns: { kind: 'object', properties: {
                  repriced: { kind: 'primitive', primitive: 'number' },
                  nowPriced: { kind: 'primitive', primitive: 'number' },
                }},
              },
              {
                name: 'clearLedger',
                description: 'Delete every recorded call, its stored prompt/completion text, and therefore every total rolled up from them. Calls still in flight are kept. Does not affect the price list or the retention policy.',
                parameters: [],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'resetSpend',
                description: 'Alias for clearLedger, kept for callers written against the earlier name.',
                parameters: [],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'killRequest',
                description: 'Kill an active LLM request',
                parameters: [
                  { name: 'requestId', type: { kind: 'primitive', primitive: 'string' }, description: 'The request ID to kill' },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'releaseCache',
                description: 'Stop keeping the prompt cache warm for a cache key. Send this (fire-and-forget) when the task or conversation that was passing options.cacheKey reaches a terminal state, so the keepalive never keeps a dead session warm. Returns the number of tracked prefixes released.',
                parameters: [
                  { name: 'cacheKey', type: { kind: 'primitive', primitive: 'string' }, description: 'The cacheKey the requests were sent with' },
                ],
                returns: { kind: 'primitive', primitive: 'number' },
              },
              {
                name: 'pause',
                description: 'Pause the LLM object, rejecting new requests',
                parameters: [],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'unpause',
                description: 'Unpause the LLM object, accepting requests again',
                parameters: [],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'getRequestDetail',
                description: 'Get the full detail of a request including prompt and output (a private call shows no text)',
                parameters: [
                  { name: 'requestId', type: { kind: 'primitive', primitive: 'string' }, description: 'The request ID' },
                ],
                returns: { kind: 'reference', reference: 'LLMHistoryEntry' },
              },
              {
                name: 'markPrivate',
                description: 'Mark a goal or task private, or end its privacy (built-in goal, agent and chat objects only; memory only). Calls carrying that goalId or taskId are then private: metered and budgeted as usual, with no prompt or output text, goal or task id kept in the ledger, and no prompt cache keepalive.',
                parameters: [
                  { name: 'goalId', type: { kind: 'primitive', primitive: 'string' }, description: 'Goal whose calls are private', optional: true },
                  { name: 'taskId', type: { kind: 'primitive', primitive: 'string' }, description: 'Task whose calls are private (also matched against options.cacheKey)', optional: true },
                  { name: 'active', type: { kind: 'primitive', primitive: 'boolean' }, description: 'true to mark private, false when the goal or task is gone' },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'listProviderModels',
                description: 'List available models for a specific provider',
                parameters: [
                  { name: 'provider', type: { kind: 'primitive', primitive: 'string' }, description: 'Provider name' },
                  { name: 'ollamaUrl', type: { kind: 'primitive', primitive: 'string' }, description: 'Ollama base URL (optional, for listing before registration)', optional: true },
                ],
                returns: { kind: 'array', elementType: { kind: 'reference', reference: 'ModelInfo' } },
              },
              {
                name: 'setTierRouting',
                description: 'Set per-tier provider, model, and optional reasoning-effort routing, plus optional per-tier fallback models tried when the tier\'s own model fails',
                parameters: [
                  { name: 'tierRouting', type: { kind: 'reference', reference: 'TierRouting' }, description: 'Mapping from tier to { provider, model, effort? } — effort (none/minimal/low/medium/high/xhigh/max) overrides the provider default for requests routed through that tier' },
                  { name: 'tierFallbacks', type: { kind: 'reference', reference: 'TierFallbacks' }, description: 'Mapping from tier to an ordered list of { provider, model, effort? } substitutes. A substitute runs only after the tier\'s own model has thrown (its provider\'s retries included) and before any output was streamed; the switch is logged and the ledger entry carries fallbackOf. Omit to leave unchanged, null to clear.', optional: true },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'getTierRouting',
                description: 'Get current per-tier provider and model routing',
                parameters: [],
                returns: { kind: 'reference', reference: 'TierRouting' },
              },
              {
                name: 'describeTiers',
                description: 'Describe the effective model behind each tier (smart/balanced/fast/code) including capabilities. Returns { smart, balanced, fast, code, visionFallback } where each entry is { provider, model, vision, effort?, supportedEfforts } — vision is true when the model accepts image input, false when it is text-only, and null when unknown; effort is the tier\'s configured reasoning-effort override when one is set; supportedEfforts lists the effort levels the model accepts ([] = no selectable effort). visionFallback is the optional substitute model for image-bearing steps when a tier is text-only (null when not configured); to use it, pass its provider in the request payload and its model in options.model. Consult this before sending image content: pick a tier whose vision is not false, use the fallback, or omit the image.',
                parameters: [],
                returns: { kind: 'reference', reference: 'TierCapabilities' },
              },
              {
                name: 'getContextBudget',
                description: 'How much conversation a model takes: its context window and the character budgets that follow from it. Give a tier (the model routed to it), or a provider and model (e.g. a vision fallback). Returns { tier?, provider, model, windowTokens, soft, hard }: windowTokens is the window in tokens (null when neither the provider nor the public model catalog reports one), soft is the size in characters at which a conversation should start eliding, hard where it may summarize. An unknown window gets a small fixed budget. Size what one step shows (a result, an observation, an attached file) as a share of soft.',
                parameters: [
                  { name: 'tier', type: { kind: 'primitive', primitive: 'string' }, description: 'smart, balanced, fast or code', optional: true },
                  { name: 'provider', type: { kind: 'primitive', primitive: 'string' }, description: 'A provider name, with model', optional: true },
                  { name: 'model', type: { kind: 'primitive', primitive: 'string' }, description: 'A model id, with provider', optional: true },
                ],
                returns: { kind: 'object', properties: {
                  provider: { kind: 'primitive', primitive: 'string' },
                  model: { kind: 'primitive', primitive: 'string' },
                  windowTokens: { kind: 'primitive', primitive: 'number' },
                  soft: { kind: 'primitive', primitive: 'number' },
                  hard: { kind: 'primitive', primitive: 'number' },
                } },
              },
              {
                name: 'getVisionModel',
                description: 'The first configured model that accepts image input, searched in tier order (smart, balanced, fast) and then the vision fallback. Returns { tier, provider, model, vision } or null when every configured model is text-only. Consult this BEFORE building a workflow around screenshots or image analysis: null means images sent to the LLM are silently replaced with text notes, so visual verification is impossible until a vision-capable model is configured.',
                parameters: [],
                returns: {
                  kind: 'union',
                  variants: [
                    { kind: 'reference', reference: 'TierCapability' },
                    { kind: 'primitive', primitive: 'null' },
                  ],
                },
              },
              {
                name: 'transcribe',
                description: 'Transcribe audio to text (speech-to-text). Routes to the first registered provider with a transcription API unless a provider is named.',
                parameters: [
                  { name: 'audio', type: { kind: 'object', properties: { base64: { kind: 'primitive', primitive: 'string' }, mimeType: { kind: 'primitive', primitive: 'string' } } }, description: 'Encoded audio: { base64, mimeType }' },
                  { name: 'provider', type: { kind: 'primitive', primitive: 'string' }, description: 'Provider name (optional; auto-selected when omitted)', optional: true },
                  { name: 'model', type: { kind: 'primitive', primitive: 'string' }, description: 'Transcription model id (optional)', optional: true },
                  { name: 'language', type: { kind: 'primitive', primitive: 'string' }, description: 'Spoken language hint (optional)', optional: true },
                ],
                returns: { kind: 'object', properties: {
                  text: { kind: 'primitive', primitive: 'string' },
                  provider: { kind: 'primitive', primitive: 'string' },
                } },
              },
              {
                name: 'synthesize',
                description: 'Synthesize speech audio from text (text-to-speech). Returns encoded audio as { base64, mimeType }. Routes to the first registered provider with a speech API unless a provider is named.',
                parameters: [
                  { name: 'text', type: { kind: 'primitive', primitive: 'string' }, description: 'Text to speak' },
                  { name: 'provider', type: { kind: 'primitive', primitive: 'string' }, description: 'Provider name (optional; auto-selected when omitted)', optional: true },
                  { name: 'model', type: { kind: 'primitive', primitive: 'string' }, description: 'Speech model id (optional)', optional: true },
                  { name: 'voice', type: { kind: 'primitive', primitive: 'string' }, description: 'Voice id (optional; provider default when omitted)', optional: true },
                ],
                returns: { kind: 'object', properties: {
                  base64: { kind: 'primitive', primitive: 'string' },
                  mimeType: { kind: 'primitive', primitive: 'string' },
                  provider: { kind: 'primitive', primitive: 'string' },
                } },
              },
              {
                name: 'supportsSpeech',
                description: 'Which speech directions a registered provider can serve right now',
                parameters: [],
                returns: { kind: 'object', properties: {
                  transcribe: { kind: 'primitive', primitive: 'boolean' },
                  synthesize: { kind: 'primitive', primitive: 'boolean' },
                  transcribeProvider: { kind: 'primitive', primitive: 'string' },
                  synthesizeProvider: { kind: 'primitive', primitive: 'string' },
                } },
              },
              {
                name: 'decide',
                description: 'Answer typed questions about a state with probabilities (a decision model, or a chat model emulating one): choice picks one of 2-255 options, noul gives the probability of yes, score places the state on 2-10 ordered levels. Cannot generate text. Built-in callers name a site; its policy mode comes back with the answer, or { skipped: true } when the policy switches the site off.',
                parameters: [
                  { name: 'state', type: { kind: 'object', properties: {} }, description: 'The material to judge: text, a JSON object, or an array of text' },
                  { name: 'questions', type: { kind: 'object', properties: {} }, description: 'Question id → { type: "choice"|"noul"|"score", instructions, criteria }' },
                  { name: 'site', type: { kind: 'primitive', primitive: 'string' }, description: 'Decision site id (src/core/decision-sites.ts); omit for an explicit call, which always runs', optional: true },
                  { name: 'goalId', type: { kind: 'primitive', primitive: 'string' }, description: 'Goal to charge the call to', optional: true },
                  { name: 'onBehalfOf', type: { kind: 'primitive', primitive: 'string' }, description: 'Name to attribute the call to in the ledger', optional: true },
                  { name: 'private', type: { kind: 'primitive', primitive: 'boolean' }, description: 'true for a decision about private material: metered as usual, with no state or answers kept in the ledger or logs', optional: true },
                ],
                returns: { kind: 'object', properties: {
                  answers: { kind: 'object', properties: {} },
                  model: { kind: 'primitive', primitive: 'string' },
                  provider: { kind: 'primitive', primitive: 'string' },
                  emulated: { kind: 'primitive', primitive: 'boolean' },
                  calibrated: { kind: 'primitive', primitive: 'boolean' },
                  mode: { kind: 'primitive', primitive: 'string' },
                } },
              },
              {
                name: 'setDecisionPolicy',
                description: 'Set the decision gates (on | off, for every built-in site at once) and per-site mode overrides (site id → off | advise | act, capped at the site\'s own mode)',
                parameters: [
                  { name: 'gates', type: { kind: 'primitive', primitive: 'string' }, description: 'on (every built-in site runs at its own mode) or off (none run; explicit calls still do)', optional: true },
                  { name: 'overrides', type: { kind: 'object', properties: {} }, description: 'Site id → mode; replaces the previous overrides', optional: true },
                ],
                returns: { kind: 'object', properties: {} },
              },
              {
                name: 'getDecisionPolicy',
                description: 'The decision gates, overrides, where decisions run, and every site with its effective mode',
                parameters: [],
                returns: { kind: 'object', properties: {} },
              },
              {
                name: 'getDecisionStats',
                description: 'Per-site rollup of decision calls in the ledger (count, emulated share, errors, latency, cost, recent answers), for calibrating site modes',
                parameters: [
                  { name: 'site', type: { kind: 'primitive', primitive: 'string' }, description: 'Only this site', optional: true },
                  { name: 'since', type: { kind: 'primitive', primitive: 'number' }, description: 'Only calls started at or after this epoch-ms time', optional: true },
                ],
                returns: { kind: 'object', properties: {} },
              },
            ],
            events: [
              { name: 'requestStarted', description: 'Emitted when a new LLM request begins', payload: { kind: 'reference', reference: 'LLMActiveRequest' } },
              { name: 'requestCompleted', description: 'Emitted when an LLM request finishes', payload: { kind: 'object', properties: {} } },
              { name: 'requestError', description: 'Emitted when an LLM request fails', payload: { kind: 'object', properties: {} } },
              { name: 'requestProgress', description: 'Emitted periodically during streaming with output progress', payload: { kind: 'object', properties: {} } },
              { name: 'paused', description: 'Emitted when the LLM is paused', payload: { kind: 'primitive', primitive: 'boolean' } },
              { name: 'unpaused', description: 'Emitted when the LLM is unpaused', payload: { kind: 'primitive', primitive: 'boolean' } },
              { name: 'providersChanged', description: 'A provider implemented by another abject was registered, updated or withdrawn; payload { name, registered }', payload: { kind: 'object', properties: {} } },
            ],
          },
        tags: ['system', 'llm', 'ai'],
      },
    });

    this.setupHandlers();
  }

  /**
   * Hard backstop on prompt size, checked before any provider call. This is
   * a runaway guard, not a model limit: it catches a prompt no model could
   * want (an agent embedding a multi-megabyte scratchpad dump) that would
   * otherwise burn a round-trip to get an opaque 400 back. Failing locally
   * is free and names the fat messages so the caller can compact the right
   * thing.
   *
   * It sits deliberately above every real context window, because the real
   * limit now belongs to the caller: AgentAbject derives its budget from the
   * routed model's own window, and a genuine overflow is recovered by
   * compress-and-retry rather than prevented here. Sizing this to the
   * smallest window would reject legitimate conversations on large ones.
   */
  private static readonly MAX_PROMPT_CHARS = 2_000_000;

  private checkPromptSize(messages: LLMMessage[]): void {
    const sizes = messages.map((msg) => getTextContent(msg).length);
    const total = sizes.reduce((a, b) => a + b, 0);
    if (total <= LLMObject.MAX_PROMPT_CHARS) return;
    const offenders = sizes
      .map((chars, i) => ({ i, role: messages[i].role, chars }))
      .sort((a, b) => b.chars - a.chars)
      .slice(0, 3)
      .map((o) => `#${o.i} (${o.role}, ${o.chars} chars)`)
      .join(', ');
    throw new Error(
      `PROMPT_TOO_LONG: ${total} chars across ${messages.length} messages exceeds the ` +
      `${LLMObject.MAX_PROMPT_CHARS}-char limit. Largest messages: ${offenders}. ` +
      `Call this object's 'compress' method with the same messages to shrink them, or drop oversized content.`
    );
  }

  private usageContext = new AsyncLocalStorage<{ callerId: AbjectId; goalId?: string; taskId?: string; private?: true }>();
  private onMetered(method: string, handler: (m: AbjectMessage) => Promise<unknown>): void {
    this.on(method, m => { const p=m.payload as {goalId?:string;taskId?:string;options?:{cacheKey?:string}}; const taskId=p.taskId??p.options?.cacheKey; return this.usageContext.run({callerId:m.routing.from,goalId:p.goalId,taskId,...(this.isPrivateCall(m.payload,p.goalId,taskId)?{private:true as const}:{})}, () => handler(m)); });
  }

  /**
   * A call is private when its payload says so or it belongs to a goal or
   * task marked private (markPrivate). The flag only takes things away: a
   * private call is metered and budgeted as usual, but its ledger entry keeps
   * no text and no goal or task id, and it never enters the warm registry.
   */
  private isPrivateCall(payload: unknown, goalId: string | undefined, taskId: string | undefined): boolean {
    return isPrivatePayload(payload)
      || (typeof goalId === 'string' && this.privateScopes.has(goalId))
      || (typeof taskId === 'string' && this.privateScopes.has(taskId));
  }

  /** True while the current call runs in a private scope. */
  private inPrivateCall(): boolean {
    return this.usageContext.getStore()?.private === true;
  }

  private rememberCallerWorkspace(callerId: AbjectId, registryId: AbjectId): void {
    if (this.usageCacheStopped) return;
    if (this.callerWorkspaceRegistry.has(callerId)) {
      this.callerWorkspaceRegistry.delete(callerId);
    } else if (this.callerWorkspaceRegistry.size >= LLMObject.USAGE_CACHE_MAX_CALLERS) {
      const oldest = this.callerWorkspaceRegistry.keys().next().value;
      if (oldest !== undefined) this.callerWorkspaceRegistry.delete(oldest);
    }
    this.callerWorkspaceRegistry.set(callerId, registryId);
    this.checkInvariants();
  }

  private evictUsageRegistry(registryId: AbjectId): void {
    this.goalManagerByRegistry.delete(registryId);
    this.subscribedUsageRegistries.delete(registryId);
    this.registryEventGen.delete(registryId);
  }

  private invalidateUsageManager(managerId: AbjectId, callerId?: AbjectId): void {
    for (const [registryId, cachedId] of this.goalManagerByRegistry) {
      if (cachedId === managerId) {
        this.goalManagerByRegistry.delete(registryId);
      }
    }
    if (callerId) {
      this.callerWorkspaceRegistry.delete(callerId);
    }
  }

  private async subscribeToUsageRegistry(registryId: AbjectId): Promise<boolean> {
    if (this.usageCacheStopped) return false;
    if (this.subscribedUsageRegistries.has(registryId)) return true;
    const inflight = this.usageRegistrySubscribeInFlight.get(registryId);
    if (inflight) return inflight;
    let inFlightPromise: Promise<boolean> | undefined;
    const promise = (async () => {
      try {
        await this.request(msg.request(this.id, registryId, 'subscribe', {}), 5000);
        if (this.usageCacheStopped) {
          void this.request(msg.request(this.id, registryId, 'unsubscribe', {}), 2000).catch(() => {});
          return false;
        }
        this.subscribedUsageRegistries.add(registryId);
        return true;
      } catch {
        return false;
      } finally {
        if (this.usageRegistrySubscribeInFlight.get(registryId) === inFlightPromise) {
          this.usageRegistrySubscribeInFlight.delete(registryId);
        }
      }
    })();
    inFlightPromise = promise;
    this.usageRegistrySubscribeInFlight.set(registryId, promise);
    return promise;
  }

  private async resolveGoalManagerInRegistry(registryId: AbjectId): Promise<AbjectId | null> {
    const cached = this.goalManagerByRegistry.get(registryId);
    if (cached) return cached;
    const subscribed = await this.subscribeToUsageRegistry(registryId);
    const cachedAfterSub = this.goalManagerByRegistry.get(registryId);
    if (cachedAfterSub) return cachedAfterSub;
    const gen = this.registryEventGen.get(registryId) ?? 0;
    const managers = await this.request<Array<{ id: AbjectId }>>(
      msg.request(this.id, registryId, 'discover', { name: 'GoalManager' }),
    );
    const goalManagerId = managers[0]?.id ?? null;
    if (
      goalManagerId &&
      subscribed &&
      !this.usageCacheStopped &&
      this.subscribedUsageRegistries.has(registryId) &&
      (this.registryEventGen.get(registryId) ?? 0) === gen
    ) {
      this.goalManagerByRegistry.set(registryId, goalManagerId);
      this.checkInvariants();
    }
    return goalManagerId;
  }

  private async listWorkspacesForUsage(): Promise<Array<{ registryId: AbjectId; childIds: AbjectId[] }> | null> {
    let workspaceManager: AbjectId | null = this.cachedWorkspaceManagerId ?? null;
    const fromCache = workspaceManager !== null;
    if (!workspaceManager) {
      workspaceManager = await this.discoverDep('WorkspaceManager');
      if (!workspaceManager) return null;
      if (!this.usageCacheStopped) {
        this.cachedWorkspaceManagerId = workspaceManager;
      }
    }
    try {
      return await this.request<Array<{ registryId: AbjectId; childIds: AbjectId[] }>>(
        msg.request(this.id, workspaceManager, 'listWorkspacesDetailed', {}),
      );
    } catch (err) {
      if (!fromCache) throw err;
      if (this.cachedWorkspaceManagerId === workspaceManager) {
        this.cachedWorkspaceManagerId = undefined;
      }
      const refreshed = await this.discoverDep('WorkspaceManager');
      if (!refreshed) return null;
      if (!this.usageCacheStopped) {
        this.cachedWorkspaceManagerId = refreshed;
      }
      return await this.request<Array<{ registryId: AbjectId; childIds: AbjectId[] }>>(
        msg.request(this.id, refreshed, 'listWorkspacesDetailed', {}),
      );
    }
  }

  private async usageManagerFor(callerId: AbjectId): Promise<AbjectId | null> {
    // LLM is global; GoalManager belongs to the requesting workspace. Resolve
    // ownership through WorkspaceManager, never through a payload's claimed
    // caller/onBehalfOf identity or a globally cached first GoalManager.
    const cachedRegistryId = this.callerWorkspaceRegistry.get(callerId);
    if (cachedRegistryId) {
      this.callerWorkspaceRegistry.delete(callerId);
      this.callerWorkspaceRegistry.set(callerId, cachedRegistryId);
      try {
        return await this.resolveGoalManagerInRegistry(cachedRegistryId);
      } catch {
        if (this.callerWorkspaceRegistry.get(callerId) === cachedRegistryId) {
          this.callerWorkspaceRegistry.delete(callerId);
        }
        this.evictUsageRegistry(cachedRegistryId);
      }
    }
    const workspaces = await this.listWorkspacesForUsage();
    if (workspaces) {
      const owner = workspaces.find(workspace => workspace.childIds.includes(callerId));
      if (owner) {
        this.rememberCallerWorkspace(callerId, owner.registryId);
        return await this.resolveGoalManagerInRegistry(owner.registryId);
      }
    }
    // Standalone deployments may keep caller, LLM and goals in one registry.
    return this.discoverDep('GoalManager');
  }
  private async reserveModelUsage(provider: LLMProvider, messages: LLMMessage[], options?: LLMCompletionOptions): Promise<UsageSettle> {
    const inputTokens = Math.ceil(Buffer.byteLength(JSON.stringify(messages)));
    return this.reserveUsageFor(provider.name, this.modelFor(provider, options), inputTokens, options?.maxTokens ?? 32768);
  }

  /** Reserve goal budget for one model call and return the settle step (a no-op outside a goal). */
  private async reserveUsageFor(providerName: string, model: string, inputTokens: number, outputTokens: number): Promise<UsageSettle> {
    const store = this.usageContext.getStore();
    const finish: UsageSettle = async () => {};
    if (!store?.goalId) return finish;
    const { private: _private, ...scope } = store;
    const manager = await this.usageManagerFor(scope.callerId);
    if (!manager) throw new Error('GoalManager unavailable in the requesting workspace for resource accounting');
    const operationId = `llm-${crypto.randomUUID()}`;
    const tokens = inputTokens + outputTokens;
    const estimate = estimateCostUsd(providerName, model, { inputTokens: tokens, outputTokens });
    let receipt: { accepted: boolean; reason?: string };
    try {
      receipt = await this.request<{ accepted: boolean; reason?: string }>(msg.request(this.id, manager, 'reserveUsage', { ...scope, operationId, tokens, costUsd: estimate }));
    } catch (err) {
      this.invalidateUsageManager(manager, scope.callerId);
      throw err;
    }
    if (!receipt.accepted) throw new Error(receipt.reason ?? 'Goal budget unavailable');
    const settle: UsageSettle = async () => {
      const usage = settle.usage;
      await this.request(msg.request(this.id, manager, 'settleUsage', { ...scope, operationId,
        tokens: usage ? usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) : undefined,
        costUsd: usage?.costUsd ?? (usage ? estimateCostUsd(providerName, model, usage) : undefined), error: settle.failure }));
    };
    return settle;
  }
  private async meteredComplete(provider: LLMProvider, messages: LLMMessage[], options?: LLMCompletionOptions): Promise<LLMCompletionResult> {
    const execution = executionProvenance(provider, this.modelFor(provider, options));
    messages = withExecutionContext(messages, execution, provider.promptGuidance?.());
    const settle = await this.reserveModelUsage(provider, messages, options);
    try { const result = await provider.complete(messages, options); settle.usage = result.usage; return { ...result, execution }; }
    catch (err) { settle.failure = String(err); throw err; }
    finally { await settle(); }
  }
  private async *meteredStream(provider: LLMProvider, messages: LLMMessage[], options?: LLMCompletionOptions): AsyncGenerator<LLMStreamChunk> {
    const execution = executionProvenance(provider, this.modelFor(provider, options));
    messages = withExecutionContext(messages, execution, provider.promptGuidance?.());
    const settle = await this.reserveModelUsage(provider, messages, options);
    try {
      for await (const chunk of provider.stream!(messages, options)) {
        if (chunk.usage) settle.usage = chunk.usage;
        // A refused native tool is a fact about this request, so it rides on
        // the provenance the caller records, not just in a log line.
        const denied = chunk.deniedActions?.length
          ? { ...execution, nativeAccess: 'denied' as const, deniedActions: chunk.deniedActions }
          : execution;
        yield { ...chunk, execution: denied };
      }
    }
    catch (err) { settle.failure = String(err); throw err; }
    finally { await settle(); }
  }

  private setupHandlers(): void {
    this.setupDecisionHandlers();
    this.on('objectUnregistered', (m: AbjectMessage) => {
      const registryId = m.routing.from;
      if (!this.subscribedUsageRegistries.has(registryId) && !this.usageRegistrySubscribeInFlight.has(registryId)) return;
      this.registryEventGen.set(registryId, (this.registryEventGen.get(registryId) ?? 0) + 1);
      const objectId = typeof m.payload === 'string'
        ? (m.payload as AbjectId)
        : ((m.payload as { objectId?: AbjectId; id?: AbjectId } | undefined)?.objectId
          ?? (m.payload as { id?: AbjectId } | undefined)?.id);
      if (objectId) {
        if (this.goalManagerByRegistry.get(registryId) === objectId) {
          this.goalManagerByRegistry.delete(registryId);
        }
        if (this.callerWorkspaceRegistry.get(objectId) === registryId) {
          this.callerWorkspaceRegistry.delete(objectId);
        }
        if (this.cachedWorkspaceManagerId === objectId) {
          this.cachedWorkspaceManagerId = undefined;
        }
      } else {
        this.goalManagerByRegistry.delete(registryId);
      }
    });
    const onRegistryObjectChange = (m: AbjectMessage) => {
      const registryId = m.routing.from;
      if (!this.subscribedUsageRegistries.has(registryId) && !this.usageRegistrySubscribeInFlight.has(registryId)) return;
      this.registryEventGen.set(registryId, (this.registryEventGen.get(registryId) ?? 0) + 1);
      const reg = m.payload as { id?: AbjectId; name?: string; manifest?: { name?: string } } | undefined;
      const name = reg?.name ?? reg?.manifest?.name;
      if (name === 'GoalManager' || (reg?.id && this.goalManagerByRegistry.get(registryId) === reg.id)) {
        this.goalManagerByRegistry.delete(registryId);
      }
    };
    this.on('objectRegistered', onRegistryObjectChange);
    this.on('objectUpdated', onRegistryObjectChange);
    this.on('manifestUpdated', onRegistryObjectChange);
    this.on('getTaskUsage', msg=>{
      const {taskId,sessionId}=msg.payload as {taskId:string;sessionId?:string};
      const rows=this._ledger.filter(r=>{const t=r.taskId??this._privateTaskOf.get(r.id); return t===taskId || (sessionId && (t===sessionId || t?.startsWith(`${sessionId}:attempt-`)));});
      return {tokens:rows.reduce((n,r)=>n+(r.usage?.inputTokens??0)+(r.usage?.outputTokens??0),0),cost:rows.reduce((n,r)=>n+(r.costUsd??0),0),
        elapsedMs:rows.reduce((n,r)=>n+r.elapsedMs,0),unpricedCalls:rows.filter(r=>r.costUsd===undefined).length,unreportedCalls:rows.filter(r=>!r.usage).length};
    });
    describeMessages(this.manifest, [{name:'negotiateOutput',description:'Negotiate native JSON or text decoding with the selected provider/tier/model. Always validate the reply.',parameters:{tier:protocolText}}]);
    this.on('negotiateOutput', m => {
      const {provider: providerName, tier, model} = m.payload as {provider?:string;tier?:ModelTier;model?:string};
      const route=this.resolveProviderAndModel(providerName,tier);
      const formats=route.provider.outputFormats?.(model ?? route.modelOverride) ?? ['text'];
      return {provider:route.provider.name,model:model ?? route.modelOverride,formats,selected:formats.includes('json_object')?'json_object':'text',validation:'Caller must still validate the action and completion schema'};
    });
    this.onMetered('complete', async (m: AbjectMessage) => {
      require(!this._paused, 'LLM is paused');
      const { messages, options, provider, onBehalfOf } = m.payload as LLMQueryPayload;
      this.checkPromptSize(messages);
      const result = await this.complete(messages, options, provider, m.routing.from, m.header.messageId, onBehalfOf);
      this.trackCacheWarmth(provider, options, messages, result.usage);
      return result;
    });

    this.on('generateCode', async (m: AbjectMessage) => {
      require(!this._paused, 'LLM is paused');
      const { language, description, context } = m.payload as LLMGenerateCodePayload;
      if (isPrivatePayload(m.payload)) {
        return this.usageContext.run({ callerId: m.routing.from, private: true },
          () => this.generateCode(language, description, context, m.routing.from, m.header.messageId));
      }
      return this.generateCode(language, description, context, m.routing.from, m.header.messageId);
    });

    this.on('analyze', async (m: AbjectMessage) => {
      require(!this._paused, 'LLM is paused');
      const { content, task } = m.payload as LLMAnalyzePayload;
      if (isPrivatePayload(m.payload)) {
        return this.usageContext.run({ callerId: m.routing.from, private: true },
          () => this.analyze(content, task, m.routing.from, m.header.messageId));
      }
      return this.analyze(content, task, m.routing.from, m.header.messageId);
    });

    this.onMetered('compress', async (m: AbjectMessage) => {
      require(!this._paused, 'LLM is paused');
      const { messages, options, onBehalfOf } = m.payload as {
        messages: LLMMessage[];
        options?: CompressOptions;
        onBehalfOf?: string;
      };
      return this.compressMessages(messages, options ?? {}, m.routing.from, m.header.messageId, onBehalfOf);
    });

    this.onMetered('stream', async (m: AbjectMessage) => {
      require(!this._paused, 'LLM is paused');
      const { messages, options, provider: providerName, onBehalfOf } = m.payload as LLMQueryPayload;
      this.checkPromptSize(messages);

      const callerId = m.routing.from;
      const correlationId = m.header.messageId;

      // One attempt on one route. The chunk events always carry the
      // caller's correlation id; only the ledger id differs per attempt, so
      // a fallback shows up as its own call, named for what it stood in for.
      const attemptStream = async (route: ResolvedRoute, ledgerId: string, fallbackOf: string | undefined, progress: AttemptProgress) => {
      const { provider } = route;
      const effectiveOptions = this.applyRouting(options, route.modelOverride, route.effortOverride);

      // If provider doesn't support streaming, fall back to complete
      if (!provider.stream) {
        const result = await this.completeAttempt(route, messages, options, callerId, ledgerId, onBehalfOf, fallbackOf);
        // 'length' is the provider-agnostic signal for a truncated response.
        return {
          content: result.content,
          execution: result.execution,
          model: result.model ?? result.execution?.model ?? this.modelFor(provider, effectiveOptions),
          usage: result.usage,
          ...(result.thinking?.length ? { thinking: result.thinking } : {}),
          stopReason: result.finishReason === 'length' ? 'max_tokens' : result.finishReason,
        };
      }

      const totalChars = messages.reduce((sum, m2) => sum + getTextContent(m2).length, 0);
      log.info(`→ ${provider.name} stream | ${messages.length} msgs | ${totalChars} chars | model=${effectiveOptions?.model ?? 'provider-default'}`);
      const start = Date.now();

      const activeReq = await this.trackRequestStart(
        ledgerId, callerId, 'stream', provider.name,
        this.modelFor(provider, effectiveOptions), totalChars, true, messages,
        { tier: options?.tier, effort: effectiveOptions?.effort, maxTokens: options?.maxTokens, fallbackOf },
        onBehalfOf,
      );

      // Keep-alive heartbeat for the entire stream lifetime. Caller-side
      // request timers are "no progress for N ms", reset by progress events
      // from the Abject the request was sent to. Chunk events are not
      // progress events, so the heartbeat beats during token flow as well as
      // through pre-first-chunk queue time and mid-stream stalls; skipping it
      // while chunks flowed let a healthy stream longer than the caller's
      // timeout die at exactly that mark.
      // Must beat the 30s default no-progress request timeout with margin:
      // a heartbeat cadence EQUAL to the timeout loses the race every time
      // (the timer fires at 30.000s; the first beat lands at 30.00x plus bus
      // hops), which killed every ask whose LLM synthesis ran past ~29s.
      const KEEPALIVE_MS = 10000;
      const keepaliveTimer: ReturnType<typeof setInterval> = this.setRecurringTimer(() => {
        this.send(
          event(this.id, callerId, 'progress', {
            phase: 'llm-waiting', taskId: options?.cacheKey,
            message: `Waiting for LLM (${Math.round((Date.now() - start) / 1000)}s)`,
          })
        );
      }, KEEPALIVE_MS);

      let fullContent = '';
      let stopReason: string | undefined;
      let usage: LLMStreamChunk['usage'];
      let execution: ExecutionProvenance | undefined;
      let thinking: LLMStreamChunk['thinking'];
      // A kill ends the wait at once, even before the first chunk: the
      // provider is told to stop, and whatever it sends after is dropped.
      const kill = this.killSignal(activeReq.id);
      const chunks = this.meteredStream(provider, messages, { ...effectiveOptions, signal: kill });
      try {
        while (true) {
          const next = await this.untilKilled(chunks.next(), kill);
          if (next.done) break;
          const chunk = next.value;
          fullContent += chunk.content;
          if (chunk.stopReason) stopReason = chunk.stopReason;
          if (chunk.usage) usage = chunk.usage;
          if (chunk.execution) execution = chunk.execution;
          if (chunk.thinking?.length) {
            thinking = thinking ? [...thinking, ...chunk.thinking] : [...chunk.thinking];
          }
          activeReq.outputChars = fullContent.length;
          progress.emittedChars = fullContent.length;
          // Send each chunk as an event back to the requester
          this.send(event(this.id, callerId, 'llmChunk', {
            correlationId,
            content: chunk.content,
            done: chunk.done,
          }));
        }
      } catch (err) {
        const elapsed = Date.now() - start;
        const errMsg = err instanceof Error ? err.message : String(err);
        if (err instanceof RequestKilledError) {
          progress.killed = true;
          log.info(`Request ${ledgerId} killed after ${elapsed}ms (${fullContent.length} chars)`);
          void chunks.return(undefined).catch(() => undefined);
        } else {
          log.error(`${provider.name} stream | ${elapsed}ms | ${errMsg}`);
        }
        this.trackRequestError(ledgerId, errMsg);
        throw err;
      } finally {
        this.cancelTimer(keepaliveTimer);
        this._killSwitches.delete(activeReq.id);
      }

      const elapsed = Date.now() - start;
      // Reads and writes both, never one or the other: a call typically does
      // both (it reads the stable prefix back and writes a new entry for the
      // grown tail), and reporting only the read makes a write-heavy call
      // look free. Cost is what actually settles whether caching pays —
      // reads are discounted, writes carry a premium, and how each is folded
      // into inputTokens varies by route, so the token counts alone cannot
      // answer it.
      const cacheNote =
        (usage?.cacheReadTokens ? `/cached=${usage.cacheReadTokens}` : '') +
        (usage?.cacheWriteTokens ? `/cachewrite=${usage.cacheWriteTokens}` : '');
      const costNote = typeof usage?.costUsd === 'number' ? ` | cost=$${usage.costUsd.toFixed(5)}` : '';
      const tokenSummary = usage
        ? ` | tokens=${usage.inputTokens}in/${usage.outputTokens}out${cacheNote}${usage.reasoningTokens ? `/reasoning=${usage.reasoningTokens}` : ''}${costNote}`
        : '';
      // A stream that ends without a finish frame is suspect: the generation
      // may have been cut off upstream. Name it so truncation hunts don't
      // have to infer it from a bare 'unknown'.
      const reasonNote = stopReason === undefined && fullContent.length > 0
        ? 'unknown (no finish frame — possible truncation)'
        : (stopReason ?? 'unknown');
      log.info(`← ${provider.name} stream | ${fullContent.length} chars | ${elapsed}ms | reason=${reasonNote}${tokenSummary}`);
      const resolvedModel = execution?.model ?? this.modelFor(provider, effectiveOptions);
      this.trackRequestEnd(ledgerId, fullContent, usage, stopReason);
      this.trackCacheWarmth(provider.name, effectiveOptions, messages, usage);
      let enrichedUsage = usage;
      if (enrichedUsage && typeof enrichedUsage.costUsd !== 'number') {
        const priced = this.priceCall(provider.name, resolvedModel, enrichedUsage);
        if (typeof priced.costUsd === 'number') {
          enrichedUsage = { ...enrichedUsage, costUsd: priced.costUsd };
        }
      }
      return {
        content: fullContent,
        stopReason,
        usage: enrichedUsage,
        execution,
        model: resolvedModel,
        ...(thinking?.length ? { thinking } : {}),
      };
      };

      // Primary first, then each configured fallback in order. A fallback
      // is only tried while the caller has seen nothing: once chunks have
      // gone out, a second stream would duplicate them, so the error stands.
      const routes = this.routesFor(providerName, options?.tier);
      for (let i = 0; i < routes.length; i++) {
        const route = routes[i];
        const ledgerId = i === 0 ? correlationId : `${correlationId}:fallback${i}`;
        const fallbackOf = i === 0 ? undefined : this.describeRoute(routes[0], options);
        const progress: AttemptProgress = { emittedChars: 0, killed: false };
        try {
          return await attemptStream(route, ledgerId, fallbackOf, progress);
        } catch (err) {
          const next = routes[i + 1];
          if (!next || !this.canFallBack(err, progress)) throw err;
          log.warn(`${this.describeRoute(route, options)} failed for tier ${options?.tier ?? 'default'} (${err instanceof Error ? err.message : String(err)}); falling back to ${this.describeRoute(next, options)}`);
        }
      }
      throw new Error('No LLM route available');
    });

    this.on('listProviders', async () => {
      return this.listProviders();
    });

    this.on('listProviderDescriptions', async () => {
      return this.listProviderDescriptions();
    });

    this.on('setProvider', async (msg: AbjectMessage) => {
      const { name } = msg.payload as { name: string };
      return this.setDefaultProvider(name);
    });

    this.on('configure', async (msg: AbjectMessage) => {
      const config = msg.payload as {
        credentials?: Record<string, string>;
        tierRouting?: TierRouting;
        tierFallbacks?: TierFallbacks | null;
        visionFallback?: TierConfig | null;
        cacheKeepalive?: { enabled: boolean };
        withdraw?: string[];
      };
      await this.configure(config);
      return true;
    });

    // Providers implemented by other abjects (see src/llm/remote-provider.ts).
    this.on('registerProvider', async (m: AbjectMessage) => this.registerRemoteProvider(m.routing.from, m.payload));
    this.on('unregisterProvider', async (m: AbjectMessage) => {
      const { name } = (m.payload ?? {}) as { name?: unknown };
      return this.unregisterRemoteProvider(m.routing.from, typeof name === 'string' ? name : '');
    });
    // A chunk of an open provider stream, accepted only from the abject serving it.
    this.on('providerChunk', (m: AbjectMessage) => {
      const { streamId, content } = (m.payload ?? {}) as { streamId?: unknown; content?: unknown };
      const stream = typeof streamId === 'string' ? this.remoteStreams.get(streamId) : undefined;
      if (!stream || stream.backend !== m.routing.from || typeof content !== 'string') return;
      stream.sink(content);
    });

    // SettingsManager asks before it saves a credential or offers a provider.
    this.on('probeProvider', async (m: AbjectMessage) => {
      require(await this.isBuiltInCaller(m.routing.from, ['SettingsManager']), 'probeProvider is taken from SettingsManager only');
      const { provider, credential } = (m.payload ?? {}) as { provider?: unknown; credential?: unknown };
      require(typeof provider === 'string' && provider !== '', 'probeProvider: provider is required');
      return this.probeProvider(provider as string, typeof credential === 'string' && credential !== '' ? credential : undefined);
    });

    this.on('listProviderModels', async (m: AbjectMessage) => {
      const { provider: providerName, ollamaUrl } = m.payload as { provider: string; ollamaUrl?: string };
      // For Ollama, allow listing models from a URL even if provider not yet registered
      if (providerName === 'ollama' && !this.providers.get('ollama')) {
        const provider = new OllamaProvider({ baseUrl: ollamaUrl ?? 'http://localhost:11434' });
        return provider.listModels();
      }
      const decisionOnly = this.decisionProviders.get(providerName);
      if (decisionOnly) return decisionOnly.listDecisionModels();
      if (!this.providers.get(providerName)) return [];
      return this.getProviderModels(providerName, { refresh: true });
    });

    this.on('setTierRouting', async (msg: AbjectMessage) => {
      const { tierRouting, tierFallbacks, visionFallback } = msg.payload as {
        tierRouting: TierRouting;
        tierFallbacks?: TierFallbacks | null;
        visionFallback?: TierConfig | null;
      };
      this.tierRouting = { ...tierRouting };
      if (tierFallbacks !== undefined) this.tierFallbacks = normalizeTierFallbacks(tierFallbacks);
      if (visionFallback !== undefined) this.visionFallback = visionFallback ?? undefined;
      log.info(`Tier routing updated: ${JSON.stringify(this.tierRouting)} fallbacks=${JSON.stringify(this.tierFallbacks)} visionFallback=${JSON.stringify(this.visionFallback ?? null)}`);
      return true;
    });

    this.on('transcribe', async (m: AbjectMessage) => {
      const { audio, provider: providerName, model, language } = m.payload as {
        audio: { base64: string; mimeType: string };
        provider?: string; model?: string; language?: string;
      };
      require(audio !== undefined && typeof audio.base64 === 'string' && audio.base64.length > 0,
        'audio must carry non-empty base64');
      require(typeof audio.mimeType === 'string' && audio.mimeType.length > 0,
        'audio must carry a mimeType');
      return this.transcribeAudio(audio, providerName, model, language);
    });

    this.on('synthesize', async (m: AbjectMessage) => {
      const { text, provider: providerName, model, voice } = m.payload as {
        text: string; provider?: string; model?: string; voice?: string;
      };
      require(typeof text === 'string' && text.length > 0, 'text must be non-empty');
      return this.synthesizeSpeech(text, providerName, model, voice);
    });

    this.on('supportsSpeech', async () => {
      const transcriber = this.findSpeechProvider('transcribe');
      const synthesizer = this.findSpeechProvider('synthesize');
      return {
        transcribe: transcriber !== undefined,
        synthesize: synthesizer !== undefined,
        transcribeProvider: transcriber?.name,
        synthesizeProvider: synthesizer?.name,
      };
    });

    this.on('getTierRouting', async () => {
      return { ...this.tierRouting };
    });

    this.on('describeTiers', async () => {
      return this.describeTiers();
    });

    this.on('getContextBudget', async (msg: AbjectMessage) => {
      const { tier, provider, model } = msg.payload as { tier?: string; provider?: string; model?: string };
      require(tier === undefined || ['smart', 'balanced', 'fast', 'code'].includes(tier), 'getContextBudget: tier must be smart, balanced, fast or code');
      require(tier !== undefined || (typeof provider === 'string' && typeof model === 'string'), 'getContextBudget: give a tier, or a provider and model');
      return this.contextBudget(tier as ModelTier | undefined, provider, model);
    });

    this.on('getVisionModel', async () => {
      return this.getVisionModel();
    });

    this.on('getStats', async () => {
      // Both lists are cuts of the same ledger, and the stats are a rollup
      // over it — nothing here is stored separately from the calls.
      const active = this._ledger.filter(e => e.status === 'active');
      // The recent-history working set matches the resident-text bound: it
      // is the same "recent calls you might actually open" window.
      const history = this.queryLedger({ limit: Math.max(1, this._retention.residentTextEntries) }).entries
        .filter(e => e.status !== 'active');
      return {
        stats: this.rollupStats(),
        activeRequests: active,
        history,
        retention: { ...this._retention },
        paused: this._paused,
        keepalive: {
          enabled: this.cacheKeepaliveEnabled,
          tripped: this.cacheKeepaliveTripped,
          ...this._warmStats,
          entries: this.warmEntries.map(e => ({
            id: e.id,
            provider: e.providerName,
            model: e.model,
            prefixTokens: e.prefixTokens,
            cacheKey: e.cacheKey,
            lastUsedAt: e.lastUsedAt,
            lastWarmAt: e.lastWarmAt,
            pingsRemaining: e.pingsRemaining,
          })),
        },
      };
    });

    this.on('getSpend', async () => {
      return this.buildSpendReport();
    });

    // Today's spend (local day), kept across restarts: in total, by
    // requester, and for one requester when `callerName` is given.
    this.on('getDailySpend', async (m: AbjectMessage) => {
      const { callerName } = (m.payload ?? {}) as { callerName?: string };
      await this.loadDailySpend();
      const today = LLMObject.dayKey(Date.now());
      if (this.dailySpend.day !== today) this.dailySpend = { day: today, byCaller: {} };
      const byCaller = { ...this.dailySpend.byCaller };
      const totalUsd = Object.values(byCaller).reduce((a, b) => a + b, 0);
      return { day: today, totalUsd, byCaller, ...(typeof callerName === 'string' ? { spentUsd: byCaller[callerName] ?? 0 } : {}) };
    });

    this.on('setModelPricing', async (m: AbjectMessage) => {
      const { provider, model, pricing } = m.payload as {
        provider?: string;
        model?: string;
        pricing?: ModelPricing | null;
      };
      require(typeof provider === 'string' && provider.length > 0, 'setModelPricing needs a provider');
      require(typeof model === 'string' && model.length > 0, 'setModelPricing needs a model (or model prefix)');
      if (pricing) {
        require(
          typeof pricing.inputPerMTok === 'number' && pricing.inputPerMTok >= 0 &&
          typeof pricing.outputPerMTok === 'number' && pricing.outputPerMTok >= 0,
          'setModelPricing needs non-negative inputPerMTok and outputPerMTok'
        );
      }
      setPricingOverride(provider!, model!, pricing ?? undefined);
      await this.savePricing();
      log.info(`Pricing ${pricing ? 'set' : 'cleared'} for ${provider}/${model}`);
      return true;
    });

    this.on('getModelPricing', async (m: AbjectMessage) => {
      const { provider, model } = m.payload as { provider?: string; model?: string };
      require(typeof provider === 'string' && typeof model === 'string', 'getModelPricing needs provider and model');
      return lookupPricing(provider!, model!) ?? null;
    });

    this.on('getLedger', async (m: AbjectMessage) => {
      const q = (m.payload ?? {}) as LLMLedgerQuery;
      const { entries, total } = this.queryLedger(q);
      const withText = q.includeText
        ? await Promise.all(entries.map(e => this.withText(e)))
        : entries;
      return { entries: withText, total, retention: { ...this._retention } };
    });

    this.on('getLedgerRetention', async () => ({ ...this._retention }));

    this.on('setLedgerRetention', async (m: AbjectMessage) => {
      const p = (m.payload ?? {}) as Partial<LLMLedgerRetention>;
      const next: LLMLedgerRetention = { ...this._retention };
      if (p.maxAgeDays !== undefined) {
        require(typeof p.maxAgeDays === 'number' && p.maxAgeDays >= 0, 'maxAgeDays must be a non-negative number');
        next.maxAgeDays = Math.floor(p.maxAgeDays);
      }
      if (p.maxEntries !== undefined) {
        require(typeof p.maxEntries === 'number' && p.maxEntries >= 0, 'maxEntries must be a non-negative number');
        next.maxEntries = Math.floor(p.maxEntries);
      }
      if (p.keepText !== undefined) {
        require(typeof p.keepText === 'boolean', 'keepText must be a boolean');
        next.keepText = p.keepText;
      }
      if (p.residentTextEntries !== undefined) {
        require(typeof p.residentTextEntries === 'number' && p.residentTextEntries >= 0,
          'residentTextEntries must be a non-negative number');
        next.residentTextEntries = Math.floor(p.residentTextEntries);
      }
      this._retention = next;
      await this.saveRetention();
      // A tightened policy takes effect now, not at the next call.
      this.enforceRetention();
      if (!next.keepText) await this.dropAllText();
      this.scheduleLedgerSave();
      log.info(`Ledger retention set: ${next.maxAgeDays}d${next.maxEntries > 0 ? ` / ${next.maxEntries} calls` : ''}, text ${next.keepText ? `on (${next.residentTextEntries} resident)` : 'off'}`);
      return { ...this._retention };
    });

    this.on('repriceLedger', async () => {
      const result = this.repriceLedger();
      log.info(`Repriced ${result.repriced} ledger entries (${result.nowPriced} previously unpriced)`);
      return result;
    });

    this.on('clearLedger', async () => {
      await this.clearLedger();
      return true;
    });

    // Retained under its old name: the monitor's reset button and any script
    // written against it still mean "throw away the recorded calls".
    this.on('resetSpend', async () => {
      await this.clearLedger();
      return true;
    });

    this.on('getRequestDetail', async (m: AbjectMessage) => {
      const { requestId } = m.payload as { requestId: string };
      const entry = this._byId.get(requestId);
      if (!entry) return null;
      if (entry.private) return this.withText(entry);

      if (entry.status === 'active') {
        return {
          ...entry,
          elapsedMs: Date.now() - entry.startTime,
          inputMessages: this._pendingText.get(requestId) ?? '',
          outputContent: '(still in progress)',
        } as LLMHistoryEntry;
      }
      return await this.withText(entry);
    });

    this.on('killRequest', async (m: AbjectMessage) => {
      const { requestId } = m.payload as { requestId: string };
      const req = this._byId.get(requestId);
      if (!req || req.status !== 'active') return false;
      req.killed = true;
      this._killSwitches.get(requestId)?.abort();
      log.info(`Kill requested for ${requestId}`);
      return true;
    });

    this.on('releaseCache', async (m: AbjectMessage) => {
      const { cacheKey } = m.payload as { cacheKey?: string };
      require(typeof cacheKey === 'string' && cacheKey.length > 0, 'releaseCache needs the cacheKey the requests were sent with');
      const matches = this.warmEntries.filter(e => e.cacheKey === cacheKey);
      for (const entry of matches) this.dropWarmEntry(entry, 'released by caller');
      return matches.length;
    });

    this.on('pause', async () => {
      this._paused = true;
      // Pause stops spending too; entries are not resurrected on unpause —
      // only the next real request re-arms.
      this.dropAllWarmEntries('paused');
      log.info('LLM paused');
      this.changed('paused', true);
      return true;
    });

    this.on('unpause', async () => {
      this._paused = false;
      log.info('LLM unpaused');
      this.changed('unpaused', true);
      return true;
    });

    this.on('markPrivate', async (m: AbjectMessage) => {
      const { goalId, taskId, active } = (m.payload ?? {}) as { goalId?: string; taskId?: string; active?: boolean };
      require(await this.isBuiltInCaller(m.routing.from, LLMObject.PRIVATE_SCOPE_MARKERS),
        'markPrivate is taken from built-in goal, agent and chat objects only');
      require(typeof active === 'boolean', 'markPrivate needs active: true or false');
      require(goalId === undefined || (typeof goalId === 'string' && goalId.length > 0), 'goalId must be a non-empty string');
      require(taskId === undefined || (typeof taskId === 'string' && taskId.length > 0), 'taskId must be a non-empty string');
      require(goalId !== undefined || taskId !== undefined, 'markPrivate needs a goalId or a taskId');
      for (const id of [goalId, taskId]) {
        if (id === undefined) continue;
        if (active) { this.privateScopes.add(id); continue; }
        this.privateScopes.delete(id);
        for (const [entryId, task] of this._privateTaskOf) if (task === id) this._privateTaskOf.delete(entryId);
      }
      this.checkInvariants();
      return true;
    });

  }

  /** The LLM object's side of the conversation with provider abjects. */
  private remoteHost(): RemoteProviderHost {
    return {
      request: <T>(to: AbjectId, method: string, payload: unknown, timeoutMs: number) =>
        this.request<T>(msg.request(this.id, to, method, payload), timeoutMs),
      notify: (to, method, payload) => { this.send(msg.event(this.id, to, method, payload)); },
      openStream: (streamId, backend, sink) => { this.remoteStreams.set(streamId, { backend, sink }); },
      closeStream: (streamId) => { this.remoteStreams.delete(streamId); },
    };
  }

  /**
   * The terminal a warm CLI session runs in: the Terminal capability opens a
   * TerminalSession owned by this object, and the provider types into it and
   * reads its screen through these messages.
   */
  private terminalHost(): TerminalHost {
    const terminalId = async (): Promise<AbjectId> => {
      const id = await this.discoverDep('Terminal');
      if (!id) throw new Error('the Terminal object is not running, so there is nowhere to run a terminal session');
      return id;
    };
    return {
      open: async (spec) => {
        const opened = await this.request<{ sessionId: string }>(
          msg.request(this.id, await terminalId(), 'openProgram', spec), 30_000);
        return opened.sessionId;
      },
      read: (sessionId) =>
        this.request<TerminalReading>(msg.request(this.id, sessionId as AbjectId, 'read', {}), 15_000),
      write: async (sessionId, text) => {
        const result = await this.request<{ success: boolean; error?: string }>(
          msg.request(this.id, sessionId as AbjectId, 'write', { text }), 15_000);
        if (!result.success) throw new Error(result.error ?? 'the terminal took no input');
      },
      close: async (sessionId) => {
        await this.request(msg.request(this.id, await terminalId(), 'close', { sessionId }), 15_000);
      },
    };
  }

  /**
   * The owner the Factory registered an abject with, looked up where the
   * Factory registered it. A package owner marks an installed package's
   * abjects; nothing in a message can claim one.
   */
  private async registeredOwner(objectId: AbjectId): Promise<string | undefined> {
    try {
      const factoryId = await this.discoverDep('Factory');
      if (!factoryId) return undefined;
      const info = await this.request<{ registryId?: AbjectId }>(
        msg.request(this.id, factoryId, 'getObjectInfo', { objectId }), 5000);
      if (!info?.registryId) return undefined;
      const reg = await this.request<{ owner?: string } | null>(
        msg.request(this.id, info.registryId, 'lookup', { objectId }), 5000);
      return reg?.owner || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Register the sending abject as an LLM provider. Calls tier routing sends
   * to this provider are then routed to the abject by message.
   *
   * A provider name is held by one abject, or by every abject of one
   * installed package (a package spawns in each workspace; any of them may
   * serve). Built-in provider names are reserved, and a name held by another
   * abject that is still running is refused. Re-registering from a current
   * backend updates what it offers.
   */
  private async registerRemoteProvider(sender: AbjectId, payload: unknown): Promise<{ name: string; registered: true; backends: number }> {
    const spec = parseRemoteProviderSpec(payload);
    const { name } = spec;
    require(
      !LLMObject.PROVIDER_DESCRIPTORS.some(d => d.id === name) && !this.decisionProviders.has(name),
      `'${name}' is a built-in provider name; register under another name`,
    );
    const existing = this.remoteProviders.get(name);
    require(existing !== undefined || !this.providers.has(name), `provider '${name}' is already registered`);

    const owner = await this.registeredOwner(sender);
    const packageOwner = packageNameOf(owner) ? owner : undefined;

    if (existing) {
      if (existing.hasBackend(sender)) {
        existing.update(spec);
        log.info(`provider '${name}' re-registered by ${sender.slice(0, 8)}`);
        this.changed('providersChanged', { name, registered: true });
        return { name, registered: true, backends: existing.backendIds().length };
      }
      if (packageOwner && existing.owner === packageOwner) {
        existing.addBackend(sender);
        log.info(`provider '${name}' gained a backend ${sender.slice(0, 8)} (${packageOwner}, ${existing.backendIds().length} now)`);
        return { name, registered: true, backends: existing.backendIds().length };
      }
      require(!(await existing.isAvailable()), `provider '${name}' is registered by another abject that is still running`);
      // Every abject that held the name is gone: the name is free again.
    }

    const provider = new RemoteLLMProvider(spec, sender, packageOwner, this.remoteHost());
    this.remoteProviders.set(name, provider);
    this.registerProvider(provider);
    log.info(`provider '${name}' registered by ${sender.slice(0, 8)}${packageOwner ? ` (${packageOwner})` : ''}` +
      `${spec.streaming ? ', streaming' : ''}, ${spec.models?.length ?? 0} model(s)`);
    this.changed('providersChanged', { name, registered: true });
    return { name, registered: true, backends: 1 };
  }

  /** Withdraw the sending abject from a provider; the provider goes when no abject serves it. */
  private unregisterRemoteProvider(sender: AbjectId, name: string): boolean {
    const existing = this.remoteProviders.get(name);
    if (!existing) return false;
    require(existing.hasBackend(sender), `only an abject serving '${name}' may unregister it`);
    if (existing.removeBackend(sender) > 0) return true;
    this.remoteProviders.delete(name);
    this.providers.delete(name);
    this.modelListCache.delete(name);
    if (this.defaultProvider === name) this.defaultProvider = this.providers.keys().next().value;
    log.info(`provider '${name}' unregistered`);
    this.changed('providersChanged', { name, registered: false });
    return true;
  }

  /**
   * Register an LLM provider.
   */
  registerProvider(provider: LLMProvider): void {
    this.providers.set(provider.name, provider);
    // Recommended tier models come from the live catalog; fetch it now so
    // the first call already routes to the recommendation, not the pin.
    // Re-registration (a Settings save, a new key) refreshes it.
    if (provider.describe().tierRules) void this.getProviderModels(provider.name, { refresh: true });
    if (!this.defaultProvider) {
      this.defaultProvider = provider.name;
    }
  }

  protected override async onInit(): Promise<void> {
    this.usageCacheStopped = false;
    this.storageId = await this.discoverDep('Storage') ?? undefined;
    if (this.storageId) {
      // Order matters: the retention policy decides what the ledger load is
      // allowed to keep, and prices are needed before anything is re-priced.
      await this.loadRetention();
      await this.loadPricing();
      await this.loadLedger();
    } else {
      log.warn('Storage unavailable; the call ledger will reset when the process restarts');
    }
    // Recommendations follow new releases: re-read the catalogs daily.
    this.setRecurringTimer(() => { void this.refreshRecommendations(); }, LLMObject.RECOMMENDATION_REFRESH_MS);
  }

  private static readonly RECOMMENDATION_REFRESH_MS = 24 * 60 * 60 * 1000;

  /**
   * Re-read every rule-bearing provider's catalog and log each tier whose
   * recommended model moved (a new release, a retired line), so a change in
   * what "Latest" routes to is never silent.
   */
  private async refreshRecommendations(): Promise<void> {
    for (const provider of this.providers.values()) {
      const desc = provider.describe();
      if (!desc.tierRules) continue;
      const before = this.modelListCache.get(provider.name);
      const after = await this.getProviderModels(provider.name, { refresh: true });
      if (!before || after.length === 0) continue;
      for (const tier of MODEL_TIERS) {
        const was = resolveTier(desc, before, tier).model;
        const now = resolveTier(desc, after, tier).model;
        if (was !== now) log.info(`Recommended ${tier} model on ${provider.name} moved: ${was} → ${now}`);
      }
    }
  }

  /**
   * Configure providers and tier routing.
   * All providers with valid credentials are registered simultaneously.
   */
  async configure(config: {
    credentials?: Record<string, string>;
    tierRouting?: TierRouting;
    tierFallbacks?: TierFallbacks | null;
    visionFallback?: TierConfig | null;
    cacheKeepalive?: { enabled: boolean };
    /** Explicit decision route: undefined leaves it untouched, null returns to auto. */
    decisionRoute?: DecisionRoute | null;
    decisionPolicy?: Partial<DecisionPolicy>;
    /** Keyed providers to withdraw: their key was removed in Settings. */
    withdraw?: string[];
  }): Promise<void> {
    // Built-in providers call the endpoints the person configured in Settings
    // > AI directly, the way streaming and Ollama always have. HttpClient's
    // web rules (enabled, allowed and denied domains, private hosts) govern
    // what abjects may reach; applying them to the system's own model calls
    // made a domain allow-list break non-streaming calls while streaming
    // calls to the same provider went through. Abject-backed providers are
    // abjects, so their calls still go through HttpClient.
    const fetchFn: FetchDelegate | undefined = undefined;
    const credentials = config.credentials ?? {};

    // Decision-only providers, registered when a key is present.
    if (credentials.typesafe) this.decisionProviders.set('typesafe', new TypeSafeProvider({ apiKey: credentials.typesafe, fetchFn }));
    if (config.decisionRoute !== undefined) {
      this.decisionRoute = config.decisionRoute ?? undefined;
      log.info(`Decision route configured: ${JSON.stringify(this.decisionRoute ?? 'auto')}`);
    }
    if (config.decisionPolicy) this.setDecisionPolicy(config.decisionPolicy);

    // CLI providers — top-level entries in the registry alongside the API
    // ones. Always registered; their own `isAvailable()` reports whether
    // the binary is on PATH. Routing to an unreachable CLI surfaces a
    // clear error toast at call time.
    // Each CLI is offered under both transports so the user picks in tier
    // routing rather than through a separate setting. The stream-json entry
    // is the plain name because it is the one that reports token usage and
    // returns output verbatim; the pty entry trades both away for warm
    // startup.
    // Registered once and kept across later configures: the warm-session
    // provider holds live sessions, and replacing it on every settings change
    // would strand them.
    const cliProviders: LLMProvider[] = [
      new ClaudeCliProvider(),
      // Its warm sessions run in the system's Terminal object.
      new ClaudeCliProvider({ transport: 'terminal', terminal: this.terminalHost() }),
      new CodexCliProvider(),
      new CodexCliProvider({ transport: 'terminal' }),
      new AntigravityCliProvider(),
    ];
    for (const provider of cliProviders) {
      if (!this.providers.has(provider.name)) this.registerProvider(provider);
    }

    // API-key-credentialed providers, registered when a key is present. One
    // named in `withdraw` (the person removed its key) leaves, so nothing
    // keeps calling on that key. A provider keyed from the environment at
    // boot is in neither list and stays.
    for (const [id, make] of LLMObject.KEYED_PROVIDERS) {
      const cred = credentials[id];
      if (cred) {
        this.registerProvider(make(cred, fetchFn));
      } else if (config.withdraw?.includes(id) && this.providers.delete(id)) {
        this.modelListCache.delete(id);
        if (this.defaultProvider === id) this.defaultProvider = this.providers.keys().next().value;
        log.info(`provider '${id}' withdrawn: its key was removed`);
      }
    }
    if (config.withdraw?.includes('typesafe') && !credentials.typesafe) this.decisionProviders.delete('typesafe');

    // URL-credentialed providers (Ollama). Always register if configured;
    // also register if reachable at the default URL even without explicit
    // configuration.
    const ollamaUrl = credentials.ollama || 'http://localhost:11434';
    const ollamaProvider = new OllamaProvider({ baseUrl: ollamaUrl });
    if (await ollamaProvider.isAvailable()) {
      await ollamaProvider.autoDetectModel();
      this.registerProvider(ollamaProvider);
    } else if (credentials.ollama) {
      this.registerProvider(ollamaProvider);
    }

    // Apply tier routing
    if (config.tierRouting) {
      this.tierRouting = { ...config.tierRouting };
      log.info(`Tier routing configured: ${JSON.stringify(this.tierRouting)}`);
    }

    // Tier fallbacks: undefined leaves them untouched, null clears them
    if (config.tierFallbacks !== undefined) {
      this.tierFallbacks = normalizeTierFallbacks(config.tierFallbacks);
      log.info(`Tier fallbacks configured: ${JSON.stringify(this.tierFallbacks)}`);
    }

    // Vision fallback: undefined leaves it untouched, null clears it
    if (config.visionFallback !== undefined) {
      this.visionFallback = config.visionFallback ?? undefined;
      log.info(`Vision fallback configured: ${JSON.stringify(this.visionFallback ?? null)}`);
    }

    // Cache keepalive: undefined leaves it untouched. An explicit reconfigure
    // is the one thing that resets a tripped circuit breaker.
    if (config.cacheKeepalive !== undefined) {
      this.cacheKeepaliveEnabled = !!config.cacheKeepalive.enabled;
      this.cacheKeepaliveTripped = false;
      if (!this.cacheKeepaliveEnabled) this.dropAllWarmEntries('keepalive disabled');
      log.info(`Cache keepalive ${this.cacheKeepaliveEnabled ? 'enabled' : 'disabled'}`);
    }
  }

  /**
   * Complete a conversation.
   */
  async complete(
    messages: LLMMessage[],
    options?: LLMCompletionOptions,
    providerName?: string,
    callerId?: AbjectId,
    requestId?: string,
    onBehalfOf?: string,
    ledgerMeta?: LedgerMeta,
  ): Promise<LLMCompletionResult> {
    // Primary first, then each configured fallback in order (see the
    // stream handler for the same loop with the streaming caveat).
    const routes = this.routesFor(providerName, options?.tier);
    const baseId = requestId ?? `internal-${Date.now()}`;
    for (let i = 0; i < routes.length; i++) {
      const route = routes[i];
      const ledgerId = i === 0 ? baseId : `${baseId}:fallback${i}`;
      const fallbackOf = i === 0 ? undefined : this.describeRoute(routes[0], options);
      try {
        return await this.completeAttempt(route, messages, options, callerId, ledgerId, onBehalfOf, fallbackOf, ledgerMeta);
      } catch (err) {
        const next = routes[i + 1];
        if (!next || !this.canFallBack(err, { emittedChars: 0, killed: false })) throw err;
        log.warn(`${this.describeRoute(route, options)} failed for tier ${options?.tier ?? 'default'} (${err instanceof Error ? err.message : String(err)}); falling back to ${this.describeRoute(next, options)}`);
      }
    }
    throw new Error('No LLM route available');
  }

  private async completeAttempt(
    route: ResolvedRoute,
    messages: LLMMessage[],
    options: LLMCompletionOptions | undefined,
    callerId: AbjectId | undefined,
    trackId: string,
    onBehalfOf: string | undefined,
    fallbackOf: string | undefined,
    ledgerMeta?: LedgerMeta,
  ): Promise<LLMCompletionResult & { model?: string }> {
    const { provider } = route;
    const effectiveOptions = this.applyRouting(options, route.modelOverride, route.effortOverride);

    const totalChars = messages.reduce((sum, m2) => sum + getTextContent(m2).length, 0);
    log.info(`→ ${provider.name} | ${messages.length} msgs | ${totalChars} chars | tier=${options?.tier ?? 'default'} model=${effectiveOptions?.model ?? 'provider-default'}${effectiveOptions?.effort ? ` effort=${effectiveOptions.effort}` : ''} maxTokens=${options?.maxTokens ?? 'default'}`);
    const start = Date.now();

    // Track active request
    if (callerId) {
      await this.trackRequestStart(trackId, callerId, ledgerMeta?.method ?? 'complete', provider.name,
        this.modelFor(provider, effectiveOptions), totalChars, false, messages,
        { tier: options?.tier, effort: effectiveOptions?.effort, maxTokens: options?.maxTokens, fallbackOf, site: ledgerMeta?.site },
        onBehalfOf);
    }

    // Send keep-alive progress events every 30s so upstream timeouts don't fire
    // Must beat the 30s default no-progress request timeout with margin:
      // a heartbeat cadence EQUAL to the timeout loses the race every time
      // (the timer fires at 30.000s; the first beat lands at 30.00x plus bus
      // hops), which killed every ask whose LLM synthesis ran past ~29s.
      const KEEPALIVE_MS = 10000;
    let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
    if (callerId) {
      keepaliveTimer = this.setRecurringTimer(() => {
        this.send(
          event(this.id, callerId, 'progress', {
            phase: 'llm-waiting', taskId: options?.cacheKey,
            message: `LLM request in progress (${Math.round((Date.now() - start) / 1000)}s)`,
          })
        );
      }, KEEPALIVE_MS);
    }

    const kill = callerId ? this.killSignal(trackId) : undefined;
    try {
      const work = this.meteredComplete(provider, messages, kill ? { ...effectiveOptions, signal: kill } : effectiveOptions);
      const result = kill ? await this.untilKilled(work, kill) : await work;
      const elapsed = Date.now() - start;
      // A provider that hands back no text reports an empty completion, so
      // the caller's retry and fallback see it, not a null to trip over.
      if (typeof result.content !== 'string') throw new EmptyCompletionError(`${provider.name} returned no text`, provider.name);
      log.info(`← ${provider.name} | ${result.content.length} chars | ${elapsed}ms | reason=${result.finishReason} | tokens=${result.usage?.inputTokens ?? '?'}in/${result.usage?.outputTokens ?? '?'}out`);
      if (callerId) this.trackRequestEnd(trackId, result.content, result.usage, result.finishReason);
      const resolvedModel = result.execution?.model ?? this.modelFor(provider, effectiveOptions);
      let enrichedUsage = result.usage;
      if (enrichedUsage && typeof enrichedUsage.costUsd !== 'number') {
        const priced = this.priceCall(provider.name, resolvedModel, enrichedUsage);
        if (typeof priced.costUsd === 'number') {
          enrichedUsage = { ...enrichedUsage, costUsd: priced.costUsd };
        }
      }
      return {
        ...result,
        ...(enrichedUsage ? { usage: enrichedUsage } : {}),
        model: resolvedModel,
      };
    } catch (err) {
      const elapsed = Date.now() - start;
      const errMsg = err instanceof Error ? err.message : String(err);
      log.error(`${provider.name} | ${elapsed}ms | ${errMsg}`);
      if (callerId) this.trackRequestError(trackId, errMsg);
      throw err;
    } finally {
      if (keepaliveTimer) this.cancelTimer(keepaliveTimer);
      if (kill) this._killSwitches.delete(trackId);
    }
  }

  // ── Decisions ─────────────────────────────────────────────────────────
  // `decide` answers typed questions about a state (src/llm/decision.ts). A
  // decision model answers natively when one is configured; otherwise a chat
  // model emulates it (src/llm/decision-emulator.ts). Each call names its
  // site (src/core/decision-sites.ts), whose policy says what the answer may
  // do: the mode travels back with the answer and the caller honours it.

  private setupDecisionHandlers(): void {
    this.onMetered('decide', async (m: AbjectMessage) => {
      require(!this._paused, 'LLM is paused');
      return this.decide(m.payload as DecidePayload, m.routing.from, m.header.messageId);
    });
    this.on('setDecisionPolicy', async (m: AbjectMessage) => {
      this.setDecisionPolicy((m.payload ?? {}) as Partial<DecisionPolicy>);
      return this.getDecisionPolicy();
    });
    this.on('getDecisionPolicy', async () => this.getDecisionPolicy());
    this.on('getDecisionStats', async (m: AbjectMessage) =>
      this.decisionStats((m.payload ?? {}) as { site?: string; since?: number }));
  }

  private setDecisionPolicy(policy: Partial<DecisionPolicy>): void {
    const gates: DecisionGates[] = ['on', 'off'];
    const modes: DecisionMode[] = ['off', 'advise', 'act'];
    if (policy.gates !== undefined) {
      require(gates.includes(policy.gates), `decision gates must be one of ${gates.join(', ')}`);
      this.decisionPolicy.gates = policy.gates;
    }
    if (policy.overrides !== undefined) {
      for (const [id, mode] of Object.entries(policy.overrides ?? {})) {
        require(modes.includes(mode), `decision override for ${id} must be one of ${modes.join(', ')}`);
      }
      this.decisionPolicy.overrides = { ...(policy.overrides ?? {}) };
    }
    log.info(`Decision policy: gates=${this.decisionPolicy.gates} overrides=${JSON.stringify(this.decisionPolicy.overrides ?? {})}`);
  }

  private getDecisionPolicy(): DecisionPolicy & { route: ReturnType<LLMObject['describeDecisionRoute']>; sites: Record<string, unknown> } {
    const nativeAvailable = !!this.nativeDecisionRoute();
    return {
      gates: this.decisionPolicy.gates,
      overrides: { ...(this.decisionPolicy.overrides ?? {}) },
      route: this.describeDecisionRoute(),
      sites: Object.fromEntries(Object.entries(DECISION_SITES).map(([id, spec]) =>
        [id, { ...spec, mode: resolveSiteMode(id, this.decisionPolicy, nativeAvailable) }])),
    };
  }

  /**
   * The decision model decisions run on, when there is one: the explicit
   * route when it names a decision model, else (auto) the first keyed
   * decision-only provider. Undefined means decisions are emulated.
   */
  private nativeDecisionRoute(): { provider: DecisionProvider; model: string } | undefined {
    if (this.decisionRoute) {
      const { provider: name, model } = this.decisionRoute;
      const dedicated = this.decisionProviders.get(name);
      if (dedicated) return { provider: dedicated, model: model || dedicated.defaultDecisionModel() };
      const chat = this.providers.get(name);
      if (isDecisionProvider(chat) && (chat.describe().decisionModels ?? []).some(mi => mi.id === model)) {
        return { provider: chat, model };
      }
      return undefined;
    }
    const auto = [...this.decisionProviders.values()][0];
    return auto ? { provider: auto, model: auto.defaultDecisionModel() } : undefined;
  }

  /** Where emulated decisions run: the explicit route when it names a chat model, else the fast tier. */
  private emulationRoute(): { providerName?: string; model?: string } {
    const r = this.decisionRoute;
    if (r && this.providers.has(r.provider) && !this.nativeDecisionRoute()) return { providerName: r.provider, model: r.model };
    return {};
  }

  private describeDecisionRoute(): { provider: string; model: string; native: boolean } | null {
    const native = this.nativeDecisionRoute();
    if (native) return { provider: native.provider.name, model: native.model, native: true };
    const emu = this.emulationRoute();
    try {
      const route = this.resolveProviderAndModel(emu.providerName, 'fast');
      const model = emu.model ?? this.modelFor(route.provider, this.applyRouting({ tier: 'fast' }, route.modelOverride, route.effortOverride));
      return { provider: route.provider.name, model, native: false };
    } catch {
      return null;
    }
  }

  /**
   * Answer a decision request under its site's policy. A site the policy
   * switches off (or a native-only site without a decision model) is
   * skipped without spending a call; the caller keeps its own path.
   */
  async decide(payload: DecidePayload, callerId: AbjectId, requestId: string): Promise<DecisionOutcome | { skipped: true; site?: string; mode: 'off'; reason: string }> {
    const { site, onBehalfOf } = payload;
    const request: DecisionRequest = { state: boundDecisionState(payload.state), questions: payload.questions };
    validateDecisionRequest(request);
    const native = this.nativeDecisionRoute();
    if (payload.nativeOnly && !native) return { skipped: true, site, mode: 'off', reason: 'caller asked for a decision model and none is configured' };
    const mode = resolveSiteMode(site, this.decisionPolicy, !!native);
    if (mode === 'off') return { skipped: true, site, mode: 'off', reason: native || !site ? 'policy' : 'native-only site without a decision model' };

    const memoKey = LLMObject.decisionMemoKey(site, request);
    const cached = this.decisionMemo.get(memoKey);
    if (cached && Date.now() - cached.at < LLMObject.DECISION_MEMO_MS) return { ...cached.result, site, mode };

    let result: DecisionResult | undefined;
    let fallbackOf: string | undefined;
    if (native) {
      try {
        result = await this.decideNative(native, request, site, mode, callerId, requestId, onBehalfOf);
      } catch (err) {
        fallbackOf = `${native.provider.name}/${native.model}`;
        const reason = err instanceof Error ? err.message : String(err);
        if (site && DECISION_SITES[site]?.emulation === 'native-only') {
          log.warn(`decide ${site}: ${fallbackOf} failed (${reason.slice(0, 200)}); native-only site skipped`);
          return { skipped: true, site, mode: 'off', reason: `decision model failed: ${reason.slice(0, 200)}` };
        }
        log.warn(`decide ${site ?? '(explicit)'}: ${fallbackOf} failed (${reason.slice(0, 200)}); emulating on a chat model`);
      }
    }
    if (!result) result = await this.decideEmulated(request, site, mode, callerId, requestId, onBehalfOf, fallbackOf);

    if (!this.inPrivateCall()) this.decisionMemo.set(memoKey, { at: Date.now(), result });
    if (this.decisionMemo.size > LLMObject.DECISION_MEMO_MAX) {
      const oldest = this.decisionMemo.keys().next().value;
      if (oldest !== undefined) this.decisionMemo.delete(oldest);
    }
    return { ...result, site, mode };
  }

  /** A cheap content hash, so the memo holds no copies of large states. */
  private static decisionMemoKey(site: string | undefined, request: DecisionRequest): string {
    const text = JSON.stringify([site ?? '', request.state, request.questions]);
    let h1 = 2166136261, h2 = 5381;
    for (let i = 0; i < text.length; i++) { h1 = Math.imul(h1 ^ text.charCodeAt(i), 16777619); h2 = Math.imul(h2, 33) ^ text.charCodeAt(i); }
    return `${text.length}:${h1 >>> 0}:${h2 >>> 0}`;
  }

  private async decideNative(
    native: { provider: DecisionProvider; model: string }, request: DecisionRequest, site: string | undefined, mode: DecisionMode,
    callerId: AbjectId, requestId: string, onBehalfOf: string | undefined,
  ): Promise<DecisionResult> {
    const providerName = native.provider.name;
    const questionText = JSON.stringify(request.questions);
    const chars = stateChars(request.state) + questionText.length;
    const questions = Object.keys(request.questions).length;
    const prompt: LLMMessage[] = [{ role: 'user', content: JSON.stringify({ state: request.state, questions: request.questions }) }];
    await this.trackRequestStart(requestId, callerId, 'decide', providerName, native.model, chars, false, prompt, { site }, onBehalfOf);
    log.info(`→ ${providerName} decide | site=${site ?? 'explicit'} | ${questions} q | ${chars} chars | model=${native.model}`);
    const start = Date.now();
    try {
      // Output is a few typed answers; reserve accordingly, not a chat completion's cap.
      const settle = await this.reserveUsageFor(providerName, native.model, Math.ceil(chars / 3), 256);
      let result: DecisionResult;
      try {
        result = await native.provider.decide(request, { model: native.model, timeoutMs: 15_000 });
        settle.usage = result.usage ? { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, ...(result.usage.costUsd !== undefined ? { costUsd: result.usage.costUsd } : {}) } : undefined;
      } catch (err) {
        settle.failure = String(err);
        throw err;
      } finally {
        await settle();
      }
      const entry = this._byId.get(requestId);
      const answers = shown(summarizeAnswers(result), this.inPrivateCall());
      if (entry) entry.decision = { mode, emulated: false, answers };
      log.info(`← ${providerName} decide | site=${site ?? 'explicit'} | ${Date.now() - start}ms | ${answers} | tokens=${result.usage?.inputTokens ?? '?'}in`);
      this.trackRequestEnd(requestId, JSON.stringify(result.answers), settleUsageOf(result), 'stop');
      return result;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      log.error(`${providerName} decide | ${Date.now() - start}ms | ${reason}`);
      this.trackRequestError(requestId, reason);
      throw err;
    }
  }

  private async decideEmulated(
    request: DecisionRequest, site: string | undefined, mode: DecisionMode,
    callerId: AbjectId, requestId: string, onBehalfOf: string | undefined, fallbackOf: string | undefined,
  ): Promise<DecisionResult> {
    const emu = this.emulationRoute();
    let calls = 0;
    const ledgerIds: string[] = [];
    const transport: EmulationTransport = {
      complete: async (messages, attempt) => {
        // A reply with nothing parseable escalates to balanced, which also
        // leaves an explicitly routed model behind: that model just failed.
        const escalate = attempt.kind === 'escalate';
        const tier: ModelTier = escalate ? 'balanced' : 'fast';
        const providerName = escalate ? undefined : emu.providerName;
        // The answer is a few short lines, but a reasoning model spends its
        // thinking from the same cap: leave it room or the lines never come.
        const options: LLMCompletionOptions = { tier, maxTokens: LLMObject.EMULATION_MAX_TOKENS, ...(!escalate && emu.model ? { model: emu.model } : {}) };
        const id = `${requestId}:emu${calls++}`;
        ledgerIds.push(id);
        const r = await this.complete(messages, options, providerName, callerId, id, onBehalfOf, { method: 'decide', site });
        const route = this.resolveProviderAndModel(providerName, tier);
        const model = this.modelFor(route.provider, this.applyRouting(options, route.modelOverride, route.effortOverride));
        return {
          content: r.content,
          model,
          provider: route.provider.name,
          usage: r.usage ? { inputTokens: r.usage.inputTokens, outputTokens: r.usage.outputTokens, ...(r.usage.costUsd !== undefined ? { costUsd: r.usage.costUsd } : {}) } : undefined,
        };
      },
    };
    const result = await emulateDecision(request, transport);
    const first = ledgerIds[0] ? this._byId.get(ledgerIds[0]) : undefined;
    const answers = shown(summarizeAnswers(result), this.inPrivateCall());
    if (first) {
      first.decision = { mode, emulated: true, answers };
      if (fallbackOf) first.fallbackOf = fallbackOf;
    }
    log.info(`decide ${site ?? '(explicit)'} emulated on ${result.provider}/${result.model} in ${calls} call(s) | ${answers}` +
      (result.missing?.length ? ` | missing=${result.missing.join(',')}` : ''));
    return result;
  }

  /** Per-site rollup of decision calls in the ledger, for calibrating site policies. */
  private decisionStats(filter: { site?: string; since?: number }): Record<string, {
    decisions: number; emulated: number; errors: number; avgMs: number; costUsd: number; recent: string[];
  }> {
    const out: Record<string, { decisions: number; emulated: number; errors: number; avgMs: number; costUsd: number; recent: string[]; totalMs: number }> = {};
    for (const e of this._ledger) {
      if (e.method !== 'decide') continue;
      if (filter.site && e.site !== filter.site) continue;
      if (filter.since && e.startTime < filter.since) continue;
      const key = e.site ?? '(explicit)';
      const row = out[key] ??= { decisions: 0, emulated: 0, errors: 0, avgMs: 0, costUsd: 0, recent: [], totalMs: 0 };
      if (e.status === 'error') row.errors++;
      row.costUsd += e.costUsd ?? 0;
      if (!e.decision) continue;
      row.decisions++;
      if (e.decision.emulated) row.emulated++;
      row.totalMs += e.elapsedMs;
      row.recent.push(`${e.decision.mode}: ${e.decision.answers}`);
      if (row.recent.length > 10) row.recent.shift();
    }
    return Object.fromEntries(Object.entries(out).map(([k, { totalMs, ...row }]) =>
      [k, { ...row, avgMs: row.decisions ? Math.round(totalMs / row.decisions) : 0, costUsd: Math.round(row.costUsd * 1e6) / 1e6 }]));
  }

  // ── Tier fallback ─────────────────────────────────────────────────────

  /**
   * Where a request may run, in order: the route tier routing picks, then
   * the tier's configured fallbacks. An explicit provider name pins the
   * request to that provider (the caller chose it deliberately, as the
   * vision substitute does), so it gets no fallbacks. Candidates whose
   * provider is not registered, or that name the primary itself, are
   * dropped rather than tried.
   */
  private routesFor(providerName: string | undefined, tier: ModelTier | undefined): ResolvedRoute[] {
    const primary = this.resolveProviderAndModel(providerName, tier);
    if (providerName) return [primary];
    // Mirror resolveProviderAndModel: an unrouted code tier rides smart.
    const effectiveTier = tier === 'code' && !this.tierRouting.code ? 'smart' : tier;
    const configured = effectiveTier ? this.tierFallbacks[effectiveTier] ?? [] : [];
    const primaryModel = this.modelFor(primary.provider, this.applyRouting(undefined, primary.modelOverride, primary.effortOverride));
    const routes: ResolvedRoute[] = [primary];
    const seen = new Set([`${primary.provider.name}/${primaryModel}`]);
    for (const candidate of configured) {
      const provider = this.providers.get(candidate.provider);
      if (!provider) continue;
      const key = `${provider.name}/${candidate.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      routes.push({ provider, modelOverride: candidate.model, effortOverride: candidate.effort });
    }
    if (primary.pinnedFallback && !seen.has(`${primary.provider.name}/${primary.pinnedFallback}`)) {
      routes.push({ provider: primary.provider, modelOverride: primary.pinnedFallback, effortOverride: primary.effortOverride });
    }
    return routes;
  }

  /**
   * Whether an attempt's failure leaves room for another route. Length
   * rejections are the caller's to fix by compacting, not ours to route
   * around; a kill is the user's decision; anything already streamed to the
   * caller would be sent twice by a second attempt; and a pause means stop.
   */
  private canFallBack(err: unknown, progress: AttemptProgress): boolean {
    if (this._paused || progress.killed || progress.emittedChars > 0 || err instanceof RequestKilledError) return false;
    return !isContextOverflowError(err);
  }

  /** `provider/model` for logs and the ledger's fallbackOf. */
  private describeRoute(route: ResolvedRoute, options: LLMCompletionOptions | undefined): string {
    return `${route.provider.name}/${this.modelFor(route.provider, this.applyRouting(options, route.modelOverride, route.effortOverride))}`;
  }

  // ── Conversation compression ──────────────────────────────────────────

  /** Messages with more text than this get split-and-distilled individually. */
  private static readonly DISTILL_MESSAGE_THRESHOLD = 80_000;
  /** Chunk size fed to one fast-tier distillation call. */
  private static readonly DISTILL_CHUNK_CHARS = 50_000;
  /** Max concurrent distillation calls. */
  private static readonly DISTILL_CONCURRENCY = 4;

  /**
   * Shrink a conversation to fit a char budget, preserving meaning where
   * possible. Three stages, each only running if the previous left the
   * conversation over budget:
   *
   * 1. distill-oversized: each non-system message larger than the threshold
   *    is split into chunks and distilled in parallel by the fast tier, then
   *    replaced by its joined summaries. Handles the classic failure (one
   *    multi-megabyte observation) semantically instead of slicing it.
   * 2. distill-middle: the block between pinned and recent messages is
   *    chunked along message boundaries and distilled into synthetic context
   *    messages, like an agent conversation summary.
   * 3. truncate: deterministic head+tail truncation of the largest messages
   *    until the budget holds. No LLM, cannot fail — this is the guarantee.
   *
   * System messages are never LLM-distilled (rewriting instructions changes
   * behavior); if a system prompt is itself oversized, only stage 3 touches it.
   */
  async compressMessages(
    messages: LLMMessage[],
    options: CompressOptions,
    callerId?: AbjectId,
    requestId?: string,
    onBehalfOf?: string,
  ): Promise<CompressResult> {
    const targetChars = options.targetChars ?? 180_000;
    const pinnedCount = options.pinnedCount ?? 2;
    const keepRecent = options.keepRecent ?? 4;
    const taskHint = options.taskHint ?? '';

    // Work on a deep-enough copy: messages are replaced, never mutated.
    const out: LLMMessage[] = messages.map((m) => ({
      ...m,
      content: typeof m.content === 'string' ? m.content : m.content.map((p) => ({ ...p })),
    }));
    const originalChars = conversationTextChars(out);
    const methods: string[] = [];

    if (originalChars <= targetChars) {
      return { messages: out, originalChars, compressedChars: originalChars, methods: ['none'] };
    }

    const baseId = requestId ?? `compress-${this.id.slice(0, 8)}`;
    let distillSeq = 0;

    // Stage 1: split-and-distill individual oversized messages.
    {
      const jobs: Array<() => Promise<void>> = [];
      out.forEach((m, i) => {
        if (m.role === 'system') return;
        const len = messageTextChars(m);
        if (len <= LLMObject.DISTILL_MESSAGE_THRESHOLD) return;
        jobs.push(async () => {
          const text = getTextContent(m);
          const summary = await this.distillText(text, taskHint, callerId, `${baseId}-m${i}`, () => distillSeq++, onBehalfOf);
          const replacement = `[Oversized message (${len} chars) distilled to preserve context budget]\n${summary}`;
          if (typeof m.content === 'string') {
            m.content = replacement;
          } else {
            // Keep non-text parts (images, documents); replace all text parts
            // with the single summary.
            m.content = [
              { type: 'text', text: replacement },
              ...m.content.filter((p) => p.type !== 'text'),
            ];
          }
        });
      });
      if (jobs.length > 0) {
        methods.push('distill-oversized');
        await this.runPool(jobs, LLMObject.DISTILL_CONCURRENCY);
      }
    }

    // Stage 2: distill the middle block (between pinned and recent).
    if (conversationTextChars(out) > targetChars) {
      const middleEnd = Math.max(pinnedCount, out.length - keepRecent);
      if (middleEnd > pinnedCount) {
        const middle = out.slice(pinnedCount, middleEnd);
        // Chunk along message boundaries.
        const chunks: LLMMessage[][] = [];
        let current: LLMMessage[] = [];
        let currentLen = 0;
        for (const m of middle) {
          const len = messageTextChars(m);
          if (current.length > 0 && currentLen + len > LLMObject.DISTILL_CHUNK_CHARS) {
            chunks.push(current);
            current = [];
            currentLen = 0;
          }
          current.push(m);
          currentLen += len;
        }
        if (current.length > 0) chunks.push(current);

        // A summary written by an earlier compaction sits at the head of the
        // middle block; it is the document being updated, not more material
        // to condense.
        const first = middle[0];
        const priorText = first ? getTextContent(first) : '';
        const prior = priorText.startsWith(LLMObject.SUMMARY_MARKER)
          ? priorText.slice(LLMObject.SUMMARY_MARKER.length).trim()
          : undefined;
        const fresh = prior !== undefined ? chunks.map(c => c.filter(m => m !== first)).filter(c => c.length > 0) : chunks;

        const summaries = new Array<string>(fresh.length);
        const jobs = fresh.map((chunk, ci) => async () => {
          const serialized = chunk
            .map((m, mi) => `---- message ${mi + 1} (${m.role}) ----\n${truncateText(getTextContent(m), LLMObject.DISTILL_CHUNK_CHARS)}`)
            .join('\n\n');
          summaries[ci] = await this.distillText(serialized, taskHint, callerId, `${baseId}-c${ci}`, () => distillSeq++, onBehalfOf);
        });
        methods.push('distill-middle');
        await this.runPool(jobs, LLMObject.DISTILL_CONCURRENCY);

        const structured = await this.structuredSummary(prior, summaries.join('\n\n'), taskHint, callerId, `${baseId}-s${distillSeq++}`, onBehalfOf);
        const synthetic: LLMMessage = {
          role: 'user',
          content: `${LLMObject.SUMMARY_MARKER}\n${structured}`,
        };
        out.splice(pinnedCount, middleEnd - pinnedCount, synthetic);
      }
    }

    // Stage 3: deterministic guarantee.
    if (conversationTextChars(out) > targetChars) {
      methods.push('truncate');
      enforceConversationCharBudget(out, targetChars);
    }

    const compressedChars = conversationTextChars(out);
    log.info(`compress | ${originalChars} → ${compressedChars} chars | ${messages.length} → ${out.length} msgs | stages=${methods.join('+')}`);
    return { messages: out, originalChars, compressedChars, methods };
  }

  /** Marks a compaction summary so the next compaction updates it instead of re-summarizing it. */
  private static readonly SUMMARY_MARKER = '[Earlier context — running summary, updated at each compaction]';

  /**
   * Fold new material into the running summary of a conversation.
   *
   * Prose summaries lose the things an agent needs most when it resumes: which
   * files it read and changed, what it decided, what is still open. A fixed
   * structure that is UPDATED rather than regenerated keeps those, because the
   * instruction is to preserve what is there and move items between sections
   * as they finish. Falls back to the prose when the fast tier fails; the
   * conversation must still shrink.
   */
  private async structuredSummary(
    prior: string | undefined,
    material: string,
    taskHint: string,
    callerId: AbjectId | undefined,
    requestId: string,
    onBehalfOf?: string,
  ): Promise<string> {
    const systemPrompt = `You maintain the running summary of an agent's working conversation so the agent can continue after older messages are removed. You are given the previous summary (possibly empty) and a distillation of the messages being removed now. Produce the UPDATED summary.

Rules:
- PRESERVE everything in the previous summary unless the new material supersedes it.
- Move items from In Progress to Done when the new material shows they finished; add new work under In Progress or Blocked.
- Keep exact file paths, object names and ids, scratchpad keys, commands, exit codes, and error messages verbatim. Never paraphrase an identifier.
- Every path the agent read goes in <read-files>; every path it wrote goes in <modified-files>; one per line; merge with the previous lists.
- Target under 3000 characters. Omit empty sections' bodies but keep the headings.

Output ONLY this structure, nothing before or after:
## Goal
## Constraints & Preferences
## Progress
### Done
### In Progress
### Blocked
## Key Decisions
## Next Steps
## Critical Context
<read-files>
</read-files>
<modified-files>
</modified-files>`;
    const hint = taskHint ? `The conversation's task: "${taskHint.slice(0, 400)}"\n\n` : '';
    try {
      const result = await this.complete(
        [
          systemMessage(systemPrompt),
          userMessage(`${hint}Previous summary:\n${prior ?? '(none — this is the first compaction)'}\n\nNew material (distilled from the messages being removed):\n${material}`),
        ],
        { tier: 'fast', maxTokens: 1500 },
        undefined,
        callerId,
        requestId,
        onBehalfOf,
      );
      const text = result.content?.trim();
      if (text && text.includes('## Goal')) return text;
      throw new Error('structured summary missing');
    } catch (err) {
      log.warn(`structured summary failed (${err instanceof Error ? err.message : String(err)}) — keeping prose`);
      return prior ? `${prior}\n\n## Additional context\n${material}` : material;
    }
  }

  /**
   * Distill one text blob via the fast tier. Long blobs are split into
   * chunks distilled in parallel and joined. Falls back to head+tail
   * truncation when the fast tier fails — compression must never throw.
   */
  private async distillText(
    text: string,
    taskHint: string,
    callerId: AbjectId | undefined,
    idPrefix: string,
    nextSeq: () => number,
    onBehalfOf?: string,
  ): Promise<string> {
    const systemPrompt = `You are compressing part of a working conversation so an agent can keep going without losing its progress. Distil the content below into a tight, factual summary (target: under 2000 chars). Include every one of:
- findings and discovered facts (IDs, names, states, values)
- actions attempted and their outcomes (what succeeded, what failed, error messages)
- partial results that later steps will need
- decisions made and rejected options
- blockers and what is still unknown
Omit: duplicated schema dumps, long method catalogs, decorative headers. Write in neutral prose with bullet points — this is context, not a narrative.`;
    const hint = taskHint ? `The conversation's task: "${taskHint.slice(0, 400)}"\n\n` : '';

    const chunkSize = LLMObject.DISTILL_CHUNK_CHARS;
    const chunks: string[] = [];
    for (let off = 0; off < text.length; off += chunkSize) {
      chunks.push(text.slice(off, off + chunkSize));
    }

    const summaries = new Array<string>(chunks.length);
    const jobs = chunks.map((chunk, i) => async () => {
      try {
        const result = await this.complete(
          [
            systemMessage(systemPrompt),
            userMessage(`${hint}Content to distil${chunks.length > 1 ? ` (part ${i + 1}/${chunks.length})` : ''}:\n\n${chunk}`),
          ],
          { tier: 'fast', maxTokens: 1024 },
          undefined,
          callerId,
          `${idPrefix}-d${nextSeq()}`,
          onBehalfOf,
        );
        const summary = result.content?.trim();
        if (!summary) throw new Error('empty summary');
        summaries[i] = summary;
      } catch (err) {
        log.warn(`distill chunk failed (${err instanceof Error ? err.message : String(err)}) — truncating instead`);
        summaries[i] = truncateText(chunk, 2000);
      }
    });
    await this.runPool(jobs, LLMObject.DISTILL_CONCURRENCY);
    return summaries.join('\n\n');
  }

  /** Run async jobs with bounded concurrency. */
  private async runPool(jobs: Array<() => Promise<void>>, concurrency: number): Promise<void> {
    let next = 0;
    const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++];
        await job();
      }
    });
    await Promise.all(workers);
  }

  /**
   * Generate code from a description.
   */
  async generateCode(
    language: string,
    description: string,
    context?: string,
    callerId?: AbjectId,
    requestId?: string,
  ): Promise<string> {
    const systemPrompt = `You are a code generator. Generate clean, well-documented ${language} code.
Only output the code, no explanations. Use proper formatting and comments.`;

    let userPrompt = `Generate ${language} code that: ${description}`;
    if (context) {
      userPrompt += `\n\nContext:\n${context}`;
    }

    const result = await this.complete([
      systemMessage(systemPrompt),
      userMessage(userPrompt),
    ], { tier: 'smart' }, undefined, callerId, requestId);

    // Extract code from markdown if present
    return this.extractCode(result.content, language);
  }

  /**
   * Analyze content.
   */
  async analyze(
    content: string,
    task: string,
    callerId?: AbjectId,
    requestId?: string,
  ): Promise<string> {
    const result = await this.complete([
      systemMessage(
        'You are an expert analyst. Provide clear, structured analysis.'
      ),
      userMessage(`${task}\n\nContent:\n${content}`),
    ], { tier: 'balanced' }, undefined, callerId, requestId);

    return result.content;
  }

  /**
   * List available providers.
   */
  listProviders(): string[] {
    return Array.from(this.providers.keys());
  }

  /**
   * Self-describing UI metadata for every known provider type. Used by
   * GlobalSettings to render the AI tab — credential rows, default tier
   * models, static model-list seeds — without per-provider hardcoding.
   *
   * Returns descriptions for all known providers regardless of whether
   * they are registered with credentials yet, so the dropdown can show
   * the full set on first run. Already-registered providers' live
   * `describe()` is preferred over the stub instance.
   */
  listProviderDescriptions(): LLMProviderDescription[] {
    const descriptions: LLMProviderDescription[] = [];
    for (const factory of LLMObject.PROVIDER_DESCRIPTORS) {
      const registered = this.providers.get(factory.id);
      if (registered) {
        descriptions.push(registered.describe());
      } else {
        descriptions.push(factory.describe());
      }
    }
    // Providers other abjects registered, after the built-in ones.
    for (const remote of this.remoteProviders.values()) descriptions.push(remote.describe());
    return descriptions;
  }

  /**
   * Static list of provider factories. Each entry is a stub instance
   * (constructed with no credentials) used purely to harvest its
   * `describe()` for the AI tab. Keep this list aligned with the set of
   * providers `configure()` knows how to register — the order here is
   * the order the dropdown shows.
   */
  private static readonly PROVIDER_DESCRIPTORS: ReadonlyArray<{
    id: string;
    describe(): LLMProviderDescription;
    /** Whether the unconfigured provider can serve right now (a CLI on PATH). */
    isAvailable(): Promise<boolean>;
  }> = [
    new AnthropicProvider({ apiKey: '' }),
    new OpenAIProvider({ apiKey: '' }),
    new ClaudeCliProvider(),
    new ClaudeCliProvider({ transport: 'terminal' }),
    new CodexCliProvider(),
    new CodexCliProvider({ transport: 'terminal' }),
    new AntigravityCliProvider(),
    new OllamaProvider(),
    new OpenRouterProvider({ apiKey: '' }),
    new DeepSeekProvider({ apiKey: '' }),
    new PeerLLMProvider({ apiKey: '' }),
    new GrokProvider({ apiKey: '' }),
    new GeminiProvider({ apiKey: '' }),
    new KimiProvider({ apiKey: '' }),
    new MiniMaxProvider({ apiKey: '' }),
    new MetaProvider({ apiKey: '' }),
    new TypeSafeProvider({ apiKey: '' }),
  ].map(p => ({ id: p.describe().id, describe: () => p.describe(), isAvailable: () => ('isAvailable' in p ? p.isAvailable() : Promise.resolve(false)) }));

  /** The API-keyed chat providers, each built from its key. */
  private static readonly KEYED_PROVIDERS: ReadonlyArray<[string, (apiKey: string, fetchFn?: FetchDelegate) => BaseLLMProvider]> = [
    ['anthropic',  (apiKey, fetchFn) => new AnthropicProvider({ apiKey, fetchFn })],
    ['openai',     (apiKey, fetchFn) => new OpenAIProvider({ apiKey, fetchFn })],
    ['openrouter', (apiKey, fetchFn) => new OpenRouterProvider({ apiKey, fetchFn })],
    ['deepseek',   (apiKey, fetchFn) => new DeepSeekProvider({ apiKey, fetchFn })],
    ['peerllm',    (apiKey, fetchFn) => new PeerLLMProvider({ apiKey, fetchFn })],
    ['grok',       (apiKey, fetchFn) => new GrokProvider({ apiKey, fetchFn })],
    ['gemini',     (apiKey, fetchFn) => new GeminiProvider({ apiKey, fetchFn })],
    ['kimi',       (apiKey, fetchFn) => new KimiProvider({ apiKey, fetchFn })],
    ['minimax',    (apiKey, fetchFn) => new MiniMaxProvider({ apiKey, fetchFn })],
    ['meta',       (apiKey, fetchFn) => new MetaProvider({ apiKey, fetchFn })],
  ];

  /**
   * Whether one provider can serve right now, without registering it: an API
   * key is checked against the provider, a local server is asked whether it
   * answers at its address, a CLI is looked for on PATH.
   */
  private async probeProvider(providerId: string, credential?: string): Promise<CredentialCheck> {
    const descriptor = LLMObject.PROVIDER_DESCRIPTORS.find(d => d.id === providerId);
    if (!descriptor) {
      // A provider another abject registered serves for as long as it is registered.
      return this.providers.has(providerId) ? { state: 'ok' } : { state: 'unreachable', detail: 'not registered' };
    }
    const desc = descriptor.describe();
    if (desc.credentialMode === 'cli') {
      return (await descriptor.isAvailable())
        ? { state: 'ok' }
        : { state: 'unreachable', detail: desc.cli?.installHint ?? `${desc.cli?.binary ?? providerId} was not found` };
    }
    if (desc.credentialMode === 'url') {
      const baseUrl = credential || desc.credentialPlaceholder || 'http://localhost:11434';
      const provider = new OllamaProvider({ baseUrl });
      if (!(await provider.isAvailable())) return { state: 'unreachable', detail: `nothing answered at ${baseUrl}` };
      return { state: 'ok', models: (await provider.listModels()).length };
    }
    const make = LLMObject.KEYED_PROVIDERS.find(([id]) => id === providerId)?.[1];
    if (!make) return { state: 'unchecked' };
    if (credential) return make(credential).checkCredential();
    // No key given: one keyed from the environment at boot is registered already.
    const registered = this.providers.get(providerId);
    return registered instanceof BaseLLMProvider ? registered.checkCredential() : { state: 'rejected', detail: 'no key given' };
  }

  /**
   * Set the default provider.
   */
  setDefaultProvider(name: string): boolean {
    if (!this.providers.has(name)) {
      return false;
    }
    this.defaultProvider = name;
    return true;
  }

  /**
   * Begin tracking an active request.
   */
  private truncate(s: string): string {
    if (s.length <= this._MAX_CONTENT_CHARS) return s;
    return s.slice(0, this._MAX_CONTENT_CHARS) + '\n...(truncated)';
  }

  private serializeMessages(messages: LLMMessage[]): string {
    return this.truncate(
      messages.map(m => `[${m.role}]: ${getTextContent(m)}`).join('\n\n')
    );
  }

  /**
   * The model a request will run on, for tracking. Never throws — an
   * unconfigured provider (which would fail the request itself anyway)
   * reports the explicit option or 'unknown'.
   */
  private modelFor(provider: LLMProvider, options?: LLMCompletionOptions): string {
    try {
      return provider.resolveModel(options);
    } catch {
      return options?.model ?? 'unknown';
    }
  }

  // ── The ledger: write path ────────────────────────────────────────

  /** Local calendar day key, the unit both retention and persistence use. */
  private static dayKey(ts: number): string {
    const d = new Date(ts);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${mm}-${dd}`;
  }

  /**
   * Open a ledger entry for a call that is starting. The entry goes into the
   * ledger immediately, in `active` status — the monitor's Active Requests
   * tab is a filter over these, not a separate collection — and is mutated
   * in place as the call streams and finishes.
   */
  /** The signal killRequest fires for a call in the ledger. */
  private killSignal(requestId: string): AbortSignal {
    const sw = new AbortController();
    this._killSwitches.set(requestId, sw);
    if (this._byId.get(requestId)?.killed) sw.abort();
    return sw.signal;
  }

  /** `work`, or RequestKilledError as soon as `kill` fires; a late outcome of `work` is dropped. */
  private untilKilled<T>(work: Promise<T>, kill: AbortSignal): Promise<T> {
    if (kill.aborted) { work.catch(() => undefined); return Promise.reject(new RequestKilledError()); }
    return new Promise<T>((resolve, reject) => {
      const onKill = () => { work.catch(() => undefined); reject(new RequestKilledError()); };
      kill.addEventListener('abort', onKill, { once: true });
      work.then(
        (v) => { kill.removeEventListener('abort', onKill); resolve(v); },
        (e) => { kill.removeEventListener('abort', onKill); reject(e); },
      );
    });
  }

  private async trackRequestStart(
    requestId: string,
    callerId: AbjectId,
    method: string,
    providerName: string,
    model: string,
    inputChars: number,
    streaming: boolean,
    messages?: LLMMessage[],
    routing?: { tier?: ModelTier; effort?: EffortLevel; maxTokens?: number; fallbackOf?: string; site?: string },
    onBehalfOf?: string,
  ): Promise<LLMLedgerEntry> {
    const senderName = await this.resolveCallerName(callerId);
    // Attribute to the subject when the sender named one; keep the sender as
    // `via` so the route is still inspectable rather than erased.
    const callerName = onBehalfOf ?? senderName;
    // A private call's entry keeps what it cost and where it ran, never what
    // it said or which goal or task it served.
    const scope = this.usageContext.getStore();
    const isPrivate = scope?.private === true;
    if (isPrivate && scope?.taskId) this._privateTaskOf.set(requestId, scope.taskId);
    const entry: LLMLedgerEntry = {
      id: requestId,
      taskId:isPrivate ? undefined : scope?.taskId, goalId:isPrivate ? undefined : scope?.goalId,
      callerId,
      callerName,
      ...(onBehalfOf && senderName && senderName !== onBehalfOf ? { via: senderName } : {}),
      method,
      provider: providerName,
      model,
      startTime: Date.now(),
      elapsedMs: 0,
      inputChars,
      outputChars: 0,
      streaming,
      killed: false,
      status: 'active',
      tier: routing?.tier,
      ...(routing?.fallbackOf ? { fallbackOf: routing.fallbackOf } : {}),
      effort: routing?.effort,
      maxTokens: routing?.maxTokens,
      ...(routing?.site ? { site: routing.site } : {}),
      ...(isPrivate ? { private: true } : {}),
    };
    this._ledger.push(entry);
    this._byId.set(requestId, entry);
    if (messages && !isPrivate) this._pendingText.set(requestId, this.serializeMessages(messages));
    ensure(!isPrivate || (entry.taskId === undefined && entry.goalId === undefined && !this._pendingText.has(requestId)),
      'a private ledger entry keeps no text, goal or task id');
    this.changed('requestStarted', { ...entry });
    return entry;
  }

  /**
   * Close a ledger entry that completed: fold in the token counts, price the
   * call, and hand its message bodies to storage.
   */
  private trackRequestEnd(
    requestId: string,
    outputContent: string,
    usage?: LLMUsage,
    finishReason?: string,
  ): void {
    const entry = this._byId.get(requestId);
    if (!entry || entry.status !== 'active') return;
    const now = Date.now();
    entry.endTime = now;
    entry.elapsedMs = now - entry.startTime;
    entry.outputChars = outputContent.length;
    entry.usage = usage;
    entry.finishReason = finishReason;
    entry.status = 'complete';

    const cost = this.priceCall(entry.provider, entry.model, usage);
    entry.costUsd = cost.costUsd;
    if (typeof cost.costUsd === 'number' && cost.costUsd > 0) this.countDailySpend(entry.callerName ?? 'unknown', cost.costUsd, now);
    // Left undefined when the call is unpriced. `false` has to mean exactly
    // "the provider billed us this", or an unpriced call is indistinguishable
    // from a billed one and re-pricing would skip it forever.
    entry.costEstimated = cost.costUsd === undefined ? undefined : cost.estimated;

    this.finishEntry(entry, outputContent);
    this.changed('requestCompleted', {
      id: requestId,
      callerName: entry.callerName,
      method: entry.method,
      provider: entry.provider,
      model: entry.model,
      elapsedMs: entry.elapsedMs,
      inputChars: entry.inputChars,
      outputChars: entry.outputChars,
      usage,
      costUsd: entry.costUsd,
      costEstimated: entry.costEstimated,
    });
  }

  /** Add one call's cost to today's total for its requester. */
  private countDailySpend(callerName: string, costUsd: number, at: number): void {
    const day = LLMObject.dayKey(at);
    if (this.dailySpend.day !== day) this.dailySpend = { day, byCaller: {} };
    this.dailySpend.byCaller[callerName] = (this.dailySpend.byCaller[callerName] ?? 0) + costUsd;
    void this.loadDailySpend().then(() => this.scheduleDailySpendSave());
  }

  /** Merge today's saved totals in once (spend counted before the load is kept). */
  private loadDailySpend(): Promise<void> {
    this.dailySpendLoad ??= (async () => {
      this.dailySpendStorageId = await this.discoverDep('Storage') ?? undefined;
      if (!this.dailySpendStorageId) { this.dailySpendLoad = undefined; return; }
      const saved = await this.request<{ day?: string; byCaller?: Record<string, number> } | null>(
        msg.request(this.id, this.dailySpendStorageId, 'get', { key: LLMObject.DAILY_SPEND_KEY })).catch(() => null);
      const today = LLMObject.dayKey(Date.now());
      if (this.dailySpend.day !== today) this.dailySpend = { day: today, byCaller: {} };
      if (saved?.day === today && saved.byCaller && typeof saved.byCaller === 'object') {
        for (const [caller, usd] of Object.entries(saved.byCaller)) {
          if (typeof usd === 'number' && Number.isFinite(usd) && usd > 0) this.dailySpend.byCaller[caller] = (this.dailySpend.byCaller[caller] ?? 0) + usd;
        }
      }
    })();
    return this.dailySpendLoad;
  }

  private scheduleDailySpendSave(): void {
    if (this.dailySpendSaveTimer || !this.dailySpendStorageId) return;
    this.dailySpendSaveTimer = this.setTimer(async () => {
      this.dailySpendSaveTimer = undefined;
      await this.request(msg.request(this.id, this.dailySpendStorageId!, 'set', {
        key: LLMObject.DAILY_SPEND_KEY, value: { day: this.dailySpend.day, byCaller: { ...this.dailySpend.byCaller } },
      })).catch(() => undefined);
    }, 2000);
  }

  /** Close a ledger entry that failed. A failed call has no cost to price. */
  private trackRequestError(requestId: string, error: string): void {
    const entry = this._byId.get(requestId);
    if (!entry || entry.status !== 'active') return;
    const now = Date.now();
    entry.endTime = now;
    entry.elapsedMs = now - entry.startTime;
    entry.outputChars = 0;
    entry.status = 'error';
    entry.error = error;

    this.finishEntry(entry, '');
    this.changed('requestError', {
      id: requestId,
      callerName: entry.callerName,
      method: entry.method,
      provider: entry.provider,
      model: entry.model,
      elapsedMs: entry.elapsedMs,
      error,
    });
  }

  /** Shared tail of both close paths: attach the text, mark dirty, prune. */
  private finishEntry(entry: LLMLedgerEntry, outputContent: string): void {
    const prompt = this._pendingText.get(entry.id);
    this._pendingText.delete(entry.id);

    if (this._retention.keepText && !entry.private) {
      const inputMessages = prompt ?? '';
      const output = this.truncate(outputContent);
      if (inputMessages || output) {
        entry.inputMessages = inputMessages;
        entry.outputContent = output;
        entry.hasText = true;
        void this.writeText(entry.id, { inputMessages, outputContent: output });
      }
    }
    ensure(!entry.private || (entry.inputMessages === undefined && entry.outputContent === undefined && !entry.hasText),
      'a private ledger entry keeps no prompt or output text');

    this.dirtyDays.add(LLMObject.dayKey(entry.startTime));
    this.enforceRetention();
    this.scheduleLedgerSave();
  }

  /**
   * What a call cost. The provider's own charge wins when it reports one;
   * otherwise the token counts are priced off the list. Neither available
   * means UNPRICED — deliberately left undefined rather than zero, so a
   * $0.00 total always means $0.00 spent and never "nobody knew the price".
   */
  private priceCall(
    provider: string,
    model: string,
    usage: LLMUsage | undefined,
  ): { costUsd?: number; estimated: boolean } {
    if (typeof usage?.costUsd === 'number') return { costUsd: usage.costUsd, estimated: false };
    if (!usage) return { costUsd: undefined, estimated: false };
    const estimate = estimateCostUsd(provider, model, usage);
    return estimate === undefined
      ? { costUsd: undefined, estimated: false }
      : { costUsd: estimate, estimated: true };
  }

  // ── The ledger: retention ─────────────────────────────────────────

  /**
   * Drop what the retention policy says to drop: entries past the age or
   * count bound, and bodies past their own (shorter) age bound. Active
   * entries are never pruned — a long-running call is not stale history.
   */
  private enforceRetention(): void {
    const { maxAgeDays, maxEntries, residentTextEntries } = this._retention;
    const now = Date.now();
    const dropped: LLMLedgerEntry[] = [];

    if (maxAgeDays > 0) {
      const cutoff = now - maxAgeDays * 86_400_000;
      for (const e of this._ledger) {
        if (e.status !== 'active' && e.startTime < cutoff) dropped.push(e);
      }
    }
    if (maxEntries > 0) {
      const closed = this._ledger.filter(e => e.status !== 'active');
      const surplus = closed.length - dropped.length - maxEntries;
      if (surplus > 0) {
        // Oldest first; `closed` is in insertion order, which is start order.
        const alreadyDropped = new Set(dropped.map(e => e.id));
        let taken = 0;
        for (const e of closed) {
          if (taken >= surplus) break;
          if (alreadyDropped.has(e.id)) continue;
          dropped.push(e);
          taken++;
        }
      }
    }

    if (dropped.length > 0) {
      const dropIds = new Set(dropped.map(e => e.id));
      for (const e of dropped) {
        this._byId.delete(e.id);
        this.dirtyDays.add(LLMObject.dayKey(e.startTime));
        if (e.hasText) void this.deleteText(e.id);
      }
      this._ledger = this._ledger.filter(e => !dropIds.has(e.id));
    }

    // Text follows the entry's clock, so nothing expires separately. What
    // IS bounded separately is how much of it sits in RAM: keep the newest
    // few entries' text resident and let the rest live in storage.
    this.enforceResidentText(residentTextEntries);
  }

  /**
   * Hold text in memory only for the newest N entries. Dropping it here is
   * an eviction, not a deletion: `hasText` stays true and the text is still
   * in storage, so opening an older call just costs one read.
   */
  private enforceResidentText(limit: number): void {
    if (limit <= 0) {
      for (const e of this._ledger) {
        e.inputMessages = undefined;
        e.outputContent = undefined;
      }
      return;
    }
    const withText: LLMLedgerEntry[] = [];
    for (const e of this._ledger) {
      if (e.inputMessages !== undefined || e.outputContent !== undefined) withText.push(e);
    }
    if (withText.length <= limit) return;
    withText.sort((a, b) => b.startTime - a.startTime);
    for (const e of withText.slice(limit)) {
      e.inputMessages = undefined;
      e.outputContent = undefined;
    }
  }

  // ── The ledger: rollups ───────────────────────────────────────────

  /** Headline totals, recomputed from the retained entries. */
  private rollupStats(): LLMStats {
    const stats: LLMStats = {
      totalRequests: 0,
      totalInputChars: 0,
      totalOutputChars: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalErrors: 0,
      totalLatencyMs: 0,
      totalCostUsd: 0,
      entryCount: this._ledger.length,
      windowStart: 0,
      windowEnd: 0,
    };
    for (const e of this._ledger) {
      stats.totalRequests++;
      stats.totalInputChars += e.inputChars;
      stats.totalOutputChars += e.outputChars;
      stats.totalInputTokens += e.usage?.inputTokens ?? 0;
      stats.totalOutputTokens += e.usage?.outputTokens ?? 0;
      stats.totalLatencyMs += e.elapsedMs;
      stats.totalCostUsd += e.costUsd ?? 0;
      if (e.status === 'error') stats.totalErrors++;
      if (stats.windowStart === 0 || e.startTime < stats.windowStart) stats.windowStart = e.startTime;
      if (e.startTime > stats.windowEnd) stats.windowEnd = e.startTime;
    }
    return stats;
  }

  /** Spend rolled up per provider/model, plus per-day and session cuts. */
  private buildSpendReport(): LLMSpendReport {
    const models = new Map<string, LLMModelSpend>();
    const dayTotals = new Map<string, number>();
    const tierTotals = new Map<string, { costUsd: number; requests: number }>();
    const totals = {
      costUsd: 0, reportedCostUsd: 0, estimatedCostUsd: 0,
      requests: 0, errors: 0,
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      unpricedRequests: 0,
    };
    let sessionCostUsd = 0;
    let windowStart = 0;
    let windowEnd = 0;

    for (const e of this._ledger) {
      if (e.status === 'active') continue; // nothing settled to charge yet
      const key = `${e.provider}/${e.model || '(default)'}`;
      let m = models.get(key);
      if (!m) {
        m = {
          key, provider: e.provider, model: e.model || '(default)',
          requests: 0, errors: 0, inputChars: 0, outputChars: 0,
          inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsd: 0, reportedCostUsd: 0, estimatedCostUsd: 0, unpricedRequests: 0,
          totalLatencyMs: 0, firstUsed: e.startTime, lastUsed: e.startTime,
          byDay: {}, sessionCostUsd: 0, sessionRequests: 0,
        };
        models.set(key, m);
      }

      m.totalLatencyMs += e.elapsedMs;
      m.firstUsed = Math.min(m.firstUsed, e.startTime);
      m.lastUsed = Math.max(m.lastUsed, e.startTime);
      if (windowStart === 0 || e.startTime < windowStart) windowStart = e.startTime;
      if (e.startTime > windowEnd) windowEnd = e.startTime;

      if (e.status === 'error') {
        m.errors++;
        totals.errors++;
        continue;
      }

      m.requests++;
      totals.requests++;
      const tierKey = e.tier ?? '(no tier)';
      let tierRec = tierTotals.get(tierKey);
      if (!tierRec) { tierRec = { costUsd: 0, requests: 0 }; tierTotals.set(tierKey, tierRec); }
      tierRec.requests++;
      m.inputChars += e.inputChars;
      m.outputChars += e.outputChars;
      if (e.startTime >= this._sessionStartedAt) m.sessionRequests++;

      const u = e.usage;
      if (u) {
        m.inputTokens += u.inputTokens;
        m.outputTokens += u.outputTokens;
        m.cacheReadTokens += u.cacheReadTokens ?? 0;
        m.cacheWriteTokens += u.cacheWriteTokens ?? 0;
        m.reasoningTokens += u.reasoningTokens ?? 0;
        totals.inputTokens += u.inputTokens;
        totals.outputTokens += u.outputTokens;
        totals.cacheReadTokens += u.cacheReadTokens ?? 0;
        totals.cacheWriteTokens += u.cacheWriteTokens ?? 0;
      }

      if (e.costUsd === undefined) {
        m.unpricedRequests++;
        totals.unpricedRequests++;
        continue;
      }

      m.costUsd += e.costUsd;
      totals.costUsd += e.costUsd;
      if (e.costEstimated) {
        m.estimatedCostUsd += e.costUsd;
        totals.estimatedCostUsd += e.costUsd;
      } else {
        m.reportedCostUsd += e.costUsd;
        totals.reportedCostUsd += e.costUsd;
      }
      if (e.startTime >= this._sessionStartedAt) {
        m.sessionCostUsd += e.costUsd;
        sessionCostUsd += e.costUsd;
      }
      tierRec.costUsd += e.costUsd;
      const day = LLMObject.dayKey(e.startTime);
      m.byDay[day] = (m.byDay[day] ?? 0) + e.costUsd;
      dayTotals.set(day, (dayTotals.get(day) ?? 0) + e.costUsd);
    }

    const days = Array.from(dayTotals.entries())
      .map(([day, costUsd]) => ({ day, costUsd }))
      .sort((a, b) => a.day.localeCompare(b.day));

    return {
      models: Array.from(models.values()),
      totals,
      todayCostUsd: dayTotals.get(LLMObject.dayKey(Date.now())) ?? 0,
      sessionCostUsd,
      sessionStartedAt: this._sessionStartedAt,
      days,
      byTier: Array.from(tierTotals.entries())
        .map(([tier, v]) => ({ tier, ...v }))
        .sort((a, b) => b.costUsd - a.costUsd),
      pricingOverrides: listPricingOverrides(),
      retention: { ...this._retention },
      entryCount: this._ledger.length,
      windowStart,
      windowEnd,
    };
  }

  /**
   * Return an entry with its text filled in, reading storage when the text
   * is no longer resident. An entry that never had text, or whose text was
   * dropped, says so rather than coming back with empty strings that would
   * read as "the model was sent nothing and said nothing".
   */
  private async withText(entry: LLMLedgerEntry): Promise<LLMLedgerEntry> {
    if (entry.private) {
      const { inputMessages: _in, outputContent: _out, ...meta } = entry;
      return { ...meta, inputMessages: '', outputContent: PRIVATE_TEXT };
    }
    if (entry.inputMessages !== undefined || entry.outputContent !== undefined) {
      return { ...entry };
    }
    if (!entry.hasText) {
      return {
        ...entry,
        inputMessages: '',
        outputContent: '(prompt and output not retained)',
      };
    }
    const stored = await this.readText(entry.id);
    return {
      ...entry,
      inputMessages: stored?.inputMessages ?? '',
      outputContent: stored?.outputContent ?? '(prompt and output no longer retained)',
    };
  }

  /** Read back ledger entries, newest first, with optional filters. */
  private queryLedger(q: LLMLedgerQuery): { entries: LLMLedgerEntry[]; total: number } {
    let rows = this._ledger;
    if (q.status) rows = rows.filter(e => e.status === q.status);
    if (q.provider) rows = rows.filter(e => e.provider === q.provider);
    if (q.model) rows = rows.filter(e => e.model === q.model);
    if (q.callerName) rows = rows.filter(e => e.callerName === q.callerName);
    if (q.since !== undefined) rows = rows.filter(e => e.startTime >= q.since!);
    if (q.until !== undefined) rows = rows.filter(e => e.startTime <= q.until!);

    const total = rows.length;
    // Newest first, breaking ties by insertion order — a burst of calls can
    // share a millisecond, and without the tiebreak those land oldest-first
    // in the middle of a newest-first list.
    const order = new Map(this._ledger.map((e, i) => [e.id, i]));
    const sorted = [...rows].sort((a, b) =>
      (b.startTime - a.startTime) || ((order.get(b.id) ?? 0) - (order.get(a.id) ?? 0)));
    const offset = Math.max(0, q.offset ?? 0);
    const limit = Math.max(1, Math.min(q.limit ?? 200, 2000));
    return { entries: sorted.slice(offset, offset + limit), total };
  }

  // ── The ledger: persistence ───────────────────────────────────────
  //
  // One Storage key per calendar day holds that day's entries. Appending a
  // call rewrites only today; a day aging out of the retention window is a
  // single delete. Message bodies are separate keys, written once and never
  // rewritten, so the hot path never re-serializes prompt text.

  private scheduleLedgerSave(): void {
    if (this.ledgerSaveTimer || !this.storageId) return;
    this.ledgerSaveTimer = this.setTimer(() => {
      this.ledgerSaveTimer = undefined;
      this.saveLedger().catch(err => log.warn('Failed to persist LLM ledger:', err));
    }, LLMObject.LEDGER_SAVE_DEBOUNCE_MS);
  }

  private async writeText(id: string, text: { inputMessages: string; outputContent: string }): Promise<void> {
    if (!this.storageId) return;
    try {
      await this.request(
        msg.request(this.id, this.storageId, 'set', { key: LLMObject.LEDGER_TEXT_PREFIX + id, value: text })
      );
    } catch (err) {
      log.warn(`Failed to persist ledger text ${id}:`, err);
    }
  }

  private async deleteText(id: string): Promise<void> {
    if (!this.storageId) return;
    try {
      await this.request(
        msg.request(this.id, this.storageId, 'delete', { key: LLMObject.LEDGER_TEXT_PREFIX + id })
      );
    } catch { /* already gone */ }
  }

  private async readText(id: string): Promise<{ inputMessages: string; outputContent: string } | null> {
    if (!this.storageId) return null;
    try {
      const v = await this.request<unknown>(
        msg.request(this.id, this.storageId, 'get', { key: LLMObject.LEDGER_TEXT_PREFIX + id })
      );
      return v && typeof v === 'object' ? v as { inputMessages: string; outputContent: string } : null;
    } catch {
      return null;
    }
  }

  /** Rewrite every day chunk that changed, and the day index alongside. */
  private async saveLedger(final = false): Promise<void> {
    if (!this.storageId || this.dirtyDays.size === 0) return;
    const storageId = this.storageId;
    // The final flush runs in onStop, where no reply can come back: post the
    // writes as events (Storage handles them by method all the same).
    const write = async (method: 'set' | 'delete', payload: Record<string, unknown>): Promise<void> => {
      if (final) this.send(event(this.id, storageId, method, payload));
      else await this.request(msg.request(this.id, storageId, method, payload));
    };
    const days = Array.from(this.dirtyDays);
    this.dirtyDays.clear();

    // Group the closed entries by day. Active ones are deliberately excluded:
    // a call in flight when the process dies did not happen as far as any
    // later boot can tell, and persisting it would strand an entry that can
    // never leave `active`.
    const byDay = new Map<string, LLMLedgerEntry[]>();
    for (const e of this._ledger) {
      if (e.status === 'active') continue;
      const day = LLMObject.dayKey(e.startTime);
      let bucket = byDay.get(day);
      if (!bucket) { bucket = []; byDay.set(day, bucket); }
      // Strip the text: it lives under its own key, and keeping it out of
      // the day chunk is what lets a rollup load seven days cheaply.
      const { inputMessages: _i, outputContent: _o, ...meta } = e;
      bucket.push(meta as LLMLedgerEntry);
    }

    try {
      for (const day of days) {
        const entries = byDay.get(day);
        const key = LLMObject.LEDGER_DAY_PREFIX + day;
        if (!entries || entries.length === 0) {
          await write('delete', { key });
        } else {
          await write('set', { key, value: entries });
        }
      }
      await write('set', {
        key: LLMObject.LEDGER_INDEX_KEY,
        value: Array.from(byDay.keys()).sort(),
      });
    } catch (err) {
      // Stay dirty so the next call retries rather than losing the record.
      for (const day of days) this.dirtyDays.add(day);
      throw err;
    }
  }

  private async loadLedger(): Promise<void> {
    if (!this.storageId) return;
    try {
      const index = await this.request<unknown>(
        msg.request(this.id, this.storageId, 'get', { key: LLMObject.LEDGER_INDEX_KEY })
      );
      if (!Array.isArray(index)) return;
      const loaded: LLMLedgerEntry[] = [];
      for (const day of (index as string[]).slice().sort()) {
        const chunk = await this.request<unknown>(
          msg.request(this.id, this.storageId, 'get', { key: LLMObject.LEDGER_DAY_PREFIX + day })
        );
        if (Array.isArray(chunk)) loaded.push(...(chunk as LLMLedgerEntry[]));
      }
      loaded.sort((a, b) => a.startTime - b.startTime);
      for (const e of loaded) {
        if (!e || typeof e.id !== 'string') continue;
        // Belt and braces: nothing should have been stored active, but a
        // stranded active entry would never age out of the Active tab.
        if (e.status === 'active') e.status = 'error';
        this._ledger.push(e);
        this._byId.set(e.id, e);
      }
      // Policy may have tightened, or the process may have been down for
      // longer than the window, so prune against today's clock on the way in.
      const before = this._ledger.length;
      this.enforceRetention();
      const stats = this.rollupStats();
      log.info(
        `Restored ${this._ledger.length} ledger entries` +
        `${before !== this._ledger.length ? ` (${before - this._ledger.length} aged out)` : ''}` +
        `, $${stats.totalCostUsd.toFixed(4)} over the retained window`
      );
      if (this.dirtyDays.size > 0) this.scheduleLedgerSave();
    } catch (err) {
      log.warn('Failed to restore LLM ledger:', err);
    }
  }

  /** Drop every entry, every body, and every day chunk. */
  private async clearLedger(): Promise<void> {
    const ids = this._ledger.filter(e => e.status !== 'active').map(e => e.id);
    const days = new Set(this._ledger.map(e => LLMObject.dayKey(e.startTime)));
    const active = this._ledger.filter(e => e.status === 'active');

    this._ledger = active;
    this._byId = new Map(active.map(e => [e.id, e]));
    this.dirtyDays.clear();

    if (!this.storageId) return;
    for (const day of days) {
      try {
        await this.request(msg.request(this.id, this.storageId, 'delete', {
          key: LLMObject.LEDGER_DAY_PREFIX + day,
        }));
      } catch { /* already gone */ }
    }
    for (const id of ids) await this.deleteText(id);
    try {
      await this.request(msg.request(this.id, this.storageId, 'set', {
        key: LLMObject.LEDGER_INDEX_KEY, value: [],
      }));
    } catch { /* best effort */ }
    log.info('Ledger cleared');
  }

  /**
   * Re-price recorded calls against the current price list. Entries whose
   * cost came from the provider are left alone — a billed charge is not ours
   * to recompute. Everything else is re-derived from the token counts the
   * entry already carries, which is what makes setting a price for a model
   * that was unpriced at the time worth anything.
   */
  private repriceLedger(): { repriced: number; nowPriced: number } {
    let repriced = 0;
    let nowPriced = 0;
    for (const e of this._ledger) {
      if (e.status !== 'complete') continue;
      // Only a priced-and-not-estimated entry is a real provider charge;
      // an unpriced one carries costEstimated undefined and must be re-tried.
      if (e.costUsd !== undefined && e.costEstimated === false) continue;
      if (!e.usage) continue;
      const next = estimateCostUsd(e.provider, e.model, e.usage);
      if (next === e.costUsd) continue;
      if (e.costUsd === undefined && next !== undefined) nowPriced++;
      e.costUsd = next;
      e.costEstimated = next === undefined ? undefined : true;
      repriced++;
      this.dirtyDays.add(LLMObject.dayKey(e.startTime));
    }
    if (repriced > 0) this.scheduleLedgerSave();
    return { repriced, nowPriced };
  }

  /** Forget every retained prompt/completion, keeping the cost records. */
  private async dropAllText(): Promise<void> {
    for (const e of this._ledger) {
      if (!e.hasText) continue;
      e.hasText = false;
      e.inputMessages = undefined;
      e.outputContent = undefined;
      this.dirtyDays.add(LLMObject.dayKey(e.startTime));
      await this.deleteText(e.id);
    }
  }

  private async loadRetention(): Promise<void> {
    if (!this.storageId) return;
    try {
      const stored = await this.request<unknown>(
        msg.request(this.id, this.storageId, 'get', { key: LLMObject.RETENTION_STORAGE_KEY })
      );
      if (stored && typeof stored === 'object') {
        this._retention = { ...this._retention, ...(stored as Partial<LLMLedgerRetention>) };
      }
    } catch (err) {
      log.warn('Failed to restore ledger retention policy:', err);
    }
  }

  private async saveRetention(): Promise<void> {
    if (!this.storageId) return;
    await this.request(msg.request(this.id, this.storageId, 'set', {
      key: LLMObject.RETENTION_STORAGE_KEY, value: this._retention,
    }));
  }

  private async loadPricing(): Promise<void> {
    if (!this.storageId) return;
    try {
      const stored = await this.request<unknown>(
        msg.request(this.id, this.storageId, 'get', { key: LLMObject.PRICING_STORAGE_KEY })
      );
      if (Array.isArray(stored)) {
        loadPricingOverrides(stored as Array<{ key: string; pricing: ModelPricing }>);
      }
    } catch (err) {
      log.warn('Failed to restore LLM pricing overrides:', err);
    }
  }

  private async savePricing(): Promise<void> {
    if (!this.storageId) return;
    await this.request(
      msg.request(this.id, this.storageId, 'set', {
        key: LLMObject.PRICING_STORAGE_KEY,
        value: listPricingOverrides(),
      })
    );
  }

  /**
   * Get a provider by name or the default.
   */
  private getProvider(name?: string): LLMProvider | undefined {
    if (name) {
      return this.providers.get(name);
    }
    if (this.defaultProvider) {
      return this.providers.get(this.defaultProvider);
    }
    // Return first available
    return this.providers.values().next().value;
  }

  /** First registered provider that can serve the given speech direction. */
  private findSpeechProvider(direction: 'transcribe' | 'synthesize'): LLMProvider | undefined {
    for (const provider of this.providers.values()) {
      const support = provider.supportsSpeech?.();
      if (direction === 'transcribe' && provider.transcribe && support?.transcribe) return provider;
      if (direction === 'synthesize' && provider.synthesize && support?.synthesize) return provider;
    }
    return undefined;
  }

  /**
   * Transcribe audio via the named provider, or the first willing provider
   * when unnamed. Auto-selection falls through failed candidates so a flaky
   * provider degrades to the next one.
   */
  private async transcribeAudio(
    audio: { base64: string; mimeType: string },
    providerName?: string,
    model?: string,
    language?: string,
  ): Promise<{ text: string; provider: string }> {
    const opts = { ...(model ? { model } : {}), ...(language ? { language } : {}) };
    if (providerName) {
      const provider = this.providers.get(providerName);
      require(provider !== undefined, `Provider '${providerName}' not registered`);
      require(provider!.transcribe !== undefined, `Provider '${providerName}' has no transcription API`);
      const { text } = await provider!.transcribe!(audio, opts);
      return { text, provider: provider!.name };
    }

    const candidates = [...this.providers.values()]
      .filter(p => p.transcribe && p.supportsSpeech?.().transcribe);
    if (candidates.length === 0) {
      throw new Error('No registered provider supports transcription. Configure OpenAI or Gemini.');
    }
    const failures: string[] = [];
    for (const provider of candidates) {
      try {
        const start = Date.now();
        const { text } = await provider.transcribe!(audio, opts);
        log.info(`← ${provider.name} transcribe | ${Date.now() - start}ms`);
        return { text, provider: provider.name };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failures.push(`${provider.name}: ${msg.slice(0, 200)}`);
      }
    }
    throw new Error(`All transcription providers failed. ${failures.join(' | ')}`);
  }

  /** Synthesize speech via the named provider or the first willing one. */
  private async synthesizeSpeech(
    text: string,
    providerName?: string,
    model?: string,
    voice?: string,
  ): Promise<{ base64: string; mimeType: string; provider: string }> {
    const opts = { ...(model ? { model } : {}), ...(voice ? { voice } : {}) };
    if (providerName) {
      const provider = this.providers.get(providerName);
      require(provider !== undefined, `Provider '${providerName}' not registered`);
      require(provider!.synthesize !== undefined, `Provider '${providerName}' has no speech synthesis API`);
      const result = await provider!.synthesize!(text, opts);
      return { ...result, provider: provider!.name };
    }

    const candidates = [...this.providers.values()]
      .filter(p => p.synthesize && p.supportsSpeech?.().synthesize);
    if (candidates.length === 0) {
      throw new Error('No registered provider supports speech synthesis. Configure OpenAI.');
    }
    const failures: string[] = [];
    for (const provider of candidates) {
      try {
        const start = Date.now();
        const result = await provider.synthesize!(text, opts);
        log.info(`← ${provider.name} synthesize | ${text.length} chars | ${Date.now() - start}ms`);
        return { ...result, provider: provider.name };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failures.push(`${provider.name}: ${msg.slice(0, 200)}`);
      }
    }
    throw new Error(`All speech synthesis providers failed. ${failures.join(' | ')}`);
  }

  // ── Tier capabilities ─────────────────────────────────────────────

  /** Cached listModels results per provider, for capability lookups. */
  private modelListCache: Map<string, ModelInfo[]> = new Map();
  /** In-flight listModels fetches (dedupes concurrent callers). */
  private modelListFetches: Map<string, Promise<ModelInfo[]>> = new Map();

  /**
   * A provider's model list, cached for the session. `refresh` forces a
   * live re-fetch (used by the Settings-driven listProviderModels path so
   * newly-available models still show up).
   */
  private async getProviderModels(providerName: string, opts: { refresh?: boolean } = {}): Promise<ModelInfo[]> {
    if (!opts.refresh) {
      const cached = this.modelListCache.get(providerName);
      if (cached) return cached;
    }
    const provider = this.providers.get(providerName);
    if (!provider) return [];
    let inFlight = this.modelListFetches.get(providerName);
    if (!inFlight) {
      inFlight = provider.listModels()
        .then(models => {
          if (models.length > 0) this.modelListCache.set(providerName, models);
          return models;
        })
        .catch(() => [] as ModelInfo[])
        .finally(() => { this.modelListFetches.delete(providerName); });
      this.modelListFetches.set(providerName, inFlight);
    }
    return inFlight;
  }

  /**
   * The first model that can accept image input, searched in tier order
   * (smart → balanced → fast) and then the configured vision fallback.
   * `vision: null` (unknown) counts as capable, matching AgentAbject's
   * image-step routing. Returns null when every configured model is
   * text-only — callers should then skip screenshot-based verification
   * and say so instead of shipping images that get stripped to text notes.
   */
  async getVisionModel(): Promise<{ tier: string; provider: string; model: string | null; vision: boolean | null } | null> {
    const caps = await this.describeTiers();
    for (const tier of ['smart', 'balanced', 'fast'] as const) {
      const c = caps[tier];
      if (c && c.vision !== false) return { tier, provider: c.provider, model: c.model, vision: c.vision };
    }
    const fb = caps.visionFallback;
    if (fb && fb.vision !== false) {
      return { tier: 'visionFallback', provider: fb.provider, model: fb.model, vision: fb.vision };
    }
    return null;
  }

  /**
   * Describe the effective model behind each tier with its capabilities.
   * Mirrors resolveProviderAndModel's routing (tier config first, default
   * provider as fallback) so agents see exactly what a tiered call will hit.
   */
  async describeTiers(): Promise<TierCapabilities> {
    const out = {} as TierCapabilities;

    // The optional vision substitute, only when its provider is registered
    out.visionFallback = null;
    if (this.visionFallback && this.providers.get(this.visionFallback.provider)) {
      const { provider, model } = this.visionFallback;
      out.visionFallback = {
        provider,
        model,
        vision: await this.lookupVision(provider, model),
        contextWindow: await this.lookupContextWindow(provider, model),
      };
    }

    for (const tier of ['smart', 'balanced', 'fast', 'code'] as ModelTier[]) {
      let providerName: string | undefined;
      let model: string | undefined;
      let effort: EffortLevel | undefined;

      // Mirror resolveProviderAndModel: an unrouted code tier rides smart.
      const config = this.tierRouting[tier] ?? (tier === 'code' ? this.tierRouting.smart : undefined);
      const configured = config ? this.providers.get(config.provider) : undefined;
      if (config && configured) {
        providerName = config.provider;
        model = config.model === LATEST_MODEL ? this.latestModel(configured, tier).model : config.model;
        effort = config.effort;
      } else {
        const provider = this.getProvider();
        if (provider) {
          providerName = provider.name;
          model = this.latestModel(provider, tier).model;
        }
      }

      if (!providerName) {
        out[tier] = null;
        continue;
      }
      const tierProvider = this.providers.get(providerName);
      out[tier] = {
        provider: providerName,
        model: model ?? null,
        vision: model ? await this.lookupVision(providerName, model) : null,
        contextWindow: model ? await this.lookupContextWindow(providerName, model) : null,
        ...(effort ? { effort } : {}),
        supportedEfforts: model && tierProvider?.supportedEfforts ? tierProvider.supportedEfforts(model) : [],
      };
    }
    out.decision = this.describeDecisionRoute();
    return out;
  }

  /** Vision capability of one provider model; null = unknown. */
  private async lookupVision(providerName: string, model: string): Promise<boolean | null> {
    const models = await this.getProviderModels(providerName);
    const live = models.find(mi => mi.id === model);
    if (live?.vision !== undefined) return live.vision;
    // Fall back to the provider's static catalog (covers models the live
    // list missed, and providers whose live fetch failed)
    const catalog = this.providers.get(providerName)?.describe().models ?? [];
    return catalog.find(mi => mi.id === model)?.vision ?? null;
  }

  /** The window and conversation budget of a tier's model, or of a named provider and model. */
  private async contextBudget(tier: ModelTier | undefined, provider?: string, model?: string): Promise<{ tier?: ModelTier; provider: string | null; model: string | null; windowTokens: number | null; soft: number; hard: number }> {
    let route: { provider: string | null; model: string | null; windowTokens: number | null };
    if (provider && model) {
      route = { provider, model, windowTokens: this.providers.has(provider) ? await this.lookupContextWindow(provider, model) : null };
    } else {
      const cap = (await this.describeTiers())[tier!];
      route = { provider: cap?.provider ?? null, model: cap?.model ?? null, windowTokens: cap?.contextWindow ?? null };
    }
    return { ...(tier ? { tier } : {}), ...route, ...conversationBudget(route.windowTokens) };
  }

  /**
   * Same live-then-catalog resolution as lookupVision, for the token window,
   * then the public model catalog for a hosted model its provider does not
   * describe. A local runtime (Ollama) reports its own configured window and
   * never takes a hosted model's.
   */
  private async lookupContextWindow(providerName: string, model: string): Promise<number | null> {
    const models = await this.getProviderModels(providerName);
    const live = models.find(mi => mi.id === model);
    if (live?.contextWindow !== undefined) return live.contextWindow;
    const catalog = this.providers.get(providerName)?.describe().models ?? [];
    const listed = catalog.find(mi => mi.id === model)?.contextWindow;
    if (listed !== undefined) return listed;
    if (providerName === 'ollama') return null;
    return publicContextWindow(model).catch(() => null);
  }

  private resolveProviderAndModel(
    providerName?: string,
    tier?: ModelTier,
  ): ResolvedRoute {
    // Explicit provider name takes priority (backward compat)
    if (providerName) {
      const provider = this.providers.get(providerName);
      require(provider !== undefined, `Provider '${providerName}' not registered`);
      return { provider: provider! };
    }

    // Tier routing: look up per-tier provider+model(+effort). The code tier
    // falls back to the smart tier's routing when unconfigured — code
    // generation wants the strongest model, and smart is where users put it.
    const effectiveTier = tier === 'code' && !this.tierRouting.code ? 'smart' : tier;
    if (effectiveTier && this.tierRouting[effectiveTier]) {
      const config = this.tierRouting[effectiveTier]!;
      const provider = this.providers.get(config.provider);
      if (provider) {
        if (config.model !== LATEST_MODEL) return { provider, modelOverride: config.model, effortOverride: config.effort };
        const latest = this.latestModel(provider, effectiveTier);
        return { provider, modelOverride: latest.model, effortOverride: config.effort, ...(latest.pinned ? { pinnedFallback: latest.pinned } : {}) };
      }
      log.warn(`Tier '${effectiveTier}' routes to provider '${config.provider}' which is not registered, falling back to default`);
    }

    // Fall back to the default provider, on its recommended model for the
    // tier (out of the box, before anything is configured).
    const provider = this.getProvider();
    require(provider !== undefined, 'No LLM provider available');
    if (!tier || !hasTierRules(provider!.describe(), tier)) return { provider: provider! };
    const latest = this.latestModel(provider!, tier);
    return { provider: provider!, modelOverride: latest.model, ...(latest.pinned ? { pinnedFallback: latest.pinned } : {}) };
  }

  /**
   * The recommended model for a tier on a provider, from its cached live
   * catalog (tier-resolver.ts). Until the catalog arrives it is the pinned
   * default; asking starts the fetch, so the next call sees the live answer.
   * `pinned` is the provider's own default when the recommendation differs
   * from it, to try next if the recommended model fails.
   */
  private latestModel(provider: LLMProvider, tier: ModelTier): { model: string | undefined; pinned?: string } {
    const desc = provider.describe();
    const catalog = this.modelListCache.get(provider.name);
    if (!catalog && hasTierRules(desc, tier)) void this.getProviderModels(provider.name);
    const resolved = resolveTier(desc, catalog ?? desc.models, tier);
    const pinned = desc.defaultTierModels[tier] || desc.defaultTierModels.smart;
    return { model: resolved.model || undefined, ...(resolved.source !== 'pinned' && pinned && pinned !== resolved.model ? { pinned } : {}) };
  }

  /**
   * Merge tier-routing overrides into a request's options: the configured
   * model always applies; the configured effort applies unless the caller
   * passed an explicit effort of its own.
   */
  private applyRouting(
    options: LLMCompletionOptions | undefined,
    modelOverride?: string,
    effortOverride?: EffortLevel,
  ): LLMCompletionOptions | undefined {
    if (!modelOverride && !effortOverride) return options;
    return {
      ...options,
      ...(modelOverride ? { model: modelOverride } : {}),
      ...(effortOverride && !options?.effort ? { effort: effortOverride } : {}),
    };
  }

  // ── Prompt-cache keepalive ────────────────────────────────────────────
  // The client-side defense against agentic cache eviction: an agent's loop
  // is think → act → wait, and the wait routinely outlives the provider's
  // cache TTL, so the follow-up pays full prefill price again. During the
  // pause we re-read the exact prefix on a timer (τ* under the TTL), each
  // read refreshing the entry at ~0.1× input price. The policy is bounded on
  // every axis: ping only while economically alive (idle < I_max), never
  // past the ping budget, never after the entry went cold, and a circuit
  // breaker latches the whole feature off if ping volume ever exceeds what
  // the registry could legitimately produce.

  /**
   * Concatenative identity serialization: provider + model + each message.
   * Built so that a conversation extended by new turns serializes to a
   * string that startsWith() its previous serialization — that property is
   * what detects "this request grew out of that tracked prefix". Image and
   * document parts contribute a length+head fingerprint instead of their
   * full base64 payload.
   */
  private serializeForCacheIdentity(providerName: string, model: string, messages: LLMMessage[]): string {
    let out = providerName + '\u0000' + model + '\u0000';
    for (const m of messages) {
      out += m.role + '\u0001';
      if (typeof m.content === 'string') {
        out += m.content;
      } else {
        for (const part of m.content) {
          if (part.type === 'text') out += 't:' + part.text;
          else out += part.type[0] + ':' + part.data.length + ':' + part.data.slice(0, 64);
        }
      }
      out += '\u0002';
    }
    return out;
  }

  /** FNV-1a hash of the identity string — a log label, not the identity. */
  private static contentHash(s: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  /**
   * Derive the runtime policy from a provider's cache economics, or
   * undefined when the numbers make keepalive meaningless (TTL inside the
   * safety margin, or re-prefill no dearer than a cached read).
   */
  private static warmPolicyFrom(profile: CacheProfile): WarmPolicy | undefined {
    if (!(profile.ttlSeconds > LLMObject.WARM_TTL_MARGIN_S)) return undefined;
    if (!(profile.readRatio > 0) || !(profile.writeRatio > 0)) return undefined;
    const costRatio = profile.writeRatio / profile.readRatio - 1;
    if (!(costRatio > 0)) return undefined;
    const tauMs = (profile.ttlSeconds - LLMObject.WARM_TTL_MARGIN_S) * 1000;
    return {
      ttlMs: profile.ttlSeconds * 1000,
      tauMs,
      iMaxMs: tauMs * costRatio,
      maxPings: Math.ceil(costRatio),
      minPrefixTokens: Math.max(1, profile.minPrefixTokens),
    };
  }

  /**
   * Record a completed real request in the warm registry. Exact match →
   * refresh; a tracked prefix this request extends → superseded (keeping the
   * longer prefix warm refreshes the shorter one's blocks anyway); otherwise
   * a new entry, LRU-bounded. Never throws — warmth is an optimization and
   * must not break the request path.
   */
  private trackCacheWarmth(
    providerName: string | undefined,
    options: LLMCompletionOptions | undefined,
    messages: LLMMessage[],
    usage: { inputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number } | undefined,
  ): void {
    if (!this.cacheKeepaliveEnabled || this.cacheKeepaliveTripped || this._paused) return;
    // The registry holds the prompt itself, so a private call never enters it.
    if (this.inPrivateCall()) return;
    try {
      const { provider, modelOverride, effortOverride } = this.resolveProviderAndModel(providerName, options?.tier);
      const effectiveOptions = this.applyRouting(options, modelOverride, effortOverride);
      const model = this.modelFor(provider, effectiveOptions);
      const profile = provider.cacheProfile?.(model);
      if (!profile) return;
      const policy = LLMObject.warmPolicyFrom(profile);
      if (!policy) return;

      // Prefix size = the whole prompt, cached portions included. Without
      // usage we can't verify the caching floor, so we don't arm.
      const prefixTokens = usage
        ? usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
        : 0;
      if (prefixTokens < policy.minPrefixTokens) return;

      const now = Date.now();
      const serialized = this.serializeForCacheIdentity(provider.name, model, messages);
      let entry = this.warmEntries.find(e => e.serialized === serialized);
      if (!entry) {
        const grewFrom = this.warmEntries.find(e => serialized.startsWith(e.serialized));
        if (grewFrom) this.dropWarmEntry(grewFrom, 'superseded by longer prefix', true);
        entry = {
          id: LLMObject.contentHash(serialized),
          providerName: provider.name,
          model,
          messages,
          serialized,
          cacheKey: options?.cacheKey,
          prefixTokens,
          lastUsedAt: now,
          lastWarmAt: now,
          pingsRemaining: policy.maxPings,
          consecutiveFailures: 0,
          pingInFlight: false,
          policy,
        };
        this.warmEntries.push(entry);
        while (this.warmEntries.length > LLMObject.WARM_MAX_ENTRIES) {
          const oldest = this.warmEntries.reduce((a, b) => (a.lastUsedAt <= b.lastUsedAt ? a : b));
          this.dropWarmEntry(oldest, 'evicted (registry full)');
        }
        log.info(`cache-warm: tracking ${entry.id} (${provider.name}/${model}, ${prefixTokens} tok, ping every ${Math.round(policy.tauMs / 1000)}s, horizon ${Math.round(policy.iMaxMs / 60000)}min)`);
      } else {
        // A real request restarts the economics: fresh use clock, fresh
        // ping budget. (Pings never take this path.)
        entry.lastUsedAt = now;
        entry.lastWarmAt = now;
        entry.pingsRemaining = policy.maxPings;
        entry.consecutiveFailures = 0;
        entry.prefixTokens = prefixTokens;
        if (options?.cacheKey) entry.cacheKey = options.cacheKey;
      }
      this.scheduleWarmPing(entry);
      this.checkInvariants();
    } catch (err) {
      log.warn(`cache-warm: tracking failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * (Re)schedule an entry's single pending timer for lastWarmAt + τ*. There
   * is deliberately no setInterval anywhere in this machinery: one timer per
   * entry, and the next is set only after the previous ping settles, so a
   * hung ping cannot pile up successors.
   */
  private scheduleWarmPing(entry: WarmEntry): void {
    if (entry.timer !== undefined) this.cancelTimer(entry.timer);
    const delay = Math.max(entry.lastWarmAt + entry.policy.tauMs - Date.now(), 1000);
    entry.timer = this.setTimer(() => {
      entry.timer = undefined;
      void this.warmPingTick(entry);
    }, delay);
    // Node returns a Timeout (unref keeps us from holding the process open);
    // browser returns a number, where the optional call is a no-op.
    (entry.timer as unknown as { unref?: () => void }).unref?.();
  }

  /**
   * One timer firing for one entry: decide drop / skip / ping. Every path
   * out of here either drops the entry or leaves exactly one timer pending.
   */
  private async warmPingTick(entry: WarmEntry): Promise<void> {
    if (!this.warmEntries.includes(entry)) return;
    if (!this.cacheKeepaliveEnabled || this.cacheKeepaliveTripped || this._paused) {
      this.dropWarmEntry(entry, 'keepalive off');
      return;
    }

    const now = Date.now();
    const sinceWarm = now - entry.lastWarmAt;
    const sinceUse = now - entry.lastUsedAt;
    // Clock anomalies drop the entry rather than pinging "to be safe" — the
    // failure mode of dropping is a re-prefill, the failure mode of trusting
    // a broken clock is unbounded spend.
    if (!Number.isFinite(sinceWarm) || !Number.isFinite(sinceUse) || sinceWarm < 0 || sinceUse < 0) {
      this.dropWarmEntry(entry, 'clock anomaly');
      return;
    }
    // Past the TTL the provider has evicted the entry; a "keepalive" now
    // would be a full-price speculative re-prefill. Never ping a cold entry.
    if (sinceWarm >= entry.policy.ttlMs) {
      this.dropWarmEntry(entry, 'went cold (TTL elapsed since last refresh)');
      return;
    }
    // Past break-even, warmth costs more than the re-prefill it prevents.
    if (sinceUse >= entry.policy.iMaxMs) {
      this.dropWarmEntry(entry, 'past break-even horizon');
      return;
    }
    if (entry.pingsRemaining <= 0) {
      this.dropWarmEntry(entry, 'ping budget exhausted');
      return;
    }
    // Real traffic refreshed the entry after this timer was set — the cache
    // is being kept warm for free. Just reschedule.
    if (sinceWarm < entry.policy.tauMs) {
      this.scheduleWarmPing(entry);
      return;
    }
    const provider = this.providers.get(entry.providerName);
    if (!provider) {
      this.dropWarmEntry(entry, 'provider no longer registered');
      return;
    }
    if (!this.recordWarmPingForBreaker()) return;

    entry.pingInFlight = true;
    entry.pingsRemaining--;
    this._warmStats.pings++;
    const pingNo = entry.policy.maxPings - entry.pingsRemaining;
    log.info(`cache-warm: ping ${entry.id} (${entry.providerName}/${entry.model}, ${entry.prefixTokens} tok, ping ${pingNo}/${entry.policy.maxPings}, ${Math.round((entry.policy.iMaxMs - sinceUse) / 60000)}min to break-even)`);
    let failed = false;
    try {
      const result = await this.meteredComplete(provider,entry.messages, {
        model: entry.model,
        maxTokens: LLMObject.WARM_PING_MAX_TOKENS,
        effort: 'none',
        ...(entry.cacheKey ? { cacheKey: entry.cacheKey } : {}),
      });
      // Success refreshes the TTL clock ONLY — lastUsedAt is real traffic's.
      entry.lastWarmAt = Date.now();
      entry.consecutiveFailures = 0;
      if (result.usage) {
        this._warmStats.pingInputTokens += result.usage.inputTokens + (result.usage.cacheReadTokens ?? 0) + (result.usage.cacheWriteTokens ?? 0);
        this._warmStats.pingOutputTokens += result.usage.outputTokens;
      }
    } catch (err) {
      failed = true;
      entry.consecutiveFailures++;
      this._warmStats.pingFailures++;
      log.warn(`cache-warm: ping ${entry.id} failed (${entry.consecutiveFailures}/${LLMObject.WARM_MAX_PING_FAILURES}): ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      entry.pingInFlight = false;
    }
    if (failed && entry.consecutiveFailures >= LLMObject.WARM_MAX_PING_FAILURES) {
      this.dropWarmEntry(entry, 'consecutive ping failures');
      return;
    }
    // A real request may have superseded/released the entry mid-ping.
    if (this.warmEntries.includes(entry)) {
      this.scheduleWarmPing(entry);
      this.checkInvariants();
    }
  }

  private dropWarmEntry(entry: WarmEntry, reason: string, quiet = false): void {
    if (entry.timer !== undefined) {
      this.cancelTimer(entry.timer);
      entry.timer = undefined;
    }
    const idx = this.warmEntries.indexOf(entry);
    if (idx >= 0) {
      this.warmEntries.splice(idx, 1);
      this._warmStats.entriesDropped++;
      if (!quiet) log.info(`cache-warm: dropped ${entry.id} (${reason}; ${this.warmEntries.length} still tracked)`);
    }
  }

  private dropAllWarmEntries(reason: string): void {
    for (const entry of [...this.warmEntries]) this.dropWarmEntry(entry, reason, true);
    if (this._warmStats.pings > 0 || this._warmStats.entriesDropped > 0) {
      log.info(`cache-warm: cleared all entries (${reason})`);
    }
  }

  /**
   * Rolling-hour ping counter. Exceeding the ceiling means a bug this design
   * didn't foresee — latch the feature off and drop everything. Only an
   * explicit configure() resets the latch.
   */
  private recordWarmPingForBreaker(): boolean {
    const now = Date.now();
    this._warmPingTimes.push(now);
    const cutoff = now - 3_600_000;
    while (this._warmPingTimes.length > 0 && this._warmPingTimes[0] < cutoff) this._warmPingTimes.shift();
    if (this._warmPingTimes.length > LLMObject.WARM_MAX_PINGS_PER_HOUR) {
      this.cacheKeepaliveTripped = true;
      log.error(`cache-warm: CIRCUIT BREAKER TRIPPED — ${this._warmPingTimes.length} pings in the last hour (ceiling ${LLMObject.WARM_MAX_PINGS_PER_HOUR}). Keepalive disabled until reconfigured.`);
      this.dropAllWarmEntries('circuit breaker tripped');
      return false;
    }
    return true;
  }

  protected override checkInvariants(): void {
    super.checkInvariants();
    invariant(this.warmEntries.length <= LLMObject.WARM_MAX_ENTRIES, `warm registry bounded (${this.warmEntries.length})`);
    for (const e of this.warmEntries) {
      invariant(e.pingsRemaining >= 0, 'warm entry ping budget never negative');
      invariant(e.timer !== undefined || e.pingInFlight, 'warm entry always has a pending timer or a ping in flight');
      invariant(e.policy.tauMs > 0 && e.policy.ttlMs > e.policy.tauMs, 'warm policy: 0 < τ* < TTL');
    }
    invariant(
      this.callerWorkspaceRegistry.size <= LLMObject.USAGE_CACHE_MAX_CALLERS,
      `caller workspace cache bounded (${this.callerWorkspaceRegistry.size})`,
    );
    for (const registryId of this.goalManagerByRegistry.keys()) {
      invariant(
        this.subscribedUsageRegistries.has(registryId),
        `cached GoalManager registry ${registryId} must be subscribed`,
      );
    }
  }

  protected override async onStop(): Promise<void> {
    this.usageCacheStopped = true;
    const subscribedRegistries = [...this.subscribedUsageRegistries];
    this.cachedWorkspaceManagerId = undefined;
    this.callerWorkspaceRegistry.clear();
    this.goalManagerByRegistry.clear();
    this.subscribedUsageRegistries.clear();
    this.usageRegistrySubscribeInFlight.clear();
    this.registryEventGen.clear();
    if (subscribedRegistries.length > 0) {
      await Promise.allSettled(
        subscribedRegistries.map(registryId =>
          this.request(msg.request(this.id, registryId, 'unsubscribe', {}), 2000).catch(() => {}),
        ),
      );
    }
    this.dropAllWarmEntries('stopping');
    // Warm CLI sessions are live child processes holding pseudo-terminals;
    // without this they outlive the runtime that spawned them.
    await this.shutdownCliProviders();
    if (this.ledgerSaveTimer) {
      this.cancelTimer(this.ledgerSaveTimer);
      this.ledgerSaveTimer = undefined;
    }
    // Flush rather than losing up to a debounce window of recorded calls.
    try { await this.saveLedger(true); } catch (err) { log.warn('Failed to flush LLM ledger on stop:', err); }
    await super.onStop();
  }

  /**
   * Shut down any registered provider that holds warm CLI sessions.
   *
   * Structural rather than by-name: a provider opts in by exposing
   * `shutdown()`, so a new CLI-backed provider is cleaned up without
   * touching this method.
   */
  private async shutdownCliProviders(): Promise<void> {
    const shutdowns: Array<Promise<void>> = [];
    for (const provider of this.providers.values()) {
      const disposable = provider as { shutdown?: () => Promise<void> };
      if (typeof disposable.shutdown !== 'function') continue;
      shutdowns.push(
        // One provider failing to close must not strand the others.
        disposable.shutdown().catch(err =>
          log.warn(`Failed to shut down provider '${provider.name}':`, err)),
      );
    }
    await Promise.all(shutdowns);
  }

  /**
   * Extract code from markdown-formatted response.
   */
  private extractCode(content: string, language: string): string {
    // Look for code blocks
    const codeBlockRegex = new RegExp(
      '```(?:' + language + ')?\\s*\\n([\\s\\S]*?)\\n```',
      'i'
    );
    const match = content.match(codeBlockRegex);

    if (match) {
      return match[1].trim();
    }

    // No code block, return as-is
    return content.trim();
  }

  // LLM usage/tiers/streaming guidance agents consult when adding AI features.
  protected override askTier(): 'smart' | 'balanced' | 'fast' {
    return 'balanced';
  }

  protected override askPrompt(_question: string): string {
    return super.askPrompt(_question) + `\n\n## LLM Usage Guide

### Basic Completion (chat-style)

  const result = await this.call(
    this.dep('LLM'), 'complete',
    {
      messages: [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'Summarize this text: ...' }
      ],
      options: { tier: 'balanced' }
    });
  // result: { content: string, finishReason: 'stop'|'length'|'error',
  //           usage?: { inputTokens: number, outputTokens: number } }

### Code Generation Shorthand

  const code = await this.call(
    this.dep('LLM'), 'generateCode',
    { language: 'typescript', description: 'sort an array of numbers', context: 'optional existing code' });
  // Returns the generated code as a plain string

### Content Analysis Shorthand

  const analysis = await this.call(
    this.dep('LLM'), 'analyze',
    { content: 'some text to analyze', task: 'identify the main themes' });
  // Returns the analysis as a plain string

### Decisions (choice / yes-no / score)

When code needs a judgment rather than text (route this, is this urgent,
how severe), ask \`decide\`: typed questions about one state, answered with
probabilities. It is fast and cheap, and several questions share one call.

  const d = await this.call(this.dep('LLM'), 'decide', {
    state: { ticket: 'Payments failing for 3 days, nobody answers' },
    questions: {
      team: { type: 'choice', instructions: 'Which team should handle \`ticket\`?',
        criteria: { billing: 'Payments, invoices, refunds', technical: 'Bugs, outages', sales: 'Pricing, upgrades' } },
      urgent: { type: 'noul', instructions: 'Does \`ticket\` convey urgency?' },
      frustration: { type: 'score', instructions: 'How frustrated is the customer?',
        criteria: ['Calm', 'Frustrated', 'Very angry'] },
    },
  });
  // d.answers.team        → { choice: 'billing', confidence: 0.97, probabilities: { billing: 0.98, ... } }
  // d.answers.urgent      → { noul: 0.96 }            (probability of yes)
  // d.answers.frustration → { score: 1.3, confidence, legend, probabilities }  (0-based levels)
  // d.emulated: true when a chat model stood in for a decision model; d.calibrated says
  // whether the probabilities are trained to be calibrated. Keep control flow in code:
  // act on high confidence, fall back to your own logic when confidence is low.

IMPORTANT: \`decide\` cannot write text or fill arguments. It picks among the
options you give it (choice: 2-255 options; score: 2-10 levels, lowest first).

### Completion Options

The \`options\` object in \`complete\` accepts:
- tier: 'smart' | 'balanced' | 'fast' | 'code' — model quality tier (default: 'balanced'). 'code' is the code-generation tier; when unrouted it rides the smart tier's routing.
- maxTokens: number — limit response length
- stopSequences: string[] — stop generation at these strings

### Sending Images (vision)

Message content can be an array of parts, mixing text with images:

  { role: 'user', content: [
    { type: 'text', text: 'What is in this screenshot?' },
    { type: 'image', mediaType: 'image/png', data: '<base64>' },
  ]}

Not every configured model can see images. Before sending image content,
check the tier's capability and pick a tier whose vision is not false —
or send text only:

  const tiers = await this.call(this.dep('LLM'), 'describeTiers', {});
  // tiers.smart / tiers.balanced / tiers.fast:
  //   { provider, model, vision } — vision: true | false (text-only) | null (unknown)
  // tiers.visionFallback: optional substitute model for image steps when the
  // tier is text-only (null when not configured). To route a call to it:
  //   await this.call(this.dep('LLM'), 'complete', {
  //     messages, provider: tiers.visionFallback.provider,
  //     options: { tier: 'smart', model: tiers.visionFallback.model },
  //   });

### Per-Tier Routing

Each tier (smart, balanced, fast, code) can route to a different provider and model. The code tier serves code generation; unrouted, it falls back to smart.
This is configured via the Settings UI or the \`setTierRouting\` method:

  await this.call(this.dep('LLM'), 'setTierRouting', {
    tierRouting: {
      smart: { provider: 'anthropic', model: 'claude-opus-4-7' },
      balanced: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
      fast: { provider: 'ollama', model: 'llama3:latest' },
    }
  });

### Provider Management

  const providers = await this.call(this.dep('LLM'), 'listProviders', {});
  // providers: ['anthropic', 'openai', 'ollama', 'openrouter', 'deepseek', 'grok', 'gemini']

  const models = await this.call(this.dep('LLM'), 'listProviderModels', { provider: 'anthropic' });
  // models: [{ id: 'claude-opus-4-7', name: 'Claude Opus 4.7' }, ...]

  await this.call(this.dep('LLM'), 'configure', {
    credentials: {
      anthropic: '...', openai: '...', ollama: 'http://localhost:11434',
      openrouter: '...', deepseek: '...', grok: '...', gemini: '...',
    },
    tierRouting: { smart: { provider: 'anthropic', model: 'claude-opus-4-7' } }
  });
  // Configure all providers and tier routing (all fields optional)

### IMPORTANT
- The interface ID is 'abjects:llm' (NOT 'abjects:llm-object').
- Message roles MUST be 'system', 'user', or 'assistant' — no other values.
- The messages array must contain at least one message.
- generateCode returns only the code string, not a completion result object.
- analyze returns only the analysis string, not a completion result object.`;
  }

  /**
   * Check if any provider is available.
   */
  async isAvailable(): Promise<boolean> {
    for (const provider of this.providers.values()) {
      if (await provider.isAvailable()) {
        return true;
      }
    }
    return false;
  }
}

// Well-known LLM object ID
export const LLM_OBJECT_ID = 'abjects:llm' as AbjectId;
