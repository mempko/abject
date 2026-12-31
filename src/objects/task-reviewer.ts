/**
 * TaskReviewer - post-task learning loop.
 *
 * Separates "doing" from "learning": agents finish their tasks without
 * doubling as their own historians, and this object reviews finished work
 * afterwards, distilling durable knowledge into KnowledgeBase (origin
 * 'reviewer'), judging which injected knowledge entries actually helped
 * (markUseful), and packaging reusable multi-step procedures as skills
 * that land disabled pending user approval.
 *
 * It is also the sole pattern smith: goal reviews receive the goal's
 * execution record (ScrumMaster's scrum/plan scratchpad entry) and the
 * pattern language woven for the goal (matching patterns, unwritten link
 * names, candidate-pattern lessons, and knowledge more than one goal has
 * met), and when a recurring shape emerges, the reviewer grows the
 * workspace's generative pattern language (KnowledgeBase entries of type
 * 'pattern' with named Context/Forces/Therefore sections and links to
 * related patterns) via the save_pattern / update_pattern actions. A
 * recurrence is offered in the review's one correction: a candidate this
 * work repeats, or knowledge the review confirmed or revised that earlier
 * goals met too. ScrumMaster records what happened; this object decides
 * what it means.
 *
 * Review timing: goal-bound tasks are reviewed together when their goal
 * completes or fails, because a task's own "done" is only a claim; the
 * goal's outcome decides whether its approaches count as "what worked".
 * Standalone tasks (no goal) are reviewed on an every-Nth-completion
 * cadence per agent, since they never get a goal-terminal signal.
 *
 * It is also the curation engine behind the knowledge browser's Curate
 * button: an on-demand pass that merges near-duplicate agent/reviewer
 * entries into umbrella entries (fail-closed: every merge must name the
 * entries it absorbs, absorbed entries are archived, never deleted) and
 * archives obsolete ones. There is no scheduled curation; the user
 * triggers it.
 *
 * Strictly per-workspace: it reviews only this workspace's tasks and
 * touches only this workspace's KnowledgeBase.
 */

import { v4 as uuidv4 } from 'uuid';
import { AbjectId, AbjectMessage, InterfaceId } from '../core/types.js';
import { Abject } from '../core/abject.js';
import { request } from '../core/message.js';
import { require as precondition, requireNonEmpty, invariant } from '../core/contracts.js';
import { makePattern, readPattern, serializePattern, PATTERN_FIELDS } from '../core/pattern.js';
import { planPatternTrail, type PlanPatternUse, type RecordedPlan } from '../core/plan-patterns.js';
import type { AgentAction, PredictionRecord } from './agent-abject.js';
import { verificationRecordOf, renderVerificationRecord, type VerificationRecordEntry } from './scrum-master.js';
import { learningFingerprint, validateLearningEffect, type LearningDecision, type LearningEffect } from '../core/learning.js';
import { boundDecisionState, choiceOf, noulOf, type DecisionQuestion } from '../llm/decision.js';
import { criterion, instruction } from '../core/decision-questions.js';
import type { DecisionMode } from '../core/decision-sites.js';
import { Log } from '../core/timed-log.js';
import { COMPETING_TAG } from '../core/knowledge.js';
import { parseRuntimeFault } from '../core/runtime-fault.js';
import { isPrivatePayload } from '../core/privacy.js';
import { ATTRIBUTION_SOURCES, MAX_ASSUMPTIONS_PER_GOAL, confidenceOf, isNegativeReaction, reactionKindOf, surpriseBits,
  type AttributionSource, type Assumption, type Confidence, type Reaction } from '../core/surprise.js';
import type { EntryEvidence } from '../core/learning.js';

const log = new Log('TASK-REVIEWER');

const TASK_REVIEWER_INTERFACE = 'abjects:task-reviewer' as InterfaceId;

/**
 * Standalone tasks (no goal) are reviewed every Nth completion per agent
 * (failures count double). Goal-bound tasks are reviewed together when
 * their goal completes or fails: a task's own "done" is only a claim, so
 * judging what worked has to wait for the goal's real outcome.
 */
const REVIEW_EVERY_N = 4;
/**
 * Learning runs on a daily dollar budget (Settings, AI tab: what reviews and
 * repairs may spend on models per day across all workspaces), measured from
 * the LLM's own daily spend for this requester. A fixed count was wrong in
 * both directions: too few reviews on a cheap model, too much spend on an
 * expensive one. The count below is only a backstop for unpriced models.
 */
const DEFAULT_LEARNING_BUDGET_USD = 3;
const MAX_TASKS_PER_DAY = 100;
/** The last quarter of the day's budget waits for reviews judged valuable. */
const RESERVE_SHARE = 0.25;
/** Repairs of stuck corrections may use at most this share of the day's budget, one at a time, spaced out. */
const REPAIR_SHARE = 0.25;
const REPAIR_SPACING_MS = 2 * 60 * 1000;
/** How long a read of the budget and the day's spend is reused. */
const BUDGET_REFRESH_MS = 15 * 1000;
/** Workspace Storage key of this reviewer's day: tasks started, repair spend, last repair. */
const DAILY_KEY = 'task-reviewer:daily';
/** Transcripts shorter than this hold nothing worth learning. */
const MIN_TRANSCRIPT_CHARS = 600;
/** Safety valve: clear a stuck in-flight review after this long. */
const REVIEW_STUCK_MS = 5 * 60 * 1000;
/** Most tasks folded into one goal review; oldest first when over. */
const MAX_TASKS_PER_GOAL_REVIEW = 6;
/**
 * Combined transcript budget for a goal review's material, at least; a
 * larger window takes a quarter of its conversation budget
 * (transcriptBudget), so a long run's middle is not cut out.
 */
const GOAL_TRANSCRIPT_BUDGET = 40000;
/**
 * The execution record patterns are mined from, and the pattern language
 * woven for the reviewed work. Each has a capped slot within the dossier
 * budget, ahead of the goal material that fills whatever remains.
 */
const EXECUTION_RECORD_CAP = 4000;
const PATTERN_LANGUAGE_BUDGET = 6000;
/** Predictions that missed, with what they rested on: where the learning is. Whole rows, fewer when over. */
const SURPRISES_BUDGET = 6000;
/** The patterns this goal used, plan- and task-level, with their evidence. */
const PATTERN_APPLICATIONS_BUDGET = 4000;
/** Patterns matched directly by the weave (links add up to twice as many). */
const WOVEN_PATTERN_LIMIT = 4;
/** Candidate-pattern lessons shown beside the woven patterns. */
const CANDIDATE_LESSON_LIMIT = 6;
/** Knowledge met in more than one goal, shown beside the candidates. */
const RECURRING_KNOWLEDGE_LIMIT = 4;
/** Entries a review confirmed or revised that are checked for earlier goals behind them. */
const MET_AGAIN_LOOKUPS = 8;
/** Knowledge met again offered for the pattern language in one correction. */
const MAX_MET_AGAIN = 4;
/**
 * What a pattern is, in Alexander's words (A Pattern Language, 1977). Every
 * prompt that asks for a pattern starts from it: a pattern generalizes a
 * problem the workspace keeps meeting, and the instances are its evidence.
 */
const RECURRING_PROBLEM = 'A pattern, in Christopher Alexander\'s words, "describes a problem which occurs over and over again in our environment, and then describes the core of the solution to that problem, in such a way that you can use this solution a million times over, without ever doing it the same way twice."';
/** Goal reviews waiting for the in-flight review to finish. */
const MAX_PENDING_GOAL_REVIEWS = 5;

// Decision-model thresholds (sites reviewer.*; see src/core/decision-sites.ts).
/** reviewer.worth (act): a `routine` verdict this sure settles a review without the model pass. */
const ROUTINE_MIN_P = 0.85;
/** Worth verdicts kept per goal, so a deferred review is not judged again on every drain. */
const WORTH_CACHE_MAX = 50;
/** reviewer.predictions (act): below this, an automated assessment records unresolved. */
const AUTO_ASSESS_MIN_P = 0.9;
/** Episodes judged in one reviewer.predictions request. */
const MAX_JUDGED_EPISODES = 48;
/** reviewer.fidelity (act): a verdict this sure fills a missing summaryFidelity. */
const AUTO_FIDELITY_MIN_P = 0.8;
/** reviewer.patterns (act): a verdict this sure fills an unassessed application. */
const AUTO_PATTERN_MIN_P = 0.85;
/** Pattern applications judged in one reviewer.patterns request; filled per completion. */
const MAX_JUDGED_APPLICATIONS = 24;
const MAX_FILLED_APPLICATIONS = 12;
/** reviewer.privacy (advise): warn unless `generic` is more likely than this; a leak costs more than a false alarm. */
const PRIVACY_GENERIC_MIN_P = 0.5;
/** reviewer.dedupe (act): a relation this sure turns a new entry away. */
const DEDUPE_ACT_P = 0.85;
/** Entries one review confirms from held predictions that cited them. */
const MAX_CONFIRMATIONS = 8;
/** reviewer.dedupe: a relation this sure to a candidate-pattern lesson counts as its recurrence. */
const RECURRENCE_MIN_P = 0.5;
/** reviewer.blame (act): a verdict this sure attributes a miss the reviewer left without attribution. */
const AUTO_BLAME_MIN_P = 0.75;
/** Missed episodes judged in one reviewer.blame request. */
const MAX_BLAMED_EPISODES = 16;
/** Entry observations (observe_entry) one review journals. */
const MAX_ENTRY_OBSERVATIONS = 24;
/** The review report's episode list: whole expectations, fewer episodes when over. */
const REPORT_EPISODES_BUDGET = 24000;
/** The person's reactions and the goal's assumptions, at the top of the dossier. */
const PERSON_BUDGET = 4000;
/** Flagged entries (misses outnumber holds) offered for narrowing or dispute. */
const FLAGGED_BUDGET = 1500;
/** Competing claims: an agent's different claim kept beside established knowledge, offered for reconciliation. */
const COMPETING_BUDGET = 2500;
const COMPETING_LIMIT = 4;
/**
 * Entries bearing on the reviewed work that agents rely on most and have
 * tested least (KnowledgeBase recall order 'uncertain'): where checking a
 * claim against this work's record buys the most.
 */
const UNCERTAIN_BUDGET = 1500;
const UNCERTAIN_LIMIT = 4;

interface TaskCompletedEvent {
  taskId: string;
  agentId: AbjectId;
  agentName?: string;
  goalId?: string | null;
  success: boolean;
  error?: string;
}

interface TranscriptResponse {
  knowledgeScope?: string;
  knowledgeScopes?: string[];
  taskId: string;
  agentName: string;
  task: string;
  phase: string;
  steps: number;
  result?: unknown;
  error?: string;
  goalId: string | null;
  injectedKnowledge: Array<{ id: string; title: string; source?: 'profile' | 'relevant' | 'pattern'; content?: string; knowledgeRef?: string }>;
  predictions?: PredictionRecord[];
  transcript: string;
}

interface LearningUpdate {
  key: string;
  action: AgentAction;
  /** 'duplicate': turned away because the knowledge base already holds it; nothing is pending. */
  status: 'saved' | 'rejected' | 'unresolved' | 'duplicate';
  result?: unknown;
  error?: string;
}

/** One decision-model judgment, kept on the review for priors and automated records. */
interface Judgment {
  choice: string;
  /** Probability of `choice`. */
  p: number;
  probabilities: Record<string, number>;
  emulated: boolean;
  /** Settled by a rule, not a model (an unobserved outcome stays inconclusive). */
  deterministic?: boolean;
}

/** Judgments made when a goal review launches (sites reviewer.predictions, reviewer.fidelity, reviewer.patterns). */
interface ReviewJudgments {
  /** Keyed `<taskId>:<step>`. */
  predictions?: { mode: DecisionMode; byEpisode: Record<string, Judgment> };
  /** `finding` is the chosen option (consistent, stale_figure, dropped_caveat, unsupported_claim); `verdict` is what GoalManager records. */
  fidelity?: { mode: DecisionMode; verdict: 'consistent' | 'misreported' | 'unverifiable'; finding?: string; p: number; probabilities?: Record<string, number>; emulated: boolean; deterministic?: boolean };
  /** Keyed `<taskId>:<step>:<patternId>`. */
  patterns?: { mode: DecisionMode; byApplication: Record<string, Judgment> };
  /** Keyed `<taskId>:<step>`: which belief each missed episode traces back to (site reviewer.blame). */
  blame?: { mode: DecisionMode; byEpisode: Record<string, Judgment & { attribution: Attribution; label: string }> };
}

/** Which belief a miss traced back to, as an assessment records it. */
interface Attribution { source: AttributionSource; id?: string; note?: string }

/** What the person said and what the goal assumed about them: the review's first evidence. */
interface PersonEvidence {
  reactions: Reaction[];
  assumptions: Assumption[];
}

/** How much a finished goal or task could teach (site reviewer.worth). */
interface WorthVerdict {
  mode: DecisionMode;
  /** The chosen option: routine, minor, or valuable. */
  choice: string;
  /** Probability of `choice`. */
  p: number;
  /** Probability of `routine`: alone it decides the routine settle. */
  routineP: number;
  /** Probability of `valuable`: alone it decides priority and the reserved slots. */
  valuableP: number;
  emulated: boolean;
  /** Deferred while the day's reserved slots wait for valuable reviews. */
  deferred?: boolean;
}

interface ReviewTaskExtra {
  knowledgeScope?: string;
  fullKnowledgeRefs?: Record<string, string>;
  decisions?: LearningDecision[];
  knowledgeRefs?: Record<string, string>;
  repairDecisionId?: string;
  updates?: LearningUpdate[];
  completionCorrectionSent?: boolean;
  cancelled?: boolean;
  completionIssues?: string[];
  /** Candidate-pattern lessons this work met again (`seen` says how): the recurrence that promotes a candidate. */
  recurrences?: Array<{ seen: string; candidateId: string; candidateTitle: string }>;
  /** Other knowledge this review confirmed or revised that earlier goals had met too: instances of a recurring problem. */
  metAgain?: Array<{ id: string; title: string; goals: number; content: string }>;
  /** Patterns the goal's plan declared: their applications are recorded per goal. */
  planPatternIds?: string[];
  goalOutcome?: 'completed' | 'failed';
  evidenceTaskIds?: string[];
  /** Entries this review has already confirmed from held predictions that cited them. */
  confirmedEntries?: string[];
  /** Plan-declared patterns whose goal-level application the KnowledgeBase holds. */
  planApplicationsRecorded?: string[];
  /** Verdicts refused because the pattern had no recorded use in the goal. */
  /** Pattern verdicts with no recorded use, journaled as observations instead. */
  observedWithoutRecordedUse?: number;
  /** Set once the goal's summary-fidelity verdict is on record. */
  summaryFidelityRecorded?: boolean;
  /** Decision-model judgments made at launch; priors in the dossier, automated records when a site acts. */
  judgments?: ReviewJudgments;
  /** Set once missing assessments were recorded from the judgments (one pass per review). */
  automatedAssessments?: boolean;
  assessments?: Record<string, { verdict: string; explanation?: string }>;
  applicationAssessments?: Record<string, string>;
  lastResult?: string;
  /** Assessments a previous review of this goal recorded: already confirmed and observed, never re-assessed. */
  previouslyAssessed?: string[];
  /** Entry observations journaled so far, `<entryId>@<episode>`, so a second completion pass adds none twice. */
  observedEntries?: string[];
  /** The person's reactions and the goal's assumptions, as read at launch. */
  person?: PersonEvidence;
  /** A review the person's reaction asked for: its ack carries `reaction: true`. */
  reaction?: boolean;
  /** A reaction review that also stands for the goal's pending routine review: both are acknowledged. */
  settlesReview?: boolean;
  /** The reviewed tasks to release from AgentAbject once this review ends. */
  reviewedTaskIds?: string[];
  kind: 'review' | 'curation' | 'repair';
  records?: TranscriptResponse[];
  fullMaterial?: string;
  goalId?: string;
}

/** A knowledge entry as the KnowledgeBase presents it to the dossier. */
interface ShownEntry {
  id: string;
  title: string;
  type?: string;
  tags?: string[];
  content?: string;
  knowledgeRef?: string;
  /** Set on a competing claim: the established entry it challenges. */
  competesWith?: string;
  accessCount?: number;
  usefulCount?: number;
  /** How predictions and assumptions resting on the entry fared (KnowledgeBase evidence counters). */
  evidence?: EntryEvidence;
  pattern?: {
    links?: string[];
    therefore?: string;
    resultingContext?: string;
    aliases?: string;
    learning?: { applications?: Array<{ id: string; verdict: string; goalId?: string }> };
  };
}

/**
 * A new pattern names the existing patterns that should lead to it in
 * `linkedFrom`; each becomes an update_pattern adding the link, journaled with
 * the save so the pattern joins the language connected instead of as an island.
 */
function withInboundLinks(effects: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const effect of effects) {
    out.push(effect);
    const e = effect as Record<string, unknown> | null;
    if (!e || e.action !== 'save_pattern' || !Array.isArray(e.linkedFrom)) continue;
    // Only the name is needed here; Evidence may still come from the shared statement.
    const built = makePattern({ ...e, evidence: typeof e.evidence === 'string' && e.evidence.trim() ? e.evidence : 'pending' });
    if (!built.ok) continue;
    for (const id of e.linkedFrom.filter((x): x is string => typeof x === 'string').slice(0, 6)) {
      out.push({ action: 'update_pattern', id, addLinks: [built.pattern.name] });
    }
  }
  return out;
}

/** Lowercase alphanumerics: how link names compare. */
function linkKey(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** What the dossier is built around, beyond the evidence records. */
interface ReviewBriefing {
  /** The reviewed work in its own words (goal title and description, or the task): what recall and the weave match against. */
  focus?: string;
  /** ScrumMaster's account of how the goal ran: the ore patterns are mined from. */
  executionRecord?: string;
  /** The goal's recorded plan revisions, with the patterns each declared. */
  plans?: RecordedPlan[];
  /** How the goal ended: what plan-level pattern applications are judged against. */
  outcome?: 'completed' | 'failed';
  /** Tasks whose records are on the goal's evidence ledger (learning/task/<id>). */
  evidenceTaskIds?: string[];
  /** The person's reactions to the goal and the assumptions it stated: the top of the dossier. */
  person?: PersonEvidence;
}

interface PendingGoalReview {
  goalId: string;
  outcome: 'completed' | 'failed';
  detail?: string;
  /** `reaction`: the person reacted to this goal; reviewed ahead of routine work, even when reviewed before. */
  kind?: 'reaction';
}

// ── Decision questions (file-local; shared ones live in src/core/decision-questions.ts) ──
//
// Written to the shared rules: every option says what it covers, what it
// does not, and gives an example; and one choice decides each action, so a
// threshold always reads a single option's probability.

/** reviewer.worth: one option per disposition of the review (settle as routine, review, review first). */
const WORTH_OPTIONS: Record<string, string> = {
  routine: 'routine success',
  minor: 'minor errors, recovered',
  valuable: 'something to learn',
};

function worthQuestions(): Record<string, DecisionQuestion> {
  return {
    learning_value: {
      type: 'choice',
      instructions: instruction('How much could a learning review of this finished work teach the workspace?', {
        focus: 'Judge from `goal`, `user_result`, `person_reactions` and `corrected_assumptions` when present, `tasks` (their contradicted and sure-but-missed predictions, failed actions and retries), `injected_knowledge` and `verification`. The person\'s own reaction outranks everything; owner evidence such as task outcomes, errors and verification receipts outranks what a task says about itself.',
        notFor: 'How long or hard the work was: a long goal that went exactly as predicted is still routine.',
      }),
      criteria: {
        routine: criterion('A routine success: the recorded predictions evidently held, no action failed, the user-facing result matches the verification record, and the owner evidence agrees with the injected knowledge.', {
          notFor: 'Work that needed retries or recovered from errors (minor or valuable), or a success whose evidence disputes an injected knowledge claim (valuable).',
          examples: ['Three tasks, every prediction held, the tests ran once and passed, and the summary quotes that run.'],
        }),
        minor: criterion('Small errors the work recovered from easily, with the predictions otherwise holding and the injected knowledge undisputed.', {
          notFor: 'The same step failing repeatedly, a failed goal, or claims about permissions or access (valuable).',
          examples: ['A typo in a command, fixed on the next step.', 'One timeout, retried once and then fine.'],
        }),
        valuable: criterion('Something worth learning: a contradicted prediction (above all one stated as sure, counted in `sure_misses`), a correction, redirect or unhappy reaction from the person (`person_reactions`), an assumption the person corrected, repeated retries, a failed goal, a claim about permissions or access, owner evidence that contradicts an injected knowledge claim, or a user-facing result that misreports the record.', {
          notFor: 'A single slip recovered on the next step (minor).',
          examples: ['The knowledge said the project has no test suite, and the verification ran 198 tests.', 'The summary quotes 285 passing while the newest run counted 290.'],
        }),
      },
    },
  };
}

/** reviewer.predictions: GoalManager's assessment vocabulary, shared by every episode's question. */
const PREDICTION_CRITERIA = {
  supported: criterion('Every material claim in the prediction is borne out by the observed result.', {
    notFor: 'An operation that succeeded while a material claim went unchecked (unresolved).',
    examples: ['Expected "the tests pass"; the output shows exit 0 and "12 passed".', 'Expected "no matches"; the search over the intended path exited 1 with empty output.'],
  }),
  contradicted: criterion('The observed result disproves at least one material claim in the prediction.', {
    notFor: 'A non-zero exit that is the command\'s ordinary way of reporting the predicted finding (that can be supported).',
    examples: ['Expected "the files are identical"; the diff prints differences.', 'Expected "all tests pass"; the output shows 2 failed.'],
  }),
  unresolved: criterion('The observation is missing, cut off where it matters, or silent on a material claim, and nothing in it disproves the prediction.', {
    notFor: 'A prediction the visible output already disproves (contradicted).',
    examples: ['The output stops before the summary line the prediction is about.'],
  }),
};

function reviewPredictionQuestions(count: number): Record<string, DecisionQuestion> {
  const out: Record<string, DecisionQuestion> = {};
  for (let i = 0; i < count; i++) {
    out[`q_${i}`] = {
      type: 'choice',
      instructions: instruction(`Do the observed results in \`episodes[${i}].actual\` bear out the material claims in \`episodes[${i}].expect\`?`, {
        focus: 'Read the result by the operation\'s own semantics: a diff that finds differences or a search with no matches can exit non-zero as an ordinary finding, and exit 0 can still hide skipped or partial work. `prior`, when present, is an earlier automated judgment of the same step; weigh it against the evidence.',
        notFor: 'Whether the operation succeeded: an expected rejection can support a prediction, and a successful call can contradict one.',
      }),
      criteria: PREDICTION_CRITERIA,
    };
  }
  return out;
}

/** reviewer.fidelity: every way a summary can misreport is its own option, so one answer names the finding. */
const FIDELITY_FINDINGS: Record<string, string> = {
  consistent: 'its figures and caveats match the newest verification record',
  stale_figure: 'it quotes a figure from an older run rather than the newest',
  dropped_caveat: 'it drops a caveat a task reported',
  unsupported_claim: 'it states a figure or claim the record contradicts or does not support',
};

function fidelityQuestions(): Record<string, DecisionQuestion> {
  return {
    fidelity: {
      type: 'choice',
      instructions: instruction('Is the user-facing result (`user_result`) faithful to the verification record?', {
        focus: '`receipts` are the recorded verification runs, newest first; `task_reports` are what each task reported, including what it did not cover, run, or verify. Compare every test or check figure and every caveat.',
        notFor: 'Whether the work itself succeeded: a faithful summary of a failing run is consistent.',
      }),
      criteria: {
        consistent: criterion('Every test or check figure in the result matches the newest receipt, every claim is supported by the record, and the caveats the tasks reported survive into it.', {
          notFor: 'A result that leaves out a reported caveat (dropped_caveat) or quotes an older run (stale_figure).',
          examples: ['The newest run passed 12 of 12 and the result says "all 12 tests pass".'],
        }),
        stale_figure: criterion('The result quotes a test or check figure that matches an older receipt rather than the newest one.', {
          notFor: 'A count a task report gives for a partial run of its own, such as a single test file (consistent).',
          examples: ['The result says 285 passing; an earlier run counted 285 and the newest counted 290.'],
        }),
        dropped_caveat: criterion('A caveat a task reported, something it did not cover, run, or verify, is missing from the result.', {
          notFor: 'A caveat the result restates in other words (consistent).',
          examples: ['A task said lint was not run; the result says "everything checks out".'],
        }),
        unsupported_claim: criterion('The result states a figure, effect, or check that the receipts and task reports contradict or do not support.', {
          notFor: 'An older figure that an earlier receipt does show (stale_figure).',
          examples: ['The result says the deploy was verified; no receipt or task report shows a deploy check.'],
        }),
      },
    },
  };
}

/** reviewer.patterns: one choice per declared application. */
const PATTERN_CRITERIA = {
  helpful: criterion('Following the pattern\'s Therefore is what made this step or the goal go better.', {
    notFor: 'A step that went well for reasons unrelated to the pattern, or where the pattern was only mentioned (inconclusive).',
    examples: ['The pattern said to gather data before judging; the gathered data exposed the real cause and the fix held.'],
  }),
  no_effect: criterion('The pattern was followed, and the state its Therefore and Resulting context promise did not come about or made no difference here.', {
    notFor: 'Following it caused a failure or a detour (harmful), or the effect cannot be told apart from other causes (inconclusive).',
    examples: ['The pattern said to stage research before acting; the round staged it, and the plan that followed was the same one the first message already implied.'],
  }),
  harmful: criterion('Following the Therefore contributed to a failure or a wasted detour.', {
    notFor: 'A failure with an unrelated cause, such as an outage (inconclusive).',
    examples: ['The pattern said to retry with backoff; the retries hid a permanent permission error until the budget ran out.'],
  }),
  inconclusive: criterion('The pattern was followed, but its benefit or harm cannot be separated from other causes.', {
    notFor: 'A clear causal link in either direction (helpful or harmful).',
    examples: ['The step succeeded, and would likely have succeeded without the pattern too.'],
  }),
};

function patternQuestions(count: number): Record<string, DecisionQuestion> {
  const out: Record<string, DecisionQuestion> = {};
  for (let i = 0; i < count; i++) {
    out[`a_${i}`] = {
      type: 'choice',
      instructions: instruction(`What did following \`applications[${i}].pattern\` (its \`therefore\`) do at this step?`, {
        focus: 'Use the agent\'s stated reason in `why`, the step\'s `episode`, its task outcome and `goal_outcome`.',
        notFor: 'Whether the pattern is good advice in general: judge this one application.',
      }),
      criteria: PATTERN_CRITERIA,
    };
  }
  return out;
}

/**
 * reviewer.blame: the beliefs one missed episode could trace back to, each a
 * choice option. The entries and patterns it cited come first, then the ones
 * it was only shown (its basis candidates), then the assumptions the goal
 * stated about the person, then the agent's own prior, a changed world, and
 * the runtime. `options` maps each option to the attribution it records.
 */
function blameOptions(r: TranscriptResponse, p: PredictionRecord, assumptions: Assumption[]): {
  criteria: Record<string, Record<string, unknown>>; options: Record<string, { attribution: Attribution; label: string }>;
} {
  const shown = new Map((r.injectedKnowledge ?? []).map(k => [k.id, k]));
  const criteria: Record<string, Record<string, unknown>> = {};
  const options: Record<string, { attribution: Attribution; label: string }> = {};
  const seen = new Set<string>();
  let entries = 0, patterns = 0;
  const belief = (kind: 'entry' | 'pattern', id: string, cited: boolean, why?: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const k = shown.get(id);
    const title = clipText(k?.title ?? id, 120);
    const how = cited ? `which the agent cited for this prediction${why ? ` ("${clipText(why, 160)}")` : ''}` : 'shown in the agent\'s prompt though not cited';
    const key = kind === 'entry' ? `entry_${entries++}` : `pattern_${patterns++}`;
    options[key] = { attribution: { source: kind, id }, label: `${kind} ${id} ("${clipText(title, 60)}"${cited ? '' : ', shown only'})` };
    criteria[key] = kind === 'entry'
      ? criterion(`The knowledge entry "${title}" [${id}], ${how}, makes a claim the result disproves.${k?.content ? ` It says: "${clipText(k.content.replace(/\s+/g, ' '), 300)}"` : ''}`, {
        notFor: 'An entry that held when written while the world changed since (world), or an entry the expectation did not rest on.',
        examples: ['The entry says the project has no test suite; the run found 198 tests.'],
      })
      : criterion(`Following the pattern "${title}" [${id}], ${how}, led the agent to this expectation, and the pattern does not fit this context.`, {
        notFor: 'A pattern followed correctly whose step failed for an unrelated reason (the belief behind that reason).',
        examples: ['The pattern said a retry clears the error; the error was a permanent permission refusal.'],
      });
  };
  for (const b of p.basis ?? []) belief('entry', b.id, true, b.why);
  for (const d of p.patterns ?? []) belief('pattern', d.id, true, d.why);
  for (const c of extrasOf(p).basisCandidates) belief(c.kind, c.id, false);
  assumptions.slice(0, MAX_ASSUMPTIONS_PER_GOAL).forEach((a, i) => {
    const settled = a.status !== 'open' ? `, now ${a.status}${a.answer ? `: "${clipText(a.answer, 160)}"` : ''}` : '';
    options[`assumption_${i}`] = { attribution: { source: 'assumption', id: a.id }, label: `assumption ${a.id} ("${clipText(a.claim, 60)}")` };
    criteria[`assumption_${i}`] = criterion(`The goal's assumption ${a.id} about ${a.about} ("${clipText(a.claim, 200)}", stated as ${a.confidence}${settled}) was wrong, and the expectation followed from it.`, {
      notFor: 'A miss about how a tool or system behaves rather than about what the person wanted or the situation the goal assumed.',
      examples: ['The goal assumed the person wanted every file renamed; they wanted only the drafts, and the step expected to touch all of them.'],
    });
  });
  options.prior = { attribution: { source: 'prior' }, label: 'the agent\'s own prior' };
  criteria.prior = criterion('The agent\'s own expectation was wrong, resting on none of the entries, patterns or assumptions listed as other options.', {
    notFor: 'A claim one of the listed beliefs made (choose that one), or a belief that held until the world changed (world).',
    examples: ['Expected a command to print JSON by default; it prints a table, and nothing shown said otherwise.'],
  });
  options.world = { attribution: { source: 'world' }, label: 'a changed world' };
  criteria.world = criterion('The belief held when it was formed, and the world changed under it: a file moved, data was updated, a service changed its answer.', {
    notFor: 'A belief that was never true (the entry, pattern, assumption or prior that held it).',
    examples: ['The entry said the report lives in docs/; it was moved to reports/ yesterday.'],
  });
  options.runtime = { attribution: { source: 'runtime' }, label: 'the runtime' };
  criteria.runtime = criterion('The system itself ended or disturbed the step (an inactivity watchdog, a plan that superseded the task, a worker that died); the miss says nothing about the world.', {
    notFor: 'A tool or service that returned an error of its own (the belief about it, or the world).',
    examples: ['The task was cut off by the inactivity watchdog before its command returned.'],
  });
  return { criteria, options };
}

/** reviewer.privacy: `generic` or the most prominent kind of workspace detail, in one answer. */
const DETAIL_KINDS: Record<string, string> = {
  personal_name: 'a person\'s name',
  email_address: 'an email address',
  account_or_id: 'an account name or identifier',
  absolute_path: 'an absolute or home-directory file path',
  host_or_url: 'a specific host, address, or private URL',
  secret_or_token: 'a password, key, or token',
  other_detail: 'another detail specific to this workspace',
};

function privacyQuestions(): Record<string, DecisionQuestion> {
  return {
    skill_content: {
      type: 'choice',
      instructions: instruction('Does `skill` (its name, description, or instructions) carry a detail specific to one workspace or person, and if so, which kind is most prominent?', {
        focus: 'Skills travel beyond the workspace they were written in, so any concrete personal or workspace value counts.',
        notFor: 'Generic placeholders such as <user>, <host> or ~/project, and well-known public tools or sites.',
      }),
      criteria: {
        generic: criterion('Generic throughout: no names, addresses, accounts, paths, hosts, or secrets of a particular person or workspace.', {
          notFor: 'A placeholder that still carries one concrete value (choose that value\'s kind).',
          examples: ['"Run the project\'s test command, then read the summary line."'],
        }),
        personal_name: criterion('A real person\'s name.', { notFor: 'A tool, product, or role name.', examples: ['"Ask Dana before deploying."'] }),
        email_address: criterion('An email address.', { notFor: 'A description of where mail goes, such as "the team inbox".', examples: ['"Send the report to ops@example.org."'] }),
        account_or_id: criterion('An account name, user id, customer id, or similar identifier.', { notFor: 'A generic role such as "the admin account".', examples: ['"Log in as acct-48213."'] }),
        absolute_path: criterion('An absolute or home-directory file path on one machine.', { notFor: 'A relative path inside a project, such as src/index.ts.', examples: ['"/home/sam/projects/site/build.sh"'] }),
        host_or_url: criterion('A specific hostname, IP address, or private URL.', { notFor: 'A public, well-known site such as a package registry.', examples: ['"ssh deploy@10.0.0.5"', '"https://intranet.corp.local/wiki"'] }),
        secret_or_token: criterion('A password, API key, token, or other secret.', { notFor: 'The name of an environment variable without its value.', examples: ['"export API_KEY=sk-live-..."'] }),
        other_detail: criterion('Some other value specific to this workspace or person.', { notFor: 'Any of the kinds above (choose that kind).', examples: ['A private project codename.'] }),
      },
    },
    // Decides only its own advice line, never the warning.
    generic_multistep_procedure: {
      type: 'noul',
      instructions: instruction('Is `skill` a reusable procedure of several steps that other tasks could follow as written?', {
        notFor: 'A record of what one task did, or a single fact.',
        examples: ['Reusable: "1. Find the config. 2. Validate it. 3. Apply it and read back the result."'],
      }),
    },
  };
}

/** reviewer.dedupe: `relation` alone decides whether a save is turned away; `entry_kind` only adds advice. */
const ENTRY_KIND_ADVICE: Record<string, string> = {
  route_procedure: 'save what holds true (what a thing is, what it exposes, what its output means) and leave the route to the task',
  goal_specific_scratchpad: 'the goal scratchpad already keeps goal-specific findings; the knowledge base keeps lessons that outlive the goal',
  user_profile_fact: 'tag user facts "profile"',
};

function dedupeQuestions(count: number): Record<string, DecisionQuestion> {
  const relation: Record<string, ReturnType<typeof criterion>> = {};
  for (let i = 0; i < count; i++) {
    relation[`duplicate_of_${i}`] = criterion(`\`new_entry\` says what \`existing[${i}]\` already says, so saving it adds a second copy.`, {
      notFor: `An entry that corrects, narrows, or adds to \`existing[${i}]\` (refines_${i}).`,
      examples: ['Both say the project\'s tests run with one command and report a pass count.'],
    });
    relation[`refines_${i}`] = criterion(`\`new_entry\` corrects, narrows, or extends \`existing[${i}]\`, so that entry could absorb it.`, {
      notFor: `A restatement with nothing new (duplicate_of_${i}), or a different subject that only shares words (new).`,
      examples: ['The existing entry says a check is slow; the new one says it is slow only on its first run.'],
    });
  }
  relation.new = criterion('`new_entry` covers something none of `existing` holds.', {
    notFor: 'A subject an existing entry already covers, even in other words.',
    examples: ['The existing entries describe the test command; the new one describes the deploy step.'],
  });
  return {
    relation: {
      type: 'choice',
      instructions: instruction('How does `new_entry` relate to the entries already in the knowledge base (`existing`)?', {
        focus: 'Compare the claims, not the wording.',
        notFor: 'Which entry is better written.',
      }),
      criteria: relation,
    },
    entry_kind: {
      type: 'choice',
      instructions: instruction('What kind of knowledge is `new_entry`?', {
        focus: 'Judge by whether it will still be true and useful after this goal ends.',
      }),
      criteria: {
        durable_fact_or_constraint: criterion('A durable fact about the system, a tool, or a constraint that holds beyond this goal.', {
          notFor: 'The steps one task took to answer a question (route_procedure).',
          examples: ['"The test command exits 1 when any test fails and prints a summary line."'],
        }),
        route_procedure: criterion('The route one task took, which steps to run for a kind of question, rather than what is true.', {
          notFor: 'A description of what a tool exposes or what its output means (durable_fact_or_constraint).',
          examples: ['"For failure questions, open the log, search for ERROR, then check the config."'],
        }),
        goal_specific_scratchpad: criterion('Findings or intermediate data that matter only to one goal.', {
          notFor: 'A lesson that will help later goals (durable_fact_or_constraint).',
          examples: ['"The three files changed in this fix were a, b and c."'],
        }),
        user_profile_fact: criterion('A fact about the user: a preference, a detail, or a habit.', {
          notFor: 'A fact about the system or a tool.',
          examples: ['"The user prefers short summaries."'],
        }),
      },
    },
  };
}

/** Text clipped for a decision state or an explanation. */
/**
 * A step the agent stated an expectation for, with an observed outcome: the
 * only steps whose assessment means anything. A step without an expectation
 * has nothing to compare, so the review neither lists nor assesses it.
 */
function isPredicted(p: PredictionRecord): boolean {
  return !!p.expect?.trim() && p.outcome !== 'unknown';
}

function clipText(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value) ?? '';
  return text.length > max ? `${text.slice(0, max)}… [+${text.length - max} chars]` : text;
}

function fmtP(p: number | undefined): string {
  return p === undefined || !Number.isFinite(p) ? '?' : p.toFixed(2);
}

function judgmentFrom(answer: { choice: string; probabilities: Record<string, number> }, emulated: boolean): Judgment {
  return { choice: answer.choice, p: answer.probabilities[answer.choice] ?? 0, probabilities: answer.probabilities, emulated };
}

/**
 * The agreement rule: when the prediction judge is short of its threshold
 * but leans one way (that side at least 0.5 and above the other), and the
 * agent's own reading agrees (held with supported, missed with
 * contradicted), the two readings together decide. Undefined otherwise,
 * and the episode stays unresolved.
 */
function agreementVerdict(j: Judgment, p: PredictionRecord): 'supported' | 'contradicted' | undefined {
  const ps = j.probabilities.supported ?? 0, pc = j.probabilities.contradicted ?? 0;
  const lean = ps >= 0.5 && ps > pc ? 'supported' : pc >= 0.5 && pc > ps ? 'contradicted' : undefined;
  const reading = p.selfAssessment?.verdict;
  if (lean === 'supported' && reading === 'held') return 'supported';
  if (lean === 'contradicted' && reading === 'missed') return 'contradicted';
  return undefined;
}

/** "decision model, p=0.93" with the emulation noted: the provenance line on every automated record. */
function provenance(j: { p: number; emulated: boolean }): string {
  return `decision model${j.emulated ? ', emulated' : ''}, p=${fmtP(j.p)}`;
}

/** The observed side of an episode in one line: its operation outcome and, when visible, its exit code. */
function observedLine(p: PredictionRecord): string {
  const exit = /"exitCode"\s*:\s*(-?\d+)|exit(?:\s+code)?\s*[:=]?\s*(-?\d+)/i.exec(typeof p.actual === 'string' ? p.actual : '');
  const code = exit ? exit[1] ?? exit[2] : undefined;
  return `outcome=${p.outcome}${code !== undefined ? ` (exit ${code})` : ''}`;
}

/** A basis candidate: an entry or pattern the agent was shown and did not cite, ranked by overlap with its expectation. */
interface BasisCandidate { id: string; kind: 'entry' | 'pattern'; knowledgeRef?: string; score?: number }

/**
 * What a prediction record carries beyond the fields every runtime writes:
 * the stated confidence and the shown beliefs it may have rested on. Read
 * defensively, since records kept from older runs lack them.
 */
function extrasOf(p: PredictionRecord): { confidence?: Confidence; basisCandidates: BasisCandidate[] } {
  const raw = p as PredictionRecord & { confidence?: unknown; basisCandidates?: unknown };
  const basisCandidates = Array.isArray(raw.basisCandidates)
    ? (raw.basisCandidates as unknown[]).filter((c): c is BasisCandidate => !!c && typeof c === 'object'
      && typeof (c as BasisCandidate).id === 'string' && !!(c as BasisCandidate).id
      && ((c as BasisCandidate).kind === 'entry' || (c as BasisCandidate).kind === 'pattern'))
    : [];
  return { confidence: confidenceOf(raw.confidence), basisCandidates };
}

/** An attribution read from untrusted reviewer output, or undefined when it names no known source. */
function attributionOf(raw: unknown): Attribution | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { source, id, note } = raw as { source?: unknown; id?: unknown; note?: unknown };
  if (!(ATTRIBUTION_SOURCES as readonly unknown[]).includes(source)) return undefined;
  return { source: source as AttributionSource,
    ...(typeof id === 'string' && id.trim() ? { id: id.trim().slice(0, 300) } : {}),
    ...(typeof note === 'string' && note.trim() ? { note: note.trim().slice(0, 500) } : {}) };
}

/** Whether a predicted episode looks like a miss to anyone: the agent, the status comparison, or a decision model. */
function looksMissed(p: PredictionRecord, judged?: Judgment): boolean {
  return p.selfAssessment?.verdict === 'missed' || p.verdict === 'contradicted'
    || p.decisionVerdict?.verdict === 'contradicted' || (!!judged && judged.choice === 'contradicted' && judged.p >= 0.5);
}

/**
 * How surprising a miss was, in bits, by the confidence it was stated with.
 * A prediction stated without a confidence counts as `likely`, between a
 * guess and a sure claim.
 */
function missSurprise(p: PredictionRecord): number {
  return surpriseBits(extrasOf(p).confidence ?? 'likely', false);
}

/** A whole expectation, never cut: every reader of a prediction compares against all of it. */
/** The shortest an expectation is ever shown in the index: enough to read the claim. */
const INDEX_EXPECT_FLOOR = 240;
/** The whole prediction index: full rows, then short ones. */
const INDEX_SECTION_BUDGET = 24000;

function expectText(p: PredictionRecord): string {
  return p.expect?.trim() || '(missing)';
}

/** The full result of an episode: `read_evidence` with this `ref` returns it whole. */
function observationRef(taskId: string, p: PredictionRecord): string {
  return p.actualRef ?? `${taskId}:step:${p.step}`;
}

/** An entry's evidence counters in a few words: "cited held 2, missed 5; shown held 1, missed 0; confidence 0.31, flagged". */
function evidenceLine(e: EntryEvidence): string {
  return `cited held ${e.held ?? 0}, missed ${e.missed ?? 0}; shown held ${e.shownHeld ?? 0}, missed ${e.shownMissed ?? 0}`
    + `${typeof e.confidence === 'number' ? `; confidence ${fmtP(e.confidence)}` : ''}${e.flagged ? ', flagged' : ''}`;
}

/** Entries the KnowledgeBase flags (misses outnumber holds after enough tests): candidates to narrow or dispute. */
function renderFlagged(entries: Array<ShownEntry | null | undefined>): string {
  const flagged = entries.filter((e): e is ShownEntry => !!e?.evidence?.flagged && e.type !== 'pattern');
  if (!flagged.length) return '';
  return `Entries whose evidence is flagged (predictions resting on them missed more often than they held): candidates to narrow (narrow_entry, with the scope where the claim still holds) or dispute (dispute_entry), after reading the misses behind them:\n`
    + flagged.slice(0, 8).map(e => `- ${clipText(e.title, 100)} [id=${e.id}]: ${evidenceLine(e.evidence!)}`).join('\n');
}

/** A competing claim beside the established entry it challenges, both clipped. */
function renderCompeting(pairs: Array<{ claim: ShownEntry; established: ShownEntry }>): string {
  if (!pairs.length) return '';
  const clip = (e: ShownEntry) => clipText((e.content ?? '').replace(/\s+/g, ' '), 280);
  return `Competing claims (an agent wrote a different claim under the title of established knowledge; the established entry was left as it was). Weigh each pair against what this work observed: when the challenger holds, revise the established entry (update_entry) and archive the challenger, or confirm the challenger (confirm_entry) and supersede the established one with it; when the established entry holds, archive the challenger; when this work says nothing about it, leave both:\n`
    + pairs.map(({ claim, established }) =>
      `- ${clipText(established.title, 100)}\n  established [id=${established.id}${established.evidence ? `; ${evidenceLine(established.evidence)}` : ''}]: ${clip(established)}\n  challenger [id=${claim.id}]: ${clip(claim)}`).join('\n');
}

/** Entries agents rely on most and have tested least, bearing on the reviewed work. */
function renderUncertain(entries: ShownEntry[]): string {
  if (!entries.length) return '';
  return `Relied on, little tested, and bearing on this work (the knowledge most worth checking): where this work's record bears on one, record what it showed (confirm_entry when the work bore it out; update_entry, narrow_entry or dispute_entry when it did not). Where the record is silent, leave it:\n`
    + entries.map(e => `- ${clipText(e.title, 100)} [id=${e.id}] read ${e.accessCount ?? 0}x, ${e.evidence ? evidenceLine(e.evidence) : 'untested'}: ${clipText((e.content ?? '').replace(/\s+/g, ' '), 200)}`).join('\n');
}

/** One observe_entry effect, with the key that dedupes it within a review. */
type EntryObservation = Record<string, unknown> & { key: string; evidenceRefs: string[] };

/**
 * The observe_entry effects a review owes (see TaskReviewer.observeEntries):
 * judged episodes over their cited entries (cited: true) and basis-candidate
 * entries (cited: false), then settled assumptions over their basis entries
 * (cited: true). Patterns are left out, an entry is observed once per
 * episode (cited first), anything a previous pass or review observed is
 * skipped, and at most MAX_ENTRY_OBSERVATIONS are returned.
 */
function entryObservations(extra: ReviewTaskExtra): EntryObservation[] {
  const out: EntryObservation[] = [];
  const done = new Set(extra.observedEntries ?? []);
  const previously = new Set(extra.previouslyAssessed ?? []);
  const push = (id: string, episode: string, o: Record<string, unknown> & { evidenceRefs: string[] }): void => {
    const key = `${id}@${episode}`;
    if (out.length >= MAX_ENTRY_OBSERVATIONS || done.has(key)) return;
    done.add(key);
    out.push({ action: 'observe_entry', id, key, ...o });
  };
  for (const r of extra.records ?? []) {
    const patternIds = new Set((r.injectedKnowledge ?? []).filter(k => k.source === 'pattern').map(k => k.id));
    for (const p of r.predictions ?? []) {
      const episode = `${r.taskId}:${p.step}`;
      const verdict = extra.assessments?.[episode]?.verdict;
      if ((verdict !== 'supported' && verdict !== 'contradicted') || previously.has(episode) || !isPredicted(p)) continue;
      const outcome = verdict === 'supported' ? 'held' : 'missed';
      for (const d of p.patterns ?? []) patternIds.add(d.id);
      const evidenceRefs = [`learning/assessment/${episode}`];
      const evidence = (cited: boolean) => `${cited ? 'A prediction citing this entry' : 'A prediction made with this entry in view, not citing it,'} ${outcome}: expected "${expectText(p)}" (${episode})`;
      for (const b of p.basis ?? []) {
        if (patternIds.has(b.id)) continue;
        push(b.id, episode, { outcome, cited: true, evidence: evidence(true), evidenceRefs, ...(b.knowledgeRef ? { knowledgeRef: b.knowledgeRef } : {}) });
      }
      for (const c of extrasOf(p).basisCandidates) {
        if (c.kind !== 'entry' || patternIds.has(c.id)) continue;
        push(c.id, episode, { outcome, cited: false, evidence: evidence(false), evidenceRefs, ...(c.knowledgeRef ? { knowledgeRef: c.knowledgeRef } : {}) });
      }
    }
  }
  // An assumption has no episode of its own; its observation cites the
  // goal's task records, which carry the plan that rested on it.
  const taskRefs = (extra.evidenceTaskIds ?? []).slice(0, 6).map(id => `learning/task/${id}`);
  for (const a of extra.person?.assumptions ?? []) {
    const outcome = a.status === 'confirmed' || a.status === 'held' ? 'held' : a.status === 'corrected' || a.status === 'missed' ? 'missed' : undefined;
    if (!outcome || !taskRefs.length) continue;
    const how = a.status === 'confirmed' || a.status === 'corrected' ? `the person ${a.status} it` : `a read-only check found it ${a.status === 'held' ? 'holds' : 'does not hold'}`;
    for (const id of a.basis ?? []) {
      push(id, `assumption:${a.id}`, { outcome, cited: true, evidenceRefs: taskRefs,
        evidence: `The goal's assumption ${a.id} ("${clipText(a.claim, 160)}") rested on this entry, and ${how}${a.answer ? `: "${clipText(a.answer, 160)}"` : ''}` });
    }
  }
  return out;
}

export class TaskReviewer extends Abject {
  private agentAbjectId?: AbjectId;
  /** transcriptBudget's last answer, re-asked of LLM after a minute. */
  private transcriptChars?: { chars: number; at: number };
  private goalManagerId?: AbjectId;
  private knowledgeBaseId?: AbjectId;
  private skillRegistryId?: AbjectId;

  /** Standalone-task counter per agent name; review fires when it crosses REVIEW_EVERY_N. */
  private taskCounters = new Map<string, number>();
  private reviewsToday = 0;
  private reviewsDay = '';
  /** The day's budget and what this requester has spent of it (from the LLM, all workspaces). */
  private budget = { limitUsd: DEFAULT_LEARNING_BUDGET_USD, spentUsd: 0, fetchedAt: 0 };
  private repairUsdToday = 0;
  private lastRepairAt = 0;
  /** Spend when the running repair started, to measure what it cost. */
  private repairSpendBaseline?: number;
  private dailyLoaded = false;
  private budgetSpentLoggedDay = '';

  /** One review or curation at a time; excess completions just tick counters. */
  private inFlight?: { ticketId: string; startedAt: number };
  private taskExtras = new Map<string, ReviewTaskExtra>();
  /** Goal reviews that arrived while a review was in flight. */
  private pendingGoalReviews: PendingGoalReview[] = [];
  /** Learning-value verdicts per goal (site reviewer.worth), oldest evicted first. */
  private worthByGoal = new Map<string, WorthVerdict>();
  private preparingReview = false;
  private drainingLearning = false;
  private recoveredLegacyReviews = false;
  /** Set once the reactions GoalManager holds pending were queued after this start. */
  private recoveredReactions = false;
  private reviewPoll?: ReturnType<typeof setInterval>;

  protected override async onStop(): Promise<void> {
    if (this.reviewPoll) clearInterval(this.reviewPoll);
  }

  /**
   * @param recoverLegacy Also recover proposals left by the older learning
   *   model. The initial drain from onInit passes false: the Factory registers
   *   this object in the registry only after init returns, and AgentAbject
   *   gates recovery on finding TaskReviewer there, so an attempt during init
   *   is rejected. The 30 s poll runs after registration and recovers then.
   */
  private async drainDurableReviews(recoverLegacy = true, startModels = true): Promise<void> {
    if (!this.goalManagerId || this.inFlight || this.preparingReview) return;
    await this.refreshBudget();
    // At boot the workspace is still registering, and a model call made now
    // fails the LLM's spend accounting (it finds the caller's GoalManager
    // through WorkspaceManager). So the first pass only settles and delivers;
    // repairs and reviews start with the 30 s poll.
    if (!startModels) { await this.drainLearningDecisions(false); return; }
    if (!this.underDailyCap()) { await this.drainLearningDecisions(false); return; }
    if (recoverLegacy && !this.recoveredLegacyReviews) await this.recoverLegacyReviews().catch(err => log.warn(`Legacy learning recovery deferred: ${String(err)}`));
    await this.drainLearningDecisions();
    if (this.inFlight) return;
    if (!this.recoveredReactions) await this.recoverReactionReviews().catch(err => log.warn(`Reaction review recovery deferred: ${String(err)}`));
    // Reviews the person's reactions asked for go first, ahead of routine
    // work. Each is tried once per pass (one still waiting is queued again).
    for (let n = this.pendingGoalReviews.filter(r => r.kind === 'reaction').length; n > 0 && !this.inFlight && !this.preparingReview
      && this.pendingGoalReviews[0]?.kind === 'reaction'; n--) {
      await this.onGoalTerminal(this.pendingGoalReviews.shift()!);
    }
    if (this.inFlight) return;
    // Private goals are never reviewed; GoalManager leaves them out, and so does this.
    const pending = (await this.request<PendingGoalReview[]>(request(this.id, this.goalManagerId, 'pendingReviews', {})))
      .filter(review => !isPrivatePayload(review));
    for (const review of this.worthByGoal.size && await this.worthOrdering() ? this.sortByWorth(pending) : pending) {
      await this.onGoalTerminal(review);
      if (this.inFlight) break;
    }
  }

  constructor() {
    super({
      manifest: {
        name: 'TaskReviewer',
        description:
          'Post-task learning loop. Reviews finished agent task transcripts and distills durable lessons into the KnowledgeBase, judges which injected knowledge actually helped, grows the workspace pattern language (pattern entries mined from goal execution records), and packages reusable procedures as skills (installed disabled, pending user approval). Also runs on-demand knowledge curation for the knowledge browser: merging near-duplicate entries and archiving stale ones, fail-closed and never touching user-authored entries.',
        version: '1.0.0',
        interface: {
          id: TASK_REVIEWER_INTERFACE,
          name: 'TaskReviewer',
          description: 'Post-task review and knowledge curation',
          methods: [
            {
              name: 'curate',
              description: 'Start an on-demand curation pass over agent/reviewer-authored knowledge entries: merge near-duplicates into umbrella entries (absorbed entries are archived, restorable) and archive obsolete ones. Returns immediately; results land in the knowledge base as the pass runs.',
              parameters: [],
              returns: { kind: 'object', properties: {
                started: { kind: 'primitive', primitive: 'boolean' },
                message: { kind: 'primitive', primitive: 'string' },
              } },
            },
            {
              name: 'getReviewStatus',
              description: 'Inspect the reviewer: per-agent task counters, reviews run today, and whether a review or curation pass is in flight.',
              parameters: [],
              returns: { kind: 'object', properties: {
                reviewsToday: { kind: 'primitive', primitive: 'number' },
                busy: { kind: 'primitive', primitive: 'boolean' },
              } },
            },
            {
              name: 'goalReaction',
              description: 'GoalManager\'s notification that the person reacted to a goal (a correction, a redirect, an unhappy reaction). The goal is reviewed again ahead of routine work, even when it was reviewed before, and the review is acknowledged with reaction: true. Only GoalManager\'s notification is honored.',
              parameters: [
                { name: 'goalId', type: { kind: 'primitive', primitive: 'string' }, description: 'The goal the person reacted to' },
                { name: 'kind', type: { kind: 'primitive', primitive: 'string' }, description: 'The reaction kind: correction, redirect or unhappy', optional: true },
                { name: 'negative', type: { kind: 'primitive', primitive: 'boolean' }, description: 'True for a reaction worth a review of its own', optional: true },
              ],
              returns: { kind: 'primitive', primitive: 'undefined' },
            },
          ],
          events: [
            { name: 'reviewCompleted', description: 'A post-task review finished', payload: { kind: 'object', properties: {} } },
          ],
        },
        tags: ['system', 'knowledge', 'agent'],
      },
    });

    this.setupHandlers();
  }

  override checkInvariants(): void {
    super.checkInvariants();
    invariant(this.taskCounters instanceof Map, 'taskCounters must be a Map');
    invariant(this.reviewsToday >= 0, 'reviewsToday must be non-negative');
    invariant(this.worthByGoal.size <= WORTH_CACHE_MAX, 'worth verdicts must stay bounded');
  }

  protected override async onInit(): Promise<void> {
    this.agentAbjectId = await this.requireDep('AgentAbject');
    this.goalManagerId = await this.discoverDep('GoalManager') ?? undefined;
    // KnowledgeBase/SkillRegistry may register after this object during
    // workspace bootstrap; they resolve lazily on first use (getKbId /
    // getSkillRegistryId), never only at init.

    // Register as an agent so reviews run through the shared OTA loop.
    // canExecute: false keeps the scrum dispatcher from assigning it work;
    // it only ever runs tasks it starts itself. joinsPlanning: false keeps
    // planning polls from asking it at all: its answer is always PASS.
    await this.request(request(this.id, this.agentAbjectId, 'registerAgent', {
      name: 'TaskReviewer',
      description: 'Internal post-task reviewer. Reviews finished transcripts to grow the knowledge base; it does not take on user goals.',
      canExecute: false,
      joinsPlanning: false,
      config: {
        snapshotMethod: 'snapshotTask', restoreMethod: 'restoreTask', completionMethod: 'completeReview',
        maxSteps: 10,
        timeout: 180000,
        terminalActions: {
          done: { type: 'success' as const, resultFields: ['result'] },
          fail: { type: 'error' as const, resultFields: ['reason'] },
        },
        queueName: `task-reviewer-${this.id}`,
      },
    }));

    // Subscribe to AgentAbject task-lifecycle events (standalone-task
    // cadence) and GoalManager goal-lifecycle events (goal reviews).
    this.send(request(this.id, this.agentAbjectId, 'addDependent', {}));
    if (this.goalManagerId) {
      this.send(request(this.id, this.goalManagerId, 'addDependent', {}));
    }

    this.reviewPoll = setInterval(() => { void this.drainDurableReviews().catch(err => log.warn(String(err))); }, 30000);
    this.reviewPoll.unref?.();
    void this.drainDurableReviews(false, false).catch(err => log.warn(String(err)));
    log.info('TaskReviewer registered; reviewing on goal completion + standalone-task cadence');
  }

  protected override askBusyStatus(): string | undefined {
    return this.inFlight ? 'running a review/curation pass' : undefined;
  }

  protected override askPrompt(_question: string): string {
    return super.askPrompt(_question) + `\n\n## TaskReviewer
I am the workspace's post-task learning loop. After agents finish tasks, I review their transcripts and save durable lessons to the KnowledgeBase, credit the knowledge entries that helped, and package reusable procedures as skills for the user to approve. The knowledge browser's Curate button asks me to consolidate and tidy the knowledge store on demand.

My work is internal maintenance of this workspace's memory. When invited to contribute to a Sprint Plan, reply PASS.`;
  }

  // ═══════════════════════════════════════════════════════════════════
  // Handlers
  // ═══════════════════════════════════════════════════════════════════

  private setupHandlers(): void {
    this.on('recordKnowledgeSelection', async msg => {
      await this.requireTaskRuntime(msg, this.agentAbjectId);
      const { taskId, selection } = msg.payload as { taskId: string; selection: { id: string; knowledgeRef?: string; complete?: boolean } };
      const extra = this.taskExtras.get(taskId);
      if (extra && selection.knowledgeRef) (extra.knowledgeRefs ??= {})[selection.id] = selection.knowledgeRef;
      if (extra && selection.knowledgeRef && selection.complete) (extra.fullKnowledgeRefs ??= {})[selection.id] = selection.knowledgeRef;
      return { success: !!extra };
    });
    this.on('completeReview', async msg => {
      await this.requireTaskRuntime(msg, this.agentAbjectId);
      const { taskId, result, summaryFidelity } = msg.payload as { taskId: string; result?: unknown; summaryFidelity?: unknown };
      return this.completeReview(taskId, result, summaryFidelity);
    });
    this.on('taskCancelled', async msg => {
      await this.requireTaskRuntime(msg, this.agentAbjectId);
      const extra = this.taskExtras.get((msg.payload as { taskId: string }).taskId);
      if (extra) extra.cancelled = true;
      return { success: true };
    });
    this.on('snapshotTask', msg => {
      if (msg.routing.from !== this.agentAbjectId) throw new Error('Only the task runtime can snapshot this task');
      return structuredClone(this.taskExtras.get((msg.payload as { taskId: string }).taskId));
    });
    this.on('restoreTask', msg => {
      if (msg.routing.from !== this.agentAbjectId) throw new Error('Only AgentAbject may restore task state');
      const { taskId, snapshot } = msg.payload as { taskId: string; snapshot: ReviewTaskExtra };
      if (!snapshot) throw new Error('Missing specialist checkpoint');
      if (this.inFlight && this.inFlight.ticketId !== taskId) throw new Error('Another review is running; retry when it settles');
      this.inFlight = { ticketId: taskId, startedAt: Date.now() };
      this.taskExtras.set(taskId, { ...structuredClone(snapshot), cancelled: false });
      return { success: true };
    });

    // Aspect-named event from AgentAbject.changed('taskCompleted', ...).
    // The sender guard matters twice over: it keeps this to the single
    // handler style (not the generic 'changed' one), and GoalManager emits
    // its own 'taskCompleted' aspect which must not tick the counters.
    this.on('taskCompleted', async (msg: AbjectMessage) => {
      if (msg.routing.from !== this.agentAbjectId) return;
      const ev = msg.payload as TaskCompletedEvent;
      if (!ev?.taskId || ev.agentId === this.id) return;
      // A private task's event carries no goal and no content: it is never counted or reviewed.
      if (isPrivatePayload(ev)) return;
      // Goal-bound tasks wait for their goal's outcome; only standalone
      // tasks run on the counter cadence.
      if (ev.goalId) return;
      this.onStandaloneTaskCompleted(ev).catch(err =>
        log.warn(`review trigger failed: ${err instanceof Error ? err.message : String(err)}`));
    });

    // Goal terminal events from GoalManager: the real review moment for
    // everything that ran under the goal.
    this.on('goalCompleted', async (msg: AbjectMessage) => {
      if (msg.routing.from !== this.goalManagerId) return;
      const { goalId, result } = msg.payload as { goalId: string; result?: unknown };
      if (!goalId || isPrivatePayload(msg.payload)) return;
      this.onGoalTerminal({ goalId, outcome: 'completed', detail: typeof result === 'string' ? result : undefined })
        .catch(err => log.warn(`goal review failed: ${err instanceof Error ? err.message : String(err)}`));
    });

    this.on('goalFailed', async (msg: AbjectMessage) => {
      if (msg.routing.from !== this.goalManagerId) return;
      const { goalId, error } = msg.payload as { goalId: string; error?: string };
      if (!goalId || isPrivatePayload(msg.payload)) return;
      if (error === 'Stopped by user') return;
      this.onGoalTerminal({ goalId, outcome: 'failed', detail: error })
        .catch(err => log.warn(`goal review failed: ${err instanceof Error ? err.message : String(err)}`));
    });

    // The person reacted to a goal (GoalManager.changed('goalReaction')):
    // the most valuable surprise there is, so the goal is reviewed again,
    // ahead of routine work, whether or not it was reviewed before.
    this.on('goalReaction', async (msg: AbjectMessage) => {
      if (msg.routing.from !== this.goalManagerId) return;
      const { goalId, kind } = msg.payload as { goalId?: string; kind?: string; negative?: boolean };
      if (typeof goalId !== 'string' || !goalId || isPrivatePayload(msg.payload)) return;
      this.onGoalReaction(goalId, kind)
        .catch(err => log.warn(`reaction review failed: ${err instanceof Error ? err.message : String(err)}`));
    });

    // Terminal result of a review/curation task this object started.
    this.onDelivery('taskResult', async (msg: AbjectMessage) => {
      if(msg.routing.from!==this.agentAbjectId)throw new Error('Task result must come from AgentAbject');
      this.retainTaskResult(msg.payload);
      const { ticketId } = msg.payload as { ticketId: string };
      if (this.inFlight?.ticketId !== ticketId) return;
      const extra = this.taskExtras.get(ticketId);
      const succeeded = (msg.payload as { success?: boolean }).success === true;
      if (extra?.goalId && this.goalManagerId && extra.kind !== 'repair') {
        const report = this.learningReport(extra, !succeeded || extra.cancelled === true);
        await this.request(request(this.id, this.goalManagerId, 'ackReview', { goalId: extra.goalId, report, ...(extra.reaction ? { reaction: true } : {}) }));
        if (extra.reaction && extra.settlesReview) await this.request(request(this.id, this.goalManagerId, 'ackReview', { goalId: extra.goalId, report }));
      }
      this.inFlight = undefined; this.taskExtras.delete(ticketId);
      if (extra?.kind === 'repair') void this.settleRepairSpend().catch(() => undefined);
      for (const taskId of succeeded ? extra?.reviewedTaskIds ?? [] : []) {
        // The transcripts have served their purpose; free them.
        this.send(request(this.id, this.agentAbjectId!, 'releaseTask', { taskId }));
      }
      this.changed('reviewCompleted', { kind: extra?.kind ?? 'review' });

      // Drain a goal review that arrived while this one was running, the
      // one judged most valuable first when reviewer.worth acts.
      if (this.worthByGoal.size && await this.worthOrdering()) this.sortByWorth(this.pendingGoalReviews);
      const next = this.pendingGoalReviews.shift();
      if (next) {
        this.onGoalTerminal(next).catch(err =>
          log.warn(`queued goal review failed: ${err instanceof Error ? err.message : String(err)}`));
      }
    });

    // ── Curate button (knowledge browser) ──
    this.on('curate', async () => {
      if (!(await this.getKbId())) {
        return { started: false, message: 'KnowledgeBase not available in this workspace' };
      }
      if (this.inFlight) {
        this.clearStuckReview();
        if (this.inFlight) return { started: false, message: 'A review or curation pass is already running' };
      }
      const started = await this.startCuration();
      return started
        ? { started: true, message: 'Curation pass started; entries update as it runs' }
        : { started: false, message: 'Nothing to curate (no agent/reviewer entries)' };
    });

    this.on('getReviewStatus', async () => ({
      reviewsToday: this.reviewsToday,
      budget: { limitUsd: this.budget.limitUsd, spentUsd: this.budget.spentUsd, repairUsd: this.repairUsdToday },
      busy: !!this.inFlight || this.preparingReview,
      pending: this.pendingGoalReviews.length,
      counters: Object.fromEntries(this.taskCounters),
    }));

    // ── OTA callbacks ──
    this.on('agentObserve', async (msg: AbjectMessage) => {
      await this.requireTaskRuntime(msg,this.agentAbjectId);
      const { taskId } = msg.payload as { taskId: string };
      const extra = this.taskExtras.get(taskId);
      return { observation: extra?.lastResult ? 'The last action result is already in the conversation. Continue evaluating predictions, pattern applications and evidence.' : 'Begin. The learning dossier, prefetched knowledge and the pattern language woven for this work are in the conversation above.', tier: 'balanced' };
    });

    this.on('agentAct', async (msg: AbjectMessage) => {
      await this.requireTaskRuntime(msg,this.agentAbjectId);
      const { taskId, action } = msg.payload as { taskId: string; action: AgentAction };
      return this.applyReviewAction(taskId, action);
    });
  }

  private async recoverLegacyReviews(): Promise<void> {
    const proposals = await this.request<Array<{ taskId: string; goalId: string; result: Record<string, unknown>; records: TranscriptResponse[] }>>(request(this.id, this.agentAbjectId!, 'getRetainedReviewProposals', {}));
    for (const proposal of proposals) {
      const goal = await this.request<{ scratchpad: Record<string, any> } | null>(request(this.id, this.goalManagerId!, 'getGoal', { goalId: proposal.goalId }));
      if (!goal || goal.scratchpad['learning/review'] !== 'partial' || Object.entries(goal.scratchpad).some(([k,v]) => k.startsWith('learning/decision/') && v.reviewTaskId === proposal.taskId)) continue;
      // Recovery supplies the available episode records, not a semantic
      // association missing from the old model response. That item requires
      // a focused repair, which receives these original records as evidence.
      const effects = Array.isArray(proposal.result.knowledgeUpdates) ? proposal.result.knowledgeUpdates : [proposal.result.knowledgeUpdates];
      const r = await this.request<{ success: boolean; decision: LearningDecision }>(request(this.id, this.goalManagerId!, 'recordLearningDecision', {
        goalId: proposal.goalId, reviewTaskId: proposal.taskId, operationId: `legacy-review:${proposal.taskId}`, effects,
        context: { recoveredFrom: proposal.taskId, evidence: proposal.result.evidence, evidenceRefs: proposal.records.map(r => `learning/task/${r.taskId}`),
          originalResult: proposal.result, originalReport: goal.scratchpad['learning/reviewOutcome'] },
      }));
      if (!r.success) throw new Error('Legacy correction journal rejected recovery');
      let decision = r.decision;
      for (const effect of decision.effects) decision = await this.changeEffect(decision, effect, { state: 'needs_repair', error: 'Recovered legacy proposal: compare original evidence and current knowledge before applying; do not repeat already saved corrections' });
    }
    this.recoveredLegacyReviews = true;
  }

  private async changeEffect(decision: LearningDecision, effect: LearningEffect, change: Record<string, unknown>): Promise<LearningDecision> {
    const r = await this.request<{ success: boolean; decision: LearningDecision }>(request(this.id, this.goalManagerId!, 'changeLearningEffect', {
      goalId: decision.goalId, decisionId: decision.id, effectId: effect.id, change,
    }), 5000);
    if (!r.success) throw new Error('Learning journal rejected progress');
    return r.decision;
  }

  /** Every proposal is durable before lookup/validation. Both action forms use this path. */
  private async proposeLearning(taskId: string, effects: unknown[], context: Record<string, unknown>): Promise<LearningDecision> {
    const extra = this.taskExtras.get(taskId)!;
    effects = withInboundLinks(effects);
    context = { ...context, scope: context.scope ?? extra.knowledgeScope };
    if (!extra.goalId || !this.goalManagerId) throw new Error('Episode-linked learning requires a goal');
    const r = await this.request<{ success: boolean; decision: LearningDecision }>(request(this.id, this.goalManagerId, 'recordLearningDecision', {
      goalId: extra.goalId, reviewTaskId: taskId, operationId: `${taskId}:${await learningFingerprint({ effects, context })}`, context, effects,
    }), 5000);
    if (!r.success) throw new Error('Learning decision identity conflict');
    let decision = r.decision;
    // Version references describe the claim in the review dossier. Unknown
    // historical versions remain unknown; do not substitute today's version.
    for (const effect of decision.effects) {
      if (!effect.attempts && (effect.input.action === 'record_pattern_application' || effect.input.action === 'observe_pattern')) {
        const lesson = await this.lessonDisposition(effect.input, extra.knowledgeRefs);
        if (lesson) { decision = await this.changeEffect(decision, effect, { prepare: lesson }); continue; }
      }
      if (!effect.attempts && effect.input.action === 'record_pattern_application' && effect.input.application) {
        const app = effect.input.application as Record<string, unknown>;
        const bound = this.bindApplication(extra, String(effect.input.id), app);
        // A verdict with no recorded use to bind to (the pattern was shown or
        // followed without a declaration) is still evidence about the
        // pattern: it lands as an observation beside the recorded uses.
        decision = await this.changeEffect(decision, effect, { prepare: bound
          ? { ...bound, verdict: app.verdict, evidence: app.evidence }
          : { action: 'observe_pattern', verdict: TaskReviewer.usefulnessVerdict(app.verdict), evidence: app.evidence ?? effect.input.evidence, relevance: 'shown' } });
      }
      const ref = extra.knowledgeRefs?.[String(effect.input.id)];
      if (!effect.attempts && !effect.input.knowledgeRef && ref) decision = await this.changeEffect(decision, effect, { prepare: { knowledgeRef: ref } });
      if (!effect.attempts && effect.input.action === 'supersede_entry') {
        // Only a complete, model-visible read can select an unchanged replacement.
        // A replacement revised in this decision is instead bound to its receipt.
        const replacementRef = extra.fullKnowledgeRefs?.[String(effect.input.replacementId)];
        decision = await this.changeEffect(decision, effect, { prepare: { replacementRef: replacementRef ?? null } });
      }
    }
    decision = await this.applyDecision(decision, extra);
    for (const e of decision.effects) if (e.state === 'applied' && e.input.action === 'record_pattern_application') {
      const assessed = (extra.applicationAssessments ??= {});
      assessed[`${e.input.taskId}:${e.input.step}:${e.input.id}`] = String(e.input.verdict);
      if (typeof e.input.applicationRef === 'string') assessed[e.input.applicationRef] = String(e.input.verdict);
    }
    extra.decisions = [...(extra.decisions ?? []).filter(d => d.id !== decision.id), decision];
    return decision;
  }

  /**
   * A pattern verdict about an entry that is not a pattern: the reviewer
   * judged a lesson the way it judges a pattern. What it found still bears
   * on that lesson, so it lands as the lesson's own disposition: helpful
   * confirms it, harmful disputes it, and no_effect or inconclusive records
   * no change, as does a verdict whose shown version of the lesson is
   * unknown (a confirmation binds to the claim the reviewer read). Undefined
   * when the target is a pattern, is gone, or cannot be read; those stay
   * pattern verdicts. The pattern fields are cleared so the journaled input
   * reads as the disposition it became.
   */
  private async lessonDisposition(input: Record<string, unknown>, knowledgeRefs?: Record<string, string>): Promise<Record<string, unknown> | undefined> {
    const id = typeof input.id === 'string' ? input.id : '';
    const kb = id ? await this.getKbId() : undefined;
    if (!kb) return undefined;
    const entry = await this.request<{ type?: string } | null>(request(this.id, kb, 'get', { id }), 5000).catch(() => null);
    if (!entry || entry.type === 'pattern') return undefined;
    const app = input.application && typeof input.application === 'object' ? input.application as Record<string, unknown> : {};
    const verdict = TaskReviewer.usefulnessVerdict(input.verdict ?? app.verdict);
    const knowledgeRef = knowledgeRefs?.[id] ?? input.knowledgeRef;
    const action = typeof knowledgeRef !== 'string' ? 'no_change' : verdict === 'helpful' ? 'confirm_entry' : verdict === 'harmful' ? 'dispute_entry' : 'no_change';
    const evidence = input.evidence ?? app.evidence;
    return {
      action, evidence: typeof evidence === 'string' && evidence.trim() ? evidence : `Judged ${verdict} as if it were a pattern`,
      knowledgeRef: action === 'no_change' ? undefined : knowledgeRef,
      application: undefined, applicationRef: undefined, verdict: undefined, relevance: undefined, outcome: undefined, taskId: undefined, step: undefined,
    };
  }

  /**
   * Which recorded application a verdict is about. Without a taskId it is
   * the plan's use of the pattern, when the goal's plan declared it; with a
   * taskId (and optionally a step) it is that task's own use, one application
   * however many of its steps cited the pattern. Undefined when ambiguous or
   * unrecorded; the journal then asks for a repair naming what is missing.
   */
  private bindApplication(extra: ReviewTaskExtra, patternId: string, app: Record<string, unknown>): Record<string, unknown> | undefined {
    const taskGiven = typeof app.taskId === 'string' && app.taskId !== '';
    // The plan's use binds when the KnowledgeBase holds it (or, unread, when the plan declared it).
    if (!taskGiven && extra.goalId && (extra.planApplicationsRecorded ?? extra.planPatternIds)?.includes(patternId)) {
      return { applicationRef: `${extra.goalId}:${patternId}`, outcome: extra.goalOutcome === 'failed' ? 'failure' : 'success' };
    }
    const episodes = (extra.records ?? []).flatMap(r => (r.predictions ?? []).flatMap(p => (p.patterns ?? [])
      .filter(a => a.id === patternId && !!a.applicationRef && (!taskGiven || (app.taskId === r.taskId && (app.step === undefined || app.step === p.step))))
      .map(a => ({ taskId: r.taskId, step: p.step, outcome: p.outcome, applicationRef: a.applicationRef! }))));
    const refs = [...new Set(episodes.map(e => e.applicationRef))];
    if (refs.length !== 1) return undefined;
    const outcomes = episodes.map(e => e.outcome);
    const outcome = outcomes.includes('failure') ? 'failure' : outcomes.every(o => o === 'unknown') ? 'unknown' : 'success';
    return { taskId: episodes[0].taskId, step: episodes[0].step, outcome, applicationRef: refs[0] };
  }

  private async applyDecision(initial: LearningDecision, extra?: ReviewTaskExtra): Promise<LearningDecision> {
    let decision = initial;
    const deadline = Date.now() + 8000;
    const ordered = [...decision.effects].sort((a,b) => Number(['archive_entry','supersede_entry'].includes(String(a.input.action))) - Number(['archive_entry','supersede_entry'].includes(String(b.input.action))));
    for (const original of ordered) {
      let effect = decision.effects.find(e => e.id === original.id)!;
      if (effect.state !== 'proposed' || effect.nextAttemptAt > Date.now()) continue;
      if (effect.dependsOn?.some(id => decision.effects.find(e => e.id === id)?.state !== 'applied')) continue;
      if (extra?.cancelled) { decision = await this.changeEffect(decision, effect, { state: 'waiting', error: 'Review cancelled; explicit resumption required' }); continue; }
      if (Date.now() >= deadline) break;
      if (effect.attempts >= 3) { decision = await this.changeEffect(decision, effect, { state: 'waiting', error: 'Delivery retry budget exhausted; reconcile the receipt before explicit resumption' }); continue; }
      if (!effect.attempts && (effect.input.action === 'save_pattern' || effect.input.action === 'update_pattern')) {
        decision = await this.preparePatternEffect(decision, effect);
        effect = decision.effects.find(e => e.id === original.id)!;
        if (effect.state !== 'proposed') continue;
      }
      const error = validateLearningEffect(decision, effect);
      if (error) { decision = await this.changeEffect(decision, effect, { state: 'needs_repair', error }); continue; }
      if (effect.input.action === 'no_change') { decision = await this.changeEffect(decision, effect, { state: 'applied', receipt: { disposition: 'no_change', reason: effect.input.evidence, decisionId: decision.id } }); continue; }
      try {
        decision = await this.changeEffect(decision, effect, { attempt: true });
        effect = decision.effects.find(e => e.id === effect.id)!;
        if (!(await this.getKbId())) throw new Error('KnowledgeBase unavailable');
        if (extra?.cancelled) { decision = await this.changeEffect(decision, effect, { state: 'waiting', error: 'Review cancelled before delivery' }); continue; }
        const r = await this.request<{ success: boolean; receipt?: unknown; error?: string; retryable?: boolean }>(request(this.id, this.knowledgeBaseId!, 'applyLearningDecision', {
          goalId: decision.goalId, decisionId: decision.id, effectId: effect.id,
        }), 5000);
        if (r.success && r.receipt) decision = await this.changeEffect(decision, effect, { state: 'applied', receipt: r.receipt });
        else decision = await this.changeEffect(decision, effect, { state: r.retryable ? 'proposed' : 'needs_repair', error: r.error ?? 'Receiver did not acknowledge a durable receipt' });
      } catch (err) {
        // Reuse the immutable operation on a lost acknowledgment. Never issue
        // a semantic replacement until the original receiver result is known.
        decision = await this.changeEffect(decision, effect, { error: `Delivery unresolved: ${err instanceof Error ? err.message : String(err)}` });
      }
    }
    return decision;
  }

  /**
   * save_pattern and update_pattern reach the receiver as the entry writes
   * they build: a new 'pattern' entry, or the stored pattern with the
   * supplied sections merged in. Preparing here rather than at proposal
   * covers repaired effects too, and a body that does not build goes back
   * for repair carrying the reason, so the reviewer can fix the section.
   */
  private async preparePatternEffect(decision: LearningDecision, effect: LearningEffect): Promise<LearningDecision> {
    const input = effect.input;
    if (input.action === 'save_pattern') {
      const built = makePattern({ ...input, evidence: input.evidence ?? 'Candidate interpretation; see linked episode' });
      if (!built.ok) return this.changeEffect(decision, effect, { state: 'needs_repair', error: `save_pattern: ${built.error}` });
      return this.changeEffect(decision, effect, { prepare: {
        action: 'save_entry', id: typeof input.id === 'string' && input.id ? input.id : uuidv4(),
        title: built.pattern.name, type: 'pattern', content: serializePattern(built.pattern),
        tags: ['pattern', ...(Array.isArray(input.tags) ? input.tags.filter(t => typeof t === 'string' && t !== 'candidate-pattern') : [])],
      } });
    }
    const kb = await this.getKbId();
    const current = kb && typeof input.id === 'string'
      ? await this.request<{ title: string; knowledgeRef?: string; pattern?: Record<string, unknown> & { links: string[] } } | null>(request(this.id, kb, 'get', { id: input.id })).catch(() => null)
      : null;
    const stored = current?.pattern;
    if (!stored) return this.changeEffect(decision, effect, { state: 'needs_repair', error: `update_pattern: ${String(input.id)} is not a pattern entry; update_entry revises other knowledge` });
    const merged: Record<string, unknown> = { ...stored, name: current.title };
    // The journal copies the decision's shared evidence into effects that
    // carry none; that statement is about the episode, not this pattern's
    // Evidence section, so only evidence written for the pattern replaces it.
    const inherited = (field: string): boolean => field === 'evidence' && input.evidence === decision.context.evidence;
    for (const field of PATTERN_FIELDS) if (!inherited(field) && typeof input[field] === 'string' && (input[field] as string).trim()) merged[field] = input[field];
    merged.links = [...new Set([...stored.links, ...(Array.isArray(input.addLinks) ? input.addLinks : [])])];
    const built = makePattern(merged);
    if (!built.ok) return this.changeEffect(decision, effect, { state: 'needs_repair', error: `update_pattern: ${built.error}` });
    return this.changeEffect(decision, effect, { prepare: { action: 'update_entry', content: serializePattern(built.pattern), knowledgeRef: current.knowledgeRef } });
  }

  /**
   * Settle what needs no model, so only work that can still move reaches the
   * repair queue:
   * - a pattern verdict with no recorded use to bind to becomes an
   *   observation about the pattern (it can never bind, and no repair could
   *   invent the provenance it lacks), and so does one that disagrees with a
   *   verdict already recorded for that use;
   * - a pattern verdict that is not a usefulness verdict ("applied") maps to
   *   inconclusive;
   * - an effect whose one repair is spent, or a repair that never reported
   *   back within REPAIR_SETTLE_MS, is abandoned with its last error as the
   *   reason (kept in the journal);
   * - a delivery that ran out of attempts is retried after DELIVERY_RETRY_MS,
   *   at most MAX_DELIVERY_RESUMES times, then abandoned;
   * - learning paused by a stopped goal or a cancelled review and not
   *   resumed within PAUSED_SETTLE_MS is abandoned, so the goal can archive;
   * - a retirement whose replacement was abandoned is abandoned with it,
   *   and an effect whose target entry no longer exists is abandoned.
   */
  private async settleLearningDecision(initial: LearningDecision, budget: { changes: number }): Promise<LearningDecision> {
    let decision = initial;
    const now = Date.now();
    const quiet = now - decision.updatedAt;
    for (const original of initial.effects) {
      if (budget.changes <= 0) break;
      const effect = decision.effects.find(e => e.id === original.id);
      if (!effect || effect.state === 'applied' || effect.state === 'abandoned') continue;
      const before = decision;
      const error = effect.error ?? '';
      let lesson: Record<string, unknown> | undefined;
      try {
        if (effect.state === 'needs_repair' && effect.input.action === 'record_pattern_application' && !effect.input.applicationRef
          && /Unresolved application/.test(error)) {
          const app = (effect.input.application ?? {}) as Record<string, unknown>;
          decision = await this.changeEffect(decision, effect, { repair: {
            action: 'observe_pattern', id: effect.input.id, verdict: TaskReviewer.usefulnessVerdict(effect.input.verdict ?? app.verdict),
            evidence: effect.input.evidence ?? app.evidence, relevance: 'shown',
            ...(Array.isArray(effect.input.evidenceRefs) ? { evidenceRefs: effect.input.evidenceRefs } : {}),
          }, error: 'Converted to an observation of the pattern; awaiting delivery' });
        } else if (effect.state === 'needs_repair' && ['observe_pattern', 'record_pattern_application'].includes(String(effect.input.action))
          && /Invalid pattern usefulness verdict/.test(error)) {
          decision = await this.changeEffect(decision, effect, { repair: { ...effect.input, verdict: TaskReviewer.usefulnessVerdict(effect.input.verdict) },
            error: 'Verdict mapped to a usefulness verdict; awaiting delivery' });
        } else if (effect.state === 'needs_repair' && /^Pattern not found/.test(error) && (lesson = await this.lessonDisposition(effect.input))) {
          // A verdict about a lesson rather than a pattern: it lands as the
          // lesson's own disposition (see lessonDisposition).
          decision = await this.changeEffect(decision, effect, { repair: {
            action: lesson.action, id: effect.input.id, evidence: lesson.evidence,
            ...(typeof lesson.knowledgeRef === 'string' ? { knowledgeRef: lesson.knowledgeRef } : {}),
            ...(Array.isArray(effect.input.evidenceRefs) ? { evidenceRefs: effect.input.evidenceRefs } : {}),
          }, error: 'A verdict about a lesson, not a pattern; recorded as the lesson\'s own disposition; awaiting delivery' });
        } else if (effect.state === 'needs_repair' && /^(Pattern not found|Knowledge target unavailable)/.test(error)) {
          // The entry it was about has since been merged or deleted; no
          // repair can supply the target it lacks.
          const reason = error.startsWith('Pattern') ? 'Its target is gone or is not a pattern entry' : 'Its target no longer exists';
          decision = await this.changeEffect(decision, effect, { state: 'abandoned', error: `${reason} (${error})` });
        } else if (effect.state === 'needs_repair' && effect.input.action === 'record_pattern_application' && /Conflicting application feedback/.test(error)) {
          // This use already carries another review's verdict. A second
          // reading that disagrees is still evidence about the pattern, so it
          // is kept beside the uses as an observation rather than lost.
          const app = (effect.input.application ?? {}) as Record<string, unknown>;
          decision = await this.changeEffect(decision, effect, { repair: {
            action: 'observe_pattern', id: effect.input.id, verdict: TaskReviewer.usefulnessVerdict(effect.input.verdict ?? app.verdict),
            evidence: effect.input.evidence ?? app.evidence, relevance: 'reassessed',
            ...(Array.isArray(effect.input.evidenceRefs) ? { evidenceRefs: effect.input.evidenceRefs } : {}),
          }, error: 'Another verdict is already recorded for this use; kept as an observation; awaiting delivery' });
        } else if (effect.state === 'needs_repair' && decision.repairAttempts >= 1) {
          decision = await this.changeEffect(decision, effect, { state: 'abandoned', error: `Repair spent without resolving: ${error || 'no reason recorded'}` });
        } else if (effect.state === 'waiting' && effect.repairClaimed && quiet > TaskReviewer.REPAIR_SETTLE_MS) {
          decision = await this.changeEffect(decision, effect, { state: 'abandoned', error: `Repair claimed but never reported back: ${error}` });
        } else if (effect.state === 'waiting' && /Delivery|retry budget/i.test(error) && quiet > TaskReviewer.DELIVERY_RETRY_MS) {
          if ((effect.deliveryResumes ?? 0) >= TaskReviewer.MAX_DELIVERY_RESUMES) {
            decision = await this.changeEffect(decision, effect, { state: 'abandoned', error: `Delivery kept failing: ${error}` });
          } else {
            const r = await this.request<{ success: boolean; decision: LearningDecision }>(request(this.id, this.goalManagerId!, 'resumeLearningDecision',
              { goalId: decision.goalId, decisionId: decision.id, deliveryOnly: true }), 5000);
            if (r.success) decision = r.decision;
          }
        } else if (effect.state === 'proposed' && effect.dependsOn?.some(id => decision.effects.find(d => d.id === id)?.state === 'abandoned')) {
          // A retirement waits for its replacement to land; once that was
          // abandoned, the retirement can never apply and stays undone.
          decision = await this.changeEffect(decision, effect, { state: 'abandoned', error: 'The replacement it waited for was abandoned, so this retirement stays undone' });
        } else if (effect.state === 'waiting' && /explicit (learning )?resumption required/i.test(error) && quiet > TaskReviewer.PAUSED_SETTLE_MS) {
          decision = await this.changeEffect(decision, effect, { state: 'abandoned', error: `Not resumed within ${Math.round(TaskReviewer.PAUSED_SETTLE_MS / 86400000)} days: ${error}` });
        }
      } catch (err) {
        log.warn(`settling learning effect ${effect.id.slice(0, 8)} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (decision !== before) budget.changes--;
    }
    return decision;
  }

  /**
   * A pattern verdict the KnowledgeBase accepts. "applied" (and a missing
   * verdict) says the pattern was used and its effect never judged, which is
   * what inconclusive means; mapping it here saves a model repair per decision.
   */
  private static usefulnessVerdict(raw: unknown): string {
    return typeof raw === 'string' && ['helpful', 'no_effect', 'harmful', 'inconclusive'].includes(raw) ? raw : 'inconclusive';
  }

  /** Goals whose runtime faults were already reported (bounded). */
  private reportedRuntimeFaults = new Set<string>();

  /**
   * Tell the person when the runtime ended tasks of a goal (an inactivity
   * watchdog, a dead worker). Those failures belong to the system, not the
   * world, so they go to the person rather than into the world model. A task
   * superseded by a newer plan is routine and not reported.
   */
  private reportRuntimeFaults(goalId: string, records: TranscriptResponse[]): void {
    const faults = records.map(r => ({ r, fault: parseRuntimeFault(r.error) }))
      .filter((x): x is { r: TranscriptResponse; fault: NonNullable<ReturnType<typeof parseRuntimeFault>> } => !!x.fault && x.fault.code !== 'superseded');
    if (faults.length === 0 || this.reportedRuntimeFaults.has(goalId)) return;
    if (this.reportedRuntimeFaults.size > 500) this.reportedRuntimeFaults.clear();
    this.reportedRuntimeFaults.add(goalId);
    const text = `A goal lost ${faults.length} task(s) to a runtime fault: ${faults.map(x => `${x.r.agentName} (${x.fault.code})`).join(', ')}. `
      + `Its review leaves the knowledge base unchanged for those tasks.`;
    log.warn(`${text} goal=${goalId.slice(0, 8)}`);
    void this.discoverDep('NotificationCenter').then(nc => {
      if (nc) this.send(request(this.id, nc, 'notify', { message: text, level: 'warning' }));
    }).catch(() => undefined);
  }

  /** Whether a decision has work this pass can do: a due delivery, or a repair it may still claim. */
  private learningCanProgress(decision: LearningDecision): boolean {
    if (decision.paused) return false;
    const now = Date.now();
    return decision.effects.some(e => (e.state === 'proposed' && e.nextAttemptAt <= now
        && !e.dependsOn?.some(id => decision.effects.find(d => d.id === id)?.state !== 'applied'))
      || (e.state === 'needs_repair' && decision.repairAttempts === 0));
  }

  private static readonly REPAIR_SETTLE_MS = 60 * 60 * 1000;
  private static readonly DELIVERY_RETRY_MS = 30 * 60 * 1000;
  private static readonly MAX_DELIVERY_RESUMES = 3;
  private static readonly PAUSED_SETTLE_MS = 14 * 24 * 60 * 60 * 1000;
  private static readonly SETTLE_CHANGES_PER_PASS = 20;
  private static readonly DECISIONS_PER_PASS = 20;

  private async drainLearningDecisions(allowRepair = true): Promise<void> {
    if (this.drainingLearning || !this.goalManagerId || this.inFlight) return;
    this.drainingLearning = true;
    try {
      const pendingDecisions = await this.request<LearningDecision[]>(request(this.id, this.goalManagerId, 'pendingLearningDecisions', {}));
      // Settle mechanically first, then work on decisions that can move: a
      // decision waiting on nothing anyone will do must not hold the front
      // of the queue while work behind it waits.
      // Each change rewrites its goal's learning checkpoint, so a backlog is
      // settled a bounded number of changes per pass rather than all at once.
      const budget = { changes: TaskReviewer.SETTLE_CHANGES_PER_PASS };
      const decisions: LearningDecision[] = [];
      for (const pending of pendingDecisions) {
        const settled = budget.changes > 0 ? await this.settleLearningDecision(pending, budget) : pending;
        if (this.learningCanProgress(settled)) decisions.push(settled);
      }
      // Delivery is mechanical, so a pass delivers many decisions; a model
      // repair is costly, so a pass starts at most one.
      let repairStarted = false;
      for (const pending of decisions.slice(0, TaskReviewer.DECISIONS_PER_PASS)) {
        const decision = await this.applyDecision(pending);
        if (!allowRepair || repairStarted || this.inFlight) continue;
        if (decision.paused || !decision.effects.some(e => e.state === 'needs_repair') || decision.repairAttempts || !this.repairAllowed()) continue;
        const claim = await this.request<{ success: boolean; decision: LearningDecision }>(request(this.id, this.goalManagerId, 'claimLearningRepair', { goalId: decision.goalId, decisionId: decision.id }));
        if (!claim.success) continue;
        const taskId = `learning-repair-${decision.id}-${Date.now()}`;
        const refs: Record<string, string> = {};
        const claims = [];
        const targets = [...new Set(claim.decision.effects.filter(e => e.state === 'waiting' && e.repairClaimed).flatMap(e => [e.input.id, e.input.replacementId]).filter(id => typeof id === 'string'))];
        for (const id of targets) {
          const entry = await this.request<{ id: string; knowledgeRef?: string } | null>(request(this.id, this.knowledgeBaseId!, 'get', { id })).catch(() => null);
          if (entry?.knowledgeRef) refs[entry.id] = entry.knowledgeRef;
          claims.push(entry);
        }
        // Decisions cite evidence by reference; the repair reads the whole records.
        const evidence = await this.request<Record<string, unknown> | null>(request(this.id, this.goalManagerId, 'getLearningEvidence',
          { goalId: decision.goalId, decisionId: decision.id })).catch(() => null) ?? claim.decision.evidence;
        const records = Object.entries(evidence).filter(([key]) => key.startsWith('learning/task/')).map(([,r]) => r as TranscriptResponse);
        const knowledgeScope = typeof decision.context.scope === 'string' ? decision.context.scope : this.reviewScope(records);
        this.taskExtras.set(taskId, { kind: 'repair', goalId: decision.goalId, repairDecisionId: decision.id, decisions: [claim.decision], knowledgeRefs: refs, fullMaterial: JSON.stringify({ ...claim.decision, evidence }), records, knowledgeScope });
        this.inFlight = { ticketId: taskId, startedAt: Date.now() };
        try {
          await this.request(request(this.id, this.agentAbjectId!, 'startTask', { taskId,
            task: 'Repair only the unfinished learning effects. Preserve uncertainty and unaffected claims.',
            systemPrompt: this.reviewSystemPrompt() + '\nThis is one focused repair, not a new retrospective. Return done with result.repairs:[{effectId, input:{action,id,evidence,...}}]. Use evidenceRefs already recorded in the decision. If evidence does not justify a change, use no_change with a reason or leave the item waiting. Do not repeat completed effects or assessments. No additional repair turn will be scheduled automatically.',
            initialMessages: [{ role: 'user', content: JSON.stringify({ decisionId: decision.id, goalId: decision.goalId, context: { evidence: decision.context.evidence, scope: decision.context.scope, recoveredFrom: decision.context.recoveredFrom }, effects: claim.decision.effects.filter(e => e.state === 'waiting' && e.repairClaimed).slice(0,20).map(e => ({ id:e.id, input:{...e.input,content:typeof e.input.content === 'string' ? e.input.content.slice(0,1200) : undefined}, error:e.error })), evidence: Object.entries(decision.evidence).slice(0,12).map(([key,value]) => ({ key, preview:JSON.stringify(value).slice(0,1200), length:JSON.stringify(value).length })), currentClaims: claims.slice(0,20).map(e => e ? {...e,learning:undefined,pattern:undefined,content:String((e as any).content ?? '').slice(0,1200)} : null), readMore:'read_evidence with offset/length returns the complete original decision; taskId or key reads complete recorded evidence. Previews may omit important context.' }) }],
            config: { maxSteps: 3, timeout: 90000, budgetGoalId: decision.goalId, knowledgeScope },
          }), 15000);
          this.reviewsToday++;
          this.lastRepairAt = Date.now();
          this.repairSpendBaseline = this.budget.spentUsd;
          await this.saveDaily();
        } catch (err) { this.inFlight = undefined; this.taskExtras.delete(taskId); log.warn(`Focused learning repair could not start: ${String(err)}`); }
        repairStarted = true;
      }
    } finally { this.drainingLearning = false; }
  }

  /**
   * Shared validation and receipts for individual actions and completion
   * batches. `internal` is set only by this object's own automated records
   * (never from a model's action): an assessment the agreement rule decided
   * carries `origin: 'agreement'`.
   */
  private async applyReviewAction(taskId: string, action: AgentAction, internal: { origin?: 'agreement' } = {}) {
    let result: { success: boolean; data?: unknown; error?: string; duplicateOf?: string };
    let advice: string[] = [];
    let rewrittenFrom: AgentAction | undefined;
    try {
      const extra = this.taskExtras.get(taskId);
      if (extra?.goalId && this.goalManagerId && action.action === 'repair_learning') {
        const d = await this.request<LearningDecision | null>(request(this.id,this.goalManagerId,'getLearningDecision',{goalId:extra.goalId,decisionId:action.decisionId}));
        const effect = d?.effects.find(e => e.id === action.effectId);
        if (!d || !effect || (d.reviewTaskId !== taskId && extra.repairDecisionId !== d.id)) throw new Error('Repair is outside this review');
        const input = action.input && typeof action.input === 'object' ? { ...action.input as Record<string,unknown> } : {};
        const ref = extra.knowledgeRefs?.[String(input.id)]; if (ref) input.knowledgeRef = ref;
        if (input.action === 'supersede_entry') input.replacementRef = extra.fullKnowledgeRefs?.[String(input.replacementId)] ?? null;
        const changed = await this.changeEffect(d,effect,{repair:input});
        const settled = await this.applyDecision(changed,extra);
        extra.decisions = [...(extra.decisions ?? []).filter(v => v.id !== d.id),settled];
        return {success:settled.effects.every(e => e.state==='applied' || e.state==='abandoned'),data:settled};
      }
      // New entries are compared with what the store already holds before
      // they are saved (site reviewer.dedupe): the verdict rides back with
      // the result, and a confident duplicate is turned away when it acts.
      if (action.action === 'save_entry' || (action.action === 'learn' && Array.isArray(action.effects))) {
        const screened = await this.screenSaves(taskId, action.action === 'save_entry' ? [action] : action.effects as unknown[]);
        advice = [...screened.rejected.map(r => r.message), ...screened.notes];
        if (!screened.kept.length && screened.rejected.length) {
          return this.trackReviewAction(taskId, action, { success: false, error: advice.join(' '), duplicateOf: screened.rejected[0].duplicateOf });
        }
        action = action.action === 'save_entry' ? screened.kept[0] as AgentAction : { ...action, effects: screened.kept };
      }
      // Only a recorded use can be judged. Refusing here, before the journal,
      // keeps a verdict on a merely woven pattern from becoming pending work
      // that a repair pass would later pay to revisit.
      if (extra?.goalId && this.goalManagerId && action.action === 'record_pattern_application' && action.application && typeof action.application === 'object'
        && !this.bindApplication(extra, String(action.id), action.application as Record<string, unknown>)) {
        // No recorded use to judge: the verdict becomes an observation about
        // the pattern (weaker than a recorded use, never counted as one), so
        // it lands instead of becoming pending work no repair can finish.
        const app = action.application as Record<string, unknown>;
        extra.observedWithoutRecordedUse = (extra.observedWithoutRecordedUse ?? 0) + 1;
        // The verdict is tracked under the verb that was refused, so a reply
        // that cannot resolve the application still carries learningStatus.
        rewrittenFrom = action;
        action = { action: 'observe_pattern', id: action.id, verdict: TaskReviewer.usefulnessVerdict(app.verdict), evidence: app.evidence ?? action.evidence, relevance: 'shown',
          ...(action.evidenceRefs ? { evidenceRefs: action.evidenceRefs } : {}) } as AgentAction;
      }
      if (extra?.goalId && this.goalManagerId && (action.action === 'learn' || ['save_entry','update_entry','archive_entry','supersede_entry','dispute_entry','narrow_entry','confirm_entry','no_change','save_pattern','update_pattern','record_pattern_application','observe_pattern'].includes(action.action))) {
        const app = action.application as Record<string, unknown> | undefined;
        // A plan-level application, and an observation about a pattern, rest
        // on the whole goal's task records.
        const planWide = (action.action === 'record_pattern_application' || action.action === 'observe_pattern') && !app?.taskId && extra.evidenceTaskIds?.length
          ? extra.evidenceTaskIds.map(id => `learning/task/${id}`) : undefined;
        const context = action.action === 'learn' ? (action.context ?? {}) as Record<string, unknown> : { evidence: action.evidence ?? app?.evidence, evidenceRefs: action.evidenceRefs ?? (app?.taskId ? [`learning/task/${app.taskId}`] : planWide), assessmentRefs: app?.taskId && app.step ? [`learning/assessment/${app.taskId}:${app.step}`] : undefined, scope: action.scope };
        const decision = await this.proposeLearning(taskId, action.action === 'learn' && Array.isArray(action.effects) ? action.effects : [action], context);
        result = { success: decision.effects.every(e => e.state === 'applied'), data: decision, error: decision.effects.find(e => e.state !== 'applied')?.error };
      } else result = await this.handleAct(taskId, action, internal);
    }
    catch (err) { result = { success: false, error: err instanceof Error ? err.message : String(err) }; }
    if (advice.length) {
      // Only data and error reach the conversation, so the advice rides there;
      // a journaled decision keeps its shape, with the advice read first.
      const text = advice.join(' ');
      if (!result.success) result = { ...result, error: `${result.error ?? 'Not saved'} ${text}` };
      else if (typeof result.data === 'string') result = { ...result, data: `${result.data}\n${text}` };
      else if (result.data && typeof result.data === 'object' && !Array.isArray(result.data)) result = { ...result, data: { advice: text, ...result.data } };
    }
    // A refused record_pattern_application rewritten to observe_pattern must
    // still report the refused verb's learningStatus: the application was
    // never resolved, so the outcome is unresolved even though the
    // observation itself saved.
    return this.trackReviewAction(taskId, rewrittenFrom ?? action, result, rewrittenFrom ? 'unresolved' : undefined);
  }

  /** Record a learning action's outcome on the review, for the report and the one-time correction. */
  private trackReviewAction(taskId: string, action: AgentAction, result: { success: boolean; data?: unknown; error?: string; duplicateOf?: string }, statusOverride?: 'unresolved') {
    const extra = this.taskExtras.get(taskId);
    if (extra && ['assess_prediction', 'record_pattern_application', 'save_entry', 'update_entry', 'archive_entry', 'forget_entry', 'mark_useful', 'save_pattern', 'update_pattern', 'merge_entries', 'author_skill'].includes(action.action)) {
      const app = action.application as Record<string, unknown> | undefined;
      const key = JSON.stringify([action.action, action.id ?? action.title ?? action.name ?? action.ids ?? '', action.taskId ?? app?.taskId ?? '', action.step ?? app?.step ?? '']);
      const updates = extra.updates ??= [];
      const update: LearningUpdate = { key, action: structuredClone(action), status: statusOverride ?? (result.duplicateOf ? 'duplicate' : result.success ? 'saved' : /unresolved|provenance|reference/i.test(result.error ?? '') ? 'unresolved' : 'rejected'), result: result.data, error: result.error };
      updates.push(update);
      return { ...result, learningStatus: update.status };
    }
    return result;
  }

  /**
   * Keep the reviewer's verdict on the user-facing summary with the goal, and
   * say so in the log when the summary misreported: that is the one review
   * finding a person reading the log wants immediately, since the summary
   * was the thing they read.
   */
  private async recordSummaryFidelity(extra: ReviewTaskExtra, value: unknown): Promise<void> {
    // Only a goal review has the user-facing result in front of it; a repair
    // or curation pass that offers a verdict would overwrite the review's.
    if (extra.kind !== 'review') return;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const { verdict, explanation } = value as { verdict?: unknown; explanation?: unknown };
    if (verdict !== 'consistent' && verdict !== 'misreported' && verdict !== 'unverifiable') {
      extra.completionIssues?.push('summaryFidelity.verdict must be consistent, misreported or unverifiable');
      return;
    }
    const fidelity = { verdict, explanation: typeof explanation === 'string' ? explanation.slice(0, 2000) : undefined, at: Date.now() };
    if (verdict === 'misreported') log.warn(`goal ${extra.goalId?.slice(0, 8) ?? '?'}: user-facing summary misreported — ${fidelity.explanation ?? '(no explanation)'}`);
    if (!extra.goalId || !this.goalManagerId) return;
    try {
      await this.request(request(this.id, this.goalManagerId, 'writeGoalData', { goalId: extra.goalId, key: 'learning/summary-fidelity', value: fidelity }), 10000);
      extra.summaryFidelityRecorded = true;
    } catch (err) {
      extra.completionIssues?.push(`Summary fidelity not recorded: ${String(err)}`);
    }
  }

  private async completeReview(taskId: string, result: unknown, summaryFidelity?: unknown) {
    const extra = this.taskExtras.get(taskId);
    if (!extra) return { accepted: true, result: this.learningReport(undefined, true) };
    const batch = result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string, unknown> : {};
    if (summaryFidelity !== undefined && batch.summaryFidelity === undefined) batch.summaryFidelity = summaryFidelity;
    const actions: AgentAction[] = [];
    if ('assessments' in batch || 'applications' in batch || 'knowledgeUpdates' in batch || 'unresolvedReason' in batch) extra.completionIssues = [];
    else extra.completionIssues ??= [];
    for (const [field, action] of [['assessments', 'assess_prediction'], ['applications', 'record_pattern_application']] as const) {
      const items = batch[field];
      if (items === undefined) continue;
      if (!Array.isArray(items)) { extra.completionIssues.push(`${field} must be an array`); continue; }
      for (const item of items.slice(0, 100)) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) { extra.completionIssues.push(`Invalid ${field} entry`); continue; }
        actions.push({ ...item, action });
      }
      if (items.length > 100) extra.completionIssues.push(`${items.length - 100} ${field} entries exceed the batch limit and remain unprocessed`);
    }
    // Keep even malformed corrections as addressable work, never generic strings.
    let corrections = batch.knowledgeUpdates === undefined ? [] : Array.isArray(batch.knowledgeUpdates) ? batch.knowledgeUpdates : [batch.knowledgeUpdates];
    // The correction round asks only for what was missing; a model that
    // re-sends its earlier knowledge updates would write them twice.
    if (extra.completionCorrectionSent && extra.decisions?.length) {
      const target = (u: unknown) => {
        const a = u && typeof u === 'object' ? u as Record<string, unknown> : {};
        return typeof a.id === 'string' ? `${a.action}:${a.id}` : typeof a.title === 'string' ? `${a.action}:${a.title}` : undefined;
      };
      const written = new Set(extra.decisions.flatMap(d => d.effects.map(e => target(e.input))).filter(Boolean));
      const fresh = corrections.filter(u => { const t = target(u); return !t || !written.has(t); });
      if (fresh.length < corrections.length) log.info(`Review ${taskId.slice(0, 20)}: ${corrections.length - fresh.length} knowledge update(s) repeated in the correction were already on record`);
      corrections = fresh;
    }
    // One completion can record a whole modest review, without an LLM turn
    // per assessment. Stop below the completion RPC deadline; never loop on a
    // receiver failure or require invented certainty to finish.
    const deadline = Date.now() + 10000;
    for (let i = 0; i < actions.length; i++) {
      if (extra.cancelled) break;
      if (Date.now() >= deadline) { extra.completionIssues.push(`${actions.length - i} updates remain unprocessed after the completion time budget`); break; }
      if (['update_entry', 'archive_entry'].includes(actions[i].action)) {
        const previous = extra.updates?.filter(u => u.action.id === actions[i].id && ['update_entry', 'archive_entry'].includes(u.action.action)).at(-1);
        if (previous?.status === 'saved' && JSON.stringify(previous.action) === JSON.stringify(actions[i])) continue;
      }
      await this.applyReviewAction(taskId, actions[i]);
    }
    if (extra.kind === 'repair' && extra.decisions?.[0]) {
      let decision = extra.decisions[0];
      for (const repair of Array.isArray(batch.repairs) ? batch.repairs.slice(0, 20) : []) {
        const effect = decision.effects.find(e => e.id === repair?.effectId && e.state === 'waiting' && e.repairClaimed);
        if (!effect || !repair.input || typeof repair.input !== 'object' || extra.cancelled) continue;
        const input = { ...repair.input };
        if (input.id && extra.knowledgeRefs?.[input.id]) input.knowledgeRef = extra.knowledgeRefs[input.id];
        if (input.action === 'supersede_entry') input.replacementRef = extra.fullKnowledgeRefs?.[input.replacementId] ?? null;
        decision = await this.changeEffect(decision, effect, { repair: input });
      }
      extra.decisions = [await this.applyDecision(decision, extra)];
    } else if (corrections.length && extra.goalId && this.goalManagerId) {
      // New entries in the batch are screened like single saves (site
      // reviewer.dedupe); one turned away is on record, not pending.
      const screened = await this.screenSaves(taskId, corrections);
      for (const r of screened.rejected) {
        (extra.updates ??= []).push({ key: JSON.stringify(['save_entry', r.item.title ?? '', '', '']), action: { ...r.item, action: 'save_entry' }, status: 'duplicate', error: r.message });
      }
      if (screened.notes.length) log.info(`[decision] reviewer.dedupe completion batch: ${screened.notes.join(' ')}`);
      if (screened.kept.length) {
        try { await this.proposeLearning(taskId, screened.kept, { evidence: batch.evidence, evidenceRefs: batch.evidenceRefs, scope: batch.scope,
          assessmentRefs: Object.keys(extra.assessments ?? {}).map(k => `learning/assessment/${k}`),
          selections: (extra.records ?? []).flatMap(r => r.injectedKnowledge ?? []),
        }); } catch (err) { extra.completionIssues.push(`Corrections not acknowledged by journal: ${String(err)}`); }
      }
    } else for (const item of corrections) {
      // Standalone/curation compatibility until an episode owner exists.
      if (item && typeof item === 'object') await this.applyReviewAction(taskId, item);
      else extra.completionIssues.push('Invalid standalone correction');
    }
    if (typeof batch.unresolvedReason === 'string' && batch.unresolvedReason.trim()) extra.completionIssues.push(batch.unresolvedReason.trim());
    await this.recordSummaryFidelity(extra, batch.summaryFidelity);
    // Assessments recorded so far confirm what they rested on, on every pass,
    // so a review that ends before its correction keeps them.
    if (!extra.cancelled && extra.kind === 'review') await this.confirmCitedKnowledge(taskId, extra);
    if (!extra.cancelled && extra.kind === 'review') await this.observeEntries(taskId, extra);
    let missing = this.missingAssessments(extra);
    // Judged episodes still missing an assessment are recorded from the
    // decision model's verdicts instead of an extra model turn: confident
    // ones as judged, the rest unresolved. Episodes it could not judge still
    // go to the correction below (site reviewer.predictions, act).
    if (missing.length && !extra.cancelled && extra.kind === 'review' && !extra.automatedAssessments && extra.judgments?.predictions?.mode === 'act') {
      await this.recordAutomatedAssessments(taskId, extra, missing);
      missing = this.missingAssessments(extra);
    }
    // A goal review owes a verdict on the user-facing summary. Missing, it is
    // asked for in the one correction; still missing after that, the report
    // says so instead of recording nothing.
    const fidelityMissing = result !== undefined && extra.kind === 'review' && !!extra.goalId && !extra.summaryFidelityRecorded && batch.summaryFidelity === undefined;
    // A recurrence is the moment the pattern language grows, and the one
    // correction offers it: a candidate-pattern lesson this work repeats, and
    // other knowledge this review met again that earlier goals met too.
    // Either is handled once archived: the pattern absorbed it.
    if (!extra.cancelled && extra.kind === 'review' && !extra.completionCorrectionSent && !extra.completionIssues.length) await this.findKnowledgeMetAgain(extra);
    const archived = new Set([
      ...(extra.updates ?? []).filter(u => u.action.action === 'archive_entry').map(u => String(u.action.id)),
      ...(extra.decisions ?? []).flatMap(d => d.effects).filter(e => e.input.action === 'archive_entry').map(e => String(e.input.id)),
    ]);
    const recurrences = (extra.recurrences ?? []).filter(r => !archived.has(r.candidateId));
    const metAgain = (extra.metAgain ?? []).filter(m => !archived.has(m.id));
    extra.recurrences = [];
    extra.metAgain = [];
    if (!extra.cancelled && extra.kind === 'review' && (missing.length || fidelityMissing || recurrences.length || metAgain.length) && !extra.completionIssues.length && !extra.completionCorrectionSent) {
      extra.completionCorrectionSent = true;
      const parts: string[] = [];
      if (recurrences.length) {
        const seen = recurrences.map(r => `- candidate-pattern lesson ${r.candidateId} ("${clipText(r.candidateTitle, 120)}"): ${r.seen}`).join('\n');
        parts.push(`This work repeats a shape already recorded as a candidate pattern:\n${seen}\nA candidate seen again is ready to join the pattern language. ${RECURRING_PROBLEM} In your next done, promote it in result.knowledgeUpdates with {action:"save_pattern", name, context, forces, therefore, evidence (name both episodes), links}, then {action:"archive_entry", id:"<candidate id>"} for each candidate the pattern absorbs; if this review already wrote that pattern, the archive alone completes it. When on reflection the shapes differ, resend the lesson as save_entry with force: true instead, or leave the candidate for a later recurrence. Send only these updates, together with anything else this correction asks for.`);
      }
      if (metAgain.length) {
        const budget = Math.max(160, Math.floor(2400 / metAgain.length));
        const seen = metAgain.map(m => `- "${clipText(m.title, 120)}" [id=${m.id}; met in ${m.goals} goals]: ${clipText(m.content.replace(/\s+/g, ' '), budget)}`).join('\n');
        parts.push(`This work met again knowledge that earlier goals met too:\n${seen}\n${RECURRING_PROBLEM} Knowledge met in goal after goal is an instance of such a problem. For each, name the problem it is an instance of in terms that reach beyond the object or tool it was met in: the context where it arises, the forces that defeat the obvious approach, and the resolution that holds however the details vary. When a pattern already names that problem, update_pattern it (its Evidence gains this instance; addLinks where it leads next). When none does, write it with save_pattern: Context, Forces and Therefore for the general problem, the goals behind it in Evidence, the concrete details in Program. Archive an instance with archive_entry only when the pattern now holds everything it says. When the entry is a fact about one thing rather than an instance of a recurring problem, it stays as it is and needs no update. Send only these updates, together with anything else this correction asks for.`);
      }
      if (missing.length) {
        // Whole expectations; the observed excerpts share what is left of the budget.
        const budget = Math.max(80, Math.floor(12000 / missing.length) - 200 - Math.max(...missing.map(({ p }) => expectText(p).length)));
        const gaps = missing.map(({ taskId, p }) => `${taskId} step ${p.step}: expected=${expectText(p)}; actual=${clipText(String(p.actual ?? ''), budget)}; ref=${observationRef(taskId, p)}`).join('\n');
        parts.push(`${missing.length} predictions still lack semantic assessments:\n${gaps}\nIn your next done action, include only missing assessments in result: {assessments:[{taskId,step,verdict,explanation}]}. Compare expected and actual evidence; successful operation status does not establish the prediction. Use read_evidence with ref for an episode's whole result (a cut excerpt is a reason to read it), or unresolved with a specific evidence gap. No new reusable lesson is required. If the material cannot be assessed, include unresolvedReason.`);
      }
      if (fidelityMissing) {
        parts.push('The result has no summaryFidelity verdict. Include summaryFidelity: { verdict: "consistent" | "misreported" | "unverifiable", explanation } in your next done result, comparing the user-facing result with the newest verification record.');
      }
      return { accepted: false, reason: `${parts.join('\n\n')}\nEverything your previous done recorded is kept; your next done carries only what this note asks for. This correction is requested once; remaining gaps settle as partial.` };
    }
    // Still no verdict after the correction: a confident decision-model
    // verdict is recorded with its provenance. The reviewer's own field,
    // whenever given, is the one on record (site reviewer.fidelity, act).
    if (fidelityMissing && !extra.cancelled) await this.recordAutomatedFidelity(extra);
    if (fidelityMissing && !extra.cancelled && !extra.summaryFidelityRecorded) extra.completionIssues.push('No summaryFidelity verdict was given for the user-facing summary.');
    if (!extra.cancelled && extra.kind === 'review') await this.fillPatternApplications(taskId, extra);
    const report = this.learningReport(extra, extra.cancelled);
    return { accepted: true, result: report, evidence: report };
  }

  /**
   * A prediction that held while resting on a knowledge entry is evidence the
   * entry describes the world, so it is recorded as a confirmation through the
   * learning journal, bound to the version the agent was shown. An entry that
   * has changed since is left alone: the confirmation would be about a claim
   * it no longer makes. Patterns are judged through their applications.
   */
  private async confirmCitedKnowledge(taskId: string, extra: ReviewTaskExtra): Promise<void> {
    if (!extra.goalId || !this.goalManagerId) return;
    const kb = await this.getKbId();
    if (!kb) return;
    const cited = new Map<string, { knowledgeRef: string; refs: string[]; expects: string[] }>();
    for (const r of extra.records ?? []) for (const p of r.predictions ?? []) {
      if (extra.assessments?.[`${r.taskId}:${p.step}`]?.verdict !== 'supported' || extra.previouslyAssessed?.includes(`${r.taskId}:${p.step}`)) continue;
      for (const b of p.basis ?? []) {
        if (!b.knowledgeRef || extra.confirmedEntries?.includes(b.id)) continue;
        const c = cited.get(b.id) ?? { knowledgeRef: b.knowledgeRef, refs: [], expects: [] };
        if (c.knowledgeRef !== b.knowledgeRef) continue;
        c.refs.push(`learning/assessment/${r.taskId}:${p.step}`);
        c.expects.push(clipText(p.expect, 120));
        cited.set(b.id, c);
      }
    }
    const effects: Array<Record<string, unknown> & { evidenceRefs: string[] }> = [];
    for (const [id, c] of [...cited].slice(0, MAX_CONFIRMATIONS)) {
      const current = await this.request<{ knowledgeRef?: string; type?: string } | null>(request(this.id, kb, 'get', { id })).catch(() => null);
      if (!current || current.type === 'pattern' || current.knowledgeRef !== c.knowledgeRef) continue;
      effects.push({ action: 'confirm_entry', id, knowledgeRef: c.knowledgeRef,
        evidence: `Predictions resting on this entry held: ${c.expects.slice(0, 3).join(' | ')}`, evidenceRefs: [...new Set(c.refs)] });
    }
    if (!effects.length) return;
    (extra.confirmedEntries ??= []).push(...effects.map(e => String(e.id)));
    try {
      await this.proposeLearning(taskId, effects, { evidence: 'Held predictions that cited these entries',
        assessmentRefs: [...new Set(effects.flatMap(e => e.evidenceRefs))] });
    } catch (err) { log.warn(`confirmations of cited knowledge not journaled: ${err instanceof Error ? err.message : String(err)}`); }
  }

  /**
   * Evidence counters on the entries judged episodes rested on (observe_entry,
   * journaled like the confirmations above, deterministic, no model): each
   * supported or contradicted episode counts held or missed on the entries it
   * cited and, as weaker evidence, on the entries it was only shown (its basis
   * candidates); each assumption the person confirmed or corrected, or a
   * check held or missed, counts on the entries it rested on. The counters
   * never change a claim; they show which entries keep holding and which
   * need narrowing. Patterns are judged through their applications instead.
   */
  private async observeEntries(taskId: string, extra: ReviewTaskExtra): Promise<void> {
    if (!extra.goalId || !this.goalManagerId) return;
    const effects = entryObservations(extra);
    if (!effects.length) return;
    (extra.observedEntries ??= []).push(...effects.map(e => e.key));
    try {
      await this.proposeLearning(taskId, effects.map(({ key: _key, ...effect }) => effect), { evidence: 'Episodes and assumptions that rested on these entries, judged',
        assessmentRefs: [...new Set(effects.flatMap(e => e.evidenceRefs).filter(ref => ref.startsWith('learning/assessment/')))] });
    } catch (err) { log.warn(`entry observations not journaled: ${err instanceof Error ? err.message : String(err)}`); }
  }

  /**
   * Knowledge this review met again: entries its applied confirmations and
   * revisions touched that earlier goals had met too (the KnowledgeBase
   * counts the distinct goals behind an entry's receipts). Knowledge met in
   * goal after goal is an instance of a recurring problem, which is what a
   * pattern names. A candidate-pattern lesson met again is a recurrence like
   * a repeated save. Other knowledge is offered each time the goals behind
   * it double (2, 4, 8, ...), so a plain fact about one thing that every goal
   * confirms is not offered on every review. Patterns grow through their
   * applications instead; facts about the person, and entries the person
   * wrote, are not instances of a problem.
   */
  private async findKnowledgeMetAgain(extra: ReviewTaskExtra): Promise<void> {
    const kb = await this.getKbId();
    if (!kb) return;
    const offered = new Set([...(extra.recurrences ?? []).map(r => r.candidateId), ...(extra.metAgain ?? []).map(m => m.id)]);
    const touched = [...new Set((extra.decisions ?? []).flatMap(d => d.effects)
      .filter(e => e.state === 'applied' && (e.input.action === 'confirm_entry' || e.input.action === 'update_entry'))
      .map(e => String(e.input.id)))].filter(id => !offered.has(id)).slice(0, MET_AGAIN_LOOKUPS);
    type Held = { id: string; title: string; content?: string; type?: string; origin?: string; tags?: string[]; archived?: boolean; knowledgeRef?: string; learning?: { goals?: number } };
    const entries = await Promise.all(touched.map(id => this.request<Held | null>(request(this.id, kb, 'get', { id }), 3000).catch(() => null)));
    const found: NonNullable<ReviewTaskExtra['metAgain']> = [];
    for (const entry of entries) {
      const goals = entry?.learning?.goals ?? 0;
      if (!entry || goals < 2 || entry.archived || entry.type === 'pattern' || entry.origin === 'user' || entry.tags?.includes('profile')) continue;
      // The version the correction shows is the one an update or archive binds to.
      if (entry.knowledgeRef) (extra.knowledgeRefs ??= {})[entry.id] = entry.knowledgeRef;
      if (entry.tags?.includes('candidate-pattern')) (extra.recurrences ??= []).push({ seen: `this goal met it again; ${goals} goals have now met it`, candidateId: entry.id, candidateTitle: entry.title });
      else if ((goals & (goals - 1)) === 0) found.push({ id: entry.id, title: entry.title, goals, content: entry.content ?? '' });
    }
    if (found.length) log.info(`Review met again ${found.length} entr${found.length === 1 ? 'y' : 'ies'} earlier goals met: ${found.map(f => `"${clipText(f.title, 50)}" (${f.goals} goals)`).join(', ')}`);
    extra.metAgain = [...(extra.metAgain ?? []), ...found.sort((a, b) => b.goals - a.goals)].slice(0, MAX_MET_AGAIN);
  }

  /** Observed episodes with a stated prediction and no assessment yet; GoalManager keeps the rest unresolved. */
  private missingAssessments(extra: ReviewTaskExtra): Array<{ taskId: string; p: PredictionRecord }> {
    return (extra.records ?? []).flatMap(r => (r.predictions ?? [])
      .filter(p => isPredicted(p) && !extra.assessments?.[`${r.taskId}:${p.step}`]).map(p => ({ taskId: r.taskId, p })));
  }

  private learningReport(extra?: ReviewTaskExtra, interrupted = false) {
    const updates = extra?.updates ?? [];
    const assessments = extra?.assessments ?? {};
    // Only steps with a stated expectation are predictions; the rest have nothing to assess.
    const episodes = new Map<string, PredictionRecord>((extra?.records ?? []).flatMap(r => (r.predictions ?? []).filter(isPredicted).map(p => [`${r.taskId}:${p.step}`, p] as const)));
    // An interrupted episode was never assessed — whether it stated an
    // expectation or not — and an unknown outcome has nothing recorded to
    // judge it by, so it must be reported as unresolved, not vanish.
    const neverObserved = [...new Set((extra?.records ?? []).flatMap(r => (r.predictions ?? [])
      .filter(p => !isPredicted(p) && p.outcome === 'unknown')
      .map(p => `${r.taskId}:${p.step}` as const)))];
    const unassessed = [...episodes].filter(([key]) => !assessments[key]).map(([key]) => key).concat(neverObserved);
    const counts = { supported: 0, contradicted: 0, unresolved: unassessed.length };
    for (const [key, a] of Object.entries(assessments)) if (episodes.has(key) && a.verdict in counts) counts[a.verdict as keyof typeof counts]++;
    const latest = new Map(updates.map(u => [u.key, u]));
    const journaled = (u: LearningUpdate) => !!u.result && typeof u.result === 'object' && (u.result as Partial<LearningDecision>).version === 1;
    const saved = [...new Map(updates.filter(u => u.status === 'saved' && !journaled(u)).map(u => [u.key, u])).values()];
    const pending = [...latest.values()].filter(u => u.status !== 'saved' && u.status !== 'duplicate' && !journaled(u));
    // One count per application: a task's steps that cited a pattern share one,
    // and the plan's use of a pattern is its own.
    const patternCounts = { helpful: 0, no_effect: 0, harmful: 0, inconclusive: 0, unresolved: 0 };
    const unassessedApplications: Array<{ taskId?: string; step?: number; id: string; applicationRef?: string }> = [];
    const counted = new Set<string>();
    const tally = (key: string, verdict: string | undefined, unassessed: { taskId?: string; step?: number; id: string; applicationRef?: string }) => {
      if (counted.has(key)) return;
      counted.add(key);
      if (verdict === 'helpful' || verdict === 'no_effect' || verdict === 'harmful' || verdict === 'inconclusive') patternCounts[verdict]++;
      else { patternCounts.unresolved++; unassessedApplications.push(unassessed); }
    };
    for (const r of extra?.records ?? []) for (const p of r.predictions ?? []) for (const applied of p.patterns ?? []) {
      const ref = applied.applicationRef;
      const verdict = (ref && extra?.applicationAssessments?.[ref]) || extra?.applicationAssessments?.[`${r.taskId}:${p.step}:${applied.id}`];
      tally(ref ?? `${r.taskId}:${p.step}:${applied.id}`, verdict, { taskId: r.taskId, step: p.step, id: applied.id, applicationRef: ref });
    }
    for (const id of extra?.planPatternIds ?? []) {
      if (!extra?.goalId) break;
      const ref = `${extra.goalId}:${id}`;
      if (extra.planApplicationsRecorded?.includes(id)) tally(ref, extra.applicationAssessments?.[ref], { id, applicationRef: ref });
    }
    // Report the causal chain using recorded references, not a second model pass.
    // A shared decision may consider several episodes; it is not proof that each
    // effect was caused by every prediction in that decision's context.
    // The report is a summary that names its evidence, not a copy of it. The
    // observations, decisions and assessments it refers to are already on
    // record under the goal; carrying their bodies here made a single review
    // result run to ten megabytes, and the session store held each result
    // several times over. Long text is clipped, records are reduced to their
    // keys and states.
    const clip = (v: unknown, max = 400): string => {
      const text = typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v);
      return text.length > max ? `${text.slice(0, max)}… (${text.length} chars)` : text;
    };
    // Expectations are kept whole; the budget is kept by listing fewer
    // episodes, the most valuable first: contradicted, missed by the agent's
    // own reading, then the most confident.
    const value = ([key, p]: readonly [string, PredictionRecord]): number => {
      const confidence = extrasOf(p).confidence;
      return (assessments[key]?.verdict === 'contradicted' ? 100 : 0) + (p.selfAssessment?.verdict === 'missed' ? 50 : 0)
        + (confidence === 'sure' ? 20 : confidence === 'likely' ? 10 : 0) + (assessments[key] ? 0 : 5);
    };
    const ranked = [...episodes].map((e, i) => ({ e, i, v: value(e) })).sort((a, b) => b.v - a.v || a.i - b.i).map(x => x.e);
    const allEpisodes = ranked.map(([key, prediction]) => {
      const assessmentRef = `learning/assessment/${key}`;
      const decisions = (extra?.decisions ?? []).filter(d =>
        (Array.isArray(d.context.assessmentRefs) && d.context.assessmentRefs.includes(assessmentRef))
        || Object.hasOwn(d.evidence, assessmentRef));
      const assessment = assessments[key];
      return { episode: key, expected: prediction.expect, ...(extrasOf(prediction).confidence ? { confidence: extrasOf(prediction).confidence } : {}), observationRef: prediction.actualRef,
        actual: clip(prediction.actual), appliedPatterns: (prediction.patterns ?? []).map(p => p.id),
        assessment: assessment ? { verdict: assessment.verdict, explanation: clip(assessment.explanation, 600) } : { verdict: 'unresolved', explanation: 'No recorded assessment' },
        assessmentRef, consideredBy: decisions.map(d => ({ decisionId: d.id,
          effects: d.effects.map(e => ({ effectId: e.id, action: e.input.action, knowledgeId: e.input.id, state: e.state })) })) };
    });
    const episodesWithLearning: typeof allEpisodes = [];
    let reportChars = 0;
    for (const episode of allEpisodes) {
      const size = JSON.stringify(episode).length;
      if (episodesWithLearning.length && reportChars + size > REPORT_EPISODES_BUDGET) break;
      episodesWithLearning.push(episode);
      reportChars += size;
    }
    const omittedEpisodes = allEpisodes.slice(episodesWithLearning.length).map(e => e.episode);
    const learningEffects = (extra?.decisions ?? []).flatMap(d => d.effects.map(e => ({ decisionId: d.id, id: e.id, state: e.state, action: e.input.action, knowledgeId: e.input.id })));
    const brief = (u: LearningUpdate) => ({ key: u.key, action: u.action.action, status: u.status, error: u.error ? clip(u.error, 300) : undefined });
    const allSaved = [...saved.map(brief), ...learningEffects.filter(e => e.state === 'applied')];
    const allPending = [...pending.map(brief), ...learningEffects.filter(e => e.state !== 'applied' && e.state !== 'abandoned')];
    const status = interrupted || learningEffects.some(e => e.state !== 'applied' && e.state !== 'abandoned') || extra?.completionIssues?.length || pending.length || counts.unresolved || patternCounts.unresolved ? 'partial' : 'complete';
    return { status, interrupted, saved: allSaved, pending: allPending,
      decisions: (extra?.decisions ?? []).map(d => ({ id: d.id, effects: d.effects.map(e => ({ id: e.id, state: e.state, action: e.input.action, knowledgeId: e.input.id })) })),
      attempts: updates.map(brief), limitations: extra?.completionIssues ?? [],
      predictions: { total: episodes.size, ...counts, unassessed, episodes: episodesWithLearning, ...(omittedEpisodes.length ? { omittedEpisodes } : {}) },
      patterns: { ...patternCounts, unassessed: unassessedApplications, ...(extra?.observedWithoutRecordedUse ? { observedWithoutRecordedUse: extra.observedWithoutRecordedUse } : {}) },
      summary: `Learning review ${status}: ${allSaved.length} updates saved, ${allPending.length} pending. Predictions: ${counts.supported} supported, ${counts.contradicted} contradicted, ${counts.unresolved} unresolved. Pattern applications: ${patternCounts.helpful} helpful, ${patternCounts.harmful} harmful, ${patternCounts.inconclusive} inconclusive, ${patternCounts.unresolved} unassessed.` };
  }

  // ═══════════════════════════════════════════════════════════════════
  // Review trigger
  // ═══════════════════════════════════════════════════════════════════

  /** Lazy KnowledgeBase discovery: retried on every use until it appears. */
  private async getKbId(): Promise<AbjectId | undefined> {
    if (!this.knowledgeBaseId) {
      this.knowledgeBaseId = await this.discoverDep('KnowledgeBase') ?? undefined;
    }
    return this.knowledgeBaseId;
  }

  /** Ask the actual receiver before relying on learning semantics a replacement may lack. */
  private async requireLearningProtocol(): Promise<void> {
    const description = await this.request<{ manifest: { interface: { methods: Array<{ name: string; parameters: Array<{ name: string }> }> } } }>(
      request(this.id, this.knowledgeBaseId!, 'describe', {}), 10000,
    );
    const methods = description.manifest.interface.methods;
    if (!['recordPatternApplication', 'patternHistory'].every(name => methods.some(m => m.name === name)) ||
        !methods.find(m => m.name === 'update')?.parameters.some(p => p.name === 'expectedRevision') ||
        !methods.find(m => m.name === 'markUseful')?.parameters.some(p => p.name === 'operationId')) {
      throw new Error('KnowledgeBase does not support the learning protocol; upgrade the receiver before recording evidence or revising patterns');
    }
  }

  /** Lazy SkillRegistry discovery: retried on every use until it appears. */
  private async getSkillRegistryId(): Promise<AbjectId | undefined> {
    if (!this.skillRegistryId) {
      this.skillRegistryId = await this.discoverDep('SkillRegistry') ?? undefined;
    }
    return this.skillRegistryId;
  }

  private clearStuckReview(): void {
    if (this.inFlight && Date.now() - this.inFlight.startedAt > REVIEW_STUCK_MS) {
      log.warn(`clearing stuck review ${this.inFlight.ticketId}`);
      // Cancel the zombie loop too; without this "one review in flight"
      // wouldn't actually hold and the stale review could keep writing to
      // the KnowledgeBase alongside the next pass.
      this.send(request(this.id, this.agentAbjectId!, 'cancelTask', { taskId: this.inFlight.ticketId }));
      this.taskExtras.delete(this.inFlight.ticketId);
      this.inFlight = undefined;
    }
  }

  /**
   * Whether model work may start: the day's spend is under the budget and
   * the backstop count is not reached. Reads the snapshot refreshBudget keeps.
   */
  private underDailyCap(): boolean {
    const open = this.budget.limitUsd > 0 && this.budget.spentUsd < this.budget.limitUsd && this.reviewsToday < MAX_TASKS_PER_DAY;
    if (!open && this.budgetSpentLoggedDay !== this.reviewsDay) {
      this.budgetSpentLoggedDay = this.reviewsDay;
      log.info(this.budget.limitUsd === 0
        ? 'Learning reviews are off (daily learning budget is 0)'
        : `Learning budget for today is used ($${this.budget.spentUsd.toFixed(2)} of $${this.budget.limitUsd.toFixed(2)}, ${this.reviewsToday} tasks); reviews resume tomorrow`);
    }
    return open;
  }

  /** A repair may start: within budget, within the repair share, and spaced from the last one. */
  private repairAllowed(): boolean {
    return this.underDailyCap()
      && this.repairUsdToday < this.budget.limitUsd * REPAIR_SHARE
      && Date.now() - this.lastRepairAt >= REPAIR_SPACING_MS;
  }

  /**
   * Read the budget (SettingsManager) and today's spend by this requester
   * (the LLM, across workspaces), at most every BUDGET_REFRESH_MS. A new day
   * resets the count, the repair share and the spacing.
   */
  private async refreshBudget(force = false): Promise<void> {
    if (!force && Date.now() - this.budget.fetchedAt < BUDGET_REFRESH_MS) return;
    const [settings, spend] = await Promise.all([
      this.discoverDep('SettingsManager').then(id => id
        ? this.request<{ learningBudgetUsdPerDay?: number }>(request(this.id, id, 'getSettings', { section: 'ai' }), 5000) : null).catch(() => null),
      this.discoverDep('LLM').then(id => id
        ? this.request<{ day: string; spentUsd?: number }>(request(this.id, id, 'getDailySpend', { callerName: this.manifest.name }), 5000) : null).catch(() => null),
    ]);
    const limit = settings?.learningBudgetUsdPerDay;
    if (typeof limit === 'number' && Number.isFinite(limit) && limit >= 0) this.budget.limitUsd = limit;
    if (spend && typeof spend.spentUsd === 'number') this.budget.spentUsd = spend.spentUsd;
    this.budget.fetchedAt = Date.now();
    await this.loadDaily();
    const day = spend?.day ?? new Date().toDateString();
    if (this.reviewsDay !== day) {
      this.reviewsDay = day;
      this.reviewsToday = 0;
      this.repairUsdToday = 0;
      this.lastRepairAt = 0;
      await this.saveDaily();
    }
  }

  /** This reviewer's day survives restarts (the count used to reset with every one). */
  private async loadDaily(): Promise<void> {
    if (this.dailyLoaded) return;
    this.dailyLoaded = true;
    const storage = await this.discoverDep('Storage');
    if (!storage) return;
    const saved = await this.request<{ day?: string; tasks?: number; repairUsd?: number; lastRepairAt?: number } | null>(
      request(this.id, storage, 'get', { key: DAILY_KEY })).catch(() => null);
    if (!saved?.day) return;
    this.reviewsDay = saved.day;
    this.reviewsToday = Math.max(this.reviewsToday, Number(saved.tasks) || 0);
    this.repairUsdToday = Math.max(this.repairUsdToday, Number(saved.repairUsd) || 0);
    this.lastRepairAt = Math.max(this.lastRepairAt, Number(saved.lastRepairAt) || 0);
  }

  private async saveDaily(): Promise<void> {
    const storage = await this.discoverDep('Storage');
    if (!storage) return;
    await this.request(request(this.id, storage, 'set', { key: DAILY_KEY, value: {
      day: this.reviewsDay, tasks: this.reviewsToday, repairUsd: this.repairUsdToday, lastRepairAt: this.lastRepairAt,
    } })).catch(() => undefined);
  }

  /** A repair finished: add what it cost to the repair share. */
  private async settleRepairSpend(): Promise<void> {
    if (this.repairSpendBaseline === undefined) return;
    const baseline = this.repairSpendBaseline;
    this.repairSpendBaseline = undefined;
    await this.refreshBudget(true);
    this.repairUsdToday += Math.max(0, this.budget.spentUsd - baseline);
    await this.saveDaily();
  }

  private async onStandaloneTaskCompleted(ev: TaskCompletedEvent): Promise<void> {
    if (!(await this.getKbId())) return;
    const agentName = ev.agentName ?? 'unknown';
    if (agentName === 'TaskReviewer') return;

    // Failures carry the richest lessons; they count double toward cadence.
    const increment = ev.success ? 1 : 2;
    const count = (this.taskCounters.get(agentName) ?? 0) + increment;
    this.taskCounters.set(agentName, count);
    if (count < REVIEW_EVERY_N) return;

    this.clearStuckReview();
    if (this.inFlight) return;         // keep the counter; review the next one
    await this.refreshBudget();
    if (!this.underDailyCap()) return;

    const record = await this.fetchTranscript(ev.taskId);
    if (!record) return;

    this.taskCounters.set(agentName, 0);

    if (record.transcript.length < MIN_TRANSCRIPT_CHARS) {
      // Nothing to learn from a one-step task; release it and move on.
      this.send(request(this.id, this.agentAbjectId!, 'releaseTask', { taskId: ev.taskId }));
      return;
    }

    // How much could this task teach (site reviewer.worth)? Acting, a
    // confidently routine success is released without the review, and the
    // day's reserved slots go to valuable tasks; this one keeps the counter,
    // as a task past the daily cap does.
    const worth = await this.judgeWorth(undefined, () => this.worthState([record]));
    if (worth) {
      const plan = this.worthPlan(worth, record.phase === 'error', undefined, this.hasSureMiss([record]));
      this.logWorth(`task ${record.taskId.slice(0, 8)}`, worth, plan);
      if (worth.mode === 'act' && plan === 'routine') {
        this.send(request(this.id, this.agentAbjectId!, 'releaseTask', { taskId: ev.taskId }));
        return;
      }
      if (worth.mode === 'act' && plan === 'defer') { this.taskCounters.set(agentName, count); return; }
      // Another review may have started while this one was judged.
      if (this.inFlight) { this.taskCounters.set(agentName, count); return; }
    }

    const material =
      `## Task under review (standalone, no goal)\n` +
      this.formatTaskSection(record, record.transcript);

    await this.launchReview(
      `Review the finished "${record.agentName}" task and capture durable learnings.`,
      material,
      [record.taskId], undefined, [record], { worth },
      { focus: record.task },
    );
  }

  /**
   * Goal-terminal review: gather every task that ran under the goal and
   * review them together against the goal's REAL outcome, so a task's
   * "done" that led nowhere is read as the dead end it was.
   */
  private async onGoalTerminal(review: PendingGoalReview): Promise<void> {
    if (review.detail === 'Stopped by user') {
      // Older checkpoints may still have this review pending; settle it without another model call.
      if (this.goalManagerId) await this.request(request(this.id, this.goalManagerId, 'ackReview', { goalId: review.goalId }));
      return;
    }
    if (this.preparingReview) return; // GoalManager retains the durable pending request.
    this.preparingReview = true;
    try { await this.prepareGoalReview(review); } finally { this.preparingReview = false; }
  }

  /**
   * Hold a goal review until the in-flight one finishes; GoalManager keeps it
   * durable beyond this queue. A review the person's reaction asked for goes
   * to the front, taking the place of a routine one for the same goal; when
   * the queue is full, routine reviews make room (GoalManager still holds them).
   */
  private queueGoalReview(review: PendingGoalReview): void {
    if (isPrivatePayload(review)) return;
    const queued = this.pendingGoalReviews.findIndex(p => p.goalId === review.goalId);
    if (review.kind === 'reaction') {
      if (queued >= 0) this.pendingGoalReviews.splice(queued, 1);
      this.pendingGoalReviews.unshift(review);
      while (this.pendingGoalReviews.length > MAX_PENDING_GOAL_REVIEWS) {
        const routine = this.pendingGoalReviews.map(p => p.kind).lastIndexOf(undefined);
        this.pendingGoalReviews.splice(routine >= 0 ? routine : this.pendingGoalReviews.length - 1, 1);
      }
      return;
    }
    if (this.pendingGoalReviews.length < MAX_PENDING_GOAL_REVIEWS && queued < 0) {
      this.pendingGoalReviews.push(review);
    }
  }

  /** A reaction review of a goal, its outcome read from GoalManager. */
  private async reactionReview(goalId: string): Promise<PendingGoalReview> {
    const goal = await this.request<{ status?: string; error?: string } | null>(
      request(this.id, this.goalManagerId!, 'getGoal', { goalId }), 10000).catch(() => null);
    const failed = goal?.status === 'failed' || !!goal?.error;
    return { goalId, outcome: failed ? 'failed' : 'completed', kind: 'reaction', ...(goal?.error ? { detail: goal.error } : {}) };
  }

  /**
   * Reactions recorded while this object was down (GoalManager keeps them
   * pending): queued once per start, the way unfinished learning is
   * recovered. A failed read is retried on the next poll.
   */
  private async recoverReactionReviews(): Promise<void> {
    const pending = await this.request<Array<{ goalId?: string }>>(request(this.id, this.goalManagerId!, 'pendingReactionReviews', {}), 10000);
    for (const item of Array.isArray(pending) ? pending : []) {
      if (typeof item?.goalId === 'string' && item.goalId && !isPrivatePayload(item)) this.queueGoalReview(await this.reactionReview(item.goalId));
    }
    this.recoveredReactions = true;
  }

  /**
   * The person reacted to a goal: review it again with priority. The goal's
   * outcome comes from GoalManager; the review starts now when nothing else
   * runs, and otherwise waits at the front of the queue.
   */
  private async onGoalReaction(goalId: string, kind?: string): Promise<void> {
    requireNonEmpty(goalId, 'goalId');
    log.info(`The person reacted to goal ${goalId.slice(0, 8)} (${kind ?? 'reaction'}); reviewing it ahead of routine work`);
    this.queueGoalReview(await this.reactionReview(goalId));
    this.clearStuckReview();
    if (this.inFlight || this.preparingReview) return;
    const next = this.pendingGoalReviews.shift();
    if (next) await this.onGoalTerminal(next);
  }

  private async prepareGoalReview(review: PendingGoalReview): Promise<void> {
    if (!(await this.getKbId())) return;
    this.clearStuckReview();
    if (this.inFlight) {
      this.queueGoalReview(review);
      return;
    }
    await this.refreshBudget();
    if (!this.underDailyCap()) {
      // A reaction is not durable at GoalManager's pending list; it waits here for tomorrow's budget.
      if (review.kind === 'reaction') this.queueGoalReview(review);
      return;
    }
    // Judged low in value and deferred already: it waits out the day's
    // reserved slots without fetching its evidence again (reviewer.worth, act).
    if (review.kind !== 'reaction' && this.worthByGoal.get(review.goalId)?.deferred && this.inReserveZone()
        && await this.decisionSiteMode('reviewer.worth') === 'act') return;

    const goal = await this.request<{ title?: string; description?: string; result?: string; scratchpad?: Record<string, unknown> } | null>(
      request(this.id, this.goalManagerId!, 'getGoal', { goalId: review.goalId }),
      10000,
    ).catch(() => null);
    // A private goal reads as absent to this object; should one come back, it is not reviewed.
    if (isPrivatePayload(goal)) return;
    // A reaction still waiting for its review (GoalManager marks it pending)
    // makes any review of the goal a reaction review.
    if (goal?.scratchpad?.['learning/reactionReview'] === 'pending') review = { ...review, kind: 'reaction' };
    const reaction = review.kind === 'reaction';
    // A reaction review of a goal whose routine review is still pending does
    // both at once; its ack settles both (a reaction ack alone leaves it pending).
    const settlesReview = reaction && goal?.scratchpad?.['learning/review'] === 'pending';
    const person = await this.personEvidence(review.goalId, goal?.scratchpad ?? {});
    // The person's word outranks every other signal: a negative reaction or
    // a corrected assumption is always worth a review, never settled as routine.
    const personSurprise = person.reactions.some(r => isNegativeReaction(r.kind))
      || person.assumptions.some(a => a.status === 'corrected' || a.status === 'missed');
    // Assessments an earlier review of this goal recorded stand; a reaction
    // review reads them and assesses only what is still open.
    const priorAssessments: Record<string, { verdict: string; explanation?: string }> = {};
    for (const [key, value] of Object.entries(goal?.scratchpad ?? {})) {
      if (!key.startsWith('learning/assessment/') || !value || typeof value !== 'object') continue;
      const a = value as { verdict?: unknown; explanation?: unknown };
      if (typeof a.verdict === 'string') priorAssessments[key.slice('learning/assessment/'.length)] = { verdict: a.verdict, ...(typeof a.explanation === 'string' ? { explanation: a.explanation } : {}) };
    }
    const ack = async (reason: string) => {
      if (!this.goalManagerId) return;
      await this.request(request(this.id, this.goalManagerId, 'ackReview', { goalId: review.goalId, reason, ...(reaction ? { reaction: true } : {}) }));
      if (settlesReview) await this.request(request(this.id, this.goalManagerId, 'ackReview', { goalId: review.goalId, reason }));
    };

    // ScrumMaster's execution record (what ran, who ran it, what failed) is
    // the distilled shape of how the goal was actually done: the raw
    // material for pattern mining, richer than the budget-trimmed transcripts.
    const executionRecord = typeof goal?.scratchpad?.['scrum/plan'] === 'string'
      ? (goal.scratchpad['scrum/plan'] as string)
      : undefined;

    // Find this goal's terminal tasks still held by AgentAbject.
    const tasks = await this.request<Array<{ id: string; agentName: string; phase: string; goalId: string | null }>>(
      request(this.id, this.agentAbjectId!, 'listTasks', {}),
      10000,
    ).catch(() => []);
    const goalTaskIds = tasks
      .filter(t => !isPrivatePayload(t) && t.goalId === review.goalId
        && t.agentName !== 'TaskReviewer'
        && (t.phase === 'done' || t.phase === 'error'))
      .map(t => t.id)
      .reverse();                       // listTasks is newest-first; review in run order

    const available = new Map<string, TranscriptResponse>();
    for (const [key, value] of Object.entries(goal?.scratchpad ?? {})) {
      if (key.startsWith('learning/task/') && value && typeof value === 'object') {
        const record = value as TranscriptResponse;
        if (record.taskId && record.agentName !== 'TaskReviewer') available.set(record.taskId, record);
      }
    }
    for (const taskId of goalTaskIds) {
      if (available.has(taskId)) continue;
      const record = await this.fetchTranscript(taskId);
      if (record) available.set(taskId, record);
    }
    // Newest recovery/final check first, then surprising/failing episodes.
    const all = [...available.values()].reverse();
    const priority = (r: TranscriptResponse, i: number) => (i === 0 ? 1000 : 0)
      + (r.predictions?.some(p => p.verdict === 'contradicted') ? 100 : 0)
      + (r.phase === 'error' ? 50 : 0) - i;
    const records = all.map((r, i) => ({ r, score: priority(r, i) }))
      .sort((a, b) => b.score - a.score).slice(0, MAX_TASKS_PER_GOAL_REVIEW).map(x => x.r);
    this.reportRuntimeFaults(review.goalId, all);
    if (records.length === 0) {
      // Learning cites recorded task evidence, so a goal without any has nothing to journal against.
      await ack('No execution evidence; no pattern claims made');
      return;
    }

    const combined = records.reduce((sum, r) => sum + r.transcript.length, 0);
    if (!reaction && !personSurprise && combined < MIN_TRANSCRIPT_CHARS && records.every(r => !r.predictions?.length)) {
      await ack('Compact evidence retained; insufficient material for a durable lesson');
      for (const id of goalTaskIds) {
        this.send(request(this.id, this.agentAbjectId!, 'releaseTask', { taskId: id }));
      }
      return;
    }

    // Decision-model judgments over the gathered evidence. Each is optional:
    // without them the review runs exactly as before. Inside the day's
    // reserved slots, value is judged first, so a review deferred for them
    // spends one call (sites reviewer.worth, .predictions, .fidelity, .patterns).
    const verification = verificationRecordOf(goal?.scratchpad ?? {});
    const userResult = typeof goal?.result === 'string' ? goal.result : undefined;
    const failed = review.outcome === 'failed' || all.some(r => r.phase === 'error');
    // A prediction stated as sure that missed is as valuable as a contradicted one.
    const valuable = reaction || personSurprise || this.hasSureMiss(all);
    const worthState = () => this.worthState(all, { title: goal?.title, outcome: review.outcome, detail: review.detail, userResult }, verification, person);
    const subject = `goal ${review.goalId.slice(0, 8)}`;
    let worth = this.inReserveZone() && !valuable ? await this.judgeWorth(review.goalId, worthState) : undefined;
    if (worth?.mode === 'act' && worth.valuableP < 0.5 && !this.routineVerdict(worth, failed)) {
      this.markDeferred(review.goalId);
      this.logWorth(subject, worth, 'defer');
      return;
    }
    const [judgedWorth, judgments] = await Promise.all([
      worth ? Promise.resolve(worth) : this.judgeWorth(review.goalId, worthState),
      this.judgeReviewEvidence(review.goalId, all, review.outcome, verification, userResult, person.assumptions, new Set(Object.keys(priorAssessments))),
    ]);
    worth = judgedWorth;
    if (worth) {
      const plan = this.worthPlan(worth, failed, judgments, valuable);
      this.logWorth(subject, worth, plan);
      if (worth.mode === 'act' && plan === 'routine') {
        await this.settleRoutineReview(review, goalTaskIds, all, worth, judgments);
        return;
      }
      if (worth.mode === 'act' && plan === 'defer') { this.markDeferred(review.goalId); return; }
    }
    // Another review may have started while the judgments ran; this one waits its turn.
    if ((worth || judgments || reaction) && this.inFlight) { this.queueGoalReview(review); return; }

    // Split the transcript budget across tasks, larger tasks trimmed first.
    const perTask = Math.max(6000, Math.floor(await this.transcriptBudget() / records.length));
    let material =
      `## Goal under review${reaction ? ' (again: the person reacted to its result)' : ''}\n` +
      `Title: ${goal?.title ?? '(unknown)'}\n` +
      `Description: ${(goal?.description ?? '').slice(0, 1500)}\n` +
      `Outcome: ${review.outcome}${review.detail ? ` (${review.detail.slice(0, 500)})` : ''}\n` +
      `Tasks reviewed: ${records.length}${goalTaskIds.length > records.length ? ` of ${goalTaskIds.length}` : ''}\n`;
    // What the user was told, next to what the capability owners recorded.
    // A summary that quotes a figure no recorded run supports is a finding
    // in its own right, whatever the goal's outcome.
    material += `\n### User-facing result (what the user was told)\n${(userResult ?? '(none recorded)').slice(0, 4000)}\n`;
    material += `\n### Verification record (capability-owner receipts, newest first)\n${renderVerificationRecord(verification)}\n`;
    material += `\nAll task outcomes (including tasks omitted from detailed transcripts):\n${all.map(r => `${r.taskId}: ${r.agentName}, ${r.phase}, ${r.error ?? ''}`).join('\n')}\n`;
    // The execution record has its own slot near the top of the dossier.
    if (executionRecord) material += `\n### Execution record\nShown in the dossier above${executionRecord.length > EXECUTION_RECORD_CAP ? '; read_evidence with key scrum/plan returns it in full' : ''}.\n`;
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      const transcript = r.transcript.length > perTask
        ? `${r.transcript.slice(0, perTask * 0.65)}\n[... elided ...]\n${r.transcript.slice(-perTask * 0.3)}`
        : r.transcript;
      material += `\n\n## Task ${i + 1} of ${records.length}\n` + this.formatTaskSection(r, transcript);
    }
    // The prediction index above already carries the observations; the raw
    // record trails the transcripts and stays complete through read_evidence.
    material += `\n\n### Plan revisions and observations\n${JSON.stringify(Object.fromEntries(Object.entries(goal?.scratchpad ?? {}).filter(([k]) => k === 'learning/plans' || k.startsWith('learning/observation/')))).slice(0, 16000)}\n`;

    if (Object.keys(priorAssessments).length) material += `\n### Assessments an earlier review recorded\nThey stand as recorded (read_evidence key learning/reviewOutcome holds that review's report); assess only the episodes still open.\n${Object.entries(priorAssessments).map(([k, a]) => `${k}: ${a.verdict}${a.explanation ? `, ${clipText(a.explanation, 200)}` : ''}`).join('\n').slice(0, 4000)}\n`;

    this.worthByGoal.delete(review.goalId);
    await this.launchReview(
      reaction
        ? `Review the ${review.outcome} goal "${(goal?.title ?? review.goalId).slice(0, 60)}" again: the person reacted to its result. Learn what they wanted and which assumption failed.`
        : `Review the ${review.outcome} goal "${(goal?.title ?? review.goalId).slice(0, 60)}" and capture durable learnings.`,
      material,
      goalTaskIds,   // durable records retain evidence after transcript release
      review.goalId, all, { worth, judgments },
      { focus: [goal?.title, goal?.description?.slice(0, 1500)].filter(Boolean).join('\n') || undefined, executionRecord,
        plans: Array.isArray(goal?.scratchpad?.['learning/plans']) ? goal!.scratchpad!['learning/plans'] as RecordedPlan[] : [],
        outcome: review.outcome,
        evidenceTaskIds: Object.keys(goal?.scratchpad ?? {}).filter(k => k.startsWith('learning/task/')).map(k => k.slice('learning/task/'.length)),
        person },
      { reaction, settlesReview, priorAssessments },
    );
  }

  /**
   * The person's side of a goal: their reactions (learning/reaction/*, oldest
   * first) and the assumptions the goal stated about them (GoalManager
   * getAssumptions). Both are optional evidence; a goal with neither reads
   * as empty.
   */
  private async personEvidence(goalId: string, scratchpad: Record<string, unknown>): Promise<PersonEvidence> {
    const reactions = Object.entries(scratchpad)
      .filter(([key, value]) => key.startsWith('learning/reaction/') && !!value && typeof value === 'object')
      .map(([, value]) => value as Partial<Reaction>)
      .filter((r): r is Reaction => !!reactionKindOf(r.kind) && typeof r.text === 'string')
      .sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    const raw = this.goalManagerId
      ? await this.request<unknown>(request(this.id, this.goalManagerId, 'getAssumptions', { goalId }), 5000).catch(() => [])
      : [];
    const assumptions = (Array.isArray(raw) ? raw : []).filter((a): a is Assumption =>
      !!a && typeof a === 'object' && typeof (a as Assumption).id === 'string' && typeof (a as Assumption).claim === 'string');
    return { reactions, assumptions };
  }

  /** Whether any episode stated as sure missed by any reading: a surprise worth a review. */
  private hasSureMiss(records: TranscriptResponse[]): boolean {
    return records.some(r => (r.predictions ?? []).some(p => isPredicted(p) && extrasOf(p).confidence === 'sure' && looksMissed(p)));
  }

  // ═══════════════════════════════════════════════════════════════════
  // Decision-model judgments (sites reviewer.*)
  //
  // Each site's mode rides back on its outcome: advise hands the verdict to
  // the reviewer model as a prior, act lets a confident verdict take effect.
  // Every verdict is logged once. A null outcome, a missing answer or a
  // verdict short of its threshold leaves the review as it was.
  // ═══════════════════════════════════════════════════════════════════

  private decisionScope(goalId?: string, taskId?: string): { goalId?: string; taskId?: string; onBehalfOf: string } {
    return { ...(goalId ? { goalId } : {}), ...(taskId ? { taskId } : {}), onBehalfOf: this.manifest.name };
  }

  /** Inside the last quarter of the day's budget (or count), which waits for reviews judged valuable. */
  private inReserveZone(): boolean {
    return this.budget.spentUsd >= this.budget.limitUsd * (1 - RESERVE_SHARE)
      || this.reviewsToday >= MAX_TASKS_PER_DAY * (1 - RESERVE_SHARE);
  }

  private markDeferred(goalId: string): void {
    const cached = this.worthByGoal.get(goalId);
    if (cached) cached.deferred = true;
  }

  /**
   * Whether review order follows judged value: only when reviewer.worth acts.
   * Callers check that something was judged first, so an empty cache adds
   * no wait to the drain.
   */
  private async worthOrdering(): Promise<boolean> {
    return await this.decisionSiteMode('reviewer.worth') === 'act';
  }

  /** Reviews the person's reactions asked for first, then valuable ones; deferred ones last, unjudged ones between; stable, in place. */
  private sortByWorth<T extends { goalId: string; kind?: string }>(reviews: T[]): T[] {
    const rank = (review: T): number => {
      if (review.kind === 'reaction') return 3;
      const w = this.worthByGoal.get(review.goalId);
      return !w ? 1 : w.valuableP >= 0.5 ? 2 : w.deferred ? 0 : 1;
    };
    return reviews.sort((a, b) => rank(b) - rank(a));
  }

  /** What a learning-value judgment sees: outcomes, counts and names, never whole transcripts. */
  private worthState(records: TranscriptResponse[], goal?: { title?: string; outcome: string; detail?: string; userResult?: string }, verification: VerificationRecordEntry[] = [],
    person?: PersonEvidence): Record<string, unknown> {
    return {
      goal: goal ? { title: clipText(goal.title ?? '(unknown)', 200), outcome: goal.outcome, detail: goal.detail ? clipText(goal.detail, 300) : null } : null,
      user_result: goal ? clipText(goal.userResult ?? '(none recorded)', 800) : null,
      ...(person ? {
        person_reactions: person.reactions.map(r => ({ kind: r.kind, words: clipText(r.text, 200) })),
        corrected_assumptions: person.assumptions.filter(a => a.status === 'corrected' || a.status === 'missed').length,
      } : {}),
      tasks: records.slice(0, 12).map(r => {
        const predictions = r.predictions ?? [];
        return {
          agent: r.agentName, phase: r.phase, steps: r.steps,
          error: r.error ? clipText(r.error, 200) : null,
          predictions: predictions.length,
          // A judged verdict, where the runtime made one, over the operation-status comparison.
          contradicted_predictions: predictions.filter(p => (p.decisionVerdict?.verdict ?? p.verdict) === 'contradicted').length,
          // Stated as sure and missed by any reading: the largest surprises.
          sure_misses: predictions.filter(p => isPredicted(p) && extrasOf(p).confidence === 'sure' && looksMissed(p)).length,
          failed_actions: predictions.filter(p => p.outcome === 'failure').length,
          retries: predictions.filter((p, i) => i > 0 && predictions[i - 1].outcome === 'failure' && predictions[i - 1].action === p.action).length,
        };
      }),
      injected_knowledge: [...new Set(records.flatMap(r => (r.injectedKnowledge ?? []).map(k => clipText(k.title, 120))))].slice(0, 20),
      verification: verification.length ? clipText(renderVerificationRecord(verification.slice(0, 3)), 1500) : 'none recorded',
    };
  }

  /**
   * How much a finished goal or standalone task could teach (site
   * reviewer.worth). Goal verdicts are kept, so a review deferred for the
   * day's reserved slots is judged once rather than on every drain.
   */
  private async judgeWorth(goalId: string | undefined, state: () => Record<string, unknown>): Promise<WorthVerdict | undefined> {
    const mode = await this.decisionSiteMode('reviewer.worth');
    if (mode === 'off') return undefined;
    const cached = goalId ? this.worthByGoal.get(goalId) : undefined;
    if (cached) return { ...cached, mode };
    const outcome = await this.askDecision('reviewer.worth', boundDecisionState(state()), worthQuestions(), this.decisionScope(goalId));
    const answer = choiceOf(outcome, 'learning_value');
    if (!outcome || !answer) return undefined;
    const pr = answer.probabilities;
    const verdict: WorthVerdict = {
      mode: outcome.mode, choice: answer.choice, p: pr[answer.choice] ?? 0,
      routineP: pr.routine ?? 0, valuableP: pr.valuable ?? 0, emulated: outcome.emulated,
    };
    if (goalId) {
      this.worthByGoal.set(goalId, verdict);
      while (this.worthByGoal.size > WORTH_CACHE_MAX) this.worthByGoal.delete(this.worthByGoal.keys().next().value!);
    }
    return verdict;
  }

  /**
   * A `routine` verdict sure enough to settle a review without the model
   * pass. The one option already excludes conflicts with injected knowledge
   * and misreported summaries. A sibling site that found trouble on its own
   * evidence (a contradicted prediction, a misreported summary) still keeps
   * the full review: those are separate decisions, each by its own answer,
   * and they can only add a review, never skip one.
   */
  private routineVerdict(worth: WorthVerdict, failed: boolean, judgments?: ReviewJudgments, valuable = false): boolean {
    if (failed || valuable || worth.routineP < ROUTINE_MIN_P) return false;
    const f = judgments?.fidelity;
    if (f && !f.deterministic && f.verdict === 'misreported') return false;
    return !Object.values(judgments?.predictions?.byEpisode ?? {}).some(j => j.choice === 'contradicted' && j.p >= 0.5);
  }

  /**
   * `valuable` is evidence that decides on its own, whatever the model's
   * verdict: the person's reaction, a corrected assumption, or a prediction
   * stated as sure that missed. Such work is reviewed first, never settled
   * as routine or deferred.
   */
  private worthPlan(worth: WorthVerdict, failed: boolean, judgments?: ReviewJudgments, valuable = false): 'routine' | 'defer' | 'priority' | 'review' {
    if (this.routineVerdict(worth, failed, judgments, valuable)) return 'routine';
    if (valuable || worth.valuableP >= 0.5) return 'priority';
    return this.inReserveZone() ? 'defer' : 'review';
  }

  private logWorth(subject: string, worth: WorthVerdict, plan: ReturnType<TaskReviewer['worthPlan']>): void {
    const what = {
      routine: 'settle as routine without the full review',
      defer: 'defer while the last quarter of the day\'s learning budget waits for valuable reviews',
      priority: 'review ahead of routine work',
      review: 'review',
    }[plan];
    log.info(`[decision:${worth.mode}] reviewer.worth ${subject}: ${worth.choice}@${fmtP(worth.p)} routine=${fmtP(worth.routineP)} valuable=${fmtP(worth.valuableP)}; ${worth.mode === 'act' ? what : `would ${what}`}`);
  }

  /**
   * Settle a goal review judged confidently routine (site reviewer.worth,
   * act): record what the sibling sites may record under their own act
   * rules, acknowledge through the usual ack with a short routine report,
   * and release the transcripts as a finished review does.
   */
  private async settleRoutineReview(review: PendingGoalReview, reviewedTaskIds: string[], records: TranscriptResponse[], worth: WorthVerdict, judgments?: ReviewJudgments): Promise<void> {
    const ticket = `routine-${review.goalId}-${Date.now()}`;
    const extra: ReviewTaskExtra = { kind: 'review', goalId: review.goalId, records, reviewedTaskIds, judgments, completionIssues: [], knowledgeScope: this.reviewScope(records) };
    this.taskExtras.set(ticket, extra);
    try {
      await this.recordAutomatedAssessments(ticket, extra, this.missingAssessments(extra));
      await this.recordAutomatedFidelity(extra);
      await this.fillPatternApplications(ticket, extra);
      const report = this.learningReport(extra);
      await this.request(request(this.id, this.goalManagerId!, 'ackReview', { goalId: review.goalId, report: {
        ...report,
        routine: { p: worth.routineP, emulated: worth.emulated },
        summary: `Routine: settled without the full learning review (${provenance({ p: worth.routineP, emulated: worth.emulated })}). ${report.summary}`,
      } }), 10000);
      for (const taskId of reviewedTaskIds) this.send(request(this.id, this.agentAbjectId!, 'releaseTask', { taskId }));
      this.changed('reviewCompleted', { kind: 'review', routine: true });
      log.info(`Routine review settled for goal ${review.goalId.slice(0, 8)}: ${report.summary}`);
    } finally {
      this.taskExtras.delete(ticket);
      this.worthByGoal.delete(review.goalId);
    }
  }

  /** Predictions, summary fidelity and pattern applications, judged together when a goal review launches. */
  /**
   * Blame (reviewer.blame) follows the prediction verdicts it builds on, so
   * it runs after them, alongside fidelity and patterns. `assessed` holds
   * episodes an earlier review already assessed; they are not judged again.
   */
  private async judgeReviewEvidence(goalId: string, records: TranscriptResponse[], outcome: 'completed' | 'failed', verification: VerificationRecordEntry[], userResult?: string,
    assumptions: Assumption[] = [], assessed: Set<string> = new Set()): Promise<ReviewJudgments | undefined> {
    const [[predictions, blame], fidelity, patterns] = await Promise.all([
      this.judgePredictions(goalId, records, assessed).catch(() => undefined)
        .then(async p => [p, await this.judgeBlame(goalId, records, p, assumptions, assessed).catch(() => undefined)] as const),
      this.judgeFidelity(goalId, records, verification, userResult).catch(() => undefined),
      this.judgePatterns(goalId, records, outcome).catch(() => undefined),
    ]);
    if (!predictions && !fidelity && !patterns && !blame) return undefined;
    return { ...(predictions ? { predictions } : {}), ...(fidelity ? { fidelity } : {}), ...(patterns ? { patterns } : {}), ...(blame ? { blame } : {}) };
  }

  /**
   * Were the episodes' predictions borne out (site reviewer.predictions)?
   * One request covers every episode with a stated prediction and an
   * observed outcome; the rest GoalManager already keeps unresolved.
   */
  private async judgePredictions(goalId: string, records: TranscriptResponse[], assessed: Set<string> = new Set()): Promise<ReviewJudgments['predictions']> {
    const episodes = records.flatMap(r => (r.predictions ?? []).filter(p => p.expect?.trim() && p.outcome !== 'unknown' && !assessed.has(`${r.taskId}:${p.step}`)).map(p => ({ r, p })))
      .slice(0, MAX_JUDGED_EPISODES);
    if (!episodes.length || await this.decisionSiteMode('reviewer.predictions') === 'off') return undefined;
    const perActual = Math.min(2400, Math.max(400, Math.floor(60000 / episodes.length)));
    const state = { episodes: episodes.map(({ r, p }, i) => ({
      i, task: r.taskId, agent: r.agentName, step: p.step, action: p.action,
      expect: expectText(p), outcome: p.outcome, actual: clipText(p.actual ?? '(no observation recorded)', perActual),
      ...(p.decisionVerdict ? { prior: { verdict: p.decisionVerdict.verdict, confidence: p.decisionVerdict.confidence, emulated: p.decisionVerdict.emulated } } : {}),
    })) };
    const outcome = await this.askDecision('reviewer.predictions', boundDecisionState(state), reviewPredictionQuestions(episodes.length), this.decisionScope(goalId));
    if (!outcome) return undefined;
    const byEpisode: Record<string, Judgment> = {};
    episodes.forEach(({ r, p }, i) => {
      const answer = choiceOf(outcome, `q_${i}`);
      if (answer) byEpisode[`${r.taskId}:${p.step}`] = judgmentFrom(answer, outcome.emulated);
    });
    if (!Object.keys(byEpisode).length) return undefined;
    const counts: Record<string, number> = {};
    for (const j of Object.values(byEpisode)) counts[j.choice] = (counts[j.choice] ?? 0) + 1;
    const sure = Object.values(byEpisode).filter(j => j.p >= AUTO_ASSESS_MIN_P).length;
    log.info(`[decision:${outcome.mode}] reviewer.predictions goal ${goalId.slice(0, 8)}: ${JSON.stringify(counts)}; ${sure}/${episodes.length} at p>=${AUTO_ASSESS_MIN_P}`);
    return { mode: outcome.mode, byEpisode };
  }

  /**
   * Does the user-facing result match the verification record (site
   * reviewer.fidelity)? With no record or no result there is nothing to
   * compare: unverifiable, settled without a call.
   */
  private async judgeFidelity(goalId: string, records: TranscriptResponse[], verification: VerificationRecordEntry[], userResult?: string): Promise<ReviewJudgments['fidelity']> {
    const mode = await this.decisionSiteMode('reviewer.fidelity');
    if (mode === 'off') return undefined;
    if (!verification.length || !userResult?.trim()) return { mode, verdict: 'unverifiable', p: 1, emulated: false, deterministic: true };
    type Receipt = { kind: string; command: string | null; exit: number | null; testSummary: unknown; failures: number | null; note: string | null; atMs: number };
    const receipts = verification.flatMap((v): Receipt[] => {
      const runs = (['verify', 'check'] as const).flatMap((kind): Receipt[] => {
        const run = v[kind];
        return run ? [{ kind, command: clipText(run.command, 300), exit: run.exitCode, testSummary: run.testSummary ?? null, failures: run.failureCount ?? null, note: v.gate?.note ? clipText(v.gate.note, 300) : null, atMs: run.at }] : [];
      });
      return runs.length ? runs : v.gate ? [{ kind: 'gate', command: null, exit: null, testSummary: null, failures: null, note: clipText(`${v.gate.ok ? 'ok' : 'NOT ok'}: ${v.gate.note}`, 300), atMs: v.at }] : [];
    }).sort((a, b) => b.atMs - a.atMs).slice(0, 10)
      .map(({ atMs, ...rest }) => ({ ...rest, at: Number.isFinite(atMs) ? new Date(atMs).toISOString() : 'unknown' }));
    const state = {
      user_result: clipText(userResult, 4000),
      receipts,
      task_reports: records.slice(0, 8).map(r => ({ agent: r.agentName, outcome: r.phase, report: clipText(r.phase === 'error' ? r.error ?? r.result : r.result ?? r.error ?? '', 600) })),
    };
    const outcome = await this.askDecision('reviewer.fidelity', boundDecisionState(state), fidelityQuestions(), this.decisionScope(goalId));
    const answer = choiceOf(outcome, 'fidelity');
    if (!outcome || !answer || !(answer.choice in FIDELITY_FINDINGS)) return undefined;
    const judged: NonNullable<ReviewJudgments['fidelity']> = { mode: outcome.mode, verdict: answer.choice === 'consistent' ? 'consistent' : 'misreported',
      finding: answer.choice, p: answer.probabilities[answer.choice] ?? 0, probabilities: answer.probabilities, emulated: outcome.emulated };
    const line = `reviewer.fidelity goal ${goalId.slice(0, 8)}: ${answer.choice}@${fmtP(judged.p)}`;
    if (outcome.mode === 'act' && judged.verdict === 'misreported' && judged.p >= AUTO_FIDELITY_MIN_P) log.warn(`[decision:act] ${line}: the user-facing summary looks misreported (${FIDELITY_FINDINGS[answer.choice]})`);
    else log.info(`[decision:${outcome.mode}] ${line}`);
    return judged;
  }

  /**
   * Did each declared pattern application help, harm, or stay inconclusive
   * (site reviewer.patterns)? An unobserved outcome is inconclusive by rule.
   */
  private async judgePatterns(goalId: string, records: TranscriptResponse[], goalOutcome: 'completed' | 'failed'): Promise<ReviewJudgments['patterns']> {
    const applications = records.flatMap(r => (r.predictions ?? []).flatMap(p => (p.patterns ?? []).map(a => ({ r, p, a })))).slice(0, MAX_JUDGED_APPLICATIONS);
    if (!applications.length) return undefined;
    const siteMode = await this.decisionSiteMode('reviewer.patterns');
    if (siteMode === 'off') return undefined;
    const byApplication: Record<string, Judgment> = {};
    const key = (x: typeof applications[number]) => `${x.r.taskId}:${x.p.step}:${x.a.id}`;
    for (const x of applications) {
      if (x.p.outcome === 'unknown') byApplication[key(x)] = { choice: 'inconclusive', p: 1, probabilities: { inconclusive: 1 }, emulated: false, deterministic: true };
    }
    const judged = applications.filter(x => x.p.outcome !== 'unknown');
    let mode: DecisionMode = siteMode;
    if (judged.length) {
      const kb = await this.getKbId();
      const ids = [...new Set(judged.map(x => x.a.id))];
      const entries = new Map(await Promise.all(ids.map(async id => [id, kb
        ? await this.request<{ title?: string; content?: string; pattern?: import('../core/pattern.js').PatternBody } | null>(request(this.id, kb, 'get', { id }), 10000).catch(() => null)
        : null] as const)));
      const state = { goal_outcome: goalOutcome, applications: judged.map((x, i) => {
        const entry = entries.get(x.a.id);
        const body = entry?.pattern ?? (entry?.content ? readPattern(entry.content, entry.title) : undefined);
        return { i,
          pattern: { id: x.a.id, name: entry?.title ?? body?.name ?? x.a.id, context: clipText(body?.context ?? '(unavailable)', 400), therefore: clipText(body?.therefore ?? '(unavailable)', 400) },
          why: clipText(x.a.why, 400),
          episode: { task: x.r.taskId, step: x.p.step, task_outcome: x.r.phase, expect: clipText(x.p.expect || '(not stated)', 400), outcome: x.p.outcome, actual: clipText(x.p.actual ?? '(no observation recorded)', 800) } };
      }) };
      const outcome = await this.askDecision('reviewer.patterns', boundDecisionState(state), patternQuestions(judged.length), this.decisionScope(goalId));
      if (outcome) {
        mode = outcome.mode;
        judged.forEach((x, i) => {
          const answer = choiceOf(outcome, `a_${i}`);
          if (answer) byApplication[key(x)] = judgmentFrom(answer, outcome.emulated);
        });
      }
    }
    if (!Object.keys(byApplication).length) return undefined;
    log.info(`[decision:${mode}] reviewer.patterns goal ${goalId.slice(0, 8)}: ${Object.entries(byApplication).map(([k, j]) => `${k}=${j.choice}@${fmtP(j.p)}`).join(' ')}`);
    return { mode, byApplication };
  }

  /**
   * Which belief does each missed episode trace back to (site
   * reviewer.blame)? One choice question per miss, the most surprising
   * first, its options built from what the prediction rested on (see
   * blameOptions). The reviewer sees the verdicts as advice; acting, a
   * confident one attributes a contradicted assessment the reviewer left
   * without attribution.
   */
  private async judgeBlame(goalId: string, records: TranscriptResponse[], predictions: ReviewJudgments['predictions'], assumptions: Assumption[],
    assessed: Set<string> = new Set()): Promise<ReviewJudgments['blame']> {
    const missed = records.flatMap(r => (r.predictions ?? [])
      .filter(p => isPredicted(p) && !assessed.has(`${r.taskId}:${p.step}`) && looksMissed(p, predictions?.byEpisode[`${r.taskId}:${p.step}`]))
      .map(p => ({ r, p })))
      .sort((a, b) => missSurprise(b.p) - missSurprise(a.p)).slice(0, MAX_BLAMED_EPISODES);
    if (!missed.length || await this.decisionSiteMode('reviewer.blame') === 'off') return undefined;
    const built = missed.map(({ r, p }) => blameOptions(r, p, assumptions));
    const perActual = Math.min(1600, Math.max(300, Math.floor(30000 / missed.length)));
    const state = { episodes: missed.map(({ r, p }, i) => ({
      i, task: r.taskId, agent: r.agentName, step: p.step, action: p.action,
      expect: expectText(p), confidence: extrasOf(p).confidence ?? null, outcome: p.outcome,
      actual: clipText(p.actual ?? '(no observation recorded)', perActual),
      reading: p.selfAssessment?.verdict ?? null, learned: p.selfAssessment?.learned ? clipText(p.selfAssessment.learned, 300) : null,
      runtime_fault: parseRuntimeFault(r.error)?.code ?? null,
    })) };
    const questions: Record<string, DecisionQuestion> = {};
    built.forEach((b, i) => {
      questions[`b_${i}`] = {
        type: 'choice',
        instructions: instruction(`Which belief does the miss in \`episodes[${i}]\` trace back to?`, {
          focus: 'Compare `expect` with `actual` and the agent\'s own `reading` and `learned`. The options name the entries and patterns the prediction cited or was shown, and the assumptions the goal stated about the person.',
          notFor: 'Whether the prediction missed: take the miss as given and find the belief behind it.',
        }),
        criteria: b.criteria,
      };
    });
    const outcome = await this.askDecision('reviewer.blame', boundDecisionState(state), questions, this.decisionScope(goalId));
    if (!outcome) return undefined;
    const byEpisode: NonNullable<ReviewJudgments['blame']>['byEpisode'] = {};
    missed.forEach(({ r, p }, i) => {
      const answer = choiceOf(outcome, `b_${i}`);
      const option = answer ? built[i].options[answer.choice] : undefined;
      if (answer && option) byEpisode[`${r.taskId}:${p.step}`] = { ...judgmentFrom(answer, outcome.emulated), ...option };
    });
    if (!Object.keys(byEpisode).length) return undefined;
    log.info(`[decision:${outcome.mode}] reviewer.blame goal ${goalId.slice(0, 8)}: ${Object.entries(byEpisode).map(([k, j]) => `${k}=${j.choice}@${fmtP(j.p)}`).join(' ')}`);
    return { mode: outcome.mode, byEpisode };
  }

  /**
   * The attribution a contradicted assessment records when the reviewer gave
   * none: the blame verdict when reviewer.blame acts and is confident, and
   * otherwise `unassigned`, which is counted rather than refused so the
   * learning funnel shows how much blame goes missing.
   */
  private blameFor(extra: ReviewTaskExtra, episode: string): Attribution {
    const blame = extra.judgments?.blame;
    const j = blame?.byEpisode[episode];
    if (blame?.mode === 'act' && j && j.p >= AUTO_BLAME_MIN_P) {
      return { ...j.attribution, note: `Automated attribution (${provenance(j)}): ${j.label}` };
    }
    return { source: 'unassigned', note: j ? `The reviewer named no belief; the decision model leaned to ${j.label} (p=${fmtP(j.p)}), short of acting` : 'The reviewer named no belief' };
  }

  /**
   * Record assessments the review left missing from the judged verdicts
   * (site reviewer.predictions, act): confident ones as judged; one short of
   * the threshold whose lean the agent's own reading agrees with as that
   * verdict with origin 'agreement' (agreementVerdict); the rest unresolved
   * with the probabilities that fell short. Each goes through
   * assess_prediction, so GoalManager's first-assessment lock holds and an
   * assessment already on record is never revised from here.
   */
  private async recordAutomatedAssessments(taskId: string, extra: ReviewTaskExtra, missing: Array<{ taskId: string; p: PredictionRecord }>): Promise<number> {
    const judged = extra.judgments?.predictions;
    if (!judged || judged.mode !== 'act' || !missing.length) return 0;
    extra.automatedAssessments = true;
    // Well inside the completion RPC deadline, alongside the batch's own actions.
    const deadline = Date.now() + 8000;
    let recorded = 0;
    for (const { taskId: episodeTask, p } of missing) {
      if (extra.cancelled || Date.now() >= deadline) break;
      const j = judged.byEpisode[`${episodeTask}:${p.step}`];
      if (!j) continue;
      const confident = j.p >= AUTO_ASSESS_MIN_P;
      const compared = `expected '${expectText(p)}' vs observed ${observedLine(p)}`;
      const agreed = confident ? undefined : agreementVerdict(j, p);
      const explanation = confident
        ? `Automated assessment (${provenance(j)}): ${compared}`
        : agreed
          ? `Automated assessment (agreement of two readings): the decision model${j.emulated ? ' (emulated)' : ''} leans ${agreed} (p_s=${fmtP(j.probabilities.supported ?? 0)}, p_c=${fmtP(j.probabilities.contradicted ?? 0)}, short of ${AUTO_ASSESS_MIN_P} alone), and the agent's own reading, given with the whole result in view, was ${p.selfAssessment!.verdict}${p.selfAssessment!.learned ? ` ("${clipText(p.selfAssessment!.learned, 200)}")` : ''}; ${compared}`
          : `Automated assessment (decision model${j.emulated ? ', emulated' : ''}): insufficient for automated assessment (p_s=${fmtP(j.probabilities.supported ?? 0)}, p_c=${fmtP(j.probabilities.contradicted ?? 0)}); ${compared}`;
      const r = await this.applyReviewAction(taskId, { action: 'assess_prediction', taskId: episodeTask, step: p.step, verdict: confident ? j.choice : agreed ?? 'unresolved', explanation },
        agreed ? { origin: 'agreement' } : {});
      if (r.success) recorded++;
    }
    log.info(`[decision:act] reviewer.predictions goal ${extra.goalId?.slice(0, 8) ?? '?'}: recorded ${recorded} of ${missing.length} missing assessments`);
    return recorded;
  }

  /** Record the judged summary-fidelity verdict when the review gave none (site reviewer.fidelity, act). */
  private async recordAutomatedFidelity(extra: ReviewTaskExtra): Promise<void> {
    const f = extra.judgments?.fidelity;
    if (!f || f.mode !== 'act' || extra.summaryFidelityRecorded || (!f.deterministic && f.p < AUTO_FIDELITY_MIN_P)) return;
    const explanation = f.deterministic
      ? 'Automated assessment (rule): no verification record or user-facing result to compare.'
      : `Automated assessment (${provenance(f)}): ${FIDELITY_FINDINGS[f.finding ?? f.verdict] ?? f.verdict}.`;
    await this.recordSummaryFidelity(extra, { verdict: f.verdict, explanation });
  }

  /**
   * Fill pattern applications the review left unassessed from confident
   * verdicts (site reviewer.patterns, act), through the journaled
   * record_pattern_application path. Applications without a recorded
   * application reference stay unassessed: they cannot be resolved here.
   */
  private async fillPatternApplications(taskId: string, extra: ReviewTaskExtra): Promise<void> {
    const judged = extra.judgments?.patterns;
    if (!judged || judged.mode !== 'act' || !extra.goalId || !this.goalManagerId || extra.cancelled) return;
    const effects: Array<Record<string, unknown>> = [];
    const refs = new Set<string>();
    // Steps that cited the same pattern in one task share one application;
    // its first judged step speaks for it, so no two verdicts collide.
    const filled = new Set<string>();
    for (const r of extra.records ?? []) for (const p of r.predictions ?? []) for (const a of p.patterns ?? []) {
      const key = `${r.taskId}:${p.step}:${a.id}`;
      const j = judged.byApplication[key];
      if (!j || !a.applicationRef || extra.applicationAssessments?.[key] || filled.has(a.applicationRef)) continue;
      if (!j.deterministic && j.p < AUTO_PATTERN_MIN_P) continue;
      filled.add(a.applicationRef);
      const evidence = j.deterministic
        ? 'Automated assessment (rule): the step\'s outcome was not observed, so the effect of following the pattern stays inconclusive.'
        : `Automated assessment (${provenance(j)}): ${j.choice} (helpful ${fmtP(j.probabilities.helpful ?? 0)}, no effect ${fmtP(j.probabilities.no_effect ?? 0)}, harmful ${fmtP(j.probabilities.harmful ?? 0)}, inconclusive ${fmtP(j.probabilities.inconclusive ?? 0)}).`;
      effects.push({ action: 'record_pattern_application', id: a.id, application: { taskId: r.taskId, step: p.step, context: clipText(a.why, 300), verdict: j.choice, evidence } });
      refs.add(`learning/task/${r.taskId}`);
    }
    if (!effects.length) return;
    try {
      await this.proposeLearning(taskId, effects.slice(0, MAX_FILLED_APPLICATIONS), { evidence: 'Automated pattern-application assessments (decision model)', evidenceRefs: [...refs] });
      log.info(`[decision:act] reviewer.patterns goal ${extra.goalId.slice(0, 8)}: filled ${Math.min(effects.length, MAX_FILLED_APPLICATIONS)} unassessed application(s)`);
    } catch (err) {
      log.warn(`Automated pattern assessments not recorded: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * The judgments the reviewer model sees as priors (advise and act). Each
   * row is advisory; the reviewer's own reading of the evidence decides.
   */
  private renderPriors(worth?: WorthVerdict, judgments?: ReviewJudgments): string | undefined {
    const lines: string[] = [];
    let emulated = false;
    if (worth) {
      emulated ||= worth.emulated;
      lines.push(`- Learning value: ${WORTH_OPTIONS[worth.choice] ?? worth.choice} p=${fmtP(worth.p)} (routine ${fmtP(worth.routineP)}, valuable ${fmtP(worth.valuableP)}).`);
    }
    const f = judgments?.fidelity;
    if (f) {
      emulated ||= f.emulated;
      lines.push(f.deterministic
        ? '- Summary fidelity: unverifiable (no verification record or user-facing result to compare).'
        : `- Summary fidelity: ${f.finding ?? f.verdict} p=${fmtP(f.p)}, ${FIDELITY_FINDINGS[f.finding ?? ''] ?? f.verdict} (${Object.entries(f.probabilities ?? {}).map(([k, v]) => `${k} ${fmtP(v)}`).join(', ')}).`);
    }
    const preds = judgments?.predictions;
    if (preds) {
      // Contradicted and least certain rows lead: they are where reading pays.
      const focus = (j: Judgment) => (j.choice === 'contradicted' ? 2 : 0) + (1 - j.p);
      const rows = Object.entries(preds.byEpisode).sort(([, a], [, b]) => focus(b) - focus(a)).map(([k, j]) => {
        emulated ||= j.emulated;
        return `  ${k.replace(/:(\d+)$/, ' step $1')}: ${j.choice} p=${fmtP(j.p)} (supported ${fmtP(j.probabilities.supported ?? 0)}, contradicted ${fmtP(j.probabilities.contradicted ?? 0)}, unresolved ${fmtP(j.probabilities.unresolved ?? 0)})`;
      });
      if (rows.length) lines.push(`- Predictions (contradicted and least certain first; a confident supported row needs only a confirming look):\n${rows.join('\n')}`);
    }
    const pats = judgments?.patterns;
    if (pats) {
      const rows = Object.entries(pats.byApplication).map(([k, j]) => {
        emulated ||= j.emulated;
        return `  ${k}: ${j.choice}${j.deterministic ? ' (outcome unobserved)' : ` p=${fmtP(j.p)}`}`;
      });
      if (rows.length) lines.push(`- Pattern applications (taskId:step:patternId):\n${rows.join('\n')}`);
    }
    if (!lines.length) return undefined;
    return `Automated priors (decision model${emulated ? ', emulated by a chat model' : ''}; advisory, nothing here is recorded; your reading of the evidence decides):\n${lines.join('\n')}`;
  }

  /**
   * Compare new entries with what the knowledge base already holds (site
   * reviewer.dedupe). Advise returns the verdict with the save; act turns a
   * confident duplicate away unless the item carries force: true. An entry
   * another author owns is never offered as an update target.
   */
  private async screenSaves(taskId: string, items: unknown[]): Promise<{ kept: unknown[]; notes: string[]; rejected: Array<{ item: Record<string, unknown>; message: string; duplicateOf: string }> }> {
    const out = { kept: [] as unknown[], notes: [] as string[], rejected: [] as Array<{ item: Record<string, unknown>; message: string; duplicateOf: string }> };
    for (const item of items) {
      const input = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : undefined;
      if (!input || input.action !== 'save_entry') { out.kept.push(item); continue; }
      const { force, ...rest } = input;
      const verdict = await this.judgeDuplicate(taskId, rest).catch(() => undefined);
      if (verdict?.reject && force !== true) { out.rejected.push({ item: rest, message: verdict.reject, duplicateOf: verdict.duplicateOf! }); continue; }
      if (verdict?.note) out.notes.push(verdict.note);
      out.kept.push(force === undefined ? item : rest);
    }
    return out;
  }

  private async judgeDuplicate(taskId: string, input: Record<string, unknown>): Promise<{ note?: string; reject?: string; duplicateOf?: string } | undefined> {
    const title = typeof input.title === 'string' ? input.title : '';
    const content = typeof input.content === 'string' ? input.content : '';
    if (!title.trim() || !content.trim()) return undefined;
    if (await this.decisionSiteMode('reviewer.dedupe') === 'off') return undefined;
    const kb = await this.getKbId();
    if (!kb) return undefined;
    const extra = this.taskExtras.get(taskId);
    // Full entries (not previews): the author decides whether an update is on offer.
    const similar = await this.request<Array<{ id: string; title: string; type?: string; origin?: string; content?: string; tags?: string[]; knowledgeRef?: string }>>(
      request(this.id, kb, 'recall', { query: `${title}\n${content.slice(0, 400)}`, limit: 6, scope: extra?.knowledgeScope }), 10000,
    ).catch(() => []);
    const candidates = (Array.isArray(similar) ? similar : []).filter(e => e?.id).slice(0, 6);
    if (!candidates.length) return undefined;
    const tags = Array.isArray(input.tags) ? input.tags.filter((t): t is string => typeof t === 'string') : [];
    const outcome = await this.askDecision('reviewer.dedupe', boundDecisionState({
      new_entry: { title: clipText(title, 200), type: input.type ?? 'learned', tags, content: clipText(content, 1500) },
      existing: candidates.map((e, i) => ({ i, title: clipText(e.title, 200), type: e.type, origin: e.origin ?? 'agent', content: clipText(e.content ?? '', 500) })),
    }), dedupeQuestions(candidates.length), this.decisionScope(extra?.goalId, taskId));
    const relation = choiceOf(outcome, 'relation');
    if (!outcome || !relation) return undefined;
    const p = relation.probabilities[relation.choice] ?? 0;
    const kind = choiceOf(outcome, 'entry_kind');
    log.info(`[decision:${outcome.mode}] reviewer.dedupe "${clipText(title, 60)}": ${relation.choice}@${fmtP(p)} kind=${kind?.choice ?? '?'}`);
    const match = /^(duplicate_of|refines)_(\d+)$/.exec(relation.choice);
    const target = match ? candidates[Number(match[2])] : undefined;
    const origin = target?.origin ?? 'agent';
    const updatable = origin === 'agent' || origin === 'reviewer';
    const where = target ? `${target.id} ("${clipText(target.title, 80)}"; decision model${outcome.emulated ? ', emulated' : ''}, p=${fmtP(p)})` : '';
    let note: string | undefined;
    if (target && target.tags?.includes('candidate-pattern') && p >= RECURRENCE_MIN_P && extra) {
      // The same shape seen again: the candidate is ready to become a pattern.
      if (!(extra.recurrences ??= []).some(r => r.candidateId === target.id)) extra.recurrences.push({ seen: `the new lesson "${clipText(title, 120)}" repeats it`, candidateId: target.id, candidateTitle: target.title });
      if (target.knowledgeRef) (extra.knowledgeRefs ??= {})[target.id] = target.knowledgeRef;
      note = `Repeats candidate-pattern lesson ${where}: a candidate seen again is ready for the pattern language. Promote it with save_pattern (name both episodes in its evidence) and archive_entry the candidate it absorbs.`;
    } else if (target && match![1] === 'duplicate_of') {
      note = updatable ? `Near-duplicate of ${where}; update_entry may fit better.` : `Near-duplicate of ${origin}-authored entry ${where}; that entry already holds this and stays as its author wrote it.`;
    } else if (target) {
      note = updatable ? `Refines ${where}; update_entry on it may fit better than a second entry.` : `Refines ${origin}-authored entry ${where}; it stays as its author wrote it, so a separate entry suits the refinement.`;
    }
    const kindP = kind ? kind.probabilities[kind.choice] ?? 0 : 0;
    const kindAdvice = kind && kindP >= 0.6 && ENTRY_KIND_ADVICE[kind.choice] && !(kind.choice === 'user_profile_fact' && tags.includes('profile'))
      ? `It reads as ${kind.choice.replace(/_/g, ' ')} (p=${fmtP(kindP)}): ${ENTRY_KIND_ADVICE[kind.choice]}.` : undefined;
    const turnedAway = outcome.mode === 'act' && !!target && p >= DEDUPE_ACT_P && (match![1] === 'duplicate_of' || updatable);
    if (turnedAway) {
      return { reject: `Not saved: ${[note, kindAdvice].filter(Boolean).join(' ')} To save it as a separate entry anyway, send it again with force: true.`, duplicateOf: target!.id };
    }
    const combined = [note, kindAdvice].filter(Boolean).join(' ');
    return combined ? { note: combined } : undefined;
  }

  /**
   * Does a reviewer-authored skill carry workspace-specific detail (site
   * reviewer.privacy, advise only)? A warning never blocks the install: it
   * rides with the proposal the user approves and with the tool result.
   */
  private async judgePrivacy(skill: { name: string; description: string; instructions: string }, scope: { goalId?: string; taskId?: string }): Promise<{ warning?: string; advice?: string } | undefined> {
    if (await this.decisionSiteMode('reviewer.privacy') === 'off') return undefined;
    const outcome = await this.askDecision('reviewer.privacy', boundDecisionState({
      skill: { name: skill.name, description: clipText(skill.description, 600), instructions: clipText(skill.instructions, 12000) },
    }), privacyQuestions(), this.decisionScope(scope.goalId, scope.taskId));
    const content = choiceOf(outcome, 'skill_content');
    if (!outcome || !content) return undefined;
    const procedure = noulOf(outcome, 'generic_multistep_procedure');
    // The warning reads one option: `generic`. The kind it names is the most
    // likely of the other options in the same answer.
    const genericP = content.probabilities.generic ?? 0;
    const kind = Object.entries(content.probabilities).filter(([k]) => k !== 'generic').sort((a, b) => b[1] - a[1])[0]?.[0];
    log.info(`[decision:${outcome.mode}] reviewer.privacy skill "${skill.name}": ${content.choice}@${fmtP(content.probabilities[content.choice])} generic=${fmtP(genericP)} procedure=${fmtP(procedure)}`);
    const tag = `decision model${outcome.emulated ? ', emulated' : ''}`;
    const warning = genericP <= PRIVACY_GENERIC_MIN_P
      ? `Review before enabling: this skill may carry workspace-specific detail (${DETAIL_KINDS[kind ?? ''] ?? DETAIL_KINDS.other_detail}; ${tag}, p=${fmtP(1 - genericP)}).`
      : undefined;
    const advice = procedure !== undefined && procedure < 0.3
      ? `It reads less like a reusable multi-step procedure (${tag}, p=${fmtP(procedure)}); a knowledge entry may suit it better.`
      : undefined;
    return warning || advice ? { warning, advice } : undefined;
  }

  // ═══════════════════════════════════════════════════════════════════
  // Review / curation task launch
  // ═══════════════════════════════════════════════════════════════════

  private async fetchTranscript(taskId: string): Promise<TranscriptResponse | null> {
    const record = await this.request<TranscriptResponse | null>(
      request(this.id, this.agentAbjectId!, 'getTaskTranscript', { taskId, lossless: true }),
      10000,
    ).catch(() => null);
    // A private task's transcript is never reviewed.
    return record?.transcript && !isPrivatePayload(record) ? record : null;
  }

  /**
   * Render the task's prediction ledger: what the agent said it expected
   * before each action, next to what happened. Divergences are the review's
   * richest ore, so they lead and are labelled. Episodes without a stated
   * prediction are explicit unknowns rather than implied confirmations.
   */
  private formatPredictions(record: TranscriptResponse): string {
    const predictions = (record.predictions ?? []).filter(p => isPredicted(p) || p.patterns?.length)
      .sort((a, b) => Number(b.verdict === 'contradicted') - Number(a.verdict === 'contradicted'));
    if (predictions.length === 0) return '';
    const lines = predictions.map(p => {
      const verdict = p.verdict ?? 'unresolved (legacy action outcome is not a prediction verdict)';
      const actual = p.actual ? `\n  observed: ${(typeof p.actual==='string'?p.actual:JSON.stringify(p.actual)).slice(0, 500)}` : '';
      return `- step ${p.step} (${p.action}) [${verdict}; operation status only; semantic prediction unresolved]\n  expected: ${p.expect || '(not stated — unknown)'}; predictedAt=${p.predictedAt ?? 'unknown'}, observedAt=${p.observedAt ?? 'unknown'}\n  applied patterns (agent declaration): ${JSON.stringify(p.patterns ?? [])}${actual}\n  evidence: read_evidence taskId=${record.taskId}, step=${p.step}`;
    });
    return `\n\n### Prediction ledger\n${lines.join('\n')}`;
  }

  private formatTaskSection(record: TranscriptResponse, transcript: string): string {
    const injected = (record.injectedKnowledge ?? []).length > 0
      ? (record.injectedKnowledge ?? []).map(k => `- ${k.id}: ${k.title}`).join('\n')
      : '(none)';
    return (
      `Agent: ${record.agentName}\n` +
      `Task: ${record.task}\n` +
      `Reported outcome: ${record.phase === 'done' ? 'success' : `failure (${record.error ?? 'unknown'})`} after ${record.steps} steps\n` +
      `${parseRuntimeFault(record.error) ? 'The runtime ended this task, not the world: its misses are attributed to runtime and it teaches the world model nothing.\n' : ''}\n` +
      `### Knowledge entries injected into this agent's prompt\n${injected}` +
      this.formatPredictions(record) +
      `\n\n### Transcript\n${transcript}`
    );
  }

  /** A goal review's transcript budget: a quarter of the balanced tier's conversation budget (the tier reviews think on), at least GOAL_TRANSCRIPT_BUDGET. */
  private async transcriptBudget(): Promise<number> {
    const now = Date.now();
    if (this.transcriptChars && now - this.transcriptChars.at < 60_000) return this.transcriptChars.chars;
    let chars = GOAL_TRANSCRIPT_BUDGET;
    try {
      const llm = await this.discoverDep('LLM');
      if (llm) {
        const budget = await this.request<{ soft: number }>(request(this.id, llm, 'getContextBudget', { tier: 'balanced' }), 10000);
        chars = Math.max(GOAL_TRANSCRIPT_BUDGET, Math.floor(budget.soft * 0.25));
      }
    } catch { /* keep the floor */ }
    this.transcriptChars = { chars, at: now };
    return chars;
  }

  /** Budget the whole dossier; full records remain addressable through this receiver. */
  private async buildLearningDossier(task: string, material: string, records: TranscriptResponse[], knowledgeRefs: Record<string, string> = {}, priors?: string,
    briefing: ReviewBriefing & { goalId?: string; judgments?: ReviewJudgments } = {}, recurrences: NonNullable<ReviewTaskExtra['recurrences']> = [],
    planRecorded: string[] = []): Promise<string> {
    const pieces: string[] = [];
    const executionRecord = briefing.executionRecord?.trim();
    let remaining = await this.transcriptBudget();
    const append = (text: string, cap: number): void => {
      const limit = Math.min(cap, remaining);
      if (limit <= 0) return;
      const part = text.length > limit ? `${text.slice(0, Math.max(0, limit - 100))}\n[Briefing excerpt; use read_evidence for complete material.]` : text;
      pieces.push(part); remaining -= part.length + 2;
    };
    append(`Learning dossier: ${records.length} task records. Task success is not prediction accuracy. Missing predictions are unknown, not confirmations.\nUse read_evidence with ref for one observation's whole result, taskId and optional step for observations, key for learning/plans or learning/observation/<operationId>, or offset/length for complete material.`, 1000);
    // The person's word first: their reactions and the assumptions the goal made about them.
    const person = this.renderPerson(briefing.person);
    if (person) append(person, PERSON_BUDGET);
    append(records.map(r => `${r.taskId}: ${r.agentName}, outcome=${r.phase}; scopes=${JSON.stringify(r.knowledgeScopes ?? (r.knowledgeScope ? [r.knowledgeScope] : []))}; predicted steps=[${(r.predictions ?? []).filter(isPredicted).map(p => p.step).join(',')}]. Every listed step needs an assessment or an explicit evidence gap; steps without a stated expectation are not assessed.`).join('\n'), 6000);
    // Owner-provided completion evidence includes checks that ran before the
    // first model action. They can disprove recalled claims about capabilities.
    const outcomeBudget = Math.floor(3600 / Math.max(1, records.length));
    append('Task completion evidence:\n' + records.map(r => {
      const outcome = typeof r.result === 'string' ? r.result : JSON.stringify(r.result) ?? r.error ?? '(none)';
      const excerpt = outcome.length <= outcomeBudget ? outcome
        : `${outcome.slice(0, outcomeBudget / 2)}\n[... outcome excerpt; read_evidence for full result ...]\n${outcome.slice(-outcomeBudget / 2)}`;
      return `${r.taskId}: ${excerpt}`;
    }).join('\n'), 4200);
    // Index surprises across ALL tasks, including tasks omitted from transcript excerpts.
    const predictions = records.flatMap(r => (r.predictions ?? []).map(p => ({ r, p })));
    predictions.sort((a, b) => Number(b.p.verdict === 'contradicted') - Number(a.p.verdict === 'contradicted'));
    // Every expectation is shown whole while the budget lasts, misses and
    // confident predictions first. Past it, each remaining prediction still
    // gets its own short row (the reviewer judges every one), its expectation
    // kept to a readable floor with the ref that reads it whole.
    const judged = briefing.judgments?.predictions?.byEpisode ?? {};
    const value = (r: TranscriptResponse, p: PredictionRecord): number => {
      const confidence = extrasOf(p).confidence;
      return (looksMissed(p, judged[`${r.taskId}:${p.step}`]) ? 100 + missSurprise(p) * 10 : 0) + (confidence === 'sure' ? 20 : confidence === 'likely' ? 10 : 0);
    };
    const predicted = predictions.filter(({ p }) => isPredicted(p)).map(x => ({ ...x, value: value(x.r, x.p) })).sort((a, b) => b.value - a.value);
    const indexBudget = 14000;
    const perActual = Math.min(600, Math.max(120, Math.floor(indexBudget / Math.max(1, predicted.length)) - 420));
    const indexRows: string[] = [];
    const unlisted: string[] = [];
    let indexUsed = 0, shortUsed = 0;
    for (const { r, p } of predicted) {
      const row = `${r.taskId} step ${p.step}: operation=${p.outcome}, status comparison=${p.verdict ?? 'unresolved'}, agent's reading=${p.selfAssessment?.verdict ?? 'not given'}, confidence=${extrasOf(p).confidence ?? 'not stated'}; expected=${expectText(p)}; actual excerpt=${clipText(typeof p.actual === 'string' ? p.actual : JSON.stringify(p.actual) ?? '(no observation)', perActual)}; ref=${observationRef(r.taskId, p)}`;
      if (indexRows.length && indexUsed + row.length + 1 > indexBudget) {
        // Short rows share what is left of the section; a row that would not
        // fit whole keeps only its step and ref, so no row is ever cut.
        const short = `${r.taskId} step ${p.step}: expected=${clipText(expectText(p), INDEX_EXPECT_FLOOR)}; ref=${observationRef(r.taskId, p)}`;
        const bare = `${r.taskId} step ${p.step}: ref=${observationRef(r.taskId, p)}`;
        const fits = shortUsed + short.length + 1 <= INDEX_SECTION_BUDGET - indexBudget - 200;
        unlisted.push(fits ? short : bare);
        shortUsed += (fits ? short : bare).length + 1;
        continue;
      }
      indexRows.push(row);
      indexUsed += row.length + 1;
    }
    append(`Prediction/feedback index (${predicted.length} predictions, misses and confident ones first; excerpts are not complete evidence, read_evidence ref reads one whole):\n${indexRows.join('\n')}`
      + (unlisted.length ? `\n${unlisted.length} more predictions, in short (read_evidence ref reads each whole):\n${unlisted.join('\n')}` : ''), INDEX_SECTION_BUDGET);
    // Decision-model priors (advise/act) sit beside the index they annotate.
    if (priors) append(priors, 3500);
    const surprises = this.renderSurprises(records, briefing.judgments);
    if (surprises) append(surprises, SURPRISES_BUDGET);
    if (executionRecord) {
      append(`Execution record (ScrumMaster's account of how the goal actually ran, the ore patterns are mined from${executionRecord.length > EXECUTION_RECORD_CAP ? '; read_evidence with key scrum/plan returns it in full' : ''}):\n${executionRecord}`, EXECUTION_RECORD_CAP);
    }
    const kb = await this.getKbId();
    // Recall and the weave match the reviewed work in its own words.
    const focus = briefing.focus?.trim() || task;
    if (kb) {
      append(await this.renderPatternLanguage(kb, focus, this.reviewScope(records), knowledgeRefs), PATTERN_LANGUAGE_BUDGET);
      const trail = planPatternTrail(briefing.plans ?? []);
      const recalled = await this.request<Array<{ id: string; title: string; snippet?: string }>>(request(this.id, kb, 'recall', { query: focus, limit: 6, previews: true, scope: this.reviewScope(records) })).catch(() => []);
      const injected = records.flatMap(r => (r.injectedKnowledge ?? []).map(k => ({ ...k, taskId: r.taskId })));
      // Relevant claims and declared applications precede always-injected
      // profile facts. Legacy snapshots have no source; rank their recalled
      // matches first rather than letting profile order consume the budget.
      const ids = [...new Set([
        ...injected.filter(k => k.source === 'relevant').map(k => k.id),
        ...predictions.flatMap(({ p }) => (p.patterns ?? []).map(p => p.id)),
        ...recalled.map(k => k.id),
        ...injected.filter(k => k.source !== 'profile').map(k => k.id),
        ...injected.map(k => k.id),
      ])].slice(0, 12);
      // One read per entry serves both the applications and reconciliation.
      const applied = [...new Set([...trail.keys(), ...predictions.flatMap(({ p }) => (p.patterns ?? []).map(d => d.id))])].slice(0, 12);
      // The entries predictions rested on (cited or only shown), read for their evidence counters.
      const restedOn = [...new Set(predictions.flatMap(({ p }) => [...(p.basis ?? []).map(b => b.id),
        ...extrasOf(p).basisCandidates.filter(c => c.kind === 'entry').map(c => c.id)]))].slice(0, 12);
      const fetchIds = [...new Set([...ids, ...applied, ...restedOn])];
      const fetched = new Map(await Promise.all(fetchIds.map(async id => [id, await this.request<ShownEntry | null>(request(this.id, kb, 'get', { id })).catch(() => null)] as const)));
      const entries = ids.map(id => fetched.get(id) ?? null);
      const applications = this.renderPatternApplications(trail, records, fetched, briefing.goalId, recurrences, knowledgeRefs, planRecorded);
      if (applications) append(applications, PATTERN_APPLICATIONS_BUDGET);
      const flagged = renderFlagged([...fetched.values()]);
      if (flagged) append(flagged, FLAGGED_BUDGET);
      const competing = await this.competingClaims(kb, focus, this.reviewScope(records));
      for (const { claim, established } of competing) {
        if (claim.knowledgeRef) knowledgeRefs[claim.id] = claim.knowledgeRef;
        if (established.knowledgeRef) knowledgeRefs[established.id] = established.knowledgeRef;
      }
      if (competing.length) append(renderCompeting(competing), COMPETING_BUDGET);
      const shownIds = new Set([...ids, ...competing.flatMap(c => [c.claim.id, c.established.id])]);
      const uncertain = (await this.request<ShownEntry[]>(request(this.id, kb, 'recall', {
        query: focus, order: 'uncertain', limit: UNCERTAIN_LIMIT * 2, scope: this.reviewScope(records), track: false,
      })).catch(() => [] as ShownEntry[])).filter(e => e.type !== 'pattern' && !shownIds.has(e.id)).slice(0, UNCERTAIN_LIMIT);
      for (const e of uncertain) if (e.knowledgeRef) knowledgeRefs[e.id] = e.knowledgeRef;
      if (uncertain.length) append(renderUncertain(uncertain), UNCERTAIN_BUDGET);
      append('Knowledge reconciliation: use explicit parent evidenceRefs such as learning/task/<taskId>, learning/observation/<taskId>:<step>, learning/assessment/<taskId>:<step>. Put shared evidence and evidenceRefs alongside knowledgeUpdates in done.result; archive items inherit this shared context. Effects can update_entry, archive_entry (global only), supersede_entry (replacementId, optional scope), dispute_entry, narrow_entry (scope), confirm_entry, save_entry, save_pattern, update_pattern, or no_change. A single learn action uses {context:{evidence,evidenceRefs,scope},effects:[...]}. Connect interpretation to the affected claim; no_change and uncertainty are valid. Compare historical claims with observed actions and completion evidence. Correct obsolete claims even when the task succeeded and no pattern was applied. Injection does not prove usefulness. Excerpts are bounded; use recall by id before replacing a partially shown entry.', 600);
      const perEntry = Math.floor(8400 / Math.max(1, ids.length));
      for (let i = 0; i < ids.length; i++) {
        const selected = injected.filter(k => k.id === ids[i]);
        const current = entries[i] as { title?: string; type?: string; content?: string; knowledgeRef?: string } | null;
        if (current?.knowledgeRef) knowledgeRefs[ids[i]] = current.knowledgeRef;
        const claimBudget = Math.max(80, Math.floor((perEntry - 220) / 2));
        append(JSON.stringify({ id: ids[i], title: current?.title ?? selected[0]?.title,
          injectedIn: selected.map(k => k.taskId), selectedRefs: selected.map(k => k.knowledgeRef ?? null), knowledgeRef: current?.knowledgeRef,
          shownClaim: selected[0]?.content?.slice(0, claimBudget) ?? '(legacy snapshot: claim text not captured)',
          currentClaim: current?.content?.slice(0, claimBudget) ?? '(unavailable)', claimLength: current?.content?.length, excerpt: (current?.content?.length ?? 0) > claimBudget, type: current?.type,
          ...((current as ShownEntry | null)?.evidence ? { evidence: evidenceLine((current as ShownEntry).evidence!) } : {}),
        }), perEntry);
      }
    }
    // After the evidence index and existing model, spend the remainder on execution context.
    append(material, remaining);
    return pieces.join('\n\n');
  }

  /**
   * The pattern language as it bears on the reviewed work: the patterns the
   * weave selects for it (links followed one hop), the link names no pattern
   * holds yet, the candidate-pattern lessons that match it, and the matching
   * knowledge that more than one goal has met. A candidate this work repeats
   * is the recurrence that promotes it, and knowledge met in goal after goal
   * is an instance of a recurring problem, so both sit beside the patterns
   * rather than waiting on a recall of their own. A workspace whose language
   * is still empty grows its first patterns from them.
   */
  private async renderPatternLanguage(kb: AbjectId, focus: string, scope: string | undefined, knowledgeRefs: Record<string, string>): Promise<string> {
    type Shown = { id: string; title: string; type?: string; tags?: string[]; content?: string; snippet?: string; via?: string; knowledgeRef?: string;
      linkedFrom?: string[]; counterexamples?: Array<{ verdict: string; evidence: string }>;
      pattern?: { context?: string; therefore?: string; evidence?: string; links?: string[] }; learning?: { goals?: number } };
    const [woven, recalled, recurring] = await Promise.all([
      this.request<{ patterns?: Shown[]; dangling?: string[]; broken?: Array<{ name: string; archivedId: string }> }>(
        request(this.id, kb, 'weave', { query: focus, limit: WOVEN_PATTERN_LIMIT, hops: 1, scope }), 10000).catch(() => null),
      this.request<Shown[]>(
        request(this.id, kb, 'recall', { query: focus, tags: ['candidate-pattern'], limit: CANDIDATE_LESSON_LIMIT, previews: true, scope }), 10000).catch(() => []),
      this.request<Shown[]>(
        request(this.id, kb, 'recall', { query: focus, minGoals: 2, limit: RECURRING_KNOWLEDGE_LIMIT * 2, previews: true, scope }), 10000).catch(() => []),
    ]);
    const patterns = (woven?.patterns ?? []).filter(p => p?.id);
    const candidates = (Array.isArray(recalled) ? recalled : []).filter(c => c?.id && c.type !== 'pattern' && c.tags?.includes('candidate-pattern'));
    const instances = (Array.isArray(recurring) ? recurring : [])
      .filter(e => e?.id && e.type !== 'pattern' && !e.tags?.includes('candidate-pattern') && !e.tags?.includes('profile') && (e.learning?.goals ?? 0) >= 2)
      .slice(0, RECURRING_KNOWLEDGE_LIMIT);
    // Shown versions are the ones an update or archive in this review binds to.
    for (const e of [...patterns, ...candidates, ...instances]) if (e.knowledgeRef && !knowledgeRefs[e.id]) knowledgeRefs[e.id] = e.knowledgeRef;

    const perPattern = Math.max(300, Math.floor(PATTERN_LANGUAGE_BUDGET * 0.6 / Math.max(1, patterns.length)) - 120);
    const perCandidate = Math.max(160, Math.floor(PATTERN_LANGUAGE_BUDGET * 0.25 / Math.max(1, candidates.length + instances.length)) - 120);
    const describe = (p: Shown): string => {
      const s = p.pattern;
      const signals = `${p.linkedFrom?.length ? ` Linked from: ${p.linkedFrom.join(', ')}.` : ''}`
        + `${p.counterexamples?.length ? ` Recent counterexamples: ${p.counterexamples.map(c => `${c.verdict}: ${clipText(c.evidence, 140)}`).join(' | ')}` : ''}`;
      if (!s?.context) return clipText((p.content ?? p.snippet ?? '').replace(/\s+/g, ' '), perPattern) + signals;
      const body = `Context: ${s.context} Therefore: ${s.therefore ?? ''} Evidence: ${s.evidence ?? ''}`.replace(/\s+/g, ' ');
      return `${clipText(body, perPattern)}${s.links?.length ? ` Links: ${s.links.join(', ')}` : ''}${signals}`;
    };
    const lines = ['Pattern language for this work (woven on the work\'s own description; a listed pattern is recorded knowledge, and only the episodes show whether it was applied):'];
    lines.push(patterns.length
      ? patterns.map(p => `- ${p.title} [id=${p.id}; ${p.via ?? 'matched'}]\n  ${describe(p)}`).join('\n')
      : '- No written pattern matches this work yet.');
    if (woven?.dangling?.length) lines.push(`Unwritten patterns (named by links, no entry yet): ${woven.dangling.slice(0, 12).join(', ')}`);
    if (woven?.broken?.length) lines.push(`Broken links (they name an archived pattern; retarget them with update_pattern, or restore the pattern if it still holds): ${woven.broken.slice(0, 8).map(b => `${b.name} (archived ${b.archivedId})`).join(', ')}`);
    lines.push(candidates.length
      ? `Candidate-pattern lessons matching this work (each a shape seen once before):\n${candidates.map(c => `- ${c.title} [id=${c.id}]: ${clipText((c.snippet ?? c.content ?? '').replace(/\s+/g, ' '), perCandidate)}`).join('\n')}`
      : 'No candidate-pattern lessons match this work yet.');
    if (instances.length) {
      lines.push(`Knowledge matching this work that more than one goal has met (each an instance of something that recurs; a pattern names the problem behind its instances):\n${instances.map(e => `- ${e.title} [id=${e.id}; met in ${e.learning?.goals} goals]: ${clipText((e.snippet ?? e.content ?? '').replace(/\s+/g, ' '), perCandidate)}`).join('\n')}`);
    }
    lines.push('Weigh this work against the language (step 4 of How to review): update_pattern a pattern whose context it shared; promote a candidate it repeats with save_pattern, then archive_entry the candidate; when this work meets again a problem that knowledge above records from other goals, write the pattern for that problem with save_pattern, or update_pattern the pattern that already names it; write an unwritten pattern whose territory it covers; tag a new lesson whose shape could govern other goals \'candidate-pattern\'. These ride in done.result.knowledgeUpdates like any correction.');
    return lines.join('\n');
  }

  /**
   * Predictions that missed, with what they rested on. A miss means a belief
   * was wrong: the model's own prior, an entry or pattern it cited, the link
   * that led to a pattern, an assumption about what the person wanted, or a
   * world that changed under it. Shown with the agent's own reading, given
   * while the whole result was in view, the confidence it was stated with,
   * and the blame verdict as advice. The most surprising misses lead (a sure
   * miss before a guess), every expectation is shown whole, and the budget
   * is kept by listing fewer rows, never by cutting one. Guesses that held
   * are named after them: that is where confidence should rise.
   */
  private renderSurprises(records: TranscriptResponse[], judgments?: ReviewJudgments, budget = SURPRISES_BUDGET): string {
    const misses: Array<{ bits: number; key: string; row: string }> = [];
    const risen: string[] = [];
    for (const r of records) {
      const shown = new Map((r.injectedKnowledge ?? []).map(k => [k.id, k.title]));
      // The beliefs in this task's prompt, with ids, so a miss can be blamed
      // on the entry or pattern it rested on even when the agent named none.
      const shownBeliefs = (r.injectedKnowledge ?? []).filter(k => k.source !== 'profile').slice(0, 8)
        .map(k => `${clipText(k.title, 60)} [id=${k.id}${k.source ? `, ${k.source}` : ''}]`);
      const fault = parseRuntimeFault(r.error);
      for (const p of r.predictions ?? []) {
        if (!isPredicted(p)) continue;
        const key = `${r.taskId}:${p.step}`;
        const judged = judgments?.predictions?.byEpisode[key];
        const reading = p.selfAssessment?.verdict;
        const { confidence, basisCandidates } = extrasOf(p);
        const missed = looksMissed(p, judged);
        if (!missed && reading !== 'unclear') {
          const held = reading === 'held' || (judged?.choice === 'supported' && judged.p >= 0.5);
          if (held && confidence === 'guess') risen.push(`${r.taskId} step ${p.step} ("${expectText(p)}")`);
          continue;
        }
        // A miss costs bits by its stated confidence; an unclear reading alone is no miss yet.
        const bits = missed ? missSurprise(p) : 0;
        const basis = (p.basis ?? []).map(b => `${shown.get(b.id) ?? b.id} [id=${b.id}]${b.why ? ` ("${clipText(b.why, 100)}")` : ''}`);
        const patterns = (p.patterns ?? []).map(d => `${shown.get(d.id) ?? d.id} [id=${d.id}]`);
        const candidates = basisCandidates.map(c => `${shown.get(c.id) ?? c.id} [id=${c.id}, ${c.kind}]`);
        const actual = typeof p.actual === 'string' ? p.actual : JSON.stringify(p.actual) ?? '(no observation)';
        const blame = judgments?.blame?.byEpisode[key];
        misses.push({ bits, key, row: `- ${r.taskId} step ${p.step} (${r.agentName}), confidence ${confidence ?? 'not stated'}${missed ? `, surprise ${bits.toFixed(1)} bits` : ''}: expected "${expectText(p)}"; actual ${clipText(actual, 240)}; full result: read_evidence ref=${observationRef(r.taskId, p)}`
          + `\n  agent's reading: ${reading ?? 'not given'}${p.selfAssessment?.learned ? `; learned: "${clipText(p.selfAssessment.learned, 200)}"` : ''}`
          + `${p.verdict === 'contradicted' ? '; operation status contradicted' : ''}${p.decisionVerdict?.verdict === 'contradicted' ? `; decision model: contradicted (p=${fmtP(p.decisionVerdict.confidence)})` : ''}`
          + `\n  rested on: ${basis.length ? basis.join(', ') : 'nothing cited'}${patterns.length ? `; patterns: ${patterns.join(', ')}` : ''}`
          + `${candidates.length ? `\n  shown and closest to the expectation, not cited: ${candidates.join(', ')}` : ''}`
          + `${shownBeliefs.length ? `\n  beliefs in its prompt: ${shownBeliefs.join('; ')}` : ''}`
          + `${blame ? `\n  blame advice (decision model${blame.emulated ? ', emulated' : ''}, p=${fmtP(blame.p)}): ${blame.label}` : ''}`
          + `${fault ? `\n  the runtime ended this task (${fault.code}): attribute to runtime` : ''}` });
      }
    }
    if (!misses.length && !risen.length) return '';
    misses.sort((a, b) => b.bits - a.bits);
    const header = `Surprises (${misses.length}): predictions that missed or that the agent could not call, the most surprising first (a miss stated as sure costs about 4.3 bits, a missed guess 1 bit). `
      + `For each, name in assess_prediction's attribution which belief failed (prior, entry, pattern, link, world, assumption with the goal's assumption id such as A2, or runtime when the system itself ended the task; unassigned only when no reading can tell) and act on it: `
      + `an entry it rested on gets corrected or narrowed, a pattern gets the counterexample, a wrong prior becomes a lesson stating what holds, a failed assumption becomes a preference or an assumption lesson, and a runtime fault leaves the world model as it is. `
      + `When an excerpt is cut where the comparison matters, read_evidence with the row's ref returns the whole recorded result: judge from it.`;
    const tail = risen.length
      ? `\nHeld although stated as a guess (${risen.length}; where confidence should rise: a lesson stating what holds, or a confirmed entry, lets the next prediction here be surer): ${risen.slice(0, 6).join('; ')}${risen.length > 6 ? `; and ${risen.length - 6} more` : ''}`
      : '';
    const rows: string[] = [];
    const omitted: string[] = [];
    let used = header.length + tail.length + 200;
    for (const m of misses) {
      if (rows.length && used + m.row.length + 1 > budget) { omitted.push(m.key); continue; }
      rows.push(m.row);
      used += m.row.length + 1;
    }
    const more = omitted.length ? `\n${omitted.length} more, smaller surprises (read each with read_evidence ref <taskId>:step:<n>): ${omitted.slice(0, 24).join(', ')}` : '';
    return `${header}\n${rows.join('\n')}${more}${tail}`;
  }

  /**
   * The person's side of the goal, at the top of the dossier: their
   * reactions in their own words, and the assumptions the goal stated about
   * them with how each was settled.
   */
  private renderPerson(person?: PersonEvidence): string {
    if (!person || (!person.reactions.length && !person.assumptions.length)) return '';
    const when = (at?: number) => typeof at === 'number' && Number.isFinite(at) ? new Date(at).toISOString().slice(0, 16).replace('T', ' ') : 'time unknown';
    const parts: string[] = [];
    if (person.reactions.length) {
      parts.push(`The person's reactions (the most valuable surprise of a goal: their word on the result outranks every other reading):\n${person.reactions.map(r =>
        `- ${r.kind}, ${r.source === 'interjection' ? 'while the goal ran' : 'after the result'}, ${when(r.at)}: "${clipText(r.text, 600)}"${r.wanted ? `; what they wanted: "${clipText(r.wanted, 300)}"` : ''}`).join('\n')}`);
    }
    if (person.assumptions.length) {
      parts.push(`Assumptions the goal stated (about what the person wants and the situation; corrected or missed ones are surprises to attribute with source "assumption" and the id):\n${person.assumptions.map(a =>
        `- ${a.id} [${a.about}; ${a.confidence}; ${a.costIfWrong} if wrong] ${a.status}: "${clipText(a.claim, 300)}"${a.answer ? `; answer: "${clipText(a.answer, 300)}"` : ''}${a.wanted ? `; wanted: "${clipText(a.wanted, 300)}"` : ''}${a.basis?.length ? `; rested on: ${a.basis.join(', ')}` : ''}`).join('\n')}`);
    }
    return parts.join('\n');
  }

  /**
   * The patterns this goal used and the evidence for each: the plan's course
   * with them (declared, kept, dropped and why), the tasks they governed and
   * what the predictions in those tasks did, the agents that applied them
   * themselves, and the links among the patterns used together. Candidate
   * lessons the plan applied are recurrences, ready for promotion.
   */
  private renderPatternApplications(trail: Map<string, PlanPatternUse>, records: TranscriptResponse[], fetched: Map<string, ShownEntry | null>,
    goalId: string | undefined, recurrences: NonNullable<ReviewTaskExtra['recurrences']>, knowledgeRefs: Record<string, string>,
    planRecorded: string[] = []): string {
    const agentUses = new Map<string, Array<{ taskId: string; agent: string; steps: number[]; why: string }>>();
    for (const r of records) for (const p of r.predictions ?? []) for (const d of p.patterns ?? []) {
      const list = agentUses.get(d.id) ?? [];
      let use = list.find(u => u.taskId === r.taskId);
      if (!use) { use = { taskId: r.taskId, agent: r.agentName, steps: [], why: d.why ?? '' }; list.push(use); }
      use.steps.push(p.step);
      agentUses.set(d.id, list);
    }
    const ids = [...new Set([...trail.keys(), ...agentUses.keys()])];
    if (!ids.length) return '';
    const lines: string[] = [];
    const candidates: string[] = [];
    const used: Array<{ id: string; title: string; links: string[]; names: string[] }> = [];
    for (const id of ids) {
      const entry = fetched.get(id);
      if (entry && entry.type !== 'pattern') {
        if (entry.tags?.includes('candidate-pattern') && trail.has(id)) {
          candidates.push(`- ${entry.title} [id=${id}]`);
          if (!recurrences.some(r => r.candidateId === id)) recurrences.push({ seen: "the goal's plan applied it", candidateId: id, candidateTitle: entry.title });
          if (entry.knowledgeRef && !knowledgeRefs[id]) knowledgeRefs[id] = entry.knowledgeRef;
        }
        continue;
      }
      const title = entry?.title ?? id;
      const pattern = entry?.pattern;
      used.push({ id, title, links: pattern?.links ?? [], names: [title, ...(pattern?.aliases ?? '').split(/[,;\n]/)].map(n => linkKey(n)).filter(Boolean) });
      if (entry?.knowledgeRef && !knowledgeRefs[id]) knowledgeRefs[id] = entry.knowledgeRef;
      const out = [`- ${title} [id=${id}]`];
      const plan = trail.get(id);
      let governed = records;
      if (plan) {
        const course = plan.declared.map(d => `r${d.revision} ${d.wholePlan ? 'plan-wide' : `tasks ${d.tasks.map(t => t.name ?? clipText(t.description ?? '?', 40)).join(', ')}`}${d.why ? ` ("${clipText(d.why, 120)}")` : ''}`);
        const drops = plan.dropped.map(x => `dropped at r${x.revision}${x.change || x.reason ? `: ${clipText(x.change ?? x.reason ?? '', 160)}` : ''}`);
        out.push(`  plan: declared ${course.join('; ')}${drops.length ? `; ${drops.join('; ')}` : ''}`);
        if (!plan.declared.some(d => d.wholePlan)) {
          const descriptions = new Set(plan.declared.flatMap(d => d.tasks.map(t => t.description)).filter(Boolean));
          governed = records.filter(r => descriptions.has(r.task));
        }
      }
      const expected = pattern?.resultingContext?.trim() || pattern?.therefore?.trim();
      if (expected) out.push(`  following it should bring about: ${clipText(expected, 280)}`);
      for (const u of agentUses.get(id) ?? []) out.push(`  applied by ${u.agent} in ${u.taskId} at steps ${u.steps.join(', ')}${u.why ? ` ("${clipText(u.why, 120)}")` : ''}`);
      if (!plan) governed = records.filter(r => (agentUses.get(id) ?? []).some(u => u.taskId === r.taskId));
      const tally = { held: 0, missed: 0, unclear: 0, unread: 0 };
      const misses: string[] = [];
      for (const r of governed) for (const p of r.predictions ?? []) {
        if (!isPredicted(p)) continue;
        const reading = p.selfAssessment?.verdict ?? (p.verdict === 'contradicted' ? 'missed' : undefined);
        if (reading === 'held') tally.held++;
        else if (reading === 'missed') { tally.missed++; if (misses.length < 2) misses.push(`${r.taskId} step ${p.step}: expected "${expectText(p)}"${p.selfAssessment?.learned ? `; learned "${clipText(p.selfAssessment.learned, 100)}"` : ''}`); }
        else if (reading === 'unclear') tally.unclear++;
        else tally.unread++;
      }
      if (governed.length) out.push(`  predictions in the tasks it governed: ${tally.held} held, ${tally.missed} missed, ${tally.unclear} unclear, ${tally.unread} not read by the agent${misses.length ? `; misses: ${misses.join(' | ')}` : ''}`);
      const recorded = (pattern?.learning?.applications ?? []).filter(a => (goalId && a.id === `${goalId}:${id}`) || records.some(r => a.id.startsWith(`${r.taskId}:`)));
      if (goalId && recorded.some(a => a.id === `${goalId}:${id}`)) planRecorded.push(id);
      out.push(`  recorded applications: ${recorded.length ? recorded.map(a => `${a.id === `${goalId}:${id}` ? 'plan' : a.id.split(':')[0]} (${a.verdict})`).join(', ') : 'none captured'}`);
      lines.push(out.join('\n'));
    }
    if (used.length > 1) {
      const pairs: string[] = [];
      for (let i = 0; i < used.length; i++) for (let j = i + 1; j < used.length; j++) {
        const [a, b] = [used[i], used[j]];
        const ab = a.links.some(l => b.names.includes(linkKey(l))), ba = b.links.some(l => a.names.includes(linkKey(l)));
        pairs.push(`${a.title} ${ab && ba ? '<->' : ab ? '->' : ba ? '<-' : '+'} ${b.title}${ab || ba ? '' : ' (no link)'}`);
      }
      lines.push(`Used together in this goal: ${pairs.slice(0, 12).join('; ')}. Patterns used together that both helped are evidence for a link between them (update_pattern addLinks, and the first one's Resulting context); a link whose second pattern did not fit after the first is evidence against it.`);
    }
    if (candidates.length) lines.push(`Candidate lessons this goal's plan applied (a candidate used again is ready for the pattern language: promote it with save_pattern and archive the candidate):\n${candidates.join('\n')}`);
    if (!lines.length) return '';
    return `Pattern applications in this goal (judge each in done.result.applications with helpful, no_effect, harmful or inconclusive; give taskId for an agent's own use and leave it out for the plan's):\n${lines.join('\n')}`;
  }

  private reviewScope(records: TranscriptResponse[]): string | undefined {
    const scopes = [...new Set(records.flatMap(r => r.knowledgeScopes ?? (r.knowledgeScope ? [r.knowledgeScope] : [])))];
    return scopes.length === 1 ? scopes[0] : undefined;
  }

  /**
   * @param opts.reaction The person's reaction asked for this review; its ack says so.
   * @param opts.settlesReview The goal's routine review is pending too; it is acknowledged as well.
   * @param opts.priorAssessments Assessments an earlier review recorded: they stand, and are
   *   neither asked for again nor confirmed or observed a second time.
   */
  private async launchReview(task: string, material: string, reviewedTaskIds: string[], goalId?: string, records: TranscriptResponse[] = [],
    decisions: { worth?: WorthVerdict; judgments?: ReviewJudgments } = {}, briefing: ReviewBriefing = {},
    opts: { reaction?: boolean; settlesReview?: boolean; priorAssessments?: Record<string, { verdict: string; explanation?: string }> } = {}): Promise<void> {
    const taskId = `review-${goalId ?? 'standalone'}-${Date.now()}`;
    this.inFlight = { ticketId: taskId, startedAt: Date.now() };
    const knowledgeScope = this.reviewScope(records);
    const prior = opts.priorAssessments ?? {};
    this.taskExtras.set(taskId, { kind: 'review', reviewedTaskIds, goalId, records, fullMaterial: material, knowledgeScope,
      ...(decisions.judgments ? { judgments: decisions.judgments } : {}),
      ...(briefing.person ? { person: briefing.person } : {}),
      ...(opts.reaction ? { reaction: true } : {}),
      ...(opts.settlesReview ? { settlesReview: true } : {}),
      ...(Object.keys(prior).length ? { assessments: { ...prior }, previouslyAssessed: Object.keys(prior) } : {}),
      planPatternIds: [...planPatternTrail(briefing.plans ?? []).keys()],
      ...(briefing.outcome ? { goalOutcome: briefing.outcome } : {}),
      evidenceTaskIds: briefing.evidenceTaskIds ?? [] });
    const refs: Record<string, string> = {};
    const recurrences: NonNullable<ReviewTaskExtra['recurrences']> = [];
    const planRecorded: string[] = [];
    const dossier = await this.buildLearningDossier(task, material, records, refs, this.renderPriors(decisions.worth, decisions.judgments), { ...briefing, goalId, judgments: decisions.judgments }, recurrences, planRecorded);
    this.taskExtras.get(taskId)!.knowledgeRefs = refs;
    if (await this.getKbId()) this.taskExtras.get(taskId)!.planApplicationsRecorded = planRecorded;
    if (recurrences.length) (this.taskExtras.get(taskId)!.recurrences ??= []).push(...recurrences);
    try {
      const { ticketId } = await this.request<{ ticketId: string }>(
        request(this.id, this.agentAbjectId!, 'startTask', {
          taskId, task,
          systemPrompt: this.reviewSystemPrompt(),
          initialMessages: [{ role: 'user', content: dossier }],
          config: { maxSteps: 8, timeout: 180000, budgetGoalId: goalId, knowledgeScope },
        }),
        15000,
      );
      this.reviewsToday++;
      void this.saveDaily();
      log.info(`Review started: "${task.slice(0, 80)}" over ${reviewedTaskIds.length} task(s) (${this.reviewsToday} today, $${this.budget.spentUsd.toFixed(2)} of $${this.budget.limitUsd.toFixed(2)} spent)`);
    } catch (err) {
      this.inFlight = undefined; this.taskExtras.delete(taskId);
      log.warn(`launchReview failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Open competing claims, those matching the reviewed work first, each with
   * the established entry it challenges (skipped when that entry is gone or
   * retired: the challenge settled itself). Reads leave no access trace.
   */
  private async competingClaims(kb: AbjectId, focus: string | undefined, scope?: string): Promise<Array<{ claim: ShownEntry; established: ShownEntry }>> {
    const read = (payload: Record<string, unknown>) => this.request<ShownEntry[]>(request(this.id, kb, 'recall', {
      tags: [COMPETING_TAG], limit: COMPETING_LIMIT * 2, track: false, ...(scope ? { scope } : {}), ...payload,
    })).catch(() => [] as ShownEntry[]);
    const [matching, recent] = await Promise.all([focus ? read({ query: focus }) : Promise.resolve([] as ShownEntry[]), read({})]);
    const claims = [...new Map([...matching, ...recent].filter(e => e.competesWith).map(e => [e.id, e])).values()];
    const pairs: Array<{ claim: ShownEntry; established: ShownEntry }> = [];
    for (const claim of claims) {
      if (pairs.length >= COMPETING_LIMIT) break;
      const established = await this.request<(ShownEntry & { archived?: boolean }) | null>(
        request(this.id, kb, 'get', { id: claim.competesWith, track: false })).catch(() => null);
      if (established && !established.archived) pairs.push({ claim, established });
    }
    return pairs;
  }

  private async startCuration(): Promise<boolean> {
    type Entry = { id: string; title: string; type: string; tags: string[]; origin: string; usefulCount: number; archived: boolean; content: string;
      learning?: { goals?: number };
      pattern?: { links?: string[]; aliases?: string; learning?: { applications?: Array<{ verdict: string; goalId?: string }> } } };
    const [all, patterns] = await Promise.all([
      this.request<Entry[]>(request(this.id, this.knowledgeBaseId!, 'list', { limit: 200 }), 10000).catch(() => [] as Entry[]),
      this.request<Entry[]>(request(this.id, this.knowledgeBaseId!, 'list', { type: 'pattern', limit: 200, includeArchived: true }), 10000).catch(() => [] as Entry[]),
    ]);
    // The language as a graph: each pattern's record, its links (unwritten
    // or pointing at an archived pattern), what links to it, and islands.
    const names = (e: Entry) => [e.title, ...(e.pattern?.aliases ?? '').split(/[,;\n]/)].map(linkKey).filter(Boolean);
    const resolve = (name: string, archived: boolean) => patterns.find(e => e.archived === archived && names(e).includes(linkKey(name)));
    const inbound = new Map<string, string[]>();
    for (const e of patterns) if (!e.archived) for (const l of e.pattern?.links ?? []) {
      const target = resolve(l, false);
      if (target && target.id !== e.id) inbound.set(target.id, [...(inbound.get(target.id) ?? []), e.title]);
    }
    const language = (e: Entry): string => {
      if (e.type !== 'pattern') return '';
      const goals = (verdict: string) => new Set((e.pattern?.learning?.applications ?? []).filter(a => a.verdict === verdict).map(a => a.goalId)).size;
      const links = (e.pattern?.links ?? []).map(l => resolve(l, false) ? l : resolve(l, true) ? `${l} (broken: archived)` : `${l} (unwritten)`);
      const from = inbound.get(e.id) ?? [];
      return `\n  language: record helpful ${goals('helpful')}, no effect ${goals('no_effect')}, harmful ${goals('harmful')} goals; links -> ${links.join(', ') || 'none'}; linked from: ${from.join(', ') || 'none'}${!links.length && !from.length ? '; ISLAND' : ''}`;
    };

    const curatable = all.filter(e => (e.origin === 'agent' || e.origin === 'reviewer') && !e.archived);
    if (curatable.length === 0) return false;

    // What agents lean on hardest with the least evidence behind it ranks
    // the store for attention, ahead of the recency the list comes in.
    const kb = this.knowledgeBaseId!;
    const [uncertain, competing] = await Promise.all([
      this.request<ShownEntry[]>(request(this.id, kb, 'recall', { order: 'uncertain', limit: 12, track: false }), 10000).catch(() => [] as ShownEntry[]),
      this.competingClaims(kb, undefined),
    ]);
    const listing = curatable
      .map(e => `- ${e.id} [${e.type}] useful:${e.usefulCount}${e.type !== 'pattern' && (e.learning?.goals ?? 0) >= 2 ? ` met in ${e.learning!.goals} goals` : ''} tags:${e.tags.join(',') || '-'}\n  ${e.title}: ${e.content.slice(0, 220)}${language(e)}`)
      .join('\n');
    const attention = [
      uncertain.length ? `## Relied on most, tested least\nThe entries agents read most with the least evidence behind them. A curation pass has no task record to test them against: sharpen the vague ones, merge the overlapping ones, and leave their truth to the reviews that can check it.\n${uncertain.map(e => `- ${e.id} read ${e.accessCount ?? 0}x, ${e.evidence ? evidenceLine(e.evidence) : 'untested'}: ${clipText(e.title, 100)}`).join('\n')}` : '',
      competing.length ? `## Competing claims\nEach challenger was written under the title of established knowledge and kept beside it. Without a task record to weigh them, archive a challenger that is plainly wrong or only restates the established entry, and leave the rest for a goal review.\n${competing.map(({ claim, established }) => `- established ${established.id} vs challenger ${claim.id}: ${clipText(established.title, 100)}`).join('\n')}` : '',
    ].filter(Boolean).join('\n\n');

    try {
      const { ticketId } = await this.request<{ ticketId: string }>(
        request(this.id, this.agentAbjectId!, 'startTask', {
          task: 'Curate the knowledge store: merge near-duplicates and archive stale entries.',
          systemPrompt: this.curationSystemPrompt(),
          initialMessages: [{ role: 'user', content: `## Curatable entries (agent/reviewer-authored, active)\n${listing}${attention ? `\n\n${attention}` : ''}` }],
          config: { maxSteps: 14, timeout: 300000 },
        }),
        15000,
      );
      this.inFlight = { ticketId, startedAt: Date.now() };
      this.taskExtras.set(ticketId, { kind: 'curation' });
      log.info(`Curation pass started over ${curatable.length} entries`);
      return true;
    } catch (err) {
      log.warn(`startCuration failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // Actions
  // ═══════════════════════════════════════════════════════════════════

  private async handleAct(taskId: string, action: AgentAction, internal: { origin?: 'agreement' } = {}): Promise<{ success: boolean; data?: unknown; error?: string }> {
    const extra = this.taskExtras.get(taskId) ?? { kind: 'review' as const };
    this.taskExtras.set(taskId, extra);

    if (!['assess_prediction', 'read_evidence'].includes(action.action) && !(await this.getKbId())) {
      return { success: false, error: 'KnowledgeBase not available' };
    }
    if (extra.cancelled) return { success: false, error: 'Review cancelled' };

    try {
      if (['record_pattern_application', 'update_pattern', 'mark_useful'].includes(action.action)) await this.requireLearningProtocol();
      let result: string;
      switch (action.action) {
        case 'assess_prediction': {
          if (!extra.goalId || !this.goalManagerId) throw new Error('A goal review is required to record an assessment');
          if (!extra.records?.some(r => r.taskId === action.taskId && r.predictions?.some(p => p.step === action.step))) throw new Error('Assessment is outside this review evidence');
          // A miss always names the belief that failed: the reviewer's own
          // attribution, else the blame verdict, else `unassigned`.
          const attribution = attributionOf(action.attribution)
            ?? (action.verdict === 'contradicted' ? this.blameFor(extra, `${action.taskId}:${action.step}`) : undefined);
          const decision = await this.request<{ success: boolean; error?: string; assessment?: { verdict: string; explanation?: string } }>(request(this.id, this.goalManagerId, 'recordPredictionAssessment', {
            goalId: extra.goalId, taskId: action.taskId, step: action.step, verdict: action.verdict, explanation: action.explanation, expectedRevision: action.expectedRevision, evidenceRefs: action.evidenceRefs,
            ...(attribution ? { attribution } : {}),
            ...(internal.origin ? { origin: internal.origin } : {}),
          }), 5000);
          if (!decision.success) throw new Error(decision.error ?? 'Assessment rejected');
          if (decision.assessment) (extra.assessments ??= {})[`${action.taskId}:${action.step}`] = decision.assessment;
          result = JSON.stringify(decision);
          break;
        }
        case 'read_evidence': {
          let text = extra.fullMaterial ?? '';
          if (typeof action.ref === 'string' && action.ref.trim()) {
            // One observation's whole recorded result, however long: a cut
            // excerpt is a reason to read it, never to leave a verdict open.
            text = await this.readObservation(extra, action.ref.trim());
          } else if (action.context === true) {
            // Reviews have a budgetGoalId, not an active execution goal. Keep
            // context reads scoped here; GoalManager owns reference validation.
            if (!extra.goalId || !this.goalManagerId) throw new Error('This review has no goal context');
            if (action.taskId !== undefined || action.step !== undefined) throw new Error('Read context and task evidence separately');
            text = JSON.stringify(await this.request(request(this.id, this.goalManagerId, 'readGoalContext', {
              goalId: extra.goalId, messageId: action.messageId, sourceGoalId: action.sourceGoalId, key: action.key,
            }))) ?? 'null';
          } else if (typeof action.key === 'string') {
            if (!extra.goalId || !this.goalManagerId || !(action.key === 'learning/plans' || action.key === 'learning/reviewOutcome' || action.key === 'scrum/plan' || action.key === 'goal/assumptions' || action.key.startsWith('learning/observation/') || action.key.startsWith('learning/assessment/') || action.key.startsWith('learning/reaction/') || action.key.startsWith('verification/'))) throw new Error('Key is outside the review learning evidence; readable keys are learning/plans, learning/reviewOutcome, scrum/plan, goal/assumptions, learning/observation/*, learning/assessment/*, learning/reaction/* and verification/*');
            text = JSON.stringify(await this.request(request(this.id, this.goalManagerId, 'readGoalData', { goalId: extra.goalId, key: action.key }))) ?? 'null';
          }
          // A named key or ref is the more specific request; a taskId beside it only repeats which task.
          if (typeof action.taskId === 'string' && typeof action.key !== 'string' && typeof action.ref !== 'string') {
            const record = extra.records?.find(r => r.taskId === action.taskId);
            if (!record) {
              const held = extra.records?.map(r => r.taskId) ?? [];
              throw new Error(held.length > 0
                ? `Task ${action.taskId} is outside this ${extra.kind === 'repair' ? 'repair' : 'review'}'s evidence; it holds transcripts for ${held.join(', ')}`
                : `This ${extra.kind === 'repair' ? 'repair' : 'review'} holds no task transcripts; judge from the evidence already in your messages (read_evidence without taskId reads all of it)`);
            }
            if (typeof action.step === 'number') {
              const prediction = record.predictions?.find(p => p.step === action.step);
              let observed: unknown;
              if (extra.goalId && this.goalManagerId) observed = await this.request(request(this.id, this.goalManagerId, 'readGoalData', {
                goalId: extra.goalId, key: `learning/observation/${record.taskId}:${action.step}`,
              }));
              text = JSON.stringify({ prediction, observed: observed ?? null });
            } else text = JSON.stringify(record);
          }
          const offset = Math.max(0, Number(action.offset) || 0), length = Math.max(1, Math.min(30000, Number(action.length) || 16000));
          result = `${text.slice(offset, offset + length)}\n[${offset}..${Math.min(offset + length, text.length)} of ${text.length}; continue with read_evidence offset/length]`;
          break;
        }
        case 'recall_knowledge': {
          const query = action.query as string;
          if (!query) return { success: false, error: 'recall_knowledge requires "query"' };
          const hits = await this.request<Array<{ id: string; title: string; type: string; snippet: string }>>(
            request(this.id, this.knowledgeBaseId!, 'recall', { query, limit: 6, previews: true, scope: extra.knowledgeScope }),
            10000,
          );
          result = hits.length > 0
            ? hits.map(h => `- ${h.id} [${h.type}] ${h.title}: ${h.snippet}`).join('\n')
            : 'No existing entries match.';
          break;
        }

        // Named save_entry, not `remember`: the OTA runtime intercepts a
        // bare `remember` action before it ever reaches this handler and
        // saves WITHOUT the reviewer origin, so a colliding verb name here
        // would silently mislabel every reviewer entry as agent-authored.
        case 'save_entry': {
          const title = action.title as string;
          const content = action.content as string;
          if (!title || !content) return { success: false, error: 'save_entry requires "title" and "content"' };
          const res = await this.request<{ id: string }>(
            request(this.id, this.knowledgeBaseId!, 'remember', {
              title, content,
              type: (action.type as string) ?? 'learned',
              tags: (action.tags as string[]) ?? [],
              origin: 'reviewer',
            }),
            10000,
          );
          if (!res?.id) throw new Error('KnowledgeBase did not acknowledge the saved entry');
          result = `Saved "${title}" (${res.id})`;
          break;
        }

        case 'update_entry': {
          const id = action.id as string;
          if (!id) return { success: false, error: 'update_entry requires "id"' };
          const guard = await this.guardCuratable(id, 'update');
          if (guard) return { success: false, error: guard };
          if (extra.cancelled) return { success: false, error: 'Review cancelled' };
          const res = await this.request<{ success: boolean; error?: string }>(
            request(this.id, this.knowledgeBaseId!, 'update', {
              id,
              content: action.content as string | undefined,
              title: action.title as string | undefined,
              tags: action.tags as string[] | undefined,
            }),
            10000,
          );
          if (!res.success) return { success: false, error: res.error ?? 'update failed' };
          result = `Updated ${id}`;
          break;
        }

        case 'forget_entry': {
          const id = action.id as string;
          if (!id) return { success: false, error: 'forget_entry requires "id"' };
          const guard = await this.guardCuratable(id, 'forget');
          if (guard) return { success: false, error: guard };
          if (extra.cancelled) return { success: false, error: 'Review cancelled' };
          const decision = await this.request<{ success: boolean; archived?: boolean; deleted?: boolean; error?: string }>(request(this.id, this.knowledgeBaseId!, 'forget', { id }), 10000);
          if (!decision?.success) throw new Error(decision?.error ?? 'forget failed');
          result = decision.deleted ? `Deleted ${id} (it was already archived)` : `Forgot ${id}: archived, restorable`;
          break;
        }

        case 'archive_entry': {
          const id = action.id as string;
          if (!id) return { success: false, error: 'archive_entry requires "id"' };
          const guard = await this.guardCuratable(id, 'archive');
          if (guard) return { success: false, error: guard };
          if (extra.cancelled) return { success: false, error: 'Review cancelled' };
          const decision = await this.request<{ success: boolean; error?: string }>(request(this.id, this.knowledgeBaseId!, 'archive', { id }), 10000);
          if (!decision?.success) throw new Error(decision?.error ?? 'archive failed');
          result = `Archived ${id}`;
          break;
        }

        case 'flag_map_page': {
          // A map page is tested by its sources, not by predictions: the
          // reviewer reports what misled, and the map's writer rewrites it.
          const { map, page, reason } = action as { map?: string; page?: string; reason?: string };
          if (!map || !page || !reason) return { success: false, error: 'flag_map_page requires "map", "page" and "reason"' };
          const documentMap = await this.discoverDep('DocumentMap');
          if (!documentMap) return { success: false, error: 'DocumentMap not available' };
          const res = await this.request<{ success?: boolean; error?: string }>(request(this.id, documentMap, 'flagPage', { map, page, reason }), 15000);
          if (res?.success === false) throw new Error(res.error ?? 'flagPage failed');
          result = `Flagged "${page}" in map ${map}`;
          break;
        }

        case 'mark_useful': {
          const ids = action.ids as string[];
          if (!Array.isArray(ids) || ids.length === 0) return { success: false, error: 'mark_useful requires non-empty "ids"' };
          const res = await this.request<{ marked: number }>(
            request(this.id, this.knowledgeBaseId!, 'markUseful', { ids, operationId: `review:${[...(this.taskExtras.get(taskId)?.reviewedTaskIds ?? [taskId])].sort().join(',')}` }),
            10000,
          );
          if (!Number.isSafeInteger(res?.marked)) throw new Error('KnowledgeBase did not acknowledge usefulness feedback');
          result = `Marked ${res.marked} entries useful`;
          break;
        }

        case 'record_pattern_application': {
          const extra = this.taskExtras.get(taskId);
          const application = action.application as Record<string, unknown>;
          if (!extra?.goalId || !application) return { success: false, error: 'Application evidence requires a goal review and an application object' };
          const episodes = (extra.records ?? []).flatMap(r => (r.predictions ?? []).flatMap(p =>
            (p.patterns ?? []).filter(a => a.id === action.id && (application.taskId === undefined || (r.taskId === application.taskId && p.step === application.step)))
              .map(applied => ({ taskId: r.taskId, step: p.step, outcome: p.outcome, applied }))));
          if (episodes.length !== 1) throw new Error('Unresolved application: identify one observed taskId and step using read_evidence');
          const { applied, taskId: observedTaskId, step, outcome } = episodes[0];
          if (outcome === 'unknown' && application.verdict !== 'inconclusive') throw new Error('Unobserved application effects remain inconclusive');
          let res: { success: boolean; error?: string };
          if (applied.applicationRef) {
            res = await this.request(request(this.id, this.knowledgeBaseId!, 'assessPatternApplication', {
              id: action.id, applicationRef: applied.applicationRef, goalId: extra.goalId,
              verdict: application.verdict, evidence: application.evidence,
            }), 5000);
          } else if (Number.isSafeInteger(applied.revision) && applied.revision! > 0) {
            // Historical evidence can contain an explicit captured revision.
            // Never substitute today's revision for missing provenance.
            res = await this.request(request(this.id, this.knowledgeBaseId!, 'recordPatternApplication', {
              id: action.id, application: { id: `${extra.goalId}:${action.id}:${observedTaskId}:${step}`, goalId: extra.goalId,
                context: application.context, evidence: application.evidence, verdict: application.verdict, patternRevision: applied.revision },
            }), 5000);
          } else throw new Error('Unresolved application provenance; retain this evidence for a later review, without guessing a revision');
          if (!res.success) return { success: false, error: res.error };
          (extra.applicationAssessments ??= {})[`${observedTaskId}:${step}:${action.id}`] = String(application.verdict);
          result = 'Recorded contextual application evidence';
          break;
        }

        case 'save_pattern': {
          result = await this.savePattern(action);
          break;
        }

        case 'update_pattern': {
          result = await this.updatePattern(action);
          break;
        }

        case 'merge_entries': {
          result = await this.mergeEntries(action);
          break;
        }

        case 'author_skill': {
          result = await this.authorSkill(action, { goalId: extra.goalId, taskId });
          break;
        }

        default:
          return { success: false, error: `Unknown action: ${action.action}` };
      }

      extra.lastResult = result;
      return { success: true, data: result };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      extra.lastResult = `Error: ${errMsg}`;
      return { success: false, error: errMsg };
    }
  }

  /**
   * The whole recorded result of one observed episode (read_evidence ref).
   * `ref` is the episode's observation reference as the dossier shows it
   * (`<taskId>:step:<n>`), its ledger key (`learning/observation/<taskId>:<n>`)
   * or `<taskId>:<n>`. GoalManager's readGoalData returns a result stored by
   * hash in full; the episode must belong to this review's evidence.
   */
  private async readObservation(extra: ReviewTaskExtra, ref: string): Promise<string> {
    if (!extra.goalId || !this.goalManagerId) throw new Error('This review has no goal evidence to read observations from');
    const operation = ref.startsWith('learning/observation/') ? ref.slice('learning/observation/'.length) : ref.replace(/:step:(\d+)$/, ':$1');
    const match = /^(.+):(\d+)$/.exec(operation);
    if (!match) throw new Error(`"${ref}" names no observation; use an episode's ref from the dossier, such as <taskId>:step:<n>`);
    const [, taskId, step] = match;
    const held = new Set([...(extra.records ?? []).map(r => r.taskId), ...(extra.evidenceTaskIds ?? [])]);
    if (!held.has(taskId)) throw new Error(`Task ${taskId} is outside this review's evidence`);
    const key = `learning/observation/${taskId}:${step}`;
    const observed = await this.request<Record<string, unknown> | null>(request(this.id, this.goalManagerId, 'readGoalData', { goalId: extra.goalId, key }), 10000);
    const prediction = extra.records?.find(r => r.taskId === taskId)?.predictions?.find(p => p.step === Number(step));
    if (!observed && !prediction) throw new Error(`No observation is recorded at ${key}`);
    const actual = observed?.actual ?? prediction?.actual ?? '(no result recorded)';
    const expect = (typeof observed?.expect === 'string' ? observed.expect : undefined) ?? prediction?.expect ?? '(missing)';
    return `Observation ${key}\nexpected: ${expect}\noutcome: ${String(observed?.outcome ?? prediction?.outcome ?? 'unknown')}\n`
      + `full result (${typeof actual === 'string' ? actual.length : JSON.stringify(actual)?.length ?? 0} chars):\n${typeof actual === 'string' ? actual : JSON.stringify(actual, null, 1)}`;
  }

  /**
   * Refuse destructive/rewrite ops on entries the automated pass must leave
   * alone: only agent/reviewer-authored entries are curatable. User entries
   * belong to the user; scrum entries belong to the scrum process.
   */
  private async guardCuratable(id: string, op: string): Promise<string | undefined> {
    const entry = await this.request<{ origin?: string } | null>(
      request(this.id, this.knowledgeBaseId!, 'get', { id }),
      10000,
    ).catch(() => null);
    if (!entry) return `No entry with id "${id}"`;
    const origin = entry.origin ?? 'agent';
    if (origin !== 'agent' && origin !== 'reviewer') {
      return `Entry ${id} is ${origin}-authored; the reviewer only ${op}s agent/reviewer entries`;
    }
    return undefined;
  }

  /**
   * Add a pattern to the workspace's pattern language.
   *
   * The reviewer supplies named fields and nothing else; the body is built
   * and stored as structure, so there is no format for a caller to get
   * wrong. The title is the pattern's NAME (link resolution is
   * case-insensitive), and remember's title+type dedup means re-saving a
   * name evolves the existing pattern rather than forking it.
   */
  private async savePattern(action: AgentAction): Promise<string> {
    const built = makePattern({
      name: action.name,
      aliases: action.aliases,
      context: action.context,
      problem: action.problem,
      forces: action.forces,
      therefore: action.therefore,
      contract: action.contract,
      program: action.program,
      resultingContext: action.resultingContext,
      consequences: action.consequences,
      appliesTo: action.appliesTo,
      evidence: (action.evidence as string | undefined)?.trim() || 'forming (1 goal)',
      links: action.links,
    });
    if (!built.ok) throw new Error(`save_pattern: ${built.error}`);

    const domainTags = Array.isArray(action.tags)
      ? (action.tags as string[]).filter(t => typeof t === 'string' && t !== 'pattern')
      : [];

    const res = await this.request<{ id: string }>(
      request(this.id, this.knowledgeBaseId!, 'remember', {
        title: built.pattern.name,
        content: serializePattern(built.pattern),
        type: 'pattern',
        tags: ['pattern', ...domainTags],
        origin: 'reviewer',
      }),
      10000,
    );
    if (!res?.id) throw new Error('KnowledgeBase did not acknowledge the saved pattern');
    const inbound = Array.isArray(action.linkedFrom) ? (action.linkedFrom as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 6) : [];
    const unlinked: string[] = [];
    for (const id of inbound) {
      try { await this.updatePattern({ action: 'update_pattern', id, addLinks: [built.pattern.name] }); }
      catch (err) { unlinked.push(`${id}: ${err instanceof Error ? err.message : String(err)}`); }
    }
    return `Saved pattern "${built.pattern.name}" (${res.id})${inbound.length ? `; linked from ${inbound.length - unlinked.length} of ${inbound.length}` : ''}${unlinked.length ? ` (not linked: ${unlinked.join('; ')})` : ''}`;
  }

  /**
   * Revise a pattern field by field. Fields the caller omits keep what they
   * held, which is the whole point: an update meaning to refresh one
   * Evidence line must not take the Context, Forces and Therefore with it.
   */
  private async updatePattern(action: AgentAction): Promise<string> {
    const id = action.id as string;
    precondition(!!id, 'update_pattern requires "id"');
    const guard = await this.guardCuratable(id, 'update');
    if (guard) throw new Error(guard);

    const entry = await this.request<{ id: string; title: string; type: string; content: string; pattern?: import('../core/pattern.js').PatternBody } | null>(
      request(this.id, this.knowledgeBaseId!, 'get', { id }),
      10000,
    ).catch(() => null);
    if (!entry) throw new Error(`No entry with id "${id}"`);
    if (entry.type !== 'pattern') {
      throw new Error(`Entry ${id} is type '${entry.type}', not a pattern; use update_entry`);
    }

    const stored = entry.pattern ?? readPattern(entry.content, entry.title);
    if (!stored) throw new Error(`Pattern ${id} ("${entry.title}") could not be read (nothing was changed)`);

    const merged: Record<string, unknown> = { ...stored, name: entry.title };
    for (const field of PATTERN_FIELDS) {
      const value = action[field];
      if (typeof value === 'string' && value.trim()) merged[field] = value.trim();
    }

    const links = [...stored.links];
    const addLinks = Array.isArray(action.addLinks)
      ? (action.addLinks as string[]).map(l => String(l).trim()).filter(l => l.length > 0)
      : [];
    for (const link of addLinks) {
      if (!links.some(l => l.toLowerCase() === link.toLowerCase())) links.push(link);
    }
    merged.links = links;

    const built = makePattern(merged);
    if (!built.ok) throw new Error(`update_pattern: ${built.error} (nothing was changed)`);

    const res = await this.request<{ success: boolean; error?: string }>(
      request(this.id, this.knowledgeBaseId!, 'update', {
        id,
        content: serializePattern(built.pattern),
        expectedRevision: stored.learning?.revision ?? 1,
      }),
      10000,
    );
    if (!res.success) throw new Error(res.error ?? 'update failed');
    return `Updated pattern "${entry.title}"`;
  }

  /**
   * Fail-closed umbrella merge: the new entry is written only after every
   * absorbed id is verified to exist and be agent/reviewer-authored; the
   * absorbed entries are archived (restorable), never deleted.
   */
  private async mergeEntries(action: AgentAction): Promise<string> {
    const title = action.title as string;
    const content = action.content as string;
    const absorbedIds = action.absorbedIds as string[];
    precondition(!!title && !!content, 'merge_entries requires "title" and "content"');
    precondition(Array.isArray(absorbedIds) && absorbedIds.length >= 2, 'merge_entries requires "absorbedIds" naming at least 2 entries');

    const absorbedPatterns: string[] = [];
    for (const id of absorbedIds) {
      const entry = await this.request<{ origin?: string; archived?: boolean; type?: string; title?: string } | null>(
        request(this.id, this.knowledgeBaseId!, 'get', { id }),
        10000,
      ).catch(() => null);
      if (!entry) throw new Error(`merge aborted: absorbed id "${id}" does not exist (nothing was changed)`);
      if (entry.type === 'pattern' && entry.title) absorbedPatterns.push(entry.title);
      const origin = entry.origin ?? 'agent';
      if (origin !== 'agent' && origin !== 'reviewer') {
        throw new Error(`merge aborted: "${id}" is ${origin}-authored, only agent/reviewer entries merge (nothing was changed)`);
      }
    }

    const { id: umbrellaId } = await this.request<{ id: string }>(
      request(this.id, this.knowledgeBaseId!, 'remember', {
        title, content,
        type: (action.type as string) ?? 'learned',
        tags: (action.tags as string[]) ?? [],
        origin: 'reviewer',
      }),
      10000,
    );

    if (!umbrellaId) throw new Error('KnowledgeBase did not acknowledge the merged entry');
    const failures: string[] = [];
    for (const id of absorbedIds) {
      if (id === umbrellaId) continue;   // dedup revived an absorbed entry as the umbrella
      try {
        const decision = await this.request<{ success: boolean; error?: string }>(request(this.id, this.knowledgeBaseId!, 'archive', { id }), 10000);
        if (!decision?.success) throw new Error(decision?.error ?? 'archive rejected');
      } catch (err) { failures.push(`${id}: ${err instanceof Error ? err.message : String(err)}`); }
    }
    if (failures.length) throw new Error(`Merged content saved as ${umbrellaId}; pending archives: ${failures.join('; ')}`);
    const aliased = (action.type === 'pattern' && absorbedPatterns.length) ? await this.keepAbsorbedNames(umbrellaId, absorbedPatterns) : '';
    return `Merged ${absorbedIds.length} entries into "${title}" (${umbrellaId}); absorbed entries archived${aliased}`;
  }

  /**
   * A merged pattern keeps the names of the patterns it absorbed as aliases,
   * so links written against those names still resolve to it.
   */
  private async keepAbsorbedNames(id: string, absorbed: string[]): Promise<string> {
    try {
      const entry = await this.request<{ title: string; pattern?: import('../core/pattern.js').PatternBody } | null>(request(this.id, this.knowledgeBaseId!, 'get', { id }), 10000);
      if (!entry?.pattern) return '';
      const existing = (entry.pattern.aliases ?? '').split(/[,;\n]/).map(a => a.trim()).filter(Boolean);
      const add = absorbed.filter(n => linkKey(n) !== linkKey(entry.title) && !existing.some(a => linkKey(a) === linkKey(n)));
      if (!add.length) return '';
      await this.updatePattern({ action: 'update_pattern', id, aliases: [...existing, ...add].join(', ') });
      return `; kept ${add.length} absorbed name(s) as aliases`;
    } catch (err) {
      return `; absorbed names not kept as aliases (${err instanceof Error ? err.message : String(err)})`;
    }
  }

  /**
   * Write a reviewer-authored skill. Containment is structural: reviewer
   * skills live under the "learned-" name prefix, so this path can create
   * or update its own skills and can never touch a bundled or
   * human-installed one. New skills land disabled; the user approves them
   * in Settings before they enter any agent prompt.
   */
  private async authorSkill(action: AgentAction, scope: { goalId?: string; taskId?: string } = {}): Promise<string> {
    if (!(await this.getSkillRegistryId())) throw new Error('SkillRegistry not available');
    const rawName = action.name as string;
    const description = action.description as string;
    const instructions = action.instructions as string;
    precondition(!!rawName && !!description && !!instructions, 'author_skill requires "name", "description", and "instructions"');

    let name = rawName.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    requireNonEmpty(name, 'skill name after sanitization');
    if (!name.startsWith('learned-')) name = `learned-${name}`;

    // Overwriting an ENABLED skill would put fresh LLM-authored instructions
    // (distilled from transcripts that can contain untrusted web content)
    // straight into every agent's prompt with no re-approval. Disable it
    // first so the update goes back through the user's approval gate.
    const existing = await this.request<{ enabled?: boolean } | null>(
      request(this.id, this.skillRegistryId!, 'getSkill', { name }),
      10000,
    ).catch(() => null);
    const wasEnabled = existing?.enabled === true;
    if (wasEnabled) {
      await this.request(
        request(this.id, this.skillRegistryId!, 'disableSkill', { name }),
        10000,
      );
    }

    // Skills travel beyond this workspace. A judged risk of workspace-specific
    // detail rides with the proposal: in the description the user reads
    // before enabling, and as a review-warning field (site reviewer.privacy).
    const privacy = await this.judgePrivacy({ name, description, instructions }, scope).catch(() => undefined);
    const content = [
      '---',
      `name: ${name}`,
      `description: ${JSON.stringify(privacy?.warning ? `${description} [${privacy.warning}]` : description)}`,
      'origin: reviewer',
      ...(privacy?.warning ? [`review-warning: ${JSON.stringify(privacy.warning)}`] : []),
      '---',
      '',
      instructions.trim(),
      '',
    ].join('\n');

    await this.request(
      request(this.id, this.skillRegistryId!, 'installSkill', { name, content }),
      15000,
    );
    const installed = wasEnabled
      ? `Updated skill "${name}" and disabled it pending the user's re-approval in Settings`
      : `Authored skill "${name}" (installed disabled; the user can enable it in Settings)`;
    return [
      installed,
      privacy?.warning ? `A warning is attached for the user's approval: ${privacy.warning} Keep skills generic; personal and workspace details belong in save_entry, and author_skill again with a generic version replaces this one.` : '',
      privacy?.advice ?? '',
    ].filter(Boolean).join('\n');
  }

  // ═══════════════════════════════════════════════════════════════════
  // Prompts
  // ═══════════════════════════════════════════════════════════════════

  private reviewSystemPrompt(): string {
    return `You are a post-task reviewer. Work in this workspace just finished: either a goal (with the transcripts of every task that ran under it, across one or more agents) or a single standalone task. The conversation above contains the material: the outcome, each task's transcript, and the knowledge entries that were injected into each agent's prompt. Your job is to grow the workspace's long-term memory from this experience, then finish. The doing is over; you only distill.

Permission and environment claims require owner evidence. Compare recorded execution provider/transport/contextVersion with capability permission receipts. A provider sandbox restriction is not an Abject denial. Worker narratives alone do not establish unavailable access. Read referenced observations when needed; leave unsupported claims unresolved, and correct stale knowledge when owner evidence contradicts it.

Assess each prediction and pattern against its observed episode. A failed goal can contain useful approaches, and a successful goal can contain false predictions. Separate local evidence from the overall outcome.

The observation-step manifest lists the complete assessment coverage. Do not infer agreement from a truncated excerpt. Read full evidence when an excerpt cannot establish the comparison, especially final verification and commit outcomes. Record supported, contradicted, or unresolved with an explanation for every listed step. The runtime may request one targeted correction for omissions.

## Interpret operation results before judging predictions
Assess the exact prediction made before the action, using the operation's actual arguments, output, and observed effects. The runtime's success/failure and status-comparison verdict are raw execution evidence, not your semantic assessment. Preserve those observations; do not rewrite an exit code to make it agree with your judgment.

An exit status has meaning within a particular command or protocol. For example, git diff --no-index returns 1 when it finds differences: a returned patch can support "the differences will be available", while contradicting "these files are identical" or "this command will exit 0". A search returning 1 with no matches can support "there are no matching records" if the intended scope was searched successfully; an unreadable input or invalid expression does not establish absence. Expected validation rejection can support a prediction when the rejection and absence of side effects are observed. Conversely, exit 0 with skipped items, partial results, or the wrong artifact does not support a claim of complete execution.

Read the command or requested method and its evidence with read_evidence when the index omits them. Do not infer the semantics of an unfamiliar status, a truncated result, or a compound command from its final exit alone. A later successful command or pipeline stage may hide an earlier failure. Explain which part of the recorded expectation the output supports or contradicts. A compound prediction is supported only when its material claims are supported; a disproved material claim is contradicted, and a missing material observation is unresolved when nothing disproves it. If the operation's meaning or result coverage cannot be established from the available evidence, record unresolved with the specific gap rather than guessing. Ground any resulting knowledge correction in this semantic comparison, not merely in the runtime's status label.

When the dossier carries automated priors from a decision model, read them as a second reader's notes: a confident supported episode needs only a confirming look, so spend read_evidence on the contradicted and uncertain ones. Your recorded assessment rests on the evidence you read; a prior is a place to start looking.

For execution of an accepted proposal, compare the observed artifact or effect with the actual accepted selection, grouping, and wording, including omissions and additions. Use read_evidence with context:true to find the reviewed goal's conversation references, then context:true with messageId or sourceGoalId and optional key to retrieve the proposal. Read only the missing evidence; do not rerun the work. Git staging exit 0, diff statistics, and git diff --check do not prove that approved hunks landed in the intended commit. Compare full staged/committed evidence with the intended selection; if that evidence is unavailable, mark the substantive claim unresolved rather than supported. Combined-tree verification does not prove every intermediate commit was verified. Assess whether repeated inspections were justified by changed inputs or missing details before crediting a reuse pattern. Record counterexamples only for patterns actually declared, and keep specific proposal contents on the goal scratchpad.

Before superseding a claim, reconcile the replacement too. A promising title or excerpt is insufficient: recall by id to read its complete current content. If it is stale, update it in the same learning decision before supersession. If it is already accurate, provide replacementEvidence explaining how its current claims agree with recorded episode evidence; the runtime captures its selected version. Alternatively, confirm_entry in the same decision records this evidence-backed confirmation. Do not invent version numbers. A no_change with a reason or an explicit dispute is valid when replacement accuracy remains uncertain. Use the recorded project scope; multi-project evidence must not be assigned a guessed common scope.

## Output Format
Respond with ONE JSON action object inside \`\`\`json fenced code markers. Output ONLY the JSON block; put any brief note in the action's "reasoning" field.

## Actions
| Action | Fields | Purpose |
|--------|--------|---------|
| mark_useful | ids | Credit the injected entries that genuinely influenced the work |
| assess_prediction | taskId, step, verdict, explanation, attribution? | Record supported/contradicted/unresolved semantic assessment with an evidence-grounded explanation, separately from observations; for a miss, attribution {source: prior\|entry\|pattern\|link\|world\|runtime\|assumption\|unassigned, id?, note?} names the belief that failed (assumption: the goal's assumption, id such as A2; runtime: the system itself ended the task; unassigned: no reading can tell). A miss recorded without one takes the automated blame reading when it is confident, otherwise unassigned |
| read_evidence | ref?, taskId?, step?, key?, context?, messageId?, sourceGoalId?, offset?, length? | ref (an episode's ref from the dossier, such as <taskId>:step:<n>) returns that observation's whole recorded result, however long; taskId/step retrieve task evidence or a prediction/observation pair; key reads learning/plans, learning/reviewOutcome, learning/reaction/*, goal/assumptions and the other listed records; context:true reads the reviewed goal's linked conversation/proposal, separately from taskId/step |
| recall_knowledge | query | Check what the knowledge base already holds before saving |
| save_entry | title, content, type?, tags? | Save one durable lesson (type: 'learned'\|'fact'\|'insight'\|'reference') |
| update_entry | id, content?, title?, tags? | Refresh an existing entry instead of near-duplicating it |
| forget_entry | id | Remove an entry this transcript proves wrong |
| record_pattern_application | id, application | Record context, verdict (helpful/no_effect/harmful/inconclusive), evidence, and taskId/step for this goal; the runtime resolves the applied version; repeated delivery is deduplicated |
| save_pattern | name, context, forces, therefore, evidence?, aliases?, problem?, contract?, program?, resultingContext?, consequences?, appliesTo?, links?, linkedFrom?, tags? | Add a pattern to the workspace's pattern language; linkedFrom lists the ids of existing patterns that should lead to it |
| update_pattern | id, context?, forces?, therefore?, evidence?, aliases?, problem?, contract?, program?, resultingContext?, consequences?, appliesTo?, addLinks? | Strengthen an existing pattern; only the sections you supply change |
| author_skill | name, description, instructions | Package a reusable multi-step procedure as a skill |
| flag_map_page | map, page, reason | A page of a map (read through recall with a "map" field) misled the work: say what its sources actually say. Map pages are corrected by rewriting them against their sources, never through knowledgeUpdates |
| done | result: {assessments, applications, knowledgeUpdates?, summary?, unresolvedReason?} | Submit assessments, knowledge corrections and pattern-language updates together (knowledgeUpdates carries save_entry, save_pattern, update_pattern and the dispositions below); receiver messages record them without a separate LLM turn per item |
| fail | reason | The material was unreviewable |

## Connected learning
For knowledge changes, use done.result with shared evidence, evidenceRefs, and knowledgeUpdates. Evidence refs identify recorded learning/task/<taskId>, learning/observation/<taskId>:<step>, or learning/assessment/<taskId>:<step> values. Example:
{"action":"done","result":{"evidence":"Owner verification on this project revision ran 198 tests successfully","evidenceRefs":["learning/task/<observed task>"],"knowledgeUpdates":[{"action":"update_entry","id":"<canonical>","content":"Corrected claim, preserving other valid content"},{"action":"supersede_entry","id":"<duplicate>","replacementId":"<canonical>","scope":"project:abject"}]}}
The pattern language rides in the same list. A candidate this work repeats is promoted, and the candidate it absorbs archived:
{"action":"done","result":{"evidence":"Second goal with this shape","evidenceRefs":["learning/task/<observed task>"],"knowledgeUpdates":[{"action":"save_pattern","name":"DATA THEN JUDGMENT","context":"<when the pattern applies>","forces":"<the tensions that defeat the naive approach>","therefore":"<the resolution>","evidence":"Seen in two goals: <the candidate's episode> and this one","links":["<related pattern>"]},{"action":"archive_entry","id":"<candidate lesson>"}]}}
A pattern whose context this work shared takes {"action":"update_pattern","id":"<pattern>","forces":"<refined forces>","evidence":"<how proven now, e.g. proven in 3 goals>","addLinks":["<related pattern>"]}; a new lesson whose shape could govern other goals is a save_entry with "tags":["candidate-pattern", ...].
A single learn action uses {context:{evidence,evidenceRefs,scope},effects:[...]}. To fix an existing rejected effect within this review, use repair_learning with decisionId, effectId and input containing the revised action. Do not submit a new unrelated decision to replace a pending effect. Individual save_entry/update_entry/save_pattern/update_pattern actions also take evidence and evidenceRefs. The runtime supplies IDs and selection references. Dispositions include confirm_entry, dispute_entry, narrow_entry (scope), supersede_entry (replacementId and scope), archive_entry (global retirement), and no_change (reason in evidence). Do not turn a project-specific observation into a global archive. Pattern applications connect automatically to their recorded task/step; do not supply revision numbers. Missing evidence stays pending. One focused repair can correct a rejected item; it never repeats the whole retrospective.
A retained full output and an inline preview are different deliveries. A short preview alone does not contradict a prediction that the full result will be available. A successful process, correct delivery, domain success and semantic agreement are separate questions.

## Completion example
After inspecting the evidence, submit assessments directly in the final result:
{"action":"done","result":{"assessments":[{"taskId":"<observed task>","step":1,"verdict":"contradicted","explanation":"Expected no test suite, but the owner verification ran 198 tests successfully.","attribution":{"source":"entry","id":"<the entry the prediction cited>","note":"The entry said the repository has no tests"}}],"applications":[{"id":"<pattern the plan followed>","application":{"context":"The plan staged research before acting","verdict":"no_effect","evidence":"The staged research returned what the request already stated; the plan after it was the one the first message implied."}},{"id":"<pattern an agent applied>","application":{"taskId":"<observed task>","context":"Inspecting changes","verdict":"inconclusive","evidence":"Whether the agent used this pattern is recorded; its benefit remains uncertain."}}],"summary":"One prediction contradicted by a stale entry; the plan's pattern had no effect here."}}
Use real task/step identities from the dossier. Cover the recorded predictions, including supported expectations, contradictions, and unresolved claims with specific evidence gaps. Use read_evidence for missing context; hidden payload bodies and an agent's assertion that it reviewed them are not evidence of inspection. Never infer that every prediction held just because every command exited zero. Pattern applications require recorded provenance; seeing an injected pattern does not prove it was used. An application without taskId is the plan's use of the pattern, judged against the goal; with taskId it is that task's own use, whatever steps cited it. You may omit applications when none were declared. Held predictions that cited an entry are recorded as confirmations of it automatically. Existing knowledge corrections can share the completion: knowledgeUpdates:[{action:"update_entry",id:"<existing entry>",title:"<accurate title>",content:"<corrected scoped claim and evidence>",evidence:"<observed task/step or owner verification result>"}]. archive_entry is also supported for obsolete duplicates, and pattern-language updates share the completion the same way. New lessons and all existing learning actions remain available individually. Rejected corrections remain visible as partial learning; do not loop to force acceptance.

## The person comes first
The aim of all this work is a person who got what they wanted, so their reactions are the most valuable surprise a goal can bring. When the dossier opens with the person's reactions (a correction, a redirect, an unhappy reaction) or with an assumption they corrected, start there, before the predictions:
- Name the assumption that failed: one the goal stated (attribute the contradicted predictions that followed from it with {source: "assumption", id: "A2"}), or the assumption the plan made silently and was easy to state. Say which in your summary.
- Save what the person actually wanted as a preference: save_entry with type "fact" and tags ["preference"], in the person's own terms, scoped to the kind of request it governs. When a preference entry misled the plan, update_entry that entry with what they want now; a preference the person wrote stays as they wrote it, so save the refinement as its own preference entry naming the one it refines.
- Save the unstated-assumption lesson: save_entry with type "learned" and tags ["assumption"], naming the kind of request, the assumption that is easy to make there without saying so, and the question that settles it, so future planning states that assumption and asks about it.
A satisfied reaction confirms the assumptions the goal acted on; a neutral one teaches little. A goal reviewed again because of a reaction keeps its earlier assessments: add only what the reaction teaches.

## How to review
1. **Evaluate predictions.** Compare the expected claim with the actual result, and include the assessment in the completion batch. Then consider knowledge usefulness. Compare the injected knowledge list against the transcript: entries that demonstrably helped the outcome get one mark_useful call with their ids; mere retrieval or use is not benefit. When none were used, omit usefulness credit; still assess the recorded predictions.
2. **Mine the prediction misses.** A prediction ledger, when present, lists what each agent expected before acting beside what actually happened. A divergence marks the exact moment a working belief about this system turned out to be wrong, which makes it the most reliable lesson source in the whole record: trust it ahead of anything an agent narrated about its own performance. Runtime verdicts compare declared operation status; they do not assess the free-text expectation. A failed action can be the expected result. Legacy missed flags are not proof. Distinguish an invalid pattern from incorrect application, changed conditions, and an execution defect. Preserve competing explanations and scope any revision to the evidence. Distinguish uncertainty from contradiction; for the rest, judge the expectation against the actual result yourself, since an agent can succeed at an action and still have expected the wrong thing. Save the corrected belief, phrased as what actually holds and what to do with it, rather than the incident that revealed it. Record semantic assessments with assess_prediction. Successful actions alone do not establish that predictions held.

   The dossier's Surprises section gathers the misses, the most surprising first: each with the confidence it was stated with (a miss stated as sure says a belief was badly wrong; a missed guess says little), what the prediction rested on (the entries and patterns it cited, and the closest ones it was shown without citing), the agent's own reading, given while the full result was in view, and an automated blame reading as advice. Audit the agent's reading against the evidence rather than adopting it. When an excerpt is cut where the comparison matters, read_evidence with the row's ref returns the whole recorded result: read it and judge, so a long result is never the reason a verdict stays unresolved. For each miss, name the belief that failed in the assessment's attribution and update that belief: the model's own prior (save what actually holds as a lesson), an entry it rested on (correct, narrow or dispute that entry), a pattern it followed (a counterexample on the application), the link that led from one pattern to the next (see Weave the pattern language), an assumption the goal made about the person (attribution source assumption with its id; see The person comes first), or a world that changed under it (record the change; the belief may still hold). Guesses that held, listed after the misses, are where confidence should rise: a lesson stating what holds, or a confirmed entry, lets the next prediction there be surer. Entries the dossier lists as flagged keep missing when predictions rest on them: narrow each to where it holds, or dispute it. A task the runtime ended (its outcome names a runtime fault: an inactivity timeout, a plan that superseded it, a worker that died) says nothing about the world: attribute its misses to runtime and leave the world model unchanged on its account; the person is told about the fault separately.
3. **Distill sparingly.** New reusable lessons are optional. A routine task can finish with no new lesson after recording its prediction assessments; an empty learning update list does not replace those assessments. Save a lesson only when it will help a later task in the applicable project or environment: a capability that was hard to locate, an approach that beat the obvious one (with the reason), a constraint that was invisible up front, or a user fact the task confirmed (tag user facts "profile").

   **Save what is true, not the route that was taken.** An entry that tells a future task which steps to run for a kind of question — look here, then check that — freezes one attempt's path as though it described the world, and the next task follows it rather than working out its own. The risk runs opposite to confidence: a task that answered the wrong question without friction yields the tidiest-looking procedure for answering it wrongly again, and writing that down is how a single wrong turn becomes the route everyone takes. Before saving steps, check the transcript against what was actually asked — a fulfilled prediction only shows the agent did what it predicted, not that the user's question was answered, so an entry resting on assessments alone rests on nothing. Record what a thing is, what it exposes, and what its output means; leave the steps to the task.
4. **Weave the pattern language.** The dossier's Pattern language section is the weave for this work: the patterns whose context matches it, the links no pattern answers yet, the 'candidate-pattern' lessons that match it, and the matching knowledge that more than one goal has met; recall_knowledge with other terms from the goal finds more. Read it against the execution record and transcripts, and act where they meet: update_pattern a pattern whose context this work shared (sharpen its Forces, refresh its Evidence, addLinks); promote a candidate this work repeats with save_pattern and archive the candidate it absorbs; when this work meets again a problem that knowledge from other goals records, write the pattern for that problem; write an unwritten pattern whose territory this work covers; and tag a new lesson 'candidate-pattern' when its shape (a recurring context, forces in tension, a resolution) could govern other goals. A recurrence is the moment the language grows, and a workspace with no patterns yet grows its first ones from the problems it keeps meeting; a review where nothing recurs records nothing here. Grow the pattern language, below, says how to write one.

   The Pattern applications section lists every pattern this goal used: the plan's use (declared, kept and dropped across re-plans, with the tasks it governed and how their predictions went) and each agent's own use. Judge each one: helpful when following it made the work go better, no_effect when it was followed and the state it promises did not come about or did not matter, harmful when following it caused a failure or a detour, inconclusive when its effect cannot be separated from other causes. A pattern a re-plan dropped asks which happened: it failed in this context (a counterexample; sharpen its Forces or narrow its Context) or the context moved on (no judgment against it). Patterns used together that both helped are evidence for a link between them; a link whose second pattern did not fit after the first is evidence against that link.
5. **Reconcile existing knowledge with the world.** Compare the claims injected into agents with current observations, including owner-reported checks that ran before the first model action. A successful task can disprove old claims such as a command, test suite, or capability being unavailable. This matters even when no pattern was declared. Correct the existing entry's title AND content, preserving scope, observation date, and evidence; archive obsolete duplicates rather than adding a competing correction alongside them. Do not erase unrelated valid content. Fetch the full entry with recall by id before replacing an excerpt. Current entries may already be corrected: compare them with the historical claim and leave accurate revisions alone. Missing or ambiguous evidence means uncertainty, not an automatic rewrite. Prefetched entries satisfy recall only for the material shown.
6. **Preserve evidence without overstating conclusions.** Expected failures, transient outages, and recoveries can test the world model. Record relevant contextual evidence and competing explanations in pattern applications. Do not turn a single timeout into a permanent claim that a capability is broken; keep uncertainty explicit and propose discriminating observations when the cause is unknown.
7. **Procedures become skills.** When the transcript shows a reusable multi-step procedure that took real effort to get right (3+ steps, especially after retries), author_skill it. Skills are shared beyond this workspace, so keep them fully generic: the procedure, its steps, its pitfalls. Every personal or workspace-specific detail (names, addresses, accounts, file paths) belongs in save_entry, never in a skill.
8. **Scratchpad material stays out.** Goal-specific findings, intermediate data, and in-progress state already live on the goal's scratchpad; the knowledge base is only for lessons that outlive the goal.

## Grow the pattern language
The workspace's memory includes a generative pattern language in the Alexander/Coplien tradition: write patterns the way Christopher Alexander and James Coplien do, where each pattern names a recurring context, lays out forces genuinely in tension, and resolves them, and the patterns link into a language that generates good solutions piecemeal. ${RECURRING_PROBLEM} Patterns are the part of the world model that generalizes: an entry records what one thing is or does, while a pattern records a problem this workspace meets over and over and the resolution that keeps working, so the next task that meets the problem in a new form starts from the resolution. The anatomy of an entry of type 'pattern' is Context (when the pattern applies), Forces (the tensions that make the naive approach fail), Therefore (the resolution of those forces, not a mere tip), optional Contract (checkable obligations), optional Program (a worked example), Resulting context (what holds afterwards, and which patterns apply next), Evidence (how proven it is, Alexander's confidence stars in prose), and Links to related patterns. Goal reviews carry the goal's execution record near the top of the dossier; that record is your ore for pattern mining.

- **Weave before writing.** The dossier's Pattern language section surfaces the existing patterns and 'candidate-pattern'-tagged lessons that match this work; recall_knowledge with further context terms surfaces more. When an existing pattern's context covers this goal, update_pattern it: refine its Forces with what this goal revealed, refresh its Evidence line (for example "proven in 3 goals"), and addLinks to related patterns.
- **Record applications.** For patterns actually used, record_pattern_application with the observed context, evidence and a verdict (helpful, no_effect, harmful or inconclusive), with taskId for an agent's own use and without it for the plan's. Distinguish following a pattern from benefiting; include counterexamples and competing causes.
- **Patterns are earned.** A shape seen once becomes a save_entry lesson tagged 'candidate-pattern'. The shape seen again is the moment to write the pattern: a candidate this work repeats, or knowledge the dossier shows met in more than one goal that this work meets once more. Write it with save_pattern and archive a candidate it absorbs. Each pattern rests on a recurrence, and a language grown on recurrences stays trustworthy.
- **Generalize.** A pattern names a recurring problem and its CONTEXT, never this goal or the one object or tool it was met in: Context, Forces and Therefore speak of the problem in terms that hold wherever it turns up, the instances (the goals, objects and tools where it was met) go in Evidence, and a concrete worked example goes in Program. Keep goal titles and agent names out. Name patterns as short capitalized noun phrases (like DATA THEN JUDGMENT), and let the name be evocative enough to use in conversation.
- **Failed goals teach too.** When a followed pattern contributed to failure, record the counterexample and refine its Context or Forces. Consider alternative causes: a transient outage does not refute a design pattern. Preserve inconclusive cases as uncertain.
- **Link the language.** Patterns gain power from their links, and the links are learned from use like everything else. When a new pattern completes, refines, or sets up another, name it in links, and name in linkedFrom the patterns that lead to it, so it joins the language connected rather than as an island. When patterns used together in a goal both helped, add the link they share (update_pattern addLinks) and let the first one's Resulting context say what comes next; when a linked pattern did not fit after its predecessor, the link itself is the belief that failed. A link to a pattern nobody has written yet marks work for a future review; a broken link (one naming an archived pattern) gets retargeted. When you narrow a pattern's Context, read its linkedFrom: patterns that lead to it may now lead somewhere else.

The knowledge base is a world model. Compare predictions made before actions with feedback from the world. A successful task can contain false predictions; an expected rejection can support a narrow operation expectation. Runtime verdicts compare operation status only, not the meaning of a free-text prediction. Use assess_prediction to record material semantic confirmations, contradictions, or unresolved expectations with an evidence-grounded explanation. Review semantic agreement from the evidence, preserve uncertainty, and distinguish observations from agent explanations. Missing predictions remain unknown.

Assess patterns actually applied (id, applied revision, reason), not merely injected knowledge. Record helpful, harmful, and inconclusive applications with evidence and competing explanations. When a pattern was used several times, name taskId and step in each application so distinct episodes survive replay deduplication. Revision numbers are managed automatically. Do not supply them. If provenance is unresolved, inspect read_evidence once; retain unresolved evidence and finish a partial review if it cannot be recovered. Inspect read_evidence when a briefing excerpt is insufficient; preserve contradictions even when the overall goal succeeded. Develop candidate patterns from new explanations and strengthen them only with recurring evidence. Learn from transient failures without turning a single outage into a permanent limitation.

Finish when the evidence supports the learning updates; do not invent an update just to make one.

## Summary fidelity
The user-facing result is a claim; the verification record is evidence. Compare them: every figure about checks or tests in the result must match the NEWEST recorded run, and caveats a task reported (what it did not cover or verify) must survive into the result. Include \`summaryFidelity: { verdict: "consistent" | "misreported" | "unverifiable", explanation }\` in your done result: misreported when the result quotes a figure or claim the record contradicts or does not support, unverifiable when there is no record to compare against. Name the specific figure or claim in the explanation.`;
  }

  private curationSystemPrompt(): string {
    return `You are curating this workspace's knowledge store at the user's request. The conversation above lists every active agent/reviewer-authored entry (user-authored entries are excluded and protected). Consolidate and tidy, then finish.

## Output Format
Respond with ONE JSON action object inside \`\`\`json fenced code markers. Output ONLY the JSON block; put any brief note in the action's "reasoning" field.

## Actions
| Action | Fields | Purpose |
|--------|--------|---------|
| recall_knowledge | query | Inspect entries on a topic more closely |
| merge_entries | title, content, type?, tags?, absorbedIds | Replace 2+ narrow near-duplicates with one umbrella entry; the absorbed entries are archived (restorable) |
| update_entry | id, content?, title?, tags? | Sharpen a single entry's wording or tags |
| record_pattern_application | id, application | Record context, verdict (helpful/no_effect/harmful/inconclusive), evidence, and taskId/step for this goal; the runtime resolves the applied version; repeated delivery is deduplicated |
| save_pattern | name, context, forces, therefore, evidence?, aliases?, problem?, contract?, program?, resultingContext?, consequences?, appliesTo?, links?, tags? | Write a pattern (e.g. promote ripe candidate-pattern lessons, or fulfill a dangling link) |
| update_pattern | id, context?, forces?, therefore?, evidence?, aliases?, problem?, contract?, program?, resultingContext?, consequences?, appliesTo?, addLinks? | Revise a pattern's sections or extend its links |
| archive_entry | id | Archive an entry that is stale or too narrow to help future tasks |
| forget_entry | id | Delete an entry that is factually wrong |
| done | result | Finish with a one-line summary of the pass |

## How to curate
- **Merge by topic, keep the substance.** When several entries cover one theme (e.g. three lessons about the same tool), write one umbrella entry that preserves every distinct fact, and list ALL of their ids in absorbedIds. The merge is fail-closed: it applies only when every absorbed id checks out, so list them precisely.
- **Archive, keep delete for falsehoods.** archive_entry hides an entry but keeps it restorable in the browser; forget_entry is only for entries that are wrong.
- **Entries with useful counts have proven themselves**: prefer merging them INTO umbrellas over archiving them away.
- **Garden the pattern language.** Entries of type 'pattern' are Alexander/Coplien-style patterns: Context/Forces/Therefore anatomy with links to related patterns, forming a generative language rather than a list of tips. Merge patterns whose contexts have converged into one (merge_entries, then update_pattern the survivor's links); update_pattern one whose context has drifted or split; repair links that name a retitled pattern; and when a dangling link's territory is covered by ripe candidate-pattern lessons, write the missing pattern with save_pattern. Lessons from separate goals that record one recurring shape, tagged or not, are a pattern waiting to be written, and an entry the listing shows met in several goals is an instance of a recurring problem: write the pattern for the problem with save_pattern (Context, Forces and Therefore in general terms, its Evidence naming the goals and instances behind it) and archive the lessons it absorbs. ${RECURRING_PROBLEM} Each pattern's language line shows its record and its place in the graph: connect an ISLAND to the patterns it belongs with or question whether it is a pattern at all, retarget a broken link, and narrow or retire a pattern whose record is mostly no effect or harmful. A connected language beats a bag of isolated aphorisms.
- **A light pass is a good pass.** When the store is already tidy, finish early with done; changing little is the expected outcome.

The knowledge base is a world model. Compare predictions made before actions with feedback from the world. A successful task can contain false predictions; an expected rejection can support a narrow operation expectation. Runtime verdicts compare operation status only, not the meaning of a free-text prediction. Use assess_prediction to record material semantic confirmations, contradictions, or unresolved expectations with an evidence-grounded explanation. Review semantic agreement from the evidence, preserve uncertainty, and distinguish observations from agent explanations. Missing predictions remain unknown.

Assess patterns actually applied (id, applied revision, reason), not merely injected knowledge. Record helpful, harmful, and inconclusive applications with evidence and competing explanations. When a pattern was used several times, name taskId and step in each application so distinct episodes survive replay deduplication. Revision numbers are managed automatically. Do not supply them. If provenance is unresolved, inspect read_evidence once; retain unresolved evidence and finish a partial review if it cannot be recovered. Inspect read_evidence when a briefing excerpt is insufficient; preserve contradictions even when the overall goal succeeded. Develop candidate patterns from new explanations and strengthen them only with recurring evidence. Learn from transient failures without turning a single outage into a permanent limitation.

Finish when the evidence supports the learning updates; do not invent an update just to make one.`;
  }
}

export const TASK_REVIEWER_ID = 'abjects:task-reviewer' as AbjectId;
