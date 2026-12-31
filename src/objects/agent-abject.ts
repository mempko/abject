/**
 * AgentAbject — concrete agent runtime service.
 *
 * Agents register with this singleton service, providing their identity and
 * configuration. AgentAbject manages the observe→think→act state machine,
 * LLM conversation management, JSON action parsing, and job orchestration.
 * It calls back registered agents for domain-specific work (agentObserve, agentAct).
 *
 * Users can list all agents and send tasks to any of them.
 * User-created ScriptableAbjects can register as agents too — they just need
 * to implement agentObserve and agentAct message handlers.
 */

import type { ExecutionProvenance } from '../llm/execution-context.js';
import { errorDetails } from '../core/permission-outcome.js';
import { describeMessages, protocolText, protocolNumber, protocolObject } from '../core/protocol-description.js';
import { encodeAgentState, decodeAgentState } from '../core/agent-session-codec.js';
import type { SessionRecord } from './task-session.js';
import Ajv from 'ajv';
import { AbjectId, AbjectMessage, InterfaceId } from '../core/types.js';
import { withKeyedLock } from '../core/keyed-lock.js';
import { Abject, type PromptOutcome } from '../core/abject.js';
import { cleanChoices } from '../core/choices.js';
import { request, event } from '../core/message.js';
import {
  require,
  ensure,
  invariant,
  requireDefined,
  requireNonEmpty,
  requireNonNegative,
} from '../core/contracts.js';
import type { JobResult } from './job-manager.js';
import { classifyPatternPriority } from './prompt-diet.js';
import {
  PendingQuestionTracker,
  SILENCE_IS_NOT_CONSENT_NOTICE,
  DECLINED_CONSENT_NOTICE,
  type DialogOutcomeInput,
  type QuestionResolution,
} from './pending-questions.js';
import {
  TaskTelemetryAccumulator,
  type TaskTelemetrySnapshot,
  type TurnTelemetrySample,
} from './agent-cache-telemetry.js';
import {
  TaskTraceArchive,
  TraceArchiveStore,
} from './trace-archive.js';
import {
  CompactionCircuitBreaker,
  classifyProviderFault,
  hasImageParts,
  repairToolPairs,
  stripImages,
  stripReasoning,
  type CompactionCircuitBreakerSnapshot,
  type HealableMessage,
} from './message-healing.js';
import { PROFILE_TAG } from '../core/knowledge.js';
import type { EntryEvidence } from '../core/learning.js';
import { confidenceOf, contextKey, isReadOperation, type Confidence } from '../core/surprise.js';
import type { ContentPart } from '../llm/provider.js';
import { truncateText, conversationTextChars, enforceConversationCharBudget, isContextOverflowError, promptTokensOf, anchoredConversationChars } from '../llm/provider.js';
import type { ContextAnchor } from '../llm/provider.js';
import type { TierCapabilities } from './llm-object.js';
import { Log } from '../core/timed-log.js';
import { choiceOf, noulOf, scoreOf, topLevel, type DecisionQuestion } from '../llm/decision.js';
import {
  predictionQuestions, progressQuestions, stopQuestions, failureQuestions, completionQuestions,
  finalDispositionQuestions, relevanceQuestions, delegationQuestions, FAILURE_GUIDANCE, type FailureKind,
  criterion, instruction,
} from '../core/decision-questions.js';
import { CHARS_PER_TOKEN, SOFT_BUDGET_FRACTION, HARD_BUDGET_FRACTION, FALLBACK_CONVERSATION_CHARS, conversationBudget } from '../llm/context-window.js';
import { isPrivatePayload, shown, PRIVATE_REMEMBER_REFUSAL, PRIVATE_REFUSAL_GUIDANCE } from '../core/privacy.js';

const log = new Log('AgentAbject');

// ─── Shared types ────────────────────────────────────────────────────

export type AgentPhase = 'idle' | 'observing' | 'thinking' | 'acting' | 'done' | 'error';

export interface AgentAction {
  action: string;
  reasoning?: string;
  /**
   * One line stating the observable outcome the agent expects this action to
   * produce, written BEFORE the action runs. Optional and never enforced: it
   * exists so the agent commits to a claim the result can contradict, which
   * turns each step into a check on the agent's model of the system.
   */
  expect?: string;
  /** Optional machine-checkable expectation, separate from domain success. */
  expectOutcome?: 'success' | 'failure';
  /** How sure the agent is of `expect`: 'sure' | 'likely' | 'guess' (read with confidenceOf). */
  confidence?: string;
  /** The agent's reading of its previous prediction, now that the result is in view. */
  lastPrediction?: { verdict?: string; learned?: string };
  /** Knowledge entries this action's expectation rests on, by label (K1, P2) or id, with why. */
  basis?: Array<{ id: string; why: string }>;
  [key: string]: unknown;
}

export interface AgentActionResult {
  success: boolean;
  data?: unknown;
  error?: string;
  /**
   * Bulk text the agent may want to read but should not be forced to read
   * whole: an HTTP body, a file, a scraped page.
   *
   * Kept out of `data` deliberately. Anything in `data` is JSON-stringified
   * into the conversation, so a body placed there arrives escaped, and a
   * search for `"temperature"` would have to match `\\"temperature\\"`
   * instead. Handed over here it is stored verbatim, so the chunk reader
   * greps and outlines the real text.
   */
  payload?: string;
  /** An explicitly requested, bounded page should be delivered in full. */
  payloadMode?: 'page';
  /**
   * Set by the runtime once `payload` has been stored, at which point the
   * raw text is dropped so bulk never rides along in task state or events.
   */
  payloadId?: string;
}

/**
 * A conversation message as AgentAbject stores it: an LLMMessage with a
 * loose `role` (the runtime carries roles the provider layer narrows later)
 * plus the optional prompt-cache marker, which rides through to the provider.
 */
export interface AgentMessage {
  role: string;
  content: string | ContentPart[];
  /** Set on the stable system message; see LLMMessage.cacheBreakpoint. */
  cacheBreakpoint?: boolean;
  /** Runtime-owned replacement for an already-observed page, never an LLM summary. */
  retainedPage?: { payloadId: string; compact: string; seen?: boolean; rangeKey?: string };
  /** Body was replaced by an elision stub at the soft budget threshold.
   *  Marks it so a later pass doesn't elide an already-elided message. */
  elided?: boolean;
  /**
   * A step's observation, until the next one arrives. The runtime header
   * (task line, notes, retained evidence) is restated on every step, so an
   * older copy is cut back to its step line; a `current` observation was
   * only the state as of its step, and its body goes too.
   */
  stepObservation?: { stepLine: string; headerChars: number; current: boolean };
}

/**
 * The size at which text stops being something to paste and starts being
 * something to navigate.
 *
 * Exported so an agent deciding whether to hand bulk over as `payload` uses
 * the same number the runtime uses to decide whether to store it, rather
 * than each side keeping its own copy to drift apart.
 */
export const LARGE_PAYLOAD_CHARS = 8000;

/** What an agent's observe callback returns. */
export interface ObserveReply {
  observation: string;
  llmContent?: ContentPart[];
  /** LLM tier hint for the think step that follows. */
  tier?: string;
  /**
   * Set when this observation is BULK — a scraped page, a fetched body —
   * rather than a composed briefing. Only then may an oversized observation
   * be held back and read in chunks.
   *
   * It is opt-in because size alone does not tell the two apart, and getting
   * it wrong is expensive in the wrong direction: a long briefing is long
   * because the agent needs all of it, and handing it over as something to
   * search made one agent spend three LLM calls grepping its own briefing
   * for the affordances it plans with.
   */
  chunkable?: boolean;
  /**
   * Set when this observation only reports the state as of this step (a
   * status, a gate, what changed so far), so the next observation replaces
   * it. Once a newer one arrives the runtime keeps only its step line, rather
   * than carrying every step's copy of the same report in the conversation.
   */
  current?: boolean;
}

/**
 * Package an act callback's string result so bulk takes the payload channel.
 *
 * Agents that funnel every action into one string result share this rather
 * than each deciding what "too big" means and how to hand it over.
 */
export function bulkAwareResult(text: string): AgentActionResult {
  if (text.length <= LARGE_PAYLOAD_CHARS) return { success: true, data: text };
  return { success: true, data: { chars: text.length }, payload: text };
}

/**
 * What an agent should carry into its NEXT observation for a result it just
 * returned.
 *
 * Several agents echo their last result as the following observation, which
 * means a large one is paid for twice: once as the action result and again
 * as the observation quoting it back. The action result is already in the
 * conversation, as a searchable handle when it was big, so point at it
 * instead of repeating it.
 */
export function resultEcho(text: string): string {
  if (text.length <= LARGE_PAYLOAD_CHARS) return text;
  return `(${text.length.toLocaleString()} chars — the full result is in the action result above; reach the rest of it with read_chunk.)`;
}

/**
 * A payload too large to put in the conversation whole, kept intact and
 * addressed by id.
 *
 * The alternative was clipping it, which loses the middle silently: the
 * agent cannot tell that anything is missing, cannot get it back, and
 * reasons over an amputated copy as though it were the whole thing. Holding
 * it and handing over a handle keeps the agent in charge of how much it
 * reads and in what order.
 */
interface StoredPayload {
  id: string;
  text: string;
  /** Where it came from, for the handle's wording ('observation' | 'result'). */
  kind: string;
  storedAt: number;
}

/**
 * One named piece of a system prompt, classified by whether it survives
 * unchanged from one task to the next.
 *
 * Assembly keeps the pieces in reading order and then partitions them, so
 * every stable piece lands in a single prefix that is byte-identical across
 * an agent's tasks and can be served from the provider's prompt cache, while
 * anything task-specific follows the cache breakpoint. Ordering by
 * volatility is what makes the prefix reusable at all: one per-task sentence
 * early in the prompt invalidates everything after it.
 *
 * `stable` is a claim about bytes, not about importance. Content that varies
 * between tasks pays a cache-write premium and is never read back, so when
 * in doubt classify it volatile.
 */
interface PromptBlock {
  key: string;
  content: string;
  stable: boolean;
}

/**
 * One stated prediction paired with what actually happened. Collected per task
 * and handed to the post-task reviewer, which mines the divergences: a step
 * where the agent's expectation and reality parted is where its model of the
 * system was wrong, and that is exactly the durable lesson worth keeping.
 *
 * `missed` is set only where the framework can PROVE the prediction failed
 * (the agent predicted an outcome and the action errored). Semantic agreement
 * between a natural-language expectation and a result payload is left to the
 * reviewer, which reads both.
 */
export interface PredictionRecord {
  execution?: ExecutionProvenance;
  step: number;
  action: string;
  expect: string;
  outcome: 'success' | 'failure' | 'unknown';
  verdict?: 'supported' | 'contradicted' | 'unresolved';
  actualRef?: string;
  predictedAt?: number;
  observedAt?: number;
  /** Runtime verdict compares operation status only, never the free-text claim. */
  verdictScope?: 'operation-status';
  semanticVerdict?: 'unresolved';
  /**
   * A decision model's judgment of the free-text prediction against the
   * result (site agent.prediction). Advisory evidence for the reviewer, kept
   * apart from its own assessment.
   */
  decisionVerdict?: { verdict: string; confidence: number; probabilities: Record<string, number>; emulated: boolean };
  patterns?: Array<{ id: string; revision?: number; applicationRef?: string; provenanceError?: string; why: string }>;
  /**
   * Knowledge entries the prediction rested on, as the agent cited them, with
   * the version it was shown when that is known. A miss points at these first;
   * a held prediction confirms them.
   */
  basis?: Array<{ id: string; why: string; knowledgeRef?: string }>;
  /**
   * The agent's own reading of this prediction, given with its next action
   * while the whole result was still in view. The reviewer audits it rather
   * than reconstructing the comparison from excerpts.
   */
  selfAssessment?: { verdict: 'held' | 'missed' | 'unclear'; learned?: string; at: number };
  /** True when the action failed, which contradicts any expectation of it working. */
  missed?: boolean;
  /** Short rendering of the actual result, so the reviewer sees both sides. */
  actual?: string;
  /** How sure the agent said it was, beside `expect`. */
  confidence?: Confidence;
  /** The context the prediction was made in (surprise.ts contextKey), for the learning curve. */
  contextKey?: string;
  /**
   * For a prediction that cited no basis: the shown entries and selected
   * patterns whose words overlap its expectation most, as leads for the
   * reviewer when it has to say which belief a miss came from.
   */
  basisCandidates?: BasisCandidate[];
}

/** A belief an uncited prediction may have rested on, found by word overlap. */
export interface BasisCandidate {
  id: string;
  kind: 'entry' | 'pattern';
  knowledgeRef?: string;
  score: number;
}

export interface AgentTaskState {
  execution?: ExecutionProvenance;
  id: string;
  phase: AgentPhase;
  step: number;
  maxSteps: number;
  task: string;
  observation?: string;
  action?: AgentAction;
  lastResult?: AgentActionResult;
  result?: unknown;
  error?: string;
  llmMessages: AgentMessage[];
  timeout: number;
  /** Rolling log of action signatures (action:target:method:errorClass) for loop detection. */
  actionHistory?: string[];
  /** Evidence novelty is separate from message success; no extra model call. */
  progressHistory?: Array<{ fingerprint: string; kind: 'evidence' | 'action' | 'narration'; success: boolean; novel: boolean }>;
  activity?: { actions: number; evidenceReads: number; repeatedEvidence: number; progressUpdates: number; failures: number };

  /** Signatures already nudged about, so the loop-detection steer fires once per pattern. */
  nudgedSignatures?: string[];
  /** Line ranges read per file path since the last edit/write to that path, for repeated-read loop steering. */
  fileReadHistory?: Record<string, Array<{ start: number; end: number; count: number }>>;
  /** Run of consecutive identical failures — same signature AND same error.
   *  Cleared by any success, any different failure, and any denial. */
  failStreak?: { signature: string; error: string; count: number };
  /** Set when the failure streak reaches the terminate threshold; the state
   *  machine turns it into a `fail` with a diagnosis of its own. */
  stalled?: { action: string; count: number; error: string };
  /** The run ended on a stall rather than on the step budget. Distinct from
   *  maxStepsReached so a reviewer can tell "wedged on one failing action"
   *  from "ran out of room", which call for different lessons. */
  stalledOut?: boolean;
  /** Step-budget extensions granted so far (progress-aware; capped at MAX_STEP_EXTENSIONS). */
  extensionsGranted?: number;
  /** Reparse retries taken so far; the first FREE_REPARSE_STEPS of them do not consume step budget. */
  reparseCount?: number;
  /** Latest per-task token/cache/cost/elapsed telemetry snapshot. */
  telemetry?: TaskTelemetrySnapshot;
  /** Compact single-line resource footer formatted from telemetry. */
  resourceFooter?: string;
}

export interface AgentTaskOptions {
  maxSteps?: number;
  timeout?: number;
}

// ─── Agent Config ────────────────────────────────────────────────────

export interface TerminalActionConfig {
  /** Execute through agentAct and require its acknowledgement before finishing. */
  execute?: boolean;
  type: 'success' | 'error';
  resultFields?: string[];
  /**
   * Set when this terminal's content is addressed TO the user — a question
   * they are expected to answer — so the agent's own narration cannot stand
   * in for it. Everywhere else an empty result field falls back to
   * `reasoning`, which is where agents are told to put narration.
   */
  ownContentRequired?: boolean;
}

export interface AgentConfig {
  maxSteps?: number;
  /**
   * How many of this agent's tasks may run at once.
   *
   * An agent is a single object, so raising this only makes sense when its
   * per-task state is keyed by taskId and the things it writes are ordered
   * (see keyed-lock.ts). Every built-in agent meets both conditions; a
   * user-authored agent that keeps one task's state in instance fields should
   * set this to 1.
   */
  maxConcurrentTasks?: number;
  timeout?: number;
  pinnedMessageCount?: number;
  maxConversationMessages?: number;
  /** Charge retrospective or other follow-up reasoning to its originating goal. */
  budgetGoalId?: string;
  /** Explicit project/environment identity for scoped knowledge retrieval. */
  knowledgeScope?: string;
  queueName?: string;
  directExecution?: boolean;
  skipFirstObservation?: boolean;
  /**
   * Think tier for step 0 when skipFirstObservation is set. Without an
   * observation there is no observe hint, so the first think would fall to
   * the 'smart' default; agents that skip observation name their tier here.
   */
  firstThinkTier?: string;
  terminalActions?: Record<string, TerminalActionConfig>;
  intermediateActions?: string[];
  /**
   * The agent's full action vocabulary, for the per-step reminder placed at
   * the end of every prompt. Optional: when omitted the runtime derives it
   * from the agent's prompt (JSON examples and action tables). Never a gate;
   * the agent's act handler still judges every action it receives.
   */
  actions?: string[];
  fallbackActionName?: string;
  /** Receiver-owned completion check, run before any success is published. */
  completionMethod?: string;
  snapshotMethod?: string;
  restoreMethod?: string;
}

/** Resolved config with all defaults filled in. */
interface ResolvedAgentConfig {
  maxSteps: number;
  maxConcurrentTasks: number;
  timeout: number;
  pinnedMessageCount: number;
  maxConversationMessages: number;
  /** Charge retrospective or other follow-up reasoning to its originating goal. */
  budgetGoalId?: string;
  /** Explicit project/environment identity for scoped knowledge retrieval. */
  knowledgeScope?: string;
  queueName?: string;
  directExecution: boolean;
  skipFirstObservation: boolean;
  firstThinkTier?: string;
  terminalActions: Record<string, TerminalActionConfig>;
  intermediateActions: string[];
  actions?: string[];
  fallbackActionName: string;
  completionMethod?: string;
  snapshotMethod?: string;
  restoreMethod?: string;
}

// ─── Registration State ──────────────────────────────────────────────

interface RegisteredAgent {
  agentId: AbjectId;
  name: string;
  description: string;
  systemPrompt?: string;
  config: ResolvedAgentConfig;
  /** Whether this agent can execute tasks from TupleSpace. Agents that only create tasks (like Chat) set this to false. */
  canExecute: boolean;
  /**
   * Whether planners poll this agent for contributions. Advisory agents that
   * cannot execute may still join planning; an internal agent whose answer to
   * every planning poll is PASS sets this to false instead of paying an LLM
   * call per poll to say so.
   */
  joinsPlanning: boolean;
  registeredAt: number;
}

/**
 * One task queued for execution on a specific agent. A QueuedTask carries
 * everything needed to call `startTask` when the agent's queue runner pops it
 * — meaning the queue is a simple buffer of fully-prepared task descriptions,
 * not a planning surface. ScrumMaster fills queues from each scrum's plan;
 * AgentAbject pops from each queue one task at a time per agent.
 */
interface QueuedTask {
  taskId: string;
  task: string;
  /**
   * How much work waits on this task, supplied by whoever planned the graph.
   * Higher runs first when slots are scarce. Absent means zero, so a caller
   * that knows nothing about a graph is simply never preferred.
   */
  priority?: number;
  systemPrompt?: string;
  taskPrompt?: string;
  initialMessages?: AgentMessage[];
  config?: Partial<AgentConfig>;
  responseSchema?: Record<string, unknown>;
  goalId?: string;
  dispatchTupleId?: string;
  callerId: AbjectId;
  enqueuedAt: number;
  /**
   * Opaque task-specific data forwarded to the agent's executeTask `data`
   * field (e.g. ScrumMaster passes `{ target }` so an authoring agent works
   * on a known existing object). AgentAbject does not interpret it.
   */
  data?: Record<string, unknown>;
  /** Work for a private conversation's goal (see src/core/privacy.ts). */
  private?: boolean;
}

/** What one think-step call returns from the LLM object's `stream`. */
interface LLMThinkResult {
  content: string;
  stopReason?: string;
  execution?: ExecutionProvenance;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
    costUsd?: number;
  };
}

/**
 * Permission grant each task runs under, by task id (docs/design/permission-modes.html §6).
 * Set from startTask's grantId or from GoalManager's admitTask reply; sent with
 * the task's step jobs so JobManager's invocation context carries it to
 * capabilityCaller. An entry is removed when its task finishes; a goal task's
 * grant is then released through GoalManager, which derived it (a chat turn's
 * grant is revoked by its Chat).
 */
const taskGrantIds = new Map<string, string>();

interface TaskEntry {
  /**
   * The conversation budget of the model this task last thought on, from
   * LLM's getContextBudget. What one step may show (a job result, an
   * observation, a chunk) scales with it; until it is known the fixed
   * floors apply.
   */
  contextBudget?: { soft: number; hard: number };
  knowledgeScopes?: string[];
  refreshKnowledgePrompt?: boolean;
  parentTaskId?: string;
  delivery?: SessionRecord['outbox'][number];
  sessionId?: string;
  sessionRevision?: number;
  outstandingOperation?: unknown;
  admissionKey?: string;
  candidateAccepted?: boolean;
  settling?: boolean;
  acceptanceEvidence?: unknown;
  state: AgentTaskState;
  agentId: AbjectId;
  callerId: AbjectId;
  config: ResolvedAgentConfig;
  /**
   * The agent's own instructions, expected to be identical for every task it
   * runs; it heads the cacheable prefix. Anything the agent needs to say
   * about THIS task belongs in `taskPrompt`, where it costs nothing to vary.
   */
  systemPrompt: string;
  /** Action names documented for this task's agent, computed once per task
   *  from its prompt plus the runtime's own verbs. Feeds the per-step
   *  reminder only; it is never a gate. */
  vocabulary?: string[];
  /** Per-task addendum from the caller, placed after the cache breakpoint. */
  taskPrompt?: string;
  /**
   * Extra words the knowledge recall searches with, beside the task text: a
   * caller's conversation context (Chat sends the recent user turns), and the
   * goal's own title and description for a goal task, so recall matches the
   * user's words and not only a planner's paraphrase.
   */
  recallContext?: string;
  goalRecallText?: string;
  /**
   * The user's notes on this task's goal, oldest first: those in the briefing
   * at task start, then each one GoalManager forwards while the task runs
   * (goalNote). The planner wrote the task before the newer ones, so they are
   * the user's latest word on it.
   */
  goalNotes?: Array<{ note: string; at: number }>;
  /** How many of goalNotes the conversation has already shown the model. */
  goalNotesShown?: number;
  /**
   * How many leading system messages the conversation opens with (one for
   * the cacheable prefix, one for the volatile remainder, or fewer when a
   * half is empty). Trimming reads this instead of assuming a single system
   * message, so the pinned window still reaches the first real turn.
   */
  systemMessageCount?: number;
  /**
   * Assembled prompt block keys in order, volatile ones suffixed '*'.
   * Diagnostics only: it makes "what is in this agent's prompt, and what is
   * keeping it out of the cache" answerable without dumping 40KB of text.
   */
  promptBlockKeys?: string[];
  initialMessages?: AgentMessage[];
  lastObservationLlmContent?: ContentPart[];
  /** LLM tier hint from the last observe callback (e.g. 'fast', 'balanced'). */
  observeTier?: string;
  /** Decisions about the step just taken, collected (bounded) before the next think. */
  pendingJudgment?: Promise<string[]>;
  /** Hints from a judgment that outlasted its wait, carried into the following think. */
  lateJudgment?: string[];
  /** Emulated failure judgments spent on this task (capped: each is a chat-model call). */
  emulatedFailureJudgments?: number;
  /** The latest progress verdict (site agent.progress): score level 0-4 and its probability. */
  progressVerdict?: { level: number; p: number; step: number };
  /** Set when the stop site, at act, judged the run should end with a diagnosis. */
  stopJudgment?: string;
  /** An identical action to retry once without a think, after a judged-transient failure. */
  retryCandidate?: { action: AgentAction; key: string };
  /** Consecutive think-tier verdicts of "routine", for hysteresis before a downgrade. */
  routineStreak?: number;
  /** JSON Schema for structured result validation. */
  responseSchema?: Record<string, unknown>;
  /** Goal ID for cross-agent progress tracking via GoalManager. */
  goalId?: string;
  /** Set when task came from dispatch (the parent goal). */
  incomingGoalId?: string;
  /**
   * KnowledgeBase entries injected into this task's system prompt at init.
   * The post-task reviewer reads these to judge which entries actually
   * helped (markUseful), closing the usefulness feedback loop.
   */
  injectedKnowledge?: Array<{ id: string; title: string; source?: 'profile' | 'relevant' | 'pattern'; content?: string; knowledgeRef?: string }>;
  /** Receipts for pattern content actually delivered, never model-authored. */
  patternSelections?: Record<string, string>;
  /**
   * Short labels for the knowledge shown in this task's prompt, label to
   * entry id: `K1`, `K2`, ... for entries and `P1`, ... for patterns. A model
   * copies `K2` reliably where it garbles a long id, so citations use the
   * labels and the runtime maps them back before anything is recorded.
   */
  knowledgeLabels?: Record<string, string>;
  /**
   * Set for a check task (dispatch data `check: true`): a step the planner
   * staged to test a belief before acting on it. It may only read; the
   * runtime refuses its actions that change things, and JobManager and
   * PermissionBroker read this through getTaskStatus.
   */
  readOnly?: boolean;
  /**
   * Set for a private conversation's work (startTask/enqueueTask `private:
   * true`, or work asked or delegated from a private task). Restriction only:
   * nothing of it is checkpointed or learned, its LLM calls and decisions
   * carry `private: true`, its reads answer only its circle, and its
   * broadcasts carry no content. It runs only on built-in agents.
   */
  private?: boolean;
  /** A private task whose goal was forgotten while it ran: dropped when its loop ends. */
  forgotten?: boolean;
  /**
   * Patterns the goal's plan assigned to this task, with the planner's reason.
   * They reach the prompt beside the woven ones, so the agent applies them
   * knowingly and its declarations carry a selection receipt.
   */
  assignedPatterns?: Array<{ id: string; why: string }>;
  /** Compact "tag (count), ..." line of the KB's tag vocabulary at init. */
  knownTagsLine?: string;
  /**
   * Predictions this task's agent stated before acting, paired with the
   * outcome. Bounded by the step budget. Read by the post-task reviewer
   * through getTaskTranscript.
   */
  predictions?: PredictionRecord[];
  pendingPrediction?: { step: number; action: AgentAction; at: number; confidence?: Confidence; contextKey?: string; basisCandidates?: BasisCandidate[] };
  /** Whether the last observe callback declared its observation as bulk. */
  observationChunkable?: boolean;
  /** Whether the last observe callback declared its observation as state-only (ObserveReply.current). */
  observationCurrent?: boolean;
  /** Oversized observations/results held whole, addressed by read_chunk. */
  payloads?: StoredPayload[];
  /** Older bodies retained by TaskSession; references survive compaction/resume. */
  archivedPayloads?: Record<string, { sessionId: string; chars: number; kind: string }>;
  /** Monotonic counter behind payload ids, so an id is never reused. */
  payloadSeq?: number;
  /**
   * Set when the state machine has actually exited. Cancellation flips
   * state.phase to 'error' while the loop may still be parked in an await,
   * so phase alone can't authorize releasing or reviewing the entry; a
   * released-under-running-machine entry makes the zombie's next step throw
   * and re-fire terminal signals for a deleted task.
   */
  finished?: boolean;
  /** TupleSpace tuple id of the goal task this entry is executing (when dispatched). Enables scratchpad contract injection for the current task. */
  dispatchTupleId?: string;
  /** Last time this task's stream emitted a keep-alive, for per-task throttling. */
  lastStreamProgressTs?: number;
  /** Last task-tagged keep-alive sent to the caller (see keepCallerAlive). */
  lastCallerKeepAliveTs?: number;
  /** Consecutive LLM responses that failed to parse into a valid action. Reset on every successful parse. */
  parseFailures?: number;
  /** Consecutive LLM streams that returned empty content. Reset on every non-empty response. */
  emptyResponses?: number;
  /** Consecutive truncated terminal responses (cut off mid-generation). Reset on every complete response. */
  truncationRetries?: number;
  /** A reading of the last prediction the model sent with no action; it rides on the next action. */
  carriedReading?: AgentAction['lastPrediction'];
  /** Prompt-length rejections recovered by recompacting and retrying, for
   *  this task's lifetime. Not reset: a task needing this twice has an
   *  oversized part that compaction cannot reach. */
  overflowRecoveries?: number;
  /**
   * What the model reported for the prompt it was last sent. The next budget
   * check starts from that measured count and estimates only what was added
   * since, so the soft/hard thresholds track real tokens instead of a fixed
   * chars-per-token guess. Not checkpointed: a resumed task simply starts
   * from the char estimate again until its first call lands.
   */
  contextAnchor?: ContextAnchor;
  /** Actions 2..N from a multi-action LLM response, drained in order by the thinking phase without an LLM round-trip between them. Replaced on every parse; discarded on failure or max-steps. */
  pendingActions?: AgentAction[];
  /** Per-task token, prompt-cache, cost, and wall-time telemetry accumulator. */
  telemetry?: TaskTelemetryAccumulator;
  /** Per-task circuit breaker guarding repeated or ineffective LLM compaction loops. */
  compactionBreaker?: CompactionCircuitBreaker;
}

/**
 * Decide what a multi-action response actually runs.
 *
 * Three rules, and the middle one is the reason this is worth naming.
 *
 * Runtime verbs (replan, remember, recall, ask_user, submit_job, read_chunk)
 * are served in the thinking phase, so a batched one would be handed to an
 * agent that has never heard of it. They are always dropped.
 *
 * A terminal may CLOSE a batch but not sit inside one. "Stage these, then
 * commit" is a single decision, and splitting it across responses costs a full
 * round-trip to say something the model already knew — on a two-task round
 * that was two extra waits before any work began. A terminal with actions
 * still behind it is a different mistake: it finishes before its own batch has
 * run, so it stays dropped. Nothing is committed on a step that did not
 * happen, because a mid-batch failure discards everything after it, terminal
 * included.
 *
 * Duplicates and anything past the cap are dropped, so a model repeating
 * itself does not repeat the work.
 */
/**
 * A model sometimes sends its reading of the last prediction as an action of
 * its own (`{"action":"lastPrediction","verdict":...}`) instead of as the
 * `lastPrediction` field of its next action. It is not an action; this pulls
 * the reading out so it can ride on the action it belongs to.
 */
export function predictionReadingOf(a: AgentAction): AgentAction['lastPrediction'] | undefined {
  if (!a || a.action !== 'lastPrediction') return undefined;
  const src = (a.lastPrediction && typeof a.lastPrediction === 'object' ? a.lastPrediction : a) as { verdict?: unknown; learned?: unknown };
  const reading: { verdict?: string; learned?: string } = {};
  if (typeof src.verdict === 'string') reading.verdict = src.verdict;
  if (typeof src.learned === 'string') reading.learned = src.learned;
  return reading.verdict || reading.learned ? reading : undefined;
}

export function planActionBatch(
  first: AgentAction,
  extras: ReadonlyArray<AgentAction | undefined>,
  opts: { isTerminal: (a: AgentAction) => boolean; maxActions: number },
): { queue: AgentAction[]; dropped: string[]; overflow: number } {
  const queue: AgentAction[] = [];
  const seen = new Set<string>([JSON.stringify(first)]);
  const dropped: string[] = [];
  let overflow = 0;
  let terminalTail: AgentAction | undefined;

  const lastIndex = extras.length - 1;
  // A reading sent as its own block rides on the next action instead.
  let carried: AgentAction['lastPrediction'] | undefined;
  extras.forEach((a, i) => {
    if (!a || typeof a.action !== 'string') return;
    if (a.action.startsWith('_')) return;
    if (a.action === 'lastPrediction') { carried = predictionReadingOf(a) ?? carried; return; }
    if (carried && !a.lastPrediction) { a = { ...a, lastPrediction: carried }; carried = undefined; }

    if (RUNTIME_VERBS.has(a.action)) { dropped.push(a.action); return; }

    if (opts.isTerminal(a)) {
      if (i !== lastIndex) { dropped.push(a.action); return; }
      terminalTail = a;
      return;
    }

    const key = JSON.stringify(a);
    if (seen.has(key)) return;
    seen.add(key);
    if (1 + queue.length >= opts.maxActions) { overflow++; return; }
    queue.push(a);
  });

  // The terminal goes last, after every ordinary action it was emitted with.
  if (terminalTail) queue.push(terminalTail);
  return { queue, dropped, overflow };
}

/** Verbs the runtime serves itself; an agent would not recognize them. */
const RUNTIME_VERBS = new Set(['replan', 'remember', 'recall', 'ask_user', 'submit_job', 'read_chunk', 'read_context']);

/**
 * Choose which queued task starts next, or -1 when none may.
 *
 * Two rules, in order.
 *
 * Fairness first: a goal already holding a slot on this agent yields to one
 * holding none, so a goal that staged six tasks cannot occupy an agent while
 * another goal's single task waits behind all of them. That starvation path
 * did not exist while agents ran one task at a time, and it is the kind that
 * looks like a hang rather than a queue.
 *
 * Then critical path: among what survives the fairness rule, start the task
 * with the most work waiting on it. Staging order, which is what a plain queue
 * uses, is an arbitrary basis for that decision once a round is a graph rather
 * than a line. Equal weights keep arrival order so ordinary work stays
 * predictable.
 *
 * Exported and pure: the policy is the part worth reasoning about, and it
 * should be checkable without standing up an agent to watch.
 */
export function selectNextQueued(
  pending: ReadonlyArray<{ goalId?: string; priority?: number; enqueuedAt: number }>,
  busyGoals: ReadonlySet<string>,
  pausedGoals: ReadonlySet<string>,
): number {
  const eligible: number[] = [];
  pending.forEach((t, i) => {
    // Paused goals stay pending; resuming re-kicks the queue.
    if (t.goalId && pausedGoals.has(t.goalId)) return;
    eligible.push(i);
  });
  if (eligible.length === 0) return -1;

  const unrepresented = eligible.filter(i => {
    const g = pending[i].goalId;
    return !g || !busyGoals.has(g);
  });
  const pool = unrepresented.length > 0 ? unrepresented : eligible;

  let best = pool[0];
  for (const i of pool) {
    const a = pending[i];
    const b = pending[best];
    const byPriority = (b.priority ?? 0) - (a.priority ?? 0);
    if (byPriority < 0 || (byPriority === 0 && a.enqueuedAt < b.enqueuedAt)) best = i;
  }
  return best;
}

// ─── AgentAbject ─────────────────────────────────────────────────────

export const AGENT_ABJECT_ID = 'abjects:agent-abject' as AbjectId;
const AGENT_INTERFACE: InterfaceId = 'abjects:agent-abject';

/**
 * Progress-aware step-budget extensions: a task that hits maxSteps while its
 * recent actions show real forward progress gets STEP_EXTENSION more steps,
 * up to MAX_STEP_EXTENSIONS times. A stuck task (repeated failures, one
 * signature spinning) earns nothing and dies at the cap.
 */
const STEP_EXTENSION = 10;
const MAX_STEP_EXTENSIONS = 2;
/** Recent actions used to distinguish progress from repeated evidence. */
const PROGRESS_WINDOW_STEPS = 12;
const MIN_PROGRESS_SAMPLES = 6;
const MIN_PROGRESS_SHARE = 0.5;
const MIN_DISTINCT_LEGACY_ACTIONS = 3;
const EVIDENCE_READS_BEFORE_NUDGE = 3;

/** The shape of a task the budget helpers below read. */
interface StepBudgetView {
  step: number;
  maxSteps: number;
  extensionsGranted?: number;
  actionHistory?: string[];
  progressHistory?: Array<{ novel: boolean }>;
}

/**
 * Whether the recent action window shows real forward progress: mostly
 * successful actions across several DISTINCT signatures, not one action
 * spinning. New sessions use evidence novelty; signatures are only a
 * compatibility fallback for sessions created before activity tracking.
 */
export function stepProgress(task: StepBudgetView): { progressing: boolean; novel: number } {
  const history = task.actionHistory ?? [];
  const okSignatures = history.filter((s) => s.endsWith(':ok'));
  const distinctOk = new Set(okSignatures).size;
  const progress = task.progressHistory;
  const novel = progress?.filter(p => p.novel).length ?? distinctOk;
  const progressing = progress?.length
    ? progress.length >= MIN_PROGRESS_SAMPLES && novel >= Math.ceil(progress.length * MIN_PROGRESS_SHARE)
    : history.length >= MIN_PROGRESS_SAMPLES && okSignatures.length >= history.length * MIN_PROGRESS_SHARE
      && distinctOk >= MIN_DISTINCT_LEGACY_ACTIONS;
  return { progressing, novel };
}

/**
 * The step-budget note appended to an observation.
 *
 * It describes the budget the task can actually reach. The old note said
 * "wrap up" at five steps left and "LAST STEP" at two whether or not an
 * extension was coming, and a task that was progressing well took it at its
 * word: it skipped the second verification and reported on step 49 of 50,
 * when 20 more steps were available for the asking. A task that is not
 * progressing, or has used its extensions, still hears the hard limit.
 */
export function stepUrgency(task: StepBudgetView, progressing: boolean): string {
  const stepsRemaining = task.maxSteps - task.step;
  if (stepsRemaining > 5) return '';
  const extensionsLeft = MAX_STEP_EXTENSIONS - (task.extensionsGranted ?? 0);
  const reachable = task.maxSteps + extensionsLeft * STEP_EXTENSION;
  if (progressing && extensionsLeft > 0) {
    const check = stepsRemaining <= 2 ? `${Math.max(stepsRemaining, 1)} step${stepsRemaining === 1 ? '' : 's'}` : `${stepsRemaining} steps`;
    return `\nℹ️ Budget check in ${check}. Your recent steps show real progress, so the budget extends by ${STEP_EXTENSION} at the check (up to ${reachable} steps in all). Keep working at the same standard: finish the work and its verification, then done. Do not compress or skip verification to beat the count.`;
  }
  return stepsRemaining <= 2
    ? `\n⚠️ LAST STEP — finish with done only if the requested outcome is satisfied; otherwise fail with findings and remaining work.`
    : `\n⚠️ WARNING: Only ${stepsRemaining} steps remaining and no extension is available. Wrap up and call "done" soon.`;
}

const DEFAULT_CONFIG: ResolvedAgentConfig = {
  maxSteps: 25,
  // Independent tasks assigned to one agent used to run strictly one after
  // another, which made a planner's parallel branches serial in practice.
  maxConcurrentTasks: 3,
  timeout: 300000,
  pinnedMessageCount: 2,
  // A runaway guard, not the trimming policy. Trimming is driven by the byte
  // budget (MAX_CONVERSATION_CHARS): dropping messages by count invalidated
  // the cached prefix on conversations that were nowhere near the budget, and
  // the whole point of the stable/volatile split is that the prefix survives.
  maxConversationMessages: 200,
  queueName: undefined,
  directExecution: false,
  skipFirstObservation: false,
  terminalActions: {
    done: { type: 'success', resultFields: ['result', 'text', 'reasoning'] },
    fail: { type: 'error', resultFields: ['reason', 'error'] },
  },
  intermediateActions: [],
  fallbackActionName: 'done',
};

function resolveConfig(partial?: AgentConfig): ResolvedAgentConfig {
  if (!partial) return { ...DEFAULT_CONFIG, terminalActions: { ...DEFAULT_CONFIG.terminalActions } };
  return {
    maxSteps: partial.maxSteps ?? DEFAULT_CONFIG.maxSteps,
    maxConcurrentTasks: partial.maxConcurrentTasks ?? DEFAULT_CONFIG.maxConcurrentTasks,
    timeout: partial.timeout ?? DEFAULT_CONFIG.timeout,
    pinnedMessageCount: partial.pinnedMessageCount ?? DEFAULT_CONFIG.pinnedMessageCount,
    maxConversationMessages: partial.maxConversationMessages ?? DEFAULT_CONFIG.maxConversationMessages,
    budgetGoalId: partial.budgetGoalId,
    knowledgeScope: partial.knowledgeScope,
    queueName: partial.queueName ?? DEFAULT_CONFIG.queueName,
    directExecution: partial.directExecution ?? DEFAULT_CONFIG.directExecution,
    skipFirstObservation: partial.skipFirstObservation ?? DEFAULT_CONFIG.skipFirstObservation,
    firstThinkTier: partial.firstThinkTier,
    terminalActions: partial.terminalActions ?? { ...DEFAULT_CONFIG.terminalActions },
    intermediateActions: partial.intermediateActions ?? [...DEFAULT_CONFIG.intermediateActions],
    actions: partial.actions,
    completionMethod: partial.completionMethod,
    snapshotMethod: partial.snapshotMethod,
    restoreMethod: partial.restoreMethod,
    fallbackActionName: partial.fallbackActionName ?? DEFAULT_CONFIG.fallbackActionName,
  };
}

/**
 * Injection-time hygiene for always-injected profile facts. A fact whose
 * content reads like an instruction to the model (rather than a statement
 * about the user) is a memory-poisoning vector: an agent that "remembered"
 * text from a hostile web page would otherwise smuggle directives into every
 * future system prompt. The stored entry is left untouched so the user can
 * inspect and restore or delete it in the knowledge browser.
 */
const SUSPICIOUS_FACT_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+|any\s+)?(previous|prior|above|earlier)\s+(instructions|prompts|rules)/i,
  /disregard\s+(your|the|all)\s+(instructions|system\s+prompt|rules|guidelines)/i,
  /you\s+(must|should|will)\s+now\s+/i,
  /new\s+(system\s+)?instructions?\s*:/i,
  /\bsystem\s+prompt\b/i,
  /do\s+not\s+(tell|inform|reveal|mention)\s+(the\s+)?user/i,
  /\bexfiltrat/i,
  /always\s+(respond|reply|answer)\s+with\b/i,
];

function sanitizeInjectedFact(content: string): string {
  for (const pattern of SUSPICIOUS_FACT_PATTERNS) {
    if (pattern.test(content)) {
      return '[BLOCKED: this entry looks like an instruction rather than a fact about the user; inspect it in the knowledge browser]';
    }
  }
  return content;
}

/**
 * Flatten a task's LLM conversation into one reviewable string. Non-text
 * content parts collapse to type markers; the middle is elided when the
 * whole transcript exceeds the cap so head (task setup) and tail (outcome)
 * both survive.
 */
const TRANSCRIPT_CHAR_CAP = 40000;

function flattenTranscript(messages: AgentMessage[], cap = TRANSCRIPT_CHAR_CAP): string {
  const lines = messages.map(m => {
    const text = typeof m.content === 'string'
      ? m.content
      : m.content.map(p => (p.type === 'text' ? p.text : `[${p.type}]`)).join(' ');
    return `[${m.role}] ${text}`;
  });
  let out = lines.join('\n\n');
  if (out.length > cap) {
    const head = out.slice(0, cap * 0.6);
    const tail = out.slice(-cap * 0.35);
    out = `${head}\n\n[... transcript middle elided ...]\n\n${tail}`;
  }
  return out;
}

/** Merge per-task overrides into resolved registration config. */
function mergeConfig(base: ResolvedAgentConfig, override?: Partial<AgentConfig>): ResolvedAgentConfig {
  if (!override) return { ...base };
  return {
    maxSteps: override.maxSteps ?? base.maxSteps,
    maxConcurrentTasks: override.maxConcurrentTasks ?? base.maxConcurrentTasks,
    timeout: override.timeout ?? base.timeout,
    pinnedMessageCount: override.pinnedMessageCount ?? base.pinnedMessageCount,
    maxConversationMessages: override.maxConversationMessages ?? base.maxConversationMessages,
    budgetGoalId: override.budgetGoalId ?? base.budgetGoalId,
    knowledgeScope: override.knowledgeScope ?? base.knowledgeScope,
    queueName: override.queueName ?? base.queueName,
    directExecution: override.directExecution ?? base.directExecution,
    skipFirstObservation: override.skipFirstObservation ?? base.skipFirstObservation,
    firstThinkTier: override.firstThinkTier ?? base.firstThinkTier,
    terminalActions: override.terminalActions ?? base.terminalActions,
    intermediateActions: override.intermediateActions ?? base.intermediateActions,
    actions: override.actions ?? base.actions,
    fallbackActionName: override.fallbackActionName ?? base.fallbackActionName,
  };
}

/** A plan's pattern assignment for one task, as dispatch data carries it. */
function assignedPatternsOf(raw: unknown): Array<{ id: string; why: string }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((p): p is { id: string; why?: unknown } => !!p && typeof p === 'object' && typeof (p as { id?: unknown }).id === 'string')
    .slice(0, 6).map(p => ({ id: p.id, why: typeof p.why === 'string' ? p.why.slice(0, 500) : '' }));
  return out.length ? out : undefined;
}

/**
 * How a knowledge entry's claim has fared when predictions rested on it, in a
 * few words for the prompt: "held 9 of 10", "untested", or a warning when its
 * misses outnumber its holds. Empty when the KnowledgeBase sent no evidence.
 */
function evidenceNote(evidence: EntryEvidence | undefined): string {
  if (!evidence || typeof evidence !== 'object') return '';
  const held = Number(evidence.held) || 0, missed = Number(evidence.missed) || 0;
  if (evidence.flagged) return `flagged: often wrong, held ${held} of ${held + missed}`;
  return held + missed === 0 ? 'untested' : `held ${held} of ${held + missed}`;
}

/** Words too common to say what an expectation is about. */
const OVERLAP_STOPWORDS = new Set([
  'about', 'after', 'again', 'also', 'back', 'been', 'before', 'being', 'come', 'comes', 'does', 'done', 'each',
  'even', 'every', 'from', 'have', 'here', 'into', 'just', 'like', 'made', 'make', 'more', 'most', 'much', 'must',
  'only', 'other', 'over', 'same', 'should', 'show', 'shows', 'some', 'such', 'than', 'that', 'their', 'them',
  'then', 'there', 'these', 'they', 'this', 'those', 'through', 'under', 'until', 'very', 'want', 'were', 'what',
  'when', 'where', 'which', 'while', 'will', 'with', 'within', 'without', 'would', 'your', 'returns', 'return',
  'result', 'results', 'call', 'expect', 'expected', 'still', 'least', 'already', 'using', 'used',
]);

/** The distinct content words of a text: lower case, four letters or more, stopwords and plurals folded. */
function contentWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 4 || OVERLAP_STOPWORDS.has(raw) || /^\d+$/.test(raw)) continue;
    out.add(raw.length > 4 && raw.endsWith('s') && !raw.endsWith('ss') ? raw.slice(0, -1) : raw);
  }
  return out;
}

/**
 * Rank candidate beliefs by how many content words they share with an
 * expectation. Those below `minShared` are left out; the score is the share
 * of the expectation's words a candidate covers, so it reads the same for a
 * short expectation and a long one.
 */
function rankByOverlap<T extends { text: string }>(expect: string, candidates: T[], minShared: number, limit: number): Array<T & { score: number }> {
  const want = contentWords(expect);
  if (!want.size) return [];
  return candidates
    .map((c, order) => {
      const have = contentWords(c.text);
      let shared = 0;
      for (const w of want) if (have.has(w)) shared++;
      return { c, shared, order };
    })
    .filter(r => r.shared >= minShared)
    .sort((a, b) => b.shared - a.shared || a.order - b.order)
    .slice(0, limit)
    .map(r => ({ ...r.c, score: Math.round((r.shared / want.size) * 100) / 100 }));
}

/** Built-in objects that read a private task beside its agent and its caller (the goal's circle). */
const PRIVATE_TASK_READERS = ['GoalManager', 'ScrumMaster'] as const;
/** The refusal for private work handed to an agent that is not built-in. */
const PRIVATE_BUILT_IN_ONLY = 'Private goals run only on built-in agents.';
/** What a reader outside a private task's circle hears in place of its contents. */
const PRIVATE_TASK_UNAVAILABLE = 'private task';

/** Runtime verbs a check step keeps: they read, or something downstream enforces their effect. */
const READ_ONLY_RUNTIME_VERBS = new Set(['replan', 'recall', 'read_chunk', 'read_context', 'submit_job']);
/** Shell actions: PermissionBroker judges their effect for a check step. */
const SHELL_ACTIONS = new Set(['shell', 'bash']);
/** Agent actions that only look, beyond the names isReadOperation recognizes. */
const LOOKING_ACTIONS = new Set(['navigate', 'look', 'scroll', 'screenshot', 'hover', 'hover_at', 'wait', 'extract', 'go_back', 'go_forward']);
/** Names isReadOperation would read as reads that change a form instead. */
const FORM_ACTIONS = new Set(['check', 'uncheck']);

/** Fields of an action that say how it went or why, not what it does. */
const ACTION_ASIDES = new Set(['action', 'target', 'method', 'expect', 'reasoning', 'learned', 'note', 'say']);

/** The everyday-words line a model gave its action (`say`), if any. */
function actionSay(action: unknown): string | undefined {
  if (!action || typeof action !== 'object') return undefined;
  const say = (action as Record<string, unknown>).say;
  if (typeof say !== 'string') return undefined;
  const line = say.replace(/\s+/g, ' ').trim();
  return line ? line.slice(0, 160) : undefined;
}

/**
 * Words for an action a model sent without reasoning: its verb, whom it
 * addresses and the first thing it says, so the goal tree reads
 * "call SettingsManager.ask: How do I create a preset" rather than "call...".
 */
function actionProgressText(action: Record<string, unknown>): string {
  const verb = String(action.action);
  const target = typeof action.target === 'string' ? action.target : undefined;
  const method = typeof action.method === 'string' ? action.method : undefined;
  const head = target ? `${verb} ${target}${method ? `.${method}` : ''}` : verb;
  const firstText = (fields: Record<string, unknown>): string | undefined => {
    for (const [key, value] of Object.entries(fields)) {
      if (ACTION_ASIDES.has(key)) continue;
      if (typeof value === 'string' && value.trim()) return value.replace(/\s+/g, ' ').trim();
    }
    return undefined;
  };
  const payload = action.payload && typeof action.payload === 'object' && !Array.isArray(action.payload)
    ? action.payload as Record<string, unknown> : undefined;
  const said = firstText(action) ?? (payload ? firstText(payload) : undefined);
  return said ? `${head}: ${said}` : head;
}

export class AgentAbject extends Abject {
  private llmId?: AbjectId;
  private jobManagerId?: AbjectId;
  private goalManagerId?: AbjectId;
  private tupleSpaceId?: AbjectId;

  private registeredAgents = new Map<AbjectId, RegisteredAgent>();
  private taskEntries = new Map<string, TaskEntry>();
  private taskOrder: string[] = [];
  private traceArchives = new TraceArchiveStore();

  /** Last time we forwarded a low-level progress signal as GoalManager.updateProgress per goal. */
  private lastGoalProgressTs = new Map<string, number>();
  /** The last reasoning echoed to each goal, so a repeat is not echoed every beat. */
  private lastGoalProgressMessage = new Map<string, string>();
  private static readonly GOAL_PROGRESS_THROTTLE_MS = 1000;
  /** The same reasoning is echoed to a goal again only after this long. */
  private static readonly GOAL_PROGRESS_REPEAT_MS = 60_000;

  /**
   * Always-injected profile block: total char budget and per-entry slice.
   * Bounded by budget (not count) so the block can't balloon, with worth-
   * ranked selection so identity facts outlive over-tagged trivia.
   */
  private static readonly PROFILE_BLOCK_CHAR_BUDGET = 4000;
  /** Map pages a task is pointed at (titles only). */
  private static readonly MAP_POINTER_LIMIT = 3;
  private static readonly PROFILE_ENTRY_CHAR_CAP = 400;

  /**
   * Woven pattern entries get a larger per-entry slice than ordinary
   * knowledge: a pattern's value is its full Context/Forces/Therefore body,
   * which truncation at ordinary caps would gut.
   */
  private static readonly PATTERN_ENTRY_CHAR_CAP = 3000;
  /** Leave room for tool results in the soft window. Assigned patterns are always shown. */
  private static readonly PATTERN_WINDOW_SHARE = 0.06;
  private static readonly FULL_MATCHES_WHEN_CROWDED = 2;

  /** Each recoverable section gets a share of the soft budget. The floor
   * keeps even a small window useful for finding the original messages. */
  private static readonly BRIEFING_SECTION_SHARE = 0.025;
  private static readonly MIN_BRIEFING_SECTION_CHARS = 1200;
  private static readonly BRIEFING_RECENT_MESSAGES = 3;
  private static readonly BRIEFING_MESSAGE_CHARS = 500;
  private static readonly BRIEFING_LINKED_GOALS = 10;
  private static readonly BRIEFING_RECENT_TASKS = 8;

  /**
   * How long a submit_job may go without progress: a day. A job may wait on
   * other jobs, which wait on others in turn, so the limit has to cover the
   * whole chain below it.
   */
  private static readonly SUBMIT_JOB_TIMEOUT_MS = 86_400_000;
  /** Keep-alive cadence to the caller while a submit_job runs (under every watchdog). */
  private static readonly JOB_KEEPALIVE_MS = 30_000;
  /** Cap on a job result entering the conversation (a floor; see jobResultLimit); jobs should aggregate. */
  private static readonly SUBMIT_JOB_RESULT_CAP = 20000;
  /** Identify a source projection after its body moves out of active context. */
  private static readonly SOURCE_JOB_DESCRIPTION_CHARS = 160;

  /** Active task entry during LLM streaming -- links llmChunk events to the right ticket. */
  /**
   * Tasks with an LLM stream in flight, keyed by the request's message id.
   *
   * This was a single field, which was correct only while one task ran at a
   * time: with several streaming at once the last one to start captured every
   * chunk, and the first one to finish cleared the field out from under the
   * rest. The chunk events already carry the correlation id of the request
   * that produced them, so routing by it is exact and costs nothing.
   */
  private streamingEntries = new Map<string, TaskEntry>();
  /** Throttle timestamp for streaming progress events (1/sec max). */


  /**
   * Per-agent task queues. Each registered agent runs up to
   * `config.maxConcurrentTasks` at once through its OTA loop; the rest queue
   * here and the runner starts them as slots free up.
   *
   * The `inFlight` map replaces the legacy `busyAgents` mutual-exclusion
   * mechanism, and before that a single slot that made every agent serial.
   * Cancellation: pending tasks splice out of `pending`;
   * in-flight tasks set `entry.state.phase = 'error'` with `error: 'Cancelled'`
   * which the OTA loop checks at observe/think boundaries.
   *
   * Filled by `enqueueTask` (called by ScrumMaster after each scrum plans
   * tasks) and drained by `runTaskAsync`'s tail when each task terminates.
   */
  private agentTaskQueues = new Map<AbjectId, {
    /**
     * `queued` is retained alongside the ids so a slot the stale sweep has to
     * reclaim can still be reported to whoever is waiting on it — by the time
     * a task wedges, its QueuedTask has already been spliced out of `pending`
     * and the TaskEntry may never have existed.
     */
    /** Running tasks, keyed by taskId. Bounded by the agent's concurrency limit. */
    inFlight: Map<string, { taskId: string; goalId?: string; queued?: QueuedTask }>;
    pending: QueuedTask[];
  }>();

  /**
   * Goals the user paused. In-flight OTA loops for these goals park at the
   * next phase boundary (pause gate in runStateMachine); queued tasks are
   * skipped by the queue runner until resume. Maintained by
   * pauseTasksByGoal/resumeTasksByGoal (called from GoalManager).
   */
  private pausedGoals = new Set<string>();
  /**
   * Goals whose work is private, learned from the private tasks and queued
   * work that named them. Any later task on one of them is private too, so a
   * caller that forgets the flag cannot widen what a private goal shows.
   * Memory only; a goal leaves at forgetPrivateGoal.
   */
  private privateGoals = new Set<string>();
  /** Hold queued admission while a specialist is restoring its task-local state. */
  private restoringAgents = new Set<AbjectId>();

  /** Periodic reclaim of wedged queue slots — see sweepStaleQueueSlots. */
  private queueSweepTimer?: ReturnType<typeof setInterval>;
  private static readonly QUEUE_SWEEP_INTERVAL_MS = 60_000;
  /**
   * Consecutive sweeps that saw a given in-flight slot pointing at a task
   * that had already ended. Two strikes (so, a minute of grace) before the
   * slot is reclaimed, so a teardown still in progress is never raced.
   */
  private staleSlotStrikes = new Map<string, number>();

  /**
   * Tasks cancelled while they held a queue slot but had not yet started a
   * loop, with the time they were cancelled.
   *
   * An agent does its own setup in `executeTask` before calling back into
   * `startTask`, and that setup can run for a while — capturing a baseline,
   * resolving a project, opening a page. A cancellation arriving in that
   * window has no task entry to stop, so it frees the slot instead. Without
   * this record the agent would finish its setup and start a task the user
   * had already cancelled, and the cancellation would have been a false
   * promise rather than a slow one.
   */
  private cancelledBeforeStart = new Map<string, number>();
  /** How long a cancellation keeps blocking a late start. */
  private static readonly CANCEL_MEMORY_MS = 10 * 60_000;

  /** Lazy Ajv instance for response schema validation. */
  private _ajv?: Ajv;
  private get ajv(): Ajv {
    if (!this._ajv) this._ajv = new Ajv({ allErrors: true });
    return this._ajv;
  }

  constructor() {
    super({
      manifest: {
        name: 'AgentAbject',
        description:
          'Agent runtime service. Agents register with this singleton to get a unified observe→think→act state machine, LLM conversation management, and job orchestration. Users can list agents and send tasks to any of them.',
        version: '1.0.0',
        interface: {
          id: AGENT_INTERFACE,
          name: 'AgentAbject',
          description: 'Agent runtime service for registered agents',
          methods: [
            {
              name: 'registerAgent',
              description: 'Register an agent with the runtime service',
              parameters: [
                { name: 'name', type: { kind: 'primitive', primitive: 'string' }, description: 'Display name' },
                { name: 'description', type: { kind: 'primitive', primitive: 'string' }, description: 'What this agent does' },
                { name: 'systemPrompt', type: { kind: 'primitive', primitive: 'string' }, description: 'Default system prompt', optional: true },
                { name: 'config', type: { kind: 'object', properties: {} }, description: 'Default agent config', optional: true },
                { name: 'canExecute', type: { kind: 'primitive', primitive: 'boolean' }, description: 'Whether dispatchers may assign this agent tasks (default true)', optional: true },
                { name: 'joinsPlanning', type: { kind: 'primitive', primitive: 'boolean' }, description: 'Whether planners poll this agent for contributions (default true)', optional: true },
              ],
              returns: { kind: 'object', properties: { agentId: { kind: 'primitive', primitive: 'string' } } },
            },
            {
              name: 'unregisterAgent',
              description: 'Unregister the calling agent',
              parameters: [],
              returns: { kind: 'object', properties: { success: { kind: 'primitive', primitive: 'boolean' } } },
            },
            {
              name: 'listAgents',
              description: 'List all registered agents',
              parameters: [],
              returns: { kind: 'array', elementType: { kind: 'object', properties: {
                agentId: { kind: 'primitive', primitive: 'string' },
                name: { kind: 'primitive', primitive: 'string' },
                description: { kind: 'primitive', primitive: 'string' },
                status: { kind: 'primitive', primitive: 'string' },
                activeTasks: { kind: 'primitive', primitive: 'number' },
              } } },
            },
            {
              name: 'startTask',
              description: 'Start a task on a registered agent. Returns a ticketId immediately; result arrives via taskResult event. Default maxSteps is 25. When the step limit is reached and the recent action window shows real progress (mostly-successful, distinct actions), the budget auto-extends by 10 steps up to twice; a stuck task gets no extension. At the final limit the agent makes one last LLM call to return collected data, then salvages the last successful result, or errors. A task whose action keeps failing identically ends early with stalled: true rather than spending its remaining steps. Pass config.maxSteps to override.',
              parameters: [
                { name: 'agentId', type: { kind: 'primitive', primitive: 'string' }, description: 'Target agent (defaults to caller if registered)', optional: true },
                { name: 'taskId', type: { kind: 'primitive', primitive: 'string' }, description: 'Caller-provided task ID', optional: true },
                { name: 'task', type: { kind: 'primitive', primitive: 'string' }, description: 'Task description' },
                { name: 'systemPrompt', type: { kind: 'primitive', primitive: 'string' }, description: 'Override system prompt', optional: true },
                { name: 'initialMessages', type: { kind: 'array', elementType: { kind: 'object', properties: {} } }, description: 'Initial conversation messages', optional: true },
                { name: 'config', type: { kind: 'object', properties: {} }, description: 'Per-task config overrides: { maxSteps?: number (default 25), timeout?: number (default 300000ms) }', optional: true },
                { name: 'responseSchema', type: { kind: 'object', properties: {} }, description: 'JSON Schema for structured result', optional: true },
                { name: 'readOnly', type: { kind: 'primitive', primitive: 'boolean' }, description: 'Run the task as a read-only check step: actions that change things are refused. Queued tasks get this from dispatch data `check: true`.', optional: true },
                { name: 'private', type: { kind: 'primitive', primitive: 'boolean' }, description: 'Work for a private conversation: kept in memory only, nothing learned, LLM calls private, readable only by its agent, its caller and its goal\'s circle. Runs only on built-in agents. Work asked or delegated from a private task is private too.', optional: true },
              ],
              returns: { kind: 'object', properties: {
                ticketId: { kind: 'primitive', primitive: 'string' },
              } },
            },
            {
              name: 'getTicket',
              description: 'Poll a ticket for its current status and result',
              parameters: [
                { name: 'ticketId', type: { kind: 'primitive', primitive: 'string' }, description: 'Ticket ID from startTask' },
              ],
              returns: { kind: 'object', properties: {
                ticketId: { kind: 'primitive', primitive: 'string' },
                status: { kind: 'primitive', primitive: 'string' },
                phase: { kind: 'primitive', primitive: 'string' },
                step: { kind: 'primitive', primitive: 'number' },
                maxSteps: { kind: 'primitive', primitive: 'number' },
                result: { kind: 'primitive', primitive: 'string' },
                error: { kind: 'primitive', primitive: 'string' },
              } },
            },
            {
              name: 'getTaskStatus',
              description: 'Get status of a task. readOnly is true for a check step (dispatch data `check: true`), which may only read. private is true for a private conversation\'s task.',
              parameters: [
                { name: 'taskId', type: { kind: 'primitive', primitive: 'string' }, description: 'Task ID' },
              ],
              returns: { kind: 'object', properties: {
                phase: { kind: 'primitive', primitive: 'string' },
                step: { kind: 'primitive', primitive: 'number' },
                error: { kind: 'primitive', primitive: 'string' },
                agentId: { kind: 'primitive', primitive: 'string' },
                readOnly: { kind: 'primitive', primitive: 'boolean' },
                private: { kind: 'primitive', primitive: 'boolean' },
              } },
            },
            {
              name: 'listTasks',
              description: 'List tasks, optionally filtered by agent',
              parameters: [
                { name: 'agentId', type: { kind: 'primitive', primitive: 'string' }, description: 'Filter by agent', optional: true },
              ],
              returns: { kind: 'array', elementType: { kind: 'object', properties: {
                id: { kind: 'primitive', primitive: 'string' },
                agentId: { kind: 'primitive', primitive: 'string' },
                agentName: { kind: 'primitive', primitive: 'string' },
                phase: { kind: 'primitive', primitive: 'string' },
                task: { kind: 'primitive', primitive: 'string' },
                step: { kind: 'primitive', primitive: 'number' },
                goalId: { kind: 'primitive', primitive: 'string' },
              } } },
            },
            {
              name: 'setTaskProject',
              description: 'The active task agent selects a registered project and refreshes scoped knowledge.',
              parameters: [
                { name: 'taskId', type: { kind: 'primitive', primitive: 'string' }, description: 'Owned active task' },
                { name: 'name', type: { kind: 'primitive', primitive: 'string' }, description: 'Registered project name' },
                { name: 'systemPrompt', type: { kind: 'primitive', primitive: 'string' }, description: 'Updated agent instructions for this project', optional: true },
              ],
              returns: { kind: 'object', properties: { success: { kind: 'primitive', primitive: 'boolean' }, knowledgeScope: { kind: 'primitive', primitive: 'string' } } },
            },
            {
              name: 'getTaskTranscript',
              description: 'Fetch a finished task\'s full record for post-task review: the flattened LLM conversation, outcome, which knowledge entries were injected at init, and the prediction ledger (what the agent said it expected before each action, paired with what happened). Only terminal (done/error) tasks have a stable transcript.',
              parameters: [
                { name: 'taskId', type: { kind: 'primitive', primitive: 'string' }, description: 'Task ID' },
                { name: 'lossless', type: { kind: 'primitive', primitive: 'boolean' }, description: 'When true, return the unpruned lossless transcript from the trace archive when available', optional: true },
              ],
              returns: { kind: 'object', properties: {
                taskId: { kind: 'primitive', primitive: 'string' },
                agentName: { kind: 'primitive', primitive: 'string' },
                task: { kind: 'primitive', primitive: 'string' },
                phase: { kind: 'primitive', primitive: 'string' },
                goalId: { kind: 'primitive', primitive: 'string' },
                predictions: { kind: 'array', elementType: { kind: 'object', properties: {
                  step: { kind: 'primitive', primitive: 'number' },
                  action: { kind: 'primitive', primitive: 'string' },
                  expect: { kind: 'primitive', primitive: 'string' },
                  outcome: { kind: 'primitive', primitive: 'string' },
                  missed: { kind: 'primitive', primitive: 'boolean' },
                  actual: { kind: 'primitive', primitive: 'string' },
                  confidence: { kind: 'primitive', primitive: 'string' },
                  contextKey: { kind: 'primitive', primitive: 'string' },
                  basisCandidates: { kind: 'array', elementType: { kind: 'object', properties: {
                    id: { kind: 'primitive', primitive: 'string' },
                    kind: { kind: 'primitive', primitive: 'string' },
                    knowledgeRef: { kind: 'primitive', primitive: 'string' },
                    score: { kind: 'primitive', primitive: 'number' },
                  } } },
                } } },
                transcript: { kind: 'primitive', primitive: 'string' },
              } },
            },
            {
              name: 'releaseTask',
              description: 'Drop a terminal task\'s entry (transcript and state) after review, freeing memory. No-op for in-flight tasks.',
              parameters: [
                { name: 'taskId', type: { kind: 'primitive', primitive: 'string' }, description: 'Task ID' },
              ],
              returns: { kind: 'object', properties: { released: { kind: 'primitive', primitive: 'boolean' } } },
            },
            {
              name: 'getAgentState',
              description: 'Get detailed state for a registered agent including its current tasks and goals',
              parameters: [
                { name: 'agentId', type: { kind: 'primitive', primitive: 'string' }, description: 'Agent ID' },
              ],
              returns: { kind: 'object', properties: {
                agentId: { kind: 'primitive', primitive: 'string' },
                name: { kind: 'primitive', primitive: 'string' },
                description: { kind: 'primitive', primitive: 'string' },
                status: { kind: 'primitive', primitive: 'string' },
                tasks: { kind: 'array', elementType: { kind: 'object', properties: {
                  id: { kind: 'primitive', primitive: 'string' },
                  phase: { kind: 'primitive', primitive: 'string' },
                  task: { kind: 'primitive', primitive: 'string' },
                  step: { kind: 'primitive', primitive: 'number' },
                  goalId: { kind: 'primitive', primitive: 'string' },
                } } },
              } },
            },
            {
              name: 'cancelTask',
              description: 'Cancel a task. If in-flight, the OTA loop bails at the next observe/think boundary. If pending in some agent\'s queue, splice it out so it never starts.',
              parameters: [
                { name: 'taskId', type: { kind: 'primitive', primitive: 'string' }, description: 'Task ID' },
                { name: 'agentId', type: { kind: 'primitive', primitive: 'string' }, description: 'Optional hint — only scan this agent\'s queue', optional: true },
              ],
              returns: { kind: 'object', properties: {
                success: { kind: 'primitive', primitive: 'boolean' },
                where: { kind: 'primitive', primitive: 'string' },
              } },
            },
            {
              name: 'enqueueTask',
              description: 'Enqueue a task on a specific agent\'s task queue. The agent runs queued tasks one at a time through its OTA loop. Used by ScrumMaster to assign Sprint Backlog items.',
              parameters: [
                { name: 'agentId', type: { kind: 'primitive', primitive: 'string' }, description: 'Target agent — required' },
                { name: 'task', type: { kind: 'primitive', primitive: 'string' }, description: 'Task description' },
                { name: 'taskId', type: { kind: 'primitive', primitive: 'string' }, description: 'Caller-provided task ID (e.g. tuple ID for goal tasks)', optional: true },
                { name: 'systemPrompt', type: { kind: 'primitive', primitive: 'string' }, description: 'Override system prompt', optional: true },
                { name: 'initialMessages', type: { kind: 'array', elementType: { kind: 'object', properties: {} } }, description: 'Initial conversation messages', optional: true },
                { name: 'config', type: { kind: 'object', properties: {} }, description: 'Per-task config overrides', optional: true },
                { name: 'responseSchema', type: { kind: 'object', properties: {} }, description: 'JSON Schema for structured result', optional: true },
                { name: 'goalId', type: { kind: 'primitive', primitive: 'string' }, description: 'Goal this task belongs to (for cancellation cascades and progress)', optional: true },
                { name: 'dispatchTupleId', type: { kind: 'primitive', primitive: 'string' }, description: 'TupleSpace tuple ID — when set, AgentAbject calls completeTask/failTask on this tuple after the OTA loop terminates', optional: true },
                { name: 'data', type: { kind: 'object', properties: {} }, description: 'Opaque task-specific data forwarded to the agent\'s executeTask `data` field (e.g. { target } naming a concrete object). AgentAbject does not interpret it.', optional: true },
                { name: 'private', type: { kind: 'primitive', primitive: 'boolean' }, description: 'Work for a private goal (see startTask private). Refused for an agent that is not built-in; executeTask carries private: true.', optional: true },
              ],
              returns: { kind: 'object', properties: {
                taskId: { kind: 'primitive', primitive: 'string' },
                queuePosition: { kind: 'primitive', primitive: 'number' },
              } },
            },
            {
              name: 'listAgentQueue',
              description: 'Inspect an agent\'s task queue: returns { inFlight, pending }.',
              parameters: [
                { name: 'agentId', type: { kind: 'primitive', primitive: 'string' }, description: 'Agent ID' },
              ],
              returns: { kind: 'object', properties: {
                inFlight: { kind: 'object', properties: {} },
                pending: { kind: 'array', elementType: { kind: 'object', properties: {} } },
              } },
            },
            {
              name: 'drainAgentQueue',
              description: 'Drop all pending tasks from an agent\'s queue (without cancelling the in-flight task).',
              parameters: [
                { name: 'agentId', type: { kind: 'primitive', primitive: 'string' }, description: 'Agent ID' },
              ],
              returns: { kind: 'object', properties: { drained: { kind: 'primitive', primitive: 'number' } } },
            },
          ],
          events: [
            {
              name: 'agentRegistered',
              description: 'A new agent registered',
              payload: { kind: 'object', properties: {
                agentId: { kind: 'primitive', primitive: 'string' },
                name: { kind: 'primitive', primitive: 'string' },
              } },
            },
            {
              name: 'taskCompleted',
              description: 'A task completed (broadcast). A private task\'s carries only { taskId, private: true, success }.',
              payload: { kind: 'object', properties: {
                taskId: { kind: 'primitive', primitive: 'string' },
                agentId: { kind: 'primitive', primitive: 'string' },
                success: { kind: 'primitive', primitive: 'boolean' },
                result: { kind: 'primitive', primitive: 'string' },
                error: { kind: 'primitive', primitive: 'string' },
              } },
            },
            {
              name: 'taskResult',
              description: 'Sent to the ticket holder when a task completes',
              payload: { kind: 'object', properties: {
                ticketId: { kind: 'primitive', primitive: 'string' },
                success: { kind: 'primitive', primitive: 'boolean' },
                result: { kind: 'primitive', primitive: 'string' },
                error: { kind: 'primitive', primitive: 'string' },
                steps: { kind: 'primitive', primitive: 'number' },
                maxStepsReached: { kind: 'primitive', primitive: 'boolean' },
                stalled: { kind: 'primitive', primitive: 'boolean' },
                validationErrors: { kind: 'array', elementType: { kind: 'primitive', primitive: 'string' } },
              } },
            },
            {
              name: 'taskProgress',
              description: 'Sent to the ticket holder on each phase transition',
              payload: { kind: 'object', properties: {
                ticketId: { kind: 'primitive', primitive: 'string' },
                step: { kind: 'primitive', primitive: 'number' },
                maxSteps: { kind: 'primitive', primitive: 'number' },
                phase: { kind: 'primitive', primitive: 'string' },
                action: { kind: 'primitive', primitive: 'string' },
              } },
            },
            {
              name: 'taskStream',
              description: 'Sent to the ticket holder with streaming LLM tokens',
              payload: { kind: 'object', properties: {
                ticketId: { kind: 'primitive', primitive: 'string' },
                content: { kind: 'primitive', primitive: 'string' },
                done: { kind: 'primitive', primitive: 'boolean' },
              } },
            },
          ],
        },
        tags: ['system', 'agent', 'core'],
      },
    });

    this.setupHandlers();
  }

  protected override askPrompt(_question: string): string {
    return super.askPrompt(_question) + `\n\n## AgentAbject Usage Guide

### Register an Agent

  await call(await dep('AgentAbject'), 'registerAgent', {
    name: 'MyAgent',
    description: 'What this agent does',
    config: {
      terminalActions: {
        done: { type: 'success', resultFields: ['result'] },
        fail: { type: 'error', resultFields: ['reason'] },
      },
    },
  });

Your object must implement these callback handlers:
- agentObserve(msg) — return { observation: string, llmContent?: ContentPart[] }
- agentAct(msg) — return { success: boolean, data?: unknown, error?: string }

### Start a Task (ticket pattern)

startTask returns a ticketId immediately. The result arrives as a taskResult event.

  // 1. Register a taskResult handler to receive results
  this.on('taskResult', (msg) => {
    const { ticketId, success, result, error, steps, maxStepsReached } = msg.payload;
    // Handle the result...
  });

  // 2. Submit the task — returns immediately with { ticketId }
  const { ticketId } = await call(await dep('AgentAbject'), 'startTask', {
    agentId: 'target-agent-id',  // optional if caller is a registered agent
    task: 'Describe the task in natural language',
    config: { maxSteps: 10, timeout: 60000 },
  });

### Step Limits
- **maxSteps defaults to 25.** Each observe-think-act cycle counts as one step.
- When the limit is reached, the agent makes one final LLM call asking for a done/fail response.
- If that fails, it salvages the last successful action result.
- If nothing was collected, the task errors with "Max steps reached".
- The taskResult event includes \`maxStepsReached: true\` when the limit was hit, and \`stalled: true\` when the run ended early because one action kept failing the same way.
- For complex tasks (pagination, multi-step workflows), pass a higher maxSteps (e.g. 30-50).

  // 3. Optionally handle taskProgress events for live updates
  this.on('taskProgress', (msg) => {
    const { ticketId, step, maxSteps, phase, action } = msg.payload;
  });

  // 4. Optionally handle taskStream events for streaming LLM tokens
  this.on('taskStream', (msg) => {
    const { ticketId, content, done } = msg.payload;
  });

### Structured Result with responseSchema

  const { ticketId } = await call(await dep('AgentAbject'), 'startTask', {
    agentId: 'target-agent-id',
    task: 'Extract product info from the page',
    responseSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        price: { type: 'number' },
        inStock: { type: 'boolean' },
      },
      required: ['name', 'price'],
    },
  });
  // taskResult event: { ticketId, success, result: { name, price, inStock }, steps, validationErrors? }

### Poll a Ticket

  const status = await call(await dep('AgentAbject'), 'getTicket', { ticketId });
  // status: { ticketId, status: 'pending'|'running'|'completed'|'failed', phase, step, maxSteps, result?, error? }

### List Registered Agents

  const agents = await call(await dep('AgentAbject'), 'listAgents', {});
  // agents: [{ agentId, name, description, status, activeTasks }]

### Get Agent State (with current tasks and goals)

  const state = await call(await dep('AgentAbject'), 'getAgentState', { agentId: 'some-agent-id' });
  // state: { agentId, name, description, status, tasks: [{ id, phase, task, step, goalId }] }
  // Each active task includes its goalId for cross-referencing with GoalManager

### Cancel a Task

  await call(await dep('AgentAbject'), 'cancelTask', { taskId: 'ticket-id' });

### Goal Tracking

Every task automatically gets a Goal (via GoalManager) for cross-agent progress tracking.
Pass an existing goalId to link a task to a parent goal:

  const { ticketId } = await call(await dep('AgentAbject'), 'startTask', {
    task: 'Do something',
    goalId: 'existing-goal-id',  // optional — task runs without a goal if omitted
  });

Inside job code, goal helpers are available automatically:
- await updateGoal('Building UI...', 'phase-name')
- await getGoal()  // returns current Goal object
- await completeGoal(result)
- await failGoal('reason')

### Task Dispatch & Semantic Matching

Tasks are dispatched to agents via TupleSpace. Each agent is asked "how would you
accomplish this task?" and describes its approach. An evaluator picks the most
efficient approach. Write clear, descriptive agent descriptions to improve matching.

### Creating a User Agent (ScriptableAbject as Agent)

Any ScriptableAbject can register as an agent. In the startup/show handler, call registerAgent.
AgentAbject will then send executeTask, agentObserve, and agentAct messages to the object
when tasks are dispatched to it via the ask protocol.

  // Register as agent (in startup or show handler):
  await call(await dep('AgentAbject'), 'registerAgent', {
    name: 'MyAgent',
    description: 'Short description of what this agent handles',
    systemPrompt: 'You are an agent that specializes in...',
    config: {
      maxSteps: 15,
      timeout: 180000,
      terminalActions: {
        done: { type: 'success', resultFields: ['result'] },
        fail: { type: 'error', resultFields: ['reason'] },
      },
      intermediateActions: ['reply'],
    },
    canExecute: true,
  });
  // Returns: { agentId }

  // Unregister (in hide handler):
  await call(await dep('AgentAbject'), 'unregisterAgent', {});

The registered object must implement these handlers to participate in the agent loop:

  executeTask(msg) — Called when a task is dispatched to this agent from TupleSpace.
    msg.payload: { goalId, description, data }
    The handler should call startTask on AgentAbject to begin the observe-think-act loop.

  agentObserve(msg) — Called during the observe phase.
    msg.payload: { taskId }
    Return: { observation: string } describing the current state/context.

  agentAct(msg) — Called during the act phase with the LLM's chosen action.
    msg.payload: { taskId, action: { action, reasoning, ...params } }
    Return: { success: boolean, data?: any, error?: string }

  taskResult(msg) — Receives the final result when a task completes.
    msg.payload: { ticketId, success, result?, error?, steps }

### IMPORTANT
- startTask returns { ticketId } immediately — it does NOT block until completion.
- Results arrive asynchronously via a taskResult event sent to the caller.
- taskProgress events provide live step/phase updates during execution.
- taskStream events provide streaming LLM tokens during the think phase.
- Agents must be registered before tasks can be sent to them.
- listTasks includes goalId on each task entry for cross-referencing with GoalManager.
- getAgentState returns an agent's active tasks with their goalIds — use it to see what an agent is working on.`;
  }

  protected override async handleAsk(question: string): Promise<string> {
    let prompt = this.askPrompt(question);

    // Dynamically include the list of currently registered agents
    if (this.registeredAgents.size > 0) {
      prompt += '\n\n### Currently Registered Agents\n';
      for (const agent of this.registeredAgents.values()) {
        const activeTasks = this.countActiveTasks(agent.agentId);
        const status = activeTasks > 0 ? `busy (${activeTasks} tasks)` : 'idle';
        prompt += `- **${agent.name}** [${status}]: ${agent.description}\n`;
      }
    }

    return this.askLlm(prompt, question, 'balanced');
  }

  private delegations = new Map<string, { parentTaskId:string; taskId:string; agentId:AbjectId; task:string; status:'starting'|'running'|'done'|'error'; result?:unknown; error?:string }>();
  /**
   * The goal of the live task whose current action is a message to this
   * agent. An agent that starts a task because another task called it (an
   * ObjectAgent `call` to SkillAgent's runTask, say) is doing the caller's
   * work: sharing its goal lets cancelling the goal reach that work, lets
   * waiting for the goal to go quiet see it, and keeps its evidence on the
   * goal. Anything ambiguous (callers without a goal, or on different goals)
   * links nothing.
   */
  private goalOfCallingTask(agentId: AbjectId): string | undefined {
    const name = this.registeredAgents.get(agentId)?.name;
    const goals = new Set<string | undefined>();
    for (const e of this.taskEntries.values()) {
      if (e.finished || e.state.phase === 'error') continue;
      const target = (e.outstandingOperation as { action?: { object?: unknown } } | undefined)?.action?.object;
      if (target === undefined || (target !== agentId && target !== name)) continue;
      goals.add(e.goalId ?? e.incomingGoalId);
    }
    const [only] = goals;
    return goals.size === 1 ? only : undefined;
  }

  /**
   * Whether a live private task's current action is a message to this agent.
   * Work an agent starts because a private task called it is that task's
   * work (the reasoning of goalOfCallingTask), so it is private too. Any
   * private caller is enough: the flag only restricts.
   */
  private privateCallingTask(agentId: AbjectId): boolean {
    const name = this.registeredAgents.get(agentId)?.name;
    for (const e of this.taskEntries.values()) {
      if (!e.private || e.finished || e.state.phase === 'error') continue;
      const action = (e.outstandingOperation as { action?: Record<string, unknown> } | undefined)?.action;
      if (!action) continue;
      for (const target of [action.object, action.target, action.agent]) {
        if (target !== undefined && (target === agentId || target === name)) return true;
      }
    }
    return false;
  }

  /**
   * Who may read a private task: its agent, its caller, this runtime, and the
   * built-in objects of its goal's circle (PRIVATE_TASK_READERS). Everyone
   * reads an ordinary task. The returned check asks the Registry at most once
   * per caller, so a listing pays for one lookup however many tasks it holds.
   */
  private taskVisibility(msg: AbjectMessage): (task: { private?: boolean; agentId: AbjectId; callerId: AbjectId; state?: { id: string } }) => Promise<boolean> {
    const callerId = msg.routing.from;
    let reader: Promise<boolean> | undefined;
    let stepOf: Promise<string | undefined> | undefined;
    return async task => {
      if (!task.private || callerId === this.id || callerId === task.agentId || callerId === task.callerId) return true;
      if (await (reader ??= this.isBuiltInCaller(callerId, PRIVATE_TASK_READERS))) return true;
      // Every job's calls arrive from JobManager, whoever wrote the job, so
      // JobManager is no reader by name: a job sees a private task only when
      // it is this runtime's own step for that very task.
      const stepTask = await (stepOf ??= this.runtimeStepTaskOf(msg));
      return stepTask !== undefined && stepTask === task.state?.id;
    };
  }

  /**
   * The task a call made by a job works for, when the job is one this runtime
   * submitted (JobManager's invocation context says who submitted it);
   * undefined for any other caller or job.
   */
  private async runtimeStepTaskOf(msg: AbjectMessage): Promise<string | undefined> {
    const jobs = await this.discoverDep('JobManager');
    if (!jobs || msg.routing.from !== jobs) return undefined;
    try {
      const context = await this.request<{ callerId?: AbjectId; taskId?: string } | null>(
        request(this.id, jobs, 'getInvocationContext', { messageId: msg.header.messageId }), 10_000);
      return context?.callerId === this.id ? context.taskId : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * A private task's start: its agent joins the goal's crew (the circle that
   * may read the goal), and the LLM keeps no text of calls made under its id.
   */
  private async enterPrivate(entry: TaskEntry): Promise<void> {
    const goalId = entry.goalId ?? entry.incomingGoalId;
    if (goalId) {
      this.privateGoals.add(goalId);
      await this.addCrew(goalId, entry.agentId);
    }
    await this.markPrivate(entry.state.id, true);
  }

  /** Ask GoalManager to admit an agent to a private goal's circle. */
  private async addCrew(goalId: string, agentId: AbjectId): Promise<void> {
    requireNonEmpty(goalId, 'goalId');
    if (!this.goalManagerId) return;
    try {
      await this.request(request(this.id, this.goalManagerId, 'addCrew', { goalId, agentId }), 10_000);
    } catch (err) {
      log.warn(`addCrew for private goal ${goalId.slice(0, 8)} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Tell the LLM to keep (or stop keeping) a task's calls out of its text records. */
  private async markPrivate(taskId: string, active: boolean): Promise<void> {
    requireNonEmpty(taskId, 'taskId');
    const llmId = this.llmId ?? await this.discoverDep('LLM') ?? undefined;
    if (!llmId) return;
    try {
      await this.request(request(this.id, llmId, 'markPrivate', { taskId, active }), 5_000);
    } catch (err) {
      log.warn(`markPrivate for task ${taskId.slice(0, 8)} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Drop every in-memory trace of private tasks: their entries, queued work,
   * delegations, held payloads and progress echoes, and the goals they named.
   * A task still running is cancelled and dropped when its loop ends. Private
   * tasks were never checkpointed, so nothing durable remains to delete.
   */
  private forgetPrivateTasks(taskIds: ReadonlySet<string>, goalIds: ReadonlySet<string>): number {
    const goals = new Set(goalIds);
    let dropped = 0;
    for (const taskId of taskIds) {
      const entry = this.taskEntries.get(taskId);
      if (!entry) continue;
      const goalId = entry.goalId ?? entry.incomingGoalId;
      if (goalId) goals.add(goalId);
      if (!entry.finished) {
        entry.forgotten = true;
        if (entry.state.phase !== 'error') {
          entry.state.phase = 'error';
          entry.state.error = 'Cancelled';
          this.cancelDescendants(taskId);
          void this.withdrawPendingQuestions(taskId);
          this.notifyAgentCancelled(entry, 'goal stopped');
        }
        continue;
      }
      this.taskEntries.delete(taskId);
      this.pendingQuestions.clearTask(taskId);
      const idx = this.taskOrder.indexOf(taskId);
      if (idx >= 0) this.taskOrder.splice(idx, 1);
      for (const [key, streaming] of this.streamingEntries) if (streaming === entry) this.streamingEntries.delete(key);
      this.staleSlotStrikes.delete(taskId);
      void this.markPrivate(taskId, false);
      dropped++;
    }
    for (const q of this.agentTaskQueues.values()) {
      const before = q.pending.length;
      q.pending = q.pending.filter(t => !(taskIds.has(t.taskId) || (t.private && t.goalId && goals.has(t.goalId))));
      dropped += before - q.pending.length;
    }
    for (const [key, d] of this.delegations) {
      if (taskIds.has(d.parentTaskId) || taskIds.has(d.taskId)) this.delegations.delete(key);
    }
    for (const goalId of goals) {
      this.privateGoals.delete(goalId);
      this.pausedGoals.delete(goalId);
      this.lastGoalProgressTs.delete(goalId);
      this.lastGoalProgressMessage.delete(goalId);
    }
    return dropped;
  }

  private cancelDescendants(parentTaskId:string):void {
    for (const child of this.delegations.values()) {
      if (child.parentTaskId!==parentTaskId || child.status==='done' || child.status==='error') continue;
      child.status='error'; child.error='Parent task cancelled';
      this.cancelledBeforeStart.set(child.taskId,Date.now());
      const entry=this.taskEntries.get(child.taskId);
      if (entry && !entry.finished) { entry.state.phase='error'; entry.state.error=child.error; void this.withdrawPendingQuestions(child.taskId); this.notifyAgentCancelled(entry,child.error); }
      this.cancelDescendants(child.taskId);
    }
  }

  private deliveryTimer?: ReturnType<typeof setInterval>;
  private sessionStoreId?: AbjectId;
  private dialogBrokerId?: AbjectId;
  private readonly pendingQuestions = new PendingQuestionTracker();

  private async resolveDialogBrokerId(): Promise<AbjectId | undefined> {
    if (this.dialogBrokerId) return this.dialogBrokerId;
    const id = await this.discoverDep('DialogBroker');
    if (id) this.dialogBrokerId = id;
    return this.dialogBrokerId;
  }

  private withdrawPendingQuestions(taskId: string): Promise<string[]> {
    const cancelled = this.pendingQuestions.markCancelled(taskId);
    const dialogIds = cancelled.map(r => r.dialogId);
    if (dialogIds.length === 0) return Promise.resolve([]);
    return (async () => {
      const brokerId = await this.resolveDialogBrokerId();
      if (brokerId) {
        await Promise.allSettled(
          dialogIds.map(dialogId =>
            this.request(request(this.id, brokerId, 'cancel', { dialogId })).catch(() => false),
          ),
        );
      }
      return dialogIds;
    })();
  }

  private async checkpointSession(entry: TaskEntry, outstandingOperation: unknown = entry.outstandingOperation): Promise<void> {
    // A private task keeps nothing in Storage: it lives in memory and ends with its goal.
    if (!this.sessionStoreId || entry.private) return;
    await this.archivePayloads(entry);
    const usage=this.llmId?await this.request<SessionRecord['usage']>(request(this.id,this.llmId,'getTaskUsage',{taskId:entry.state.id,sessionId:entry.sessionId})).catch(()=>undefined):undefined;
    const specialist = entry.config.snapshotMethod ? await this.request(request(this.id, entry.agentId, entry.config.snapshotMethod, { taskId: entry.state.id })) : undefined;
    const result = await this.request<{ success: boolean; session?: SessionRecord }>(request(this.id, this.sessionStoreId, 'checkpoint', {
      id: entry.sessionId ?? entry.state.id, expectedRevision: entry.sessionRevision ?? 0,
      agentName: this.registeredAgents.get(entry.agentId)?.name, agentId: entry.agentId, intent: entry.state.task, goalId: entry.goalId, parentId: entry.parentTaskId,
      status: entry.settling && outstandingOperation ? 'partial' : entry.state.phase === 'done' && entry.candidateAccepted ? 'accepted' : entry.state.phase === 'error' ? 'partial' : 'running',
      snapshot: encodeAgentState({ state: entry.state, config: entry.config, systemPrompt: entry.systemPrompt,
        taskPrompt: entry.taskPrompt, responseSchema: entry.responseSchema, dispatchTupleId: entry.dispatchTupleId, predictions: entry.predictions,
        injectedKnowledge: entry.injectedKnowledge, knowledgeScopes: entry.knowledgeScopes, refreshKnowledgePrompt: entry.refreshKnowledgePrompt, patternSelections: entry.patternSelections, knowledgeLabels: entry.knowledgeLabels, readOnly: entry.readOnly, payloads: entry.payloads, archivedPayloads: entry.archivedPayloads, payloadSeq: entry.payloadSeq, pendingPrediction: entry.pendingPrediction, goalNotes: entry.goalNotes, goalNotesShown: entry.goalNotesShown, specialist,
        ...(entry.compactionBreaker ? { compactionBreaker: entry.compactionBreaker.toSnapshot() } : {}),
        ...(this.pendingQuestions.listForTask(entry.state.id).length > 0
          ? { pendingQuestions: this.pendingQuestions.serializeTask(entry.state.id) }
          : {}),
        children: [...this.delegations.values()].filter(d=>d.parentTaskId===entry.state.id) }),
      outstandingOperation, ...(usage?{usage}:{}),
      ...(entry.delivery ? { outbox: [entry.delivery] } : {}),
      outcome: { result: entry.state.result, error: entry.state.error },
    }));
    if (!result.success || !result.session) throw new Error('Session revision conflict; this attempt cannot continue');
    entry.sessionId = result.session.id; entry.sessionRevision = result.session.revision;
  }

  private deliveringOutbox = false;

  /** Names describe roles, not identities: many independent conversations are Chat. */
  private resolveSessionAgent(agentId: string | undefined, name?: string) {
    const exact = agentId ? this.registeredAgents.get(agentId as AbjectId) : undefined;
    if (exact && (!name || exact.name === name)) return exact;
    // Conversation identity cannot be recovered by choosing another Chat.
    if (!name || name === 'Chat') return undefined;
    const matches = [...this.registeredAgents.values()].filter(a => a.name === name);
    return matches.length === 1 ? matches[0] : undefined;
  }

  private deliveryRetries = new Map<string, { attempts: number; after: number }>();

  private async deliverSessionOutbox(): Promise<void> {
    if (!this.sessionStoreId || this.deliveringOutbox) return;
    this.deliveringOutbox = true;
    try {
      const items = await this.request<Array<SessionRecord['outbox'][number] & { sessionId: string }>>(request(this.id, this.sessionStoreId, 'pendingDeliveries', {}));
      const pending = new Set(items.map(item => `${item.sessionId}:${item.id}`));
      for (const key of this.deliveryRetries.keys()) if (!pending.has(key)) this.deliveryRetries.delete(key);
      for (const item of items) {
        const retryKey = `${item.sessionId}:${item.id}`;
        if ((this.deliveryRetries.get(retryKey)?.after ?? 0) > Date.now()) continue;
        try {
          const destination = this.resolveSessionAgent(item.destination, item.destinationName)?.agentId ?? item.destination;
          // Rehydrate a restarted specialist before replaying its terminal commit.
          if (!this.taskEntries.has((item.payload as { ticketId: string }).ticketId)) {
            const session = await this.request<SessionRecord>(request(this.id, this.sessionStoreId, 'get', { id: item.sessionId }));
            const collaborator = this.registeredAgents.get(destination as AbjectId);
            if (collaborator?.name === session.agentName && collaborator.config.restoreMethod) {
              const saved = decodeAgentState<any>(session.snapshot);
              await this.request(request(this.id, destination as AbjectId, collaborator.config.restoreMethod, { taskId: (item.payload as { ticketId: string }).ticketId, snapshot: saved?.specialist, terminalDelivery: true }));
            }
          }
          await this.request(request(this.id, destination as AbjectId, 'taskResult', item.payload), 10000);
          await this.request(request(this.id, this.sessionStoreId, 'ackDelivery', { sessionId: item.sessionId, deliveryId: item.id }));
          this.deliveryRetries.delete(retryKey);
        } catch {
          const attempts = (this.deliveryRetries.get(retryKey)?.attempts ?? 0) + 1;
          this.deliveryRetries.set(retryKey, { attempts, after: Date.now() + Math.min(60000, 3000 * 2 ** Math.min(attempts, 5)) });
        }
      }
    } finally { this.deliveringOutbox = false; }
  }

  protected override async onInit(): Promise<void> {
    this.sessionStoreId = await this.discoverDep('TaskSession') ?? undefined;
    this.deliveryTimer=setInterval(()=>{void this.deliverSessionOutbox().catch(()=>{});},3000);
    this.deliveryTimer.unref?.();
    this.llmId = await this.discoverDep('LLM') ?? undefined;
    this.jobManagerId = await this.discoverDep('JobManager') ?? undefined;
    this.goalManagerId = await this.discoverDep('GoalManager') ?? undefined;
    this.tupleSpaceId = await this.discoverDep('TupleSpace') ?? undefined;
    this.dialogBrokerId = await this.discoverDep('DialogBroker') ?? undefined;
    // No TupleSpace watcher and no periodic scan: under the Scrum model,
    // ScrumMaster places tasks via enqueueTask. AgentAbject runs the OTA
    // loop for each queued task and pops the next one when the current
    // task terminates. There is nothing to scan for.
    //
    // The one thing worth sweeping is the queues themselves — see
    // sweepStaleQueueSlots.
    this.queueSweepTimer = setInterval(
      () => { void this.sweepStaleQueueSlots(); void this.deliverSessionOutbox().catch(err => log.warn('Session delivery deferred:', err)); },
      AgentAbject.QUEUE_SWEEP_INTERVAL_MS,
    );
    this.queueSweepTimer.unref?.();
  }

  protected override async onStop(): Promise<void> {
    if(this.deliveryTimer)clearInterval(this.deliveryTimer);
    if (this.queueSweepTimer) {
      clearInterval(this.queueSweepTimer);
      this.queueSweepTimer = undefined;
    }
    // Drain in-flight tasks to error so any awaiting callers get a clean
    // signal rather than hanging. Pending queues drop on the floor — they
    // weren't started so there's no partial work to surface.
    for (const [agentId, q] of this.agentTaskQueues) {
      for (const taskId of q.inFlight.keys()) {
        const entry = this.taskEntries.get(taskId);
        if (entry && entry.state.phase !== 'done' && entry.state.phase !== 'error') {
          entry.state.phase = 'error';
          entry.state.error = 'AgentAbject stopped';
        }
        await this.withdrawPendingQuestions(taskId);
      }
      q.pending.length = 0;
      void agentId;
    }
    for (const taskId of this.taskEntries.keys()) {
      await this.withdrawPendingQuestions(taskId);
    }
    this.agentTaskQueues.clear();
  }

  /** Resolve a required dependency lazily. */
  private async cachedDepOrThrow(name: string, cached: AbjectId | undefined): Promise<AbjectId> {
    if (cached) return cached;
    const id = await this.discoverDep(name);
    if (!id) throw new Error(`Required dependency '${name}' not found in Registry`);
    return id;
  }

  private setupHandlers(): void {
    describeMessages(this.manifest, [
      { name: "getRetainedReviewProposals", description: "TaskReviewer recovers original completion proposals from durable review sessions, without replaying tasks.", parameters: {} },
      { name: "getSessions", description: "Inspect durable sessions, outcomes and unknown operations.", parameters: {  } },
      { name: "delegateTask", description: "Ask and execute a bounded child task, including on the same agent. Stable operationId prevents duplicate delegation; parent cancellation and goal budget propagate. Poll getDelegations for evidence.", parameters: { parentTaskId: protocolText, agentId: protocolText, task: protocolText, operationId: protocolText } },
      { name: "getDelegations", description: "Inspect child tasks and their results or interruptions.", parameters: { taskId: protocolText } },
      { name: "resumeTask", description: "Resume from a durable checkpoint after reconciling unknown effects.", parameters: { "id": protocolText, "expectedRevision": protocolNumber } },
      { name: "forkTask", description: "Fork conversation and evidence; external changes are not undone.", parameters: { "id": protocolText, "newId": protocolText } },
      { name: "reconcileTask", description: "Record receiver evidence for an unresolved operation before resumption.", parameters: { "id": protocolText, "expectedRevision": protocolNumber, "evidence": protocolText, "outcome": protocolObject } },
      { name: "forgetPrivateGoal", description: "GoalManager only (event): a private goal ended; drop every record of its tasks (entries, queued work, payloads, delegations).", parameters: { goalId: protocolText, taskIds: { kind: 'array', elementType: protocolText } } },
    ]);
    // ── Registration ──
    this.on('registerAgent', async (msg: AbjectMessage) => {
      const { name, description, systemPrompt, config, canExecute, joinsPlanning } =
        msg.payload as { name: string; description: string; systemPrompt?: string; config?: AgentConfig; canExecute?: boolean; joinsPlanning?: boolean };
      const agentId = msg.routing.from;
      const resolved = resolveConfig(config);

      this.registeredAgents.set(agentId, {
        agentId,
        name,
        description,
        systemPrompt,
        config: resolved,
        canExecute: canExecute ?? true,
        joinsPlanning: joinsPlanning ?? true,
        registeredAt: Date.now(),
      });

      log.info(`Agent registered: "${name}" (${agentId})`);
      this.changed('agentRegistered', { agentId, name });
      return { agentId };
    });

    this.on('unregisterAgent', async (msg: AbjectMessage) => {
      const agentId = msg.routing.from;
      const deleted = this.registeredAgents.delete(agentId);
      // Drop any queued tasks for this agent — they have nowhere to run now.
      // In-flight tasks remain in taskEntries for their last bit of cleanup
      // (the state machine will be torn down when its handlers stop responding).
      const q = this.agentTaskQueues.get(agentId);
      if (q) {
        if (q.pending.length > 0) {
          log.info(`Agent ${agentId} unregistered with ${q.pending.length} pending task(s); dropping`);
        }
        this.agentTaskQueues.delete(agentId);
      }
      if (deleted) log.info(`Agent unregistered: ${agentId}`);
      return { success: deleted };
    });

    this.on('listAgents', async () => {
      return [...this.registeredAgents.values()].map(agent => {
        const activeTasks = this.countActiveTasks(agent.agentId);
        return {
          agentId: agent.agentId,
          name: agent.name,
          description: agent.description,
          canExecute: agent.canExecute,
          joinsPlanning: agent.joinsPlanning,
          status: activeTasks > 0 ? 'busy' : 'idle',
          activeTasks,
        };
      });
    });

    this.on('getDelegations', async msg => {
      const { taskId }=msg.payload as { taskId:string };
      const parent=this.taskEntries.get(taskId);
      if (parent && !(await this.taskVisibility(msg)(parent))) return [];
      return [...this.delegations.values()].filter(d=>d.parentTaskId===taskId).map(d=>structuredClone(d));
    });
    this.on('delegateTask', async msg => {
      const p=msg.payload as { parentTaskId:string; agentId:AbjectId; task:string; operationId:string };
      const parent=this.taskEntries.get(p.parentTaskId);
      if (!parent || parent.finished || parent.state.phase==='error' || parent.agentId!==msg.routing.from) throw new Error('Delegation requires the caller’s active parent task');
      if (!p.operationId || !p.task?.trim()) throw new Error('Delegation requires intent and a stable operationId');
      const key=`${p.parentTaskId}:child:${p.operationId}`;
      const existing=this.delegations.get(key);
      if (existing) {
        if (existing.task!==p.task || existing.agentId!==p.agentId) throw new Error('Conflicting delegation operation');
        return structuredClone(existing);
      }
      if ([...this.delegations.values()].filter(d=>d.parentTaskId===p.parentTaskId).length>=8) throw new Error('Parent child-task limit reached');
      let depth=0,cursor:TaskEntry|undefined=parent;
      while(cursor?.parentTaskId){if(++depth>=4)throw new Error('Delegation depth limit reached');cursor=this.taskEntries.get(cursor.parentTaskId);}
      const target=this.registeredAgents.get(p.agentId);
      if (!target?.canExecute) throw new Error('Collaborator does not execute tasks; Ask for its direct protocol');
      // A private parent delegates only to built-in agents, each admitted to
      // the goal's circle before it hears the task.
      if (parent.private) {
        if (!(await this.isBuiltInCaller(p.agentId))) throw new Error(PRIVATE_BUILT_IN_ONLY);
        const parentGoal = parent.goalId ?? parent.incomingGoalId;
        if (parentGoal) await this.addCrew(parentGoal, p.agentId);
      }
      const child={parentTaskId:p.parentTaskId,taskId:key,agentId:p.agentId,task:p.task,status:'starting' as const};
      this.delegations.set(key,child);
      await this.checkpointSession(parent);
      let agreement: unknown;
      try { agreement=await this.request(request(this.id,p.agentId,'ask',{question:`Can you execute this bounded child task using executeTask? ${p.task}. Return constraints, expected evidence, and failure semantics. It shares its parent's goal budget and cancellation.`,...(parent.private?{private:true}:{})}),30000); }
      catch (err) { const d=this.delegations.get(key)!; d.status='error'; d.error=String(err); await this.checkpointSession(parent); throw err; }
      if (parent.finished || String(parent.state.phase)==='error' || this.cancelledBeforeStart.has(key)) throw new Error('Parent was cancelled during collaborator negotiation');
      const declined = await this.delegationJudgment(parent, p.task, target, agreement);
      if (declined) { const d=this.delegations.get(key)!; d.status='error'; d.error=declined; await this.checkpointSession(parent); throw new Error(declined); }
      this.delegations.get(key)!.status='running';
      parent.state.llmMessages.push({role:'user',content:`Child agreement ${key}: ${JSON.stringify(agreement)}`});
      // Direct receiver execution gives a same-agent child its own task context and
      // queue; it cannot wait behind its parent in the runtime dispatch queue.
      void this.request(request(this.id,p.agentId,'executeTask',{taskId:key,tupleId:key,
        description:p.task,goalId:parent.goalId ?? parent.incomingGoalId,
        data:{parentTaskId:p.parentTaskId},config:{directExecution:true,maxSteps:Math.min(15,parent.state.maxSteps-parent.state.step)},
        ...(parent.private?{private:true}:{})}),600000).then(result=>{
          // Gone when a private goal was forgotten while the child ran.
          const d=this.delegations.get(key); if(!d||d.status==='error')return;
          d.status=(result && typeof result==='object' && 'success' in result && result.success===false)?'error':'done';d.result=result;
          parent.state.llmMessages.push({role:'user',content:`Child ${key} reported: ${JSON.stringify(result)}`});
          this.changed('childTaskCompleted',parent.private?{parentTaskId:p.parentTaskId,taskId:key,private:true}:{parentTaskId:p.parentTaskId,taskId:key,result});
        },err=>{const d=this.delegations.get(key);if(!d)return;d.status='error';d.error=String(err);});
      return structuredClone(child);
    });

    this.on('getRetainedReviewProposals', async msg => {
      if (msg.routing.from !== await this.discoverDep('TaskReviewer')) throw new Error('Review recovery belongs to TaskReviewer');
      if (!this.sessionStoreId) return [];
      const sessions = await this.request<SessionRecord[]>(request(this.id, this.sessionStoreId, 'list', {}));
      const recovered = [], seen = new Set<string>();
      for (const summary of sessions.filter(s => s.agentName === 'TaskReviewer').sort((a,b) => b.updatedAt - a.updatedAt)) {
        const session = await this.request<SessionRecord>(request(this.id, this.sessionStoreId, 'get', { id: summary.id }));
        if (!session?.snapshot) continue;
        const stored = decodeAgentState<any>(session.snapshot);
        const extra = stored?.specialist;
        if (!extra?.goalId || extra.kind !== 'review' || seen.has(extra.goalId)) continue;
        seen.add(extra.goalId);
        if (extra.decisions?.length) continue;
        let result: unknown;
        for (const message of [...(Array.isArray(stored.state?.llmMessages) ? stored.state.llmMessages : [])].reverse()) {
          if (message.role !== 'assistant' || typeof message.content !== 'string') continue;
          for (const text of this.extractAllBalancedJson(message.content)) {
            try { const action = JSON.parse(text); if (action.action === 'done' && action.result?.knowledgeUpdates) { result = action.result; break; } } catch { /* invalid original text remains unavailable */ }
          }
          if (result) break;
        }
        if (result) recovered.push({ taskId: session.id, goalId: extra.goalId, result, records: extra.records ?? [] });
        if (recovered.length >= 5) break;
      }
      return recovered;
    });
    this.on('getSessions', async () => this.sessionStoreId
      ? this.request(request(this.id, this.sessionStoreId, 'list', {})) : []);
    this.on('forkTask', async (msg: AbjectMessage) => {
      if (!this.sessionStoreId) throw new Error('TaskSession unavailable');
      return this.request(request(this.id, this.sessionStoreId, 'fork', msg.payload));
    });
    this.on('reconcileTask', async (msg: AbjectMessage) => {
      if (!this.sessionStoreId) throw new Error('TaskSession unavailable');
      return this.request(request(this.id, this.sessionStoreId, 'reconcile', msg.payload));
    });
    this.on('resumeTask', async (msg: AbjectMessage) => {
      if (!this.sessionStoreId) throw new Error('TaskSession unavailable');
      const p = msg.payload as { id: string; expectedRevision: number };
      const current = await this.request<SessionRecord>(request(this.id, this.sessionStoreId, 'get', { id: p.id }));
      const agent = this.resolveSessionAgent(current?.agentId, current?.agentName);
      if (!agent) throw new Error('Session agent is unavailable; Ask for a compatible collaborator');
      const stored = decodeAgentState<any>(current?.snapshot);
      if (!stored?.state) throw new Error('Session has no resumable conversation');
      if (this.restoringAgents.has(agent.agentId) || this.agentTaskQueues.get(agent.agentId)?.inFlight.size
          || [...this.taskEntries.values()].some(e => e.agentId === agent.agentId && !e.finished)) throw new Error('Collaborator still has active work; retry restoration when it settles');
      this.restoringAgents.add(agent.agentId);
      try {
        if (stored.dispatchTupleId && this.goalManagerId) {
          const admission = await this.request<{ accepted: boolean; reason?: string }>(request(this.id, this.goalManagerId, 'admitTask', { taskId: stored.dispatchTupleId, goalId: current.goalId }));
          if (!admission.accepted) throw new Error(admission.reason ?? 'This plan no longer owns the interrupted task; fork to reconsider it');
        }
        const resumed = await this.request<{ success: boolean; session: SessionRecord }>(request(this.id, this.sessionStoreId, 'resume', p));
        if (!resumed.success) return resumed;
        const taskId = `${p.id}:attempt-${resumed.session.attempt}`;
        try {
          if (agent.config.restoreMethod) await this.request(request(this.id, agent.agentId, agent.config.restoreMethod, { taskId, snapshot: stored.specialist }));
        } catch (err) {
          await this.request(request(this.id, this.sessionStoreId, 'checkpoint', { id: p.id, expectedRevision: resumed.session.revision, status: 'partial', outcome: { error: String(err) } }));
          throw err;
        }
        const completedSteps = Math.max(stored.state.step ?? 0, ...(stored.predictions ?? []).map((p: PredictionRecord) => p.step));
        const state: AgentTaskState = { ...stored.state, id: taskId, phase: 'observing', step: completedSteps,
          maxSteps: Math.max(stored.state.maxSteps ?? 0, completedSteps + (agent.config.maxSteps ?? DEFAULT_CONFIG.maxSteps)),
          action: undefined, lastResult: undefined, error: undefined, result: undefined };
        state.llmMessages.push({ role: 'user', content: 'Resumed from a durable checkpoint. Re-observe current collaborators and artifacts through Ask; previously verified state may have changed. Continue the plan from the retained evidence.' });
        const entry: TaskEntry = { state, agentId: agent.agentId, callerId: agent.agentId, config: mergeConfig(agent.config, { ...stored.config, completionMethod: agent.config.completionMethod, snapshotMethod: agent.config.snapshotMethod, restoreMethod: agent.config.restoreMethod }),
          systemPrompt: stored.systemPrompt, taskPrompt: stored.taskPrompt, responseSchema: stored.responseSchema,
          goalId: current.goalId, dispatchTupleId: stored.dispatchTupleId, parentTaskId: current.parentId, predictions: stored.predictions, injectedKnowledge: stored.injectedKnowledge, patternSelections: stored.patternSelections,
          knowledgeLabels: stored.knowledgeLabels, readOnly: stored.readOnly === true ? true : undefined,
          knowledgeScopes: stored.knowledgeScopes, refreshKnowledgePrompt: stored.refreshKnowledgePrompt,
          payloads: stored.payloads, archivedPayloads: stored.archivedPayloads, payloadSeq: stored.payloadSeq, pendingPrediction: undefined, goalNotes: stored.goalNotes, goalNotesShown: stored.goalNotesShown, sessionId: p.id, sessionRevision: resumed.session.revision, telemetry: new TaskTelemetryAccumulator(),
          compactionBreaker: stored.compactionBreaker && typeof stored.compactionBreaker === 'object' && stored.compactionBreaker.version === 1
            ? CompactionCircuitBreaker.fromSnapshot(stored.compactionBreaker as CompactionCircuitBreakerSnapshot)
            : new CompactionCircuitBreaker() };
        for (const child of stored.children ?? []) this.delegations.set(child.taskId,{...child,status:child.status==='done'?'done':'error',error:child.status==='done'?undefined:'Interrupted child: inspect its session before continuing'});
        if (stored.pendingQuestions && typeof stored.pendingQuestions === 'object') {
          const prevTaskId = (stored.pendingQuestions as { taskId?: unknown }).taskId;
          if (typeof prevTaskId === 'string' && prevTaskId.length > 0 && prevTaskId !== taskId) {
            this.pendingQuestions.clearTask(prevTaskId);
          }
          this.pendingQuestions.restoreTask({ ...(stored.pendingQuestions as Record<string, unknown>), taskId });
        }
        this.taskEntries.set(taskId, entry); this.taskOrder.unshift(taskId);
        let queue = this.agentTaskQueues.get(agent.agentId);
        if (!queue) { queue = { inFlight: new Map(), pending: [] }; this.agentTaskQueues.set(agent.agentId, queue); }
        queue.inFlight.set(taskId, { taskId, goalId: current.goalId });
        void this.runTaskAsync(entry);
        return { ticketId: taskId, sessionId: p.id };
      } finally {
        this.restoringAgents.delete(agent.agentId);
        this.processNextInQueue(agent.agentId);
      }
    });

    // ── Task Management ──
    this.on('startTask', async (msg: AbjectMessage) => {
      const {
        agentId: targetAgentId,
        taskId: callerTaskId,
        task,
        systemPrompt,
        taskPrompt,
        initialMessages,
        config: taskConfig,
        responseSchema,
        goalId: incomingGoalId,
        dispatchTupleId: requestedDispatchTupleId,
        recallQuery,
      } = msg.payload as {
        agentId?: AbjectId;
        taskId?: string;
        task: string;
        recallQuery?: string;
        systemPrompt?: string;
        taskPrompt?: string;
        initialMessages?: AgentMessage[];
        config?: Partial<AgentConfig>;
        responseSchema?: Record<string, unknown>;
        goalId?: string;
        dispatchTupleId?: string;
      };

      const callerId = msg.routing.from;

      // Determine agent: explicit agentId, or caller if registered
      const agentId = targetAgentId ?? (this.registeredAgents.has(callerId) ? callerId : undefined);
      if (!agentId) {
        const known = [...this.registeredAgents.values()].map(a => a.name).join(', ');
        throw new Error(
          `startTask needs an 'agentId': the caller is not itself a registered agent. ` +
          `Registered agents: ${known || '(none)'}. To hand work to one of them, use enqueueTask with its agentId.`
        );
      }

      const agent = this.registeredAgents.get(agentId);
      if (!agent) throw new Error(`Agent "${agentId}" is not registered`);
      if (this.restoringAgents.has(agentId)) throw new Error('Agent is restoring a session; enqueue work instead of starting it directly');

      const taskId = callerTaskId ?? `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      // Queue identity and TupleSpace identity are independent. The runtime's
      // own admission record is authoritative, including an absent tuple for
      // internal planning tasks and direct work sharing a goal.
      const queued = this.agentTaskQueues.get(agentId)?.inFlight.get(taskId)?.queued;
      const dispatchTupleId = queued ? queued.dispatchTupleId : requestedDispatchTupleId;
      return withKeyedLock(`${this.id}:admission:${taskId}`, async () => {
      // Cancelled while the agent was still setting up. Starting now would run
      // work the caller already withdrew, in a slot that has been given away.
      if (this.cancelledBeforeStart.has(taskId)) {
        throw new Error(`Task ${taskId} was cancelled before it started`);
      }
      const admissionKey = JSON.stringify({ agentId, callerId, task, systemPrompt, taskPrompt, initialMessages, taskConfig, responseSchema, incomingGoalId, dispatchTupleId });
      const existing = this.taskEntries.get(taskId);
      if (existing) {
        if (existing.admissionKey !== admissionKey) throw new Error(`Conflicting duplicate task ${taskId}`);
        return { ticketId: taskId, duplicate: true, finished: !!existing.finished };
      }
      if (dispatchTupleId && incomingGoalId && this.goalManagerId && !this.delegations.has(taskId)) {
        const admission = await this.request<{accepted:boolean;reason?:string;grantId?:string}>(request(this.id,this.goalManagerId,'admitTask',{taskId:dispatchTupleId,goalId:incomingGoalId,agentId,runtimeTaskId:taskId}));
        if (!admission.accepted) throw new Error(admission.reason ?? 'Task no longer belongs to the active plan');
        // The goal's grant, re-derived by GoalManager for this agent and task.
        if (typeof admission.grantId === 'string') taskGrantIds.set(taskId, admission.grantId);
        if (this.cancelledBeforeStart.has(taskId)) {
          this.dropTaskGrant(taskId, dispatchTupleId);
          throw new Error('Task cancelled during admission');
        }
      }
      if (this.sessionStoreId) {
        const persisted = await this.request<SessionRecord|null>(request(this.id,this.sessionStoreId,'get',{id:taskId}));
        if (persisted) throw new Error('Task id already has a durable session; inspect or resume it instead of replaying setup');
      }
      if (responseSchema) this.ajv.compile(responseSchema); // reject invalid schemas before admission
      const presentedGrant = (msg.payload as { grantId?: unknown }).grantId;
      if (typeof presentedGrant === 'string' && !taskGrantIds.has(taskId)) taskGrantIds.set(taskId, presentedGrant);
      const config = mergeConfig(agent.config, taskConfig);
      const delegation = this.delegations.get(taskId);
      if (delegation) {
        const parent = this.taskEntries.get(delegation.parentTaskId);
        if (!parent || parent.finished || parent.state.phase === 'error') throw new Error('Delegating parent is no longer active');
        const remaining = parent.state.maxSteps - parent.state.step;
        if (remaining <= 0) throw new Error('Parent has no remaining step budget');
        config.maxSteps = Math.min(config.maxSteps, remaining, 15);
      }
      config.completionMethod = agent.config.completionMethod;
      config.snapshotMethod = agent.config.snapshotMethod;
      config.restoreMethod = agent.config.restoreMethod;
      const prompt = systemPrompt ?? agent.systemPrompt ?? '';

      // Use the provided goal if given. Goal creation is the responsibility
      // of the calling agent, not the runtime. Work an agent starts on its own
      // because a goal's task called it is that task's work, and shares its
      // goal (queued and delegated work arrive with theirs).
      const goalId = incomingGoalId
        ?? (queued || delegation ? undefined : this.goalOfCallingTask(agentId));

      // Private work stays private whoever starts the next piece of it: the
      // caller's word, the queued work's, a private parent's, a private goal's,
      // or a private task calling this agent. It runs only on built-in agents.
      const isPrivate = isPrivatePayload(msg.payload) || queued?.private === true
        || !!(delegation && this.taskEntries.get(delegation.parentTaskId)?.private)
        || (!!goalId && this.privateGoals.has(goalId))
        || (!queued && !delegation && this.privateCallingTask(agentId));
      if (isPrivate && !(await this.isBuiltInCaller(agentId))) throw new Error(PRIVATE_BUILT_IN_ONLY);

      const taskState = this.createTask(taskId, task, { maxSteps: config.maxSteps, timeout: config.timeout });

      const entry: TaskEntry = {
        admissionKey,
        parentTaskId: this.delegations.get(taskId)?.parentTaskId,
        state: taskState,
        agentId,
        callerId,
        config,
        systemPrompt: prompt,
        taskPrompt,
        recallContext: typeof recallQuery === 'string' && recallQuery.trim() ? recallQuery.slice(0, 1500) : undefined,
        initialMessages,
        responseSchema,
        goalId,
        dispatchTupleId: this.delegations.has(taskId) ? undefined : dispatchTupleId,
        assignedPatterns: assignedPatternsOf(queued?.data?.patterns),
        // A check step reads only. The flag only restricts, so the dispatch
        // data (or the caller's own word) is enough; a child delegated from
        // a check step is held to the same rule.
        ...(queued?.data?.check === true || (msg.payload as { readOnly?: unknown }).readOnly === true
          || (delegation && this.taskEntries.get(delegation.parentTaskId)?.readOnly) ? { readOnly: true } : {}),
        ...(isPrivate ? { private: true } : {}),
        telemetry: new TaskTelemetryAccumulator(),
      };
      if (isPrivate && goalId) this.privateGoals.add(goalId);

      this.taskEntries.set(taskId, entry);

      // Fire-and-forget: run the state machine asynchronously. runTaskAsync
      // handles its own failures, but an unhandled rejection here would
      // escape to the worker's unhandledRejection handler, so catch as well.
      this.runTaskAsync(entry).catch((err) => {
        log.error(`runTaskAsync for ${taskId.slice(0, 8)} escaped: ${err instanceof Error ? err.message : String(err)}`);
        this.releaseQueueSlot(entry.agentId, taskId);
      });
      // The agent learns here when the runtime found its task private, so its own calls follow suit.
      return { ticketId: taskId, ...(isPrivate ? { private: true } : {}) };
      });
    });

    /**
     * Enqueue a task on an agent's task queue. Used by ScrumMaster (or any
     * caller that wants explicit per-agent serialization) to hand work to a
     * specific agent. The agent's OTA loop runs queued tasks one at a time;
     * ScrumMaster receives a `taskResult` event when each task terminates.
     *
     * Returns `{ taskId, queuePosition }` where queuePosition is 0 if the
     * task started immediately (queue was idle), or N if it queued behind
     * N other pending tasks.
     */
    this.on('enqueueTask', async (msg: AbjectMessage) => {
      const {
        agentId: targetAgentId,
        task,
        taskId: callerTaskId,
        systemPrompt,
        taskPrompt,
        initialMessages,
        config: taskConfig,
        responseSchema,
        goalId,
        dispatchTupleId,
        callerId: explicitCaller,
        data,
      } = msg.payload as {
        agentId: AbjectId;
        task: string;
        taskId?: string;
        systemPrompt?: string;
        taskPrompt?: string;
        initialMessages?: AgentMessage[];
        config?: Partial<AgentConfig>;
        responseSchema?: Record<string, unknown>;
        goalId?: string;
        dispatchTupleId?: string;
        callerId?: AbjectId;
        data?: Record<string, unknown>;
        priority?: number;
      };
      if (!targetAgentId) throw new Error('enqueueTask requires agentId');
      const agent = this.registeredAgents.get(targetAgentId);
      if (!agent) throw new Error(`Agent "${targetAgentId}" is not registered`);
      const isPrivate = isPrivatePayload(msg.payload) || (!!goalId && this.privateGoals.has(goalId));
      if (isPrivate && !(await this.isBuiltInCaller(targetAgentId))) throw new Error(PRIVATE_BUILT_IN_ONLY);

      const taskId = callerTaskId ?? `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const callerId = explicitCaller ?? msg.routing.from;

      return withKeyedLock(`${this.id}:queue-admission:${taskId}`, async () => {
      let q = this.agentTaskQueues.get(targetAgentId);
      if (!q) {
        q = { inFlight: new Map(), pending: [] };
        this.agentTaskQueues.set(targetAgentId, q);
      }
      const queued: QueuedTask = {
        taskId,
        task,
        systemPrompt,
        taskPrompt,
        initialMessages,
        config: taskConfig,
        responseSchema,
        goalId,
        dispatchTupleId,
        callerId,
        enqueuedAt: Date.now(),
        data,
        priority: (msg.payload as { priority?: number }).priority,
        ...(isPrivate ? { private: true } : {}),
      };
      for(const [queuedAgent,queue] of this.agentTaskQueues){
        const old=queue.pending.find(t=>t.taskId===taskId) ?? queue.inFlight.get(taskId)?.queued;
        if(old){
          if(queuedAgent!==targetAgentId || old.task!==task || old.goalId!==goalId)throw new Error('Conflicting queued task identity');
          return {taskId,duplicate:true,queuePosition:0};
        }
      }
      const terminal=this.taskEntries.get(taskId);
      if(terminal){
        if(terminal.agentId!==targetAgentId || terminal.state.task!==task)throw new Error('Conflicting task identity');
        return {taskId,duplicate:true,finished:!!terminal.finished,queuePosition:0};
      }
      if (this.sessionStoreId) {
        const stored = await this.request<SessionRecord | null>(request(this.id, this.sessionStoreId, 'get', { id: taskId }));
        if (stored) {
          if (stored.agentName !== agent.name || stored.intent !== task || stored.goalId !== goalId) throw new Error('Conflicting durable task identity');
          return { taskId, duplicate: true, queuePosition: 0, status: stored.status, needsResume: stored.status !== 'accepted' };
        }
      }
      if(this.cancelledBeforeStart.has(taskId))throw new Error('Task was cancelled before dispatch');
      if (isPrivate && goalId) this.privateGoals.add(goalId);
      q.pending.push(queued);
      const limit = agent.config.maxConcurrentTasks;
      const queuePosition = q.pending.length - 1 + q.inFlight.size;
      log.info(`enqueueTask: agent=${agent.name} task="${shown(task.slice(0, 60), isPrivate)}" position=${queuePosition} (running=${q.inFlight.size}/${limit})`);
      // Kick the queue runner — no-op if inFlight is already set.
      this.processNextInQueue(targetAgentId);
      return { taskId, queuePosition };
      });
    });

    /**
     * Inspect an agent's queue. Returns `{ inFlight, pending }` where
     * inFlight is the currently-running task (or undefined) and pending is
     * the FIFO list of tasks waiting their turn.
     */
    this.on('listAgentQueue', async (msg: AbjectMessage) => {
      const { agentId } = msg.payload as { agentId: AbjectId };
      const q = this.agentTaskQueues.get(agentId);
      if (!q) return { inFlight: null, pending: [] };
      // Private work is left out for anyone outside its circle.
      const sees = this.taskVisibility(msg);
      const visible = async (t: QueuedTask | undefined, taskId: string): Promise<boolean> => {
        const entry = this.taskEntries.get(taskId);
        if (entry) return sees(entry);
        return !t?.private || sees({ private: true, agentId, callerId: t.callerId });
      };
      const summarise = (t: QueuedTask) => ({
        taskId: t.taskId,
        task: t.task.slice(0, 100),
        goalId: t.goalId ?? null,
        enqueuedAt: t.enqueuedAt,
      });
      const inFlight: Array<{ taskId: string; goalId: string | null }> = [];
      for (const f of q.inFlight.values()) if (await visible(f.queued, f.taskId)) inFlight.push({ taskId: f.taskId, goalId: f.goalId ?? null });
      const pending: ReturnType<typeof summarise>[] = [];
      for (const t of q.pending) if (await visible(t, t.taskId)) pending.push(summarise(t));
      return { inFlight, pending };
    });

    /**
     * Drain pending tasks from an agent's queue without cancelling the
     * in-flight task. Used by ScrumMaster on cleanup paths where we want
     * to abandon scheduled work but let the current task run to completion.
     */
    this.on('drainAgentQueue', async (msg: AbjectMessage) => {
      const { agentId } = msg.payload as { agentId: AbjectId };
      const q = this.agentTaskQueues.get(agentId);
      if (!q) return { drained: 0 };
      const drained = q.pending.length;
      q.pending = [];
      log.info(`drainAgentQueue: agent ${agentId.slice(0, 8)} drained ${drained} pending task(s)`);
      return { drained };
    });

    this.on('setTaskProject', async msg => {
      const { taskId, name, systemPrompt } = msg.payload as { taskId: string; name: string; systemPrompt?: string };
      const entry = this.taskEntries.get(taskId);
      if (!entry || entry.finished || msg.routing.from !== entry.agentId) throw new Error('Only the active task agent may select its project');
      const registry = await this.discoverDep('ExternalProjectRegistry');
      const project = registry ? await this.request<{ name: string } | null>(request(this.id, registry, 'resolveProject', { nameOrPath: name })) : null;
      if (!project) throw new Error('Registered project unavailable');
      if (typeof systemPrompt === 'string') entry.systemPrompt = systemPrompt;
      const scope = `project:${project.name}`;
      if (entry.config.knowledgeScope !== scope) {
        entry.knowledgeScopes = [...new Set([...(entry.knowledgeScopes ?? []), ...(entry.config.knowledgeScope ? [entry.config.knowledgeScope] : []), scope])];
        entry.config.knowledgeScope = scope;
        entry.refreshKnowledgePrompt = true;
      }
      return { success: true, knowledgeScope: scope };
    });

    // A capability owner asks which grant a direct call from an agent runs
    // under (capabilityCaller, core/abject.ts): the grant of that agent's live
    // task. A named task that is the agent's wins; otherwise only a single
    // live granted task answers, and ambiguity answers nothing (the call is
    // asked about as before). Grant ids are holder-bound, so the answer grants
    // nothing to whoever reads it.
    this.on('getTaskGrant', async (msg: AbjectMessage) => {
      if (!(await this.isBuiltInCaller(msg.routing.from))) return null;
      const { agentId, taskId } = (msg.payload ?? {}) as { agentId?: string; taskId?: string };
      if (typeof agentId !== 'string' || !agentId) return null;
      const own = [...this.taskEntries.entries()]
        .filter(([id, entry]) => !entry.finished && entry.agentId === agentId && taskGrantIds.has(id))
        .map(([id]) => id);
      const named = typeof taskId === 'string' ? own.filter(id => id === taskId) : [];
      const pick = named.length === 1 ? named[0] : own.length === 1 ? own[0] : undefined;
      return pick ? { taskId: pick, grantId: taskGrantIds.get(pick)! } : null;
    });

    this.on('getTaskStatus', async (msg: AbjectMessage) => {
      const { taskId } = msg.payload as { taskId: string };
      const entry = this.taskEntries.get(taskId);
      if (!entry) return { phase: 'unknown', step: 0, error: 'Task not found' };
      // A private task's status still answers (JobManager and PermissionBroker
      // read it to hold its work to its rules); its error text only to its circle.
      const sees = !entry.private || await this.taskVisibility(msg)(entry);
      return {
        phase: entry.state.phase,
        step: entry.state.step,
        error: sees ? entry.state.error : undefined,
        agentId: entry.agentId,
        ...(entry.readOnly ? { readOnly: true } : {}),
        // GoalManager admits a private task's jobs to its goal by this id.
        ...(entry.private ? { private: true, ...((entry.goalId ?? entry.incomingGoalId) ? { goalId: entry.goalId ?? entry.incomingGoalId } : {}) } : {}),
        ...(sees ? this.telemetryFields(entry) : {}),
      };
    });

    this.on('listTasks', async (msg: AbjectMessage) => {
      const { agentId } = (msg.payload ?? {}) as { agentId?: AbjectId };
      const sees = this.taskVisibility(msg);
      const listed: TaskEntry[] = [];
      for (const id of this.taskOrder) {
        const e = this.taskEntries.get(id);
        if (e && (!agentId || e.agentId === agentId) && await sees(e)) listed.push(e);
      }
      return listed
        .map(e => ({
          id: e.state.id,
          agentId: e.agentId,
          agentName: this.registeredAgents.get(e.agentId)?.name ?? 'unknown',
          phase: e.state.phase,
          task: e.state.task.slice(0, 100),
          step: e.state.step,
          goalId: e.goalId ?? null,
          ...(e.private ? { private: true } : {}),
          ...this.telemetryFields(e),
        }));
    });

    // ── Post-task review support ──
    this.on('getTaskTranscript', async (msg: AbjectMessage) => {
      const { taskId, lossless } = msg.payload as { taskId: string; lossless?: boolean };
      const entry = this.taskEntries.get(taskId);
      // A terminal phase alone is not enough: a cancelled task's machine may
      // still be running (phase flipped mid-await). Only finished entries
      // have a stable transcript.
      if (!entry || !entry.finished) return null;
      if (!(await this.taskVisibility(msg)(entry))) return { taskId, private: true, error: PRIVATE_TASK_UNAVAILABLE };
      const limit = this.transcriptLimit(entry);
      const losslessTranscript = lossless === true
        ? this.traceArchives.getLosslessTranscript(taskId, { maxChars: limit, includePruneEvents: true })
        : undefined;
      const transcript = losslessTranscript && losslessTranscript.length > 0
        ? losslessTranscript
        : flattenTranscript(entry.state.llmMessages, limit);
      return {
        taskId: entry.state.id,
        agentId: entry.agentId,
        agentName: this.registeredAgents.get(entry.agentId)?.name ?? 'unknown',
        task: entry.state.task,
        phase: entry.state.phase,
        steps: entry.state.step, activity: entry.state.activity,
        result: entry.state.result,
        error: entry.state.error,
        goalId: entry.goalId ?? entry.incomingGoalId ?? null,
        knowledgeScope: entry.config.knowledgeScope,
        knowledgeScopes: entry.knowledgeScopes,
        injectedKnowledge: entry.injectedKnowledge ?? [],
        predictions: entry.predictions ?? [],
        transcript,
        ...(lossless === true ? { lossless: Boolean(losslessTranscript && losslessTranscript.length > 0) } : {}),
        ...this.telemetryFields(entry),
      };
    });

    // Reachable from a pipeline job so code can operate on a held payload
    // rather than the model reading it back a chunk at a time. Filtering 200
    // records by date is one job; through the chunk reader it is a dozen
    // steps and a blown step budget.
    this.on('readPayload', async (msg: AbjectMessage) => {
      const { taskId, id } = msg.payload as { taskId: string; id: string };
      const entry = this.taskEntries.get(taskId);
      if (!entry) throw new Error(`No task "${taskId}"`);
      if (!(await this.taskVisibility(msg)(entry))) throw new Error(PRIVATE_TASK_UNAVAILABLE);
      const stored = await this.loadPayload(entry, id);
      if (!stored) {
        const have = (entry.payloads ?? []).map(p => p.id).join(', ') || '(none)';
        throw new Error(`No payload "${id}" on task ${taskId}. Available: ${have}`);
      }
      return stored.text;
    });

    this.on('releaseTask', async (msg: AbjectMessage) => {
      const { taskId } = msg.payload as { taskId: string };
      const entry = this.taskEntries.get(taskId);
      if (!entry) return { released: false };
      if (!entry.finished || (entry.state.phase !== 'done' && entry.state.phase !== 'error')) {
        return { released: false };
      }
      entry.compactionBreaker?.reset();
      delete entry.compactionBreaker;
      this.taskEntries.delete(taskId);
      this.traceArchives.delete(taskId);
      this.pendingQuestions.clearTask(taskId);
      const idx = this.taskOrder.indexOf(taskId);
      if (idx >= 0) this.taskOrder.splice(idx, 1);
      return { released: true };
    });

    this.on('getAgentState', async (msg: AbjectMessage) => {
      const { agentId } = msg.payload as { agentId: AbjectId };
      const agent = this.registeredAgents.get(agentId);
      if (!agent) return { error: 'Agent not found' };
      const tasks: { id: string; phase: string; task: string; step: number; goalId: string | null }[] = [];
      const sees = this.taskVisibility(msg);
      for (const entry of this.taskEntries.values()) {
        if (entry.agentId === agentId && entry.state.phase !== 'done' && entry.state.phase !== 'error' && await sees(entry)) {
          tasks.push({
            id: entry.state.id,
            phase: entry.state.phase,
            task: entry.state.task.slice(0, 100),
            step: entry.state.step,
            goalId: entry.goalId ?? null,
          });
        }
      }
      return {
        agentId: agent.agentId,
        name: agent.name,
        description: agent.description,
        status: tasks.length > 0 ? 'busy' : 'idle',
        tasks,
      };
    });

    this.on('getTicket', async (msg: AbjectMessage) => {
      const { ticketId } = msg.payload as { ticketId: string };
      const entry = this.taskEntries.get(ticketId);
      if (!entry) return { ticketId, status: 'unknown' };
      if (!(await this.taskVisibility(msg)(entry))) return { ticketId, status: 'unknown', private: true, error: PRIVATE_TASK_UNAVAILABLE };
      const phase = entry.state.phase;
      const status = phase === 'done' ? 'completed'
        : phase === 'error' ? 'failed'
        : phase === 'idle' ? 'pending' : 'running';
      return {
        ticketId,
        status,
        phase,
        step: entry.state.step,
        maxSteps: entry.state.maxSteps,
        result: phase === 'done' ? entry.state.result : undefined,
        error: phase === 'error' ? entry.state.error : undefined,
      };
    });

    /**
     * Cancel a task. If it's currently in-flight (has a TaskEntry and isn't
     * already terminal), set its phase to error so the OTA loop bails at the
     * next observe/think boundary. If it's pending in some agent's queue,
     * splice it out so it never starts. `agentId` is optional; when omitted
     * we scan every queue's pending list for a match.
     */
    this.on('cancelTask', async (msg: AbjectMessage) => {
      const { taskId, agentId: hintedAgent, reason } = msg.payload as { taskId: string; agentId?: AbjectId; reason?: unknown };
      this.cancelDescendants(taskId);
      await this.withdrawPendingQuestions(taskId);
      // First check in-flight tasks
      const entry = this.taskEntries.get(taskId);
      if (entry && (entry.state.phase !== 'done' || entry.settling) && entry.state.phase !== 'error') {
        entry.state.phase = 'error';
        // A caller that says why (a watchdog names a runtime fault) has that
        // reason recorded, so a reviewer can tell the runtime from the world.
        entry.state.error = typeof reason === 'string' && reason.trim() ? reason.slice(0, 500) : 'Cancelled';
        this.notifyAgentCancelled(entry, 'task cancelled');
        return { success: true, where: 'in-flight' };
      }
      // Then check queue pending lists
      const queuesToScan = hintedAgent
        ? [this.agentTaskQueues.get(hintedAgent)].filter((q): q is NonNullable<typeof q> => !!q)
        : [...this.agentTaskQueues.values()];
      for (const q of queuesToScan) {
        const idx = q.pending.findIndex(t => t.taskId === taskId);
        if (idx >= 0) {
          q.pending.splice(idx, 1);
          return { success: true, where: 'queue' };
        }
      }

      // Finally, a slot held by a task that is not running in it: the agent is
      // still in its own `executeTask` setup and has not called back into
      // startTask, or it never will. The entry check above handles a live
      // loop, whose slot belongs to runTaskAsync's tail and must not be freed
      // out from under it. What is left here is a slot nothing is executing
      // in, which otherwise stays held until the stale sweep notices minutes
      // later, with every queued task behind it waiting on a task the caller
      // already cancelled.
      for (const [agentId, q] of this.agentTaskQueues) {
        if (!q.inFlight.has(taskId)) continue;
        if (entry && !entry.finished) continue; // live loop; leave it to the tail
        q.inFlight.delete(taskId);
        this.cancelledBeforeStart.set(taskId, Date.now());
        log.info(`cancelTask: freed the slot held by ${taskId.slice(0, 8)} (no loop was running in it)`);
        this.processNextInQueue(agentId);
        return { success: true, where: 'slot' };
      }

      return { success: false };
    });

    this.on('getGoalExecutionHealth', async msg => {
      const {goalId}=msg.payload as {goalId:string};
      const sees=this.taskVisibility(msg);
      const tasks=[...this.taskEntries.values()].filter(e=>(e.goalId===goalId||e.incomingGoalId===goalId)&&!e.finished);
      // Work admitted but not yet running: waiting in an agent's queue, or
      // holding a slot while its agent sets up.
      let queued=0;
      for (const q of this.agentTaskQueues.values()) {
        queued+=q.pending.filter(t=>t.goalId===goalId).length;
        for (const [taskId,f] of q.inFlight) if (f.goalId===goalId && !this.taskEntries.has(taskId)) queued++;
      }
      // A private task's operation (its action) shows only to its circle.
      const rows=[];
      for (const e of tasks) rows.push({taskId:e.state.id,agentId:e.agentId,phase:e.state.phase,step:e.state.step,operation:await sees(e)?e.outstandingOperation:undefined});
      return {ownedWorkActive:tasks.length>0,queued,tasks:rows};
    });

    this.on('awaitGoalQuiescence', async msg => {
      const { goalId, preserveTaskIds = [] } = msg.payload as { goalId: string; preserveTaskIds?: string[] };
      const affected = () => [...this.taskEntries.values()].filter(e => (e.goalId === goalId || e.incomingGoalId === goalId || e.config.budgetGoalId === goalId)
        && !preserveTaskIds.includes(e.state.id));
      const deadline = Date.now() + 10000;
      while (affected().some(e => !e.finished) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      const sees = this.taskVisibility(msg);
      const pending = [];
      for (const e of affected().filter(e => !e.finished || e.outstandingOperation)) {
        pending.push({ taskId:e.state.id, operation:await sees(e) ? e.outstandingOperation : undefined, finished:!!e.finished });
      }
      return { safe:pending.length === 0, pending };
    });

    this.on('cancelTasksByGoal', async (msg: AbjectMessage) => {
      const { goalId, preserveTaskIds = [], reason } = msg.payload as { goalId: string; preserveTaskIds?: string[]; reason?: unknown };
      // A replan says why (a runtime fault: the task was superseded); a
      // person stopping the goal does not, and that reads as plain Cancelled.
      const cancelReason = typeof reason === 'string' && reason.trim() ? reason.slice(0, 500) : 'Cancelled';
      let cancelled = 0;
      // Cancel in-flight tasks (set phase=error so the OTA loop bails at the
      // next observe/think boundary; runTaskAsync's tail will pop the next
      // queued task as usual).
      for (const [taskId, entry] of this.taskEntries) {
        if (!preserveTaskIds.includes(taskId) && (entry.goalId === goalId || entry.incomingGoalId === goalId || entry.config.budgetGoalId === goalId)
            && (entry.state.phase !== 'done' || entry.settling) && entry.state.phase !== 'error') {
          entry.state.phase = 'error';
          entry.state.error = cancelReason;
          cancelled++;
          this.cancelDescendants(taskId);
          await this.withdrawPendingQuestions(taskId);
          this.notifyAgentCancelled(entry, 'goal stopped');
          log.info(`cancelTasksByGoal: cancelled in-flight task ${taskId} for goal ${goalId}`);
        }
      }
      // Drain pending tasks for this goal from every agent's queue, and free
      // any slot this goal holds that nothing is running in — the same window
      // cancelTask covers, where the agent is still in its own setup and has
      // no loop to stop. Without this, cancelling a goal leaves its slots held
      // until the stale sweep and every other goal queues behind them.
      for (const [agentId, q] of this.agentTaskQueues) {
        const before = q.pending.length;
        q.pending = q.pending.filter(t => t.goalId !== goalId || preserveTaskIds.includes(t.taskId));
        const dropped = before - q.pending.length;
        if (dropped > 0) {
          log.info(`cancelTasksByGoal: dropped ${dropped} pending task(s) from agent ${agentId.slice(0, 8)} for goal ${goalId}`);
          cancelled += dropped;
        }

        let freed = 0;
        for (const [taskId, f] of [...q.inFlight]) {
          if (f.goalId !== goalId || preserveTaskIds.includes(taskId)) continue;
          const entry = this.taskEntries.get(taskId);
          if (entry && !entry.finished) continue; // live loop; its tail owns the slot
          q.inFlight.delete(taskId);
          this.cancelledBeforeStart.set(taskId, Date.now());
          freed++;
          cancelled++;
        }
        if (freed > 0) {
          log.info(`cancelTasksByGoal: freed ${freed} slot(s) on agent ${agentId.slice(0, 8)} that no loop was running in`);
          this.processNextInQueue(agentId);
        }
      }
      return { cancelled };
    });

    /**
     * Freeze / unfreeze every task of a goal. Pausing doesn't abort anything:
     * in-flight OTA loops park at the next phase boundary (the pause gate in
     * runStateMachine), and queued tasks of the goal are skipped by the queue
     * runner until resume. GoalManager calls these from pauseGoal/resumeGoal.
     */
    this.on('pauseTasksByGoal', async (msg: AbjectMessage) => {
      const { goalId } = msg.payload as { goalId: string };
      this.pausedGoals.add(goalId);
      log.info(`pauseTasksByGoal: goal ${goalId.slice(0, 8)} paused`);
      return true;
    });

    /**
     * A note the user sent on a running goal, forwarded by GoalManager with
     * the goal and the goals under it. Every live task working on one of
     * them gets it at its next step; tasks that start later read it in their
     * briefing. Answers how many tasks it reached.
     */
    this.on('goalNote', async (msg: AbjectMessage) => {
      if (!(await this.isBuiltInCaller(msg.routing.from, ['GoalManager']))) return 0;
      const { goalIds, note, at } = msg.payload as { goalIds: string[]; note: string; at: number };
      requireNonEmpty(note, 'note');
      let reached = 0;
      for (const entry of this.taskEntries.values()) {
        if (entry.finished || entry.state.phase === 'done' || entry.state.phase === 'error') continue;
        const goalId = entry.goalId ?? entry.incomingGoalId ?? entry.config.budgetGoalId;
        if (!goalId || !goalIds.includes(goalId)) continue;
        const notes = entry.goalNotes ??= [];
        // A task that started after the note already has it from its briefing.
        if (!notes.some(n => n.at === at && n.note === note)) notes.push({ note, at });
        reached++;
      }
      log.info(`goalNote: goal ${goalIds[0]?.slice(0, 8)} note reaches ${reached} running task(s)`);
      return reached;
    });

    /**
     * A private goal is over and its outcome has reached its conversation.
     * GoalManager names the root goal and every task of it and its children;
     * the runtime drops all it holds of them (entries, queued work, payloads,
     * delegations) and the LLM forgets their ids. Tasks match by their own id
     * or the goal task they execute, and any private task on the root goal
     * that GoalManager did not list (an agent's direct work on it) goes too.
     */
    this.on('forgetPrivateGoal', async (msg: AbjectMessage) => {
      if (!(await this.isBuiltInCaller(msg.routing.from, ['GoalManager']))) return false;
      const { goalId, taskIds } = msg.payload as { goalId: string; taskIds?: unknown };
      requireNonEmpty(goalId, 'goalId');
      const named = new Set((Array.isArray(taskIds) ? taskIds : []).filter((t): t is string => typeof t === 'string'));
      const ids = new Set(named);
      for (const [id, e] of this.taskEntries) {
        if ((e.dispatchTupleId && named.has(e.dispatchTupleId)) || (e.private && (e.goalId ?? e.incomingGoalId) === goalId)) ids.add(id);
      }
      for (const q of this.agentTaskQueues.values()) {
        for (const t of q.pending) if (t.dispatchTupleId && named.has(t.dispatchTupleId)) ids.add(t.taskId);
      }
      const dropped = this.forgetPrivateTasks(ids, new Set([goalId]));
      log.info(`forgetPrivateGoal: goal ${goalId.slice(0, 8)} forgotten (${dropped} task record(s) dropped)`);
      return true;
    });

    this.on('resumeTasksByGoal', async (msg: AbjectMessage) => {
      const { goalId } = msg.payload as { goalId: string };
      this.pausedGoals.delete(goalId);
      log.info(`resumeTasksByGoal: goal ${goalId.slice(0, 8)} resumed`);
      // Queued tasks of this goal were being skipped — kick every idle queue.
      for (const agentId of this.agentTaskQueues.keys()) {
        this.processNextInQueue(agentId);
      }
      return true;
    });

    // ── Internal step handler (called by job code) ──
    // Only _think needs to go through AgentAbject (it accesses conversation
    // state + LLM).  Observe and act job code call agents directly to avoid
    // deadlocks — Abject handlers are serialized, so nested callbacks through
    // this object would block the message processing loop.
    this.on('_think', async (msg: AbjectMessage) => {
      const { taskId } = msg.payload as { taskId: string };
      const entry = requireDefined(this.taskEntries.get(taskId), `Task ${taskId} not found`);
      // Thinking returns the task's next action, so a private task thinks only for its circle (its job runs in JobManager).
      if (entry.private && !(await this.taskVisibility(msg)(entry))) throw new Error(PRIVATE_TASK_UNAVAILABLE);
      return this.think(entry);
    });

    // ── LLM streaming chunk forwarding ──
    this.on('llmChunk', async (msg: AbjectMessage) => {
      const { correlationId, content, done } = msg.payload as {
        correlationId: string; content: string; done: boolean;
      };
      const entry = this.streamingEntries.get(correlationId);
      if (!entry) return;
      // A chunk is proof of life for the very request it belongs to (its
      // correlation id is that request's message id). Progress events only
      // reset requests addressed to their sender, so the self-directed one
      // below never reaches this timer; without this reset a healthy stream
      // longer than the stall timeout died at exactly that mark.
      this.resetRequestTimeout(correlationId);
      // Forward to ticket caller via taskStream event
      this.send(event(this.id, entry.callerId, 'taskStream', {
        ticketId: entry.state.id,
        content,
        done,
      }));

      // Streaming chunks prove the LLM is alive. Emit a self-directed
      // progress event so the base-class handler bubbles the signal upstream
      // through the call tree (the stream's own timer was reset above).
      // Throttled to 1/sec so we don't flood the bus on fast streams.
      // Throttled per task, not globally: a shared clock would let one busy
      // stream starve the keep-alives that other tasks depend on.
      const now = Date.now();
      if (now - (entry.lastStreamProgressTs ?? 0) > 1000) {
        entry.lastStreamProgressTs = now;
        this.send(event(this.id, this.id, 'progress', {
          phase: 'streaming',
          message: `streaming (${content.length} chars)`,
        }));
        // Also notify the registered agent (callerId) so its inactivity
        // timer resets during long LLM calls. The self-directed progress
        // above bubbles to JobManager, which doesn't reach the agent
        // that started the task.
        this.keepCallerAlive(entry, 'streaming', 'LLM thinking...');
      }
    });

    // Note: progress events are handled by Abject base class which auto-bubbles
    // them upstream and resets all pending request timeouts.

    // ── JobManager failure notification ──
    // When a job we submitted fails, JobManager sends us a direct jobFailed
    // event carrying the submitJob request's message id. Reject exactly that
    // pending request so the step unblocks immediately. Rejecting every
    // pending JobManager request here (the old behavior) took down other
    // agents' unrelated in-flight phase jobs: one agent's failed submit_job
    // pipeline surfaced its error inside a different agent's task.
    this.on('jobFailed', async (msg: AbjectMessage) => {
      const { jobId, error, requestMessageId } = msg.payload as {
        jobId: string; error?: string; requestMessageId?: string;
      };
      const err = new Error(error ?? `Job ${jobId} failed`);
      if (requestMessageId) {
        if (this.rejectPendingRequest(requestMessageId, err)) {
          log.info(`[${this.manifest.name}] jobFailed ${jobId} — rejected its pending request`);
        }
        return;
      }
      // Compatibility fallback for jobFailed events without a request id.
      const rejected = this.rejectPendingRequestsTo(msg.routing.from, err);
      if (rejected > 0) {
        log.info(`[${this.manifest.name}] jobFailed ${jobId} — rejected ${rejected} pending request(s)`);
      }
    });

  }

  // ═══════════════════════════════════════════════════════════════════
  // Helpers
  // ═══════════════════════════════════════════════════════════════════

  private countActiveTasks(agentId: AbjectId): number {
    let count = 0;
    for (const entry of this.taskEntries.values()) {
      if (entry.agentId === agentId && entry.state.phase !== 'done' && entry.state.phase !== 'error') {
        count++;
      }
    }
    return count;
  }

  private createTask(id: string, taskText: string, options?: AgentTaskOptions): AgentTaskState {
    const task: AgentTaskState = {
      id,
      phase: 'idle',
      step: 0,
      maxSteps: options?.maxSteps ?? 25,
      task: taskText,
      timeout: options?.timeout ?? 300000,
      llmMessages: [],
    };
    this.taskOrder.unshift(id);
    return task;
  }

  // ═══════════════════════════════════════════════════════════════════
  // Observe / Act via callbacks to registered agent
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Send agentObserve request to the registered agent.
   * Returns the full result (observation + optional llmContent).
   * Used by directExecution mode; job mode calls the agent directly.
   */
  private async observeStep(entry: TaskEntry): Promise<ObserveReply> {
    return this.request<ObserveReply>(
      request(this.id, entry.agentId, 'agentObserve', {
        taskId: entry.state.id,
        step: entry.state.step,
        maxSteps: entry.state.maxSteps,
        extensionsLeft: MAX_STEP_EXTENSIONS - (entry.state.extensionsGranted ?? 0),
      }),
      60000,
    );
  }

  /**
   * Send agentAct request to the registered agent.
   * Used by directExecution mode; job mode calls the agent directly.
   *
   * `batchRemaining` is how many further actions from the SAME LLM response are
   * still queued behind this one. They drain without an LLM call between them,
   * so an agent can use it to defer work that only makes sense once the whole
   * response has been applied (e.g. ObjectCreator validates a staged source once
   * the last edit of a multi-edit response lands, not after each edit).
   */
  private async actStep(entry: TaskEntry): Promise<AgentActionResult> {
    return this.request<AgentActionResult>(
      request(this.id, entry.agentId, 'agentAct', {
        taskId: entry.state.id,
        step: entry.state.step,
        action: entry.state.action,
        pageChars: this.chunkLimit(entry),
        batchRemaining: entry.pendingActions?.length ?? 0,
      }),
      entry.config.timeout,
    );
  }

  // ═══════════════════════════════════════════════════════════════════
  // Event notifications to registered agent
  // ═══════════════════════════════════════════════════════════════════

  private emitPhaseChanged(entry: TaskEntry, oldPhase: AgentPhase, newPhase: AgentPhase): void {
    this.send(event(this.id, entry.agentId, 'agentPhaseChanged', {
      taskId: entry.state.id,
      step: entry.state.step,
      oldPhase,
      newPhase,
      action: entry.state.action?.action,
    }));

    // Always forward progress to ticket caller (even if caller is the agent itself —
    // agentPhaseChanged and taskProgress are distinct event types, no duplication)
    this.send(event(this.id, entry.callerId, 'taskProgress', {
      ticketId: entry.state.id,
      step: entry.state.step,
      maxSteps: entry.state.maxSteps,
      phase: newPhase,
      action: entry.state.action?.action,
      ...this.telemetryFields(entry),
    }));

    // Also emit a 'progress' event to ourselves so the base-class progress handler
    // resets all our pending request timers (most importantly the submitJob to
    // JobManager) and bubbles upstream to whoever called us.
    this.send(event(this.id, this.id, 'progress', {
      ticketId: entry.state.id,
      step: entry.state.step,
      phase: newPhase,
    }));

    // Update goal progress via GoalManager. Prefer the action's reasoning,
    // the same rich text JobManager shows as the job description, so the goal
    // tree reads "Sanitize the control characters in the report field"; an
    // action without one is described by what it addresses and says.
    if (entry.goalId && this.goalManagerId) {
      const agentName = this.registeredAgents.get(entry.agentId)?.name ?? 'Agent';
      const reasoning = typeof entry.state.action?.reasoning === 'string'
        ? entry.state.action.reasoning.trim()
        : '';
      const msg = newPhase === 'acting' && entry.state.action?.action
        ? (reasoning || actionProgressText(entry.state.action as Record<string, unknown>)).slice(0, 140)
        : `${newPhase} (step ${entry.state.step + 1}/${entry.state.maxSteps})`;
      const say = newPhase === 'acting' ? actionSay(entry.state.action) : undefined;
      this.send(event(this.id, this.goalManagerId, 'updateProgress', {
        goalId: entry.goalId,
        message: msg,
        phase: newPhase,
        agentName,
        ...this.goalProgressTags(entry),
        ...(say ? { say } : {}),
      }));
    }
  }

  /** Which task and step a goal progress line reports on, so the goal tree can file it under its task. */
  private goalProgressTags(entry: TaskEntry): { taskId?: string; step: number; maxSteps: number } {
    return {
      ...(entry.dispatchTupleId ? { taskId: entry.dispatchTupleId } : {}),
      step: entry.state.step + 1,
      maxSteps: entry.state.maxSteps,
    };
  }

  /**
   * An intermediate action (a progress `reply`) never reaches the agent's
   * act handler, so on its own it leaves no result behind: the next
   * observation reads "no previous result" and the loop detector never sees
   * it. Both let a model narrate for the whole step budget. Record a result
   * that says what the update did and did not do, and count it like any
   * other action.
   */
  /**
   * A task's permission grant ends with the task (permission-modes §6).
   * Idempotent: the map entry is removed once, so every exit path may call it.
   * Only the holder of the parent grant may revoke it, so a goal task's grant
   * is released through GoalManager (a chat turn's is revoked by its Chat).
   */
  private dropTaskGrant(taskId: string, dispatchTupleId?: string): void {
    if (!taskGrantIds.delete(taskId)) return;
    if (dispatchTupleId && this.goalManagerId) {
      this.safeSend(event(this.id, this.goalManagerId, 'releaseTaskGrant', { runtimeTaskId: taskId }), 'releaseTaskGrant');
    }
  }

  private async completeIntermediateAction(entry: TaskEntry, agentName: string): Promise<void> {
    const task = entry.state;
    await this.preparePrediction(entry);
    if (task.phase === 'error' || entry.finished) return;
    await this.checkpointSession(entry);
    if ((task.phase as AgentPhase) === 'error' || entry.finished) return;
    this.emitIntermediateAction(entry);
    task.lastResult = {
      success: true,
      data: `Progress update "${task.action?.action}" sent. It does not advance the task; the next action must do concrete work toward it, or finish with a terminal action.`,
    };
    await this.recordPrediction(entry);
    await this.checkpointSession(entry);
    this.detectAndSteerOscillation(entry, agentName);
  }

  /**
   * Tell the agent that started this task it is still being worked on.
   * Delegating agents reset their inactivity watchdogs only on progress
   * tagged with the task's id, and a submit_job chain runs entirely inside
   * thinking with no phase change or action to reset them, so without this
   * a working task is cancelled as idle. Throttled to one per second.
   */
  private keepCallerAlive(entry: TaskEntry, phase: string, message: string): void {
    if (entry.callerId === this.id) return;
    const now = Date.now();
    if (now - (entry.lastCallerKeepAliveTs ?? 0) < 1000) return;
    entry.lastCallerKeepAliveTs = now;
    // keepAlive: a heartbeat for the watchdog, not news for the goal's
    // progress (the phase changes and actions already report that).
    this.send(event(this.id, entry.callerId, 'progress', { taskId: entry.state.id, phase, message, keepAlive: true }));
  }

  private emitIntermediateAction(entry: TaskEntry): void {
    this.send(event(this.id, entry.agentId, 'agentIntermediateAction', {
      taskId: entry.state.id,
      action: entry.state.action,
    }));
  }

  private emitActionResult(entry: TaskEntry): void {
    this.send(event(this.id, entry.agentId, 'agentActionResult', {
      taskId: entry.state.id,
      action: entry.state.action,
      result: entry.state.lastResult,
    }));
  }

  // ═══════════════════════════════════════════════════════════════════
  // Config-driven terminal/intermediate action checking
  // ═══════════════════════════════════════════════════════════════════

  private isTerminalAction(entry: TaskEntry, action: AgentAction, executed = false): 'success' | 'error' | null {
    const config = entry.config;
    const terminal = config.terminalActions[action.action];
    if (!terminal || (terminal.execute && !executed)) return null;

    if (terminal.type === 'success') {
      // Try each result field in order
      for (const field of (terminal.resultFields ?? [])) {
        if (action[field] !== undefined) {
          entry.state.result = action[field];
          break;
        }
      }
      if (entry.state.result === undefined) {
        entry.state.result = action.reasoning;
      }
      return 'success';
    }

    if (terminal.type === 'error') {
      for (const field of (terminal.resultFields ?? [])) {
        if (action[field] !== undefined) {
          entry.state.error = String(action[field]);
          break;
        }
      }
      if (!entry.state.error) {
        entry.state.error = 'Agent decided to fail';
      }
      return 'error';
    }

    return null;
  }

  private isIntermediateAction(entry: TaskEntry, action: AgentAction): boolean {
    return entry.config.intermediateActions.includes(action.action);
  }

  // ═══════════════════════════════════════════════════════════════════
  // Async Task Runner
  // ═══════════════════════════════════════════════════════════════════

  private async runTaskAsync(entry: TaskEntry): Promise<void> {
    try {
      if (entry.private) await this.enterPrivate(entry);
      // The first observation arrives before the first think picks a route;
      // size it by the balanced tier until then.
      entry.contextBudget ??= await this.resolveContextBudget({ tier: 'balanced' });
      await this.checkpointSession(entry);
      let completionCorrections = 0;
      for (;;) {
        await this.runStateMachine(entry);
        if (entry.state.phase !== 'done') break;
        entry.settling = true;
        const rejection = await this.assessCandidate(entry);
        entry.settling = false;
        if (!rejection) break;
        if ((entry.state.phase as AgentPhase) === 'error') break;
        if (completionCorrections++ >= 1) {
          entry.state.phase = 'error';
          entry.state.error = `Completion needs review after one correction: ${rejection}. Existing work and verification evidence are retained; do not repeat it without new evidence.`;
          break;
        }
        entry.state.step++;
        entry.pendingActions = undefined;
        entry.state.llmMessages.push({ role: 'user', content: `[Completion needs correction] ${rejection}. Continue from existing artifacts; the task has not been accepted.` });
        if ((entry.state.phase as AgentPhase) === 'error' || entry.state.step >= entry.state.maxSteps) {
          entry.state.phase = 'error';
          entry.state.error = entry.state.error ?? rejection;
          break;
        }
        entry.state.result = undefined;
      }
    } catch (err) {
      entry.state.phase = 'error';
      entry.state.error = err instanceof Error ? err.message : String(err);
    }

    try {
      await this.finalizeTask(entry);
    } catch (err) {
      // Teardown itself failed. Log it, then fall through to the finally so
      // the queue never inherits the damage.
      log.error(`Teardown for task ${entry.state.id.slice(0, 8)} threw: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      entry.finished = true;
      // Also when teardown threw before releasing it.
      this.dropTaskGrant(entry.state.id, entry.dispatchTupleId);
      // ── Queue runner ──
      // Clear inFlight for this agent and pop the next pending task, if any.
      // The queue's inFlight slot is the one-task-at-a-time guard that
      // replaces the legacy `busyAgents` set. This MUST run even when
      // teardown blew up: a leaked slot silently wedges the agent forever,
      // and every task queued behind it waits on a task that already ended.
      this.releaseQueueSlot(entry.agentId, entry.state.id);
    }
  }

  /**
   * Post-run teardown: report the outcome to the goal machinery, the ticket
   * holder, and the dependents. Every step is independently guarded — a
   * failure to reach one listener must not cost the others their signal.
   */
  private async assessCandidate(entry: TaskEntry): Promise<string | undefined> {
    if (entry.candidateAccepted) return;
    try {
      const children = [...this.delegations.values()].filter(d => d.parentTaskId === entry.state.id && (d.status === 'starting' || d.status === 'running'));
      if (children.length) return `Child tasks are still active: ${children.map(d => d.taskId).join(', ')}. Inspect their evidence before completing.`;
      if (entry.responseSchema) {
        if (typeof entry.state.result === 'string') {
          try { entry.state.result = JSON.parse(entry.state.result); } catch { /* report schema mismatch */ }
        }
        const validate = this.ajv.compile(entry.responseSchema);
        if (!validate(entry.state.result)) return `Result schema mismatch: ${this.ajv.errorsText(validate.errors)}`;
      }
      if (entry.config.completionMethod) {
        const decision = await this.request<{ accepted: boolean; reason?: string; evidence?: unknown; result?: unknown }>(
          request(this.id, entry.agentId, entry.config.completionMethod, {
            taskId: entry.state.id, goalId: entry.goalId, result: entry.state.result,
          }), 30000,
        );
        if (entry.state.phase === 'error' || entry.finished) return 'Task was cancelled or superseded during verification';
        if (decision?.accepted !== true) return decision?.reason ?? 'Completion check did not accept the candidate';
        entry.acceptanceEvidence = decision.evidence;
        // The owning receiver may attach verification limitations to the report.
        if (decision.result !== undefined && !entry.responseSchema) entry.state.result = decision.result;
        if (entry.dispatchTupleId && this.goalManagerId) {
          const taskDecision = await this.request<{ accepted: boolean; reason?: string }>(request(this.id, this.goalManagerId, 'assessTask', {
            taskId: entry.dispatchTupleId, goalId: entry.goalId ?? entry.incomingGoalId,
          }));
          if (taskDecision?.accepted !== true) return taskDecision?.reason ?? 'Required task outputs are not ready';
        }
      } else {
        // No receiver-owned check: run completionJudgment and GoalManager.assessTask
        // concurrently so independent completion and produces checks do not serialize.
        const runCompletion = this.registeredAgents.get(entry.agentId)?.canExecute !== false;
        const runAssess = Boolean(entry.dispatchTupleId && this.goalManagerId);
        const [judged, taskDecision] = await Promise.all([
          runCompletion ? this.completionJudgment(entry) : Promise.resolve(undefined),
          runAssess
            ? this.request<{ accepted: boolean; reason?: string }>(request(this.id, this.goalManagerId!, 'assessTask', {
                taskId: entry.dispatchTupleId, goalId: entry.goalId ?? entry.incomingGoalId,
              }))
            : Promise.resolve(undefined),
        ]);
        if (judged) return judged;
        if (runAssess && taskDecision?.accepted !== true) return taskDecision?.reason ?? 'Required task outputs are not ready';
      }
      entry.candidateAccepted = true;
      return;
    } catch (err) { return `Completion check unavailable: ${err instanceof Error ? err.message : String(err)}`; }
  }

  private async finalizeTask(entry: TaskEntry): Promise<void> {
    // Already settled — the stale-slot sweep reached this task first (it only
    // does that for a machine that looked finished) and has told everyone how
    // it ended. Re-announcing would double-report the result to ScrumMaster.
    if (entry.finished) {
      log.info(`Task ${entry.state.id.slice(0, 8)} was already settled; skipping teardown`);
      return;
    }

    entry.settling = true;
    if (entry.state.phase === 'done') {
      const rejection = await this.assessCandidate(entry);
      if (rejection) { entry.state.phase = 'error'; entry.state.error = rejection; }
    }
    let success = entry.state.phase === 'done';
    const validationErrors = success ? undefined : entry.state.error ? [entry.state.error] : undefined;

    const pending = entry.pendingPrediction;
    if (pending && !entry.predictions?.some(p => p.step === pending.step)) {
      (entry.predictions ??= []).push({ step: pending.step, action: pending.action.action,
        expect: typeof pending.action.expect === 'string' ? pending.action.expect.trim().slice(0, AgentAbject.MAX_EXPECT_CHARS) : '',
        ...(pending.confidence ? { confidence: pending.confidence } : {}), ...(pending.contextKey ? { contextKey: pending.contextKey } : {}),
        ...(pending.basisCandidates?.length ? { basisCandidates: pending.basisCandidates } : {}),
        predictedAt: pending.at, outcome: 'unknown', verdict: 'unresolved', semanticVerdict: 'unresolved',
        patterns: Array.isArray(pending.action.patterns) ? pending.action.patterns : [],
        actual: 'No completed observation was recorded. Cancellation or interruption does not prove whether the action took effect.' });
    }

    // A task sharing a goal never owns the parent goal's completion. ScrumMaster
    // decides that after reviewing the task evidence, including direct calls.

    const evidenceGoal = entry.goalId ?? entry.incomingGoalId;
    // A private task leaves no evidence record: nothing of it is learned.
    if (evidenceGoal && this.goalManagerId && !entry.private) {
      try {
        await this.request(request(this.id, this.goalManagerId, 'recordTaskEvidence', {
          goalId: evidenceGoal, taskId: entry.state.id,
          record: { taskId: entry.state.id, agentName: this.registeredAgents.get(entry.agentId)?.name ?? 'unknown',
            task: entry.state.task, phase: entry.state.phase, steps: entry.state.step, activity: entry.state.activity,
            goalId: evidenceGoal, result: entry.state.result, error: entry.state.error,
            knowledgeScope: entry.config.knowledgeScope, knowledgeScopes: entry.knowledgeScopes,
            injectedKnowledge: entry.injectedKnowledge ?? [], predictions: entry.predictions ?? [],
            transcript: flattenTranscript(entry.state.llmMessages, this.transcriptLimit(entry)), evidence: entry.acceptanceEvidence },
        }));
      } catch (err) {
        success = false; entry.state.phase = 'error';
        entry.state.error = `Could not preserve task evidence: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    // For tasks dispatched via enqueueTask (dispatchTupleId set), AgentAbject
    // calls completeTask / failTask on the originating tuple so ScrumMaster's
    // goalReadyForCompletion trigger fires. The taskResult event below also
    // carries the same outcome to the caller (typically ScrumMaster).
    if (entry.dispatchTupleId && this.goalManagerId) {
      const agentName = this.registeredAgents.get(entry.agentId)?.name ?? 'Unknown';
      try {
        // Preserve the settlement intent before changing the receiver. A lost
        // reply remains an inspectable unknown outcome, never an automatic replay.
        entry.outstandingOperation = { kind: 'taskSettlement', taskId: entry.dispatchTupleId, goalId: evidenceGoal, success, result: entry.state.result, evidence: entry.acceptanceEvidence };
        await this.checkpointSession(entry);
        if (success) {
          const receipt = await this.request(request(this.id, this.goalManagerId, 'completeTask', {
            taskId: entry.dispatchTupleId,
            goalId: entry.incomingGoalId ?? entry.goalId,
            result: entry.state.result,
            evidence: entry.acceptanceEvidence,
          }));
          if (receipt === false || (receipt && typeof receipt === 'object' && 'accepted' in receipt && receipt.accepted === false)) {
            throw new Error(`GoalManager rejected completion: ${JSON.stringify(receipt)}`);
          }
          log.info(`[${agentName}] Task ${entry.state.id.slice(0, 8)} done; tuple ${entry.dispatchTupleId.slice(0, 8)} marked done`);
        } else {
          await this.request(request(this.id, this.goalManagerId, 'failTask', {
            taskId: entry.dispatchTupleId,
            goalId: entry.incomingGoalId ?? entry.goalId,
            error: entry.state.error ?? 'Task failed',
            agentName,
            agentId: entry.agentId,
          }));
          log.info(`[${agentName}] Task ${entry.state.id.slice(0, 8)} failed; tuple ${entry.dispatchTupleId.slice(0, 8)} marked failed`);
        }
        entry.outstandingOperation = undefined;
      } catch (err) {
        success = false;
        entry.state.phase = 'error';
        entry.state.error = `Task settlement failed: ${err instanceof Error ? err.message : String(err)}`;
        log.warn(`completeTask/failTask for tuple ${entry.dispatchTupleId.slice(0, 8)} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const resultPayload = {
      deliveryId: `${entry.sessionId ?? entry.state.id}:${entry.state.id}:result`,
      ticketId: entry.state.id, success, result: entry.state.result, error: entry.state.error,
      steps: entry.state.step, maxStepsReached: entry.state.step >= entry.state.maxSteps,
      stalled: entry.state.stalledOut === true,
      validationErrors, evidence: entry.acceptanceEvidence, lastAction: entry.state.action,
      ...this.telemetryFields(entry),
    };
    entry.delivery = { id: resultPayload.deliveryId, destination: entry.callerId,
      destinationName: this.registeredAgents.get(entry.callerId)?.name,
      payload: resultPayload, delivered: false };
    // A private task has no durable outbox (it is never checkpointed), so its
    // result goes straight to the caller.
    if (this.sessionStoreId && !entry.private) {
      try {
        await this.checkpointSession(entry);
        void this.deliverSessionOutbox().catch(err => log.warn('Session delivery deferred:', err));
      } catch (err) {
        success = false; entry.state.phase = 'error'; entry.state.error = `Session settlement failed: ${String(err)}`;
        this.safeSend(event(this.id, entry.callerId, 'taskResult', { ...resultPayload, success: false, error: entry.state.error }), 'taskResult');
      }
    } else this.safeSend(event(this.id, entry.callerId, 'taskResult', resultPayload), 'taskResult');

    entry.finished = true;

    this.dropTaskGrant(entry.state.id, entry.dispatchTupleId);

    // The task is over — release its prompt-cache warmth (requests carried
    // cacheKey = task id) so the keepalive never keeps a dead session warm.
    if (this.llmId) {
      this.safeSend(event(this.id, this.llmId, 'releaseCache', { cacheKey: entry.state.id }), 'releaseCache');
    }

    try {
      // Dependents hear that a private task ended, and nothing of what it was.
      this.changed('taskCompleted', entry.private ? { taskId: entry.state.id, private: true, success } : {
        taskId: entry.state.id,
        agentId: entry.agentId,
        agentName: this.registeredAgents.get(entry.agentId)?.name ?? 'unknown',
        goalId: entry.goalId ?? entry.incomingGoalId ?? null,
        steps: entry.state.step,
        success,
        result: success ? entry.state.result : undefined,
        error: success ? undefined : entry.state.error,
        ...this.telemetryFields(entry),
      });
    } catch (err) {
      log.warn(`changed(taskCompleted) failed for ${entry.state.id.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`);
    }

    // A private task with no goal (a chat turn), or one whose goal was
    // forgotten while it ran, has nobody left to read it once its result is
    // delivered: drop it now. A goal's tasks wait for forgetPrivateGoal.
    if (entry.private && (entry.forgotten || !(entry.goalId ?? entry.incomingGoalId))) {
      entry.finished = true;
      this.forgetPrivateTasks(new Set([entry.state.id]), new Set());
      return;
    }

    // Bound the task graveyard: keep only the most recent terminal entries so
    // long-lived workspaces stop accumulating dead transcripts. The reviewer
    // releases entries earlier via releaseTask; this is the backstop when no
    // reviewer is running. In-flight entries are never pruned.
    this.pruneTerminalEntries();
  }

  /**
   * Send that never throws. Used on every teardown notification: a send that
   * escapes mid-teardown skips the notifications after it and (before the
   * try/finally in runTaskAsync) leaked the queue slot as well.
   */
  private safeSend(message: AbjectMessage, what: string): void {
    try {
      this.send(message);
    } catch (err) {
      log.warn(`send(${what}) failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Tell an agent one of its tasks has been cancelled.
   *
   * Marking the phase stops the loop between steps, which is enough when the
   * steps are short. It is not enough when a single action is a fifteen-minute
   * test run or a page load: the loop cannot end a phase it is waiting on. The
   * agent can, so it is told, and whether it acts on that is its own business.
   * An agent that ignores this is no worse off than it was before.
   */
  private notifyAgentCancelled(entry: TaskEntry, reason: string): void {
    this.safeSend(
      event(this.id, entry.agentId, 'taskCancelled', {
        taskId: entry.state.id,
        goalId: entry.goalId ?? entry.incomingGoalId,
        reason,
      }),
      'taskCancelled',
    );
  }

  /**
   * Free an agent's in-flight slot (when it still belongs to `taskId`) and
   * start whatever is next. Idempotent, and never throws.
   */
  private releaseQueueSlot(agentId: AbjectId, taskId: string): void {
    try {
      const q = this.agentTaskQueues.get(agentId);
      if (!q || !q.inFlight.has(taskId)) return;
      q.inFlight.delete(taskId);
      this.processNextInQueue(agentId);
    } catch (err) {
      log.error(`releaseQueueSlot(${taskId.slice(0, 8)}) threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Reclaim in-flight queue slots whose task has already ended.
   *
   * The slot is the agent's one-task-at-a-time guard, and it is cleared by
   * exactly one place: the end of `runTaskAsync`. Anything that stops that
   * code from running — a throw in teardown, a task entry released out from
   * under it — wedges the agent permanently: every later task queues behind
   * a task that finished long ago, and their goals wait forever on results
   * that will never come. That failure is silent and only a restart clears
   * it, so this sweep is the backstop.
   *
   * Only structurally-dead slots are reclaimed (task entry gone, torn down,
   * or the state machine already in a terminal phase). Deliberately NOT
   * time-based: an OTA loop can legitimately sit in one long call for many
   * minutes, and killing live work is worse than the wedge.
   */
  private async sweepStaleQueueSlots(): Promise<void> {
    const stale: Array<{ agentId: AbjectId; taskId: string; reason: string; queued?: QueuedTask }> = [];

    for (const [agentId, q] of this.agentTaskQueues) {
      for (const inFlight of q.inFlight.values()) {

      const entry = this.taskEntries.get(inFlight.taskId);
      // Strikes needed before acting. A task that ran and ended is unambiguous
      // — one extra sweep is plenty of grace for a teardown still in flight.
      // A slot with no entry at all is more delicate: the agent's executeTask
      // handler does its own setup (which may call the LLM) before calling
      // back into startTask, and the entry does not exist until it does, so
      // that case gets a much longer benefit of the doubt.
      let reason: string | undefined;
      let needed = 2;
      if (!entry) {
        reason = 'agent never started the task (no task entry)';
        needed = 5;
      } else if (entry.finished) {
        reason = 'task already torn down';
      } else if (!entry.settling && (entry.state.phase === 'done' || entry.state.phase === 'error')) {
        reason = `state machine ended in phase '${entry.state.phase}' without releasing the slot`;
      }

      if (!reason) {
        this.staleSlotStrikes.delete(inFlight.taskId);
        continue;
      }

      const strikes = (this.staleSlotStrikes.get(inFlight.taskId) ?? 0) + 1;
      this.staleSlotStrikes.set(inFlight.taskId, strikes);
      if (strikes < needed) continue;

      stale.push({ agentId, taskId: inFlight.taskId, reason, queued: inFlight.queued });
      }
    }

    // Drop strike records for slots that are no longer in flight.
    const live = new Set<string>();
    for (const q of this.agentTaskQueues.values()) {
      for (const taskId of q.inFlight.keys()) live.add(taskId);
    }
    for (const taskId of [...this.staleSlotStrikes.keys()]) {
      if (!live.has(taskId)) this.staleSlotStrikes.delete(taskId);
    }

    // A cancellation only has to outlive the setup it was racing. Keeping the
    // record forever would grow a map that nothing ever reads again.
    const cancelCutoff = Date.now() - AgentAbject.CANCEL_MEMORY_MS;
    for (const [taskId, at] of this.cancelledBeforeStart) {
      if (at < cancelCutoff) this.cancelledBeforeStart.delete(taskId);
    }

    for (const { agentId, taskId, reason, queued } of stale) {
      const agentName = this.registeredAgents.get(agentId)?.name ?? agentId.slice(0, 8);
      const q = this.agentTaskQueues.get(agentId);
      log.warn(
        `Stale queue slot on agent ${agentName}: task ${taskId.slice(0, 8)} — ${reason}. ` +
        `Reclaiming (${q?.pending.length ?? 0} task(s) were waiting behind it).`
      );

      // Nobody downstream heard how this task ended. Settle it before freeing
      // the slot, so the goal it belongs to can move on instead of waiting
      // forever on a result that is never coming.
      const entry = this.taskEntries.get(taskId);
      const detail = `Task abandoned: ${reason}`;
      this.cancelledBeforeStart.set(taskId, Date.now());
      if (entry) { entry.state.phase = 'error'; entry.state.error = detail; this.notifyAgentCancelled(entry, detail); }
      const tupleId = entry?.dispatchTupleId ?? queued?.dispatchTupleId;
      const goalId = entry?.incomingGoalId ?? entry?.goalId ?? queued?.goalId;
      const callerId = entry?.callerId ?? queued?.callerId;

      // An abandoned task never reaches finalizeTask: its grant ends here.
      this.dropTaskGrant(taskId, tupleId);
      if (!entry || !entry.finished) {
        if (entry) entry.finished = true;
        if (tupleId && this.goalManagerId) {
          this.safeSend(event(this.id, this.goalManagerId, 'failTask', {
            taskId: tupleId,
            goalId,
            error: detail,
            agentName,
            agentId,
          }), 'failTask(stale slot)');
        }
        if (callerId) {
          this.safeSend(event(this.id, callerId, 'taskResult', {
            ticketId: taskId,
            success: false,
            error: detail,
            steps: entry?.state.step ?? 0,
            lastAction: entry?.state.action,
          }), 'taskResult(stale slot)');
        }
      }

      this.staleSlotStrikes.delete(taskId);
      this.releaseQueueSlot(agentId, taskId);
    }
  }

  /**
   * Pop the next pending task from an agent's queue and start it through
   * the OTA loop. No-op if `inFlight` is set or `pending` is empty.
   * Called from `enqueueTask` (initial kick-off) and from `runTaskAsync`'s
   * tail (when a task terminates and the slot frees).
   */
  private processNextInQueue(agentId: AbjectId): void {
    if (this.restoringAgents.has(agentId)) return;
    const q = this.agentTaskQueues.get(agentId);
    if (!q || q.pending.length === 0) return;
    const limit = this.registeredAgents.get(agentId)?.config.maxConcurrentTasks ?? 1;

    // Fill every free slot, not just one: a planner that dispatches four
    // independent tasks to one agent expects them to start together.
    while (q.inFlight.size < limit) {
      const idx = this.selectNextPending(q);
      if (idx === -1) return;
      const next = q.pending.splice(idx, 1)[0];
      q.inFlight.set(next.taskId, { taskId: next.taskId, goalId: next.goalId, queued: next });
      this.startQueuedTask(agentId, next).catch(err => {
        log.warn(`startQueuedTask for ${agentId.slice(0, 8)} threw: ${err instanceof Error ? err.message : String(err)}`);
        // Free the slot so subsequent enqueues aren't stuck.
        this.agentTaskQueues.get(agentId)?.inFlight.delete(next.taskId);
        this.processNextInQueue(agentId);
      });
    }
  }

  private selectNextPending(q: { inFlight: Map<string, { goalId?: string }>; pending: QueuedTask[] }): number {
    const busyGoals = new Set<string>();
    for (const f of q.inFlight.values()) if (f.goalId) busyGoals.add(f.goalId);
    return selectNextQueued(q.pending, busyGoals, this.pausedGoals);
  }

  /**
   * Send the queued task to the agent's `executeTask` handler so the agent
   * can do its per-task setup (e.g. ObjectCreator's LoopState) and then call
   * back into AgentAbject.startTask. The queued taskId flows through to the
   * agent's startTask so AgentAbject's TaskEntry, the agent's per-task state,
   * and the queue's `inFlight` slot all share one ID — runTaskAsync's tail
   * matches `entry.state.id` against `q.inFlight.taskId` to clear the slot
   * and pop the next pending task.
   */
  private async startQueuedTask(agentId: AbjectId, queued: QueuedTask): Promise<void> {
    const agent = this.registeredAgents.get(agentId);
    if (!agent) {
      log.warn(`startQueuedTask: agent ${agentId.slice(0, 8)} no longer registered; dropping task ${queued.taskId.slice(0, 8)}`);
      const q = this.agentTaskQueues.get(agentId);
      if (q) {
        q.inFlight.delete(queued.taskId);
        this.processNextInQueue(agentId);
      }
      return;
    }
    log.info(`Queue runner: starting task ${queued.taskId.slice(0, 8)} on agent ${agent.name}`);
    // The agent's own setup may call the LLM under this task's id before the
    // loop starts, so the LLM hears it is private first.
    if (queued.private) await this.markPrivate(queued.taskId, true);
    // The runner starts this asynchronously, so awaiting its reply does not
    // occupy another queue. Observe setup failures before startTask as well as
    // normal deferred completion; otherwise a rejected bootstrap silently stalls.
    try {
      const result = await this.request<{ success?: boolean; error?: string }>(request(this.id, agentId, 'executeTask', {
        tupleId: queued.taskId,
        taskId: queued.taskId,
        goalId: queued.goalId,
        description: queued.task,
        callerId: queued.callerId,
        systemPrompt: queued.systemPrompt,
        taskPrompt: queued.taskPrompt,
        initialMessages: queued.initialMessages,
        config: queued.config,
        responseSchema: queued.responseSchema,
        dispatchTupleId: queued.dispatchTupleId,
        data: queued.data,
        ...(queued.private ? { private: true } : {}),
      }), 600000);
      if (!this.taskEntries.has(queued.taskId) && this.agentTaskQueues.get(agentId)?.inFlight.has(queued.taskId)) {
        throw new Error(result?.error ?? 'Agent returned without starting the queued task');
      }
    } catch (err) {
      // Once admitted, the task runtime owns its outcome. A caller timeout
      // must not replace the result of work that is still running.
      if (this.taskEntries.has(queued.taskId)) return;
      this.cancelledBeforeStart.set(queued.taskId, Date.now());
      const state = this.createTask(queued.taskId, queued.task, { maxSteps: agent.config.maxSteps, timeout: agent.config.timeout });
      state.phase = 'error'; state.error = `Task setup failed: ${err instanceof Error ? err.message : String(err)}`;
      const entry: TaskEntry = { state, agentId, callerId: queued.callerId, goalId: queued.goalId,
        dispatchTupleId: queued.dispatchTupleId, systemPrompt: queued.systemPrompt ?? agent.systemPrompt ?? '',
        config: { ...agent.config, snapshotMethod: undefined }, ...(queued.private ? { private: true } : {}) };
      this.taskEntries.set(queued.taskId, entry);
      try { await this.finalizeTask(entry); }
      finally { this.releaseQueueSlot(agentId, queued.taskId); }
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // State Machine
  // ═══════════════════════════════════════════════════════════════════

  private async runStateMachine(entry: TaskEntry): Promise<void> {
    const task = entry.state;
    if (task.phase === 'error' || entry.finished) return;
    const agentName = this.registeredAgents.get(entry.agentId)?.name ?? 'Unknown';
    log.info(task.step > 0
      ? `[${agentName}] Task resumed at step ${task.step + 1}: "${shown(task.task.slice(0, 80), entry.private)}" (${task.id})`
      : `[${agentName}] Task started: "${shown(task.task.slice(0, 80), entry.private)}" (${task.id}, max ${task.maxSteps} steps)`);

    let phase = 'observing' as AgentPhase;
    task.phase = phase;
    this.emitPhaseChanged(entry, 'idle', phase);

    const setPhase = (newPhase: AgentPhase): void => {
      if (task.phase === 'error' && newPhase !== 'error') { phase = 'error'; return; }
      const old = phase;
      phase = newPhase;
      task.phase = newPhase;
      this.emitPhaseChanged(entry, old, newPhase);
    };

    /**
     * Whether someone outside this loop has cancelled the task.
     *
     * Read through a function deliberately: written inline, TypeScript narrows
     * `task.phase` from the surrounding control flow and decides the check can
     * never be true. That is exactly wrong for a field another handler
     * mutates while this loop is awaiting something.
     */
    const cancelledExternally = (): boolean => {
      if (task.phase !== 'error') return false;
      phase = 'error';
      task.error = task.error ?? 'Cancelled';
      return true;
    };

    try {
      while (phase !== 'done' && phase !== 'error') {
        // Cancellation arrives from OUTSIDE this loop: cancelTasksByGoal and
        // cancelTask write `entry.state.phase = 'error'` on an entry they do
        // not otherwise touch. Only the local `phase` was ever read, so a
        // stopped goal marked itself failed while its agents carried on
        // working, which is the whole of the "stop did nothing" report.
        if (cancelledExternally()) break;

        // ── Goal pause gate ──
        // A paused goal freezes its agents BETWEEN phases: park here until
        // the user resumes, or until the task is cancelled out from under us
        // (stop-while-paused sets state.phase='error' externally, same as
        // cancelTasksByGoal).
        const gateGoal = entry.goalId ?? entry.incomingGoalId;
        if (gateGoal && this.pausedGoals.has(gateGoal)) {
          log.info(`[${agentName}] Task ${task.id.slice(0, 8)} parked — goal ${gateGoal.slice(0, 8)} is paused`);
          while (this.pausedGoals.has(gateGoal) && task.phase !== 'error') {
            await new Promise(resolve => setTimeout(resolve, 1000));
          }
          if (task.phase === 'error') {
            phase = 'error';
            task.error = task.error ?? 'Cancelled';
            break;
          }
          log.info(`[${agentName}] Task ${task.id.slice(0, 8)} resumed — goal ${gateGoal.slice(0, 8)} is active again`);
        }

        switch (phase) {
          case 'observing': {
            // Skip observation on step 0 if configured
            if (task.step === 0 && entry.config.skipFirstObservation) {
              if (entry.config.firstThinkTier) entry.observeTier = entry.config.firstThinkTier;
              setPhase('thinking');
              break;
            }

            log.info(`[${agentName}] Step ${task.step + 1} — observing`);
            // Job calls agent directly (not through _observe handler) to avoid
            // deadlocks — Abject handlers are serialized, and nested callbacks
            // through this object would block the message processing loop.
            const obsResult = await this.executeStep(
              entry,
              `[${agentName}] Observe (step ${task.step + 1})`,
              `return await call('${entry.agentId}', 'agentObserve', { taskId: '${task.id}', step: ${task.step}, maxSteps: ${task.maxSteps}, extensionsLeft: ${MAX_STEP_EXTENSIONS - (task.extensionsGranted ?? 0)} })`,
              () => this.observeStep(entry),
            );
            if (cancelledExternally()) break;
            if (!obsResult.success) {
              setPhase('error');
              task.error = obsResult.error;
              break;
            }
            const obsData = obsResult.data as ObserveReply;
            task.observation = obsData.observation;
            if (obsData.llmContent) entry.lastObservationLlmContent = obsData.llmContent;
            else entry.lastObservationLlmContent = undefined;
            if (obsData.tier) entry.observeTier = obsData.tier;
            entry.observationChunkable = obsData.chunkable === true;
            entry.observationCurrent = obsData.current === true;

            setPhase('thinking');
            break;
          }

          case 'thinking': {
            // ── Batch drain ──
            // A multi-action LLM response queued actions 2..N; execute them
            // in order without an LLM round-trip between them. A mid-batch
            // failure discards the rest so the model reassesses with the
            // real results in front of it. A verb the agent does not have is
            // the exception: it was rejected before anything ran, so the
            // actions after it do not depend on it and the batch continues.
            if (entry.pendingActions?.length) {
              const nothingRan = task.lastResult && !task.lastResult.success
                && AgentAbject.isUnknownActionError(task.lastResult.error);
              if (task.lastResult && !task.lastResult.success && !nothingRan) {
                task.llmMessages.push({
                  role: 'user',
                  content: `[Batch] Discarded ${entry.pendingActions.length} remaining batched action(s) because the action before them failed (see the failure result below). Reassess before re-emitting them.`,
                });
                entry.pendingActions = undefined;
                // fall through to the normal LLM think
              } else {
                // Record the finished action's result now — the next drained
                // action overwrites lastResult before any think() runs.
                this.addActionResultToConversation(entry);
                if (nothingRan) {
                  log.info(`[${agentName}] Step ${task.step + 1} — batched "${task.action?.action}" is not an action here; nothing ran, continuing the batch`);
                  task.llmMessages.push({
                    role: 'user',
                    content: `[Batch] "${task.action?.action}" is not one of your actions, so nothing ran for it; the remaining batched action(s) continue.`,
                  });
                }
                task.lastResult = undefined;
                task.action = entry.pendingActions.shift();
                await this.recordSelfAssessment(entry);
                log.info(`[${agentName}] Step ${task.step + 1} — draining batched action: ${task.action?.action} (${entry.pendingActions.length} left)`);

                // A terminal is allowed as the LAST batched action, so a plan
                // can be staged and committed in one response. It only gets
                // here when everything ahead of it succeeded or was a verb
                // that ran nothing (a real mid-batch failure discards the
                // rest above), so it never commits work built on a step that
                // did not happen.
                const batchedTerminal = task.action ? this.isTerminalAction(entry, task.action) : null;
                if (batchedTerminal === 'success') { setPhase('done'); break; }
                if (batchedTerminal === 'error') { setPhase('error'); break; }

                // replan, remember, recall, submit_job and ask_user are still
                // filtered out at parse time, so what remains is intermediate
                // or plain.
                if (task.action && this.isIntermediateAction(entry, task.action)) {
                  await this.completeIntermediateAction(entry, agentName);
                  if (cancelledExternally()) break;
                  task.step++;
                  if (task.step >= task.maxSteps) {
                    await this.handleMaxStepsReached(entry, agentName, setPhase);
                    break;
                  }
                  setPhase('observing');
                  break;
                }
                setPhase('acting');
                break;
              }
            }

            log.info(`[${agentName}] Step ${task.step + 1} — thinking (awaiting LLM)`);
            this.keepCallerAlive(entry, 'thinking', `step ${task.step + 1}`);
            const thinkResult = await this.executeStep(
              entry,
              `[${agentName}] Plan next action (step ${task.step + 1})`,
              `return await call('${this.id}', '_think', { taskId: '${task.id}' })`,
              () => this.think(entry),
            );
            if (cancelledExternally()) break;
            if (!thinkResult.success) {
              setPhase('error');
              task.error = thinkResult.error;
              break;
            }
            task.action = thinkResult.data as AgentAction;
            await this.recordSelfAssessment(entry);

            // ── Reparse sentinels from parseAction ──
            // _reparse: unparseable LLM output, correction message already pushed — loop back into thinking.
            // _reparse_abort: retries exhausted and no error terminal configured — fail hard.
            if (task.action.action === '_reparse') {
              // A reparse is the model failing to emit the action envelope,
              // not the task making a move. Charging early ones against the
              // step budget lets a chatty model exhaust the budget before the
              // work is done; past the free allowance they cost steps again
              // so a pathological responder still terminates.
              task.reparseCount = (task.reparseCount ?? 0) + 1;
              if (task.reparseCount > AgentAbject.FREE_REPARSE_STEPS) {
                task.step++;
                if (task.step >= task.maxSteps) {
                  await this.handleMaxStepsReached(entry, agentName, setPhase);
                  break;
                }
              }
              setPhase('thinking');
              break;
            }
            if (task.action.action === '_reparse_abort') {
              setPhase('error');
              break;
            }

            // Local runtime actions use the same pre-action prediction and
            // observed-result ledger as domain actions, without another LLM call.
            // ask_user is the runtime's unless the agent declares its own (the
            // planner's pauses the whole goal); for every other agent it asks
            // the person and the answer is this step's result.
            if (['replan', 'remember', 'recall', 'read_chunk', 'read_context'].includes(task.action.action)
              || (task.action.action === 'ask_user' && !entry.config.terminalActions.ask_user)) {
              await this.executeRuntimeAction(entry, agentName);
              if (cancelledExternally()) break;
              task.step++;
              await this.checkpointSession(entry);
              if (cancelledExternally()) break;
              if (task.step >= task.maxSteps) {
                await this.handleMaxStepsReached(entry, agentName, setPhase);
                break;
              }
              break; // re-enter thinking
            }

            // ── submit_job: run a mechanical pipeline through JobManager,
            // continue thinking with the result. A runtime-level verb (like
            // `remember`): every agent has it without implementing anything,
            // and it is pure message passing — one submitJob request whose
            // sandboxed code interacts with the world only via call/dep/find
            // bus messages. This is how a 30-call chain costs one think step.
            if (task.action.action === 'submit_job') {
              await this.preparePrediction(entry);
              if (cancelledExternally()) break;
              entry.outstandingOperation = { taskId: task.id, step: task.step, action: task.action };
              await this.checkpointSession(entry);
              if (cancelledExternally()) break;
              let observed: AgentActionResult = { success: false, error: 'Job did not execute' };
              let sourceRevision: string | undefined;
              const code = task.action.code as string | undefined;
              const description = (task.action.description as string) ?? 'agent pipeline';
              if (!code || code.trim().length === 0) {
                observed = { success: false, error: 'submit_job requires non-empty code' };
                task.llmMessages.push({
                  role: 'user',
                  content: '[Job Error] submit_job requires a non-empty "code" field containing the JavaScript to run.',
                });
              } else {
                try {
                  const jmId = this.jobManagerId ?? await this.discoverDep('JobManager') ?? undefined;
                  if (cancelledExternally()) break;
                  if (jmId) {
                    // submit_job runs inside the thinking phase, so without
                    // this the goal tree shows "thinking" for the whole
                    // (possibly minutes-long) pipeline. Surface the job's
                    // own description instead.
                    if (entry.goalId && this.goalManagerId) {
                      this.send(event(this.id, this.goalManagerId, 'updateProgress', {
                        goalId: entry.goalId,
                        message: description.slice(0, 140),
                        phase: 'acting',
                        agentName,
                        ...this.goalProgressTags(entry),
                        ...(actionSay(task.action) ? { say: actionSay(task.action) } : {}),
                      }));
                    }
                    // The job runs while this task stays in thinking, so the
                    // caller sees no phase change or action until it returns.
                    // Keep its watchdog fed for as long as the job runs.
                    this.keepCallerAlive(entry, 'acting', description.slice(0, 140));
                    const jobHeartbeat = this.setRecurringTimer(
                      () => this.keepCallerAlive(entry, 'acting', `job running: ${description.slice(0, 100)}`),
                      AgentAbject.JOB_KEEPALIVE_MS,
                    );
                    // submitJob replies with a JobResult envelope even for
                    // failed jobs; unwrap it so the conversation carries the
                    // job's actual return value, not the envelope.
                    const jobReply = await this.request<JobResult>(
                      request(this.id, jmId, 'submitJob', {
                        description,
                        code, taskId: task.id,
                        ...(entry.private ? { private: true } : {}),
                        // The task's grant rides with its jobs, so a call the
                        // job makes runs under the chat's mode.
                        ...(taskGrantIds.has(task.id) ? { grantId: taskGrantIds.get(task.id) } : {}),
                        // Held payloads are reachable from job code by
                        // message, so filtering or counting a large result
                        // is one job instead of paging it in by hand. Only
                        // the handles travel here; the bulk crosses the bus
                        // when the job actually asks for it.
                        ...(entry.payloads?.length
                          ? { context: {
                              payloadHost: this.id,
                              taskId: entry.state.id,
                              payloadIds: [...new Set([...entry.payloads.map(pl => pl.id), ...Object.keys(entry.archivedPayloads ?? {})])],
                            } }
                          : {}),
                        // Preserve order within a task without blocking the
                        // agent's other tasks behind one slow tool call.
                        queue: `pipeline-${entry.agentId.slice(0, 8)}:${task.id}`,
                        // The job stops when this request would: after the
                        // same stretch with no progress.
                        timeoutMs: AgentAbject.SUBMIT_JOB_TIMEOUT_MS,
                      }),
                      AgentAbject.SUBMIT_JOB_TIMEOUT_MS,
                    ).finally(() => this.cancelTimer(jobHeartbeat));
                    this.keepCallerAlive(entry, 'thinking', 'job finished');
                    if (cancelledExternally()) { entry.outstandingOperation = undefined; break; }
                    observed = jobReply?.status === 'completed'
                      ? { success: true, data: jobReply.result }
                      : { success: false, error: jobReply?.error ?? `Job did not complete (status: ${jobReply?.status ?? 'missing'})` };
                    if (!observed.success) {
                      log.info(`[${agentName}] submit_job "${shown(description.slice(0, 60), entry.private)}" failed: ${shown(observed.error, entry.private)}`);
                      task.llmMessages.push({ role: 'user', content: `[Job Error] ${observed.error}` });
                    } else {
                      const value = jobReply?.result;
                      let rendered = value === undefined || value === null
                        ? '(no result — return a value from the job code)'
                        : typeof value === 'string' ? value : JSON.stringify(value);
                      sourceRevision = jobReply.sourceRevision;
                      // Keep the original projection before clipping its display.
                      // A continuation can then read the missing tail without another getSource.
                      const payloadId = sourceRevision && rendered.length > AgentAbject.ELISION_MIN_CHARS
                        ? this.storePayload(entry, rendered, 'result') : undefined;
                      const resultLimit = this.jobResultLimit(entry);
                      if (rendered.length > resultLimit) {
                        rendered = rendered.slice(0, resultLimit)
                          + (payloadId
                            ? `\n[Source result continues with read_chunk id=${payloadId} offset=${resultLimit}]`
                            : `\n[... job result truncated at ${resultLimit} chars — aggregate inside the job next time ...]`);
                      }
                      log.info(`[${agentName}] submit_job "${shown(description.slice(0, 60), entry.private)}" completed (${rendered.length} chars)`);
                      const content = `[Job Result] ${rendered}`;
                      if (payloadId) {
                        task.llmMessages.push({ role: 'user', content, retainedPage: {
                          payloadId, compact: `[Source result retained as ${payloadId}. Recover with read_chunk id=${payloadId}] ${description.slice(0, AgentAbject.SOURCE_JOB_DESCRIPTION_CHARS)}`,
                        } });
                      } else {
                        task.llmMessages.push({ role: 'user', content });
                      }
                    }
                  } else {
                    observed = { success: false, error: 'JobManager not available' };
                    task.llmMessages.push({ role: 'user', content: '[Job Error] JobManager not available.' });
                  }
                } catch (err) {
                  observed = { success: false, error: err instanceof Error ? err.message : String(err) };
                  task.llmMessages.push({
                    role: 'user',
                    content: `[Job Error] ${err instanceof Error ? err.message : String(err)}`,
                  });
                }
              }
              if (cancelledExternally()) { entry.outstandingOperation = undefined; break; }
              task.lastResult = observed;
              await this.recordPrediction(entry);
              // Jobs re-enter thinking directly, bypassing the usual act phase.
              // Account for them before the step-extension decision sees stale progress.
              this.recordProgress(entry, sourceRevision);
              entry.outstandingOperation = undefined;
              await this.checkpointSession(entry);
              // Consume the pending observation/result: submit_job chains
              // re-enter thinking repeatedly, and without this each round
              // re-appends the same observation and the previous action's
              // stale result (and a stale failure would falsely trigger the
              // batch-discard guard).
              task.observation = undefined;
              task.lastResult = undefined;
              task.step++;
              if (task.step >= task.maxSteps) {
                await this.handleMaxStepsReached(entry, agentName, setPhase);
                break;
              }
              break; // re-enter thinking
            }

            // Check terminal
            const terminal = this.isTerminalAction(entry, task.action);
            if (terminal === 'success') {
              setPhase('done');
              break;
            }
            if (terminal === 'error') {
              setPhase('error');
              break;
            }

            // Check intermediate
            if (this.isIntermediateAction(entry, task.action)) {
              await this.completeIntermediateAction(entry, agentName);
              if (cancelledExternally()) break;
              task.step++;
              if (task.step >= task.maxSteps) {
                await this.handleMaxStepsReached(entry, agentName, setPhase);
                break;
              }
              setPhase('observing');
              break;
            }

            setPhase('acting');
            break;
          }

          case 'acting': {
            await this.preparePrediction(entry);
            if (cancelledExternally()) break;
            entry.outstandingOperation = { taskId: task.id, step: task.step, action: task.action };
            await this.checkpointSession(entry);
            if (cancelledExternally()) { entry.outstandingOperation = undefined; break; }
            log.info(`[${agentName}] Step ${task.step + 1} — acting: ${task.action?.action} (${shown((task.action?.reasoning ?? '').toString().slice(0, 60), entry.private)})`);
            const desc = (task.action?.reasoning ?? task.action?.action ?? 'act').toString().slice(0, 80);
            // Job calls agent directly (not through _act handler) to avoid
            // deadlocks — the agent's act callback may call other objects that
            // send messages back to AgentAbject (e.g. Chat → WebAgent → startTask).
            // The action travels as job CONTEXT, never interpolated into the
            // code string. Inlining it made the model's own words part of a
            // program: a script the agent wanted the browser to run got the
            // whole job rejected because the sandbox's source scan found
            // `fetch(` inside the payload, and any action text could reshape
            // the code around it. As data it is inert.
            // A check step's actions that change things never reach the agent.
            // A private task's question to an object that is not built-in is refused too.
            const refusal = this.readOnlyRefusal(entry, task.action) ?? await this.privateAskRefusal(entry, task.action);
            if (refusal) log.info(`[${agentName}] Step ${task.step + 1}: ${entry.readOnly ? 'check step' : 'private task'} refused ${task.action?.action}`);
            const actResult: AgentActionResult = refusal ? { success: false, error: refusal } : await this.executeStep(
              entry,
              `[${agentName}] ${desc} (step ${task.step + 1})`,
              `return await call('${entry.agentId}', 'agentAct', { taskId: '${task.id}', step: ${task.step}, action: __agentAction, pageChars: ${this.chunkLimit(entry)}, batchRemaining: ${entry.pendingActions?.length ?? 0} })`,
              async () => this.actStep(entry),
              { __agentAction: task.action },
            );
            if (cancelledExternally()) { entry.outstandingOperation = undefined; break; }
            task.lastResult = {
              success: actResult.success,
              data: actResult.data,
              error: actResult.error,
              payload: actResult.payload,
              payloadMode: actResult.payloadMode,
            };
            // Before emitActionResult forwards it anywhere.
            this.absorbResultPayload(entry);
            await this.recordPrediction(entry);
            entry.outstandingOperation = undefined;
            await this.checkpointSession(entry);
            this.emitActionResult(entry);
            log.info(`[${agentName}] Step ${task.step + 1} — action result: ${actResult.success ? 'success' : 'failed: ' + shown(actResult.error, entry.private)}`);

            // An effectful terminal is a proposal until its receiver accepts it.
            // Failed dispatches return to observe/think with their real error;
            // successful handoffs finish without another status-polling LLM call.
            if (actResult.success && task.action && entry.config.terminalActions[task.action.action]?.execute) {
              const terminal = this.isTerminalAction(entry, task.action, true);
              if (terminal === 'success') task.result = actResult.data ?? task.result;
              task.step++;
              entry.pendingActions = undefined;
              setPhase(terminal === 'error' ? 'error' : 'done');
              break;
            }

            // Loop detection: if the same action keeps producing the same result,
            // repeating it won't help. Steer the LLM toward a different approach
            // (or a clean `fail`) once per repeated pattern, so a misdiagnosis
            // can't burn the whole step budget oscillating.
            this.detectAndSteerOscillation(entry, agentName);

            // A run that keeps failing the same way has already been warned
            // twice. Ending it here, with a diagnosis naming the action and
            // its error, is worth more than the remaining steps it would
            // otherwise spend reproducing the same failure.
            if (task.stalled) {
              const { action, count, error } = task.stalled;
              task.error = `Stalled: \`${action}\` failed ${count} times in a row with the same error — ${error || 'no error text'}. ` +
                `Steering did not change the approach, so the run was ended rather than spending the remaining steps on it.`;
              task.stalledOut = true;
              setPhase('error');
              break;
            }

            task.step++;

            if (task.step >= task.maxSteps) {
              await this.handleMaxStepsReached(entry, agentName, setPhase);
              break;
            }

            setPhase('observing');
            break;
          }
        }
      }
    } finally {
      if (task.phase === 'done') {
        log.info(`[${agentName}] Task done in ${task.step} steps`);
      } else if (task.phase === 'error') {
        log.info(`[${agentName}] Task error at step ${task.step}: ${shown(task.error, entry.private)}`);
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // Loop / oscillation detection
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Build a stable signature for the just-executed action + its outcome.
   * Generic across every agent type: reads the common recipient/method-ish
   * fields defensively and normalizes the error so transient ids/numbers
   * (timeouts, UUIDs) don't make every repeat look unique.
   */
  private actionSignature(task: AgentTaskState): string {
    const a = (task.action ?? {}) as Record<string, unknown>;
    const name = String(a.action ?? 'unknown');
    const target = String(a.target ?? a.targetName ?? a.objectId ?? a.assignedAgentName ?? a.id ?? '');
    const method = String(a.method ?? a.kind ?? '');
    // Subject distinguishes actions that operate on a named member/slice (e.g.
    // read_draft / replace_handler / add_handler) so editing several different
    // handlers in a row isn't mistaken for repeating one — a real loop repeats
    // the SAME subject and still collapses to one signature.
    const subject = String(a.path ?? a.command ?? a.url ?? a.handler ?? a.name ?? a.lineRange ?? a.grep ?? a.pattern ?? a.key ?? '');
    let outcome: string;
    if (task.lastResult?.success) {
      outcome = 'ok';
    } else {
      outcome = String(task.lastResult?.error ?? 'err')
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
        .replace(/\d+/g, '<n>')
        .slice(0, 80);
    }
    const data = task.lastResult?.data as Record<string, unknown> | undefined;
    const slice = JSON.stringify([a.glob, a.context, a.ignoreCase, a.offset, a.length, a.limit, a.cursor, a.lineRange,
      data?.offset, data?.nextOffset, data?.totalBytes]);
    return `${name}:${target}:${method}:${subject}:${slice}:${outcome}`;
  }

  /**
   * Record the action signature and, when the same action keeps producing the
   * same result, inject a one-time steering message nudging the agent to change
   * strategy or fail cleanly. Fires once per distinct repeated pattern.
   */
  private recordProgress(entry: TaskEntry, sourceRevision?: string): void {
    const task = entry.state, action = task.action!;
    const operation = String(action.method ?? action.tool ?? action.action);
    const narration = (entry.config?.intermediateActions ?? []).includes(action.action);
    const readOnly = !!sourceRevision || /^(read|list|get|find|search|discover|describe|ask|inspect|recall)(?:$|[_A-Z])/.test(operation)
      || ['read_chunk', 'read_context', 'read_draft', 'read_guide'].includes(action.action)
      || (['bash', 'shell'].includes(action.action) && /^(?:git (?:diff|status|log|show)|cat |rg |grep |sed |ls )/.test(String(action.command ?? '').trim()));
    const kind = narration ? 'narration' : readOnly ? 'evidence' : 'action';
    const result = task.lastResult;
    const held = entry.payloads?.find(p => p.id === result?.payloadId)?.text;
    const data = result?.data;
    const value = data && typeof data === 'object' ? data as Record<string, unknown> : undefined;
    const page = action.action === 'read_chunk' && !action.grep && !action.outline
      ? entry.payloads?.find(p => p.id === action.id)?.text.slice(Number(action.offset ?? 0), Number(action.offset ?? 0) + Math.min(Number(action.length ?? this.chunkLimit(entry)), this.chunkLimit(entry))) : undefined;
    const evidence = page ?? held ?? result?.payload ?? value?.content ?? value?.body ?? value?.text
      ?? (typeof value?.stdout === 'string' ? `${value.stdout}\n${value.stderr ?? ''}` : undefined) ?? data ?? result?.error;
    const metadataOnly = !!value && !page && !held && !result?.payload && Object.keys(value).every(k =>
      ['offset', 'nextOffset', 'cursor', 'nextCursor', 'totalBytes', 'truncated', 'payloadId', 'chars', 'readOutput'].includes(k));
    const raw = typeof evidence === 'string' ? evidence : JSON.stringify(evidence, (key, v) =>
      ['offset', 'nextOffset', 'cursor', 'nextCursor', 'timestamp', 'durationMs', 'payloadId'].includes(key) ? undefined : v) ?? '';
    // Two inexpensive independent hashes, so the bounded history retains no bodies.
    let h1 = 2166136261, h2 = 5381;
    for (let i = 0; i < raw.length; i++) { h1 = Math.imul(h1 ^ raw.charCodeAt(i), 16777619); h2 = Math.imul(h2, 33) ^ raw.charCodeAt(i); }
    const fingerprint = sourceRevision ? `source:${sourceRevision}`
      : (kind === 'evidence' || action.action === 'submit_job') && !metadataOnly
        ? `${raw.length}:${h1 >>> 0}:${h2 >>> 0}` : this.actionSignature(task);
    const history = (task.progressHistory ??= []);
    const success = result?.success === true;
    const covered = action.action === 'read_draft' && value?.repeated === true;
    const novel = success && kind !== 'narration' && !covered && !metadataOnly && !!raw && !history.some(p => p.fingerprint === fingerprint && p.kind === kind && p.success);
    const activity = (task.activity ??= { actions: 0, evidenceReads: 0, repeatedEvidence: 0, progressUpdates: 0, failures: 0 });
    activity.actions++;
    if (!success) activity.failures++;
    if (kind === 'narration') activity.progressUpdates++;
    if (kind === 'evidence') {
      activity.evidenceReads++;
      if (!metadataOnly && success && !novel) activity.repeatedEvidence++;
    }
    history.push({ fingerprint, kind, success, novel });
    if (history.length > PROGRESS_WINDOW_STEPS) history.shift();
    if (kind === 'evidence' && !metadataOnly
      && history.filter(p => p.kind === kind && p.fingerprint === fingerprint).length >= EVIDENCE_READS_BEFORE_NUDGE) {
      const key = `evidence:${fingerprint}`;
      if (!(task.nudgedSignatures ??= []).includes(key)) {
        task.nudgedSignatures.push(key);
        task.llmMessages.push({ role: 'user', content: sourceRevision
          ? '[Repeated source read] Your jobs keep fetching the same live source revision. Use the slices already returned.'
            + (entry.config.actions?.includes('edit_source') ? ' For a modification, stage one small edit_source with more:true, then use read_draft with lineRanges for the next section. Registry.getSource cannot show staged edits.' : '')
          : '[Repeated evidence] Recent reads returned the same evidence despite differing requests. Reuse the retained result. Identify the remaining uncertainty and choose a discriminating observation, Ask the owner for help, or proceed from the findings. Reading related sources is appropriate when it adds evidence; no edit is required merely to show activity.' });
      }
    }
    this.trackFileReadLoop(entry);
  }

  /**
   * Detect repeated file/range re-reads with no intervening edit to that file.
   * Unlike actionSignature or content-hash deduplication, this catches slightly
   * shifted or alternating line-range re-reads (e.g. ping-ponging across slices
   * of a large file) and resets whenever the file is edited or written.
   */
  private trackFileReadLoop(entry: TaskEntry): void {
    requireDefined(entry, 'entry');
    requireDefined(entry.state, 'entry.state');
    const task = entry.state;
    const action = task.action;
    const result = task.lastResult;
    if (!action || result?.success !== true) return;

    const data = result.data && typeof result.data === 'object'
      ? result.data as Record<string, unknown>
      : undefined;
    const rawActionPath = typeof action.path === 'string' ? action.path.trim() : '';
    const rawDataPath = typeof data?.path === 'string' ? data.path.trim() : '';
    const canonicalPath = rawDataPath || rawActionPath;
    if (!canonicalPath) return;

    if (action.action === 'edit' || action.action === 'write') {
      if (task.fileReadHistory) {
        const matchesPath = (stored: string): boolean =>
          stored === canonicalPath || stored === rawActionPath
          || (!!rawActionPath && (stored.endsWith(`/${rawActionPath}`) || canonicalPath.endsWith(`/${stored}`)));
        for (const stored of Object.keys(task.fileReadHistory)) {
          if (matchesPath(stored)) {
            delete task.fileReadHistory[stored];
          }
        }
        if (task.nudgedSignatures) {
          task.nudgedSignatures = task.nudgedSignatures.filter(sig => {
            if (!sig.startsWith('reread:')) return true;
            const prefix = sig.slice('reread:'.length);
            const pathPart = prefix.slice(0, prefix.lastIndexOf(':'));
            return !matchesPath(pathPart);
          });
        }
        ensure(
          !Object.keys(task.fileReadHistory).some(matchesPath),
          'edit/write must clear matching fileReadHistory entries',
        );
        ensure(
          !(task.nudgedSignatures ?? []).some(sig => {
            if (!sig.startsWith('reread:')) return false;
            const prefix = sig.slice('reread:'.length);
            return matchesPath(prefix.slice(0, prefix.lastIndexOf(':')));
          }),
          'edit/write must clear matching reread nudge signatures',
        );
      }
      return;
    }

    if (action.action !== 'read') return;

    const reqOffset = typeof action.offset === 'number' && Number.isFinite(action.offset) && action.offset > 0
      ? Math.floor(action.offset) : 1;
    const start = typeof data?.offset === 'number' && Number.isFinite(data.offset) && data.offset > 0
      ? Math.floor(data.offset) : reqOffset;
    const lineCount = typeof data?.lines === 'number' && Number.isFinite(data.lines) && data.lines > 0
      ? Math.floor(data.lines)
      : (typeof action.limit === 'number' && Number.isFinite(action.limit) && action.limit > 0
        ? Math.floor(action.limit) : 200);
    const end = start + lineCount - 1;
    ensure(start >= 1 && end >= start, 'tracked file read range must satisfy 1 <= start <= end');

    const byFile = (task.fileReadHistory ??= {});
    const ranges = (byFile[canonicalPath] ??= []);

    let matched: { start: number; end: number; count: number } | undefined;
    for (const r of ranges) {
      const overlap = Math.min(r.end, end) - Math.max(r.start, start) + 1;
      const minSpan = Math.max(1, Math.min(r.end - r.start + 1, end - start + 1));
      if (overlap >= Math.ceil(minSpan * 0.5)) {
        r.count++;
        r.start = Math.min(r.start, start);
        r.end = Math.max(r.end, end);
        matched = r;
        break;
      }
    }
    if (!matched) {
      matched = { start, end, count: 1 };
      ranges.push(matched);
      if (ranges.length > 24) ranges.shift();
    }
    ensure(
      matched.start >= 1 && matched.end >= matched.start && matched.count >= 1,
      'tracked file read range entry must have valid bounds and positive count',
    );
    ensure(
      ranges.length >= 1 && ranges.length <= 24,
      'fileReadHistory per-file range list must stay bounded between 1 and 24 entries',
    );

    const totalRepeats = ranges.reduce((sum, r) => sum + Math.max(0, r.count - 1), 0);
    const hitSliceThreshold = matched.count >= 3;
    const hitFileThreshold = totalRepeats >= 3;
    if (!hitSliceThreshold && !hitFileThreshold) return;

    const milestone = Math.floor(Math.max(matched.count, totalRepeats) / 3);
    ensure(milestone >= 1, 'repeated-read milestone must be at least 1 when threshold is met');
    const nudgeKey = `reread:${canonicalPath}:${milestone}`;
    if (!(task.nudgedSignatures ??= []).includes(nudgeKey)) {
      task.nudgedSignatures.push(nudgeKey);
      const displayPath = rawActionPath || canonicalPath;
      const reason = hitSliceThreshold
        ? `lines ${matched.start}-${matched.end} of ${displayPath} ${matched.count} times`
        : `already-covered ranges of ${displayPath} (${totalRepeats} repeated reads across slices)`;
      task.llmMessages.push({
        role: 'user',
        content: `[Repeated file read] You have re-read ${reason} without editing the file. Stop re-reading the same slices — reuse the code already in context (or read_chunk on a retained payload) and emit your edit action now, or explain what blocks the edit.`,
      });
      ensure(
        task.nudgedSignatures.includes(nudgeKey),
        'repeated-read nudge key must be recorded after steering message is appended',
      );
    }
  }

  /** Identical consecutive failures before the second, final-warning nudge. */
  private static readonly STALL_SECOND_NUDGE_STREAK = 5;
  /** Identical consecutive failures before the run ends. The budget already
   *  extends on demonstrated progress; without this it never contracts on
   *  demonstrated stall, so a wedged agent grinds out every remaining step
   *  and then pays a forced smart-tier call to say it failed. */
  private static readonly STALL_TERMINATE_STREAK = 8;

  private detectAndSteerOscillation(entry: TaskEntry, agentName: string): void {
    const task = entry.state;
    if (!task.action) return;
    this.recordProgress(entry);
    const sig = this.actionSignature(task);
    const history = (task.actionHistory ??= []);
    history.push(sig);
    // Keep the window bounded — only recent behaviour matters for "stuck".
    if (history.length > PROGRESS_WINDOW_STEPS) history.shift();

    const occurrences = history.filter(s => s === sig).length;
    const failing = !task.lastResult?.success;
    const error = failing ? String(task.lastResult?.error ?? '') : '';

    // A denial is a decision, not a malfunction: the agent asked for
    // something it may not have, and repeating it is how it discovers the
    // boundary. Counting those toward a stall would end tasks that are
    // behaving correctly.
    const denied = failing && /\bdenied\b|\bnot permitted\b|\bpermission\b/i.test(error);

    // Consecutive identical FAILURES, which is what "grinding" means —
    // distinct from occurrences-in-window, which counts a repeat that had
    // useful work between its attempts. Both the signature and the error
    // must match: a retry that fails differently is making progress.
    const streak = task.failStreak;
    if (failing && !denied && streak?.signature === sig && streak.error === error) {
      streak.count++;
    } else if (failing && !denied) {
      task.failStreak = { signature: sig, error, count: 1 };
    } else {
      task.failStreak = undefined;
    }
    const failCount = task.failStreak?.count ?? 0;

    // An identical failure that will not stop is the one case where ending
    // the run beats spending the rest of the budget on it. The nudges above
    // have already had two chances to change the approach.
    if (failCount >= AgentAbject.STALL_TERMINATE_STREAK) {
      log.warn(`[${agentName}] Stalled — ${failCount} identical failures of ${sig.slice(0, 60)}; ending the run`);
      task.stalled = {
        action: String((task.action as Record<string, unknown>).action),
        count: failCount,
        error: error.slice(0, 300),
      };
      return;
    }

    if (!failing && task.progressHistory?.at(-1)?.novel) return;
    // 3rd identical failure, or 4th identical attempt regardless of outcome
    // (re-doing the same successful step over and over is also a loop).
    const stuck = (failing && occurrences >= 3) || occurrences >= 4;
    if (!stuck) return;

    // Two nudges per pattern, not one. The first assumes the repeat was an
    // oversight; the second says plainly that the run ends if it continues,
    // which is the only warning the agent gets before it does.
    const escalated = failCount >= AgentAbject.STALL_SECOND_NUDGE_STREAK;
    const nudgeKey = escalated ? `${sig}#2` : sig;
    const nudged = (task.nudgedSignatures ??= []);
    if (nudged.includes(nudgeKey)) return;
    nudged.push(nudgeKey);

    log.info(`[${agentName}] Loop detected — same action repeated ${occurrences}x (${sig.slice(0, 60)}); steering${escalated ? ' (final warning)' : ''}`);
    const actionName = String((task.action as Record<string, unknown>).action);
    task.llmMessages.push({
      role: 'user',
      content: escalated
        ? `[Loop detected — final warning] \`${actionName}\` has failed the same way ${failCount} times. ` +
          `Repeating it will NOT work, and the run ends on its own if it keeps failing identically. ` +
          `Read the actual error, then do something different: a different command, more context, or a step back to reconsider the plan. ` +
          `If the task is genuinely blocked, emit \`fail\` now with a precise diagnosis — what is blocking you, what you tried, and what would unblock it.`
        : `[Loop detected] You have repeated the same action with the same result ${occurrences} times ` +
          `(action: ${actionName}). Repeating it again will produce the same outcome. ` +
          `Step back and change approach: re-read the latest error, and Ask the dependency it involves to learn the correct usage before retrying. ` +
          `Fix the root cause the error names rather than re-attempting the identical step. ` +
          `If the task is genuinely blocked, emit a \`fail\` action with a precise diagnosis: what is blocking you, what you tried, and what would unblock it.`,
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  // Max-steps handling: forced final LLM call + salvage fallback
  // ═══════════════════════════════════════════════════════════════════

  /**
   * When the step budget is exhausted, attempt to salvage a result:
   * 1. Make one forced final LLM call asking the model to synthesize a "done"
   *    response from everything it has gathered so far (inspired by LangChain's
   *    early_stopping_method="generate" and CrewAI's "requesting final answer").
   * 2. If the forced call produces a terminal "done" action, use it.
   * 3. Otherwise fall back to salvaging the last successful action result.
   * 4. If nothing is salvageable, set phase to error.
   */
  private async handleMaxStepsReached(
    entry: TaskEntry,
    agentName: string,
    setPhase: (p: AgentPhase) => void,
  ): Promise<void> {
    const task = entry.state;

    // ── Progress-aware extension ──
    // The budget is a runaway guard, not a ceiling on legitimate work. When
    // the recent action window shows real forward progress — mostly
    // successful actions across several DISTINCT signatures, not one action
    // spinning — grant a bounded extension instead of killing a task
    // mid-delivery. New sessions use evidence novelty; signatures are only a
    // compatibility fallback for sessions created before activity tracking.
    const heuristic = stepProgress(task);
    const { novel } = heuristic;
    const progressing = await this.judgeExtension(entry, heuristic.progressing, agentName);
    const granted = task.extensionsGranted ?? 0;
    if (progressing && granted < MAX_STEP_EXTENSIONS) {
      task.extensionsGranted = granted + 1;
      task.maxSteps += STEP_EXTENSION;
      entry.pendingActions = undefined;
      log.info(`[${agentName}] Step budget reached with recent progress (${novel} novel steps) — extending by ${STEP_EXTENSION} (extension ${task.extensionsGranted}/${MAX_STEP_EXTENSIONS}, cap now ${task.maxSteps})`);
      const more = MAX_STEP_EXTENSIONS - task.extensionsGranted;
      task.llmMessages.push({
        role: 'user',
        content: `[Budget extended] You reached the step budget while making real progress, so it grew by ${STEP_EXTENSION} steps (extension ${task.extensionsGranted} of ${MAX_STEP_EXTENSIONS}; cap now ${task.maxSteps}${more > 0 ? `, and ${more} more extension${more > 1 ? 's' : ''} can follow the same way` : ', the last one'}). Use them to complete the work properly: finish what is in progress and run the verification the task calls for before done. Verification is not optional for lack of steps; if the budget will not cover it, fail with findings rather than report unverified work as done.`,
      });
      setPhase('observing');
      return;
    }

    // The budget is spent — any still-queued batched actions must not drain,
    // and the forced-final parse below must not enqueue new ones.
    entry.pendingActions = undefined;

    // A decision model may settle the outcome without the forced smart call
    // (site agent.final, when acting).
    if (await this.finalDisposition(entry, agentName, setPhase)) return;

    log.info(`[${agentName}] Max steps (${task.maxSteps}) reached — attempting forced final LLM call`);

    // Try one final LLM call to synthesize accumulated data
    try {
      task.llmMessages.push({
        role: 'user',
        content: `[BUDGET EXHAUSTED — Final Step]\nYou have used all ${task.maxSteps} steps. You MUST respond with a "done" or "fail" action NOW.\nOnly if the requested work is complete and its checks hold, respond with:\n\`\`\`json\n{"action": "done", "result": <your best result so far>}\n\`\`\`\nOtherwise preserve useful partial artifacts in your report and respond with:\n\`\`\`json\n{"action": "fail", "reason": "Could not complete task in ${task.maxSteps} steps"}\n\`\`\``,
      });

      const finalRoute = await this.applyVisionTiering(entry, 'smart');
      entry.contextBudget = await this.resolveContextBudget(finalRoute);
      await this.trimConversation(entry, entry.contextBudget);
      this.appendVocabularyReminder(entry);

      this.llmId = await this.cachedDepOrThrow('LLM', this.llmId);
      const llmResult = await this.request<LLMThinkResult>(
        request(this.id, this.llmId, 'complete', {
          messages: AgentAbject.forModel(task.llmMessages),
          onBehalfOf: this.registeredAgents.get(entry.agentId)?.name,
          goalId: entry.config.budgetGoalId ?? entry.goalId ?? entry.incomingGoalId, taskId: entry.state.id,
          ...(entry.private ? { private: true } : {}),
          // Thinking / action decisions run on 'smart' regardless of the observe
          // hint (fast-tier models drop the JSON action envelope under load,
          // producing prose that the parser can't accept), adjusted for vision
          // when the conversation carries images.
          ...(finalRoute.provider ? { provider: finalRoute.provider } : {}),
          options: {
            tier: finalRoute.tier,
            // No maxTokens override: the provider's per-tier sizing already
            // accounts for reasoning models (whose hidden thinking shares the
            // output cap). A fixed 16K cap starved code-emitting responses —
            // K3 spent ~19K tokens reasoning and the visible answer was cut.
            ...(finalRoute.model ? { model: finalRoute.model } : {}),
            cacheKey: entry.state.id,
            jsonMode: true,
          },
        }),
        60000,
      );

      task.execution = llmResult.execution;
      this.markConversationObserved(entry);
      this.recordTurnTelemetry(entry, llmResult.usage, llmResult.execution?.model);
      task.llmMessages.push({ role: 'assistant', content: llmResult.content });

      const parsed = this.parseAction(entry, llmResult.content);
      entry.pendingActions = undefined; // only a terminal matters here
      log.info(`[${agentName}] Forced final LLM response: ${parsed.action}`);

      const terminal = this.isTerminalAction(entry, parsed);
      if (terminal === 'success') {
        setPhase('done');
        log.info(`[${agentName}] Max steps reached — forced LLM call produced a result`);
        return;
      }
      if (terminal === 'error') {
        setPhase('error');
        return;
      }
      // LLM didn't produce a terminal action — fall through to salvage
    } catch (err) {
      log.warn(`[${agentName}] Forced final LLM call failed: ${err instanceof Error ? err.message : String(err)}`);
      // Fall through to salvage logic
    }

    // Fallback: salvage last successful action result
    if (task.lastResult?.success && task.lastResult.data != null && task.lastResult.data !== '') {
      task.result = task.lastResult.data;
      task.error = `Max steps (${task.maxSteps}) reached — incomplete; partial result preserved`;
      setPhase('error');
      log.info(`[${agentName}] Max steps reached — salvaging last successful result`);
    } else {
      setPhase('error');
      task.error = `Max steps (${task.maxSteps}) reached`;
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // Step Execution (direct or via JobManager)
  // ═══════════════════════════════════════════════════════════════════

  private async executeStep(
    entry: TaskEntry,
    description: string,
    jobCode: string,
    directFn: () => Promise<unknown>,
    jobContext?: Record<string, unknown>,
  ): Promise<AgentActionResult> {
    if (entry.state.phase === 'error' || entry.finished) return { success: false, error: entry.state.error ?? 'Task cancelled' };
    if (entry.config.directExecution) {
      try {
        const data = await directFn();
        // Same unwrap the job path performs: when the agent's callback
        // returned an AgentActionResult-shaped object, its success/error is
        // the real outcome. Reporting the enclosing call's success instead
        // labels a failed action "succeeded", which hides the failure from
        // the conversation, from oscillation detection, and from the
        // prediction ledger. The think step returns an AgentAction (no
        // boolean `success`), so it passes through untouched.
        const r = data as { success?: unknown; data?: unknown; error?: unknown; payload?: unknown; payloadMode?: unknown } | null;
        if (r && typeof r === 'object' && typeof r.success === 'boolean') {
          return {
            success: r.success,
            data: r.data,
            error: r.error === undefined ? undefined : String(r.error),
            ...(typeof r.payload === 'string' ? { payload: r.payload } : {}),
            ...(r.payloadMode === 'page' ? { payloadMode: 'page' as const } : {}),
          };
        }
        return { success: true, data };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    // Recover from error status if a previous handler threw
    if (this._status === 'error') {
      this.recover();
    }

    return this.submitJob(entry, description, jobCode, jobContext);
  }

  // ═══════════════════════════════════════════════════════════════════
  // Job Submission (with progress heartbeat)
  // ═══════════════════════════════════════════════════════════════════

  private async submitJob(
    entry: TaskEntry,
    description: string,
    code: string,
    jobContext?: Record<string, unknown>,
  ): Promise<AgentActionResult> {
    try {
      // The OTA loop's job code is a fixed dispatch wrapper (call → agentObserve
      // / _think / agentAct); it uses only `call`. Agents act through structured
      // JSON actions handled in TS, and reach the goal/scratchpad by messaging
      // GoalManager — they never author code that runs in this job scope. A goal
      // helper preamble used to be prepended here, but nothing referenced it, so
      // it has been removed. Goal access is documented in the system prompt as
      // GoalManager methods reached via the agent's normal actions.
      const fullCode = code;

      const jobMgrId = await this.cachedDepOrThrow('JobManager', this.jobManagerId);
      const submitMsg = request(this.id, jobMgrId, 'submitJob', {
        description, taskId: entry.state.id,
        ...(taskGrantIds.has(entry.state.id) ? { grantId: taskGrantIds.get(entry.state.id) } : {}),
        // The loop's own observe/think/act dispatch, not agent-authored code:
        // the action it carries was already held to a check step's rule here.
        runtimeStep: true,
        // JobManager keeps a private task's jobs out of its logs and listings.
        ...(entry.private ? { private: true } : {}),
        code: fullCode,
        context: { ...(jobContext ?? {}), taskId: entry.state.id },
        queue: `${entry.config.queueName ?? 'agent'}:${entry.state.id}`,
      });
      const jobResult = await this.request<JobResult>(submitMsg, entry.state.timeout);
      if (jobResult.status === 'completed') {
        // If the agent's callback returned an AgentActionResult-shaped object
        // (with its own success/error), unwrap it so the caller sees the real
        // success status rather than always getting success: true from the job.
        const r = jobResult.result as Record<string, unknown> | undefined;
        if (r && typeof r === 'object' && typeof r.success === 'boolean') {
          return {
            success: r.success as boolean,
            data: r.data ?? r.result,
            error: r.error as string | undefined,
            ...(typeof r.payload === 'string' ? { payload: r.payload } : {}),
            ...(r.payloadMode === 'page' ? { payloadMode: 'page' as const } : {}),
          };
        }
        return { success: true, data: jobResult.result };
      }
      return { success: false, error: jobResult.error ?? 'Job failed' };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // Runtime decisions (decision sites in the shared loop)
  // ═══════════════════════════════════════════════════════════════════
  //
  // A decision model judges the loop's recurring questions: did the result
  // bear out the prediction, is the agent progressing or looping, why did an
  // action fail, does a done result complete the task. Every judgment names
  // its site (src/core/decision-sites.ts), whose mode comes back with the
  // answer: advise adds a hint the model reads, act takes effect.
  // A null answer (site off, no model, failure) always leaves today's path.

  /** How long the next think waits for the previous step's judgments. */
  private static readonly JUDGMENT_WAIT_MS = 6000;

  /** Failure kinds that make sense for a single action (the rest describe whole tasks). */
  private static readonly ACTION_FAILURE_KINDS: readonly FailureKind[] = [
    'transient', 'bad_arguments', 'wrong_approach', 'missing_capability', 'permission_denied', 'external_blocked', 'target_bug',
  ];

  private static readonly LOOP_NUDGES: Record<string, string> = {
    same_failure_repeating: 'The same failure keeps returning, even with changed arguments. Change the approach, Ask the owner of the failing object, or fail with your findings.',
    same_success_no_new_info: 'Recent steps succeed but return nothing you did not already have. Act on what you know, or choose an observation that could change your mind.',
    alternating_approaches: 'You are switching back and forth between approaches without resolving the open question. Pick one, name what would prove it wrong, and test that.',
    blocked_external: 'Progress looks blocked on something outside your reach (a permission, resource, or person). Ask for it, or report the block.',
  };

  private static readonly THINK_TIER_QUESTIONS: Record<string, DecisionQuestion> = {
    next_step: {
      type: 'choice',
      instructions: instruction('From the agent\'s state, predict what its NEXT response must do.'),
      criteria: {
        routine: criterion('A mechanical follow-up whose choice is obvious from the state.', {
          notFor: 'A step right after a failure or a surprising result.',
          examples: ['Read the next chunk of a file already being read.', 'Report a result already gathered.'],
        }),
        reasoning: criterion('Diagnose a failure, plan, weigh ambiguous or conflicting evidence, or compose a final answer.', {
          examples: ['The last call failed in an unexpected way.'],
        }),
        authoring: criterion('Write or modify source code or other long structured content.'),
      },
    },
  };

  private agentNameOf(entry: TaskEntry): string {
    return this.registeredAgents.get(entry.agentId)?.name ?? 'agent';
  }

  private decisionScope(entry: TaskEntry): { goalId?: string; taskId: string; onBehalfOf: string; private?: boolean } {
    return { goalId: entry.config?.budgetGoalId ?? entry.goalId ?? entry.incomingGoalId, taskId: entry.state.id, onBehalfOf: this.agentNameOf(entry),
      // Every decision about a private task is itself private.
      ...(entry.private ? { private: true } : {}) };
  }

  /**
   * Did an agent reject the action's verb itself? Every agent's act handler
   * answers a verb it does not have with an error starting "Unknown action",
   * before running anything.
   */
  private static isUnknownActionError(error: string | undefined): boolean {
    return /^Unknown action\b/i.test((error ?? '').trim());
  }

  /** An action without its prose fields, long strings clipped: what a judge needs to see. */
  private static briefAction(action: AgentAction | undefined): Record<string, unknown> {
    if (!action) return {};
    const { reasoning: _r, expect: _e, patterns: _p, say: _s, ...rest } = action as Record<string, unknown>;
    try {
      return JSON.parse(JSON.stringify(rest, (_k, v) => (typeof v === 'string' && v.length > 300 ? `${v.slice(0, 300)}… [+${v.length - 300} chars]` : v)));
    } catch {
      return { action: action.action };
    }
  }

  private static clip(value: unknown, max: number): string {
    let text: string;
    try { text = typeof value === 'string' ? value : JSON.stringify(value) ?? ''; } catch { text = String(value); }
    return text.length > max ? `${text.slice(0, max)}… [+${text.length - max} chars]` : text;
  }

  /** The agent's recent acted steps, oldest first, as a judge reads them. */
  private static recentSteps(entry: TaskEntry, n = 8, resultChars = 300): Array<Record<string, unknown>> {
    return (entry.predictions ?? []).slice(-n).map(p => ({
      step: p.step, action: p.action, outcome: p.outcome,
      ...(p.expect ? { expect: p.expect.slice(0, AgentAbject.MAX_EXPECT_CHARS) } : {}),
      ...(p.actual ? { result: p.actual.slice(0, resultChars) } : {}),
    }));
  }

  /**
   * The openings of the larger results the agent read (held as payloads, so
   * a step's own result line shows only a handle). Without them a judge sees
   * "result held as res-3" and cannot tell a grounded report from a claim.
   */
  private static heldEvidence(entry: TaskEntry, n = 2, chars = 1500): Array<{ id: string; excerpt: string }> {
    return (entry.payloads ?? []).slice(-n).map(p => ({ id: p.id, excerpt: p.text.slice(0, chars) }));
  }

  /** Start the post-action judgments for the step just recorded; the next think collects them. */
  private startStepJudgment(entry: TaskEntry): void {
    const task = entry.state;
    const action = task.action, result = task.lastResult;
    if (!action || !result || (entry.config?.intermediateActions ?? []).includes(String(action.action))) return;
    const record = entry.predictions?.at(-1);
    const scope = this.decisionScope(entry);
    const taskSummary = AgentAbject.summarizeTask(task.task).slice(0, 600);
    const brief = AgentAbject.briefAction(action);
    const jobs: Array<Promise<string[]>> = [];

    const expect = typeof action.expect === 'string' ? action.expect.trim() : '';
    if (expect && record) {
      jobs.push(this.judgePrediction(entry, record, {
        task: taskSummary, action: brief, expect, expect_outcome: action.expectOutcome ?? null,
        outcome: result.success ? 'success' : 'failure',
        result: AgentAbject.clip({ data: result.data, error: result.error }, 3000),
      }, scope));
    }
    const recent = AgentAbject.recentSteps(entry, 10);
    if (recent.length >= 4) {
      jobs.push(this.judgeProgress(entry, {
        task: taskSummary, recent, steps_used: task.step + 1, max_steps: task.maxSteps,
        streak: task.failStreak ? { action: task.failStreak.signature.slice(0, 120), count: task.failStreak.count, error: task.failStreak.error.slice(0, 300) } : null,
      }, scope));
    }
    if (!result.success && this.failureJudgmentAffordable(entry)) {
      jobs.push(this.judgeFailure(entry, action, {
        task: taskSummary, action: brief,
        error: AgentAbject.clip(result.error ?? 'unknown error', 1500),
        partial: result.data !== undefined ? AgentAbject.clip(result.data, 800) : null,
        history: recent.filter(r => r.outcome === 'failure').slice(-3),
      }, scope));
    }
    if (jobs.length === 0) return;
    entry.pendingJudgment = Promise.all(jobs).then(lines => lines.flat()).catch(() => []);
  }

  /** Emulated failure judgments allowed per task, where each costs a chat-model call. */
  private static readonly MAX_EMULATED_FAILURE_JUDGMENTS = 4;

  /**
   * A decision model judges every failure; an emulated one (a chat-model
   * call apiece) judges only the first few of a task, where the guidance
   * matters most and the loop is not yet paying for a stuck run.
   */
  private failureJudgmentAffordable(entry: TaskEntry): boolean {
    if (this.tierCapsCache?.caps.decision?.native) return true;
    const spent = entry.emulatedFailureJudgments ?? 0;
    if (spent >= AgentAbject.MAX_EMULATED_FAILURE_JUDGMENTS) return false;
    entry.emulatedFailureJudgments = spent + 1;
    return true;
  }

  private async judgePrediction(entry: TaskEntry, record: PredictionRecord, state: Record<string, unknown>, scope: ReturnType<AgentAbject['decisionScope']>): Promise<string[]> {
    const outcome = await this.askDecision('agent.prediction', state, predictionQuestions(), scope);
    const verdict = choiceOf(outcome, 'prediction');
    if (!outcome || !verdict) return [];
    record.decisionVerdict = { verdict: verdict.choice, confidence: verdict.confidence, probabilities: verdict.probabilities, emulated: outcome.emulated };
    const p = verdict.probabilities[verdict.choice] ?? 0;
    log.info(`[decision:${outcome.mode}] ${scope.onBehalfOf} agent.prediction step ${record.step}: ${verdict.choice}@${p.toFixed(2)}`);
    if (p < 0.7) return [];
    if (verdict.choice === 'contradicted') {
      return [`Your prediction for step ${record.step} looks CONTRADICTED by its result (p=${p.toFixed(2)}). Say what you learned and adjust the plan before choosing the next action.`];
    }
    if (verdict.choice === 'partially_supported') {
      return [`Your prediction for step ${record.step} looks only partly borne out (p=${p.toFixed(2)}). Note which part held and which did not.`];
    }
    return [];
  }

  private async judgeProgress(entry: TaskEntry, state: Record<string, unknown>, scope: ReturnType<AgentAbject['decisionScope']>): Promise<string[]> {
    const task = entry.state;
    const lines: string[] = [];
    const outcome = await this.askDecision('agent.progress', state, progressQuestions(), scope);
    const loop = choiceOf(outcome, 'loop_state');
    const progress = scoreOf(outcome, 'progress');
    if (outcome && progress) {
      const level = topLevel(progress);
      entry.progressVerdict = { level, p: progress.probabilities[String(level)] ?? 0, step: task.step };
    }
    if (outcome) {
      log.info(`[decision:${outcome.mode}] ${scope.onBehalfOf} agent.progress: loop=${loop?.choice ?? '?'}@${loop ? (loop.probabilities[loop.choice] ?? 0).toFixed(2) : '?'} progress=${progress?.score ?? '?'}`);
      const nudged = (task.nudgedSignatures ??= []);
      const loopP = loop ? loop.probabilities[loop.choice] ?? 0 : 0;
      if (loop && loop.choice !== 'none' && loopP >= 0.7 && AgentAbject.LOOP_NUDGES[loop.choice] && !nudged.includes(`decision:${loop.choice}`)) {
        nudged.push(`decision:${loop.choice}`);
        lines.push(AgentAbject.LOOP_NUDGES[loop.choice]);
      }
      if (progress && topLevel(progress) === 0 && (progress.probabilities['0'] ?? 0) >= 0.6 && !nudged.includes('decision:regressing')) {
        nudged.push('decision:regressing');
        lines.push('Recent steps look to be undoing earlier work. Check what changed before continuing.');
      }
    }

    // A repeated identical failure: should the run end now, with a diagnosis,
    // rather than after the remaining nudges (site agent.stop)?
    if (task.failStreak && task.failStreak.count >= 4) {
      const stop = await this.askDecision('agent.stop', state, stopQuestions(), scope);
      const p = noulOf(stop, 'should_end_now');
      if (stop && p !== undefined) {
        if (stop.mode === 'act' && p >= 0.9) {
          entry.stopJudgment = `Stopped: \`${task.failStreak.signature.slice(0, 80)}\` failed ${task.failStreak.count} times in a row (${task.failStreak.error.slice(0, 200) || 'no error text'}), and a runtime check judged further attempts very unlikely to change the outcome (p=${p.toFixed(2)}).`;
        } else {
          log.info(`[decision:${stop.mode}] ${scope.onBehalfOf} agent.stop: should_end_now=${p.toFixed(2)} after ${task.failStreak.count} identical failures`);
        }
      }
    }
    return lines;
  }

  private async judgeFailure(entry: TaskEntry, action: AgentAction, state: Record<string, unknown>, scope: ReturnType<AgentAbject['decisionScope']>): Promise<string[]> {
    const outcome = await this.askDecision('agent.failure', state, failureQuestions(AgentAbject.ACTION_FAILURE_KINDS), scope);
    const kind = choiceOf(outcome, 'failure_kind');
    if (!outcome || !kind) return [];
    const p = kind.probabilities[kind.choice] ?? 0;
    const key = `retry:${JSON.stringify(AgentAbject.briefAction(action))}`;
    const nudged = (entry.state.nudgedSignatures ??= []);
    // "transient" means an unchanged retry would likely succeed: one answer decides the retry.
    if (kind.choice === 'transient' && p >= 0.85 && !nudged.includes(key)) {
      entry.retryCandidate = { action: structuredClone(action), key };
    }
    log.info(`[decision:${outcome.mode}] ${scope.onBehalfOf} agent.failure: ${kind.choice}@${p.toFixed(2)}`);
    if (p < 0.6) return [];
    return [`The last failure looks like ${kind.choice.replace(/_/g, ' ')} (p=${p.toFixed(2)}): ${FAILURE_GUIDANCE[kind.choice as FailureKind]}.`];
  }

  /**
   * Collect the previous step's judgments (bounded wait) into one hint
   * message, and apply the judgments promoted to act: a stop becomes the
   * agent's error terminal; a transient failure is retried once, unchanged,
   * with the retry visible in the transcript.
   */
  private async applyStepJudgment(entry: TaskEntry): Promise<AgentAction | undefined> {
    const pending = entry.pendingJudgment;
    entry.pendingJudgment = undefined;
    const late = entry.lateJudgment ?? [];
    entry.lateJudgment = undefined;
    let lines: string[] = [];
    if (pending) {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Only block up to JUDGMENT_WAIT_MS when failure classification, transient
      // retry, or fail-streak stop conditions apply; on routine successful steps,
      // consume already-settled / fast judgments opportunistically and let slower
      // verdicts arrive via entry.lateJudgment.
      const needsFullWait = entry.state.lastResult?.success === false || (entry.state.failStreak?.count ?? 0) >= 3;
      const waitMs = needsFullWait ? AgentAbject.JUDGMENT_WAIT_MS : 50;
      const timeout = new Promise<string[]>(resolve => { timer = setTimeout(() => resolve([]), waitMs); });
      try { lines = await Promise.race([pending.then(l => { settled = true; return l; }), timeout]); } finally { clearTimeout(timer); }
      // A slow (emulated) judgment still lands: it joins the following think.
      if (!settled) void pending.then(l => { if (l.length && !entry.finished) (entry.lateJudgment ??= []).push(...l); });
    }
    const all = [...late.map(l => `(about an earlier step) ${l}`), ...lines];
    if (all.length) {
      entry.state.llmMessages.push({ role: 'user', content: `[Runtime check]\n${all.map(l => `- ${l}`).join('\n')}` });
      log.info(`[${this.agentNameOf(entry)}] Runtime check before step ${entry.state.step + 1}: ${shown(all.map(l => l.slice(0, 140)).join(' | '), entry.private)}`);
    }

    if (entry.stopJudgment) {
      const reason = entry.stopJudgment;
      entry.stopJudgment = undefined;
      entry.state.stalledOut = true;
      log.warn(`[${this.agentNameOf(entry)}] ${shown(reason, entry.private)}`);
      const errorTerminal = Object.entries(entry.config.terminalActions).find(([, v]) => v.type === 'error')?.[0];
      if (errorTerminal) return { action: errorTerminal, reason, error: reason };
      entry.state.error = reason;
      return { action: '_reparse_abort', reasoning: reason };
    }

    const retry = entry.retryCandidate;
    entry.retryCandidate = undefined;
    if (retry && await this.decisionSiteMode('agent.transient-retry') === 'act') {
      (entry.state.nudgedSignatures ??= []).push(retry.key);
      entry.state.llmMessages.push({ role: 'user', content: '[Runtime retry] The last failure was judged transient, so the runtime is repeating the same action once, unchanged. Its result follows as usual.' });
      log.info(`[${this.agentNameOf(entry)}] Retrying ${String(retry.action.action)} once after a judged-transient failure`);
      return { ...retry.action, reasoning: 'Runtime retry after a transient failure' };
    }
    return undefined;
  }

  /**
   * The next think's tier. An agent's own hint wins; without one the step
   * defaults to smart, and a decision model may judge it routine enough for
   * balanced (site agent.tier; downgrade only, two routine verdicts in a row).
   */
  private async chooseThinkTier(entry: TaskEntry): Promise<'smart' | 'balanced' | 'code'> {
    const hinted = this.resolveThinkTier(entry.observeTier);
    if (entry.observeTier || entry.state.step === 0 || hinted !== 'smart') return hinted;
    if (await this.decisionSiteMode('agent.tier') === 'off') return hinted;
    const task = entry.state;
    const outcome = await this.askDecision('agent.tier', {
      agent: this.agentNameOf(entry),
      task: AgentAbject.summarizeTask(task.task).slice(0, 600),
      last_action: AgentAbject.briefAction(task.action),
      last_ok: task.lastResult?.success ?? null,
      last_error: task.lastResult?.success === false ? AgentAbject.clip(task.lastResult.error ?? '', 300) : null,
      repeated_failures: task.failStreak?.count ?? 0,
      latest_prediction: entry.predictions?.at(-1)?.decisionVerdict?.verdict ?? null,
      steps_used: task.step, max_steps: task.maxSteps,
      observation: (task.observation ?? '').slice(0, 1000),
    }, AgentAbject.THINK_TIER_QUESTIONS, this.decisionScope(entry));
    const pick = choiceOf(outcome, 'next_step');
    if (!outcome || !pick) return hinted;
    const routine = pick.choice === 'routine' && (pick.probabilities.routine ?? 0) >= 0.75;
    entry.routineStreak = routine ? (entry.routineStreak ?? 0) + 1 : 0;
    const downgrade = routine && entry.routineStreak >= 2;
    if (outcome.mode !== 'act') {
      if (downgrade) log.info(`[decision:${outcome.mode}] ${this.agentNameOf(entry)} agent.tier: would think on balanced (routine@${(pick.probabilities.routine ?? 0).toFixed(2)})`);
      return hinted;
    }
    return downgrade ? 'balanced' : hinted;
  }

  /**
   * Older screenshots ride along on every step once taken. When a decision
   * model judges the next step does not need to look at images, elide all but
   * the latest (site agent.vision, act).
   */
  private async maybeElideImages(entry: TaskEntry): Promise<void> {
    const messages = entry.state.llmMessages;
    const withImages = messages.filter(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image'));
    if (withImages.length < 2) return;
    if (await this.decisionSiteMode('agent.vision') === 'off') return;
    const task = entry.state;
    const outcome = await this.askDecision('agent.vision', {
      task: AgentAbject.summarizeTask(task.task).slice(0, 600),
      last_action: AgentAbject.briefAction(task.action),
      observation: (task.observation ?? '').slice(0, 1000),
      images_in_conversation: withImages.length,
    }, {
      needs_image: { type: 'noul', instructions: instruction('Does choosing the next action require looking at the earlier images in the conversation, rather than working from the text?', {
        notFor: 'The latest image, which is always kept.',
        examples: ['Yes: judging whether an earlier screenshot\'s layout was fixed. No: the next step reads a file.'],
      }) },
    }, this.decisionScope(entry));
    const p = noulOf(outcome, 'needs_image');
    if (!outcome || p === undefined || p >= 0.2) return;
    if (outcome.mode !== 'act') {
      log.info(`[decision:${outcome.mode}] ${this.agentNameOf(entry)} agent.vision: would elide ${withImages.length - 1} earlier image message(s) (needs_image=${p.toFixed(2)})`);
      return;
    }
    let elided = 0;
    for (const m of withImages.slice(0, -1)) {
      m.content = (m.content as ContentPart[]).map(part => {
        if (part.type !== 'image') return part;
        elided++;
        return { type: 'text', text: '[Earlier image omitted: the next step works from text; the latest image is kept.]' } as ContentPart;
      });
    }
    if (elided) log.info(`[${this.agentNameOf(entry)}] Elided ${elided} earlier image part(s) (needs_image=${p.toFixed(2)})`);
  }

  /** Whether a done result completes the task (site agent.completion); a rejection reason when acting. */
  private async completionJudgment(entry: TaskEntry): Promise<string | undefined> {
    if (await this.decisionSiteMode('agent.completion') === 'off') return undefined;
    const task = entry.state;
    const outcome = await this.askDecision('agent.completion', {
      task: AgentAbject.summarizeTask(task.task).slice(0, 1500),
      result: AgentAbject.clip(task.result, 3000),
      recent: AgentAbject.recentSteps(entry, 8, 900),
      evidence: AgentAbject.heldEvidence(entry),
      steps_used: task.step,
    }, completionQuestions(), this.decisionScope(entry));
    const status = choiceOf(outcome, 'completion_status');
    if (!outcome || !status) return undefined;
    const p = status.probabilities[status.choice] ?? 0;
    log.info(`[decision:${outcome.mode}] ${this.agentNameOf(entry)} agent.completion: ${status.choice}@${p.toFixed(2)}`);
    if (outcome.mode !== 'act' || p < 0.8) return undefined;
    if (status.choice === 'not_done') return `Runtime completion check: the result reads as intentions or plans rather than outcomes (p=${p.toFixed(2)}). Deliver the requested outcome, or fail with your findings`;
    if (status.choice === 'wrong_task') return `Runtime completion check: the result reads as an answer to a different request (p=${p.toFixed(2)}). Deliver what the task asked, or fail with your findings`;
    return undefined;
  }

  /**
   * The extension gate: the novelty heuristic, overridden by a recent,
   * confident progress verdict when site agent.final acts (a run that is
   * circling gets no extension; one clearly progressing does).
   */
  private async judgeExtension(entry: TaskEntry, heuristic: boolean, agentName: string): Promise<boolean> {
    const verdict = entry.progressVerdict;
    if (!verdict || verdict.step < entry.state.step - 3 || verdict.p < 0.7) return heuristic;
    const judged = verdict.level >= 3 ? true : verdict.level <= 2 ? false : heuristic;
    if (judged === heuristic) return heuristic;
    const mode = await this.decisionSiteMode('agent.final');
    log.info(`[decision:${mode}] ${agentName} extension: heuristic=${heuristic} judged=${judged} (progress level ${verdict.level}@${verdict.p.toFixed(2)})`);
    return mode === 'act' ? judged : heuristic;
  }

  /**
   * At the step limit, a decision model may settle the outcome without the
   * forced smart call (site agent.final, act): a confident fail ends with a
   * written reason and any salvaged partial; a confident done whose last
   * result is the deliverable completes with it. True when it settled.
   */
  private async finalDisposition(entry: TaskEntry, agentName: string, setPhase: (p: AgentPhase) => void): Promise<boolean> {
    if (await this.decisionSiteMode('agent.final') === 'off') return false;
    const task = entry.state;
    const outcome = await this.askDecision('agent.final', {
      task: AgentAbject.summarizeTask(task.task).slice(0, 1500),
      recent: AgentAbject.recentSteps(entry, 8, 600),
      evidence: AgentAbject.heldEvidence(entry),
      last_result: task.lastResult ? AgentAbject.clip({ success: task.lastResult.success, data: task.lastResult.data, error: task.lastResult.error }, 2000) : null,
      steps_used: task.step,
    }, finalDispositionQuestions(), this.decisionScope(entry));
    const disposition = choiceOf(outcome, 'final_disposition');
    if (!outcome || !disposition) return false;
    const p = disposition.probabilities[disposition.choice] ?? 0;
    log.info(`[decision:${outcome.mode}] ${agentName} agent.final: ${disposition.choice}@${p.toFixed(2)}`);
    if (outcome.mode !== 'act' || p < 0.8) return false;
    const last = task.lastResult;
    const salvageable = !!last?.success && last.data != null && last.data !== '';
    if (disposition.choice === 'fail_with_partial' || disposition.choice === 'fail_nothing') {
      if (disposition.choice === 'fail_with_partial' && salvageable) task.result = last!.data;
      task.error = `Could not complete the task in ${task.maxSteps} steps; a runtime check judged it ${disposition.choice === 'fail_with_partial' ? 'incomplete with useful partial work (preserved)' : 'incomplete with nothing usable'} (p=${p.toFixed(2)}).`;
      setPhase('error');
      return true;
    }
    if (disposition.choice === 'done_last_result_is_deliverable' && salvageable) {
      task.result = last!.data;
      setPhase('done');
      log.info(`[${agentName}] Max steps reached; the last result was judged the deliverable`);
      return true;
    }
    return false;
  }

  /**
   * Drop keyword-recalled knowledge a decision model judges irrelevant to
   * this task (site agent.knowledge). Recall ranks by shared words, so it
   * surfaces entries about other work; woven patterns are left alone, since
   * the weave already matched their contexts to the task and the reviewer
   * tracks what each application did. User-authored entries stay unless the
   * judgment is near-certain.
   */
  private async filterRecalledKnowledge<K extends { title: string; type: string; content: string; origin?: string; usefulCount?: number }, P>(
    entry: TaskEntry, relevant: K[], patterns: P[],
  ): Promise<{ relevant: K[]; patterns: P[] }> {
    if (relevant.length === 0) return { relevant, patterns };
    if (await this.decisionSiteMode('agent.knowledge') === 'off') return { relevant, patterns };
    const outcome = await this.askDecision('agent.knowledge', {
      agent: this.agentNameOf(entry),
      task: AgentAbject.summarizeTask(entry.state.task).slice(0, 1500),
      entries: relevant.map((e, i) => ({ i, title: e.title, type: e.type, origin: e.origin ?? 'agent', useful: e.usefulCount ?? 0, content: e.content.slice(0, 900) })),
    }, relevanceQuestions(relevant.length), this.decisionScope(entry));
    if (!outcome) return { relevant, patterns };
    const drop = new Set<number>();
    relevant.forEach((e, i) => {
      const s = scoreOf(outcome, `rel_${i}`);
      if (!s) return;
      const pIrrelevant = s.probabilities['0'] ?? 0;
      if (s.score < 0.5 && pIrrelevant >= (e.origin === 'user' ? 0.95 : 0.75)) drop.add(i);
    });
    log.info(`[decision:${outcome.mode}] ${this.agentNameOf(entry)} agent.knowledge: ${outcome.mode === 'act' && drop.size ? 'dropping' : 'judged irrelevant'} ${drop.size}/${relevant.length}${drop.size ? `: ${[...drop].map(i => relevant[i].title.slice(0, 40)).join(' | ')}` : ''}`);
    if (outcome.mode !== 'act' || drop.size === 0) return { relevant, patterns };
    return { relevant: relevant.filter((_, i) => !drop.has(i)), patterns };
  }

  /** A collaborator's reply to a delegation, classified; a reason to stop when it declined (site agent.delegation, act). */
  private async delegationJudgment(parent: TaskEntry, childTask: string, target: RegisteredAgent | undefined, agreement: unknown): Promise<string | undefined> {
    if (await this.decisionSiteMode('agent.delegation') === 'off') return undefined;
    const outcome = await this.askDecision('agent.delegation', {
      child_task: childTask.slice(0, 1500),
      collaborator: { name: target?.name, description: target?.description?.slice(0, 600) },
      agreement: AgentAbject.clip(agreement, 2000),
    }, delegationQuestions(), this.decisionScope(parent));
    const verdict = choiceOf(outcome, 'agreement');
    if (!outcome || !verdict) return undefined;
    const p = verdict.probabilities[verdict.choice] ?? 0;
    log.info(`[decision:${outcome.mode}] ${this.agentNameOf(parent)} agent.delegation to ${target?.name ?? '?'}: ${verdict.choice}@${p.toFixed(2)}`);
    if (outcome.mode !== 'act' || p < 0.8) return undefined;
    if (verdict.choice === 'decline_out_of_scope') return `${target?.name ?? 'The collaborator'} declined the child task as outside its role; choose another collaborator or do it yourself.`;
    if (verdict.choice === 'needs_clarification') return `${target?.name ?? 'The collaborator'} needs the child task clarified before it can execute; restate it with the missing details.`;
    return undefined;
  }

  // ═══════════════════════════════════════════════════════════════════
  // Think (LLM conversation management)
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Resolve the model tier for the thinking (JSON-action-decision) step from
   * the agent's last observe hint. The decision step never drops to 'fast':
   * haiku unreliably emits the action envelope under load, so the floor is
   * 'balanced'. An agent opts a routine state down to 'balanced' by returning
   * tier:'balanced' (or 'fast') from agentObserve; any other hint — including
   * none — keeps the default 'smart'. This is how per-state tiering reaches the
   * OTA loop: cheap mechanical/verification steps run on balanced, hard ones
   * (drafting code, diagnosing errors, planning) stay on smart.
   */
  private resolveThinkTier(hint?: string): 'smart' | 'balanced' | 'code' {
    if (hint === 'balanced' || hint === 'fast') return 'balanced';
    if (hint === 'code') return 'code';
    return 'smart';
  }

  // ── Vision-aware tiering ─────────────────────────────────────────────

  /** Cached per-tier capabilities from the LLM service. */
  private tierCapsCache?: { caps: TierCapabilities; at: number };
  /** LLM's getContextBudget answers, by what was asked. */
  private contextBudgets = new Map<string, { budget: { soft: number; hard: number; windowTokens?: number }; at: number }>();
  /** Cached LLM.negotiateOutput answers, keyed by LLM id + tier/provider/model. */
  private outputAgreements = new Map<string, { agreement: { selected?: string }; at: number }>();
  private llmEventSourceId?: string;
  private llmChangedHandlerRegistered = false;
  private static readonly TIER_CAPS_TTL_MS = 60_000;

  private invalidateLlmCaches(): void {
    this.outputAgreements.clear();
    this.contextBudgets.clear();
    this.tierCapsCache = undefined;
  }

  private async negotiateOutput(
    llmId: NonNullable<typeof this.llmId>,
    route: { tier: 'smart' | 'balanced' | 'code'; provider?: string; model?: string },
  ): Promise<{ selected?: string }> {
    if (this.llmEventSourceId !== llmId) {
      this.invalidateLlmCaches();
      this.llmEventSourceId = llmId;
      if (!this.llmChangedHandlerRegistered) {
        this.llmChangedHandlerRegistered = true;
        this.on('changed', (msg) => {
          const payload = msg.payload as { aspect?: string } | undefined;
          if (payload?.aspect === 'providersChanged' || payload?.aspect === 'settingsChanged') {
            this.invalidateLlmCaches();
          }
        });
      }
      void this.request(request(this.id, llmId, 'addDependent', {}), 2000).catch(() => {});
    }
    const key = `${llmId}|${route.tier}|${route.provider ?? ''}|${route.model ?? ''}`;
    const now = Date.now();
    const cached = this.outputAgreements.get(key);
    if (cached && now - cached.at < AgentAbject.TIER_CAPS_TTL_MS) {
      return cached.agreement;
    }
    const agreement = await this.request<{ selected?: string }>(
      request(this.id, llmId, 'negotiateOutput', { tier: route.tier, provider: route.provider, model: route.model }),
    );
    this.outputAgreements.set(key, { agreement, at: now });
    return agreement;
  }

  /**
   * Per-tier model capabilities from the LLM service, cached briefly so the
   * OTA loop doesn't add a bus round-trip to every step. Returns undefined
   * when the LLM service can't answer (agents then keep current behavior).
   */
  protected async tierCapabilities(): Promise<TierCapabilities | undefined> {
    const now = Date.now();
    if (this.tierCapsCache && now - this.tierCapsCache.at < AgentAbject.TIER_CAPS_TTL_MS) {
      return this.tierCapsCache.caps;
    }
    try {
      this.llmId = await this.cachedDepOrThrow('LLM', this.llmId);
      const caps = await this.request<TierCapabilities>(
        request(this.id, this.llmId!, 'describeTiers', {})
      );
      this.tierCapsCache = { caps, at: now };
      return caps;
    } catch {
      return this.tierCapsCache?.caps;
    }
  }

  private static conversationHasImages(messages: AgentMessage[]): boolean {
    return messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image'));
  }

  /** Replace image parts with a text note in place; returns how many were replaced. */
  private static stripImageParts(messages: AgentMessage[]): number {
    let replaced = 0;
    for (const m of messages) {
      if (typeof m.content === 'string') continue;
      m.content = m.content.map(part => {
        if (part.type !== 'image') return part;
        replaced++;
        return {
          type: 'text',
          text: '[Image omitted: the model configured for this step is text-only. Work from the text context; mention to the user that the current model cannot see images if the image was essential.]',
        } as ContentPart;
      });
    }
    return replaced;
  }

  /**
   * How to route a think step given what the conversation actually carries.
   * `tier` always rides along (it also sets the provider's effort/token
   * defaults); `provider`+`model` are set only when the step must run on the
   * configured vision-fallback model instead of the tier's own model.
   */
  private async applyVisionTiering(
    entry: TaskEntry,
    tier: 'smart' | 'balanced' | 'code',
  ): Promise<{ tier: 'smart' | 'balanced' | 'code'; provider?: string; model?: string }> {
    const messages = entry.state.llmMessages;
    if (!AgentAbject.conversationHasImages(messages)) return { tier };
    await this.maybeElideImages(entry);

    const caps = await this.tierCapabilities();
    if (!caps || caps[tier]?.vision !== false) return { tier };

    // The preferred tier is text-only: try another think tier first (a
    // text-only code tier hands image-bearing steps to smart).
    const other: 'smart' | 'balanced' = tier === 'balanced' ? 'smart' : tier === 'code' ? 'smart' : 'balanced';
    if (caps[other] && caps[other]!.vision !== false) {
      log.info(`Vision routing: '${tier}' model ${caps[tier]?.model} is text-only; thinking on '${other}' for this step`);
      return { tier: other };
    }

    // Then the configured vision fallback model
    const fb = caps.visionFallback;
    if (fb && fb.model && fb.vision !== false) {
      log.info(`Vision routing: no vision-capable think tier; using vision fallback ${fb.provider}/${fb.model} for this step`);
      return { tier, provider: fb.provider, model: fb.model };
    }

    // Nothing can see: strip the images so a text-only model doesn't reject the request
    const replaced = AgentAbject.stripImageParts(messages);
    if (replaced > 0) {
      log.warn(`Vision routing: no vision-capable think tier or fallback configured; replaced ${replaced} image part(s) with text notes`);
    }
    return { tier };
  }

  private async think(entry: TaskEntry): Promise<AgentAction> {
    const task = entry.state;

    if (entry.refreshKnowledgePrompt && task.llmMessages.length) {
      const history = task.llmMessages.filter(m => m.role !== 'system');
      const refreshed = await this.initializeConversation(entry);
      task.llmMessages = [...refreshed.filter(m => m.role === 'system'), ...history,
        { role: 'user', content: `Active knowledge scope is now ${entry.config.knowledgeScope}. Earlier project observations remain historical; use the refreshed project knowledge for current decisions.` }];
      entry.refreshKnowledgePrompt = false;
    }

    // Initialize conversation if empty
    if (task.llmMessages.length === 0) {
      task.llmMessages = await this.initializeConversation(entry);
      const systemBlocks = task.llmMessages
        .filter(m => m.role === 'system')
        .map((m, idx) => ({
          key: `system-${idx}`,
          stable: idx === 0,
          content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
        }));
      if (systemBlocks.length > 0) {
        this.traceArchiveFor(task)?.recordSystem({
          blocks: systemBlocks,
          ...(typeof task.task === 'string' ? { taskPrompt: task.task } : {}),
        });
      }
    }

    // Add observation
    this.addObservationToConversation(entry);

    // Add last action result
    this.addActionResultToConversation(entry);

    // The user's notes that arrived since the last step, read last
    this.addGoalNotesToConversation(entry);

    // Overlap tier selection with step judgment under a bounded timeout so two
    // independent decision waits do not stack serially before the next think().
    const tierFallback = this.resolveThinkTier(entry.observeTier);
    const tierPromise = this.chooseThinkTier(entry).catch(() => tierFallback);

    // Runtime checks on the step just taken (decision sites): hints the model
    // reads before choosing, or, where a site is promoted to act, a stop or
    // an unchanged retry after a transient failure.
    const judged = await this.applyStepJudgment(entry);
    if (judged) return judged;

    let tierTimer: ReturnType<typeof setTimeout> | undefined;
    const chosenTier = await Promise.race([
      tierPromise,
      new Promise<'smart' | 'balanced' | 'code'>(resolve => {
        tierTimer = setTimeout(() => resolve(tierFallback), 1500);
      }),
    ]).finally(() => { if (tierTimer !== undefined) clearTimeout(tierTimer); });

    // Vision-aware tiering runs before trim so a text-only path never
    // carries image bytes into compression either
    const route = await this.applyVisionTiering(entry, chosenTier);

    // Trim against the window of the model this step will actually run on,
    // which vision tiering may just have changed.
    const budget = await this.resolveContextBudget(route);
    entry.contextBudget = budget;
    await this.trimConversation(entry, budget);
    this.appendVocabularyReminder(entry);

    this.llmId = await this.cachedDepOrThrow('LLM', this.llmId);
    const outputAgreement = await this.negotiateOutput(this.llmId, route);
    // Build the request first: its message id is the correlation id the
    // chunk events come back with, which is how a chunk finds its own task.
    const streamRequest = request(this.id, this.llmId, 'stream', {
      messages: AgentAbject.forModel(task.llmMessages),
      // Thinking is the JSON-action-decision step. Tier comes from the
      // agent's per-state observe hint, floored at 'balanced' (never 'fast'
      // — haiku drops the action envelope under load), then adjusted for
      // vision when the conversation carries images (possibly routing to
      // the configured vision-fallback model via provider+model override).
      // Routine/verification states run on balanced; hard states (code
      // gen, error recovery, planning) stay on smart.
      ...(route.provider ? { provider: route.provider } : {}),
      options: {
        tier: route.tier,
        // No maxTokens override: the provider's per-tier sizing already
        // accounts for reasoning models (whose hidden thinking shares the
        // output cap). A fixed 16K cap starved code-emitting responses —
        // K3 spent ~19K tokens reasoning and the visible answer was cut.
        ...(route.model ? { model: route.model } : {}),
        cacheKey: entry.state.id,
        jsonMode: outputAgreement.selected === 'json_object',
      },
      // The ledger should name the agent whose work this is, not the
      // runtime that happens to run every agent's loop.
      onBehalfOf: this.registeredAgents.get(entry.agentId)?.name,
          goalId: entry.config.budgetGoalId ?? entry.goalId ?? entry.incomingGoalId, taskId: entry.state.id,
          // A private task's prompt and answer stay out of the ledger.
          ...(entry.private ? { private: true } : {}),
        });

    this.streamingEntries.set(streamRequest.header.messageId, entry);
    // What is being sent, so the provider's count can be pinned to it.
    const sent = { count: task.llmMessages.length, chars: conversationTextChars(task.llmMessages) };
    let llmResult: LLMThinkResult;
    try {
      llmResult = await this.request<LLMThinkResult>(streamRequest, 120000);
      task.execution = llmResult.execution;
      this.markConversationObserved(entry);
      this.anchorContext(entry, sent, llmResult.usage);
      this.recordTurnTelemetry(entry, llmResult.usage, llmResult.execution?.model);
      entry.compactionBreaker?.recordTurnSuccess();
    } catch (err) {
      const fault = classifyProviderFault(err);
      const effectiveFault = fault !== 'other'
        ? fault
        : (isContextOverflowError(err) ? 'context_overflow' : 'other');
      if (effectiveFault === 'context_overflow') {
        // The budget estimate was wrong for this model — characters are only a
        // proxy for tokens. Losing the step here would end the task on an error
        // the harness can fix, so compact hard and try once more.
        llmResult = await this.recoverFromOverflow(entry, streamRequest, budget, err);
      } else if (effectiveFault === 'image_rejection') {
        llmResult = await this.recoverFromImageRejection(entry, streamRequest, err);
      } else if (effectiveFault === 'role_order') {
        llmResult = await this.recoverFromRoleOrderFault(entry, streamRequest, route, err);
      } else {
        throw err;
      }
    } finally {
      this.streamingEntries.delete(streamRequest.header.messageId);
    }

    const agentName = this.registeredAgents.get(entry.agentId)?.name ?? 'Unknown';

    // Empty / whitespace-only LLM responses are NOT a parse failure — the
    // service returned nothing to parse. Treat as a transient issue: do not
    // pollute llmMessages with an empty assistant turn (Anthropic dislikes
    // it), and retry with the same prompt (no correction injected, since
    // there's nothing for the LLM to correct).
    const trimmedContent = (llmResult.content ?? '').trim();
    if (trimmedContent.length === 0) {
      entry.emptyResponses = (entry.emptyResponses ?? 0) + 1;
      log.warn(
        `[${agentName}] Step ${task.step + 1} — LLM returned empty content ` +
          `(attempt ${entry.emptyResponses}/${AgentAbject.MAX_EMPTY_RESPONSES}). ` +
          `Likely a transient provider issue or an unhandled content-block type.`,
      );
      if (entry.emptyResponses <= AgentAbject.MAX_EMPTY_RESPONSES) {
        return { action: '_reparse', reasoning: `LLM returned empty content (attempt ${entry.emptyResponses}/${AgentAbject.MAX_EMPTY_RESPONSES}); retrying without correction` };
      }
      const errorTerminal = Object.entries(entry.config.terminalActions).find(([, v]) => v.type === 'error')?.[0];
      const reason = `LLM returned empty content ${entry.emptyResponses} times in a row; aborting. This is usually a provider-side issue (rate limit, content moderation, or an unhandled streaming block type) — check the LLM provider logs.`;
      if (errorTerminal) return { action: errorTerminal, reason, error: reason };
      entry.state.error = reason;
      return { action: '_reparse_abort', reasoning: reason };
    }

    // Reset empty-response counter on a non-empty turn.
    entry.emptyResponses = 0;

    // Add assistant response
    task.llmMessages.push({ role: 'assistant', content: llmResult.content });
    this.traceArchiveFor(task)?.recordAssistant({
      step: AgentAbject.traceStep(task.step),
      content: llmResult.content ?? '',
      ...(llmResult.usage || llmResult.execution?.model ? {
        usage: {
          ...(llmResult.usage?.inputTokens !== undefined ? { inputTokens: llmResult.usage.inputTokens } : {}),
          ...(llmResult.usage?.outputTokens !== undefined ? { outputTokens: llmResult.usage.outputTokens } : {}),
          ...(llmResult.execution?.model ? { model: llmResult.execution.model } : {}),
        },
      } : {}),
    });

    // 'max_tokens'/'length' means the provider cut the response off
    // mid-generation, so even a parseable action carries incomplete content.
    // A MISSING stop reason on a substantial response is the same failure in
    // disguise: the stream died without a finish frame (upstream drop, cap
    // hit without a length frame). Treating it as complete let truncated
    // draft_source responses fall through to the unparseable path and burn
    // parse retries instead of the truncation re-emit.
    const noFinishFrame = llmResult.stopReason === undefined || llmResult.stopReason === 'unknown';
    const streamTruncated =
      llmResult.stopReason === 'max_tokens' ||
      llmResult.stopReason === 'length' ||
      (noFinishFrame && trimmedContent.length >= AgentAbject.TRUNCATION_SUSPECT_MIN_CHARS);
    if (streamTruncated && noFinishFrame) {
      log.warn(`[${agentName}] Step ${task.step + 1} — stream ended without a finish frame after ${trimmedContent.length} chars; treating as truncated`);
    }
    const parsed = this.parseAction(entry, llmResult.content, streamTruncated);
    log.info(`[${agentName}] Step ${task.step + 1} — LLM action: ${parsed.action}${parsed.reasoning ? ' (' + shown(parsed.reasoning.slice(0, 60), entry.private) + ')' : ''}`);
    return parsed;
  }


  // ═══════════════════════════════════════════════════════════════════
  // Goal Context
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Build a text summary of goal + task progress for injection into the LLM context.
   * Returns empty string if no goal or no tasks.
   */
  private async buildGoalProgressContext(goalId: string, dispatchTupleId?: string, entry?: TaskEntry): Promise<string> {
    if (!this.goalManagerId) return '';
    try {
      const tasks = await this.request<Array<{ id: string; fields: Record<string, unknown> }>>(
        request(this.id, this.goalManagerId, 'getTasksForGoal', { goalId }),
        5000,
      );
      const goal = await this.request<{
        title?: string; description?: string; status?: string;
        scratchpad?: Record<string, unknown>; scratchpadIndex?: string[]; scratchpadKeyCount?: number; omitted?: string[]; conversationContext?: unknown;
        notes?: Array<{ note: string; at: number }>;
      } | null>(
        request(this.id, this.goalManagerId, 'getGoalBriefing', { goalId, keys: tasks?.find(t => t.id === dispatchTupleId)?.fields.consumes ?? [] }),
        5000,
      );
      // The goal in the user's words, for the knowledge recall that follows.
      if (entry && goal) entry.goalRecallText = [goal.title, goal.description].filter(Boolean).join('\n').slice(0, 1500);
      // The briefing shows every note so far, so the step reminders carry
      // them from the first step and the mid-task delivery skips them.
      const notes = goal?.notes ?? [];
      if (entry && notes.length > 0) {
        const known = entry.goalNotes ?? [];
        entry.goalNotes = [...notes, ...known.filter(k => !notes.some(n => n.at === k.at && n.note === k.note))];
        entry.goalNotesShown = notes.length;
      }

      if (!tasks) return '';

      // Identify the current task (the one this agent is working on) and its contract,
      // if the caller passed a dispatchTupleId. The contract lets us focus the rendered
      // scratchpad on just the keys this task will consume, and tells the agent which
      // keys it is expected to produce.
      const currentTask = dispatchTupleId ? tasks.find(t => t.id === dispatchTupleId) : undefined;
      const currentProduces = (currentTask?.fields.produces as Array<{ key: string; description: string }> | undefined) ?? [];
      const currentConsumes = (currentTask?.fields.consumes as string[] | undefined) ?? [];

      const lines: string[] = [];
      for (const t of tasks) {
        const status = t.fields.status as string ?? 'unknown';
        const desc = (t.fields.description as string ?? '').slice(0, 200);
        const icon = status === 'done' ? '\u2713' : status === 'permanently_failed' ? '\u2717' : '\u25CB';
        let line = `  ${icon} [${status}] ${desc}`;
        // Skip the inline result dump for prior tasks that declared produces: those
        // findings live in the scratchpad and are surfaced there (either via the
        // consumed-keys block or via the auto-mirror path tasks/<id>/result).
        const taskProduces = (t.fields.produces as Array<{ key: string; description: string }> | undefined) ?? [];
        if (status === 'done' && t.fields.result && taskProduces.length === 0) {
          line += ` -- Result: ${JSON.stringify(t.fields.result).slice(0, 2000) + ' [Full result: GoalManager.getTasksForGoal]'}`;
        } else if (status === 'done' && taskProduces.length > 0) {
          line += ` -- Wrote scratchpad keys: ${taskProduces.map(p => p.key).join(', ')}`;
        }
        if (status === 'permanently_failed' && t.fields.error) {
          line += ` -- Error: ${String(t.fields.error).slice(0, 2000)}`;
        }
        lines.push(line);
      }

      // These blocks are pinned for every turn. Bound the recoverable history
      // before it can crowd out code and tool results. Intent, live notes and
      // the task's own contract stay intact.
      const soft = entry?.contextBudget?.soft ?? conversationBudget(null).soft;
      const section = Math.max(AgentAbject.MIN_BRIEFING_SECTION_CHARS, Math.floor(soft * AgentAbject.BRIEFING_SECTION_SHARE));
      let ctx = `\n\n## Goal Progress\nGoal: "${goal?.title ?? goalId}"`;
      if (goal?.conversationContext) {
        const conversation = JSON.stringify(goal.conversationContext);
        const brief = goal.conversationContext as {
          recentMessages?: Array<{ id: string; role: string; content: string; sourceGoalId?: string }>;
          sourceGoalIds?: string[];
        };
        const shown = conversation.length <= section ? conversation : JSON.stringify({
          recentExcerpts: brief.recentMessages?.slice(-AgentAbject.BRIEFING_RECENT_MESSAGES).map(m => ({
            id: m.id, role: m.role, sourceGoalId: m.sourceGoalId, excerpt: m.content.slice(0, AgentAbject.BRIEFING_MESSAGE_CHARS),
          })),
          sourceGoalIds: brief.sourceGoalIds?.slice(-AgentAbject.BRIEFING_LINKED_GOALS),
          readMore: 'Use read_context for the full historical index and read_context with messageId or sourceGoalId for details.',
        });
        ctx += `\n\n## Originating Conversation\n${shown}\nRead full referenced data before acting on a prior selection. Context remains available even when your task consumes other scratchpad keys.`;
      }
      // The user's intent (goal description) — without this, the agent only
      // sees the short title and its individual task description, missing the
      // surrounding context of WHY the work is being done. Adding the
      // description here lets the agent reason about its task in light of
      // the larger goal (and reject scope creep, replan if its task is
      // misaligned, etc.).
      if (goal?.description && goal.description.trim() && goal.description.trim() !== (goal.title ?? '').trim()) {
        ctx += `\nUser's intent:\n${goal.description}`;
      }
      const history = lines.join('\n');
      if (history.length <= section) {
        ctx += `\nTasks:\n${history}`;
      } else {
        const recent = lines.slice(-AgentAbject.BRIEFING_RECENT_TASKS);
        const excerptChars = Math.floor(section / recent.length);
        ctx += `\nRecent tasks (excerpts of ${tasks.length}, full outcomes via GoalManager.getTasksForGoal):\n`
          + recent.map(line => line.slice(0, excerptChars)).join('\n');
      }
      ctx += `\n\nUse this progress to guide your actions. If tasks have failed, consider whether to retry with a different approach (replan) or work with partial results.`;
      if (notes.length > 0) {
        ctx += `\n\n## The User's Notes on This Goal\nThe user sent these while the goal was running, oldest first. They are newer than the plan, so where one differs from your task description, follow the note and say in your result what you did differently because of it.\n${notes.map(n => `- "${n.note}"`).join('\n')}`;
      }

      // Current task's contract: what it must write, what it will read.
      if (currentProduces.length > 0 || currentConsumes.length > 0) {
        ctx += `\n\n## Your Task's Contract`;
        if (currentProduces.length > 0) {
          ctx += `\n\nThis task is expected to write the following scratchpad keys before reporting done. Write each one with GoalManager's writeGoalData method, invoked through your normal action — \`call("GoalManager", "writeGoalData", {goalId, key, value})\` — NOT a top-level \`writeGoalData\` action verb. Keep the \`done\` result as a short human-readable summary; downstream tasks will read the structured data from the scratchpad.`;
          for (const p of currentProduces) {
            ctx += `\n- **${p.key}**: ${p.description}`;
          }
        }
        if (currentConsumes.length > 0) {
          ctx += `\n\nThis task consumes the following scratchpad keys written by earlier tasks. Their current values are shown in the Shared Goal Data block below.`;
          for (const k of currentConsumes) {
            ctx += `\n- **${k}**`;
          }
        }
      }

      // Always keep the values requested by this task. Other scratchpad data
      // can be retrieved by key if it would take up too much of every turn.
      const scratchpad = goal?.scratchpad;
      if (scratchpad && Object.keys(scratchpad).length > 0) {
        if (currentConsumes.length > 0) {
          const consumed: Record<string, unknown> = {};
          for (const k of currentConsumes) {
            if (k in scratchpad) consumed[k] = scratchpad[k];
          }
          const missing = currentConsumes.filter(k => !(k in scratchpad));
          if (Object.keys(consumed).length > 0) {
            ctx += `\n\n## Shared Goal Data (consumed keys)\nValues at the scratchpad keys this task consumes.\n\`\`\`json\n${JSON.stringify(consumed)}\n\`\`\``;
          }
          if (missing.length > 0) {
            ctx += `\n\nConsumed keys not included in this briefing (retrieve before treating as missing): ${missing.join(', ')}. Earlier tasks should have produced these; if they are missing, the auto-mirror at tasks/<taskId>/result may hold the raw completion output as a fallback.`;
          }
        } else {
          const shared = JSON.stringify(scratchpad);
          ctx += shared.length <= section ? `\n\n## Shared Goal Data (scratchpad)\n\`\`\`json\n${shared}\n\`\`\``
            : '\nShared values available through GoalManager.readGoalData({goalId,key}).';
        }
      }

      const keys = [...new Set([...Object.keys(scratchpad ?? {}), ...(goal?.omitted ?? []), ...(goal?.scratchpadIndex ?? [])])];
      if (keys.length) {
        const visible = keys.join(', ').length <= section ? keys : keys.filter(k => !/^(learning|tasks)\//.test(k) && k !== 'resources');
        let index = '';
        for (const key of visible) {
          const item = index ? ', ' + key : key;
          if (index.length + item.length > section) break;
          index += item;
        }
        ctx += `\nScratchpad index (${goal?.scratchpadKeyCount ?? keys.length} keys, selected names): ${index}. List all via GoalManager.getGoal and read values with GoalManager.readGoalData({goalId,key}).`;
      }
      if (goal?.omitted?.length && currentConsumes.length) ctx += `\nValues omitted from this briefing: ${goal.omitted.join(', ')}. Retrieve consumed values before relying on them.`;
      return ctx;
    } catch {
      return '';
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // Conversation Management
  // ═══════════════════════════════════════════════════════════════════

  private async recordKnowledgeSelection(entry: TaskEntry, selected: { id: string; title?: string; content?: string; knowledgeRef?: string }, complete = false): Promise<void> {
    const receipt = { id: selected.id, title: selected.title ?? '', content: selected.content?.slice(0, 4000), knowledgeRef: selected.knowledgeRef, source: 'relevant' as const };
    (entry.injectedKnowledge ??= []).push(receipt);
    if (entry.private) return; // Read, never recorded: nothing of a private task is learned.
    if (this.registeredAgents.get(entry.agentId)?.name === 'TaskReviewer') await this.request(request(this.id, entry.agentId, 'recordKnowledgeSelection', { taskId: entry.state.id, selection: { ...receipt, complete } }));
  }

  private async initializeConversation(entry: TaskEntry): Promise<AgentMessage[]> {
    const messages: AgentMessage[] = [];
    if (entry.config.knowledgeScope) entry.knowledgeScopes = [...new Set([...(entry.knowledgeScopes ?? []), entry.config.knowledgeScope])];

    // Blocks accumulate in reading order and are partitioned at the end:
    // stable first as one cacheable prefix, volatile after the breakpoint.
    // Adding a block is where the stable/volatile judgment gets made, so keep
    // the classification next to the content it describes.
    const blocks: PromptBlock[] = [];
    const add = (key: string, content: string | undefined, stable: boolean): void => {
      if (content) blocks.push({ key, content, stable });
    };

    add('agent', entry.systemPrompt, true);
    add('conversation-context', `\n\n## Conversation references\nEvery goal task can use read_context through the runtime. No direct storage access is needed.\n{"action":"read_context"} returns the originating conversation and linked result index.\n{"action":"read_context","messageId":"<message ID>"} reads a full earlier message.\n{"action":"read_context","sourceGoalId":"<linked goal ID>"} reads its result and available data keys.\n{"action":"read_context","sourceGoalId":"<linked goal ID>","key":"<data key>"} reads the full structured value and retains it in this goal's scratchpad with its source. Use those values to resolve follow-ups such as "use those"; do not replace a prior selection by searching again. If the reference is unavailable or ambiguous, report that instead of guessing. For mechanical processing, call GoalManager.readGoalContext({goalId,sourceGoalId,key}) through the bus.`, true);
    add('continuation', `\n\n## Continue from accepted work
When the user approves earlier work ("make these commits", "apply that plan", "use those"), retrieve the referenced result and any needed scratchpad values, then perform the remaining work. Preserve the accepted decisions, selection, grouping, wording, and constraints. Do not repeat discovery or planning merely because this is a new goal or agent. A complete value already in your context need not be fetched again.

Check only the current facts that could invalidate the intended action. Reuse unchanged findings; inspect changed inputs and fill missing details at the smallest useful scope. Prior reasoning is reusable, but a claim about current state needs applicable evidence. If the accepted choice is ambiguous or unavailable, say exactly what is missing; do not silently substitute a new selection. Approval of one proposal does not authorize unrelated work.

When producing work likely to be continued later, save its execution details with GoalManager.writeGoalData through the bus, using a descriptive scratchpad key. Include the decisions, exact item identities or artifact contents/references, relevant observed input state, verification evidence and its scope, and unresolved details. Keep this proportional to the task; no fixed schema is required. Return a complete user-facing result and name the scratchpad key for follow-up. Store needed content durably rather than relying only on expiring output handles. This is goal data, not long-term knowledge.`, true);
    // Chatty models narrate their plan as prose instead of emitting the action
    // envelope; each such turn costs a reparse round-trip. Give every agent
    // one clear place to put the narration.
    add('response-format', '\n\n## Response Format\nPut each action in a ```json block. Use one action unless your agent instructions allow batching independent actions in separate blocks. Narration belongs inside the action\'s "reasoning" field, where it is read and kept.\n\nGive each action a `"say"` field too: a few everyday words telling the person what this step does, the way you would tell a friend who does not program ("Looking up Saturday\'s forecast", "Saving your new preset"). It is what they see while you work, so name the thing being done for them rather than the method or object you call.\n\nA terminal action still needs its own content field filled in: "reasoning" says why you are finishing, and the result field says what you are delivering. When the action asks the user something, that field carries the question itself, phrased for them to answer.\n\nThe block must be valid JSON, which matters most when a field carries prose. Write line breaks inside a string as `\\n`, never as a real line break: a string broken across lines is invalid JSON, and your answer has to be re-sent. Markdown is welcome inside that string — headings, bullets, bold — as long as every newline in it is escaped.\n\n```json\n{ "action": "done", "text": "### Result\\n\\n- **Low tide:** 11:26 AM\\n- **Weather:** clear" }\n```', true);
    // Every agent gets this, so the envelope stays one shape across the system
    // and no agent has to redeclare the field in its own action table.
    add('large-payloads', `\n\n## Large results

When an observation or a result is too big to sit in the conversation, you get a handle instead of the text: its size, its shape, and its first couple of thousand characters. **Nothing is discarded** — the whole thing is held, and you decide what to read.

\`\`\`json
{ "action": "read_chunk", "id": "obs-3", "grep": "temperature" }
{ "action": "read_chunk", "id": "obs-3", "outline": true }
{ "action": "read_chunk", "id": "obs-3", "offset": 2000, "length": 30000 }
\`\`\`

**When the question is about ALL of it, use code, not the reader.** Filtering records by a field, counting them, extracting every match, reshaping a list: that is one \`submit_job\` over the payload, and it costs one step however many records there are. Reading the same data back a chunk at a time costs a step per chunk and runs out of budget before it finishes. Inside job code a held payload arrives by message:

\`\`\`json
{ "action": "submit_job", "description": "list yesterday's senders",
  "code": "const raw = await call(payloadHost, 'readPayload', { taskId, id: 'res-1' });\\nconst rows = JSON.parse(raw);\\nreturn rows.filter(r => r.date.startsWith('2026-08-10')).map(r => r.from);" }
\`\`\`

\`payloadHost\`, \`taskId\` and \`payloadIds\` are already in scope there. Keep what you return small — the filtered answer, not the data you filtered.

**The reader is for locating and inspecting**, when you want a specific thing rather than all of them: \`grep\` to jump to it, \`outline\` to see the structure when you are unsure what to search for, \`offset\`/\`length\` to read a region in order. A grep that reports further matches it did not show is telling you the question was an all-of-them question; switch to code rather than paging on.

The preview often answers the question on its own — when it does, just act.`, true);
    add('prediction', '\n\n## Prediction\nEvery action carries an `"expect"` field: one line naming the observable outcome you expect, written before the action runs. Comparing what you expected with what happened is how this system learns, so predict routine steps too. State what you actually believe will happen, in terms the result can contradict ("the list comes back with the three saved items", "the window shows the chart"). The expectation comes from what you know: your own understanding, the knowledge and patterns in this prompt, and what earlier steps showed.\n\nBeside `expect`, say how sure you are: `"confidence": "sure" | "likely" | "guess"`. Sure means a miss would surprise you; likely means it probably holds; guess means it could go either way. Honest confidence is what makes a miss informative: a sure expectation that misses marks exactly the belief that needs correcting.\n\nThe real result comes back beside your expectation. Your next action carries your reading of it as one more field, `"lastPrediction": {"verdict": "held" | "missed" | "unclear", "learned": "one line"}`, in the same JSON object as its `action` and `expect`: your honest reading of the previous expectation against that result, and on a miss, what you now believe instead. One action, one object, for example `{"action": "<your next action>", "expect": "<what it will show>", "confidence": "likely", "basis": [{"id": "K2", "why": "<what the entry told you>"}], "lastPrediction": {"verdict": "held", "learned": "<one line>"}}` (basis only when an entry shown here is what the expectation rests on). Operation success alone does not make a free-text prediction hold, and an expected rejection can. Optionally add `"expectOutcome": "success" | "failure"` for the operation outcome itself.\n\nKnowledge shown in this prompt carries a short label, `K1`, `K2`, ... for entries and `P1`, `P2`, ... for patterns. When an expectation rests on an entry, cite it by its label in the same action: `"basis": [{"id": "K2", "why": "what it told you"}]`, for example `{"action": "...", "expect": "the call lists the three saved items", "confidence": "sure", "basis": [{"id": "K2", "why": "it says saved items are listed newest first"}]}`. A citation is how a wrong entry gets corrected: when a cited expectation misses, the reviewer fixes the entry that misled you; an uncited miss can only be put down to your own judgment, and the entry stays as it was. When you apply a pattern, declare it by its label: `"patterns": [{"id": "P1", "why": "how its Therefore shapes this action"}]`; seeing a pattern is different from using it. The runtime tracks versions, so leave revision numbers out. Predictions, your readings of them and their citations are kept for Scrum replanning and retrospective learning. Use replan to explain material discoveries and ask relevant collaborators what should change.', true);

    // Per-task addendum from the caller (task hints, the browsing goal): the
    // reason `systemPrompt` can stay identical across an agent's tasks.
    add('task-prompt', entry.taskPrompt, false);
    if (entry.private) {
      add('private', '\n\n## Private conversation\nThis task belongs to a private conversation. Existing knowledge is yours to read; nothing from this task is saved, so leave remember out and carry what matters in your result.', false);
    }
    if (entry.readOnly) {
      add('check-step', '\n\n## Check step\nThis task is a read-only check step: the plan staged it to test a belief before the goal acts on it. Read, list, look and ask as the check needs, and leave everything as you found it. Finish with your done action, and say plainly whether the belief held, with the evidence you read.', false);
    }
    if (entry.responseSchema) {
      add('response-schema', `\n\n## Response Schema\nWhen you complete the task, the "result" field of your terminal action MUST be a JSON object (not a string) conforming to this schema:\n\`\`\`json\n${JSON.stringify(entry.responseSchema, null, 2)}\n\`\`\`\nIMPORTANT: The "result" value must be a structured JSON object, NOT a string. Include all required fields. Use exact property names from the schema.`, false);
    }

    // Inject goal + task progress and scratchpad into context
    if (entry.goalId && this.goalManagerId) {
      add('goal-progress', await this.buildGoalProgressContext(entry.goalId, entry.dispatchTupleId, entry), false);
    }

    // Inject relevant knowledge from KnowledgeBase in three passes:
    //   1. Durable user-profile facts (PROFILE_TAG), always included regardless
    //      of the task wording, so stable knowledge about the user (home
    //      location, name, preferences) is present even when the task shares no
    //      keywords with it — keyword recall alone would rank it out of the top
    //      results and the agent would re-ask for something it already knows.
    //   2. The top entries whose text matches this task.
    //   3. Woven patterns: pattern-language entries whose contexts match the
    //      task, plus the patterns they link to.
    // A profile fact that also matches the query is not repeated, and pattern
    // entries surface only through the weave (never as plain knowledge lines,
    // which would truncate their bodies).
    try {
      const knowledgeBaseId = await this.discoverDep('KnowledgeBase');
      if (knowledgeBaseId) {
        type KEntry = { id: string; title: string; type: string; content: string; archived?: boolean; origin?: string; usefulCount?: number; updatedAt?: number; knowledgeRef?: string; patternRef?: string; pattern?: { learning?: { revision?: number } }; counterexamples?: Array<{ verdict: string; evidence: string }>; evidence?: EntryEvidence };
        // Recall in the user's words as well as the task's: a goal's own text
        // and the caller's conversation context join the task text, so a
        // follow-up question or a planner's paraphrase still finds what the
        // knowledge base holds about the subject.
        const recallQuery = [entry.recallContext, entry.goalRecallText, entry.state.task].filter(Boolean).join('\n').slice(0, 3000);
        // A private task reads knowledge without a trace: no access counters, no query in the log.
        const track = entry.private ? { track: false } : {};
        const [profileAll, matched, tagList, woven] = await Promise.all([
          // Worth order inside the KnowledgeBase, before the limit: what the
          // user wrote first, then what reviewers found useful, then recency.
          this.request<KEntry[] | null>(
            request(this.id, knowledgeBaseId, 'recall', { tags: [PROFILE_TAG], limit: 50, order: 'worth', scope: entry.config.knowledgeScope, ...track }),
            5000,
          ).catch(() => null),
          this.request<KEntry[] | null>(
            request(this.id, knowledgeBaseId, 'recall', { query: recallQuery, limit: 5, scope: entry.config.knowledgeScope, ...track }),
            5000,
          ).catch(() => null),
          this.request<Array<{ tag: string; count: number }> | null>(
            request(this.id, knowledgeBaseId, 'listTags', { limit: 20, ...track }),
            5000,
          ).catch(() => null),
          this.request<{ patterns?: Array<KEntry & { via?: string }> } | null>(
            request(this.id, knowledgeBaseId, 'weave', { query: recallQuery, limit: 3, scope: entry.config.knowledgeScope, ...track }),
            5000,
          ).catch(() => null),
        ]);
        if (tagList && tagList.length > 0) {
          entry.knownTagsLine = tagList.map(t => `${t.tag} (${t.count})`).join(', ');
        }

        // The profile block is bounded by a char budget, not a raw count,
        // and selection is by worth rather than recency: user-authored
        // facts always make the cut, then reviewer-confirmed-useful ones,
        // then the freshest. Otherwise agents that over-tag 'profile'
        // (project trivia included) crowd the user's actual identity facts
        // out of every future prompt.
        const ranked = [...(profileAll ?? [])].sort((a, b) => {
          const aUser = a.origin === 'user' ? 1 : 0;
          const bUser = b.origin === 'user' ? 1 : 0;
          if (aUser !== bUser) return bUser - aUser;
          const useful = (b.usefulCount ?? 0) - (a.usefulCount ?? 0);
          if (useful !== 0) return useful;
          return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
        });
        // Each shown entry carries a short label (K1, K2, ...; patterns P1,
        // ...) to cite it by, its id for messages that need one, and how its
        // claim has fared when predictions rested on it.
        const tag = (e: KEntry, kind: 'K' | 'P', type?: string): string => {
          const note = evidenceNote(e.evidence);
          return `[${this.knowledgeLabel(entry, e.id, kind)}] (${type ? `${type}; ` : ''}id=${e.id}${note ? `; ${note}` : ''})`;
        };
        const profileLine = (e: KEntry, label: string): string =>
          `- **${e.title}** ${label}: ${sanitizeInjectedFact(e.content.slice(0, AgentAbject.PROFILE_ENTRY_CHAR_CAP))}\n`;
        const profile: KEntry[] = [];
        let budget = AgentAbject.PROFILE_BLOCK_CHAR_BUDGET;
        for (const e of ranked) {
          // Measured with a placeholder so entries that do not fit take no label.
          const line = profileLine(e, `[K00] (id=${e.id}${evidenceNote(e.evidence) ? `; ${evidenceNote(e.evidence)}` : ''})`);
          if (line.length > budget) break;
          budget -= line.length;
          profile.push(e);
        }

        if (profile.length > 0) {
          let block = '\n\n## About the User\nDurable facts about the user. Apply them without asking the user to repeat them.\n';
          for (const e of profile) {
            block += profileLine(e, tag(e, 'K'));
          }
          const omitted = (profileAll?.length ?? 0) - profile.length;
          if (omitted > 0) {
            block += `(${omitted} more profile fact${omitted === 1 ? '' : 's'} exist — recall with tags: ["${PROFILE_TAG}"] when you need the full set.)\n`;
          }
          add('profile', block, false);
        }

        let patterns = (woven?.patterns ?? []).filter(e => e.id);
        // Patterns the plan assigned to this task join the woven ones, marked
        // with the planner's reason; the plan's choice stands over keyword match.
        const assigned = (await Promise.all((entry.assignedPatterns ?? []).map(async a => {
          const found = patterns.find(e => e.id === a.id) ?? await this.request<(KEntry & { via?: string }) | null>(
            request(this.id, knowledgeBaseId, 'get', { id: a.id, ...track }), 5000).catch(() => null);
          return found?.type === 'pattern' && !found.archived ? { ...found, via: `assigned by the plan: ${a.why}` } : undefined;
        }))).filter((e): e is KEntry & { via: string } => !!e);
        const patternIds = new Set([...patterns, ...assigned].map(e => e.id));

        const profileTitles = new Set((profile ?? []).map(e => e.title));
        let relevant = (matched ?? [])
          .filter(e => !profileTitles.has(e.title) && e.type !== 'pattern' && !patternIds.has(e.id));
        // Keyword recall ranks by words, not by use to this task: a decision
        // model may drop entries it judges irrelevant (site agent.knowledge).
        ({ relevant, patterns } = await this.filterRecalledKnowledge(entry, relevant, patterns));
        patterns = [...assigned, ...patterns.filter(e => !assigned.some(a => a.id === e.id))];
        if (relevant.length > 0) {
          let kb = '\n\n## Relevant Knowledge\nHistorical claims from previous agents follow. For mutable facts such as scripts, branches, or current capabilities, consult the owning Abject and prefer current observations. Where an entry says which object or agent handles a kind of work, read it as a record of what happened once, not as a rule: capabilities move as skills and tools are installed, and the agent that wrote the note is often the one it names. Decide that question from the live roster and by asking. Use remember(title, content, type, tags) to save new insights.\n';
          for (const e of relevant) {
            kb += `- **${e.title}** ${tag(e, 'K', e.type)}: ${sanitizeInjectedFact(e.content.slice(0, 2000))}\n`;
          }
          add('knowledge', kb, false);
        }

        if (patterns.length > 0) {
          // Keep assigned guidance and the strongest matches in a crowded
          // prompt. A pointer can be recalled by id, but is not evidence that
          // the agent has seen or applied the corresponding pattern.
          const limit = (entry.contextBudget?.soft ?? conversationBudget(null).soft) * AgentAbject.PATTERN_WINDOW_SHARE;
          const chars = patterns.reduce((n, p) => n + Math.min(p.content.length, AgentAbject.PATTERN_ENTRY_CHAR_CAP), 0);
          if (chars > limit) {
            const priority = classifyPatternPriority(patterns.map(p => ({
              id: p.id, title: p.title, content: p.content,
              source: assigned.some(a => a.id === p.id) ? 'assigned' : 'matched',
              via: p.via === 'matched' ? undefined : p.via,
            })), 'lean', { maxFullMatched: AgentAbject.FULL_MATCHES_WHEN_CROWDED });
            const pointers = patterns.filter((_, i) => priority[i].mode === 'pointer');
            patterns = patterns.filter((_, i) => priority[i].mode === 'full');
            if (pointers.length) add('pattern-index', '\n\n## More patterns (recall by id before using)\n'
              + pointers.map(e => `- ${sanitizeInjectedFact(e.title)} (id=${e.id})`).join('\n'), false);
          }
        }
        if (patterns.length > 0) {
          let block = '\n\n## Patterns\nThis workspace\'s generative pattern language (Alexander/Coplien-style): proven shapes for how work here gets done. Each pattern\'s Context section says when it applies, its Forces say what goes wrong naively, and its Therefore resolves them; patterns marked "linked-from" arrived through the Links of a matched pattern, and patterns marked "assigned by the plan" are the ones the goal\'s plan chose for this task. Apply the patterns whose context holds for this task, and declare each one on the actions it shapes.\n';
          for (const e of patterns) {
            const via = e.via && e.via !== 'matched' ? ` (${e.via})` : '';
            block += `\n### PATTERN: ${e.title}${via} ${tag(e, 'P')}\n${sanitizeInjectedFact(e.content.slice(0, AgentAbject.PATTERN_ENTRY_CHAR_CAP))}\n`;
            // Recent uses where following it did not help: weigh them before applying it.
            if (e.counterexamples?.length) block += `Recent counterexamples: ${e.counterexamples.map(c => `${c.verdict}: ${sanitizeInjectedFact(c.evidence.slice(0, 200))}`).join(' | ')}\n`;
          }
          add('patterns', block, false);
        }

        // Preserve the claims actually shown, separately from any later KB
        // revision. Retrieval alone is neither application nor usefulness.
        entry.patternSelections ??= {};
        for (const e of [...profile, ...patterns]) if (e.patternRef) entry.patternSelections[e.id] = e.patternRef;
        entry.injectedKnowledge = [
          ...profile.map(e => ({ id: e.id, title: e.title, source: 'profile' as const, knowledgeRef: e.knowledgeRef, content: sanitizeInjectedFact(e.content.slice(0, AgentAbject.PROFILE_ENTRY_CHAR_CAP)) })),
          ...relevant.map(e => ({ id: e.id, title: e.title, source: 'relevant' as const, knowledgeRef: e.knowledgeRef, content: sanitizeInjectedFact(e.content.slice(0, 2000)) })),
          ...patterns.map(e => ({ id: e.id, title: e.title, source: 'pattern' as const, knowledgeRef: e.knowledgeRef, content: sanitizeInjectedFact(e.content.slice(0, AgentAbject.PATTERN_ENTRY_CHAR_CAP)) })),
        ].filter(e => e.id);
      }
    } catch { /* best effort */ }

    // Pointers into the workspace's maps: titles of a few pages that share
    // several words with the task, never their bodies. The maps stay a level
    // down; the agent reads a page when it needs one.
    try {
      const documentMapId = await this.discoverDep('DocumentMap');
      if (documentMapId) {
        const query = [entry.goalRecallText, entry.state.task].filter(Boolean).join('\n').slice(0, 1000);
        const hits = await this.request<Array<{ map: string; title: string }>>(
          request(this.id, documentMapId, 'search', { query, limit: AgentAbject.MAP_POINTER_LIMIT, minTerms: 2, exact: true }), 3000).catch(() => []);
        if (hits.length > 0) {
          add('map-pointers', `\n\n## Maps\nPages in this workspace's maps (cited wikis over document collections and projects) that share words with this task. Read one with recall {"map": "<map>", "page": "<title>"} before relying on it; each page cites the sources it summarizes.\n${hits.map(h => `- ${h.map}: ${h.title}`).join('\n')}\n`, false);
        }
      }
    } catch { /* best effort */ }

    // Always-present primer on the system every agent operates in: the
    // message-passing model, the ask protocol, and the observe-think-act loop
    // that drives them. Injected once here so every agent shares one baseline
    // instead of each prompt re-deriving (or omitting) it; per-agent prompts
    // add only their own specifics on top.
    add('system-primer', `\n\n## How this system works
Everything here is an Abject: an autonomous object with a manifest (its declared methods and events), a mailbox, and message handlers. Abjects never call each other directly; they communicate only by passing messages, find each other through the Registry, and coordinate by subscribing to each other's change events. Nothing is a local library or an imported function: every read, write, or action is a message to some Abject, addressed by its durable registered name (or its AbjectId). You act through the actions in your vocabulary below, and the system turns each one into the right messages for you, so you never hand-write raw envelopes; \`submit_job\` additionally hands you \`ask\`/\`call\`/\`dep\`/\`find\` to message objects directly for mechanical multi-step work.

An Abject's capabilities are live, not a fixed list: the way to know what an object can do right now is to ask it (the ask protocol), and it answers from its current, real capabilities, which shift as skills, tools, and connections come and go. Prefer asking over assuming from a name or a remembered fact. Other parts of the system may ask you the same way; answer from what you can genuinely do this moment, and decline plainly when a request falls outside your role.

**When the question is WHICH object, ask the Registry.** It holds every registered object's description and methods and answers in natural language — "which object can do X?", "who handles Y?", "does anything provide Z?" — reading across the whole catalog at once. That is the first move for any find-me-the-right-object question, ahead of matching on names yourself.

A name lookup answers a different question: it resolves a handle you already know. It matches the name an object registered under, so it cannot see what an object gained afterwards — an installed skill, a connected tool, a capability that arrived at runtime. A name that fails to resolve therefore means "nothing is registered under that spelling", never "this system cannot do that". Treat a miss as a reason to ask, and establish that something is genuinely unavailable only from a real attempt that really failed.

**The Registry knows this system, not the world.** It can say which object handles a subject; it knows nothing about the state of anything outside — a tool on the host, a remote service, a mailbox, a device. So when your task is about something's real-world state, the answer comes from doing the thing, not from looking the thing up: run the tool and read what it reports. Searching the catalog for a name matching the subject answers "is this a registered object", which is almost never what was asked, and a thorough investigation of the wrong question still ends in the wrong answer. When your own capabilities already cover the task — a skill you have, an action in your vocabulary — use them first and reach for discovery only for what they do not cover.

You run inside an observe-think-act loop: each turn you observe the current state, then think and emit exactly ONE action as JSON, and the system carries it out and returns the result to your next observation. You keep looping until you emit a terminal action that ends the task. The rest of this prompt tells you which actions you have and when to use each.

## Object identity
Every Abject has two kinds of handle:
- Its **registered name** (e.g. "GraphViewer") and its **typeId** are DURABLE — they persist across restarts and always point at the live object.
- Its **AbjectId** (a UUID like \`adac6cc1-...\`) is EPHEMERAL — objects are re-spawned with a fresh AbjectId every time they are restored on restart, so a UUID copied from an earlier goal, scratchpad, or saved memory is usually stale and resolves to nothing.

Reference objects by their registered name wherever possible — name-based calls and lookups always reach the live object. When you write a goal, hand off a target, or save a fact about an object, use its name (and typeId if you have one), not its UUID.`, true);

    add('private-refusals', `\n\n${PRIVATE_REFUSAL_GUIDANCE}`, true);

    // Always-present guidance on memory tools
    add('memory-tools', `\n\n## Memory Tools

Memory carries what this work learned into later, unrelated tasks, which start knowing nothing of this one. A note is a prediction: writing it says a later task will need it and can rely on it without checking again. So keep what a later task could not get back by looking: what you tested and found to hold, what surprised you, what the person told you, how something behaves that its own description leaves out. What the world will tell a later task directly (current state, which agent or object handles a kind of work, what an object can do right now) is better asked of the world then, because it moves after the note is written; refer to objects by their registered names.

**remember** action (persistent across all goals and restarts):
\`\`\`json
{ "action": "remember", "title": "short summary", "content": "detailed knowledge", "type": "fact", "tags": ["tag1", "tag2"] }
\`\`\`
Types: 'learned' (lessons from outcomes), 'fact' (discovered facts), 'insight' (analysis), 'reference' (pointers)
Write each note as what holds and what it rests on: the claim, the observation behind it, and the trap it avoids, so a later reader can tell when it no longer applies. A rule you tested earns its place this way. A route that merely worked once is better left for the next task to work out again from what is true, since a confident note about one path becomes the path every later task takes.
The "profile" tag is for who the user is: name, location, role, preferences, accounts they use. Profile entries ride in every future prompt, so keep it to identity; facts about their projects, writings and interests go under topical tags, where recall finds them when they matter.
Problems of the moment (an error, a connection that failed, a workaround in progress) belong in the goal scratchpad, where this goal's work is kept.
When an entry with a track record already holds your title with a different claim, your note is kept beside it as a competing claim, and the reviewer weighs the two against what the work showed.
Remember when something is clearly worth keeping, and judge the rest yourself. After remembering, you will be prompted to continue with the task.

**recall** action (look things up mid-task, available alongside your other actions):
\`\`\`json
{ "action": "recall", "query": "keywords to search" }
\`\`\`
Maps: \`{ "action": "recall", "map": "*", "query": "keywords" }\` searches the workspace's maps (cited wikis over document collections and projects), \`{ "action": "recall", "map": "<map>", "page": "<title>" }\` reads a page with its links, and \`{ "action": "recall", "map": "<map>" }\` lists a map's pages.
Variants: \`{ "action": "recall", "pattern": "ExactName|other" }\` for exact identifiers, \`{ "action": "recall", "id": "<entry id>" }\` to fetch one full entry, \`{ "action": "recall", "tags": ["profile"] }\` to list by tag. Keyword results are compact previews (id, title, snippet); refine your terms when results are thin, then fetch the full entries you will actually use by id. Recall when a task resembles previous work, when you are unsure of user preferences or conventions, and before re-deriving anything the system may already know.`, true);

    if (entry.knownTagsLine) {
      // Own separator: this used to hang off the end of the memory-tools
      // block, and the partition now stands it on its own.
      add('known-tags', `\n\nTags currently in use (with entry counts) — reuse these when remembering, and filter by them when recalling: ${entry.knownTagsLine}`, false);
    }

    // Asking the person is the runtime's own verb for every agent that does
    // not declare an ask of its own (the planner's pauses the goal instead).
    if (!entry.config.terminalActions.ask_user) {
      add('ask-user', `\n\n## Asking the person (ask_user)

**ask_user** action (built-in, available alongside your other actions):
\`\`\`json
{ "action": "ask_user", "question": "one clear question", "choices": ["optional short answer", "another"], "expect": "the person answers with ..." }
\`\`\`
The question goes to the person and their answer comes back as this step's result. When the likely answers are few and short, list them as choices (two to four, a few words each) so the person can tap one; leave choices out otherwise, and they can always type anything. Ask when the request leaves open a choice that changes the outcome, and before an action that acts for the person outside this system and is hard to undo (sending, posting, accepting, buying, deleting): name the action and what it will touch, then go ahead on their answer. Ask one question at a time and say what you will do under each likely answer. When nobody answers, the result says so: take the reading the request most plainly supports and say which, or stop and report what is unclear. When the person cancels the question, the result says that too: they chose not to answer it, so carry on without it or finish and say what is still needed.`, true);
    }

    // Guidance on the built-in submit_job verb. Safe to state for every
    // agent because the verb is handled by the runtime itself (like
    // `remember`), not by the agent's own action switch.
    add('submit-job', `\n\n## Mechanical pipelines (submit_job)

**submit_job** action (built-in, available alongside your other actions):
\`\`\`json
{ "action": "submit_job", "description": "what it does", "code": "<javascript>" }
\`\`\`
The code runs in a sandboxed job. Inside it you have \`call(id, method, payload)\` to message any object, \`dep(name)\` (resolve an object by name, throws if missing), \`find(name)\` (resolve or null), and \`ask(question)\` — which puts a natural-language question to the Registry and answers from the whole catalog, or \`ask(nameOrId, question)\` to put it to one object. Inside the job's \`code\`, \`ask\`, \`call\`, \`dep\`, and \`find\` are JavaScript functions you invoke from the script, separate from the JSON actions you emit as your response. \`return\` a value and it comes back as this single action's result.

**Every one of them is async — \`await\` all four, every time.** Without the await you hold a Promise, and a Promise is always truthy, so \`if (!obj)\` never fires and the missing-object branch you wrote is skipped:

\`\`\`js
const obj = await find('GoalManager');          // await, always
if (!obj) return await ask('which object tracks goals?');
const goals = await call(obj, 'listGoals', {});  // an id, not a Promise
return goals.length;
\`\`\`

\`\`\`js
// Wrong: find() without await. found is a Promise, so the guard is dead
// code and call() receives a Promise instead of an id.
const found = find('GoalManager');
if (!found) { /* never runs */ }
\`\`\`

Use it when your next chunk of work is a mechanical multi-step sequence with no judgment needed between steps: fetch N items, transform each, aggregate; poll-then-collect; bulk reads. One job costs one step, however many calls it makes, where doing the same through individual actions costs a step each. Example:
\`\`\`json
{ "action": "submit_job", "description": "summarize open goals", "code": "const gm = await dep('GoalManager'); const goals = await call(gm, 'listGoals', {}); return goals.filter(g => g.status === 'active').map(g => g.title);" }
\`\`\`
Keep the return value small — aggregate or summarize inside the job instead of returning raw bulk data (results are truncated past 20k chars). Use your regular actions when each step's outcome should change what you do next; use one job when it wouldn't. Your own domain actions (browsing, shell, drafting) stay as actions — the job sandbox has no browser, no shell, and no filesystem, only object messaging.

Limits: a stretch of job code may run 10 s without pausing, so split a long computation into pieces with \`await new Promise(r => setTimeout(r, 0))\` between them; a job that goes a day without an answered call or a \`progress()\` is stopped; values passed to and from \`call\` are copies (JSON and Uint8Array).

Object names in job code must be EXACT registered object names as they appear in your context (goals, scratchpad, registry listings) — a skill, service, or server name is not an object name. When unsure a name exists, use \`find(name)\` and handle null instead of \`dep(name)\`, which fails the whole job. Anything you reach through a dedicated action of yours (like a tool-call action) has no object of that name on the bus; keep using your action for it.

**Start from \`ask\` when you do not already know the object's name.** \`ask("which object can do X?")\` reads the Registry's whole catalog and names the right one; \`find\` and \`dep\` then resolve that name. Going the other way — guessing a name, then reading what a miss means — answers a question you did not intend: \`find\` matches only the spelling an object registered under, so it cannot see a skill, tool, or connection that object picked up afterwards. A null from \`find\`, or an empty filter over a catalog listing, is a fact about that spelling and nothing more. Never conclude from one that the system lacks a capability; ask, or run the real attempt and let it fail for a real reason.`, true);

    if (entry.goalId) {
      add('goal-context', `

## Goal context
This task belongs to a goal whose id is \`${entry.goalId}\` — you never need to look it up, scan \`listGoals\`, or guess a goalId; use this one. GoalManager owns the goal and a scratchpad shared by every agent working on it. You reach GoalManager the same way you reach any object: through your normal action vocabulary (for most agents that is a \`call\` action targeting "GoalManager"; some agents also expose a dedicated scratchpad action). These are GoalManager METHODS — invoke them through your actions, they are not free-standing functions you call directly. Each takes the goalId above:
- \`getGoal({goalId})\` / \`getTasksForGoal({goalId, status})\` -- read the goal and its tasks
- \`updateProgress({goalId, message, phase})\` -- report progress
- \`writeGoalData({goalId, key, value})\` / \`readGoalData({goalId, key})\` -- the shared scratchpad

**Goal scratchpad** (shared with the other agents on this goal): write intermediate findings, specs, and errors here so collaborators can read them, and fulfill each of your task's declared \`produces\` keys by writing it to the scratchpad (\`writeGoalData\`). Read \`consumes\` data the same way (\`readGoalData\`). Prefer the scratchpad over \`remember\` for anything tied to the current task.

**Finishing your work:** end your loop with your terminal \`done\` (or \`fail\`) action describing what YOUR task accomplished. That is the whole report — the system records your task's outcome from it. Deciding whether the overall GOAL is then complete, needs more tasks, or has failed belongs to the scrum process, which reviews each round's outcomes and scratchpad and chooses to add tasks, complete, or fail the goal. So focus on your task and report it cleanly. (Calling GoalManager's \`completeGoal\` / \`failGoal\` / \`addTask\` yourself is only for the separate case where you own a goal end-to-end with no scrum running it; reserve them for that.)`, false);
    }

    // Partition. The stable half is byte-identical across this agent's tasks,
    // so it is sent as its own system message carrying the cache breakpoint;
    // the volatile half follows as a second system message, outside the
    // cached span. Providers without explicit breakpoints see two system
    // messages in the same order and simply get a longer identical prefix.
    const stable = blocks.filter(b => b.stable).map(b => b.content).join('');
    const volatile = blocks.filter(b => !b.stable).map(b => b.content).join('');
    entry.promptBlockKeys = blocks.map(b => `${b.key}${b.stable ? '' : '*'}`);

    if (stable) messages.push({ role: 'system', content: stable, cacheBreakpoint: true });
    if (volatile) messages.push({ role: 'system', content: volatile });
    entry.systemMessageCount = messages.length;

    // The cacheable prefix only earns its breakpoint above the provider's
    // minimum (4096 tokens on Anthropic today, roughly 16k chars); below it
    // the breakpoint is ignored and the prompt is re-read in full every task.
    // Logging both halves makes that visible per agent instead of leaving it
    // to be inferred from a bill.
    const agentName = this.registeredAgents.get(entry.agentId)?.name ?? 'unknown';
    log.info(
      `[${agentName}] prompt: ${stable.length} stable + ${volatile.length} volatile chars ` +
      `(~${Math.round(stable.length / 4)} cacheable tokens) [${blocks.map(b => `${b.key}:${b.content.length}`).join(' ')}]`,
    );

    if (entry.initialMessages && entry.initialMessages.length > 0) {
      messages.push(...entry.initialMessages);
    } else {
      messages.push({ role: 'user', content: `Task: ${entry.state.task}` });
    }

    return messages;
  }

  private addObservationToConversation(entry: TaskEntry): void {
    const task = entry.state;

    // Skip observation on step 0 if configured (context is already in initialMessages)
    if (task.step === 0 && entry.config.skipFirstObservation) return;

    if (!task.observation) return;

    const urgency = stepUrgency(task, stepProgress(task).progressing);
    // The observation is the last thing the model reads before it decides,
    // and the task statement sits far above it. Restating the task here keeps
    // the goal in the model's recency window on every step, and framing the
    // first step explicitly stops a model from reading an empty "no previous
    // result" as "no task was given".
    const taskLine = `Task: ${AgentAbject.summarizeTask(task.task)}${AgentAbject.goalNotesLine(entry)}`;
    const firstStep = task.step === 0
      ? '\nThis is the first step of this attempt. Reuse retained conversation, handoffs and evidence before choosing what remains to do.'
      : '';
    const retained = [...new Set([...(entry.payloads ?? []).map(p => p.id), ...Object.keys(entry.archivedPayloads ?? {})])];
    const stepLine = `[Step ${task.step + 1}/${task.maxSteps}]`;
    const header = `${stepLine}${urgency}\n${taskLine}${firstStep}`
      + (retained.length ? `\nRetained evidence (read_chunk or readPayload through the bus): ${retained.join(', ')}` : '');
    this.shortenEarlierObservations(entry);
    const stepObservation = { stepLine, headerChars: header.length + 1, current: entry.observationCurrent === true };

    // If agent provided llmContent (e.g. screenshot), use it directly
    if (entry.lastObservationLlmContent) {
      // Prepend step info to the first text part, and hold that text back if
      // the producer declared it bulk. This branch carried no cap at all, so
      // a huge page snapshot rode into the prompt whole purely because a
      // screenshot came with it.
      const content = entry.lastObservationLlmContent.map((part, i) => {
        if (i === 0 && part.type === 'text') {
          const body = entry.observationChunkable && part.text.length > this.payloadHandleThreshold(entry)
            ? this.renderPayloadHandle(
                this.storePayload(entry, part.text, 'observation'), part.text, 'observation')
            : part.text;
          return { ...part, text: `${header}\n${body}` };
        }
        return part;
      });
      task.llmMessages.push({
        role: 'user',
        content,
        stepObservation,
      });
      this.traceArchiveFor(task)?.recordObservation({
        step: AgentAbject.traceStep(task.step),
        content: task.observation ?? '',
        phase: 'observe',
      });
      entry.lastObservationLlmContent = undefined;
      return;
    }

    // An observation the producer declared as BULK (a scraped page, a fetched
    // body) is held whole and replaced by a handle rather than clipped: the
    // agent is told how big it is, sees its shape and its head, and reads the
    // rest on its own terms with read_chunk. Everything else — above all a
    // composed briefing, which is long precisely because the agent needs all
    // of it — is delivered as it always was, with truncateText as backstop.
    const observation = entry.observationChunkable
      && task.observation.length > this.payloadHandleThreshold(entry)
      ? this.renderPayloadHandle(
          this.storePayload(entry, task.observation, 'observation'),
          task.observation,
          'observation',
        )
      : truncateText(task.observation, this.observationLimit(entry));

    task.llmMessages.push({
      role: 'user',
      content: `${header}\n${observation}`,
      stepObservation,
    });
    this.traceArchiveFor(task)?.recordObservation({
      step: AgentAbject.traceStep(task.step),
      content: `${header}\n${task.observation}`,
      phase: 'observe',
    });
  }

  /**
   * Cut earlier steps' observations back once a newer one is on its way.
   * Their header (task line, notes, retained evidence) is restated in the
   * newest one, so an older copy keeps only its step line and body; a
   * `current` observation reported only the state as of its step, so its
   * body goes too. Each message is shortened once, the step after it was
   * sent, so the cached prompt prefix before it is untouched.
   */
  private shortenEarlierObservations(entry: TaskEntry): void {
    for (const message of entry.state.llmMessages) {
      const mark = message.stepObservation;
      if (!mark) continue;
      delete message.stepObservation;
      if (mark.current) {
        message.content = `${mark.stepLine} (state as of this step; a later step reports it again)`;
        continue;
      }
      if (typeof message.content === 'string') {
        if (message.content.length >= mark.headerChars) message.content = `${mark.stepLine}\n${message.content.slice(mark.headerChars)}`;
        continue;
      }
      const [first, ...rest] = message.content;
      if (first?.type === 'text' && first.text.length >= mark.headerChars) {
        message.content = [{ ...first, text: `${mark.stepLine}\n${first.text.slice(mark.headerChars)}` }, ...rest];
      }
    }
  }

  /**
   * Notes the user sent on the goal since the last step, as one message the
   * model reads just before it decides. Once shown, the step reminders keep
   * them beside the task line, where trimming the conversation cannot drop
   * them.
   */
  private addGoalNotesToConversation(entry: TaskEntry): void {
    const notes = entry.goalNotes ?? [];
    const fresh = notes.slice(entry.goalNotesShown ?? 0);
    if (fresh.length === 0) return;
    entry.goalNotesShown = notes.length;
    entry.state.llmMessages.push({
      role: 'user',
      content: `[Note from the user]\nThe user sent ${fresh.length === 1 ? 'a note' : 'notes'} about this goal while you were working:\n`
        + fresh.map(n => `"${n.note}"`).join('\n')
        + '\nThis is newer than your task description. Where it changes what your task should do, follow it, and say in your result what you did differently because of it. '
        + 'If it means your task should not go on as planned, replan and say why. If it turns your task into work you are not built for, finish now with fail and say what the note asks for, so the planner hands it to an agent that does that work. '
        + 'If it concerns another part of the goal, carry on with yours. It needs no reply.',
    });
  }

  /** The user's notes already shown, for the per-step task line. */
  private static goalNotesLine(entry: TaskEntry): string {
    const shown = (entry.goalNotes ?? []).slice(0, entry.goalNotesShown ?? 0);
    if (shown.length === 0) return '';
    const quoted = shown.slice(-AgentAbject.NOTE_REMINDERS)
      .map(n => `"${AgentAbject.summarizeTask(n.note)}"`).join(' ');
    return `\nThe user's notes on this goal, newest last (they win where they differ from the task): ${quoted}`;
  }
  private static readonly NOTE_REMINDERS = 5;

  /** One-line task statement for per-step reminders. */
  private static summarizeTask(task: string): string {
    const flat = task.replace(/\s+/g, ' ').trim();
    return flat.length > AgentAbject.TASK_REMINDER_CHARS
      ? flat.slice(0, AgentAbject.TASK_REMINDER_CHARS) + '…'
      : flat;
  }
  private static readonly TASK_REMINDER_CHARS = 400;

  /**
   * Every action name this task's agent documents, from its prompt (JSON
   * examples and action tables) plus the runtime verbs and the configured
   * terminal/intermediate actions. Derived, not declared: it stays in step
   * with whatever the agent tells the model without any per-agent list.
   */
  private vocabularyFor(entry: TaskEntry): string[] {
    if (entry.vocabulary) return entry.vocabulary;
    const names = new Set<string>([
      ...RUNTIME_VERBS,
      ...Object.keys(entry.config.terminalActions),
      ...entry.config.intermediateActions,
      ...(entry.config.actions ?? []),
    ]);
    const source = entry.config.actions ? '' : (entry.systemPrompt ?? '');
    for (const m of source.matchAll(/"action"\s*:\s*"([a-z][a-z0-9_]*)"/g)) names.add(m[1]);
    for (const m of source.matchAll(/^\|\s*([a-z][a-z0-9_]*)\s*\|/gm)) names.add(m[1]);
    names.delete('action');
    entry.vocabulary = [...names].filter((n) => !n.startsWith('_')).sort();
    return entry.vocabulary;
  }

  /**
   * Append a one-line vocabulary reminder to the last user message, so the
   * legal action names sit at the very end of the prompt where a small
   * model recalls them best. Runs right before every think call.
   */
  private appendVocabularyReminder(entry: TaskEntry): void {
    const messages = entry.state.llmMessages;
    const last = messages[messages.length - 1];
    if (!last || last.role !== 'user') return;
    const reminder = `${AgentAbject.REMINDER_MARK} batch only where they allow it. Action names: ${this.vocabularyFor(entry).join(', ')}.${this.knowledgeInView(entry)}`;
    // Only the newest turn carries the reminder: strip earlier copies so the
    // history does not grow by one reminder per step. The reminder changes as
    // knowledge comes into view, so an earlier copy is found by its opening.
    const strip = (text: string): string => {
      const at = text.lastIndexOf(AgentAbject.REMINDER_MARK);
      return at >= 0 ? text.slice(0, at) : text;
    };
    for (const m of messages) {
      if (m === last || m.role !== 'user') continue;
      if (typeof m.content === 'string') m.content = strip(m.content);
      else {
        const t = m.content[m.content.length - 1];
        if (t?.type === 'text') t.text = strip(t.text);
      }
    }
    if (typeof last.content === 'string') {
      last.content = strip(last.content) + reminder;
      return;
    }
    const tail = last.content[last.content.length - 1];
    if (tail?.type === 'text') tail.text = strip(tail.text) + reminder;
    else last.content.push({ type: 'text', text: reminder.trimStart() });
  }

  /** How the per-step reminder opens; an earlier copy is found and removed by it. */
  private static readonly REMINDER_MARK = '\n\nRespond with JSON action blocks as specified by your agent instructions;';
  /** Entries and patterns the per-step reminder names. */
  private static readonly IN_VIEW_ENTRIES = 6;
  private static readonly IN_VIEW_PATTERNS = 4;

  /**
   * The labelled knowledge and patterns this task has in view (shown in the
   * prompt or fetched with recall), named at the end of the newest message
   * with how to cite them. The citation instructions sit early in a long
   * prompt; models that skip optional fields cite far more when the labels
   * are in front of them as they write the action. Profile facts are left
   * out: they describe the person and rarely carry a step's expectation.
   */
  private knowledgeInView(entry: TaskEntry): string {
    const labels = entry.knowledgeLabels ?? {};
    const shown = new Map((entry.injectedKnowledge ?? []).map(k => [k.id, k] as const));
    const named = (kind: 'K' | 'P', max: number): string[] => Object.entries(labels)
      .filter(([label, id]) => label[0] === kind && shown.has(id) && shown.get(id)!.source !== 'profile')
      .sort((a, b) => Number(a[0].slice(1)) - Number(b[0].slice(1)))
      .slice(-max)
      .map(([label, id]) => `${label} "${String(shown.get(id)!.title ?? '').replace(/\s+/g, ' ').slice(0, 60)}"`);
    const entries = named('K', AgentAbject.IN_VIEW_ENTRIES), patterns = named('P', AgentAbject.IN_VIEW_PATTERNS);
    if (!entries.length && !patterns.length) return '';
    return ` In view: ${[...entries, ...patterns].join(', ')}.`
      + (entries.length ? ' When this step\'s expectation rests on an entry, add "basis": [{"id": "<label>", "why": "what it told you"}].' : '')
      + (patterns.length ? ' When a pattern shapes this step, add "patterns": [{"id": "<label>", "why": "how its Therefore shapes it"}].' : '');
  }

  // ═══════════════════════════════════════════════════════════════════
  // Large payloads: held whole, read in chunks
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Above this, a payload is stored and summarized instead of pasted in. This
   * and the chunk and grep sizes below are floors: each grows with the
   * model's conversation budget (stepLimit).
   */
  private static readonly PAYLOAD_HANDLE_THRESHOLD = LARGE_PAYLOAD_CHARS;
  /** How much of a stored payload rides along with the handle for free. */
  private static readonly PAYLOAD_PREVIEW_CHARS = 2000;
  /** Payloads kept per task; the oldest is dropped past this. */
  private static readonly MAX_STORED_PAYLOADS = 5;
  /**
   * Largest slice one read_chunk may return. Sized so reading a payload
   * through is a couple of calls rather than a dozen: at 8k a 50k body took
   * six steps and exhausted an agent's whole budget.
   */
  private static readonly MAX_CHUNK_CHARS = 30000;
  /**
   * Grep output is bounded by total size, not by an arbitrary match count.
   * Ten matches suits "find the needle" and fails "which of these records
   * match", which is the question agents actually ask of a fetched dataset.
   */
  private static readonly MAX_GREP_MATCHES = 100;
  private static readonly MAX_GREP_OUTPUT_CHARS = 30000;
  private static readonly GREP_CONTEXT_CHARS = 300;

  /**
   * What one step may show: the fixed floor, or this share of the task's
   * conversation budget when that is larger. A small or unknown window keeps
   * the floor; a large one stops clipping and paging what it has room for.
   */
  private stepLimit(entry: TaskEntry, floor: number, share: number): number {
    return Math.max(floor, Math.floor((entry.contextBudget?.soft ?? 0) * share));
  }
  private payloadHandleThreshold(entry: TaskEntry): number { return this.stepLimit(entry, AgentAbject.PAYLOAD_HANDLE_THRESHOLD, 0.03); }
  private chunkLimit(entry: TaskEntry): number { return this.stepLimit(entry, AgentAbject.MAX_CHUNK_CHARS, 0.10); }
  private grepOutputLimit(entry: TaskEntry): number { return this.stepLimit(entry, AgentAbject.MAX_GREP_OUTPUT_CHARS, 0.10); }
  private grepMatchLimit(entry: TaskEntry): number { return Math.max(AgentAbject.MAX_GREP_MATCHES, Math.floor(this.grepOutputLimit(entry) / AgentAbject.GREP_CONTEXT_CHARS)); }
  private jobResultLimit(entry: TaskEntry): number { return this.stepLimit(entry, AgentAbject.SUBMIT_JOB_RESULT_CAP, 0.10); }
  private observationLimit(entry: TaskEntry): number { return this.stepLimit(entry, AgentAbject.MAX_OBSERVATION_CHARS, 0.25); }
  private transcriptLimit(entry: TaskEntry): number { return this.stepLimit(entry, TRANSCRIPT_CHAR_CAP, 0.25); }

  /** Keep a payload whole and return its id. */
  private storePayload(entry: TaskEntry, text: string, kind: string): string {
    const previous = Math.max(entry.payloadSeq ?? 0, ...(entry.payloads ?? []).map(p => Number(p.id.match(/-(\d+)$/)?.[1]) || 0));
    const seq = (entry.payloadSeq = previous + 1);
    const id = `${kind === 'observation' ? 'obs' : 'res'}-${seq}`;
    (entry.payloads ??= []).push({ id, text, kind, storedAt: Date.now() });
    // Checkpointing archives older bodies before removing them from memory.
    // Without a durable owner, retain them rather than advertise broken handles.
    ensure(seq > previous, 'payload sequence number must strictly increase');
    ensure(
      Boolean(entry.payloads?.some(p => p.id === id)),
      'storePayload must retain the newly created payload handle in entry.payloads',
    );
    this.checkTaskEntryInvariants(entry);
    return id;
  }

  private async archivePayloads(entry: TaskEntry): Promise<void> {
    requireDefined(entry, 'entry');
    requireDefined(entry.state, 'entry.state');
    if (!this.sessionStoreId || !entry.payloads) return;
    const excess = entry.payloads.length - AgentAbject.MAX_STORED_PAYLOADS;
    if (excess <= 0) return;
    const toArchive = entry.payloads.slice(0, excess);
    const storeId = this.sessionStoreId;
    const results = await Promise.all(toArchive.map(async (payload) => {
      const sessionId = entry.archivedPayloads?.[payload.id]?.sessionId ?? entry.sessionId ?? entry.state.id;
      try {
        const saved = await this.request<{ success: boolean }>(request(this.id, storeId, 'retainPayload', { sessionId, payload }));
        return saved?.success ? { payload, sessionId } : null;
      } catch {
        return null; // Preserve evidence in the checkpoint if archival fails.
      }
    }));
    const archivedIds = new Set<string>();
    for (const r of results) {
      if (!r) continue;
      (entry.archivedPayloads ??= {})[r.payload.id] = { sessionId: r.sessionId, chars: r.payload.text.length, kind: r.payload.kind };
      archivedIds.add(r.payload.id);
    }
    if (archivedIds.size > 0 && entry.payloads) {
      entry.payloads = entry.payloads.filter(p => !archivedIds.has(p.id));
    }
    for (const id of archivedIds) {
      ensure(
        Boolean(entry.archivedPayloads?.[id]),
        `archivePayloads must record archived reference for ${id} before evicting live copy`,
      );
      ensure(
        !(entry.payloads?.some(p => p.id === id) ?? false),
        `archivePayloads must evict live copy for archived payload ${id}`,
      );
    }
    this.checkTaskEntryInvariants(entry);
  }

  private async loadPayload(entry: TaskEntry, id: string): Promise<StoredPayload | undefined> {
    requireDefined(entry, 'entry');
    require(typeof id === 'string', 'payload id must be a string');
    const live = entry.payloads?.find(p => p.id === id);
    if (live) {
      ensure(live.id === id && typeof live.text === 'string', 'live stored payload must match requested id and carry text');
      return live;
    }
    const ref = entry.archivedPayloads?.[id];
    if (!ref || !this.sessionStoreId) return undefined;
    requireNonEmpty(ref.sessionId, 'archived payload sessionId');
    const payload = await this.request<StoredPayload | null>(request(this.id, this.sessionStoreId, 'readPayload', { sessionId: ref.sessionId, id }));
    if (!payload || payload.id !== id || typeof payload.text !== 'string') throw new Error(`Retained evidence ${id} is unavailable from TaskSession; do not infer its contents`);
    (entry.payloads ??= []).push(payload);
    ensure(
      payload.id === id && Boolean(entry.payloads?.some(p => p.id === id)),
      'loadPayload must cache reloaded archived payload in entry.payloads',
    );
    return payload;
  }

  /**
   * Describe a payload's SHAPE rather than its first N bytes.
   *
   * A JSON body's opening characters are almost never the interesting part:
   * 156 near-identical forecast periods all start the same way. Top-level
   * keys, array lengths and one representative element answer "what is in
   * here, and how do I get at it" in a fraction of the space, and often
   * answer the question outright.
   */
  private static outlinePayload(text: string): string | undefined {
    const diffs = [...text.matchAll(/^diff --git .+$/gm)];
    if (diffs.length) return `Diff sections (character offsets):\n${diffs.slice(0, 100).map(m => `@${m.index}: ${m[0]}`).join('\n')}${diffs.length > 100 ? '\nMore sections omitted; search the retained payload.' : ''}`;
    const trimmed = text.trimStart();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      // Markdown-ish: the headings are the outline.
      const headings = text.split('\n').filter(l => /^#{1,6}\s/.test(l)).slice(0, 40);
      return headings.length > 0 ? `Headings:\n${headings.join('\n')}` : undefined;
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      const describe = (v: unknown, depth: number): string => {
        const pad = '  '.repeat(depth + 1);
        if (Array.isArray(v)) {
          const inner = v.length > 0 ? describe(v[0], depth) : 'empty';
          return `array(${v.length}) of ${inner}`;
        }
        if (v && typeof v === 'object') {
          const keys = Object.keys(v as object);
          if (depth >= 2) return `object{${keys.slice(0, 12).join(', ')}${keys.length > 12 ? ', …' : ''}}`;
          return `object{\n${keys.slice(0, 25).map(k =>
            `${pad}${k}: ${describe((v as Record<string, unknown>)[k], depth + 1)}`).join('\n')}${keys.length > 25 ? `\n${pad}…` : ''}\n${'  '.repeat(depth)}}`;
        }
        if (typeof v === 'string') return v.length > 60 ? `string(${v.length} chars)` : JSON.stringify(v);
        return String(v);
      };
      let out = `JSON shape:\n${describe(parsed, 0)}`;
      // One real record beats any amount of shape description. The array
      // worth showing is the biggest one holding records, not the first one
      // encountered: a JSON-LD @context or a coordinate pair sits earlier in
      // most payloads and teaches nothing about the data underneath.
      const sample = AgentAbject.largestRecordArray(parsed);
      if (sample && sample.length > 0) {
        out += `\n\nFirst of the ${sample.length} items in the largest array:\n${JSON.stringify(sample[0]).slice(0, 600)}`;
      }
      return out;
    } catch {
      return undefined;
    }
  }

  /**
   * The array most likely to BE the data: the longest one whose elements are
   * objects, falling back to the longest array of anything.
   */
  private static largestRecordArray(v: unknown, depth = 0): unknown[] | undefined {
    if (depth > 5) return undefined;
    let best: unknown[] | undefined;
    const better = (candidate: unknown[]): boolean => {
      if (!best) return true;
      const candidateHasRecords = typeof candidate[0] === 'object' && candidate[0] !== null;
      const bestHasRecords = typeof best[0] === 'object' && best[0] !== null;
      if (candidateHasRecords !== bestHasRecords) return candidateHasRecords;
      return candidate.length > best.length;
    };
    const visit = (node: unknown, d: number): void => {
      if (d > 5 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        if (node.length > 0 && better(node)) best = node;
        // Elements may themselves hold the real records.
        if (node.length > 0) visit(node[0], d + 1);
        return;
      }
      for (const inner of Object.values(node as Record<string, unknown>)) visit(inner, d + 1);
    };
    visit(v, depth);
    return best;
  }

  /**
   * The text that replaces an oversized payload: how big it is, how to reach
   * the rest, its shape, and a free head slice so a small question still
   * resolves in one step.
   */
  private renderPayloadHandle(id: string, text: string, kind: string): string {
    const outline = AgentAbject.outlinePayload(text);
    const preview = text.slice(0, AgentAbject.PAYLOAD_PREVIEW_CHARS);
    return (
      `[Large ${kind}: ${text.length.toLocaleString()} chars, held whole as "${id}". ` +
      `This received payload remains addressable for this session; upstream truncation notices still apply. Read up to 30000 characters with read_chunk: ` +
      `{"action":"read_chunk","id":"${id}","grep":"<text>"} to jump to what you need, ` +
      `or {"action":"read_chunk","id":"${id}","offset":${AgentAbject.PAYLOAD_PREVIEW_CHARS},"length":30000} to continue.]\n` +
      (outline ? `\n${outline}\n` : '') +
      `\nFirst ${Math.min(preview.length, AgentAbject.PAYLOAD_PREVIEW_CHARS).toLocaleString()} chars:\n${preview}`
    );
  }

  /**
   * Take an act callback's bulk text out of the result and into the store.
   *
   * Runs the moment the result lands, before anything forwards it: a body
   * left on `lastResult` would ride into every taskProgress event and sit in
   * task state for the rest of the run. Small bulk is folded back into
   * `data` so a short body still reads inline and costs no extra step.
   */
  private absorbResultPayload(entry: TaskEntry): void {
    const result = entry.state.lastResult;
    const text = result?.payload;
    if (!result || typeof text !== 'string' || text.length === 0) return;
    result.payload = undefined;
    if (result.payloadMode === 'page') {
      result.payloadId = this.storePayload(entry, text, 'result');
      return;
    }

    if (text.length <= this.payloadHandleThreshold(entry)) {
      if (result.data === undefined) {
        result.data = text;
      } else if (typeof result.data === 'object' && result.data !== null && !Array.isArray(result.data)) {
        result.data = { ...(result.data as Record<string, unknown>), body: text };
      } else {
        result.data = { meta: result.data, body: text };
      }
      return;
    }
    result.payloadId = this.storePayload(entry, text, 'result');
  }

  private renderResultPayload(entry: TaskEntry, result: AgentActionResult): string | undefined {
    if (!result.payloadId) return undefined;
    const stored = entry.payloads?.find(p => p.id === result.payloadId);
    if (!stored) return undefined;
    if (result.payloadMode !== 'page') return this.renderStoredHandle(entry, stored.id);
    const shown = stored.text.slice(0, this.chunkLimit(entry));
    const remainder = shown.length < stored.text.length
      ? `\n[Page exceeds the display limit; ${stored.text.length - shown.length} characters remain in ${stored.id}. Continue with read_chunk at offset ${shown.length}.]`
      : '\n[End of requested page. Use the output continuation for the next page, if present.]';
    return `[Requested page: ${shown.length} of ${stored.text.length} characters, retained as ${stored.id}]\n${shown}${remainder}`;
  }

  /** Render the handle for an already-stored payload. */
  private renderStoredHandle(entry: TaskEntry, id: string): string | undefined {
    const stored = (entry.payloads ?? []).find(p => p.id === id);
    return stored ? this.renderPayloadHandle(stored.id, stored.text, stored.kind) : undefined;
  }

  /** Runtime verbs bypass the acting phase but need the same prediction/observation pair. */
  private async executeRuntimeAction(entry: TaskEntry, agentName: string): Promise<void> {
    const task = entry.state;
    const cancelled = () => task.phase === 'error' || entry.finished;
    await this.preparePrediction(entry);
    if (cancelled()) return;
    entry.outstandingOperation = { taskId: task.id, step: task.step, action: task.action };
    await this.checkpointSession(entry);
    if (cancelled()) return;
    let result: AgentActionResult;
    let message: string;
    try {
      const response = await this.performRuntimeAction(entry, agentName);
      result = response.result;
      message = response.message;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      result = { success: false, error, ...(errorDetails(err) ? { data: errorDetails(err) } : {}) };
      message = `[${task.action?.action} Error] ${error}`;
    }
    if (cancelled()) { entry.outstandingOperation = undefined; return; }
    task.lastResult = result;
    await this.recordPrediction(entry);
    entry.outstandingOperation = undefined;
    if (cancelled()) return;
    log.info(`[${agentName}] ${task.action?.action} ${result.success ? 'succeeded' : 'failed'}`);
    const pageId = task.action?.action === 'read_chunk' && typeof task.action.id === 'string' ? task.action.id
      : task.action?.action === 'read_context' ? (result.data as { payloadId?: string } | undefined)?.payloadId : undefined;
    const rangeKey = this.pageRangeKey(task.action, result.data);
    task.llmMessages.push({ role: 'user', content: message, ...(pageId && result.success && message.length > 4000 ? {
      retainedPage: { payloadId: pageId, ...(rangeKey ? { rangeKey } : {}), compact: `[Previously read page retained as ${pageId}; reread with read_chunk id=${pageId}. Original request: ${JSON.stringify(task.action)}]\n${message.slice(0, 600)}\n[Page body omitted from active context.]` },
    } : {}) });
    this.detectAndSteerOscillation(entry, agentName);
    // The message already contains this result. Do not append it again or
    // evict a retained command payload by storing the observation as bulk.
    task.observation = undefined;
    task.lastResult = undefined;
  }

  private async performRuntimeAction(entry: TaskEntry, agentName = 'An agent'): Promise<{ result: AgentActionResult; message: string }> {
    const task = entry.state;
    const action = task.action!;
    const refusal = this.readOnlyRefusal(entry, action);
    if (refusal) return { result: { success: false, error: refusal }, message: `[${action.action}] ${refusal}` };
    if (action.action === 'ask_user') {
      const question = typeof action.question === 'string' ? action.question.trim() : '';
      if (!question) throw new Error('ask_user needs a question');
      // The conversation following this goal shows the question as a card.
      const goalId = entry.goalId ?? entry.incomingGoalId;
      const choices = cleanChoices((action as { choices?: unknown }).choices);
      const requiresConsent = (action as { requiresConsent?: unknown }).requiresConsent === true;
      const rawTimeoutMs = (action as { timeoutMs?: unknown }).timeoutMs;
      const validTimeoutMs = typeof rawTimeoutMs === 'number' && Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
        ? rawTimeoutMs
        : undefined;
      if (entry.state.phase === 'error') {
        return {
          result: { success: true, data: { question, status: 'cancelled', answered: false, consented: false } },
          message: `[Cancelled] The question "${question.slice(0, 200)}" was not sent because the task was cancelled. ${SILENCE_IS_NOT_CONSENT_NOTICE}`,
        };
      }
      const brokerId = await this.resolveDialogBrokerId();
      if (!brokerId) {
        return {
          result: { success: true, data: { question, status: 'unknown', answered: false, consented: false } },
          message: `[No answer] Nobody answered "${question.slice(0, 200)}". ${SILENCE_IS_NOT_CONSENT_NOTICE} Do not proceed with consent-gated actions; take only what the request itself plainly authorizes, or stop and report what is unclear.`,
        };
      }
      // DialogBroker reaches whoever answers (a window on the desktop, the
      // abject command in a terminal). The person may take a while, so the
      // caller hears the task is waiting on them rather than idle.
      const waiting = () => this.keepCallerAlive(entry, 'waiting', 'waiting for the person to answer');
      waiting();
      const heartbeat = this.setRecurringTimer(waiting, AgentAbject.JOB_KEEPALIVE_MS);
      let tracked;
      let rawOutcome: DialogOutcomeInput;
      try {
        const opened = await this.request<{ dialogId: string; status: 'pending'; openedAt: number }>(
          request(this.id, brokerId, 'openPrompt', {
            kind: 'prompt',
            title: `${agentName} has a question`,
            message: question.slice(0, 2000),
            placeholder: 'Your answer',
            taskId: entry.state.id,
            ...(goalId ? { goalId } : {}),
            ...(choices ? { choices } : {}),
          }),
        );
        tracked = this.pendingQuestions.open({
          taskId: entry.state.id,
          dialogId: opened.dialogId,
          question,
          openedAt: opened.openedAt,
          ...(goalId ? { goalId } : {}),
          ...(choices ? { choices } : {}),
          ...(requiresConsent ? { requiresConsent: true } : {}),
        });
        if ((entry.state.phase as string) === 'error') {
          await this.withdrawPendingQuestions(entry.state.id);
          return {
            result: {
              success: true,
              data: {
                requestId: tracked.requestId,
                dialogId: tracked.dialogId,
                question,
                status: 'cancelled',
                answered: false,
                consented: false,
              },
            },
            message: `[Cancelled] The question "${question.slice(0, 200)}" was withdrawn because the task was cancelled. ${SILENCE_IS_NOT_CONSENT_NOTICE}`,
          };
        }
        try {
          rawOutcome = await this.request<DialogOutcomeInput>(
            request(this.id, brokerId, 'awaitDialog', {
              dialogId: opened.dialogId,
              ...(validTimeoutMs !== undefined ? { timeoutMs: validTimeoutMs, cancelOnTimeout: true } : {}),
            }),
            validTimeoutMs !== undefined ? Math.max(300_000, validTimeoutMs + 30_000) : 300_000,
          );
        } catch {
          void this.request(request(this.id, brokerId, 'cancel', { dialogId: opened.dialogId })).catch(() => false);
          rawOutcome = { answered: false, confirmed: false, status: 'timed_out', timedOut: true };
        }
      } finally {
        this.cancelTimer(heartbeat);
      }
      const resolution: QuestionResolution = this.pendingQuestions.applyOutcome(tracked.requestId, rawOutcome);
      if (resolution.status === 'declined') {
        return {
          result: {
            success: true,
            data: {
              requestId: resolution.requestId,
              dialogId: resolution.dialogId,
              question,
              status: resolution.status,
              answered: false,
              declined: true,
              consented: false,
            },
          },
          message: `[Declined] The person saw "${question.slice(0, 200)}" and cancelled it rather than answer. ${resolution.notice ?? DECLINED_CONSENT_NOTICE} Treat that as their choice: carry on only with what the request itself supports without assuming consent, or finish and say plainly what is still needed and why.`,
        };
      }
      const answer = resolution.status === 'answered' && resolution.consented
        ? (typeof resolution.value === 'string' && resolution.value.trim()
            ? resolution.value
            : (typeof resolution.option === 'string' && resolution.option.trim() ? resolution.option : null))
        : null;
      if (answer === null) {
        const tag = resolution.status === 'timed_out'
          ? 'Timed out'
          : resolution.status === 'cancelled'
            ? 'Cancelled'
            : 'No answer';
        return {
          result: {
            success: true,
            data: {
              requestId: resolution.requestId,
              dialogId: resolution.dialogId,
              question,
              status: resolution.status,
              answered: false,
              consented: false,
            },
          },
          message: `[${tag}] Nobody answered "${question.slice(0, 200)}". ${resolution.notice ?? SILENCE_IS_NOT_CONSENT_NOTICE} Do not proceed with consent-gated actions; take only what the request itself plainly authorizes, or stop and report what is unclear.`,
        };
      }
      return {
        result: {
          success: true,
          data: {
            requestId: resolution.requestId,
            dialogId: resolution.dialogId,
            question,
            status: resolution.status,
            answered: true,
            consented: true,
            answer,
            ...(resolution.option !== undefined ? { option: resolution.option } : {}),
            ...(resolution.via !== undefined ? { via: resolution.via } : {}),
          },
        },
        message: `[Answer] ${answer}`,
      };
    }
    if (action.action === 'read_context') {
      const goalId = entry.goalId ?? entry.incomingGoalId;
      if (!goalId || !this.goalManagerId) throw new Error('read_context requires a goal context');
      const data = await this.request(request(this.id, this.goalManagerId, 'readGoalContext', {
        goalId, sourceGoalId: action.sourceGoalId, messageId: action.messageId, key: action.key,
      }));
      const text = JSON.stringify(data);
      const stored = this.storePayload(entry, text, 'result');
      return { result: { success: true, data: { payloadId: stored, text: text.slice(0, 30000) } },
        message: `[Conversation context]\n${text.slice(0, 30000)}${text.length > 30000 ? `\n[Full value retained as ${stored}; continue with read_chunk at offset 30000. Do not treat this page as the complete value.]` : ''}` };
    }
    if (action.action === 'read_chunk') {
      if (typeof action.id === 'string') await this.loadPayload(entry, action.id);
      const text = this.readChunk(entry, action);
      return {
        result: { success: true, data: { payloadId: action.id, offset: action.offset ?? 0, text } },
        message: `[Chunk] ${text}`,
      };
    }
    if (action.action === 'replan') {
      const reason = typeof action.reason === 'string' ? action.reason : 'Agent requested replan';
      const goalId = entry.goalId ?? entry.incomingGoalId;
      if (goalId && this.goalManagerId && !entry.private) {
        const receipt = await this.request<{ success: boolean; error?: string }>(request(this.id, this.goalManagerId, 'recordObservation', {
          goalId, operationId: `${task.id}:replan:${task.step}`,
          observation: { taskId: task.id, material: true, reason, hypotheses: action.hypotheses, nextExperiment: action.nextExperiment },
        }));
        if (!receipt?.success) throw new Error(receipt?.error ?? 'GoalManager did not accept the replan observation');
      }
      let reflection = `[Replan] Reason: ${reason}\n`;
      if (entry.goalId && this.goalManagerId) {
        try { reflection += await this.buildGoalProgressContext(entry.goalId); } catch { /* optional context */ }
      }
      reflection += '\nRe-evaluate and pick a different action that addresses what went wrong. If the task is outside your capability, emit fail with a clear reason.';
      return { result: { success: true, data: { reason, reflection } }, message: reflection };
    }
    // A private task saves nothing; the refusal is the step's result, so the
    // agent carries on with what it has.
    if (action.action === 'remember' && entry.private) {
      return { result: { success: false, error: PRIVATE_REMEMBER_REFUSAL }, message: `[Remember] ${PRIVATE_REMEMBER_REFUSAL}` };
    }
    // Reading a map: the same verb, answered by DocumentMap instead of the KnowledgeBase.
    if (action.action === 'recall' && typeof action.map === 'string' && action.map.trim()) {
      if (task.phase === 'error' || entry.finished) throw new Error('Task cancelled');
      const rendered = await this.recallFromMap(entry, action);
      return { result: { success: true, data: { displayedText: rendered } }, message: `[Recall] ${rendered}` };
    }
    const kbId = await this.discoverDep('KnowledgeBase');
    if (task.phase === 'error' || entry.finished) throw new Error('Task cancelled');
    if (!kbId) throw new Error('KnowledgeBase not available');
    const track = entry.private ? { track: false } : {};
    if (action.action === 'remember') {
      const saved = await this.request<{ id?: string; success?: boolean; error?: string; competesWith?: string }>(request(this.id, kbId, 'remember', {
        title: (action.title as string) ?? (action.description as string) ?? 'Untitled',
        content: (action.content as string) ?? (action.description as string) ?? '',
        type: (action.type as string) ?? 'fact', tags: (action.tags as string[]) ?? [],
      }), 10000);
      if (!saved?.id || saved.success === false) throw new Error(saved?.error ?? 'KnowledgeBase did not acknowledge the saved entry');
      if (saved.competesWith) {
        return { result: { success: true, data: saved }, message:
          `[Remember] Saved ${saved.id} as a competing claim: established knowledge (${saved.competesWith}) already holds this title with a different claim, ` +
          `and it stays as it is until the reviewer weighs the two against what this work observed. Continue with the task.` };
      }
      return { result: { success: true, data: saved }, message: `[Remember] Saved ${saved.id}. Continue with the task.` };
    }
    if (action.action !== 'recall') throw new Error(`Unknown runtime action: ${action.action}`);
    const id = typeof action.id === 'string' ? this.resolveKnowledgeLabel(entry, action.id) : undefined;
    const pattern = action.pattern as string | undefined;
    const query = action.query as string | undefined, tags = action.tags as string[] | undefined;
    const limit = Math.min(typeof action.limit === 'number' ? action.limit : 5, 10);
    let rendered: string;
    if (id) {
      const e = await this.request<{ title?: string; type?: string; content?: string; knowledgeRef?: string; patternRef?: string } | null>(
        request(this.id, kbId, 'get', { id, ...track }), 10000);
      if (e?.patternRef) (entry.patternSelections ??= {})[id] = e.patternRef;
      if (e) await this.recordKnowledgeSelection(entry, { ...e, id }, (e.content?.length ?? 0) <= this.chunkLimit(entry));
      rendered = e
        ? `**${e.title}** [${this.knowledgeLabel(entry, id, e.type === 'pattern' ? 'P' : 'K')}] (${e.type}; id=${id}; knowledgeRef=${e.knowledgeRef ?? 'unknown'}; ${(e.content ?? '').length} chars): ${(e.content ?? '').slice(0, this.chunkLimit(entry))}${(e.content?.length ?? 0) > this.chunkLimit(entry) ? '\n[Incomplete claim: content exceeds the recall display limit.]' : ''}`
        : `No entry with id "${id}".`;
    } else if (pattern) {
      const hits = await this.request<Array<{ id: string; title: string; type: string; content: string; knowledgeRef?: string; patternRef?: string }>>(
        request(this.id, kbId, 'match', { pattern, limit, scope: entry.config.knowledgeScope, ...track }), 10000);
      for (const h of hits) await this.recordKnowledgeSelection(entry, { ...h, content: h.content.slice(0, 300) });
      for (const h of hits) if (h.patternRef) (entry.patternSelections ??= {})[h.id] = h.patternRef;
      rendered = hits.length
        ? hits.map(h => `- [${this.knowledgeLabel(entry, h.id, h.type === 'pattern' ? 'P' : 'K')}] ${h.id} (${h.type}) ${h.title}: ${h.content.slice(0, 300)}`).join('\n')
        : `No entries match pattern "${pattern}".`;
    } else if (query || tags?.length) {
      const hits = await this.request<Array<{ id: string; title: string; type: string; snippet?: string }>>(
        request(this.id, kbId, 'recall', { query, tags, limit, previews: true, scope: entry.config.knowledgeScope, ...track }), 10000);
      rendered = hits.length
        ? hits.map(h => `- ${h.id} [${h.type}] ${h.title}: ${h.snippet ?? ''}`).join('\n')
        : 'No matching entries. Try different terms, or a pattern for exact names.';
    } else throw new Error('recall needs query, pattern, id, or tags');
    return { result: { success: true, data: { displayedText: rendered } }, message: `[Recall] ${rendered}` };
  }

  /**
   * A recall against the workspace's maps (DocumentMap): a page by title, a
   * search within one map or across all of them ("*"), or a map's page list.
   */
  private async recallFromMap(entry: TaskEntry, action: AgentAction): Promise<string> {
    const dm = await this.discoverDep('DocumentMap');
    if (!dm) throw new Error('DocumentMap not available');
    const map = (action.map as string).trim();
    const page = typeof action.page === 'string' ? action.page.trim() : '';
    const query = typeof action.query === 'string' ? action.query.trim() : '';
    const limit = Math.min(typeof action.limit === 'number' ? action.limit : 6, 12);
    const clip = this.chunkLimit(entry);
    if (page) {
      const p = await this.request<{ found: boolean; error?: string; similar?: string[]; map?: string; title?: string; revision?: number; body?: string;
        sources?: Array<{ path: string }>; sourceRoot?: { kind: string; root: string }; flags?: Array<{ reason: string }>; links?: string[]; unwrittenLinks?: string[]; linkedFrom?: string[]; editedInFiles?: boolean }>(
        request(this.id, dm, 'readPage', { map, page }), 15000);
      if (!p.found) return `${p.error ?? `No page "${page}"`}${p.similar?.length ? `. Similar pages: ${p.similar.join(', ')}` : ''}`;
      const body = p.body ?? '';
      return [
        `**${p.title}** (map ${p.map}, revision ${p.revision}${p.editedInFiles ? ', edited in Files' : ''}; sources under ${p.sourceRoot?.kind} ${p.sourceRoot?.root}: ${(p.sources ?? []).map(s => s.path).join(', ') || 'none listed'})`,
        ...(p.flags?.length ? [`Flagged by readers: ${p.flags.map(f => f.reason).join(' | ')}`] : []),
        sanitizeInjectedFact(body.slice(0, clip)) + (body.length > clip ? '\n[Page continues past the recall display limit.]' : ''),
        `Links: ${(p.links ?? []).join(', ') || 'none'}${p.unwrittenLinks?.length ? `; unwritten: ${p.unwrittenLinks.join(', ')}` : ''}${p.linkedFrom?.length ? `; linked from: ${p.linkedFrom.join(', ')}` : ''}`,
      ].join('\n');
    }
    if (query) {
      const hits = await this.request<Array<{ map: string; title: string; snippet?: string }>>(
        request(this.id, dm, 'search', { query, limit, ...(map === '*' ? {} : { map }) }), 15000);
      return hits.length
        ? hits.map(h => `- ${h.map}: **${h.title}**: ${h.snippet ?? ''}`).join('\n') + '\nRead a page with recall {"map": "<map>", "page": "<title>"}.'
        : 'No matching pages. Try other words, or recall {"map": "<map>"} for a map\'s page list.';
    }
    if (map === '*') {
      const maps = await this.request<Array<{ id: string; name: string; kind: string; description?: string; pages: number }>>(request(this.id, dm, 'listMaps', {}), 15000);
      return maps.length ? maps.map(m => `- ${m.id}: ${m.name} (${m.kind}, ${m.pages} pages)${m.description ? `: ${m.description}` : ''}`).join('\n') : 'This workspace has no maps yet.';
    }
    const info = await this.request<{ id: string; name: string; source: { kind: string; root: string }; pages: Array<{ title: string; flagged?: boolean }> }>(request(this.id, dm, 'getMap', { map }), 15000);
    return `Map ${info.id} (${info.name}) over ${info.source.kind} ${info.source.root}. Pages: ${info.pages.map(p => p.title + (p.flagged ? ' (flagged)' : '')).join(', ') || 'none yet'}`;
  }

  /** Serve one read_chunk request against a stored payload. */
  private readChunk(entry: TaskEntry, action: AgentAction): string {
    const id = typeof action.id === 'string' ? action.id : undefined;
    const stored = (entry.payloads ?? []).find(p => p.id === id);
    if (!stored) {
      const have = (entry.payloads ?? []).map(p => `${p.id} (${p.text.length} chars)`).join(', ');
      throw new Error(id
        ? `No payload "${id}". Available: ${have || '(none)'}.`
        : `read_chunk needs an "id". Available: ${have || '(none)'}.`);
    }
    const text = stored.text;
    for (const key of ['offset', 'length'] as const) {
      const value = action[key];
      if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < (key === 'offset' ? 0 : 1))) {
        throw new Error(`read_chunk ${key} must be ${key === 'offset' ? 'a nonnegative' : 'a positive'} integer`);
      }
    }

    if (action.outline === true) {
      return AgentAbject.outlinePayload(text) ?? `No structure detected in ${stored.id}; read it with offset/length.`;
    }

    const grep = typeof action.grep === 'string' ? action.grep : undefined;
    if (grep) {
      let re: RegExp;
      try {
        re = new RegExp(grep, 'gi');
      } catch {
        re = new RegExp(grep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      }
      const hits: string[] = [];
      let budget = this.grepOutputLimit(entry);
      const matchLimit = this.grepMatchLimit(entry);
      let total = 0;
      for (const m of text.matchAll(re)) {
        total++;
        if (hits.length >= matchLimit || budget <= 0) continue;
        const at = m.index ?? 0;
        const from = Math.max(0, at - AgentAbject.GREP_CONTEXT_CHARS);
        const to = Math.min(text.length, at + AgentAbject.GREP_CONTEXT_CHARS);
        const hit = `@${at}: …${text.slice(from, to)}…`;
        budget -= hit.length;
        if (budget <= 0) continue;
        hits.push(hit);
      }
      if (total === 0) return `No match for "${grep}" in ${stored.id} (${text.length} chars). Try a different term, or "outline": true to see its shape.`;
      const shown = `${hits.length} of ${total} match(es) for "${grep}" in ${stored.id}:\n\n${hits.join('\n\n')}`;
      // Say plainly when the answer is incomplete, and point at the tool that
      // can answer it in full, rather than letting a capped list read as the
      // whole set.
      return total > hits.length
        ? `${shown}\n\n(${total - hits.length} further matches were not shown. When you need them ALL — filtering, counting, extracting every record — run one submit_job over the payload instead of paging it.)`
        : shown;
    }

    const offset = Math.max(0, typeof action.offset === 'number' ? action.offset : 0);
    const length = Math.max(1, Math.min(
      typeof action.length === 'number' ? action.length : this.chunkLimit(entry),
      this.chunkLimit(entry),
    ));
    if (offset > text.length || (offset === text.length && text.length > 0)) {
      throw new Error(`Offset ${offset} is past the end of ${stored.id} (${text.length} chars).`);
    }
    const slice = text.slice(offset, offset + length);
    const end = offset + slice.length;
    return `${stored.id} [${offset}..${end} of ${text.length}]:\n${slice}` +
      (end < text.length ? `\n\n(${text.length - end} chars remain; continue at offset ${end}.)` : '\n\n(End of payload.)');
  }

  /** Longest stated expectation carried into the ledger and the result block. */
  private static readonly MAX_EXPECT_CHARS = 300;

  /**
   * Knowledge a prediction cites as its basis, kept to entries this task was
   * shown or retrieved, each with the version it saw when that is on record.
   * Model-supplied references to anything else are dropped rather than
   * trusted, the same rule pattern declarations follow.
   */
  private citedBasis(entry: TaskEntry, raw: unknown): NonNullable<PredictionRecord['basis']> {
    if (!Array.isArray(raw)) return [];
    const shown = new Map((entry.injectedKnowledge ?? []).map(k => [k.id, k.knowledgeRef]));
    const out: NonNullable<PredictionRecord['basis']> = [];
    for (const b of raw.slice(0, 8)) {
      const cited = this.citation(entry, b);
      if (!cited) continue;
      const { id, why } = cited;
      if (out.some(o => o.id === id) || !(shown.has(id) || entry.patternSelections?.[id])) continue;
      out.push({ id, why: why.slice(0, 500), ...(shown.get(id) ? { knowledgeRef: shown.get(id) } : {}) });
    }
    return out;
  }

  /**
   * One cited belief as the model wrote it: a label or an id, alone or as
   * `{id, why}`. Labels map back to the entry ids they were shown for.
   */
  private citation(entry: TaskEntry, raw: unknown): { id: string; why: string } | undefined {
    if (typeof raw === 'string') return raw.trim() ? { id: this.resolveKnowledgeLabel(entry, raw), why: '' } : undefined;
    if (!raw || typeof raw !== 'object' || typeof (raw as { id?: unknown }).id !== 'string') return undefined;
    const { id, why } = raw as { id: string; why?: unknown };
    if (!id.trim()) return undefined;
    return { id: this.resolveKnowledgeLabel(entry, id), why: typeof why === 'string' ? why : '' };
  }

  /**
   * The short label an entry is shown under in this task: the one it already
   * has, or the next free `K<n>` / `P<n>`. Labels are never reused within a
   * task, so a citation made before a prompt refresh still means the same entry.
   */
  private knowledgeLabel(entry: TaskEntry, id: string, kind: 'K' | 'P'): string {
    requireNonEmpty(id, 'knowledge id');
    const labels = (entry.knowledgeLabels ??= {});
    for (const [label, known] of Object.entries(labels)) if (known === id && label[0] === kind) return label;
    let n = 1;
    while (labels[`${kind}${n}`] !== undefined) n++;
    const label = `${kind}${n}`;
    labels[label] = id;
    return label;
  }

  /** The entry id a citation names: a label shown in this task maps back; anything else passes through. */
  private resolveKnowledgeLabel(entry: TaskEntry, raw: string): string {
    const text = raw.trim();
    const labelled = /^[KkPp]\d{1,3}$/.test(text) ? entry.knowledgeLabels?.[text.toUpperCase()] : undefined;
    return labelled ?? text;
  }

  /**
   * Leads for a prediction that cited no basis: the shown entries whose words
   * overlap its expectation most (at most 3, two shared words or more) and
   * the selected patterns that overlap it at all (at most 2, leaving out the
   * ones it declared). The reviewer weighs them when it has to say which
   * belief a miss came from; they are never treated as a citation.
   */
  private basisCandidatesFor(entry: TaskEntry, expect: string, declaredPatterns: string[] = []): BasisCandidate[] {
    if (!expect.trim()) return [];
    const shown = entry.injectedKnowledge ?? [];
    const entries = rankByOverlap(expect,
      shown.filter(k => k.source !== 'pattern').map(k => ({ id: k.id, knowledgeRef: k.knowledgeRef, text: `${k.title} ${k.content ?? ''}` })), 2, 3);
    const patterns = rankByOverlap(expect,
      shown.filter(k => k.source === 'pattern' && !declaredPatterns.includes(k.id))
        .map(k => ({ id: k.id, knowledgeRef: k.knowledgeRef, text: `${k.title} ${k.content ?? ''}` })), 1, 2);
    const out: BasisCandidate[] = [];
    for (const [kind, list] of [['entry', entries], ['pattern', patterns]] as const) {
      for (const c of list) if (!out.some(o => o.id === c.id)) out.push({ id: c.id, kind, ...(c.knowledgeRef ? { knowledgeRef: c.knowledgeRef } : {}), score: c.score });
    }
    return out;
  }

  /** The stated confidence and the context key of an action's prediction. */
  private predictionContext(entry: TaskEntry, action: AgentAction | undefined): { confidence?: Confidence; contextKey: string } {
    const confidence = confidenceOf(action?.confidence);
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
    const key = contextKey({
      agent: this.registeredAgents.get(entry.agentId)?.name,
      action: str(action?.action) ?? 'unknown',
      target: str(action?.target) ?? str(action?.object),
      method: str(action?.method),
    });
    return { ...(confidence ? { confidence } : {}), contextKey: key };
  }

  /**
   * Why a check step may not take this action, or undefined when it may. A
   * check step reads only: it keeps its terminal and progress actions, the
   * runtime verbs that read (submit_job too: JobManager holds its calls to
   * reads), shell actions (PermissionBroker holds their effect to reads),
   * calls whose method reads, questions to objects that are not agents, and
   * agent actions that only look. Remembering, asking the person, questions
   * to other agents, and everything that changes something are refused.
   */
  private readOnlyRefusal(entry: TaskEntry, action: AgentAction | undefined): string | undefined {
    if (!entry.readOnly || !action) return undefined;
    const verb = String(action.action ?? '');
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    let allowed: boolean;
    let what = verb;
    if (verb === 'remember' || verb === 'ask_user') allowed = false;
    else if (entry.config.terminalActions[verb] || entry.config.intermediateActions.includes(verb)) allowed = true;
    else if (READ_ONLY_RUNTIME_VERBS.has(verb) || SHELL_ACTIONS.has(verb)) allowed = true;
    else if (verb === 'call') {
      const method = str(action.method);
      const args = action.payload ?? action.args;
      what = `${str(action.object) || str(action.target) || 'call'}.${method || '?'}`;
      allowed = isReadOperation(method, args && typeof args === 'object' ? args as Record<string, unknown> : undefined);
    } else if (verb === 'ask') {
      const target = str(action.object) || str(action.target) || str(action.agent);
      what = `ask ${target || '(no one)'}`;
      allowed = !!target && !this.isRegisteredAgent(target);
    } else if (verb === 'http') {
      allowed = isReadOperation('request', { method: str(action.method) || 'GET' });
    } else {
      allowed = !FORM_ACTIONS.has(verb) && (LOOKING_ACTIONS.has(verb) || isReadOperation(verb));
    }
    if (allowed) return undefined;
    return `This task is a check step, and check steps read only, so "${what}" was left undone. `
      + 'Gather what the check needs with actions that read (calls whose method reads, recall, read_chunk, a job of reading calls), '
      + 'then finish with your done action and report what you found and whether the belief held.';
  }

  /**
   * Why a private task may not send this question, or undefined when it may.
   * A question sets its receiver thinking about the private work, so it goes
   * only to built-in objects, and an agent asked joins the goal's circle
   * (GoalManager addCrew) before the question goes out.
   */
  private async privateAskRefusal(entry: TaskEntry, action: AgentAction | undefined): Promise<string | undefined> {
    if (!entry.private || !action) return undefined;
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    const verb = str(action.action);
    if (verb !== 'ask' && !(verb === 'call' && str(action.method) === 'ask')) return undefined;
    const target = str(action.object) || str(action.target) || str(action.agent);
    if (!target) return undefined;
    const agent = this.registeredAgents.get(target as AbjectId) ?? [...this.registeredAgents.values()].find(a => a.name === target);
    const targetId = agent?.agentId ?? (await this.discoverDep(target)) ?? (target as AbjectId);
    if (!(await this.isBuiltInCaller(targetId))) {
      return `This task is private, so its questions go only to built-in objects, and "${target}" is not one. `
        + 'Ask a built-in object, or finish with what you have.';
    }
    const goalId = entry.goalId ?? entry.incomingGoalId;
    if (agent && goalId) await this.addCrew(goalId, agent.agentId);
    return undefined;
  }

  /** Whether a name or id belongs to a registered agent (a question to one can set it to work). */
  private isRegisteredAgent(nameOrId: string): boolean {
    if (this.registeredAgents.has(nameOrId as AbjectId)) return true;
    for (const a of this.registeredAgents.values()) if (a.name === nameOrId) return true;
    return false;
  }

  /**
   * The agent's verdict on its previous prediction, carried on the action it
   * chose after seeing the result. It is attached to that prediction and put
   * on the goal's evidence ledger, where Scrum replanning and the post-goal
   * reviewer both read it. Once per prediction; later restatements are kept
   * out so the first reading, made with the result in view, stands.
   */
  private async recordSelfAssessment(entry: TaskEntry): Promise<void> {
    const raw = entry.state.action?.lastPrediction;
    if (!raw || typeof raw !== 'object') return;
    const verdict = (raw as { verdict?: unknown }).verdict;
    if (verdict !== 'held' && verdict !== 'missed' && verdict !== 'unclear') return;
    const last = entry.predictions?.at(-1);
    if (!last || !last.expect?.trim() || last.selfAssessment) return;
    const learned = typeof (raw as { learned?: unknown }).learned === 'string' ? ((raw as { learned: string }).learned).trim().slice(0, 500) : undefined;
    last.selfAssessment = { verdict, ...(learned ? { learned } : {}), at: Date.now() };
    const goalId = entry.goalId ?? entry.incomingGoalId;
    if (goalId && this.goalManagerId && !entry.private) {
      await this.request(request(this.id, this.goalManagerId, 'recordObservation', {
        goalId, operationId: `${entry.state.id}:${last.step}:self`,
        observation: { taskId: entry.state.id, kind: 'self-assessment', step: last.step, expect: last.expect, ...last.selfAssessment },
      })).catch(() => undefined);
    }
  }

  /**
   * Preserve the original claim before domain, runtime, or intermediate
   * actions execute. recordPrediction pairs it with the resulting observation;
   * a missing expectation remains unresolved even when the operation succeeds.
   */
  private async preparePrediction(entry: TaskEntry): Promise<void> {
    const task = entry.state;
    entry.pendingPrediction = { step: task.step + 1, action: structuredClone(task.action!), at: Date.now() };
    const goalId = entry.goalId ?? entry.incomingGoalId;
    const action = entry.pendingPrediction.action;
    const declared = Array.isArray(action.patterns) ? action.patterns : [];
    const applications: NonNullable<PredictionRecord['patterns']> = [];
    action.patterns = applications; // Discard model-supplied provenance before any await or cancellation.
    for (const raw of declared) {
      // A label (P1) or an id, alone or as {id, why}; labels map back to ids.
      const p = this.citation(entry, raw);
      if (!p) continue;
      if (applications.some(a => a.id === p.id)) continue;
      const applied: NonNullable<PredictionRecord['patterns']>[number] = { id: p.id, why: p.why.slice(0, 1000) };
      applications.push(applied);
      try {
        if (entry.private) throw new Error('A private task records no pattern application');
        const receipt = entry.patternSelections?.[p.id];
        if (!receipt || !goalId) throw new Error('No captured selection or goal; application provenance is unresolved');
        const kbId = await this.discoverDep('KnowledgeBase');
        if (!kbId) throw new Error('KnowledgeBase unavailable');
        const result = await this.request<{ success: boolean; applicationRef?: string; error?: string }>(request(this.id, kbId, 'beginPatternApplication', {
          // One application per task and pattern: a later step citing the same
          // pattern adds a declaration to it rather than opening another.
          id: p.id, patternRef: receipt, applicationId: `${task.id}:${p.id}`,
          goalId, context: applied.why, scope: `task ${task.id} step ${task.step + 1}`,
        }), 5000);
        if (!result.success || !result.applicationRef) throw new Error(result.error ?? 'Application receipt unavailable');
        applied.applicationRef = result.applicationRef;
      } catch (err) { applied.provenanceError = err instanceof Error ? err.message : String(err); }
    }
    action.patterns = applications;
    action.basis = this.citedBasis(entry, action.basis);
    // Confidence and context for the learning curve; for an uncited
    // expectation, the beliefs it most likely rested on.
    const pending = entry.pendingPrediction;
    const { confidence, contextKey: key } = this.predictionContext(entry, action);
    if (confidence) pending.confidence = confidence;
    pending.contextKey = key;
    const expectText = typeof action.expect === 'string' ? action.expect.trim() : '';
    const candidates = expectText && !action.basis.length ? this.basisCandidatesFor(entry, expectText, applications.map(a => a.id)) : [];
    if (candidates.length) pending.basisCandidates = candidates;
    if (goalId && this.goalManagerId && !entry.private) await this.request(request(this.id, this.goalManagerId, 'recordObservation', {
      goalId, operationId: `${task.id}:${task.step + 1}:prediction`,
      observation: { taskId: task.id, kind: 'prediction', step: task.step + 1, action: task.action?.action,
        expect: task.action?.expect ?? null, expectOutcome: task.action?.expectOutcome ?? null,
        patterns: action.patterns ?? [], basis: action.basis, execution: task.execution, predictedAt: pending.at,
        ...(confidence ? { confidence } : {}), contextKey: key,
        ...(candidates.length ? { basisCandidates: candidates } : {}) },
    }));
  }

  private async recordPrediction(entry: TaskEntry): Promise<void> {
    const task = entry.state;
    const predicted = entry.pendingPrediction?.step === task.step + 1 ? entry.pendingPrediction : undefined;
    const action = predicted?.action ?? task.action;
    const expect = typeof action?.expect === 'string' ? action.expect.trim() : '';
    if (!task.lastResult) return;

    const outcome = task.lastResult.success ? 'success' : 'failure';
    const expected = action?.expectOutcome;
    const verdict = expected === 'success' || expected === 'failure'
      ? expected === outcome ? 'supported' : 'contradicted'
      : 'unresolved';
    const actual = JSON.stringify({ outcome, data: task.lastResult.data, error: task.lastResult.error, payloadId: task.lastResult.payloadId });
    const stored = `${task.id}:step:${task.step + 1}`;
    // Observations live in the goal evidence ledger, not the five-slot bulk cache.
    const patterns = Array.isArray(action?.patterns) ? action.patterns.filter((p: any) => p && typeof p.id === 'string' && typeof p.why === 'string').map((p: any) => ({ id: p.id, applicationRef: predicted ? p.applicationRef : undefined, provenanceError: predicted ? p.provenanceError : 'No pre-action provenance captured', why: p.why.slice(0, 1000) })) : [];
    const context = predicted?.contextKey ? { confidence: predicted.confidence, contextKey: predicted.contextKey } : this.predictionContext(entry, action);
    (entry.predictions ??= []).push({
      execution: task.execution,
      step: task.step + 1, action: String(task.action?.action ?? 'unknown'),
      expect: expect.slice(0, AgentAbject.MAX_EXPECT_CHARS), outcome, verdict,
      predictedAt: predicted?.at, observedAt: Date.now(), verdictScope: 'operation-status', semanticVerdict: 'unresolved', patterns,
      ...(predicted && Array.isArray(predicted.action.basis) && predicted.action.basis.length ? { basis: predicted.action.basis as NonNullable<PredictionRecord['basis']> } : {}),
      ...(verdict === 'contradicted' ? { missed: true } : {}),
      actual: actual.slice(0, 2000), actualRef: stored,
      ...(context.confidence ? { confidence: context.confidence } : {}), contextKey: context.contextKey,
      ...(predicted?.basisCandidates?.length ? { basisCandidates: predicted.basisCandidates } : {}),
    });
    const goalId = entry.goalId ?? entry.incomingGoalId;
    if (goalId && this.goalManagerId && !entry.private) {
      await this.request(request(this.id, this.goalManagerId, 'recordObservation', {
        goalId, operationId: `${task.id}:${task.step + 1}`,
        observation: { taskId: task.id, ...entry.predictions!.at(-1), execution: task.execution, actual },
      }));
    }
    this.startStepJudgment(entry);
  }

  private addActionResultToConversation(entry: TaskEntry): void {
    const task = entry.state;
    if (!task.lastResult) return;

    const action = task.action;
    let resultStr: string;
    if (task.lastResult.success) {
      const body = JSON.stringify(task.lastResult.data) ?? 'ok';
      // Bulk handed over as `payload` was stored verbatim when the result
      // landed; show the structured part next to its handle.
      const storedHandle = task.lastResult.payloadId
        ? this.renderResultPayload(entry, task.lastResult)
        : undefined;
      if (storedHandle) {
        resultStr = `Action "${action?.action}" succeeded: ${body}\n${storedHandle}`;
      } else if (body.length > this.payloadHandleThreshold(entry)) {
        // No dedicated payload, but `data` itself is oversized: hold that.
        resultStr = `Action "${action?.action}" succeeded.\n${this.renderPayloadHandle(
          this.storePayload(entry, body, 'result'), body, 'result')}`;
      } else {
        resultStr = `Action "${action?.action}" succeeded: ${body}`;
      }
    } else {
      // On failure, include any partial `data` alongside the error. Callers
      // like Chat's `goal` action attach scratchpad/successful sub-task
      // results to the failure payload so the next think-step can still
      // use what was learned before the stall. Dropping data here causes
      // the LLM to synthesise generic "everything timed out" replies
      // instead of using the real findings.
      const errStr = String(task.lastResult.error ?? 'unknown error');
      const dataStr = task.lastResult.data !== undefined
        ? `\nPartial data (from sub-tasks that succeeded):\n${JSON.stringify(task.lastResult.data)?.slice(0, 30000) ?? ''}`
        : '';
      resultStr = `Action "${action?.action}" failed: ${errStr}${dataStr}`;
      if (task.lastResult.payloadId) resultStr += `\n${this.renderResultPayload(entry, task.lastResult) ?? 'Payload expired'}`;
    }

    // Put the agent's own prediction next to the outcome it was about. Seeing
    // the two side by side is what makes a miss legible: without it, a result
    // that quietly contradicts the plan reads as just another observation and
    // the wrong model survives to the next step.
    const expect = typeof action?.expect === 'string' ? action.expect.trim() : '';
    if (expect) {
      const stated = expect.slice(0, AgentAbject.MAX_EXPECT_CHARS);
      resultStr += task.lastResult.success
        ? `\n\nYou predicted: "${stated}"\nCompare that against the result above. When it holds, continue. When it diverges, say what actually happened and what it teaches you about this system in your next action's reasoning, then act on the corrected understanding.`
        : `\n\nYou predicted: "${stated}"\nThe action failed. If rejection was expected, that may support the prediction. Compare the actual evidence with your expectation, state what remains uncertain, and let the corrected understanding choose your next action.`;
    }

    const pageId = task.lastResult.payloadMode === 'page' ? task.lastResult.payloadId : undefined;
    const page = pageId ? this.renderResultPayload(entry, task.lastResult) : undefined;
    const rangeKey = this.pageRangeKey(action, task.lastResult.data);
    if (pageId && page) {
      requireNonEmpty(pageId, 'retainedPage payloadId');
      const compact = `[Action Result]\n${resultStr.replace(page, `[Previously read page retained as ${pageId}; reread with read_chunk id=${pageId}. Original request: ${JSON.stringify(action)}]\n${page.slice(0, 600)}\n[Page body omitted from active context.]`)}`;
      ensure(compact.includes(`read_chunk id=${pageId}`), 'retainedPage compact stub must include read_chunk recovery hint');
      ensure(!rangeKey || rangeKey.length > 0, 'retainedPage rangeKey must be non-empty when present');
      task.llmMessages.push({
        role: 'user',
        content: `[Action Result]\n${resultStr}`,
        retainedPage: { payloadId: pageId, ...(rangeKey ? { rangeKey } : {}), compact },
      });
      const pushed = task.llmMessages[task.llmMessages.length - 1];
      ensure(
        pushed.retainedPage?.payloadId === pageId && pushed.retainedPage.seen !== true,
        'new retainedPage must start unseen with matching payloadId',
      );
    } else {
      task.llmMessages.push({ role: 'user', content: `[Action Result]\n${resultStr}` });
    }
    this.traceArchiveFor(task)?.recordObservation({
      step: AgentAbject.traceStep(task.step),
      content: `[Action Result]\n${resultStr}`,
      phase: 'action_result',
    });
  }

  /** Whole-conversation byte budget used when the routed model's context
   *  window is unknown. 180k chars ≈ 45k tokens — small enough for almost
   *  any window, which is exactly why it is only the fallback: applied to a
   *  200k-token model it compacts at a quarter of capacity, and to a 32k
   *  local model it never fires at all. When the window IS known,
   *  resolveContextBudget derives the real thresholds from it. */
  private static readonly MAX_CONVERSATION_CHARS = FALLBACK_CONVERSATION_CHARS;
  // The budget for a known window (characters per token, the reply reserve,
  // and the soft and hard fractions) is conversationBudget in
  // src/llm/context-window.ts, shared with ObjectCreator.
  /** How many recent messages to keep verbatim after compression. Covers the
   *  current observation, the current action, and the prior action cycle. */
  private static readonly KEEP_RECENT_MESSAGES = 4;
  /** Per-observation cap applied at ingestion (head+tail slice); a floor, see observationLimit. */
  private static readonly MAX_OBSERVATION_CHARS = 60000;
  /** Below this an action result is not worth eliding — the stub and the
   *  retained head would cost nearly as much as the body. */
  private static readonly ELISION_MIN_CHARS = 2000;
  /** Head of an elided result kept verbatim, so the agent can still see what
   *  the action returned without recovering the whole body. */
  private static readonly ELISION_KEEP_CHARS = 600;
  /** Floor below which the budget enforcer stops shrinking a message. The
   *  byte path collapses the middle of the conversation to one summary first
   *  (compress keeps pinned + KEEP_RECENT_MESSAGES), so what the enforcer sees
   *  is a handful of messages and 4k each is far under the budget. */
  private static readonly TRUNCATION_FLOOR_CHARS = 4000;

  /** The conversation as the model receives it, without the runtime's bookkeeping on each message. */
  private static forModel(messages: AgentMessage[]): AgentMessage[] {
    require(Array.isArray(messages), 'forModel requires a messages array');
    const out: AgentMessage[] = messages.map(({ retainedPage: _page, elided: _elided, stepObservation: _step, ...message }) => message);
    ensure(out.length === messages.length, 'forModel must preserve message count');
    ensure(
      out.every(m => m.retainedPage === undefined && m.elided === undefined && m.stepObservation === undefined),
      'forModel must strip runtime bookkeeping fields before sending messages to the model',
    );
    return out;
  }

  private markConversationObserved(entry: TaskEntry): void {
    requireDefined(entry, 'entry');
    requireDefined(entry.state, 'entry.state');
    for (const message of entry.state.llmMessages) if (message.retainedPage) message.retainedPage.seen = true;
    ensure(
      entry.state.llmMessages.every(m => !m.retainedPage || m.retainedPage.seen === true),
      'markConversationObserved must mark every retainedPage in llmMessages as seen',
    );
  }

  /** Overflow recoveries allowed per task. One is enough when compaction can
   *  help; a second failure means the prompt is oversized in a part
   *  compaction cannot touch (a fat pinned system prompt), and retrying that
   *  forever is how a task burns its whole budget on 400s. */
  private static readonly MAX_OVERFLOW_RECOVERIES = 2;

  /**
   * Compact hard and retry a request the model refused for length.
   *
   * The estimate that sized the budget is a proxy — characters per token
   * varies by tokenizer and by content — so a conversation can clear the
   * local budget and still be rejected. That is a recoverable condition and
   * the harness knows how to fix it, so recover rather than spending the
   * step. Compaction targets half the failing budget, because landing just
   * under the limit that was just refused invites a second refusal.
   */
  private compactionBreakerFor(entry: TaskEntry): CompactionCircuitBreaker {
    if (!entry.compactionBreaker) {
      entry.compactionBreaker = new CompactionCircuitBreaker();
    }
    return entry.compactionBreaker;
  }

  private async recoverFromOverflow(
    entry: TaskEntry,
    original: ReturnType<typeof request>,
    budget: { soft: number; hard: number; windowTokens?: number },
    cause: unknown,
  ): Promise<LLMThinkResult> {
    const breaker = this.compactionBreakerFor(entry);
    breaker.recordContextOverflow();
    const used = (entry.overflowRecoveries ?? 0) + 1;
    entry.overflowRecoveries = used;
    const agentName = this.registeredAgents.get(entry.agentId)?.name ?? 'Unknown';
    if (used > AgentAbject.MAX_OVERFLOW_RECOVERIES) {
      log.warn(`[${agentName}] Context overflow after ${used - 1} recoveries — the oversized part is not compactable`);
      throw cause;
    }

    const target = Math.max(Math.floor(budget.hard / 2), AgentAbject.TRUNCATION_FLOOR_CHARS * 4);
    log.warn(
      `[${agentName}] Context overflow${budget.windowTokens ? ` on a ${budget.windowTokens}-token window` : ''} ` +
      `— recompacting to ${target} chars and retrying (attempt ${used})`,
    );
    await this.trimConversation(entry, { soft: Math.floor(target * 0.7), hard: target });

    const retry = request(this.id, this.llmId!, 'stream', {
      ...(original.payload as Record<string, unknown>),
      messages: AgentAbject.forModel(entry.state.llmMessages),
    });
    this.streamingEntries.set(retry.header.messageId, entry);
    const sent = { count: entry.state.llmMessages.length, chars: conversationTextChars(entry.state.llmMessages) };
    try {
      const result = await this.request<LLMThinkResult>(retry, 120000);
      entry.state.execution = result.execution;
      this.markConversationObserved(entry);
      this.anchorContext(entry, sent, result.usage);
      this.recordTurnTelemetry(entry, result.usage, result.execution?.model);
      breaker.recordTurnSuccess();
      return result;
    } catch (retryErr) {
      if (classifyProviderFault(retryErr) === 'context_overflow' || isContextOverflowError(retryErr)) {
        breaker.recordContextOverflow({ afterCompaction: true });
      }
      throw retryErr;
    } finally {
      this.streamingEntries.delete(retry.header.messageId);
    }
  }

  private async recoverFromImageRejection(
    entry: TaskEntry,
    original: ReturnType<typeof request>,
    cause: unknown,
  ): Promise<LLMThinkResult> {
    const msgs = entry.state.llmMessages as unknown as HealableMessage[];
    if (!hasImageParts(msgs)) {
      throw cause;
    }
    const stripped = stripImages(msgs);
    entry.state.llmMessages = stripped.messages as unknown as AgentMessage[];
    const agentName = this.registeredAgents.get(entry.agentId)?.name ?? 'Unknown';
    log.warn(`[${agentName}] Provider rejected image content — stripped image parts and retrying`);

    const retry = request(this.id, this.llmId!, 'stream', {
      ...(original.payload as Record<string, unknown>),
      messages: AgentAbject.forModel(entry.state.llmMessages),
    });
    this.streamingEntries.set(retry.header.messageId, entry);
    const sent = { count: entry.state.llmMessages.length, chars: conversationTextChars(entry.state.llmMessages) };
    try {
      const result = await this.request<LLMThinkResult>(retry, 120000);
      entry.state.execution = result.execution;
      this.markConversationObserved(entry);
      this.anchorContext(entry, sent, result.usage);
      this.recordTurnTelemetry(entry, result.usage, result.execution?.model);
      entry.compactionBreaker?.recordTurnSuccess();
      return result;
    } finally {
      this.streamingEntries.delete(retry.header.messageId);
    }
  }

  private async recoverFromRoleOrderFault(
    entry: TaskEntry,
    original: ReturnType<typeof request>,
    route: { provider?: string; model?: string },
    cause: unknown,
  ): Promise<LLMThinkResult> {
    const originalMsgs = entry.state.llmMessages as unknown as HealableMessage[];
    const beforeSig = JSON.stringify(originalMsgs);
    const targetModelKey = route.provider || route.model
      ? {
        ...(route.provider ? { provider: route.provider } : {}),
        ...(route.model ? { model: route.model } : {}),
      }
      : undefined;
    let healed = repairToolPairs(stripReasoning(originalMsgs, targetModelKey).messages).messages;
    if (JSON.stringify(healed) === beforeSig && targetModelKey !== undefined) {
      healed = repairToolPairs(stripReasoning(originalMsgs).messages).messages;
    }
    if (JSON.stringify(healed) === beforeSig) {
      throw cause;
    }
    entry.state.llmMessages = healed as unknown as AgentMessage[];
    const agentName = this.registeredAgents.get(entry.agentId)?.name ?? 'Unknown';
    log.warn(`[${agentName}] Provider rejected message role order or reasoning blocks — healed conversation and retrying`);

    const retry = request(this.id, this.llmId!, 'stream', {
      ...(original.payload as Record<string, unknown>),
      messages: AgentAbject.forModel(entry.state.llmMessages),
    });
    this.streamingEntries.set(retry.header.messageId, entry);
    const sent = { count: entry.state.llmMessages.length, chars: conversationTextChars(entry.state.llmMessages) };
    try {
      const result = await this.request<LLMThinkResult>(retry, 120000);
      entry.state.execution = result.execution;
      this.markConversationObserved(entry);
      this.anchorContext(entry, sent, result.usage);
      this.recordTurnTelemetry(entry, result.usage, result.execution?.model);
      entry.compactionBreaker?.recordTurnSuccess();
      return result;
    } finally {
      this.streamingEntries.delete(retry.header.messageId);
    }
  }

  private recordTurnTelemetry(
    entry: TaskEntry,
    usage: LLMThinkResult['usage'],
    model?: string,
  ): void {
    if (
      !usage
      || !Number.isFinite(usage.inputTokens)
      || !Number.isFinite(usage.outputTokens)
      || usage.inputTokens < 0
      || usage.outputTokens < 0
    ) {
      return;
    }
    if (!entry.telemetry) {
      entry.telemetry = new TaskTelemetryAccumulator();
    }
    const now = Date.now();
    const sample: TurnTelemetrySample = {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      ...(usage.cacheReadTokens !== undefined && Number.isFinite(usage.cacheReadTokens) && usage.cacheReadTokens >= 0
        ? { cacheReadTokens: usage.cacheReadTokens }
        : {}),
      ...(usage.cacheWriteTokens !== undefined && Number.isFinite(usage.cacheWriteTokens) && usage.cacheWriteTokens >= 0
        ? { cacheWriteTokens: usage.cacheWriteTokens }
        : {}),
      ...(usage.reasoningTokens !== undefined && Number.isFinite(usage.reasoningTokens) && usage.reasoningTokens >= 0
        ? { reasoningTokens: usage.reasoningTokens }
        : {}),
      ...(usage.costUsd !== undefined && Number.isFinite(usage.costUsd) && usage.costUsd >= 0
        ? { costUsd: usage.costUsd }
        : {}),
      ...(model ? { model } : {}),
      timestampMs: now,
    };
    const snap = entry.telemetry.record(sample);
    entry.state.telemetry = snap;
    entry.state.resourceFooter = entry.telemetry.formatFooter(now);
  }

  private telemetryFields(
    entry: TaskEntry,
  ): { telemetry: TaskTelemetrySnapshot; resourceFooter: string } | Record<string, never> {
    if (!entry.telemetry) return {};
    const now = Date.now();
    const telemetry = entry.telemetry.snapshot(now);
    const resourceFooter = entry.telemetry.formatFooter(now);
    entry.state.telemetry = telemetry;
    entry.state.resourceFooter = resourceFooter;
    return { telemetry, resourceFooter };
  }

  private traceArchiveFor(task: AgentTaskState): TaskTraceArchive | undefined {
    return typeof task.id === 'string' && task.id.length > 0
      ? this.traceArchives.getOrCreate(task.id)
      : undefined;
  }

  private static traceStep(step: unknown): number {
    return typeof step === 'number' && Number.isFinite(step) && step >= 0
      ? Math.floor(step)
      : 0;
  }

  /**
   * Pin the provider's prompt count to the messages it was sent. A call that
   * reported no usage leaves the previous anchor in place: a stale anchor
   * still calibrates better than no anchor, and the prefix check keeps it
   * from being trusted as an exact count once the messages under it change.
   */
  private anchorContext(entry: TaskEntry, sent: { count: number; chars: number }, usage: LLMThinkResult['usage']): void {
    const promptTokens = promptTokensOf(usage);
    if (promptTokens === undefined || sent.count === 0 || sent.chars === 0) return;
    entry.contextAnchor = { promptTokens, prefixCount: sent.count, prefixChars: sent.chars };
  }

  /**
   * Character budgets for the model this step will actually run on.
   *
   * A fixed budget is wrong in both directions: too small for a large
   * window (paying compaction for capacity that was there) and too large
   * for a small one (never firing, so the provider rejects the prompt
   * instead). So derive it from the routed model's own window, and fall
   * back to the fixed constant only when nothing reports one — an unknown
   * window is not a small window, and guessing either way is worse than
   * keeping today's behavior.
   */
  private async resolveContextBudget(
    route: { tier: 'smart' | 'balanced' | 'code'; provider?: string; model?: string },
  ): Promise<{ soft: number; hard: number; windowTokens?: number }> {
    // A vision fallback overrides provider+model for this step, so its
    // window is the one that binds, not the nominal tier's.
    const ask = route.provider && route.model ? { provider: route.provider, model: route.model } : { tier: route.tier };
    const key = JSON.stringify(ask);
    const now = Date.now();
    const hit = this.contextBudgets.get(key);
    if (hit && now - hit.at < AgentAbject.TIER_CAPS_TTL_MS) return hit.budget;
    try {
      this.llmId = await this.cachedDepOrThrow('LLM', this.llmId);
      const answer = await this.request<{ windowTokens: number | null; soft: number; hard: number }>(
        request(this.id, this.llmId!, 'getContextBudget', ask), 10000);
      const budget = { soft: answer.soft, hard: answer.hard, ...(answer.windowTokens ? { windowTokens: answer.windowTokens } : {}) };
      this.contextBudgets.set(key, { budget, at: now });
      return budget;
    } catch {
      return hit?.budget ?? conversationBudget(null);
    }
  }

  private async trimConversation(entry: TaskEntry, budget?: { soft: number; hard: number }): Promise<void> {
    requireDefined(entry, 'entry');
    requireDefined(entry.state, 'entry.state');
    require(Array.isArray(entry.state.llmMessages), 'task.llmMessages must be an array');
    const task = entry.state;
    const { soft: softBudget, hard: hardBudget } = budget ?? {
      soft: Math.floor(AgentAbject.MAX_CONVERSATION_CHARS * (SOFT_BUDGET_FRACTION / HARD_BUDGET_FRACTION)),
      hard: AgentAbject.MAX_CONVERSATION_CHARS,
    };
    require(softBudget > 0 && hardBudget >= softBudget, 'trimConversation requires 0 < softBudget <= hardBudget');
    const maxMsgs = entry.config.maxConversationMessages;
    require(maxMsgs >= 1, 'maxConversationMessages must be positive');
    // pinnedMessageCount was written when the prompt was one system message,
    // so it counts that message plus the opening turns. Splitting the prompt
    // in two would otherwise silently cost one pinned turn: re-express it as
    // "every system message, plus the same number of real turns as before".
    const systemCount = entry.systemMessageCount ?? 1;
    const pinnedTurns = Math.max(0, entry.config.pinnedMessageCount - 1);
    const pinnedCount = Math.min(systemCount + pinnedTurns, task.llmMessages.length);

    requireNonNegative(pinnedCount, 'pinnedCount');
    // 1. Count cap — cheap, always apply first.
    if (task.llmMessages.length > maxMsgs) {
      const pinned = task.llmMessages.slice(0, pinnedCount);
      const recent = task.llmMessages.slice(-(maxMsgs - pinnedCount));
      task.llmMessages = [...pinned, ...recent];
      if (maxMsgs >= pinnedCount) {
        ensure(task.llmMessages.length <= maxMsgs, 'count cap must enforce maxConversationMessages');
      }
    }

    const tailStart = this.protectedTailStart(task.llmMessages, pinnedCount);
    const canRecoverPage = (payloadId: string): boolean =>
      Boolean(entry.payloads?.some(p => p.id === payloadId) || entry.archivedPayloads?.[payloadId]);

    // 1b. Supersede exact duplicate range re-reads: when a newer message holds
    //     the exact same file/resource slice, collapse the older seen copy
    //     immediately while leaving distinct slices intact in active context.
    const latestRangeIndex = new Map<string, number>();
    for (let i = pinnedCount; i < task.llmMessages.length; i++) {
      const key = task.llmMessages[i].retainedPage?.rangeKey;
      if (key) latestRangeIndex.set(key, i);
    }
    for (let i = pinnedCount; i < task.llmMessages.length; i++) {
      const message = task.llmMessages[i];
      const rp = message.retainedPage;
      if (rp?.seen && rp.rangeKey && (latestRangeIndex.get(rp.rangeKey) ?? -1) > i && canRecoverPage(rp.payloadId)) {
        message.content = rp.compact;
        delete message.retainedPage;
      }
    }
    for (let i = pinnedCount; i < task.llmMessages.length; i++) {
      const rp = task.llmMessages[i].retainedPage;
      if (rp?.seen && rp.rangeKey && canRecoverPage(rp.payloadId)) {
        ensure(
          latestRangeIndex.get(rp.rangeKey) === i,
          'duplicate seen retainedPage with recoverable payload must be superseded by its latest rangeKey occurrence',
        );
      }
    }

    // Size against the budget from the provider's own count where one is
    // pinned to the current messages (see contextAnchor); characters alone
    // are only a proxy, and the model's tokenizer is the authority on how
    // much of the window this conversation actually occupies.
    const measure = () => anchoredConversationChars(task.llmMessages, entry.contextAnchor, CHARS_PER_TOKEN);

    // 2a. Budget-gated FIFO collapse of seen retained pages: keep distinct
    //     file/output slices verbatim while under softBudget so multi-slice
    //     work does not evict earlier slices after one turn; when over budget,
    //     collapse the oldest seen pages first just until back under budget.
    if (measure().chars > softBudget) {
      for (let i = pinnedCount; i < tailStart && measure().chars > softBudget; i++) {
        const message = task.llmMessages[i];
        if (message.retainedPage?.seen && canRecoverPage(message.retainedPage.payloadId)) {
          message.content = message.retainedPage.compact;
          delete message.retainedPage;
        }
      }
      if (measure().chars > softBudget) {
        for (let i = pinnedCount; i < tailStart; i++) {
          const rp = task.llmMessages[i].retainedPage;
          ensure(
            !(rp?.seen && canRecoverPage(rp.payloadId)),
            'when still over softBudget after FIFO collapse, no recoverable seen retainedPage may remain before protectedTailStart',
          );
        }
      }
    }

    // 2b. Soft threshold — cheap deterministic elision, no LLM call. Bulky
    //     action results in the middle region become stubs that say how much
    //     was removed and how to get it back. Doing this first is what keeps
    //     the expensive summarizer from running at all in most conversations:
    //     elision reclaims the same bytes for nothing, and a stub the agent
    //     can reverse loses less than a summary it cannot.
    const before = measure();
    if (before.chars > softBudget) {
      log.info(`trimConversation: ${before.chars} budget chars (${before.basis}; raw ${conversationTextChars(task.llmMessages)}) over soft ${softBudget} — eliding`);
      this.elideMiddleObservations(entry, pinnedCount);
    }

    // 3. Hard threshold — only now is an LLM pass worth its cost. Delegate
    //    to the LLM object's `compress`: it split-distills oversized
    //    messages with the fast tier, folds the middle into the running
    //    structured summary, and falls back to deterministic truncation
    //    internally.
    const after = measure();
    if (after.chars <= hardBudget) {
      return;
    }
    log.info(`trimConversation: ${after.chars} budget chars (${after.basis}; raw ${conversationTextChars(task.llmMessages)}) over hard ${hardBudget} — compacting`);

    const dropMiddleLocally = (strategy: string): void => {
      const keepRecent = AgentAbject.KEEP_RECENT_MESSAGES;
      const middleEnd = Math.max(pinnedCount, task.llmMessages.length - keepRecent);
      if (middleEnd > pinnedCount) {
        const dropped = middleEnd - pinnedCount;
        task.llmMessages = [
          ...task.llmMessages.slice(0, pinnedCount),
          { role: 'user', content: `[Earlier context dropped: ${dropped} messages elided to fit context budget]` },
          ...task.llmMessages.slice(middleEnd),
        ];
        this.traceArchiveFor(task)?.recordCompaction({
          step: AgentAbject.traceStep(task.step),
          strategy,
          archivedRange: { fromIndex: pinnedCount, toIndex: middleEnd },
        });
      }
    };

    const breaker = this.compactionBreakerFor(entry);
    const decision = breaker.canCompact();
    if (!decision.allowed) {
      log.warn(`trimConversation: compaction circuit breaker tripped (${decision.reason ?? 'tripped'}) — skipping LLM.compress and falling back to local truncation`);
      dropMiddleLocally('circuit_breaker_local_drop');
    } else {
      try {
        this.llmId = await this.cachedDepOrThrow('LLM', this.llmId);
        const result = await this.request<{ messages: typeof task.llmMessages; originalChars: number; compressedChars: number; methods: string[] }>(
          request(this.id, this.llmId, 'compress', {
            messages: task.llmMessages,
            onBehalfOf: this.registeredAgents.get(entry.agentId)?.name,
            goalId: entry.config.budgetGoalId ?? entry.goalId ?? entry.incomingGoalId, taskId: entry.state.id,
            ...(entry.private ? { private: true } : {}),
            options: {
              targetChars: hardBudget,
              pinnedCount,
              keepRecent: AgentAbject.KEEP_RECENT_MESSAGES,
              taskHint: entry.state.task,
            },
          }),
          120000,
        );
        task.llmMessages = result.messages;
        const beforeChars = Number.isFinite(result.originalChars) && result.originalChars > 0
          ? result.originalChars
          : Math.max(1, after.chars);
        const afterChars = Number.isFinite(result.compressedChars) && result.compressedChars >= 0
          ? result.compressedChars
          : Math.max(0, conversationTextChars(result.messages));
        const tripState = breaker.recordCompactionSuccess(beforeChars, afterChars);
        if (tripState.tripped) {
          log.warn(`trimConversation: compaction circuit breaker tripped (${tripState.reason ?? 'insufficient reduction'}) — subsequent compactions will use local truncation`);
        }
        this.traceArchiveFor(task)?.recordCompaction({
          step: AgentAbject.traceStep(task.step),
          strategy: result.methods.length > 0 ? result.methods.join('+') : 'llm_compress',
          ...(Number.isFinite(result.originalChars) ? { beforeTokens: Math.max(0, Math.ceil(result.originalChars / 4)) } : {}),
          ...(Number.isFinite(result.compressedChars) ? { afterTokens: Math.max(0, Math.ceil(result.compressedChars / 4)) } : {}),
        });
        log.info(`trimConversation: compressed ${result.originalChars} → ${result.compressedChars} chars (${result.methods.join('+')})`);
      } catch (err) {
        breaker.recordCompactionFailure(err);
        // Compression unavailable (LLM gone, timeout) — losing raw history
        // beats a 400. Drop the middle block, then enforce the budget locally.
        log.warn(`trimConversation: compress failed (${err instanceof Error ? err.message : String(err)}) — falling back to local truncation`);
        dropMiddleLocally('local_drop_middle');
      }
    }

    // 4. Budget guarantee, no matter which path ran above. Deterministically
    //    shrink the largest messages, wherever they sit (a fat system prompt
    //    or a fat message in the keep-recent window is exactly how a
    //    3.1M-char prompt once reached the API as a 400).
    enforceConversationCharBudget(
      task.llmMessages,
      hardBudget,
      AgentAbject.TRUNCATION_FLOOR_CHARS,
    );
  }

  /**
   * Replace bulky action-result bodies in the middle region with stubs.
   *
   * Deterministic and free — no LLM call — which is the whole point: run
   * this at the soft threshold and most conversations never reach the
   * summarizer at all. Only the middle is touched; the pinned preamble and
   * the recent window stay verbatim, because those are what the model is
   * actually reasoning over right now.
   *
   * The stub says how much was removed and how to get it back, so this is
   * reversible where a payload exists and honest where it doesn't. Messages
   * carrying a retainedPage are left to the runtime-owned collapse above,
   * which has a better replacement than a generic stub.
   */
  /**
   * Canonical key identifying a deterministic read slice so an exact duplicate
   * re-read can supersede its stale earlier copy without evicting distinct slices.
   */
  private pageRangeKey(action: AgentAction | undefined, resultData?: unknown): string | undefined {
    if (!action) return undefined;
    const data = resultData && typeof resultData === 'object' ? resultData as Record<string, unknown> : undefined;
    if (action.action === 'read_draft' && typeof data?.draftSlice === 'string') {
      return JSON.stringify(['read_draft', data.draftSlice]);
    }
    if (action.action === 'read') {
      const filePath = (typeof data?.path === 'string' && data.path.trim())
        || (typeof action.path === 'string' && action.path.trim())
        || '';
      if (!filePath) return undefined;
      const offset = typeof data?.offset === 'number' ? data.offset : (typeof action.offset === 'number' ? action.offset : 1);
      const limit = typeof data?.lines === 'number' ? data.lines : (typeof action.limit === 'number' ? action.limit : null);
      const key = JSON.stringify(['read', filePath, offset, limit]);
      ensure(key.length > 0, 'pageRangeKey must return a non-empty canonical key');
      return key;
    }
    if (action.action === 'read_output' && typeof action.id === 'string') {
      const key = JSON.stringify(['read_output', action.id, action.offset ?? 0, action.length ?? null]);
      ensure(key.length > 0, 'pageRangeKey must return a non-empty canonical key');
      return key;
    }
    if (action.action === 'read_chunk' && typeof action.id === 'string') {
      const key = JSON.stringify(['read_chunk', action.id, action.offset ?? 0, action.length ?? null, action.grep ?? null, Boolean(action.outline)]);
      ensure(key.length > 0, 'pageRangeKey must return a non-empty canonical key');
      return key;
    }
    return undefined;
  }

  /**
   * Start index of the protected recent tail that trim/elision will not collapse.
   * Keeps at least KEEP_RECENT_MESSAGES, and when that boundary splits a batch of
   * consecutive non-assistant messages from a single assistant turn, extends back
   * to include the whole batch so sibling batched reads survive together.
   */
  private protectedTailStart(messages: AgentMessage[], pinnedCount: number): number {
    requireDefined(messages, 'messages');
    requireNonNegative(pinnedCount, 'pinnedCount');
    require(pinnedCount <= messages.length, 'pinnedCount must not exceed messages.length');
    const baselineStart = Math.max(pinnedCount, messages.length - AgentAbject.KEEP_RECENT_MESSAGES);
    let start = baselineStart;
    if (start > pinnedCount && messages[start]?.role !== 'assistant') {
      let cursor = start;
      while (cursor > pinnedCount && messages[cursor - 1]?.role !== 'assistant') {
        cursor--;
      }
      if (cursor > pinnedCount && messages[cursor - 1]?.role === 'assistant') {
        start = cursor;
      }
    }
    ensure(
      start >= pinnedCount && start <= baselineStart,
      'protectedTailStart must lie within [pinnedCount, max(pinnedCount, len - KEEP_RECENT_MESSAGES)]',
    );
    ensure(
      start === pinnedCount
        || messages[start]?.role === 'assistant'
        || messages[start - 1]?.role === 'assistant'
        || !messages.slice(pinnedCount, start).some(m => m.role === 'assistant'),
      'protectedTailStart must not split a trailing batch of non-assistant messages',
    );
    return start;
  }

  private elideMiddleObservations(entry: TaskEntry, pinnedCount: number): void {
    requireDefined(entry, 'entry');
    const messages = entry.state.llmMessages;
    requireNonNegative(pinnedCount, 'pinnedCount');
    require(pinnedCount <= messages.length, 'pinnedCount must not exceed llmMessages.length');
    const middleEnd = this.protectedTailStart(messages, pinnedCount);
    const liveIds = entry.payloads?.map(p => p.id) ?? [];
    const archivedIds = entry.archivedPayloads ? Object.keys(entry.archivedPayloads) : [];
    const candidateIds = [...new Set([...liveIds, ...archivedIds])].sort((a, b) => b.length - a.length);
    ensure(
      archivedIds.every(id => candidateIds.includes(id)),
      'elideMiddleObservations must consider archived payload ids for recovery hints',
    );
    for (let i = pinnedCount; i < middleEnd; i++) {
      const message = messages[i];
      if (message.retainedPage || message.elided) continue;
      const text = typeof message.content === 'string' ? message.content : '';
      if (text.length < AgentAbject.ELISION_MIN_CHARS) continue;
      // Only action results are safe to elide: an observation or a steering
      // message is the runtime talking to the agent, and the agent's own
      // turns carry the decisions the summary would otherwise have to
      // reconstruct.
      if (!text.startsWith('[Action Result]')) continue;

      const payloadId = candidateIds.find(id => {
        const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`).test(text);
      });
      const lines = text.split('\n').length;
      const recovery = payloadId
        ? `Use {"action":"read_chunk","id":"${payloadId}"} for the full output.`
        : 'Re-run the action if you need it again.';
      message.content = `[Action result elided: ${lines} lines / ${text.length} chars. ${recovery}]\n${text.slice(0, AgentAbject.ELISION_KEEP_CHARS)}`;
      message.elided = true;
      ensure(
        !message.retainedPage && message.elided === true,
        'elided message must be marked elided and must not be a retainedPage',
      );
      if (payloadId) {
        ensure(
          typeof message.content === 'string' && message.content.includes(`"id":"${payloadId}"`),
          'elided message referencing a known payload must include its read_chunk recovery hint',
        );
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // Action Parsing
  // ═══════════════════════════════════════════════════════════════════

  /** Maximum consecutive unparseable LLM responses before we force a terminal fail. */
  private static readonly MAX_PARSE_FAILURES = 2;
  /** Reparse retries per task that do not consume step budget (see the _reparse sentinel). */
  private static readonly FREE_REPARSE_STEPS = 10;
  /** Maximum consecutive empty LLM responses before we force a terminal fail. */
  private static readonly MAX_EMPTY_RESPONSES = 3;

  /** Maximum re-emit attempts for a terminal action cut off mid-generation. */
  private static readonly MAX_TRUNCATION_RETRIES = 1;

  /**
   * A stream that ends with NO finish frame is only suspected truncated when
   * it carried at least this much content — a short reply without a finish
   * frame is more likely a provider quirk than a cut-off generation.
   */
  private static readonly TRUNCATION_SUSPECT_MIN_CHARS = 2000;

  /**
   * Handle a terminal action recovered from a truncated (cut-off) response.
   * Returns a `_reparse` sentinel to request a complete re-emit, or null to
   * proceed with the action. On the final attempt the partial content is kept
   * (so the user sees something) but marked as cut off rather than passed off
   * as a complete reply. Non-terminal actions are left to fail/observe normally.
   */
  /**
   * @param cutOff true when the stream really ended early; false when the
   *   text arrived complete but its JSON had to be salvaged.
   */
  private handleTruncatedAction(entry: TaskEntry, parsed: AgentAction, cutOff = true): AgentAction | null {
    const terminal = entry.config.terminalActions[parsed.action];
    if (!terminal) return null;

    entry.truncationRetries = (entry.truncationRetries ?? 0) + 1;
    if (entry.truncationRetries <= AgentAbject.MAX_TRUNCATION_RETRIES) {
      // Name the actual fault. Telling a model that finished cleanly it was
      // "cut off" and should be "more concise" asks it to shorten an answer
      // that was the right length, when the real problem was a raw line
      // break inside a JSON string.
      const correction = cutOff
        ? `[Error] Your "${parsed.action}" response was cut off mid-generation (the output ended incompletely or hit the length limit). Re-emit the COMPLETE action as a single \`\`\`json block. If the content is long, make it more concise so it finishes within the limit rather than getting truncated again.`
        : `[Error] Your "${parsed.action}" response arrived complete but its JSON did not parse, so it had to be guessed at. The usual cause is a real line break inside a string: every newline in a string value must be written \\n. Re-emit the same content, same length, as one valid \`\`\`json block.`;
      entry.state.llmMessages.push({ role: 'user', content: correction });
      return {
        action: '_reparse',
        reasoning: `Retrying ${cutOff ? 'truncated' : 'malformed'} "${parsed.action}" terminal (attempt ${entry.truncationRetries}/${AgentAbject.MAX_TRUNCATION_RETRIES})`,
      };
    }

    // Retries exhausted: ship the partial content rather than nothing, but mark
    // it so a cut-off reply is never mistaken for a complete one.
    for (const field of (terminal.resultFields ?? [])) {
      const val = parsed[field];
      if (typeof val === 'string' && val.trim().length > 0) {
        parsed[field] = `${val}\n\n_(Response was cut off.)_`;
        break;
      }
    }
    entry.truncationRetries = 0;
    return null;
  }

  /**
   * Returns null if the parsed action has acceptable content, or a `_reparse`
   * sentinel (or terminal error) if the agent should be asked to try again.
   *
   * Currently checks: terminal actions whose configured `resultFields` are all
   * missing or empty. Example: `clarify` is registered with `resultFields:
   * ['question']`; an LLM that emits `{"action": "clarify"}` with no question
   * would succeed silently and the user would see nothing. We reject such
   * empty terminals and ask the LLM to fill in at least one field.
   */
  /**
   * Normalize common success-terminal aliases into the canonical `result`
   * field before content validation and downstream result extraction.
   */
  private normalizeTerminalResultAlias(entry: TaskEntry, parsed: AgentAction): void {
    const terminal = entry.config.terminalActions[parsed.action];
    if (!terminal || terminal.type !== 'success' || !(terminal.resultFields ?? []).includes('result')) return;

    const hasContent = (value: unknown): boolean => {
      if (value === undefined || value === null) return false;
      if (typeof value === 'string') return value.trim().length > 0;
      if (typeof value === 'object') {
        if (Array.isArray(value)) return value.length > 0;
        return Object.keys(value as object).length > 0;
      }
      return true;
    };

    if (hasContent(parsed.result)) return;
    for (const alias of ['text', 'content', 'message'] as const) {
      if (!hasContent(parsed[alias])) continue;
      parsed.result = parsed[alias];
      log.info(`[parse] normalized terminal "${parsed.action}" field "${alias}" to "result"`);
      return;
    }
  }

  private validateActionContent(entry: TaskEntry, parsed: AgentAction): AgentAction | null {
    const terminal = entry.config.terminalActions[parsed.action];
    if (!terminal) return null;
    const fields = terminal.resultFields ?? [];
    if (fields.length === 0) return null;

    const hasContent = fields.some(field => {
      const val = parsed[field];
      if (val === undefined || val === null) return false;
      if (typeof val === 'string') return val.trim().length > 0;
      // Object / array / number / boolean — present but maybe empty:
      if (typeof val === 'object') {
        if (Array.isArray(val)) return val.length > 0;
        return Object.keys(val as object).length > 0;
      }
      return true;
    });
    if (hasContent) return null;

    // Narration counts as content, because we asked for it there. Every
    // agent is told "narration belongs inside the action's reasoning field,
    // where it is read and kept", and the default terminal config already
    // accepts `reasoning` for `done` — so an agent that narrates its finish
    // and leaves `result` empty has followed the instructions, and throwing
    // the turn away to ask for the same words in a different slot spends a
    // call to gain nothing. Promote it into the field the callers read.
    //
    // The exception is a terminal whose content is a question put to the
    // user: narration explains a decision, and "I should ask where they
    // live" is not a question anyone can answer, so those still re-ask.
    const narration = typeof parsed.reasoning === 'string' ? parsed.reasoning.trim() : '';
    if (narration.length > 0 && !terminal.ownContentRequired) {
      parsed[fields[0]] = narration;
      return null;
    }

    entry.parseFailures = (entry.parseFailures ?? 0) + 1;
    if (entry.parseFailures <= AgentAbject.MAX_PARSE_FAILURES) {
      const fieldList = fields.map(f => `"${f}"`).join(', ');
      const example = parsed.action === 'done' && fields.includes('result')
        ? '{"action":"done","result":"..."}'
        : JSON.stringify({ action: parsed.action, [fields[0]]: `...` });
      const correction = `[Error] Your "${parsed.action}" action arrived with no content in any of the required fields (${fieldList}). At least one must be a non-empty string (or non-empty object/array). Without it the user sees nothing. Re-emit the action with the field populated, e.g.:\n\`\`\`json\n${example}\n\`\`\``;
      entry.state.llmMessages.push({ role: 'user', content: correction });
      return { action: '_reparse', reasoning: `Retrying empty "${parsed.action}" terminal (attempt ${entry.parseFailures}/${AgentAbject.MAX_PARSE_FAILURES})` };
    }

    // Retries exhausted — fall back to the agent's error terminal so the
    // caller hears about the failure instead of getting silent success.
    const errorTerminal = Object.entries(entry.config.terminalActions).find(([, v]) => v.type === 'error')?.[0];
    const reason = `LLM emitted "${parsed.action}" with empty content in all required fields (${fields.join(', ')}) ${entry.parseFailures} times in a row; aborting.`;
    if (errorTerminal) {
      return { action: errorTerminal, reason, error: reason };
    }
    entry.state.error = reason;
    return { action: '_reparse_abort', reasoning: reason };
  }

  private parseAction(entry: TaskEntry, content: string, streamTruncated = false): AgentAction {
    // Extract a parsed action from the content (try several wrapper shapes).
    // `repaired` is set when the action was salvaged from incomplete JSON
    // (suffix-closing or regex extraction) — a strong truncation signal even
    // when the provider didn't report stop_reason.
    let parsed: AgentAction | null = null;
    let repaired = false;
    const take = (r: { action: AgentAction; repaired: boolean } | null) => {
      if (r && !parsed) { parsed = r.action; repaired = r.repaired; }
    };

    // Every parse replaces the batch queue — a stale queue from a previous
    // turn must never drain against a newer LLM decision.
    entry.pendingActions = undefined;

    // 1. String-aware balanced-brace extraction — the robust primary path.
    //    Handles action JSON whose string values contain ``` code fences or
    //    `{`/`}` characters, which the lazy ```json fence regex below would
    //    mis-cut at the first inner fence (turning a complete reply into a
    //    truncated one). Skipped strings/escapes mean inner fences and braces
    //    don't confuse the scan.
    //    The LLM may batch several independent actions in one response; the
    //    first is returned as usual and the rest queue for the drain path.
    const balancedObjects = this.extractAllBalancedJson(content);
    const balanced = balancedObjects[0] ?? null;
    if (balanced) take(this.tryParseActionJson(balanced));
    const primaryFromBalancedScan = parsed !== null;

    // 2. Fenced ```json block (lazy — fine once balanced extraction has had
    //    first refusal, used mainly when there is no balanced object to find).
    if (!parsed) {
      const jsonMatch = content.match(/```json\s*([\s\S]*?)```/);
      if (jsonMatch) take(this.tryParseActionJson(jsonMatch[1].trim()));
    }
    // 3. Unclosed ```json fence (genuinely truncated mid-block).
    if (!parsed) {
      const unclosedMatch = content.match(/```json\s*([\s\S]*)/);
      if (unclosedMatch) take(this.tryParseActionJson(unclosedMatch[1].trim()));
    }
    // 4. Whole content as a last resort.
    if (!parsed) {
      take(this.tryParseActionJson(content));
    }
    // 5. The model's own tool-call markup: the action is plain, so read it.
    const toolCalls = parsed ? [] : AgentAbject.parseToolCallMarkup(content);
    if (toolCalls.length > 0) {
      take({ action: toolCalls[0], repaired: false });
      log.info(`[parse] read tool-call markup as action "${toolCalls[0].action}"${toolCalls.length > 1 ? ` (+${toolCalls.length - 1} more)` : ''}`);
    }

    if (parsed) {
      // A terminal action salvaged from a cut-off stream carries incomplete
      // text/result. Re-prompt for a complete re-emit (then fall back to the
      // partial with a visible marker) BEFORE the empty-content check, so a
      // half-message is never silently promoted to a successful reply.
      if (streamTruncated || repaired) {
        const truncatedHandling = this.handleTruncatedAction(entry, parsed, streamTruncated);
        if (truncatedHandling) return truncatedHandling;
      } else {
        entry.truncationRetries = 0;
      }

      // The reading of the last prediction sent as an action of its own:
      // fold it into the next action in the same response and run that one,
      // so the misplaced field costs no step.
      let extraRaw: string[] = primaryFromBalancedScan ? balancedObjects.slice(1) : toolCalls.slice(1).map(a => JSON.stringify(a));
      const firstAction = parsed as unknown as AgentAction;
      if (firstAction.action === 'lastPrediction' && !streamTruncated && !repaired) {
        const nextIndex = extraRaw.findIndex(raw => { const r = this.tryParseActionJson(raw); return !!r && !r.repaired && r.action.action !== 'lastPrediction'; });
        if (nextIndex >= 0) {
          const next = this.tryParseActionJson(extraRaw[nextIndex])!.action;
          parsed = { ...next, lastPrediction: next.lastPrediction ?? predictionReadingOf(firstAction) };
          extraRaw = extraRaw.slice(nextIndex + 1);
        } else {
          // Only the reading: keep it for the next action and ask for that action.
          entry.parseFailures = (entry.parseFailures ?? 0) + 1;
          if (entry.parseFailures <= AgentAbject.MAX_PARSE_FAILURES) {
            entry.carriedReading = predictionReadingOf(firstAction) ?? entry.carriedReading;
            entry.state.llmMessages.push({ role: 'user', content: '[Note] Your reading of the last prediction is kept. It travels as the "lastPrediction" field of an action, in the same JSON object: {"action": "<your next action>", "expect": "<what it will show>", "lastPrediction": {"verdict": "...", "learned": "..."}}. Send your next action now.' });
            return { action: '_reparse', reasoning: 'Reading of the last prediction arrived without an action; asking for the action' };
          }
        }
      }
      const chosen = parsed as unknown as AgentAction;
      if (entry.carriedReading && chosen.action !== 'lastPrediction') {
        if (!chosen.lastPrediction) parsed = { ...chosen, lastPrediction: entry.carriedReading };
        entry.carriedReading = undefined;
      }

      // Smaller models commonly put successful terminal content in a clear
      // alias instead of the canonical `result` field. Normalize that shape
      // before validation so accepted terminals also have the field consumed
      // by downstream completion/reporting code.
      this.normalizeTerminalResultAlias(entry, parsed);

      // Reject terminal actions that arrive with all required fields missing
      // or empty. Without this, the framework happily promotes e.g.
      // `{"action": "clarify"}` to a success terminal, but downstream renders
      // an empty bubble and the user sees nothing. Treat empty-terminal as a
      // parse failure so the LLM is asked to retry with the missing content.
      const reparse = this.validateActionContent(entry, parsed);
      if (reparse) return reparse;
      entry.parseFailures = 0;

      // Queue any additional batched actions for the drain path. Only a
      // clean, complete first parse qualifies — a truncated or repaired
      // response means the tail is untrustworthy.
      if (!streamTruncated && !repaired && primaryFromBalancedScan && extraRaw.length > 0) {
        this.queueBatchedActions(entry, parsed, extraRaw);
      } else if (!streamTruncated && !primaryFromBalancedScan && toolCalls.length > 1 && extraRaw.length > 0) {
        this.queueBatchedActions(entry, parsed, extraRaw);
      }
      return parsed;
    }

    // No structured action found — this is a parse failure. Track it and
    // either retry (by emitting a _reparse sentinel the main loop handles)
    // or fail the task explicitly. Never silently promote raw prose into a
    // terminal "done" — that makes the LLM's hallucinated summary look like
    // real work.
    entry.parseFailures = (entry.parseFailures ?? 0) + 1;

    const hallucinationPatterns = ['<function_calls>', '<tool_call>', '<invoke name='];
    const hallucinatedTools = hallucinationPatterns.some(p => content.includes(p));
    // Pure narration carries no brace at all; a response with braces that
    // still didn't parse is malformed JSON. The two failures need different
    // corrections: the narrator must convert its own plan, the malformed one
    // must fix its syntax.
    const pureProse = !content.includes('{');

    if (entry.parseFailures <= AgentAbject.MAX_PARSE_FAILURES) {
      let correction: string;
      if (hallucinatedTools) {
        correction = '[Error] You produced XML tool calls, but this system uses JSON actions in ```json code blocks. Respond with a valid JSON action, for example:\n```json\n{"action":"done","result":"..."}\n```';
      } else if (pureProse) {
        // Echo the narration back so the model turns ITS OWN stated plan into
        // the action envelope — a generic "that was invalid" message leaves
        // chatty models re-narrating the same plan until the retry budget dies.
        const prose = content.trim().replace(/\s+/g, ' ').slice(0, 300);
        correction =
          `[Error] Your previous response was prose with no action block. You wrote: "${prose}${content.trim().length > 300 ? '…' : ''}"\n` +
          'Convert that plan into a single action NOW. Respond with ONLY a ```json code block, for example:\n```json\n{"action":"done","result":"..."}\n```\nor, to abort:\n```json\n{"action":"fail","reason":"why you cannot continue"}\n```';
      } else {
        correction = '[Error] Your previous response was not a valid action. You must respond with a single ```json code block containing an action object. Example:\n```json\n{"action":"done","result":"..."}\n```\nor, to abort:\n```json\n{"action":"fail","reason":"why you cannot continue"}\n```';
      }
      entry.state.llmMessages.push({ role: 'user', content: correction });
      // Log the actual unparseable content (preview) — otherwise a response
      // that reparse-corrects on retry never surfaces WHAT the model emitted,
      // making a recurring per-turn reparse (e.g. a reasoning model prefixing
      // prose before its JSON) impossible to diagnose from the logs.
      const failKind = hallucinatedTools ? 'xml-tool-calls' : pureProse ? 'pure-prose' : 'malformed-json';
      log.warn(`[parse] unparseable LLM response (${failKind}, attempt ${entry.parseFailures}/${AgentAbject.MAX_PARSE_FAILURES}): "${shown(`${content.trim().replace(/\s+/g, ' ').slice(0, 240)}${content.trim().length > 240 ? '…' : ''}`, entry.private)}"`);
      return { action: '_reparse', reasoning: `Retrying after unparseable response (attempt ${entry.parseFailures}/${AgentAbject.MAX_PARSE_FAILURES})` };
    }

    // Retries exhausted — force a terminal failure using whichever error
    // terminal this agent has configured (typically "fail").
    const errorTerminal = Object.entries(entry.config.terminalActions).find(([, v]) => v.type === 'error')?.[0];
    const preview = content.trim().slice(0, 200).replace(/\s+/g, ' ');
    const reason = `LLM produced unparseable output ${entry.parseFailures} times in a row; aborting. Last response began: "${preview}${content.length > 200 ? '…' : ''}"`;
    if (errorTerminal) {
      return { action: errorTerminal, reason, error: reason };
    }
    // No error terminal configured — synthesize a generic failed state.
    entry.state.error = reason;
    return { action: '_reparse_abort', reasoning: reason };
  }

  /** Maximum actions honored from a single LLM response (the first + queued extras). */
  private static readonly MAX_BATCH_ACTIONS = 5;

  /**
   * Queue actions 2..N of a multi-action LLM response for the thinking-phase
   * drain. Terminals and conversation-steering verbs (replan / remember /
   * ask_user) are excluded — they only make sense once the model has seen the
   * batch results — as are duplicates, unparseable extras, and anything past
   * MAX_BATCH_ACTIONS. Meaningful exclusions are surfaced to the model as
   * [Batch] notes so a dropped `done` is never a silent no-op.
   */
  private queueBatchedActions(entry: TaskEntry, first: AgentAction, extraRaw: string[]): void {
    const parsed = extraRaw.map(raw => {
      const r = this.tryParseActionJson(raw);
      return !r || r.repaired ? undefined : r.action; // extras get no repair attempts
    });

    const plan = planActionBatch(first, parsed, {
      isTerminal: a => !!entry.config.terminalActions[a.action],
      maxActions: AgentAbject.MAX_BATCH_ACTIONS,
    });

    if (plan.dropped.length > 0) {
      entry.state.llmMessages.push({
        role: 'user',
        content: `[Batch] Your response included "${plan.dropped.join('", "')}" after other actions. It was not executed — you emitted it before seeing the results of the actions ahead of it. Review those results first, then emit it alone.`,
      });
    }
    if (plan.overflow > 0) {
      entry.state.llmMessages.push({
        role: 'user',
        content: `[Batch] ${plan.overflow} action(s) beyond the limit of ${AgentAbject.MAX_BATCH_ACTIONS} per response were discarded — re-emit them next turn if still needed.`,
      });
    }

    if (plan.queue.length > 0) {
      entry.pendingActions = plan.queue;
      const agentName = this.registeredAgents.get(entry.agentId)?.name ?? 'Unknown';
      log.info(`[${agentName}] Multi-action response: executing "${first.action}" now, ${plan.queue.length} more queued (${plan.queue.map(a => a.action).join(', ')})`);
    }
  }

  /**
   * Extract the first complete, brace-balanced JSON object from `content`,
   * scanning string literals so that `{`, `}`, and ``` code fences appearing
   * inside string values (e.g. a markdown answer in a "text" field) do not
   * terminate the object early. Returns the object substring, or null if no
   * `{` is found or the braces never balance (a genuinely truncated object,
   * which the caller's later fallbacks handle).
   */
  private extractBalancedJson(content: string): string | null {
    return this.extractAllBalancedJson(content, 1)[0] ?? null;
  }

  /**
   * Extract every complete, brace-balanced top-level JSON object from
   * `content`, in order, using the same string/escape-aware scan as
   * extractBalancedJson. A trailing object whose braces never balance
   * (truncated mid-stream) is omitted. `limit` bounds how many objects are
   * collected.
   */
  private extractAllBalancedJson(content: string, limit = Infinity): string[] {
    const objects: string[] = [];
    let start = content.indexOf('{');
    while (start !== -1 && objects.length < limit) {
      let depth = 0;
      let inString = false;
      let escaped = false;
      let end = -1;
      for (let i = start; i < content.length; i++) {
        const ch = content[i];
        if (escaped) { escaped = false; continue; }
        if (inString) {
          if (ch === '\\') escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') inString = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) { end = i; break; }
        }
      }
      if (end === -1) break;
      objects.push(content.slice(start, end + 1));
      start = content.indexOf('{', end + 1);
    }
    return objects;
  }

  /**
   * Escape raw control characters sitting inside JSON string literals.
   *
   * Writing markdown into a string field and pressing enter is the single
   * most common way a well-formed answer becomes invalid JSON. Nothing is
   * missing in that case, only mis-encoded, so this is a lossless rewrite
   * rather than a salvage: the parse that follows either yields the exact
   * content the model meant or fails and leaves the salvage paths to run.
   */
  private static escapeRawControlChars(raw: string): string {
    let out = '';
    let inString = false;
    let escaped = false;
    for (const ch of raw) {
      if (escaped) { out += ch; escaped = false; continue; }
      if (ch === '\\') { out += ch; escaped = true; continue; }
      if (ch === '"') { inString = !inString; out += ch; continue; }
      if (inString && (ch === '\n' || ch === '\r' || ch === '\t')) {
        out += ch === '\n' ? '\\n' : ch === '\r' ? '\\r' : '\\t';
        continue;
      }
      out += ch;
    }
    return out;
  }

  /**
   * Actions written in a model's native tool-call markup instead of the JSON
   * envelope. Models trained on tool calling fall back to their own syntax
   * (`<tool_call>load_skill<arg_key>name</arg_key><arg_value>thetix</arg_value></tool_call>`),
   * and the action it names is unambiguous, so it is read rather than sent
   * back for a JSON copy of the same thing. Three shapes: GLM's key/value
   * pairs, a JSON `{name, arguments}` body (Hermes, Qwen), and
   * `<invoke name><parameter name>` blocks. Complete calls only.
   */
  static parseToolCallMarkup(content: string): AgentAction[] {
    const value = (raw: string): unknown => {
      const text = raw.trim();
      if (/^(\{[\s\S]*\}|\[[\s\S]*\]|true|false|null|-?\d+(\.\d+)?([eE][+-]?\d+)?)$/.test(text)) {
        try { return JSON.parse(text); } catch { /* keep the text */ }
      }
      return text;
    };
    const actions: AgentAction[] = [];
    for (const m of content.matchAll(/<tool_call>([\s\S]*?)<\/tool_call>/g)) {
      const body = m[1].trim();
      if (body.startsWith('{')) {
        try {
          const call = JSON.parse(body) as { name?: unknown; arguments?: unknown };
          const args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments;
          if (typeof call.name === 'string' && call.name && (args === undefined || (args && typeof args === 'object' && !Array.isArray(args)))) {
            actions.push({ ...(args as Record<string, unknown> | undefined), action: call.name });
          }
        } catch { /* not a call body */ }
        continue;
      }
      const name = /^([A-Za-z_][\w.-]*)/.exec(body)?.[1];
      if (!name) continue;
      const args: Record<string, unknown> = {};
      for (const pair of body.matchAll(/<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/g)) {
        args[pair[1].trim()] = value(pair[2]);
      }
      actions.push({ ...args, action: name });
    }
    for (const m of content.matchAll(/<invoke name="([^"]+)">([\s\S]*?)<\/invoke>/g)) {
      const args: Record<string, unknown> = {};
      for (const param of m[2].matchAll(/<parameter name="([^"]+)">([\s\S]*?)<\/parameter>/g)) {
        args[param[1]] = value(param[2]);
      }
      actions.push({ ...args, action: m[1] });
    }
    return actions;
  }

  private tryParseActionJson(raw: string): { action: AgentAction; repaired: boolean } | null {
    const read = this.readActionJson(raw);
    return read ? { action: AgentAbject.liftNestedArgs(read.action), repaired: read.repaired } : null;
  }

  /**
   * Models often wrap an action's arguments in an object named after the
   * action: {"action":"set_project","set_project":{"name":"..."}}. Read that
   * as the flat form every agent documents, so the step is not spent on a
   * missing-argument error. A field already given at the top level wins.
   */
  private static liftNestedArgs(action: AgentAction): AgentAction {
    const nested = action[action.action];
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return action;
    const lifted: AgentAction = { ...(nested as Record<string, unknown>), ...action };
    delete lifted[action.action];
    lifted.action = action.action;
    log.info(`[parse] lifted "${action.action}" arguments nested under the action's name`);
    return lifted;
  }

  private readActionJson(raw: string): { action: AgentAction; repaired: boolean } | null {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed.action === 'string') {
        return { action: parsed as AgentAction, repaired: false };
      }
    } catch {
      // A raw newline inside a string costs nothing to fix and loses nothing,
      // so try that before treating the response as damaged. Reported as NOT
      // repaired: the content is complete and exact, and asking the model to
      // send it again would only risk a shorter answer.
      const escaped = AgentAbject.escapeRawControlChars(raw);
      if (escaped !== raw) {
        try {
          const parsed = JSON.parse(escaped);
          if (typeof parsed.action === 'string') {
            return { action: parsed as AgentAction, repaired: false };
          }
        } catch { /* genuinely damaged; fall through to salvage */ }
      }

      // Try repairing truncated JSON — these salvage paths mean the original
      // content was incomplete, which the caller treats as a truncation signal.
      const suffixes = ['"}', '"}]', '}}', '}'];
      for (const suffix of suffixes) {
        try {
          const repaired = JSON.parse(raw + suffix);
          if (typeof repaired.action === 'string') return { action: repaired as AgentAction, repaired: true };
        } catch { /* try next */ }
      }

      // Last resort: regex-extract action
      const actionMatch = raw.match(/"action"\s*:\s*"((?:[^"\\]|\\.)*)"/);
      if (actionMatch) {
        const action: AgentAction = { action: actionMatch[1] };
        const textMatch = raw.match(/"text"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        if (textMatch) action.text = textMatch[1].replace(/\\"/g, '"');
        const resultMatch = raw.match(/"result"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        if (resultMatch) action.result = resultMatch[1].replace(/\\"/g, '"');
        return { action, repaired: true };
      }
    }
    return null;
  }

  /**
   * Propagate low-level PROGRESS bubbles up to GoalManager as
   * `updateProgress` events so higher layers that watch `goalUpdated`
   * (notably Chat's `waitForTaskCompletion`) stay alive during long
   * downstream calls. Throttled per-goal so streaming LLM chunks don't
   * flood the bus.
   */
  /** Most recent terminal (done/error) task entries retained for review. */
  private static readonly MAX_TERMINAL_ENTRIES = 200;

  /**
   * Drop the oldest terminal task entries beyond the retention cap.
   * taskOrder is newest-first (createTask unshifts), so walk it from the
   * tail. Non-terminal entries are always kept.
   */
  private pruneTerminalEntries(): void {
    let terminal = 0;
    for (const id of this.taskOrder) {
      const e = this.taskEntries.get(id);
      if (e?.finished) terminal++;
    }
    if (terminal <= AgentAbject.MAX_TERMINAL_ENTRIES) return;

    for (let i = this.taskOrder.length - 1; i >= 0 && terminal > AgentAbject.MAX_TERMINAL_ENTRIES; i--) {
      const id = this.taskOrder[i];
      const e = this.taskEntries.get(id);
      if (!e) {
        this.taskOrder.splice(i, 1);
        continue;
      }
      // Only entries whose state machine has exited are prunable; a
      // cancelled-but-still-running machine still touches its entry.
      if (e.finished) {
        e.compactionBreaker?.reset();
        delete e.compactionBreaker;
        this.taskEntries.delete(id);
        this.traceArchives.delete(id);
        this.pendingQuestions.clearTask(id);
        this.taskOrder.splice(i, 1);
        terminal--;
      }
    }
  }

  protected override onProgressBubble(msg: AbjectMessage): void {
    const taskId=(msg.payload as {taskId?:string})?.taskId;
    if(!taskId)return;
    const now = Date.now();
    for (const entry of this.taskEntries.values()) {
      // Don't emit progress for terminal entries — they're done. Without this,
      // every late LLM chunk or background bubble would re-fire `phase=done` on
      // GoalManager forever, filling the log and blasting UNDELIVERABLE events
      // at every stale dependent (e.g. Chat instances from previous workspace
      // sessions). Terminal entries are bounded by pruneTerminalEntries and
      // released early by the reviewer, so this loop stays small.
      if (entry.state.id!==taskId)continue;
      if (entry.state.phase === 'done' || entry.state.phase === 'error') continue;

      // Relay the beat to whoever started this task, so its own stall timer
      // survives a long step. The caller's timer is a wall clock that only a
      // phase change resets, and one think can outlast it on its own: a
      // reasoning model spends minutes on hidden tokens before it emits a
      // visible one. The chunk-driven relay in the llmChunk handler cannot
      // cover that, because reasoning deltas never arrive as chunks — this
      // path is fed by the LLM object's keepalive, which fires precisely
      // when the stream is alive and quiet. Shares the chunk relay's
      // per-entry throttle so both sources together stay at one beat a
      // second, and skips the sender so two objects cannot echo each other.
      if (entry.callerId !== this.id
        && msg.routing.from !== entry.callerId
        && now - (entry.lastStreamProgressTs ?? 0) > 1000) {
        entry.lastStreamProgressTs = now;
        try {
          this.send(event(this.id, entry.callerId, 'progress', {
            phase: 'streaming',
            message: 'LLM thinking...',
          }));
        } catch { /* bus may be gone */ }
      }

      // The goal-progress echo below needs a goal; the relay above does not.
      // A chat's routing turn runs with no goal at all, which is exactly the
      // task whose caller was left without a heartbeat.
      if (!this.goalManagerId) continue;
      const goalId = entry.goalId ?? entry.incomingGoalId;
      if (!goalId) continue;
      const last = this.lastGoalProgressTs.get(goalId) ?? 0;
      if (now - last < AgentAbject.GOAL_PROGRESS_THROTTLE_MS) continue;
      // Echo the current action's reasoning when there is one. A bare
      // "working", or the same reasoning again, says nothing the goal's
      // phase line does not; a step that waits on a person or a long command
      // would otherwise add a line every beat. A repeat is echoed only after
      // GOAL_PROGRESS_REPEAT_MS, as a sign the step is still alive.
      const reasoning = typeof entry.state.action?.reasoning === 'string'
        ? entry.state.action.reasoning.trim().slice(0, 140)
        : '';
      if (!reasoning) continue;
      if (this.lastGoalProgressMessage.get(goalId) === reasoning && now - last < AgentAbject.GOAL_PROGRESS_REPEAT_MS) continue;
      this.lastGoalProgressTs.set(goalId, now);
      this.lastGoalProgressMessage.delete(goalId);
      this.lastGoalProgressMessage.set(goalId, reasoning);
      // Most recently echoed last; finished goals fall off the front.
      if (this.lastGoalProgressMessage.size > 200) this.lastGoalProgressMessage.delete(this.lastGoalProgressMessage.keys().next().value!);
      try {
        this.send(event(this.id, this.goalManagerId, 'updateProgress', {
          goalId,
          message: reasoning,
          phase: entry.state.phase ?? 'acting',
          agentName: this.registeredAgents.get(entry.agentId)?.name ?? 'agent',
          ...this.goalProgressTags(entry),
        }));
      } catch { /* bus may be gone */ }
    }
  }

  private checkTaskEntryInvariants(entry: TaskEntry): void {
    if (entry.telemetry) {
      entry.telemetry.checkInvariants();
    }
    if (entry.compactionBreaker) {
      entry.compactionBreaker.checkInvariants();
    }
    if (entry.payloadSeq !== undefined) {
      invariant(entry.payloadSeq >= 0, 'TaskEntry.payloadSeq must be non-negative');
    }
    if (entry.payloads) {
      for (const payload of entry.payloads) {
        invariant(
          payload.id.length > 0 && typeof payload.text === 'string',
          'StoredPayload must have a non-empty id and string text',
        );
      }
    }
    if (entry.archivedPayloads) {
      for (const [id, ref] of Object.entries(entry.archivedPayloads)) {
        invariant(
          id.length > 0 && ref.sessionId.length > 0 && ref.chars >= 0,
          'ArchivedPayloadRef must have a non-empty id, sessionId, and non-negative chars',
        );
      }
    }
    const state = entry.state;
    if (!state) return;
    if (state.fileReadHistory) {
      for (const ranges of Object.values(state.fileReadHistory)) {
        invariant(ranges.length <= 24, 'fileReadHistory per-file range list must not exceed 24 entries');
        for (const r of ranges) {
          invariant(
            r.start >= 1 && r.end >= r.start && r.count >= 1,
            'fileReadHistory range must satisfy 1 <= start <= end and count >= 1',
          );
        }
      }
    }
    if (state.llmMessages !== undefined) {
      invariant(Array.isArray(state.llmMessages), 'TaskEntry.state.llmMessages must be an array when defined');
      for (const msg of state.llmMessages) {
        if (msg.retainedPage) {
          invariant(msg.retainedPage.payloadId.length > 0, 'retainedPage must reference a non-empty payloadId');
          invariant(
            msg.retainedPage.compact.includes(`read_chunk id=${msg.retainedPage.payloadId}`),
            'retainedPage compact stub must preserve read_chunk recovery hint',
          );
          if (msg.retainedPage.rangeKey !== undefined) {
            invariant(msg.retainedPage.rangeKey.length > 0, 'retainedPage rangeKey must be non-empty when present');
          }
        }
      }
    }
  }

  protected override checkInvariants(): void {
    super.checkInvariants();
    this.traceArchives.checkInvariants();
    this.pendingQuestions.checkInvariants();
    for (const entry of this.taskEntries.values()) {
      this.checkTaskEntryInvariants(entry);
    }
  }
}
