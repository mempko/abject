/**
 * Tier-aware prompt diet for Abject agents (Takeaway 5, adjusted for native
 * ask-protocol and Registry discovery).
 *
 * Design goals:
 * 1. Protect KV/prompt cache prefixes: lock the static prompt profile ('lean'
 *    vs 'full') once at initializeConversation() so mid-task tier downgrades
 *    never mutate early system/conversation prefixes.
 * 2. Eliminate triple action-vocabulary injection: emit the action vocabulary
 *    once in the stable system prefix and re-inject it only on _reparse retries.
 * 3. Trim redundant eager static boilerplate (~40-55% reduction) for smart-tier
 *    models while preserving 100% of:
 *      - Native ask-protocol, Registry, and describe on-demand discovery
 *        (never duplicating discovery with a separate CLI/schema layer),
 *      - Learning / Prediction contracts (expect, confidence, lastPrediction,
 *        basis, patterns, remember, recall, KnowledgeBase),
 *      - Scrum / GoalManager contracts (scratchpad, produces/consumes, done).
 * 4. Render assigned and top matched patterns in full, while rendering linked
 *    and lower-priority patterns as 1-line recall { id } pointers in lean mode.
 * 5. Build a request-time ephemeral tail overlay for forModel() without
 *    mutating entry.conversation in place.
 */

import { require, ensure, requireNonEmpty } from '../core/contracts.js';

const FENCE = String.fromCharCode(96, 96, 96);

/** Prompt density profile locked per task at conversation initialization. */
export type PromptDietProfile = 'lean' | 'full';

/** Compatible model tier names without importing provider.ts. */
export type ModelTierLike = 'smart' | 'balanced' | 'fast' | 'code' | (string & {});

/** Immutable prompt-diet lock captured at initializeConversation(). */
export interface LockedPromptDiet {
  readonly profile: PromptDietProfile;
  readonly initialTier: string;
  readonly lockedAt: number;
}

/** Structural mirror of AgentAbject's PromptBlock. */
export interface PromptBlockLike {
  key: string;
  text: string;
  stable: boolean;
}

/** Compact action descriptor for single-injection vocabulary rendering. */
export interface ActionSpecLike {
  name: string;
  params?: string;
  summary: string;
  example?: string;
}

/** Pattern metadata rendered into the system prompt. */
export interface PatternEntryLike {
  id: string;
  label?: string;
  title: string;
  content: string;
  source?: 'assigned' | 'matched' | 'linked' | string;
  via?: string;
  weight?: number;
  counterexamples?: string[];
}

export type PatternRenderMode = 'full' | 'pointer';

export interface PatternDietOptions {
  /** Maximum matched (non-assigned, non-linked) patterns rendered in full in lean mode. Default: 3. */
  maxFullMatched?: number;
  /** Maximum summary length for 1-line pointer entries. Default: 140. */
  maxSummaryChars?: number;
}

export interface RenderedPatternsResult {
  text: string;
  fullIds: string[];
  pointerIds: string[];
}

/** Compact skill descriptor for skill-agent prompt assembly. */
export interface SkillSummaryLike {
  name: string;
  description: string;
  enabled?: boolean;
  source?: string;
}

/** Inputs for the request-time ephemeral tail overlay appended in forModel(). */
export interface EphemeralTailOverlayInput {
  goalNotesLine?: string;
  knowledgeInView?: readonly string[];
  resourceFooter?: string;
  /** Current context usage ratio in [0, 1+]. */
  budgetRatio?: number;
  /** Ratio at or above which a compact prune_context nudge is shown. Default: 0.4. */
  pruneNudgeThreshold?: number;
  /** True only on a _reparse retry turn. */
  isReparseRetry?: boolean;
  /** Action vocabulary reminder text; emitted only when isReparseRetry is true. */
  reparseVocabulary?: string;
  /** Additional ephemeral tail lines (e.g. turn status). */
  extraLines?: readonly string[];
}

/** Structural mirror of a chat message content part. */
export interface ChatContentPartLike {
  type: string;
  text?: string;
  [key: string]: unknown;
}

/** Structural mirror of LLMMessage without importing provider.ts. */
export interface ChatMessageLike {
  role: 'system' | 'user' | 'assistant' | string;
  content: string | ChatContentPartLike[];
  [key: string]: unknown;
}

export interface StaticRuntimeBlocksOptions {
  goalId?: string;
  allowBatching?: boolean;
  includePruneContext?: boolean;
  nonBlockingAskUser?: boolean;
  actions?: readonly ActionSpecLike[];
}

export interface PromptDietMeasurement {
  totalChars: number;
  estimatedTokens: number;
  stableChars: number;
  volatileChars: number;
  blockCount: number;
}

export interface StaticDietComparison {
  fullChars: number;
  leanChars: number;
  savedChars: number;
  reductionRatio: number;
  perBlock: Array<{
    key: string;
    fullChars: number;
    leanChars: number;
    reductionRatio: number;
  }>;
}

/**
 * Select prompt diet profile from the task's initial model tier.
 * Only 'smart' uses the lean profile; smaller/routing tiers keep full scaffolding.
 */
export function selectPromptDietProfile(tier: ModelTierLike | undefined): PromptDietProfile {
  return tier === 'smart' ? 'lean' : 'full';
}

/**
 * Lock the static prompt diet once at initializeConversation() so mid-task
 * tier downgrades (e.g. chooseThinkTier smart -> balanced) never rewrite
 * early system prompt prefixes and bust the KV/prompt cache.
 */
export function lockPromptDiet(
  initialTier: ModelTierLike | undefined,
  now: number = Date.now(),
): LockedPromptDiet {
  require(Number.isFinite(now) && now >= 0, 'now must be a non-negative finite number');
  const normalizedTier = typeof initialTier === 'string' && initialTier.trim().length > 0
    ? initialTier.trim()
    : 'balanced';
  const profile = selectPromptDietProfile(normalizedTier);
  const locked: LockedPromptDiet = Object.freeze({
    profile,
    initialTier: normalizedTier,
    lockedAt: now,
  });
  ensure(locked.profile === 'lean' || locked.profile === 'full', 'valid profile');
  return locked;
}

/**
 * Decide whether to inject the action vocabulary reminder into a turn.
 * Eliminates per-turn vocabulary churn: emitted ONLY on _reparse retries.
 */
export function shouldInjectVocabularyReminder(
  input: boolean | { isReparseRetry?: boolean },
): boolean {
  if (typeof input === 'boolean') return input;
  return input.isReparseRetry === true;
}

function assertProfile(profile: PromptDietProfile): void {
  require(profile === 'lean' || profile === 'full', `invalid prompt diet profile: ${String(profile)}`);
}

export function renderResponseFormatBlock(
  profile: PromptDietProfile,
  opts: { allowBatching?: boolean } = {},
): string {
  assertProfile(profile);
  const batchLine = opts.allowBatching
    ? 'Emit one JSON action per fenced json block; batch independent reads/checks in separate blocks.'
    : 'Emit exactly one JSON action in a fenced json block.';
  if (profile === 'lean') {
    return [
      '## Response Format',
      `${batchLine} Put narration in "reasoning" and a brief plain-language status in "say".`,
      'Output valid JSON only: escape line breaks inside strings as \\n. Terminal actions (done/fail) and ask_user must be emitted alone with their content field populated.',
    ].join('\n');
  }
  return [
    '## Response Format',
    `Put each action in a ${FENCE}json block. ${opts.allowBatching ? 'Batch independent actions in separate blocks when allowed by your agent instructions; otherwise emit one action.' : 'Use one action per turn.'} Narration belongs inside the action\'s "reasoning" field, where it is read and kept.`,
    '',
    'Give each action a "say" field too: a few everyday words telling the person what this step does, the way you would tell a friend who does not program ("Looking up Saturday\'s forecast", "Saving your new preset"). It is what they see while you work, so name the thing being done for them rather than the method or object you call.',
    '',
    'A terminal action still needs its own content field filled in: "reasoning" says why you are finishing, and the result field says what you are delivering. When the action asks the user something, that field carries the question itself, phrased for them to answer.',
    '',
    'The block must be valid JSON, which matters most when a field carries prose. Write line breaks inside a string as \\n, never as a real line break: a string broken across lines is invalid JSON, and your answer has to be re-sent. Markdown is welcome inside that string as long as every newline in it is escaped.',
    '',
    `${FENCE}json`,
    '{ "action": "done", "result": "### Result\\n\\n- **Status:** complete" }',
    FENCE,
  ].join('\n');
}

export function renderLargePayloadsBlock(profile: PromptDietProfile): string {
  assertProfile(profile);
  if (profile === 'lean') {
    return [
      '## Large Results',
      'Oversized results are stored whole under a handle (e.g. res-1). Use read_chunk ({id, grep|outline|offset, length}) for targeted inspection, or submit_job with call(payloadHost, "readPayload", {taskId, id}) when filtering/counting across all records (payloadHost, taskId, payloadIds are in scope).',
    ].join('\n');
  }
  return [
    '## Large results',
    'When an observation or a result is too big to sit in the conversation, you get a handle instead of the text: its size, its shape, and its first couple of thousand characters. Nothing is discarded — the whole thing is held, and you decide what to read.',
    '',
    `${FENCE}json`,
    '{ "action": "read_chunk", "id": "obs-3", "grep": "temperature" }',
    '{ "action": "read_chunk", "id": "obs-3", "outline": true }',
    '{ "action": "read_chunk", "id": "obs-3", "offset": 2000, "length": 30000 }',
    FENCE,
    '',
    'When the question is about ALL of it, use code, not the reader. Filtering records by a field, counting them, extracting every match, or reshaping a list is one submit_job over the payload using call(payloadHost, "readPayload", { taskId, id }), with payloadHost, taskId, and payloadIds already in scope. Keep what you return small — the filtered answer, not the raw bulk data.',
    '',
    'The reader is for locating and inspecting a specific slice rather than paging through the whole payload. The preview often answers the question on its own — when it does, just act.',
  ].join('\n');
}

export function renderPredictionBlock(profile: PromptDietProfile): string {
  assertProfile(profile);
  if (profile === 'lean') {
    return [
      '## Prediction & Learning',
      'Include "expect" (one observable outcome line) and "confidence" ("sure" | "likely" | "guess") on every action; optional "expectOutcome": "success" | "failure".',
      'On the next action, score the previous prediction in "lastPrediction": {"verdict": "held" | "missed" | "unclear", "learned": "one line"}.',
      'When an expectation relies on shown knowledge (K#), cite "basis": [{"id": "K2", "why": "..."}]. When a pattern (P#) shapes the action, declare "patterns": [{"id": "P1", "why": "..."}]. Predictions, verdicts, and citations feed Scrum replanning and retrospective learning; use replan for material discoveries.',
    ].join('\n');
  }
  return [
    '## Prediction',
    'Every action carries an "expect" field: one line naming the observable outcome you expect, written before the action runs. Comparing what you expected with what happened is how this system learns, so predict routine steps too. State what you actually believe will happen, in terms the result can contradict.',
    '',
    'Beside expect, say how sure you are: "confidence": "sure" | "likely" | "guess". Sure means a miss would surprise you; likely means it probably holds; guess means it could go either way. Honest confidence is what makes a miss informative.',
    '',
    'The real result comes back beside your expectation. Your next action carries your reading of it as "lastPrediction": {"verdict": "held" | "missed" | "unclear", "learned": "one line"} in the same JSON object as its action and expect. Operation success alone does not make a free-text prediction hold, and an expected rejection can. Optionally add "expectOutcome": "success" | "failure".',
    '',
    'Knowledge shown in this prompt carries a short label (K1, K2, ...) and patterns carry (P1, P2, ...). When an expectation rests on an entry, cite it in "basis": [{"id": "K2", "why": "what it told you"}]. When you apply a pattern, declare it in "patterns": [{"id": "P1", "why": "how its Therefore shapes this action"}]. Predictions, verdicts, and citations are kept for Scrum replanning and retrospective learning. Use replan to explain material discoveries and ask relevant collaborators what should change.',
  ].join('\n');
}

export function renderSystemPrimerBlock(profile: PromptDietProfile): string {
  assertProfile(profile);
  if (profile === 'lean') {
    return [
      '## System & Discovery',
      'Everything is an Abject communicating by async messages; capabilities are live and discovered on demand via the ask protocol, Registry structured discovery (search, findCapable, listSummaries, describe), and object manifests.',
      'A failed name lookup only means nothing is registered under that spelling — never that the system lacks a capability. For real-world/host state, run the owning capability rather than querying the Registry.',
    ].join('\n');
  }
  return [
    '## How this system works',
    'Everything here is an Abject: an autonomous object with a manifest (its declared methods and events), a mailbox, and message handlers. Abjects never call each other directly; they communicate only by passing messages, find each other through the Registry, and coordinate by subscribing to each other\'s change events. Every read, write, or action is a message to some Abject addressed by its durable registered name (or AbjectId).',
    '',
    'An Abject\'s capabilities are live, not a fixed list: ask it (the ask protocol) or inspect its manifest via describe to learn what it can do right now. Prefer asking over assuming from a name or a remembered fact. When locating which object provides a capability, use the Registry\'s discovery methods (search, findCapable, listSummaries, describe) rather than guessing names. A name lookup miss only means nothing is registered under that spelling, never that the system lacks a capability.',
    '',
    'The Registry knows this system, not the world: for host, remote, or external state, run the capability owner and read what it reports. Use your own actions first and reach for discovery only for what they do not cover.',
  ].join('\n');
}

export function renderObjectIdentityBlock(profile: PromptDietProfile): string {
  assertProfile(profile);
  if (profile === 'lean') {
    return '## Object Identity\nRegistered names and typeIds are durable across restarts; AbjectId UUIDs are ephemeral. Always reference objects by registered name (and typeId when available).';
  }
  return [
    '## Object identity',
    'Every Abject has two kinds of handle:',
    '- Its registered name (e.g. "GraphViewer") and its typeId are DURABLE — they persist across restarts and always point at the live object.',
    '- Its AbjectId (a UUID) is EPHEMERAL — objects get a fresh AbjectId on restart, so copied UUIDs go stale.',
    '',
    'Reference objects by their registered name wherever possible when writing goals, handoffs, or saved facts.',
  ].join('\n');
}

export function renderPrivateRefusalsBlock(profile: PromptDietProfile): string {
  assertProfile(profile);
  if (profile === 'lean') {
    return '## Private Refusals\nA refusal naming a private conversation or private goal is final; do not route around it. Report the refusal and finish.';
  }
  return [
    '## Private conversations and goals',
    'A refusal that names a private conversation or a private goal is final. The person keeps that content to its own window, and every other route to it (a browser, a screenshot, the shell, files on disk) is closed by their choice. Report the refusal in your result and finish there.',
  ].join('\n');
}

export function renderMemoryToolsBlock(profile: PromptDietProfile): string {
  assertProfile(profile);
  if (profile === 'lean') {
    return [
      '## Memory Tools',
      '- remember: {"action":"remember","title":"...","content":"...","type":"learned|fact|insight|reference","tags":[...]} — persist durable, tested lessons across goals (use goal scratchpad for task-local state; keep "profile" tag for user identity only).',
      '- recall: {"action":"recall","query"|"pattern"|"id"|"tags"|"map"/"page":...} — fetch full entries by id, search memory, or read workspace maps.',
    ].join('\n');
  }
  return [
    '## Memory Tools',
    'Memory carries durable, tested lessons into later unrelated tasks. Keep what a later task could not easily rediscover by looking: what you tested and found to hold, what surprised you, and user preferences. Keep task-local errors and work-in-progress in the goal scratchpad, and reserve the "profile" tag for user identity.',
    '',
    `${FENCE}json`,
    '{ "action": "remember", "title": "short summary", "content": "detailed knowledge", "type": "fact", "tags": ["tag1"] }',
    FENCE,
    'Types: learned, fact, insight, reference.',
    '',
    `${FENCE}json`,
    '{ "action": "recall", "query": "keywords to search" }',
    FENCE,
    'Variants: { pattern }, { id } for a full entry, { tags }, or { map, page/query } for workspace maps. Recall before re-deriving conventions or when fetching full content for a compact pointer.',
  ].join('\n');
}

export function renderAskUserBlock(
  profile: PromptDietProfile,
  opts: { nonBlockingDefault?: boolean } = {},
): string {
  assertProfile(profile);
  const nonBlocking = opts.nonBlockingDefault !== false;
  if (profile === 'lean') {
    return nonBlocking
      ? '## Asking the Person (ask_user)\n{"action":"ask_user","question":"...","choices":[...],"wait":false} returns {request_id, status:"pending"} without blocking sibling TupleSpace tasks; synchronize later via {"action":"ask_user","request_id":"...","wait":true} (or pass wait:true up front when blocking is required). Silence, timeout, or cancellation is NEVER consent.'
      : '## Asking the Person (ask_user)\n{"action":"ask_user","question":"...","choices":[...]} asks the user when a choice changes the outcome or before hard-to-undo external actions. Silence, timeout, or cancellation is NEVER consent.';
  }
  return [
    '## Asking the person (ask_user)',
    `${FENCE}json`,
    nonBlocking
      ? '{ "action": "ask_user", "question": "one clear question", "choices": ["option A", "option B"], "wait": false, "expect": "returns pending request_id" }'
      : '{ "action": "ask_user", "question": "one clear question", "choices": ["option A", "option B"], "expect": "the person answers" }',
    FENCE,
    nonBlocking
      ? 'By default wait is false: ask_user returns { request_id, status: "pending" } immediately so independent parallel tasks on TupleSpace keep running. Synchronize later with { "action": "ask_user", "request_id": "<id>", "wait": true }, or pass wait: true when you must block immediately.'
      : 'The question goes to the person and their answer comes back as this step\'s result.',
    'Ask when the request leaves open a choice that changes the outcome, or before hard-to-undo external actions. Silence, timeout, or cancellation is never consent: never treat a missing or timed-out reply as approval.',
  ].join('\n');
}

export function renderSubmitJobBlock(profile: PromptDietProfile): string {
  assertProfile(profile);
  if (profile === 'lean') {
    return [
      '## Mechanical Pipelines (submit_job)',
      '{"action":"submit_job","description":"...","code":"<js>"} runs sandboxed JS with async call(id, method, payload), dep(name), find(name), and ask(q | nameOrId, q). Always await all four. Use for mechanical multi-step object messaging/filtering; keep return values small (<20k chars).',
    ].join('\n');
  }
  return [
    '## Mechanical pipelines (submit_job)',
    `${FENCE}json`,
    '{ "action": "submit_job", "description": "what it does", "code": "<javascript>" }',
    FENCE,
    'Inside job code you have async call(id, method, payload), dep(name), find(name), and ask(question) / ask(nameOrId, question). Always await all four — omitting await leaves a truthy Promise and breaks missing-object checks.',
    'Use submit_job for mechanical multi-step object messaging, aggregation, or bulk filtering over held payloads. Keep return values small (<20k chars). The job sandbox has object messaging only (no shell, browser, or filesystem). Use exact registered object names; use find(name) when unsure a name exists.',
  ].join('\n');
}

export function renderGoalContextBlock(profile: PromptDietProfile, goalId: string): string {
  assertProfile(profile);
  requireNonEmpty(goalId, 'goalId');
  if (profile === 'lean') {
    return [
      '## Goal & Scrum Context',
      `Goal ID: ${goalId}. Call GoalManager with getGoal, getTasksForGoal, updateProgress, writeGoalData({goalId,key,value}), readGoalData({goalId,key}).`,
      'Read consumed scratchpad keys before relying on them, write all declared produces keys to the scratchpad, and end with done/fail so Scrum coordinates overall goal completion.',
    ].join('\n');
  }
  return [
    '## Goal context',
    `This task belongs to goal ${goalId}. GoalManager owns the goal and shared scratchpad; invoke its methods through your normal call action with goalId:`,
    '- getGoal({goalId}) / getTasksForGoal({goalId, status})',
    '- updateProgress({goalId, message, phase})',
    '- writeGoalData({goalId, key, value}) / readGoalData({goalId, key})',
    '',
    'Read consumed scratchpad keys before relying on them and fulfill every declared produces key via writeGoalData. Finish with your terminal done (or fail) action describing what your task accomplished; the Scrum process decides whether the overall goal is complete, needs more tasks, or failed.',
  ].join('\n');
}

export function renderPruneContextBlock(profile: PromptDietProfile): string {
  assertProfile(profile);
  if (profile === 'lean') {
    return '## Context Pruning (prune_context)\n{"action":"prune_context","dropHandles":["res-1"],"dropBeforeStep":5,"summary":"..."} trims stale observations to keep context lean. System prompt, initial task, last 2 turns, and PredictionRecords are always protected; full unpruned traces stay archived out-of-tree for TaskReviewer.';
  }
  return [
    '## Context Pruning (prune_context)',
    'When earlier observations are no longer needed, emit {"action":"prune_context","dropHandles":["res-1"],"dropBeforeStep":5,"summary":"optional brief note"} to replace stale turns with compact tombstones before automatic compaction triggers.',
    'Guardrails: system prompts, the initial user prompt, the last 2 turns, and all PredictionRecord metadata are never dropped. Every turn is preserved losslessly in an immutable out-of-tree trace archive so TaskReviewer always evaluates the full unpruned execution.',
  ].join('\n');
}

/**
 * Single-injection action vocabulary block for the stable system prefix.
 * In lean mode, omits multi-line examples and emits 1 compact line per action.
 */
export function renderActionVocabularyBlock(
  profile: PromptDietProfile,
  actions: readonly ActionSpecLike[],
): string {
  assertProfile(profile);
  if (actions.length === 0) return '';
  const lines: string[] = ['## Actions'];
  for (const act of actions) {
    requireNonEmpty(act.name, 'action.name');
    const sig = act.params ? `${act.name}(${act.params})` : act.name;
    if (profile === 'lean') {
      lines.push(`- ${sig}: ${act.summary}`);
    } else {
      lines.push(`- ${sig} — ${act.summary}`);
      if (act.example) {
        lines.push(`  Example: ${act.example}`);
      }
    }
  }
  return lines.join('\n');
}

/**
 * Build the complete set of stable static runtime blocks for a given profile.
 * Every block is marked stable: true so it stays inside the cached prompt prefix.
 */
export function buildStaticRuntimeBlocks(
  profile: PromptDietProfile,
  opts: StaticRuntimeBlocksOptions = {},
): PromptBlockLike[] {
  assertProfile(profile);
  const blocks: PromptBlockLike[] = [
    { key: 'response-format', text: renderResponseFormatBlock(profile, { allowBatching: opts.allowBatching }), stable: true },
    { key: 'large-payloads', text: renderLargePayloadsBlock(profile), stable: true },
    { key: 'prediction', text: renderPredictionBlock(profile), stable: true },
    { key: 'system-primer', text: renderSystemPrimerBlock(profile), stable: true },
    { key: 'object-identity', text: renderObjectIdentityBlock(profile), stable: true },
    { key: 'private-refusals', text: renderPrivateRefusalsBlock(profile), stable: true },
    { key: 'memory-tools', text: renderMemoryToolsBlock(profile), stable: true },
    { key: 'ask-user', text: renderAskUserBlock(profile, { nonBlockingDefault: opts.nonBlockingAskUser }), stable: true },
    { key: 'submit-job', text: renderSubmitJobBlock(profile), stable: true },
  ];
  if (opts.includePruneContext !== false) {
    blocks.push({ key: 'prune-context', text: renderPruneContextBlock(profile), stable: true });
  }
  if (opts.goalId) {
    blocks.push({ key: 'goal-context', text: renderGoalContextBlock(profile, opts.goalId), stable: true });
  }
  if (opts.actions && opts.actions.length > 0) {
    blocks.push({ key: 'action-vocabulary', text: renderActionVocabularyBlock(profile, opts.actions), stable: true });
  }
  ensure(blocks.every(b => b.stable && b.text.length > 0), 'all static runtime blocks must be non-empty and stable');
  return blocks;
}

/**
 * Classify each pattern as 'full' or 'pointer' (1-line recall { id } pointer).
 * - In 'full' profile: every pattern renders in full.
 * - In 'lean' profile: all 'assigned' patterns and up to maxFullMatched (default 3)
 *   directly 'matched' patterns render in full; 'linked' patterns (or any with `via`)
 *   and overflow matched patterns render as 1-line recall { id } pointers.
 */
export function classifyPatternPriority(
  patterns: readonly PatternEntryLike[],
  profile: PromptDietProfile,
  opts: PatternDietOptions = {},
): Array<{ pattern: PatternEntryLike; mode: PatternRenderMode }> {
  assertProfile(profile);
  const maxFullMatched = opts.maxFullMatched ?? 3;
  require(Number.isInteger(maxFullMatched) && maxFullMatched >= 0, 'maxFullMatched must be a non-negative integer');

  let fullMatchedUsed = 0;
  return patterns.map((pattern) => {
    if (profile === 'full') {
      return { pattern, mode: 'full' as const };
    }
    const isAssigned = pattern.source === 'assigned';
    if (isAssigned) {
      return { pattern, mode: 'full' as const };
    }
    const isLinked = pattern.source === 'linked' || Boolean(pattern.via);
    if (isLinked) {
      return { pattern, mode: 'pointer' as const };
    }
    if (fullMatchedUsed < maxFullMatched) {
      fullMatchedUsed += 1;
      return { pattern, mode: 'full' as const };
    }
    return { pattern, mode: 'pointer' as const };
  });
}

/**
 * Extract a compact 1-line summary from a pattern's markdown body,
 * preferring the `## Therefore` section when present.
 */
export function extractPatternSummary(content: string, maxChars: number = 140): string {
  require(Number.isInteger(maxChars) && maxChars >= 20, 'maxChars must be an integer >= 20');
  const text = (content ?? '').replace(/\r\n/g, '\n');
  const thereforeMatch = text.match(/^##\s+Therefore\s*\n([\s\S]*?)(?=^##\s+|$)/im);
  const candidateRegion = thereforeMatch ? thereforeMatch[1] : text;
  const lines = candidateRegion
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0 && !l.startsWith('#') && l !== '---');
  const raw = (lines[0] ?? 'Fetch full pattern via recall { id }.').replace(/\s+/g, ' ');
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Render workspace patterns according to the active diet profile while
 * preserving every P# label and pattern id so citations remain intact.
 */
export function renderPatternsBlock(
  patterns: readonly PatternEntryLike[],
  profile: PromptDietProfile,
  opts: PatternDietOptions = {},
): RenderedPatternsResult {
  assertProfile(profile);
  if (patterns.length === 0) {
    return { text: '', fullIds: [], pointerIds: [] };
  }
  const maxSummaryChars = opts.maxSummaryChars ?? 140;
  const classified = classifyPatternPriority(patterns, profile, opts);
  const fullSections: string[] = [];
  const pointerLines: string[] = [];
  const fullIds: string[] = [];
  const pointerIds: string[] = [];

  classified.forEach(({ pattern, mode }, idx) => {
    requireNonEmpty(pattern.id, 'pattern.id');
    requireNonEmpty(pattern.title, 'pattern.title');
    const label = pattern.label ?? `P${idx + 1}`;
    const origin = pattern.source === 'assigned'
      ? 'assigned by the plan'
      : pattern.via
        ? `linked-from: ${pattern.via}`
        : (pattern.source ?? 'matched');

    if (mode === 'full') {
      fullIds.push(pattern.id);
      const block: string[] = [
        `### PATTERN: ${pattern.title} (${origin}) [${label}] (id=${pattern.id})`,
        pattern.content.trim(),
      ];
      if (pattern.counterexamples && pattern.counterexamples.length > 0) {
        block.push(`Recent counterexamples: ${pattern.counterexamples.join(' | ')}`);
      }
      fullSections.push(block.join('\n'));
    } else {
      pointerIds.push(pattern.id);
      const summary = extractPatternSummary(pattern.content, maxSummaryChars);
      pointerLines.push(
        `- [${label}] ${pattern.title} (id=${pattern.id}; ${origin}): ${summary} — recall {"id":"${pattern.id}"}`,
      );
    }
  });

  const parts: string[] = ['## Patterns'];
  if (profile === 'lean') {
    parts.push('Cite applied patterns by P# in "patterns"; fetch pointer patterns via recall {"id":"<id>"}.');
  } else {
    parts.push('Apply patterns whose context holds for this task, and declare each one by P# label on the actions it shapes.');
  }
  if (fullSections.length > 0) {
    parts.push(fullSections.join('\n\n'));
  }
  if (pointerLines.length > 0) {
    parts.push(['### On-Demand Patterns', ...pointerLines].join('\n'));
  }
  return {
    text: parts.join('\n\n'),
    fullIds,
    pointerIds,
  };
}

/**
 * Render compact 1-line skill summaries (for SkillAgent prompt assembly),
 * deferring full skill and MCP tool schemas to on-demand reads.
 */
export function formatCompactSkillSummaries(
  skills: readonly SkillSummaryLike[],
  opts: { includeDisabled?: boolean; maxDescChars?: number } = {},
): string {
  const includeDisabled = opts.includeDisabled === true;
  const maxDescChars = opts.maxDescChars ?? 110;
  require(Number.isInteger(maxDescChars) && maxDescChars >= 20, 'maxDescChars must be an integer >= 20');

  const filtered = skills.filter(s => includeDisabled || s.enabled !== false);
  if (filtered.length === 0) return '';

  const lines = filtered.map((skill) => {
    requireNonEmpty(skill.name, 'skill.name');
    const clean = (skill.description ?? '').replace(/\s+/g, ' ').trim();
    const desc = clean.length <= maxDescChars
      ? clean
      : `${clean.slice(0, maxDescChars - 1).trimEnd()}…`;
    const tag = skill.source ? ` [${skill.source}]` : '';
    return `- ${skill.name}${tag}: ${desc}`;
  });
  return [
    '## Available Skills (read full instructions/schemas on demand)',
    ...lines,
  ].join('\n');
}

/**
 * Build the request-time ephemeral tail overlay appended in forModel().
 * Keeps dynamic per-turn status, goal notes, knowledgeInView, prune_context
 * hint, _reparse-only vocabulary reminder, and resource footer at the tail
 * so earlier prompt/conversation prefixes stay byte-identical for KV caching.
 */
export function buildEphemeralTailOverlay(input: EphemeralTailOverlayInput): string {
  const threshold = input.pruneNudgeThreshold ?? 0.4;
  require(Number.isFinite(threshold) && threshold >= 0 && threshold <= 1, 'pruneNudgeThreshold must be in [0, 1]');

  const lines: string[] = [];
  if (input.goalNotesLine && input.goalNotesLine.trim().length > 0) {
    lines.push(input.goalNotesLine.trim());
  }
  if (input.knowledgeInView && input.knowledgeInView.length > 0) {
    lines.push(`In view: ${input.knowledgeInView.join(', ')}. Cite K# in "basis" and P# in "patterns" when used.`);
  }
  if (typeof input.budgetRatio === 'number' && Number.isFinite(input.budgetRatio) && input.budgetRatio >= threshold) {
    const pct = Math.round(input.budgetRatio * 100);
    lines.push(`Context budget at ${pct}%: use prune_context to drop stale handles/steps if no longer needed (lossless trace remains archived).`);
  }
  if (shouldInjectVocabularyReminder({ isReparseRetry: input.isReparseRetry }) && input.reparseVocabulary?.trim()) {
    lines.push(input.reparseVocabulary.trim());
  }
  if (input.extraLines && input.extraLines.length > 0) {
    for (const extra of input.extraLines) {
      if (extra.trim().length > 0) lines.push(extra.trim());
    }
  }
  if (input.resourceFooter && input.resourceFooter.trim().length > 0) {
    lines.push(input.resourceFooter.trim());
  }
  return lines.join('\n');
}

/**
 * Attach an ephemeral tail overlay to a cloned message list for a single LLM
 * call without mutating the caller's conversation array or message objects.
 */
export function applyEphemeralTailOverlay<T extends ChatMessageLike>(
  messages: readonly T[],
  overlayText: string,
): T[] {
  require(Array.isArray(messages), 'messages must be an array');
  const trimmed = overlayText.trim();
  if (trimmed.length === 0) {
    return messages.slice();
  }
  if (messages.length === 0) {
    return [{ role: 'user', content: trimmed } as unknown as T];
  }
  const cloned = messages.slice();
  const lastIdx = cloned.length - 1;
  const last = cloned[lastIdx];
  if (last.role === 'user') {
    if (typeof last.content === 'string') {
      const sep = last.content.length > 0 ? '\n\n' : '';
      cloned[lastIdx] = { ...last, content: `${last.content}${sep}${trimmed}` };
    } else if (Array.isArray(last.content)) {
      cloned[lastIdx] = {
        ...last,
        content: [...last.content, { type: 'text', text: `\n\n${trimmed}` }],
      };
    } else {
      cloned.push({ role: 'user', content: trimmed } as unknown as T);
    }
  } else {
    cloned.push({ role: 'user', content: trimmed } as unknown as T);
  }
  return cloned;
}

/** Split prompt blocks into cache-stable prefix blocks and volatile tail blocks. */
export function partitionPromptBlocks(
  blocks: readonly PromptBlockLike[],
): { stable: PromptBlockLike[]; volatile: PromptBlockLike[] } {
  const stable: PromptBlockLike[] = [];
  const volatile: PromptBlockLike[] = [];
  for (const b of blocks) {
    if (b.stable) stable.push(b);
    else volatile.push(b);
  }
  return { stable, volatile };
}

/** Measure total, stable, and volatile character/token budgets across prompt blocks. */
export function measurePromptBlocks(blocks: readonly PromptBlockLike[]): PromptDietMeasurement {
  let stableChars = 0;
  let volatileChars = 0;
  for (const b of blocks) {
    if (b.stable) stableChars += b.text.length;
    else volatileChars += b.text.length;
  }
  const totalChars = stableChars + volatileChars;
  return {
    totalChars,
    estimatedTokens: Math.ceil(totalChars / 4),
    stableChars,
    volatileChars,
    blockCount: blocks.length,
  };
}

/** Compare static runtime block sizes between 'full' and 'lean' profiles. */
export function compareStaticPromptDiet(
  opts: StaticRuntimeBlocksOptions = {},
): StaticDietComparison {
  const fullBlocks = buildStaticRuntimeBlocks('full', opts);
  const leanBlocks = buildStaticRuntimeBlocks('lean', opts);
  const leanByKey = new Map(leanBlocks.map(b => [b.key, b.text.length]));

  const perBlock = fullBlocks.map((fb) => {
    const fullLen = fb.text.length;
    const leanLen = leanByKey.get(fb.key) ?? 0;
    const ratio = fullLen > 0 ? (fullLen - leanLen) / fullLen : 0;
    return {
      key: fb.key,
      fullChars: fullLen,
      leanChars: leanLen,
      reductionRatio: ratio,
    };
  });

  const fullChars = fullBlocks.reduce((acc, b) => acc + b.text.length, 0);
  const leanChars = leanBlocks.reduce((acc, b) => acc + b.text.length, 0);
  const savedChars = fullChars - leanChars;
  const reductionRatio = fullChars > 0 ? savedChars / fullChars : 0;
  ensure(fullChars >= leanChars, 'lean profile should not exceed full profile');
  return {
    fullChars,
    leanChars,
    savedChars,
    reductionRatio,
    perBlock,
  };
}
