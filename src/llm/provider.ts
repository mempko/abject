/**
 * LLM provider interface - provider-agnostic abstraction.
 */

import { require } from '../core/contracts.js';
import type { ExecutionProvenance, ProviderExecution, PromptGuidance } from './execution-context.js';

/**
 * A prompt the model refused for length, whatever the provider called it.
 *
 * Providers report this as an ordinary 400 with prose that differs per
 * vendor, which leaves a caller unable to tell "this prompt is too long"
 * (recoverable by compacting and retrying) from "these roles don't
 * alternate" (not recoverable by anything). Classifying it once at the
 * provider boundary is what lets the agent loop recover instead of
 * spending the step.
 */
export class ContextOverflowError extends Error {
  override readonly name = 'ContextOverflowError';
  constructor(message: string, readonly provider: string) {
    // The marker rides in the message because that is the only part that
    // survives the message bus: an error reply carries text, not a class,
    // so a recovering caller in another object has nothing else to match on.
    super(`${CONTEXT_OVERFLOW_MARKER}: ${message}`);
  }
}

/** Stable token identifying a length rejection across the message bus. */
export const CONTEXT_OVERFLOW_MARKER = 'CONTEXT_OVERFLOW';

/**
 * Whether an error — local or relayed as text from another object — is a
 * prompt-length rejection that compacting could fix.
 */
export function isContextOverflowError(err: unknown): boolean {
  if (err instanceof ContextOverflowError) return true;
  const text = err instanceof Error ? err.message : String(err ?? '');
  return text.includes(CONTEXT_OVERFLOW_MARKER) || text.includes('PROMPT_TOO_LONG');
}

/**
 * Whether a provider's error body describes a context-length rejection.
 *
 * Matches the shapes the major vendors actually emit. A false negative
 * only costs the recovery that would have happened anyway; a false
 * positive would spend one compaction on an error compacting cannot fix,
 * so the patterns stay specific to length rather than matching any 400.
 */
export function isContextOverflowMessage(detail: string): boolean {
  return /context[_ -]?length[_ -]?exceeded|maximum context length|prompt is too long|too many tokens|exceeds? the (maximum )?(context|token) limit|input length and `max_tokens` exceed|reduce the length of the messages/i
    .test(detail);
}

function errorDetailText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && 'message' in err && typeof (err as { message: unknown }).message === 'string') {
    return (err as { message: string }).message;
  }
  return String(err ?? '');
}

/**
 * Whether an error describes a provider rejecting an image attachment
 * (oversized, corrupt, unsupported format, or non-vision model) that
 * stripping image parts and replacing them with diagnostic markers can fix.
 */
export function isImageRejectionError(err: unknown): boolean {
  const text = errorDetailText(err);
  if (!text) return false;
  return /could not process image|image[_ -]?(parse[_ -]?error|too[_ -]?large|dimensions? exceed|exceeds? .*maximum|format.*not supported|is (invalid|corrupt|malformed))|invalid[_ -]?image([_ -]?(url|format|data))?|unsupported[_ -]?(image|media[_ -]?type)|does not support (image|images|vision|multimodal)|images? (are|is) not supported|vision (is )?not supported|image.*exceeds? (the )?(max|limit|size)|unable to decode image/i
    .test(text);
}

/**
 * Whether an error describes an invalid message role sequence or unpaired
 * tool call/result history that deterministic message repair can fix.
 */
export function isRoleOrderError(err: unknown): boolean {
  const text = errorDetailText(err);
  if (!text) return false;
  return /roles? must alternate|alternate between ['"]?user['"]? and ['"]?(assistant|model)['"]?|first message must (use|have|be) (the )?['"]?user['"]? role|must start with a ['"]?user['"]? message|consecutive ['"]?(user|assistant|model)['"]? (messages?|turns?)|invalid role (order|sequence)|unexpected role|tool_use.*without.*tool_result|tool_result.*without.*tool_use|unexpected `?(tool_use_id|tool_call_id)`?|must be followed by tool messages|must be a response to a prece+ding message with ['"]?tool_calls['"]?|function response turn.*function call turn/i
    .test(text);
}

export interface TextPart { type: 'text'; text: string; }
export interface ImagePart { type: 'image'; mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string; }
/** A document (e.g. a PDF) sent as base64. `name` is an optional display label. */
export interface DocumentPart { type: 'document'; mediaType: 'application/pdf'; data: string; name?: string; }
/** Extended thinking block with provider signature (or redacted opaque payload). */
export interface ThinkingPart { type: 'thinking'; thinking: string; signature?: string; redacted?: string; }
/** Opaque redacted thinking block returned by thinking-capable providers. */
export interface RedactedThinkingPart { type: 'redacted_thinking'; data: string; }
export type ReasoningPart = ThinkingPart | RedactedThinkingPart;
export type ContentPart = TextPart | ImagePart | DocumentPart;
export type ExtendedContentPart = ContentPart | ReasoningPart;

export function isThinkingPart(part: ExtendedContentPart): part is ReasoningPart {
  return part.type === 'thinking' || part.type === 'redacted_thinking';
}

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ContentPart[];
  /**
   * Captured thinking / redacted_thinking blocks from an assistant turn.
   * Kept alongside `content` so providers without thinking round-trip
   * (OpenAI, Gemini) keep narrowing `ContentPart` safely while Anthropic
   * round-trips thinking blocks and signatures within the same model tier.
   */
  thinking?: ReasoningPart[];
  /**
   * Marks this message as the end of a stable, cacheable prefix.
   *
   * Callers that can separate unchanging text (an agent's own instructions,
   * framework guidance) from per-request text (retrieved knowledge, the
   * current goal) put the stable part first and set this on it. Providers
   * with explicit cache breakpoints (Anthropic) place one here instead of
   * only at the very end, so the stable span is reused across requests that
   * differ in their volatile tail. Providers with automatic prefix caching
   * (OpenAI) ignore the flag and simply benefit from the ordering; providers
   * with no caching ignore it entirely.
   *
   * Only set this on content that is genuinely byte-identical between
   * requests. A prefix that varies pays a cache-write premium and is never
   * read back.
   */
  cacheBreakpoint?: boolean;
}

export type ModelTier = 'smart' | 'balanced' | 'fast' | 'code';

/**
 * Reasoning-effort control for models that support it (newer Claude models).
 * Higher levels spend more tokens on thinking/tool-calls; 'high' is the API
 * default. Providers that don't support effort ignore this.
 */
export type EffortLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface LLMCompletionOptions {
  maxTokens?: number;
  stopSequences?: string[];
  stream?: boolean;
  tier?: ModelTier;
  model?: string;
  /**
   * Override the reasoning effort for this call. When omitted the provider
   * picks a per-tier default. Use a higher level for genuinely hard steps
   * (e.g. multi-file code reasoning) than the tier's routine default.
   */
  effort?: EffortLevel;
  /**
   * Stable identifier that providers may use to improve prompt-cache routing
   * (e.g. OpenAI's `prompt_cache_key`). Set to a per-conversation or per-task
   * string so repeated calls hash to the same server instance. Providers that
   * don't support routed caching (Anthropic, Ollama) ignore this.
   */
  cacheKey?: string;
  /**
   * Ask the provider to constrain decoding to a single JSON object when it
   * supports that natively (Ollama's `format`). Providers without native
   * support ignore it; the caller's prompt still has to ask for JSON, and
   * the caller still parses defensively.
   */
  jsonMode?: boolean;
  /**
   * Fires when the call is no longer wanted (Kill in the LLM monitor).
   * Providers that can stop the request on it do; the LLM object stops
   * waiting either way. Local to this process: never sent anywhere.
   */
  signal?: AbortSignal;
}

export interface ModelInfo {
  id: string;
  name: string;
  /**
   * Whether the model accepts image input through this provider (the
   * transport matters: a CLI provider that can't carry image bytes reports
   * false even for a vision model). Undefined means unknown — treat as
   * "probably works" rather than blocking.
   */
  vision?: boolean;
  /**
   * Reasoning-effort levels this model accepts through this provider, in
   * ascending order. Empty/undefined means the model has no selectable
   * effort (either it doesn't reason, or its reasoning has no level knob) —
   * UIs hide the effort selector for such models.
   */
  efforts?: EffortLevel[];
  /**
   * Total context window in tokens, input and output together. Undefined
   * means unknown — callers fall back to their own fixed budget rather than
   * guessing, because guessing high overflows and guessing low compacts a
   * conversation that had room. A CLI provider that cannot report its
   * backing model's window leaves this undefined even for a model whose
   * window is documented elsewhere.
   */
  contextWindow?: number;
  /**
   * When the provider published the model, in epoch seconds, if its catalog
   * says. Among a model line the newest wins (see tier-resolver.ts).
   */
  created?: number;
  /**
   * List price in USD per million tokens, if the catalog publishes it. Ranks
   * a vendor's model lines into tiers where names say nothing about size.
   */
  pricing?: { inputPerMTok: number; outputPerMTok: number };
}

/**
 * One way to pick a tier's model from a provider's live catalog, so presets
 * and first-run routing follow new releases without a code change. Rules are
 * tried in order; the first that finds a model wins.
 */
export interface TierRule {
  /** Moving ids the provider maintains (a "-latest" alias): the first one present in the catalog wins. */
  aliases?: string[];
  /** RegExp source over model ids: the newest match wins (catalog date, else the version in the id). */
  family?: string;
  /** RegExp source: matching ids are never picked. */
  exclude?: string;
}

/**
 * A provider's catalog rules for every tier. Data, not functions:
 * descriptions cross worker boundaries by structured clone.
 */
export interface TierRules {
  tiers: Partial<Record<ModelTier, TierRule[]>>;
  /**
   * For catalogs that publish one moving alias per model line (OpenRouter's
   * `~vendor/line-latest`): a RegExp source matching those ids, capture
   * group 1 naming the vendor. Each vendor's lines are ranked by price into a
   * tier ladder, and each ladder becomes a preset.
   */
  aliasLadders?: string;
}

/**
 * A provider's prompt-cache economics — the parameters that drive the
 * client-side keepalive policy in LLMObject. In the keepalive-economics
 * framing: `readRatio` is r (cached-read price relative to input price),
 * `writeRatio` is w (what a re-prefill costs after eviction, above 1.0 when
 * the provider charges a cache-write premium), and `ttlSeconds` is T (the
 * documented idle TTL, after which the entry is evicted). From these the
 * warmer derives the economical ping interval τ* = T − margin and the
 * break-even idle horizon I_max = τ*(w/r − 1), past which keeping the
 * prefix warm costs more than the re-prefill it prevents.
 */
export interface CacheProfile {
  /** Documented idle TTL of a cache entry, in seconds. */
  ttlSeconds: number;
  /** Cached-read price as a ratio of the input price (r). */
  readRatio: number;
  /**
   * Cost ratio of re-prefilling after eviction (w) — 1.0 where re-caching
   * is automatic and free, higher where writes carry a premium.
   */
  writeRatio: number;
  /** Smallest prefix the provider will cache, in tokens. */
  minPrefixTokens: number;
}

/**
 * How a provider authenticates: HTTP API key, base URL (Ollama), an
 * external CLI binary that manages its own auth (claude/codex), or
 * nothing at all. Drives the GlobalSettings AI tab — `apiKey` and
 * `url` render a credential input; `cli` renders a binary-detection
 * status row; `none` renders nothing.
 */
export type CredentialMode = 'apiKey' | 'url' | 'cli' | 'none';

/**
 * Self-describing UI metadata for a provider. GlobalSettings reads this
 * via `LLMObject.listProviderDescriptions` and uses it to build the
 * provider dropdown, credential field, default tier models, and the
 * cached model list seed — without hardcoding per-provider knowledge.
 *
 * Each provider returns one of these from `describe()`. The base
 * implementation supplies sane defaults; subclasses override only the
 * fields where they differ.
 */
export interface LLMProviderDescription {
  /** Stable id used in tier routing and storage (e.g. 'anthropic'). */
  id: string;
  /** Human label for the provider dropdown (e.g. 'Anthropic'). */
  label: string;
  /** Storage key suffix (e.g. 'anthropicApiKey' → 'global-settings:anthropicApiKey'). */
  storageSuffix: string;
  /** How the user authenticates with this provider. */
  credentialMode: CredentialMode;
  /** Label for the credential input row when credentialMode is apiKey/url. */
  credentialLabel?: string;
  /** Placeholder for the credential input. */
  credentialPlaceholder?: string;
  /** Where a person creates this provider's API key, for the Settings window's link. */
  credentialUrl?: string;
  /**
   * For `cli` providers: the binary name to detect on PATH and the
   * one-line install hint shown when it isn't found.
   */
  cli?: { binary: string; installHint: string };
  /**
   * Static fallback model list shown in tier dropdowns before any live
   * fetch completes. Live `listModels()` results override this.
   */
  models: ModelInfo[];
  /**
   * Default model id per tier — used when migrating a legacy
   * single-provider config to the new per-tier router, and when no
   * other selection exists. Use empty strings when the provider has no
   * stable defaults (Ollama).
   */
  defaultTierModels: Record<ModelTier, string>;
  /**
   * Declarative migration map for saved tier-routing model ids — `{ from
   * → to }`. Applied once at GlobalSettings init. Useful when an upstream
   * API drops a model name (e.g. codex's `gpt-5` → `auto` under ChatGPT
   * login). A function would be cleaner but descriptions cross worker
   * boundaries via structured clone, which can't transport closures.
   */
  modelMigrations?: Record<string, string>;
  /**
   * What the provider serves. Absent means chat only. A decision-only
   * provider (`chat: false`) stays out of the chat tier rows and presets;
   * `decide: true` offers it in the Decision row (see decision.ts).
   */
  capabilities?: { chat?: boolean; decide?: boolean };
  /** Decision models this provider serves, when `capabilities.decide`. */
  decisionModels?: ModelInfo[];
  /**
   * How to pick each tier's model from the live catalog (tier-resolver.ts).
   * Absent means the provider's `defaultTierModels` are the recommendation.
   */
  tierRules?: TierRules;
}

/** Whether a provider description offers chat completions (the default). */
export function servesChat(desc: Pick<LLMProviderDescription, 'capabilities'>): boolean {
  return desc.capabilities?.chat !== false;
}

export interface LLMCompletionResult {
  execution?: ExecutionProvenance;
  content: string;
  finishReason: 'stop' | 'length' | 'error';
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    /** Tokens the model spent on hidden reasoning (when the provider reports them). */
    reasoningTokens?: number;
    /**
     * What this call actually cost, as reported by the provider (OpenRouter's
     * `usage.cost`). Token counts alone cannot answer whether prompt caching
     * pays for itself: reads are discounted, writes carry a premium, and how
     * each is folded into `inputTokens` varies by route. A provider-reported
     * charge settles it without arithmetic.
     */
    costUsd?: number;
  };
  /** Captured thinking / redacted_thinking blocks returned by the provider. */
  thinking?: ReasoningPart[];
}

export interface LLMStreamChunk {
  /** Captured thinking / redacted_thinking blocks, set on the terminal (done) chunk when present. */
  thinking?: ReasoningPart[];
  execution?: ExecutionProvenance;
  /** Native tools the provider refused on this request; set on the final empty chunk after retries. */
  deniedActions?: string[];
  content: string;
  done: boolean;
  /**
   * Provider stop reason, set on the terminal (done) chunk when known.
   * 'length'/'max_tokens' means the response was truncated mid-generation —
   * consumers must not treat truncated output as a complete answer.
   */
  stopReason?: string;
  /**
   * Token usage, set on the terminal (done) chunk when the provider reports
   * it in-stream. Lets a streaming-backed complete() still return usage.
   */
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    /** Tokens the model spent on hidden reasoning (when the provider reports them). */
    reasoningTokens?: number;
    /**
     * What this call actually cost, as reported by the provider (OpenRouter's
     * `usage.cost`). Token counts alone cannot answer whether prompt caching
     * pays for itself: reads are discounted, writes carry a premium, and how
     * each is folded into `inputTokens` varies by route. A provider-reported
     * charge settles it without arithmetic.
     */
    costUsd?: number;
  };
}

export interface FetchResult {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  ok: boolean;
}

export type FetchDelegate = (
  url: string,
  init: RequestInit,
  options?: { timeout?: number }
) => Promise<FetchResult>;

// ─── Retry plumbing ──────────────────────────────────────────────────────

export interface RetryOptions {
  /** Total attempts including the first try. Defaults to 3. */
  maxAttempts?: number;
  /** Backoff before retry #2. Doubles up to maxDelayMs per attempt. */
  initialDelayMs?: number;
  /** Cap on backoff between attempts. */
  maxDelayMs?: number;
  /** Multiplier applied to delay after each failure. */
  backoffFactor?: number;
  /**
   * Decide whether an error is worth retrying. Return false for permanent
   * failures (auth, 4xx other than 408/429, malformed argv) so we don't
   * hammer a known-broken endpoint. Default: see `defaultIsRetryable`.
   */
  isRetryable?: (err: unknown) => boolean;
  /** Hook for logging — called once before each retry sleep. */
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
  /**
   * Per-error delay override. Called with the error, the attempt number,
   * and the delay the exponential backoff would have used; its return value
   * is slept instead. Return 0 for an instant retry — right when the
   * failure is a stochastic model behavior (e.g. EmptyCompletionError)
   * rather than load-shedding, so there is nothing external to wait out.
   */
  delayMs?: (err: unknown, attempt: number, defaultDelayMs: number) => number;
  /** Diagnostic label used by onRetry's default formatter. */
  label?: string;
}

const DEFAULT_RETRY_OPTS: Required<Omit<RetryOptions, 'isRetryable' | 'onRetry' | 'label' | 'delayMs'>> = {
  maxAttempts: 3,
  initialDelayMs: 1000,
  maxDelayMs: 10000,
  backoffFactor: 2,
};

/**
 * Errors we don't retry: auth/permission, model-not-found, bad request,
 * unknown CLI flags, missing binary. These will keep failing identically;
 * retrying just delays the user-visible failure.
 */
const PERMANENT_PATTERNS: RegExp[] = [
  /\b(401|403|404)\b/,                      // HTTP auth / forbidden / not found
  /\bAPI[- ]?key\b/i,
  /\bunauthor/i,
  /\bauth(entication)?\s+(failed|required)/i,
  /\binvalid_request/i,
  /\bmodel\s+not\s+found/i,
  /\bunsupported\s+model/i,
  /\bunknown\s+option/i,                    // CLI version mismatch
  /\bENOENT\b/,                             // binary missing
  /\bcommand\s+not\s+found\b/i,
];

/** Default retryability check: assume transient unless the message matches a known permanent pattern. */
export function defaultIsRetryable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  // 4xx other than 408 (timeout) and 429 (rate limit) are permanent. Match
  // before the broad permanent patterns so 429 stays retryable.
  if (/\b429\b/.test(msg)) return true;
  if (/\b408\b/.test(msg)) return true;
  if (/\b4\d\d\b/.test(msg) && !/\b(408|429)\b/.test(msg)) return false;
  return !PERMANENT_PATTERNS.some(re => re.test(msg));
}

/**
 * The provider finished a request cleanly (HTTP 200, terminal finish_reason)
 * but produced zero visible text — a transient model/gateway behavior
 * (reasoning-only response, upstream hiccup), not a usable answer. Always
 * retryable. Stream implementations throw this so the retry loop re-issues
 * the request immediately; after retries exhaust the empty result is
 * restored for callers that have their own empty-response handling.
 */
export class EmptyCompletionError extends Error {
  constructor(
    message: string,
    /** Provider stop reason seen on the empty stream (e.g. 'stop'). */
    readonly stopReason?: string,
  ) {
    super(message);
    this.name = 'EmptyCompletionError';
  }
}

/**
 * The model reached for a provider-native tool, the provider refused it, and
 * the model gave up on the turn. An empty completion with a known cause:
 * still retryable, but the ledger and the caller can tell it from a gateway
 * hiccup, and the tools it wanted are named.
 */
export class NativeToolAbandonedError extends EmptyCompletionError {
  constructor(message: string, readonly deniedActions: string[], stopReason?: string) {
    super(message, stopReason);
    this.name = 'NativeToolAbandonedError';
  }
}

/**
 * Run `fn` with bounded retries and exponential backoff. Returns whatever
 * `fn` returns on the first success; throws the last error if every attempt
 * fails or the error is classified permanent.
 *
 * The provided `isRetryable` predicate is called per attempt; a `false`
 * result short-circuits and re-throws immediately.
 */
export async function withRetries<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const cfg = { ...DEFAULT_RETRY_OPTS, ...opts };
  const isRetryable = opts.isRetryable ?? defaultIsRetryable;
  const label = opts.label ?? 'llm-call';
  let lastErr: unknown;
  for (let attempt = 1; attempt <= cfg.maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= cfg.maxAttempts || !isRetryable(err)) {
        throw err;
      }
      const backoff = Math.min(
        cfg.initialDelayMs * Math.pow(cfg.backoffFactor, attempt - 1),
        cfg.maxDelayMs,
      );
      // The hook gets the same blast-radius discipline as onRetry (never let
      // a delay policy crash the retry) plus the bound the backoff always
      // had: a hook cannot sleep past maxDelayMs or return a negative/NaN
      // delay, no matter what a future caller's policy computes.
      let delay = backoff;
      if (opts.delayMs) {
        try {
          const v = opts.delayMs(err, attempt, backoff);
          if (Number.isFinite(v)) delay = Math.max(0, Math.min(v, cfg.maxDelayMs));
        } catch { /* never let a delay policy crash retry */ }
      }
      if (opts.onRetry) {
        try { opts.onRetry(err, attempt, delay); } catch { /* never let logging crash retry */ }
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        // eslint-disable-next-line no-console
        console.warn(`[${label}] attempt ${attempt}/${cfg.maxAttempts} failed: ${msg.slice(0, 200)} — retrying in ${delay}ms`);
      }
      await new Promise<void>(resolve => setTimeout(resolve, delay));
    }
  }
  throw lastErr;
}

/**
 * Retry classifier for CLI-driven providers. Subprocess-specific transient
 * failures (idle-timeout kills, broken pipes, signal-killed) get retried;
 * authentication, missing binaries, and unknown-flag errors do not.
 */
export function cliIsRetryable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.startsWith('PROVIDER_BOUNDARY:')) return false;
  // CLI-specific transient signals. Match these BEFORE delegating to the
  // default classifier so we don't accidentally drop them under a 4xx test.
  if (/idle for \d+ms/i.test(msg)) return true;
  if (/subprocess killed/i.test(msg)) return true;
  if (/\b(ECONNRESET|EPIPE|ETIMEDOUT|ECONNREFUSED)\b/.test(msg)) return true;
  if (/SIGTERM|SIGKILL|signal\s+\d+/i.test(msg)) return true;
  return defaultIsRetryable(err);
}

/**
 * Abstract LLM provider interface.
 */
export interface LLMProvider {
  executionContext?(): ProviderExecution;
  /**
   * Prompt guidance LLMObject applies to every request routed here: the
   * prefix joins the shared system context, the suffix ends the prompt.
   * Versioned so the ledger can attribute behavior to wording.
   */
  promptGuidance?(): PromptGuidance;
  /** Native decoding formats this adapter actually implements; omission means text only. */
  outputFormats?(model?: string): Array<'text' | 'json_object'>;
  /**
   * Provider name for identification.
   */
  readonly name: string;

  /**
   * Check if the provider is available and configured.
   */
  isAvailable(): Promise<boolean>;

  /**
   * Complete a conversation.
   */
  complete(
    messages: LLMMessage[],
    options?: LLMCompletionOptions
  ): Promise<LLMCompletionResult>;

  /**
   * The model id a request with these options would run on — the same
   * resolution complete()/stream() apply (explicit option, tier default,
   * configured default). Used by request tracking/monitoring to attribute
   * a request to a concrete model.
   */
  resolveModel(options?: LLMCompletionOptions): string;

  /**
   * Stream a completion (optional).
   */
  stream?(
    messages: LLMMessage[],
    options?: LLMCompletionOptions
  ): AsyncIterable<LLMStreamChunk>;

  /**
   * List available models for this provider.
   */
  listModels(): Promise<ModelInfo[]>;

  /**
   * The reasoning-effort levels a model accepts through this provider, in
   * ascending order — [] when the model has no selectable effort. Cheap and
   * synchronous (derived from the provider's own model knowledge); drives
   * the Settings effort dropdown and effort validation in tier routing.
   */
  supportedEfforts?(modelId: string): EffortLevel[];

  /**
   * The prompt-cache economics of a model through this provider, or
   * undefined when the provider has no usable prompt cache (local models,
   * CLI transports, unverified gateways). Undefined disables client-side
   * cache keepalive for requests routed here.
   */
  cacheProfile?(modelId: string): CacheProfile | undefined;

  /**
   * Self-describing UI metadata: credential mode, default tier models,
   * static model list seed, etc. GlobalSettings consumes this to build
   * the AI tab without per-provider hardcoding.
   */
  describe(): LLMProviderDescription;

  /**
   * Transcribe audio to text (optional). Providers without a speech-to-text
   * API leave this unimplemented; callers check supportsSpeech() first.
   */
  transcribe?(
    audio: { base64: string; mimeType: string },
    options?: { model?: string; language?: string },
  ): Promise<{ text: string }>;

  /**
   * Synthesize speech audio from text (optional). Returns encoded audio as
   * base64 plus its MIME type. Providers without a text-to-speech API leave
   * this unimplemented; callers check supportsSpeech() first.
   */
  synthesize?(
    text: string,
    options?: { model?: string; voice?: string },
  ): Promise<{ base64: string; mimeType: string }>;

  /**
   * Which speech directions this provider can serve right now. Cheap and
   * synchronous; a true still allows the call to fail at runtime, and
   * callers treat failures as a soft signal to fall back (browser speech
   * APIs on the client, or a clear error).
   */
  supportsSpeech?(): { transcribe: boolean; synthesize: boolean };
}

/**
 * What checking a credential against the provider found. `ok`: the provider
 * accepted it. `rejected`: the provider refused it (a wrong or revoked key).
 * `unreachable`: no answer either way (network, outage). `unchecked`: this
 * provider has no request to check with.
 */
export interface CredentialCheck {
  state: 'ok' | 'rejected' | 'unreachable' | 'unchecked';
  /** Models the provider listed, when it answered. */
  models?: number;
  /** The provider's or the network's own words, for the person. */
  detail?: string;
}

/**
 * Base class for LLM providers with common functionality.
 */
export abstract class BaseLLMProvider implements LLMProvider {
  abstract readonly name: string;
  protected apiKey?: string;
  protected baseUrl?: string;
  protected fetchFn?: FetchDelegate;
  /** How this instance's newest HTTP request ended; checkCredential reads it. */
  private lastFetch?: { ok: boolean; status?: number; error?: string };

  constructor(config: { apiKey?: string; baseUrl?: string; fetchFn?: FetchDelegate } = {}) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl;
    this.fetchFn = config.fetchFn;
  }

  abstract isAvailable(): Promise<boolean>;
  abstract complete(
    messages: LLMMessage[],
    options?: LLMCompletionOptions
  ): Promise<LLMCompletionResult>;

  /**
   * Base resolution: an explicit option wins; otherwise the provider's own
   * default applies (CLI providers pick their binary's default). Providers
   * with tier routing override with their real resolution.
   */
  resolveModel(options?: LLMCompletionOptions): string {
    return options?.model ?? 'default';
  }

  async listModels(): Promise<ModelInfo[]> {
    return [];
  }

  /**
   * Check this instance's credential by listing the provider's models. Model
   * listings fall back to a built-in catalog when the request fails, so the
   * answer comes from how the request itself ended, not from the list.
   */
  async checkCredential(): Promise<CredentialCheck> {
    this.lastFetch = undefined;
    let models: ModelInfo[];
    try {
      models = await this.listModels();
    } catch (err) {
      return { state: 'unreachable', detail: err instanceof Error ? err.message : String(err) };
    }
    const outcome = this.lastFetch as { ok: boolean; status?: number; error?: string } | undefined;
    if (!outcome) return { state: 'unchecked', models: models.length };
    if (outcome.ok) return { state: 'ok', models: models.length };
    const refused = outcome.status === 401 || outcome.status === 403
      || (outcome.status === 400 && /api[ _-]?key|credential|unauthori/i.test(outcome.error ?? ''));
    return { state: refused ? 'rejected' : 'unreachable', detail: outcome.error };
  }

  /** Providers opt in by overriding; the default provider has no speech APIs. */
  supportsSpeech(): { transcribe: boolean; synthesize: boolean } {
    return { transcribe: false, synthesize: false };
  }

  /** Providers with an effort knob override; the default has none. */
  supportedEfforts(_modelId: string): EffortLevel[] {
    return [];
  }

  /** Providers with a priceable prompt cache override; the default has none. */
  cacheProfile(_modelId: string): CacheProfile | undefined {
    return undefined;
  }

  /**
   * Default self-description. Subclasses override to supply real
   * defaults; the base form returns minimum-viable metadata so any
   * unconfigured provider still renders a usable row in the AI tab.
   */
  describe(): LLMProviderDescription {
    return {
      id: this.name,
      label: this.name,
      storageSuffix: `${this.name}ApiKey`,
      credentialMode: 'apiKey',
      credentialLabel: `${this.name} API Key`,
      credentialPlaceholder: '',
      models: [],
      defaultTierModels: { smart: '', balanced: '', fast: '', code: '' },
    };
  }

  /**
   * Make an HTTP request to the API.
   * Returns FetchResult. Uses fetchFn delegate when available, falls back to native fetch.
   * The native branch enforces `fetchOptions.timeout` itself (the delegate is
   * expected to honor it); a timed-out request throws a retryable error.
   */
  protected async fetch(
    url: string,
    options: RequestInit,
    fetchOptions?: { timeout?: number }
  ): Promise<FetchResult> {
    this.lastFetch = undefined;
    try {
      const result = await this.fetchOnce(url, options, fetchOptions);
      this.lastFetch = { ok: true, status: result.status };
      return result;
    } catch (err) {
      const status = (this.lastFetch as { status?: number } | undefined)?.status;
      this.lastFetch = { ok: false, ...(status !== undefined ? { status } : {}), error: err instanceof Error ? err.message : String(err) };
      throw err;
    }
  }

  private async fetchOnce(
    url: string,
    options: RequestInit,
    fetchOptions?: { timeout?: number }
  ): Promise<FetchResult> {
    if (this.fetchFn) {
      const result = await this.fetchFn(url, options, fetchOptions);
      if (!result.ok) {
        this.lastFetch = { ok: false, status: result.status };
        throw new Error(`LLM API error (${result.status}): ${result.body}`);
      }
      return result;
    }

    let response: Response;
    // Called once the body is read: the caller's abort reaches the body read too.
    let release = () => {};
    if (fetchOptions?.timeout) {
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), fetchOptions.timeout);
      // The caller no longer wants the answer: close the connection now.
      const signal = options.signal;
      const onStop = () => abort.abort();
      if (signal?.aborted) onStop(); else signal?.addEventListener('abort', onStop, { once: true });
      release = () => signal?.removeEventListener('abort', onStop);
      try {
        response = await fetch(url, { ...options, signal: abort.signal });
      } catch (err) {
        release();
        if (abort.signal.aborted && !signal?.aborted) {
          throw new Error(`LLM API request timed out after ${fetchOptions.timeout}ms`);
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    } else {
      response = await fetch(url, options);
    }

    try {
      if (!response.ok) {
        this.lastFetch = { ok: false, status: response.status };
        const errorText = await response.text().catch((err) => {
          if (options.signal?.aborted) throw err;
          return 'Unknown error';
        });
        throw new Error(`LLM API error (${response.status}): ${errorText}`);
      }

      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key] = value;
      });

      const body = await response.text();

      return {
        status: response.status,
        statusText: response.statusText,
        headers,
        body,
        ok: response.ok,
      };
    } finally {
      release();
    }
  }

  /**
   * Wrap an async call in retry-with-backoff. Subclasses pick the right
   * `isRetryable` (e.g. `cliIsRetryable` for subprocess providers); HTTP
   * subclasses leave it default.
   */
  protected withRetries<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
    return withRetries(fn, { label: this.name, ...opts });
  }

  /**
   * Build headers for API requests.
   */
  protected buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }

    return headers;
  }
}

/**
 * Extract the text content from an LLMMessage (ignoring image parts).
 */
export function getTextContent(msg: LLMMessage): string {
  if (typeof msg.content === 'string') return msg.content;
  return msg.content.filter((p): p is TextPart => p.type === 'text').map(p => p.text).join('');
}

// ── Conversation size utilities ─────────────────────────────────────────────
// Shared by LLMObject's `compress` method and AgentAbject's conversation
// budget enforcement.

/** A message shape loose enough for both LLMMessage and agent conversations. */
export interface SizedMessage {
  role: string;
  content: string | ContentPart[];
}

/**
 * Truncate a string keeping head and tail with an elision marker. Head gets
 * the larger share — openings carry instructions/structure; tails carry the
 * most recent values.
 */
export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.7);
  const tail = maxChars - head;
  return `${text.slice(0, head)}\n…[${text.length - maxChars} chars elided to fit context budget]…\n${text.slice(-tail)}`;
}

/** Total text chars in one message (image/document parts count 0). */
export function messageTextChars(msg: SizedMessage): number {
  if (typeof msg.content === 'string') return msg.content.length;
  let total = 0;
  for (const part of msg.content) {
    if ('text' in part && typeof part.text === 'string') total += part.text.length;
  }
  return total;
}

/** Total text chars across a conversation. */
export function conversationTextChars(msgs: SizedMessage[]): number {
  return msgs.reduce((sum, m) => sum + messageTextChars(m), 0);
}

/**
 * Everything the model read on one call: uncached input plus what it read
 * from and wrote to the prompt cache. Providers report `inputTokens` net of
 * the cache pieces (the pricing convention this codebase keeps), so the
 * prompt's real size is the sum. Undefined when the provider reported
 * nothing usable.
 */
export function promptTokensOf(
  usage: { inputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } | undefined,
): number | undefined {
  if (!usage || typeof usage.inputTokens !== 'number') return undefined;
  const total = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  return total > 0 ? total : undefined;
}

/**
 * What the provider measured for the prompt it was last sent, and which
 * messages that measurement covered. The next budget check starts from the
 * measured count and only estimates what was added since, instead of
 * guessing the whole conversation at a fixed chars-per-token.
 */
export interface ContextAnchor {
  /** Prompt tokens as reported (see promptTokensOf). */
  promptTokens: number;
  /** Leading messages the measurement covered, exactly as sent. */
  prefixCount: number;
  /** Their text chars at send time — how we tell the prefix is still intact. */
  prefixChars: number;
}

/** Bounds on how far a measured chars-per-token ratio may pull the estimate from the fixed guess. */
const ANCHOR_RATIO_MIN = 0.5;
const ANCHOR_RATIO_MAX = 3;

/**
 * Size of a conversation in budget chars, anchored on the last measurement.
 *
 * Three bases, best first:
 * - `measured`: the anchored prefix is untouched, so its cost is the
 *   provider's own count; only the messages appended since are estimated.
 * - `calibrated`: the prefix changed (elision, compaction, a rebuilt prompt),
 *   so the measurement no longer maps onto specific messages, but the
 *   density it revealed — how many budget chars one real char of this
 *   conversation costs — still does. Bounded so a misreporting route cannot
 *   swing the estimate more than a few times either way.
 * - `chars`: no anchor; the fixed chars-per-token guess.
 *
 * Token counts convert back to chars at `charsPerToken` so the result
 * compares against the char budgets the caller already derives from the
 * model's window with the same constant; the constant cancels out for the
 * measured part.
 */
export function anchoredConversationChars(
  msgs: SizedMessage[],
  anchor: ContextAnchor | undefined,
  charsPerToken: number,
): { chars: number; basis: 'measured' | 'calibrated' | 'chars' } {
  require(charsPerToken > 0, 'charsPerToken must be positive');
  const rawChars = conversationTextChars(msgs);
  if (!anchor || anchor.promptTokens <= 0 || anchor.prefixChars <= 0 || anchor.prefixCount <= 0) {
    return { chars: rawChars, basis: 'chars' };
  }
  const measuredChars = anchor.promptTokens * charsPerToken;
  if (msgs.length >= anchor.prefixCount) {
    const prefixCharsNow = conversationTextChars(msgs.slice(0, anchor.prefixCount));
    if (prefixCharsNow === anchor.prefixChars) {
      return { chars: Math.round(measuredChars + (rawChars - prefixCharsNow)), basis: 'measured' };
    }
  }
  const ratio = Math.min(ANCHOR_RATIO_MAX, Math.max(ANCHOR_RATIO_MIN, measuredChars / anchor.prefixChars));
  return { chars: Math.round(rawChars * ratio), basis: 'calibrated' };
}

/** Shrink one message's text content to roughly `target` chars in place. */
export function truncateMessageTo(msg: SizedMessage, target: number): void {
  if (typeof msg.content === 'string') {
    msg.content = truncateText(msg.content, target);
    return;
  }
  // Multi-part content: shrink the largest text part until the total fits.
  // Non-text parts (images, documents) are left alone.
  for (let guard = 0; guard < msg.content.length + 1; guard++) {
    const total = messageTextChars(msg);
    if (total <= target) return;
    let largestIdx = -1;
    let largestLen = 0;
    msg.content.forEach((part, i) => {
      if ('text' in part && typeof part.text === 'string' && part.text.length > largestLen) {
        largestLen = part.text.length;
        largestIdx = i;
      }
    });
    if (largestIdx === -1) return;
    const part = msg.content[largestIdx] as { text: string };
    part.text = truncateText(part.text, Math.max(1000, largestLen - (total - target)));
  }
}

/**
 * Hard guarantee that a conversation fits `maxChars`: repeatedly
 * head+tail-truncate the largest message until under budget. Deterministic,
 * no LLM involved, position-blind, always converges (each pass shrinks the
 * current largest message toward `floorChars`).
 */
export function enforceConversationCharBudget(
  msgs: SizedMessage[],
  maxChars: number,
  floorChars = 4000,
): void {
  for (let guard = 0; guard < msgs.length * 2; guard++) {
    const total = conversationTextChars(msgs);
    if (total <= maxChars) return;

    // Pick the largest message, preferring conversation over system. A system
    // message holds the agent's own instructions and, for the stable one, the
    // cached prefix: clipping it amputates the instructions AND invalidates
    // the cache entry for every later request, which is a poor trade while a
    // fat observation is still sitting there. Systems become eligible only
    // once nothing else is above the floor.
    const pick = (systemsToo: boolean): number => {
      let idx = -1;
      let len = floorChars;
      msgs.forEach((m, i) => {
        if (!systemsToo && m.role === 'system') return;
        const size = messageTextChars(m);
        if (size > len) { len = size; idx = i; }
      });
      return idx;
    };

    const conversationIdx = pick(false);
    const largestIdx = conversationIdx >= 0 ? conversationIdx : pick(true);
    if (largestIdx === -1) return; // everything at floor — nothing left to shrink

    // Shrink by the overage (plus marker allowance), never below the floor.
    const largestLen = messageTextChars(msgs[largestIdx]);
    const target = Math.max(floorChars, largestLen - (total - maxChars) - 200);
    truncateMessageTo(msgs[largestIdx], target);
  }
}

/**
 * Create a user message with text and images.
 */
export function userMessageWithImages(text: string, images: Array<{ mediaType: ImagePart['mediaType']; data: string }>): LLMMessage {
  const parts: ContentPart[] = [{ type: 'text', text }];
  for (const img of images) parts.push({ type: 'image', mediaType: img.mediaType, data: img.data });
  return { role: 'user', content: parts };
}

/**
 * Helper to format messages for display/debugging.
 */
export function formatMessages(messages: LLMMessage[]): string {
  return messages
    .map((m) => {
      const text = getTextContent(m);
      return `[${m.role}] ${text.slice(0, 100)}${text.length > 100 ? '...' : ''}`;
    })
    .join('\n');
}

/**
 * Create a system message.
 */
export function systemMessage(content: string): LLMMessage {
  return { role: 'system', content };
}

/**
 * Create a user message.
 */
export function userMessage(content: string): LLMMessage {
  return { role: 'user', content };
}

/**
 * Create an assistant message.
 */
export function assistantMessage(content: string): LLMMessage {
  return { role: 'assistant', content };
}
