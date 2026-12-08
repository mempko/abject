/**
 * AntigravityCliProvider - drives the `agy` (Antigravity CLI) binary in
 * non-interactive print mode as an LLM backend.
 *
 * Why: lets the user reuse their Antigravity subscription / session quota
 * instead of providing an API key.
 *
 * Mode: stateless one-shot. Each request spawns a fresh `agy` process
 * reading one NDJSON user message on stdin and writing a stream-json event
 * stream on stdout. Nothing is scraped off a screen: the reply arrives as
 * data and token usage comes back with it.
 *
 * TOOL ACCESS - closed as no-mechanism after investigation (LINC#571,
 * agy 1.1.23). Unlike `claude` (`--tools ""`) there is no way to run `agy`
 * as a plain text generator: no `--safe-mode`/`--config-dir`/tool-strip
 * flag exists, `--sandbox` does not shrink the catalog, and the config
 * paths (`~/.gemini/config/*`, skills included) are hardcoded in the
 * binary. Isolating via a HOME override was considered and REJECTED: agy's
 * OAuth state lives under `~/.gemini/`, and forking it silently forks the
 * credential store (the classic overnight login-freeze failure mode). A
 * custom `--agent` may become an isolation surface once agent definitions
 * are documented. Consequences callers should know about:
 *
 *  1. Every request pays ~12.4k input tokens for a tool catalog Abjects
 *     can never use (measured on agy 1.4.12; earlier agy versions sent ~24.2k;
 *     capabilities are routed through objects on the message bus rather
 *     than the CLI's own tool layer). The prefill is
 *     never cache-hit across requests either - agy assembles the request,
 *     so the cross-request cache miss is an upstream problem; caching does
 *     work between turns inside one multi-turn call.
 *  2. Headless mode cannot answer a permission prompt, so a gated tool call
 *     is auto-denied - and the model frequently gives up at that point and
 *     returns an empty answer with status SUCCESS. The provider's
 *     {@link AntigravityCliProvider.promptGuidance} tells the model up front
 *     (prefix) and at the very end (suffix) that no native tool answers
 *     here; LLMObject applies both to every request. An empty result with
 *     `denied_actions` is surfaced as {@link NativeToolAbandonedError}, any
 *     other empty result as {@link EmptyCompletionError}, never as success;
 *     the retry then resamples instantly ({@link agyRetryDelayMs}) since the
 *     abandonment is stochastic, not load-shedding.
 *
 * Denial is not total either - this is confirmed LIVE, not theoretical:
 * bench probes saw headless sessions EXECUTE `run_command` (listing $HOME)
 * and `write_to_file` (writes corralled into agy's per-session
 * `~/.gemini/antigravity-cli/brain/<id>/` scratch) under the user's
 * allow-rules. Treat antigravity-cli as a provider with tool access and
 * run it somewhere harmless. See {@link AntigravityCliProvider.sandbox}.
 *
 * Reports under provider name `'antigravity-cli'`.
 */

import { spawn } from 'node:child_process';
import {
  formatCliError,
  flattenConversation,
  hasImages,
  killProc,
  runCliIdle,
  runCliIdleStreaming,
} from './cli-process.js';
import { completeAgyAcp, streamAgyAcp } from './antigravity-acp.js';
import { sessionSandboxDir } from './pty-session.js';
import { trackChild, untrackChild } from '../runtime/child-processes.js';
import type { PromptGuidance } from './execution-context.js';
import { discoverModels, peekCachedModels } from './cli-model-discovery.js';
import { resolveTier } from './tier-resolver.js';
import {
  BaseLLMProvider,
  EmptyCompletionError,
  NativeToolAbandonedError,
  LLMCompletionOptions,
  LLMCompletionResult,
  LLMMessage,
  LLMProviderDescription,
  LLMStreamChunk,
  ModelInfo,
  ModelTier,
  TierRules,
  cliIsRetryable,
} from './provider.js';

/**
 * Sentinel for the "Auto" model option - spawn with no `--model` flag and
 * let the CLI use its configured default. Routing schema requires a
 * non-empty string, so a literal token stands in for "no flag".
 */
const AUTO_MODEL = 'auto';

/**
 * Whether an Antigravity model accepts image inputs over `agy acp --stdio`.
 * Vision-capable families (Gemini, Claude, and the `auto` sentinel) return true;
 * known text-only models such as `gpt-oss-*` return false.
 */
export function agyModelSupportsVision(id: string): boolean {
  const lower = id.trim().toLowerCase();
  if (lower.startsWith('gpt-oss')) return false;
  return true;
}

/**
 * The `agy models` catalogs seen so far, merged. IDs carry the reasoning
 * effort suffix. The catalog differs by Google plan: the plan the Argon
 * default was measured on lists Gemini 4 Argon and 3.8 Flash; a plan checked
 * on agy 1.5.20 lists Gemini 4 Neon / Hydrogen / Carbon and neither of those.
 * So no single plan lists every row. This list is what is offered until live
 * discovery answers; tier routing then reads the live catalog
 * (AGY_TIER_RULES, and withLiveModel at call time).
 * Older agy versions rejected bare names without a separate `--effort`, and
 * rejected `--effort` outright for pro/claude models; agy 1.3.4+ accepts both
 * forms, but the suffixed ID alone is the one form every version accepts.
 *
 * Vision-capable models advertise `vision: true`: requests containing images
 * are routed over `agy acp --stdio` (`src/llm/antigravity-acp.ts`) because
 * `agy --print` (`stream-json`) rejects inline image blocks, while text-only
 * models such as `gpt-oss-*` keep `vision: false`.
 */
const AGY_MODELS = [
  { id: AUTO_MODEL,                 name: 'Auto (recommended)', vision: true },
  { id: 'gemini-4-neon-xhigh',      name: 'Gemini 4 Neon (XHigh)', vision: true },
  { id: 'gemini-4-neon-high',       name: 'Gemini 4 Neon (High)', vision: true },
  { id: 'gemini-4-neon-medium',     name: 'Gemini 4 Neon (Medium)', vision: true },
  { id: 'gemini-4-neon-low',        name: 'Gemini 4 Neon (Low)', vision: true },
  { id: 'gemini-4-hydrogen-xhigh',  name: 'Gemini 4 Hydrogen (XHigh)', vision: true },
  { id: 'gemini-4-hydrogen-high',   name: 'Gemini 4 Hydrogen (High)', vision: true },
  { id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)', vision: true },
  { id: 'gemini-4-hydrogen-low',    name: 'Gemini 4 Hydrogen (Low)', vision: true },
  { id: 'gemini-4-carbon-high',     name: 'Gemini 4 Carbon (High)', vision: true },
  { id: 'gemini-4-carbon-medium',   name: 'Gemini 4 Carbon (Medium)', vision: true },
  { id: 'gemini-4-carbon-low',      name: 'Gemini 4 Carbon (Low)', vision: true },
  { id: 'gemini-4-argon-high',      name: 'Gemini 4 Argon (High)', vision: true },
  { id: 'gemini-4-argon-medium',    name: 'Gemini 4 Argon (Medium)', vision: true },
  { id: 'gemini-4-argon-low',       name: 'Gemini 4 Argon (Low)', vision: true },
  { id: 'gemini-3.8-flash-high',    name: 'Gemini 3.8 Flash (High)', vision: true },
  { id: 'gemini-3.8-flash-medium',  name: 'Gemini 3.8 Flash (Medium)', vision: true },
  { id: 'gemini-3.8-flash-low',     name: 'Gemini 3.8 Flash (Low)', vision: true },
  { id: 'claude-opus-5-5-high',     name: 'Claude Opus 5.5 (High)', vision: true },
  { id: 'claude-opus-5-5-medium',   name: 'Claude Opus 5.5 (Medium)', vision: true },
  { id: 'claude-opus-5-5-low',      name: 'Claude Opus 5.5 (Low)', vision: true },
  { id: 'claude-sonnet-5-5-high',   name: 'Claude Sonnet 5.5 (High)', vision: true },
  { id: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)', vision: true },
  { id: 'claude-sonnet-5-5-low',    name: 'Claude Sonnet 5.5 (Low)', vision: true },
  { id: 'gpt-oss-120b-medium',      name: 'GPT-OSS 120B (Medium)', vision: false },
] as const satisfies readonly ModelInfo[];

/**
 * Union of the catalog's ids, so a tier default or migration target that
 * names a model not in AGY_MODELS is a compile error, not a runtime
 * surprise on the first live call.
 */
type AgyModelId = (typeof AGY_MODELS)[number]['id'];

/** Cache key for this provider's discovered list. */
const MODEL_DISCOVERY_KEY = 'antigravity-cli';

/**
 * The `auto` sentinel row. It is ours rather than the CLI's, so live
 * discovery prepends it to whatever `agy models` reports.
 */
const AGY_AUTO_ENTRY: ModelInfo = AGY_MODELS[0];

/**
 * Live discovery via `agy models`.
 *
 * Alone among the three CLI providers, this binary does publish its own
 * list - which makes it the most authoritative source of the three: no
 * network call and no third-party catalog, just the installed CLI
 * reporting what it actually accepts. The list above went stale exactly as
 * you would expect a hand-copied one to (it still offered gemini-3.5-*
 * after the CLI had dropped them, and had never heard of gemini-3.8-*).
 *
 * Output is one model per line, `id<TAB>Label`, with no header row and no
 * `auto` row - that sentinel is ours, so it is prepended here.
 */
async function agyModels(bin: string): Promise<ModelInfo[]> {
  const { code, stdout } = await runCliIdle(bin, ['models'], { idleTimeoutMs: 8_000 });
  if (code !== 0) return [];
  const live: ModelInfo[] = [];
  const seen = new Set<string>([AUTO_MODEL]);
  for (const line of stdout.split('\n')) {
    const [rawId, rawLabel] = line.split('\t');
    const id = (rawId ?? '').trim();
    // Blank lines, and anything with whitespace inside the id: a banner or
    // a column header is not a model name.
    if (id.length === 0 || /\s/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const label = (rawLabel ?? '').trim();
    live.push({ id, name: label.length > 0 ? label : id, vision: agyModelSupportsVision(id) });
  }
  return live.length > 0 ? [AGY_AUTO_ENTRY, ...live] : [];
}

function shouldOmitModelFlag(model: string | undefined): boolean {
  return !model || model === AUTO_MODEL;
}

/**
 * Default model per routing tier. Explicit effort-suffixed IDs, never
 * AUTO_MODEL: "auto" resolves server-side to a high thinking budget
 * (measured on agy before 1.3.4: gemini-3.7-flash-high behavior), a tail-latency
 * amplifier on hard prompts (LINC#571). Explicit suffixes bound thinking
 * per tier; AUTO_MODEL remains user-selectable in AGY_MODELS.
 *
 * Every tier defaults to Gemini 4 Neon: gemini-4-neon-high for smart and
 * code, -medium for balanced, -low for fast; Gemini 4 Hydrogen is next.
 * Gemini 4 Argon is not a default and AGY_TIER_RULES never picks it; where a
 * plan lists it, it stays user-selectable in AGY_MODELS, and a saved routing
 * that names it is honoured. A pin is a guess until discovery answers: a
 * call made with a pin the live catalog lacks is re-resolved from that
 * catalog (withLiveModel), so a plan without Neon gets its own ladder pick,
 * not a rejected id. The opt-in tripwire test (AGY_LIVE=1,
 * antigravity-cli.test.ts) checks that every tier finds a model on the
 * installed agy's plan.
 */
export const AGY_TIER_MODELS: Record<ModelTier, AgyModelId> = {
  smart: 'gemini-4-neon-high',
  balanced: 'gemini-4-neon-medium',
  fast: 'gemini-4-neon-low',
  code: 'gemini-4-neon-high',
};

/**
 * Tier recommendations against the live `agy models` catalog: Gemini 4 Neon,
 * then Hydrogen, then Carbon, then 3.8 Flash, then the newest Gemini line at
 * that effort. Argon is excluded throughout, so a plan that lists Argon and
 * 3.8 Flash but no Neon resolves to 3.8 Flash. The code tier rides smart's
 * rules (tier-resolver).
 */
const AGY_NEVER_ROUTE = 'argon';
const AGY_TIER_RULES: TierRules = {
  tiers: {
    smart: [
      { aliases: ['gemini-4-neon-high', 'gemini-4-hydrogen-high', 'gemini-4-carbon-high', 'gemini-3.8-flash-high'] },
      { family: '^gemini-\\d+(\\.\\d+)?-.*-high$', exclude: AGY_NEVER_ROUTE },
    ],
    balanced: [
      { aliases: ['gemini-4-neon-medium', 'gemini-4-hydrogen-medium', 'gemini-4-carbon-medium', 'gemini-3.8-flash-medium'] },
      { family: '^gemini-\\d+(\\.\\d+)?-.*-medium$', exclude: AGY_NEVER_ROUTE },
    ],
    fast: [
      { aliases: ['gemini-4-neon-low', 'gemini-4-hydrogen-low', 'gemini-4-carbon-low', 'gemini-3.8-flash-low'] },
      { family: '^gemini-\\d+(\\.\\d+)?-.*-low$', exclude: AGY_NEVER_ROUTE },
    ],
  },
};

/** Which tier each pin serves (code shares smart's), to re-resolve a pin the live catalog lacks. */
const AGY_PIN_TIERS = new Map<string, ModelTier>();
for (const tier of ['smart', 'balanced', 'fast'] as const) AGY_PIN_TIERS.set(AGY_TIER_MODELS[tier], tier);

/**
 * Retry delay policy (LINC#571): an empty completion is the model
 * stochastically abandoning the turn (denied tool, reasoning-only reply) —
 * not load-shedding — so there is nothing external to wait out and the
 * fix is an instant resample. Everything else keeps the exponential
 * backoff it was handed.
 */
export function agyRetryDelayMs(err: unknown, _attempt: number, defaultDelayMs: number): number {
  return err instanceof EmptyCompletionError ? 0 : defaultDelayMs;
}

/**
 * How long the process can be entirely silent before we give up on it.
 * Resets on every byte of output, so a long-but-progressing generation keeps
 * running and only a true hang hits it. Matches the claude provider's
 * calibration for synthesis-heavy work.
 */
const DEFAULT_IDLE_TIMEOUT_MS = 360_000;

/**
 * `--print-timeout` is a wall-clock cap agy applies to the whole print, and
 * it defaults to 5m - shorter than our idle window, so left alone agy always
 * gives up first and the idle watchdog can never fire. Handing agy a
 * generous multiple of our own limit makes the idle watchdog authoritative
 * again: a generation that keeps producing bytes is never cut for taking
 * long, only for going quiet.
 */
const PRINT_TIMEOUT_FACTOR = 4;

/**
 * What this provider asks LLMObject to put on every request.
 *
 * agy has no flag that removes its tools and its own init advertises ~56 of
 * them. That is a false premise here: headless mode denies every one, and
 * the model that believes it can reach for run_command / read_file sometimes
 * abandons the turn once denied (measured: 12 of 12 samples on one
 * 147k-character request). The prefix corrects the premise where the system
 * context lives; the suffix repeats it where a long prompt's recency lies.
 *
 * The suffix is deliberately short and says what DOES happen (files arrive
 * through the JSON action) rather than urging the model to finish: a probe
 * wording that said "everything is already above, write the action now"
 * turned every run into a premature `done`. Bump the version with any
 * change of wording; the ledger keys abandonment rates on it.
 */
const AGY_GUIDANCE: PromptGuidance = {
  version: 'antigravity-v2',
  prefix:
    'Everything needed to answer is in this message: respond from its text alone. '
    + 'Return the requested response. External actions are requested through Abject messages; provider-native capabilities are outside that protocol.',
  suffix:
    'This runtime exposes no provider-native tools (read_file, view_file, run_command, list_dir, grep_search, find_by_name, browser, MCP). '
    + 'File contents and command output arrive when you emit the corresponding JSON action. Continue with the single JSON action that comes next.',
};

/** Appended to every failure: the two commands that diagnose most of them. */
const AGY_HINT = '(try: `agy auth login` or `agy --version`)';


export class AntigravityCliProvider extends BaseLLMProvider {
  executionContext() { return { transport: 'stream-json', nativeAccess: 'available' as const }; }
  promptGuidance(): PromptGuidance { return AGY_GUIDANCE; }
  /** Top-level provider name in registry */
  readonly name = 'antigravity-cli';

  /** Path to binary; default 'agy' resolved via PATH */
  private readonly bin: string;
  private readonly idleTimeoutMs: number;

  /**
   * Working directory for every spawned process, created on first use.
   *
   * agy keeps no per-directory state (verified: a session leaves nothing
   * behind), so unlike the pty providers one directory serves the whole
   * provider instead of one per request. It exists purely to keep the tool
   * layer described above pointed somewhere harmless rather than at
   * whatever directory the server happens to run in - which for a dev
   * checkout is the user's own project, and is listed in agy's
   * trustedWorkspaces besides.
   *
   * Lazy because `LLMObject` constructs providers purely to read their
   * manifests; constructing one must never touch the filesystem.
   */
  private sandbox: string | undefined;

  constructor(config: { bin?: string; idleTimeoutMs?: number } = {}) {
    super({});
    this.bin = config.bin ?? 'agy';
    this.idleTimeoutMs = config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  }

  async isAvailable(): Promise<boolean> {
    try {
      const { code } = await runCliIdle(this.bin, ['--version'], { idleTimeoutMs: 5_000 });
      return code === 0;
    } catch {
      return false;
    }
  }

  /**
   * The model a request runs on. Without this override the base class
   * reports 'default' for an unrouted call, which the ledger then files
   * under a model name that exists nowhere and matches no price entry.
   * Tier-routed calls resolve through AGY_TIER_MODELS (mirroring the
   * direct Gemini provider) so a tier never silently rides "auto".
   */
  override resolveModel(options?: LLMCompletionOptions): string {
    if (options?.model) return this.liveModelFor(options.model);
    if (options?.tier) return this.liveModelFor(AGY_TIER_MODELS[options.tier]);
    return AUTO_MODEL;
  }

  /**
   * A tier pin that this account's live `agy models` does not list is
   * re-resolved against that list through AGY_TIER_RULES, and when nothing
   * there fits, agy picks (no --model). The catalog differs by Google plan,
   * so a pin is a guess until discovery answers: sent as is to a plan without
   * Neon, every call would fail. A person's own pick that equals a pin is
   * treated the same way, since agy would reject it there too; any other
   * model is left as asked. With no live list (discovery failed) the pin is
   * sent unchanged. Synchronous, so the ledger (LLMObject reads
   * resolveModel) records the model actually sent.
   */
  private liveModelFor(model: string): string {
    const tier = AGY_PIN_TIERS.get(model);
    if (!tier) return model;
    const live = peekCachedModels(MODEL_DISCOVERY_KEY);
    if (!live || live.some(m => m.id === model)) return model;
    const resolved = resolveTier(this.describe(), live, tier);
    return resolved.source === 'pinned' ? AUTO_MODEL : resolved.model;
  }

  /** Before a call that would send a pin, wait for live discovery (bounded, shared, cached) so liveModelFor can check it. */
  private async awaitLiveCatalog(options?: LLMCompletionOptions): Promise<void> {
    const asked = options?.model || (options?.tier ? AGY_TIER_MODELS[options.tier] : undefined);
    if (asked && AGY_PIN_TIERS.has(asked) && !peekCachedModels(MODEL_DISCOVERY_KEY)) await this.listModels();
  }

  private buildAcpOptions(options?: LLMCompletionOptions) {
    const model = this.resolveModel(options);
    return {
      bin: this.bin,
      model: shouldOmitModelFlag(model) ? undefined : model,
      idleTimeoutMs: this.idleTimeoutMs,
      cwd: this.sandboxDir(),
      errorHint: AGY_HINT,
    };
  }

  async complete(messages: LLMMessage[], options?: LLMCompletionOptions): Promise<LLMCompletionResult> {
    await this.awaitLiveCatalog(options);
    if (hasImages(messages)) {
      const acpOpts = this.buildAcpOptions(options);
      return this.withRetries(
        () => completeAgyAcp(messages, acpOpts),
        { isRetryable: agyIsRetryable, delayMs: agyRetryDelayMs, label: 'antigravity-cli.complete' },
      );
    }
    const args = this.buildArgs(messages, options);
    return this.withRetries(async () => {
      let textSoFar = '';
      let resultText: string | undefined;
      let usage: LLMCompletionResult['usage'];
      let cliErrorMessage: string | undefined;
      let deniedActions: string[] | undefined;

      const { code, stdout, stderr } = await runCliIdleStreaming(
        this.bin, args.argv,
        { idleTimeoutMs: this.idleTimeoutMs, stdin: args.stdin, cwd: this.sandboxDir() },
        (line) => {
          const ev = parseAgyLine(line);
          if (!ev) return;
          if (ev.error) cliErrorMessage = ev.error;
          if (ev.delta) textSoFar += ev.delta;
          if (ev.resultText) resultText = ev.resultText;
          if (ev.deniedActions) deniedActions = ev.deniedActions;
          // Only the result event's usage is cumulative for the whole call;
          // a step_update reports that step alone, so it is a fallback for
          // a run that ends without a result event rather than a total.
          if (ev.usage && (ev.isResult || !usage)) usage = ev.usage;
        },
      );

      // agy can report {status:'ERROR'} in the result event yet still exit 0.
      if (code !== 0 || cliErrorMessage) {
        throw new Error(formatCliError('agy', code, stderr, stdout, args.argv, cliErrorMessage, AGY_HINT));
      }

      const content = textSoFar || resultText;
      if (!content) {
        // Almost always a denied tool call: agy explains itself in plain
        // text on stderr ("no output produced - a tool required the
        // \"command\" permission..."), which is not JSON and would
        // otherwise be dropped on the floor.
        throw emptyCompletionError('agy', stdout, stderr, deniedActions);
      }

      return {
        content,
        finishReason: 'stop',
        usage,
      };
    }, { isRetryable: agyIsRetryable, delayMs: agyRetryDelayMs, label: 'antigravity-cli.complete' });
  }

  async *stream(messages: LLMMessage[], options?: LLMCompletionOptions): AsyncIterable<LLMStreamChunk> {
    await this.awaitLiveCatalog(options);
    const useAcp = hasImages(messages);
    const acpOpts = useAcp ? this.buildAcpOptions(options) : undefined;
    const args = useAcp ? undefined : this.buildArgs(messages, options);
    const maxAttempts = 3;
    const initialDelayMs = 1000;
    const backoffFactor = 2;
    const maxDelayMs = 10000;
    let yielded = false;
    let lastErr: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const iter = useAcp
          ? streamAgyAcp(messages, acpOpts!)
          : this.streamOnce(args!.argv, args!.stdin);
        for await (const chunk of iter) {
          if (chunk.content.length > 0) yielded = true;
          yield chunk;
        }
        return;
      } catch (err) {
        lastErr = err;
        if (yielded) throw err;
        if (attempt >= maxAttempts) {
          // Retries exhausted on an empty stream: report it as a normal
          // (empty) completion so callers with their own empty-response
          // handling see what they saw before this layer learned to retry.
          if (err instanceof EmptyCompletionError) {
            yield { content: '', done: true, stopReason: err.stopReason,
              ...(err instanceof NativeToolAbandonedError ? { deniedActions: err.deniedActions } : {}) };
            return;
          }
          throw err;
        }
        if (!agyIsRetryable(err)) throw err;
        const backoff = Math.min(initialDelayMs * Math.pow(backoffFactor, attempt - 1), maxDelayMs);
        const delay = agyRetryDelayMs(err, attempt, backoff);
        const msg = err instanceof Error ? err.message : String(err);
        // eslint-disable-next-line no-console
        console.warn(`[antigravity-cli.stream] attempt ${attempt}/${maxAttempts} failed: ${msg.slice(0, 200)} — retrying in ${delay}ms`);
        await new Promise<void>(resolve => setTimeout(resolve, delay));
      }
    }
    throw lastErr;
  }

  private async *streamOnce(argv: string[], stdin: string): AsyncIterable<LLMStreamChunk> {
    const proc = spawn(this.bin, argv, { stdio: ['pipe', 'pipe', 'pipe'], cwd: this.sandboxDir() });
    trackChild(proc.pid, `CLI: ${this.bin}`, { group: false });
    proc.on('exit', () => untrackChild(proc.pid));
    // A failed spawn (agy missing: ENOENT) arrives as 'error'. Unheard, it is
    // an uncaught exception and 'close' never fires. Thrown after the loop.
    let spawnError: Error | undefined;
    proc.on('error', (err) => { if (proc.pid === undefined) spawnError ??= err; });
    // As in runCli: the exit code already reports an early exit's EPIPE.
    proc.stdin.on('error', () => {});
    if (stdin.length > 0) proc.stdin.end(stdin);
    else proc.stdin.end();

    // Attached before any await: 'close' can fire while the generator is
    // suspended at a yield, and a listener added afterwards would wait forever.
    let exited = false;
    const exitCode = new Promise<number>((resolve) => proc.on('close', (c) => {
      exited = true;
      resolve(c ?? 0);
    }));

    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutFired = false;
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timeoutFired = true;
        killProc(proc);
      }, this.idleTimeoutMs);
    };
    armIdle();

    let buffer = '';
    let allStdout = '';
    let stderr = '';
    let cliErrorMessage: string | undefined;
    let usage: LLMCompletionResult['usage'];
    let sawDelta = false;
    let resultText: string | undefined;
    let deniedActions: string[] | undefined;
    let consumedToEnd = false;

    // Same accumulation rules as complete(); see the notes there.
    const absorb = (line: string): string | undefined => {
      const ev = parseAgyLine(line);
      if (!ev) return undefined;
      if (ev.error) cliErrorMessage = ev.error;
      if (ev.usage && (ev.isResult || !usage)) usage = ev.usage;
      if (ev.resultText) resultText = ev.resultText;
      if (ev.deniedActions) deniedActions = ev.deniedActions;
      if (ev.delta) { sawDelta = true; return ev.delta; }
      return undefined;
    };

    proc.stderr.on('data', (b) => { stderr += b.toString(); armIdle(); });

    try {
      for await (const chunk of proc.stdout) {
        armIdle();
        const s = String(chunk);
        allStdout += s;
        buffer += s;
        let nl = buffer.indexOf('\n');
        while (nl >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf('\n');
          if (!line) continue;
          const delta = absorb(line);
          if (delta) yield { content: delta, done: false };
        }
      }
      // The final NDJSON line (usually the 'result' event) may arrive without
      // a trailing newline; without this flush an ERROR status there is lost.
      const tail = buffer.trim();
      if (tail) {
        const delta = absorb(tail);
        if (delta) yield { content: delta, done: false };
      }
      consumedToEnd = true;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      // Consumer abandoned the stream mid-flight (goal cancelled) or the loop
      // threw: without this the child keeps running with no watchdog left.
      if (!consumedToEnd && !exited) killProc(proc);
    }

    const code = await exitCode;
    if (timeoutFired) {
      throw new Error(`agy idle for ${this.idleTimeoutMs}ms — no output, subprocess killed`);
    }
    if (spawnError) throw spawnError;
    // agy can report {status:'ERROR'} in the result event yet still exit 0;
    // surfacing it here keeps the caller from treating an empty stream as
    // success.
    if (code !== 0 || cliErrorMessage) {
      // agy ignores an input message whose `event` it does not recognize and
      // says so on stderr, which otherwise surfaces as an empty turn or a
      // timeout further downstream. Name the cause here: a CLI that changed
      // its input vocabulary is a one-line fix, but only once someone can see
      // that is what happened.
      if (/unsupported stream input message event/.test(stderr + allStdout)) {
        throw new Error(
          `agy rejected our input message: it does not recognize the event name we send. ` +
          `This provider speaks the stream-json input format introduced in agy 1.1.15 ` +
          `({"event":"user","message":{...}}); a newer agy has probably renamed it. ` +
          `Check \`agy changelog\` and update buildStreamJsonUserMessage. ` +
          formatCliError('agy', code, stderr, allStdout, argv, cliErrorMessage, AGY_HINT),
        );
      }
      throw new Error(formatCliError('agy', code, stderr, allStdout, argv, cliErrorMessage, AGY_HINT));
    }
    // Deltas are authoritative when present; the result event's whole reply
    // is the fallback for a turn that produced no incremental text, which
    // would otherwise be counted a success and yielded to nobody.
    if (!sawDelta) {
      if (!resultText) throw emptyCompletionError('agy', allStdout, stderr, deniedActions);
      yield { content: resultText, done: false };
    }
    // The terminal chunk must carry a stop reason. Without one the consumer
    // cannot tell a complete answer from a stream that died mid-generation,
    // and logs every call as "no finish frame - possible truncation". Usage
    // rides the same chunk, which is the only place the ledger reads it from
    // on the streaming path.
    yield { content: '', done: true, stopReason: 'stop', usage };
  }

  async listModels(): Promise<ModelInfo[]> {
    return discoverModels(MODEL_DISCOVERY_KEY, [() => agyModels(this.bin)], [...AGY_MODELS]);
  }

  override describe(): LLMProviderDescription {
    return {
      id: 'antigravity-cli',
      label: 'Antigravity CLI',
      storageSuffix: 'antigravityCli',
      credentialMode: 'cli',
      cli: {
        binary: 'agy',
        installHint: 'One `agy` process per request, reading structured output: reports token '
          + 'usage and returns the reply verbatim. Note agy has no way to disable its own '
          + 'tools, so a request can read the filesystem and run commands its settings allow. '
          + 'Install Antigravity CLI: agy install or https://antigravity.google',
      },
      // Synchronous, and what the settings panel paints first, so it
      // reports whatever `agy models` has already reported rather than the
      // built-in list.
      models: peekCachedModels(MODEL_DISCOVERY_KEY) ?? [...AGY_MODELS],
      defaultTierModels: AGY_TIER_MODELS,
      tierRules: AGY_TIER_RULES,
      // agy 1.3.4 listed only the 3.8 flash line, Gemini 4 Argon and the 5.5
      // Claude models. Migrate saved tier routing on every id this list ever
      // carried that agy no longer accepts: flash lines to 3.8 flash at the
      // same effort (unsuffixed ids to medium), the retired pro models to 3.8
      // flash at the same effort, the 4.6 Claude models to their 5.5
      // successors at high effort (both were thinking variants).
      // The pro ids stay on 3.8 flash rather than Neon: a migration rewrites
      // a choice the user saved, silently, with nothing to fall back on if
      // their plan lacks the target, whereas a default is visible and
      // changeable in Settings. Plans without 3.8 flash (the Neon plans) are
      // not covered: a migrated id is sent as saved there.
      modelMigrations: {
        'gemini-3.5-flash-high': 'gemini-3.8-flash-high',
        'gemini-3.5-flash-medium': 'gemini-3.8-flash-medium',
        'gemini-3.5-flash-low': 'gemini-3.8-flash-low',
        'gemini-3.6-flash': 'gemini-3.8-flash-medium',
        'gemini-3.6-flash-high': 'gemini-3.8-flash-high',
        'gemini-3.6-flash-medium': 'gemini-3.8-flash-medium',
        'gemini-3.6-flash-low': 'gemini-3.8-flash-low',
        'gemini-3.7-flash-high': 'gemini-3.8-flash-high',
        'gemini-3.7-flash-medium': 'gemini-3.8-flash-medium',
        'gemini-3.7-flash-low': 'gemini-3.8-flash-low',
        'gemini-3.1-pro': 'gemini-3.8-flash-medium',
        'gemini-3.1-pro-high': 'gemini-3.8-flash-high',
        'gemini-3.1-pro-low': 'gemini-3.8-flash-low',
        'gemini-3.6-pro': 'gemini-3.8-flash-medium',
        'claude-sonnet-4-6': 'claude-sonnet-5-5-high',
        'claude-opus-4-6-thinking': 'claude-opus-5-5-high',
      } satisfies Record<string, AgyModelId>,
    };
  }

  /** The sandbox working directory, created on first use. */
  private sandboxDir(): string {
    if (!this.sandbox) this.sandbox = sessionSandboxDir();
    return this.sandbox;
  }

  private buildArgs(
    messages: LLMMessage[],
    options: LLMCompletionOptions | undefined,
  ): { argv: string[]; stdin: string } {
    // `--print=` rather than `-p <prompt>`: print is a string flag, so the
    // bare `-p` form would swallow the next flag as its value (observed:
    // `agy -p --input-format stream-json` runs with "--input-format" as the
    // prompt). An explicit empty value keeps stdin as the prompt channel,
    // which lifts the whole conversation off argv and out of reach of
    // MAX_ARG_STRLEN. Verified with a 168 KB prompt, well past the ~128 KiB
    // single-argument cap on Linux.
    const argv: string[] = [
      '--print=',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--disable-slash-commands',
      '--print-timeout', goDuration(this.idleTimeoutMs * PRINT_TIMEOUT_FACTOR),
    ];

    // Effort-suffixed IDs (see AGY_MODELS) are self-contained; a separate
    // Older agy versions rejected --effort for pro/claude models; the suffixed
    // ID carries the effort, so never pass one.
    // Resolution matches what the ledger reports: explicit model, then the
    // tier default, then auto (no flag).
    const model = this.resolveModel(options);
    if (!shouldOmitModelFlag(model)) {
      argv.push('--model', model);
    }

    return { argv, stdin: `${JSON.stringify(buildStreamJsonUserMessage(messages))}\n` };
  }
}

// ── Helpers ────────────────────────────────────────────────────────────

/**
 * Flatten a text-only conversation into the single turn agy runs per NDJSON
 * message in `--print` / `stream-json` mode.
 *
 * Image-bearing requests bypass this path and are routed through
 * `antigravity-acp.ts` (`agy acp --stdio`), because `--print` stream-json
 * rejects inline image content blocks.
 */
function buildPrompt(messages: LLMMessage[]): string {
  // The provider's guidance is already in these messages: LLMObject applies
  // promptGuidance() to every request before it reaches an adapter.
  const { system, transcript } = flattenConversation(messages);
  return [`System Instructions: ${system}`, transcript].join('\n\n');
}

/**
 * The single NDJSON user message agy reads in stream-json input mode.
 *
 * The discriminator is `event`, not the `type` the Claude-style CLIs use.
 * agy decodes `message` first and dispatches on `event` second, so getting
 * the discriminator wrong produced `stream input message is missing the
 * "event" field` rather than anything naming the field it wanted. Confirmed
 * against agy 1.1.15, which is the release that introduced this input mode:
 * `{"event":"user","message":{"role":"user","content":[{"type":"text",...}]}}`
 * runs a turn, and any other event name is ignored with a warning.
 */
function buildStreamJsonUserMessage(messages: LLMMessage[]): unknown {
  return {
    event: 'user',
    message: { role: 'user', content: [{ type: 'text', text: buildPrompt(messages) }] },
  };
}

/** Milliseconds as a Go duration literal, which is what agy's flags parse. */
function goDuration(ms: number): string {
  return `${Math.max(1, Math.ceil(ms / 1000))}s`;
}

/**
 * An empty answer, carrying whatever agy said about why.
 *
 * Empty is nearly always a denied tool call, and agy explains that in plain
 * text on stderr rather than as a stream event, so the raw output goes into
 * the message. Typed as {@link EmptyCompletionError} so the retry loops
 * re-issue the request and, once exhausted, hand callers an empty
 * completion rather than a hard failure.
 */
function emptyCompletionError(bin: string, stdout: string, stderr: string, deniedActions?: string[]): EmptyCompletionError {
  const detail = stderr.trim() || stdout.trim().slice(0, 300) || 'no output at all';
  if (deniedActions?.length) {
    return new NativeToolAbandonedError(
      `${bin} returned no result after native tool(s) ${deniedActions.join(', ')} were denied: ${detail}`, deniedActions, 'stop');
  }
  return new EmptyCompletionError(`${bin} returned no result: ${detail}`, 'stop');
}

/** Retry classifier: empty completions are worth another attempt. */
function agyIsRetryable(err: unknown): boolean {
  if (err instanceof EmptyCompletionError) return true;
  return cliIsRetryable(err);
}

/** Everything one stream-json line can carry. */
interface AgyEvent {
  /** Incremental visible text. */
  delta?: string;
  /** The result event's whole reply, used when no deltas arrived. */
  resultText?: string;
  /** Native tools headless mode refused during the turn, from the result event. */
  deniedActions?: string[];
  usage?: LLMCompletionResult['usage'];
  error?: string;
  /** True for the terminal `result` event, whose usage covers the whole call. */
  isResult: boolean;
}

/**
 * Parse one NDJSON line once and report everything it carries.
 *
 * Single parse on purpose: a streamed reply is one line per delta, and
 * asking four separate extractors meant four `JSON.parse` calls of the same
 * string for every token the model emitted.
 */
function parseAgyLine(line: string): AgyEvent | undefined {
  let obj: Record<string, unknown>;
  try { obj = JSON.parse(line) as Record<string, unknown>; } catch { return undefined; }

  const out: AgyEvent = { isResult: obj.event === 'result' };

  if (obj.event === 'result') {
    const res = obj.result as
      { status?: string; error?: string; response?: string; usage?: AgyUsage;
        denied_actions?: Array<{ action?: string; display_name?: string }> } | undefined;
    if (typeof res?.response === 'string' && res.response.length > 0) out.resultText = res.response;
    if (Array.isArray(res?.denied_actions) && res.denied_actions.length > 0) {
      out.deniedActions = res.denied_actions
        .map(d => (typeof d?.action === 'string' && d.action) || (typeof d?.display_name === 'string' && d.display_name) || '')
        .filter(Boolean);
    }
    if (res?.status === 'ERROR' && typeof res.error === 'string') out.error = res.error;
    out.usage = toUsage(res?.usage);
  } else if (obj.event === 'step_update') {
    const step = obj.step_update as { text_delta?: string; usage?: AgyUsage } | undefined;
    if (typeof step?.text_delta === 'string') out.delta = step.text_delta;
    out.usage = toUsage(step?.usage);
  } else if (obj.event === 'error') {
    const err = obj.error as { message?: string } | string | undefined;
    if (typeof err === 'string') out.error = err;
    else if (err && typeof err.message === 'string') out.error = err.message;
  }

  return out;
}

interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  thinking_tokens?: number;
}

function toUsage(u: AgyUsage | undefined): LLMCompletionResult['usage'] | undefined {
  if (!u || typeof u !== 'object') return undefined;
  return {
    inputTokens: u.input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    cacheReadTokens: u.cache_read_tokens,
    // agy bills hidden reasoning separately and reports it on every turn.
    reasoningTokens: u.thinking_tokens,
  };
}
