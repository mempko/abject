import { domainFailure, type ResultContract } from '../core/result-contract.js';
/**
 * ExternalCreator — an on-disk authoring agent.
 *
 * ObjectCreator authors Abjects: its workspace is the live Registry, its file
 * is one handler-map source string, and its gate is deploy. ExternalCreator is
 * the same shape pointed at the host filesystem: its workspace is an external
 * project (a named directory), its file is a file, and its gate is whatever
 * that project declares about how to check itself.
 *
 * Two things are deliberately inverted relative to ObjectCreator.
 *
 * **The prompt is small.** ObjectCreator needs ~200 lines because it teaches a
 * world the model has never seen. Outside this system the model already knows
 * Node, git, and TypeScript better than any prompt could explain them, so the
 * instructions here are a tool contract and a handful of rules; everything
 * project-specific arrives from the project's own CLAUDE.md / AGENTS.md.
 *
 * **Nothing assumes the files are code.** An external project may be a
 * manuscript with a prose linter, or a folder of notes with no commands at all.
 * The action kernel (read / write / edit / bash / grep / find / ls) is
 * domain-neutral, and the gate degrades to honest reporting when a project
 * declares nothing to run.
 *
 * Three banner-delimited sections below:
 *   1. INFRASTRUCTURE   — types, deps, project + path resolution, checkpoints.
 *   2. OPERATIONS       — the action kernel, the checks, the gate, isolation.
 *   3. AGENT SHELL      — registration, observe/act, prompt, task lifecycle.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { errorDetails, type PermissionReceipt } from '../core/permission-outcome.js';
import { encodeAgentState } from '../core/agent-session-codec.js';
import * as path from 'path';
import * as os from 'node:os';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { AbjectId, AbjectMessage, InterfaceId } from '../core/types.js';
import { Abject, type MessageHandlerFn } from '../core/abject.js';
import { request, event } from '../core/message.js';
import { require as precondition, invariant } from '../core/contracts.js';
import type { AgentAction, AgentActionResult } from './agent-abject.js';
import { bulkAwareResult, resultEcho } from './agent-abject.js';
import { WorkspaceSnapshotManager } from './workspace-snapshots.js';
import type { ExternalProject } from './external-project-registry.js';
import { ALWAYS_PROTECTED, autonomyRank } from './external-project-registry.js';
import type { FileEdit } from '../core/file-edit.js';
import { Log } from '../core/timed-log.js';
import { choiceOf, noulOf, type DecisionQuestion } from '../llm/decision.js';
import { askScopeQuestions, criterion, instruction } from '../core/decision-questions.js';
import { runtimeFault } from '../core/runtime-fault.js';
import { plannedStepBudget } from '../core/step-budget.js';
import { isPrivatePayload, shown } from '../core/privacy.js';
import { systemMessage, userMessage, type LLMMessage } from '../llm/provider.js';
import {
  MAP_LIST_LIMIT, MAP_SYSTEM_PROMPT, cleanMap, entryPointsOf, keyFilesOf, mapDrift, mapUserPrompt,
  numbered, projectMapId, renderMapSection, renderTree, shapeOf, type ProjectMap,
} from './project-map.js';
import { INDEX_SLUG, type MapInfo } from '../core/map-page.js';

const log = new Log('ExternalCreator');

const EXTERNAL_CREATOR_INTERFACE: InterfaceId = 'abjects:external-creator';
export const EXTERNAL_CREATOR_ID = 'abjects:external-creator' as AbjectId;

/** What this agent does, as registered with the runtime and as a scope check reads it. */
const AGENT_DESCRIPTION =
  'Works inside registered external projects on the host: a repository, a manuscript folder, a ' +
  'data directory the user has registered. Reads, writes, and edits files there, runs shell ' +
  'commands there, and runs the project\'s own check and verify commands, comparing against a ' +
  'baseline so it reports only the failures it introduced. Handles software, prose, notes, and ' +
  'data alike. Registers a directory as a new external project when the user asks to add one. ' +
  'Restricted to registered projects: reading or inspecting loose files elsewhere on ' +
  'the machine (a download, a sample export, a config file) belongs elsewhere, as do changing ' +
  'Abjects inside this system, interactive web browsing, and installed skill flows.';

/** A string clipped to `max` characters, saying how much was cut. */
function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… [+${text.length - max} chars]` : text;
}

/** Goal-scratchpad keys: how one task hands off to the next in the same goal. */
const SESSION_KEY = 'externalcreator:session';

/**
 * Steps a code task gets before the budget check. Reading a file in pages,
 * editing, and running two verifications comfortably takes 60 steps; the old
 * 50 had both tasks of a two-round goal finishing on step 49 and calling it
 * "the last step". Progress-based extensions still apply on top.
 */
export const DEFAULT_TASK_STEPS = 80;
const MIN_TASK_STEPS = 20;
const MAX_TASK_STEPS = 120;

/** A planner-requested budget, clamped; anything unusable means the default. */
export function taskStepBudget(requested: unknown): number {
  return plannedStepBudget(requested, { min: MIN_TASK_STEPS, default: DEFAULT_TASK_STEPS, max: MAX_TASK_STEPS });
}
/** Goal scratchpad prefix for structured verification receipts, one per task. */
export const VERIFICATION_KEY_PREFIX = 'verification/';

/** One run of a project-declared command, as recorded on the goal scratchpad. */
export interface VerificationRun {
  command: string;
  exitCode: number;
  at: number;
  passed: boolean;
  testSummary?: { tests?: number; passed?: number; failed?: number };
  failureCount?: number;
  newFailures: number;
  foreignFailures: number;
  preExisting: number;
}

/** What a task's verification actually was, written when the task ends. */
export interface VerificationReceipt {
  taskId: string;
  agent: string;
  project?: string;
  at: number;
  outcome: 'complete' | 'incomplete' | 'cancelled';
  filesModified: number;
  mutationsSinceVerify: number;
  gate: { ok: boolean; note: string };
  verify?: VerificationRun;
  check?: VerificationRun;
}
const BASELINE_KEY = 'externalcreator:baseline';

/** Long enough for a real build; short enough that a hung command is noticed. */
export const BASH_TIMEOUT_MS = 120_000;
const VERIFY_TIMEOUT_MS = 900_000;
const MAX_BASH_RPC_TIMEOUT_MS = 86_400_000;

/** Validate optional `bash` action timeout (ms). Undefined defaults to BASH_TIMEOUT_MS. */
export function validateBashTimeout(
  raw: unknown,
): { ok: true; timeoutMs: number; explicit: boolean } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true, timeoutMs: BASH_TIMEOUT_MS, explicit: false };
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    const rendered = typeof raw === 'string' ? JSON.stringify(raw) : String(raw);
    return {
      ok: false,
      error: `bash "timeout" must be a positive finite number in milliseconds (got ${rendered})`,
    };
  }
  return { ok: true, timeoutMs: raw, explicit: true };
}

type ShellExecOutput = {
  stdout: string;
  stderr: string;
  exitCode: number;
  truncated?: unknown;
  effectiveTimeoutMs?: number;
  timeoutClamped?: boolean;
  truncationMode?: 'none' | 'middle' | 'tail';
  retainedOutputHint?: string;
  outputLogPath?: string;
  outputObjectId?: AbjectId;
};

// ══════════════════════════════════════════════════════════════════════
// 1. INFRASTRUCTURE
// ══════════════════════════════════════════════════════════════════════

/** One run of a project-declared command, reduced to something comparable. */
interface CheckOutcome {
  taskId?: string;
  workRoot?: string;
  revision?: string;
  stable?: boolean;
  snapshotNote?: string;
  outputObjectId?: AbjectId;
  outputTruncated?: unknown;
  testSummary?: { tests?: number; passed?: number; failed?: number };
  command: string;
  exitCode: number;
  /**
   * Diagnostic lines with their volatile parts removed, so the same underlying
   * failure produces the same string across runs. Line numbers are stripped on
   * purpose: inserting a line at the top of a file must not make every
   * pre-existing error in it look new.
   */
  signatures: string[];
  /**
   * The runner's own failure count, when its summary line states one
   * ("Found 3 errors", "Tests: 2 failed", "2 failed", "--- FAIL:"). A second
   * signal beside the signatures: a count that grew while no new signature
   * was recognized means the output format escaped the regexes, and the run
   * is judged inconclusive rather than clean.
   */
  failureCount?: number;
  at: number;
  /** Bounded output, for reporting. */
  output: string;
}

/** What the project already failed at before this task touched anything. */
interface Baseline {
  project: string;
  /** git HEAD at capture, so a baseline from a different commit is discarded. */
  head?: string;
  check?: CheckOutcome;
  verify?: CheckOutcome;
  capturedAt: number;
}

interface WorktreeInfo {
  path: string;
  branch: string;
  /** False when we adopted an existing worktree rather than creating it. */
  created: boolean;
}

/** A check run against its baseline. */
interface CheckVerdict {
  outcome: CheckOutcome;
  /**
   * New failures in files THIS task wrote. These block `done`. When the task
   * has written nothing yet, every new failure counts here.
   */
  newFailures: string[];
  /**
   * New failures in files this task did not touch. Several tasks may work in
   * one checkout at once, so these may be concurrent work, or a knock-on
   * effect of this task's change. They block done all the same (gateVerdict)
   * until they are gone: the gate cannot tell the two apart.
   */
  foreignFailures: string[];
  /** Pre-existing failures still present. Advisory, never blocking. */
  preExisting: number;
  passed: boolean;
  /** Set when there was no baseline to compare against. */
  unbaselined?: boolean;
  /**
   * The command failed but nothing in its output was recognized as a failure
   * line, or its own failure count grew with no new signature to show for it.
   * The verdict cannot say whose failure it is, so it never passes.
   */
  inconclusive?: boolean;
  /**
   * A runtime judgment of whose failures these are (site
   * external.attribution), rendered as a labelled line under the verdict.
   * Advisory text only: it never changes `passed` or anything the gate reads.
   */
  advisory?: string;
  /** mutationsSinceVerify when this verdict was recorded, so a later step can tell whether anything changed since. */
  mutationsAtRun?: number;
}

/** The last bash command's outcome, as the tier judgment reads it (bounded). */
interface CommandRecord {
  command: string;
  exitCode: number | null;
  stdoutTail: string;
  stderrTail: string;
  truncated: boolean;
}

/** The last failed action, kept until the next observation picks a tier. */
interface FailureRecord {
  action: string;
  path?: string;
  command?: CommandRecord;
  error: string;
}

interface TaskExtra {
  permissionEvidence?: PermissionReceipt[];
  taskId: string;
  taskText: string;
  goalId?: string;
  project?: ExternalProject;
  /** Where edits actually land: the project root, or its worktree. */
  workRoot?: string;
  worktree?: WorktreeInfo;
  baseline?: Baseline;
  lastResult?: string;
  /** True while an edit set is open (`more: true`), so checks hold off. */
  editSetOpen: boolean;
  filesRead: Set<string>;
  filesModified: Set<string>;
  /** Pre-edit content, so a mechanical failure can be undone precisely. */
  preImages: Map<string, string>;
  /**
   * What this task last wrote to each file. A rollback restores the pre-image
   * only while the file still holds exactly this; anything else means another
   * task has edited it since, and overwriting their work to undo ours is the
   * one thing a rollback must never do.
   */
  postImages: Map<string, string>;
  /**
   * The verify baseline being captured in the background (see
   * captureBaseline). `tainted` flips the moment this task writes a file
   * while the capture is still running: a baseline taken over a tree that was
   * changing under it cannot say what pre-existed, so it is discarded.
   */
  verifyBaseline?: { promise: Promise<void>; tainted: boolean; done: boolean };
  /** Directories whose own instruction files were already shown this task. */
  instructionDirsSeen: Set<string>;
  /** Writes and edits since the last passing verify. Drives the gate. */
  mutationsSinceVerify: number;
  unknownEffects?: boolean;
  projectSession?: boolean;
  commandOutputs?: Set<AbjectId>;
  cancelled?: boolean;
  lastCheck?: CheckVerdict;
  lastVerify?: CheckVerdict;
  checkpoints: Array<{ ref: string; at: number; note: string }>;
  /** Full action record. Stays out of the conversation; goes to the report. */
  audit: string[];
  /** The agent's own intermediate remarks, kept for the session summary. */
  decisions: string[];
  /** The bash command run by the current action, if any (read by the tier judgment). */
  lastCommand?: CommandRecord;
  /** The last action's failure, when it failed (read by the tier judgment). */
  lastFailure?: FailureRecord;
  /** A line for the first observation from the project judgment (external.project). */
  projectNote?: string;
  /** The project map as this task's system prompt shows it (trusted projects only). */
  projectMapSection?: string;
  /** A shell command that may have written files ran, so the layout may have changed. */
  shellMayHaveWritten?: boolean;
  /** The runtime ran verification itself once for this task (external.auto-verify). */
  autoVerified?: boolean;
  /**
   * Work for a private conversation (executeTask `private: true`, or the
   * runtime's startTask reply). Its decisions carry `private: true`, its
   * audit lines and logs show PRIVATE_TEXT, and a worktree is named by task id.
   */
  private?: boolean;
}

export class ExternalCreator extends Abject {
  private agentAbjectId?: AbjectId;
  private projectsId?: AbjectId;
  private hostFsId?: AbjectId;
  private shellId?: AbjectId;
  private goalManagerId?: AbjectId;
  private jobManagerId?: AbjectId;
  private verificationRuns = new Map<string, Promise<CheckOutcome>>();
  /** Maps being written, by project, so two tasks starting together write one. */
  private mapWrites = new Map<string, Promise<ProjectMap | undefined>>();

  private readonly operationTask = new AsyncLocalStorage<string>();
  private taskExtras = new Map<string, TaskExtra>();
  private _currentGoalId?: string;
  private readonly snapshots: WorkspaceSnapshotManager;

  constructor(opts?: { snapshotDataDir?: string }) {
    super({
      manifest: {
        name: 'ExternalCreator',
        description:
          'Authoring agent for external projects: named directories of files on the host. ' +
          'Reads, writes, and edits files, runs shell commands, and runs whatever check and ' +
          'verify commands the project declares, reporting exactly what it verified and what it ' +
          'could not. Works on software, prose, notes, or data — nothing assumes the files are code. ' +
          'Changes to Abjects inside this system belong to a different agent.',
        version: '1.0.0',
        icon: '🛠',
        interface: {
          id: EXTERNAL_CREATOR_INTERFACE,
          name: 'ExternalCreator',
          description: 'On-disk authoring agent',
          methods: [
            {
              name: 'runTask',
              description: 'Do a piece of work in an external project',
              parameters: [
                { name: 'task', type: { kind: 'primitive', primitive: 'string' }, description: 'What to do' },
                { name: 'project', type: { kind: 'primitive', primitive: 'string' }, description: 'Project handle or a path inside it', optional: true },
                { name: 'private', type: { kind: 'primitive', primitive: 'boolean' }, description: 'Work for a private conversation: nothing of it is learned or logged', optional: true },
              ],
              returns: { kind: 'object', properties: {
                success: { kind: 'primitive', primitive: 'boolean' },
                result: { kind: 'primitive', primitive: 'string' },
                error: { kind: 'primitive', primitive: 'string' },
              }},
            },
            {
              name: 'listSnapshots',
              description: 'List captured workspace snapshots for a registered external project',
              parameters: [
                { name: 'project', type: { kind: 'primitive', primitive: 'string' }, description: 'External project name or path', optional: true },
                { name: 'limit', type: { kind: 'primitive', primitive: 'number' }, description: 'Maximum snapshots to return', optional: true },
              ],
              returns: { kind: 'array' },
            },
            {
              name: 'undoSnapshot',
              description: 'Restore a registered external project to a captured workspace snapshot',
              parameters: [
                { name: 'project', type: { kind: 'primitive', primitive: 'string' }, description: 'External project name or path', optional: true },
                { name: 'snapshotId', type: { kind: 'primitive', primitive: 'string' }, description: 'Snapshot ID to restore (defaults to latest)', optional: true },
              ],
              returns: { kind: 'object', properties: {
                restoredId: { kind: 'primitive', primitive: 'string' },
                restoredFiles: { kind: 'primitive', primitive: 'number' },
                removedFiles: { kind: 'primitive', primitive: 'number' },
              }},
            },
            {
              name: 'diffSnapshot',
              description: 'Diff a captured workspace snapshot against the current working tree',
              parameters: [
                { name: 'snapshotId', type: { kind: 'primitive', primitive: 'string' }, description: 'Snapshot ID to diff' },
                { name: 'project', type: { kind: 'primitive', primitive: 'string' }, description: 'External project name or path', optional: true },
              ],
              returns: { kind: 'object', properties: {
                snapshotId: { kind: 'primitive', primitive: 'string' },
                stat: { kind: 'primitive', primitive: 'string' },
                diff: { kind: 'primitive', primitive: 'string' },
              }},
            },
          ],
        },
        tags: ['system', 'agent', 'external', 'files'],
      },
    });

    this.snapshots = new WorkspaceSnapshotManager(
      opts?.snapshotDataDir ? { dataDir: opts.snapshotDataDir } : undefined,
    );
    this.setupHandlers();
  }

  protected override async onInit(): Promise<void> {
    this.agentAbjectId = await this.requireDep('AgentAbject');
    this.projectsId = await this.discoverDep('ExternalProjectRegistry') ?? undefined;
    this.hostFsId = await this.discoverDep('HostFileSystem') ?? undefined;
    this.shellId = await this.discoverDep('ShellExecutor') ?? undefined;
    this.goalManagerId = await this.discoverDep('GoalManager') ?? undefined;
    this.jobManagerId = await this.discoverDep('JobManager') ?? undefined;

    await this.registerWithAgentAbject();
    log.info('Registered with AgentAbject');
  }

  protected override askBusyStatus(): string | undefined {
    return this.taskExtras.size > 0
      ? `working in ${this.taskExtras.size} external project task${this.taskExtras.size === 1 ? '' : 's'}`
      : undefined;
  }

  protected override askPrompt(question: string): string {
    return super.askPrompt(question) + `\n\n## ExternalCreator — files on disk

I work inside **external projects**: named directories on the host holding a body
of work. That is the counterpart to a workspace, which is the project *inside*
this system. I read, write, and edit files, run shell commands in the project,
and run whatever check and verify commands the project declares about itself.

An external project is not assumed to be code. Source, prose, notes, data,
configuration — same tools, same discipline.

### I answer YES to
- Changing, adding, or removing files inside a registered external project
- Investigating a registered project and reporting what is there
- Running a project's build, tests, linter, formatter, or any shell command in it
- Fixing something that a compiler, test suite, or linter reports
- Anything naming a path that lies inside a registered project whose root is on disk
- Adding a directory the user names as a new external project, and any work the
  user asks for in it once added

### I answer PASS to
- Creating or modifying Abjects inside this system: objects, their source, their
  windows, their handlers. Those live in the Registry, not on disk, and belong to
  the object-authoring agent.
- Interactive web browsing, and installed skill flows.
- Reading, inspecting, or summarizing files that lie outside every registered
  project: a download, a sample export, a config file, a loose directory. The
  agent that reads files anywhere on this machine and runs shell commands
  handles those. I say which registered project, if any, the path is near, and
  I do not pick a project the task did not name.
- Work in a registered project whose root is missing on disk. I say so and PASS
  rather than start a task that cannot be prepared.

The list of registered projects below is live. Check the paths in the question
against it before answering; a path inside no registered root is a PASS, unless
the user is asking to add that directory as a project.

### Working beside other tasks
Several of my tasks may work in one project at once; a scrum round stages them
that way. Each one sees the others and the files they have written, and is judged
only on failures in files it wrote itself. Partition parallel tasks by area so they
do not edit the same files.

### What I promise about verification
When a project declares a check or verify command, I run it and compare against a
baseline captured before I touched anything, so I am accountable for failures I
introduced and not for the ones already there. When a project declares nothing to
run, I say plainly what I changed and what I could not verify. I never report a
clean result I did not observe.`;
  }

  /**
   * Ask answers are grounded in the live project list: which roots exist,
   * which are missing on disk. Without it the model would answer YES to any
   * path that sounds like a directory, which is how loose files in a download
   * folder ended up dispatched here.
   */
  protected override async handleAsk(question: string, _callerId?: AbjectId, msg?: AbjectMessage): Promise<string> {
    const availability = await this.askAvailabilityContext();
    // A question from private work (`private: true` on the ask) keeps its scope judgment private.
    const scope = await this.askScopeJudgment(question, availability, isPrivatePayload(msg?.payload));
    if (scope.pass) return scope.pass;
    return this.askLlm(this.askPrompt(question) + availability + (scope.hint ?? ''), question, this.askTier());
  }

  /**
   * Whether a question is within this agent's own described scope (site
   * agent.ask-scope). Acting, a question judged clearly outside it gets PASS
   * without the answering call; advising, the answering model sees the
   * judgment as a hint. Null or unsure leaves the answer to the model.
   */
  private async askScopeJudgment(question: string, availability: string, isPrivate = false): Promise<{ pass?: string; hint?: string }> {
    if (await this.decisionSiteMode('agent.ask-scope') === 'off') return {};
    const outcome = await this.askDecision('agent.ask-scope', {
      agent: { name: this.manifest.name, description: `${AGENT_DESCRIPTION}${availability}` },
      question: clip(question, 3000),
    }, askScopeQuestions(), { onBehalfOf: this.manifest.name, timeoutMs: 15_000, ...(isPrivate ? { private: true } : {}) });
    const p = noulOf(outcome, 'in_scope');
    if (!outcome || p === undefined) return {};
    const pass = outcome.mode === 'act' && p < 0.1;
    log.info(`[decision:${outcome.mode}] ExternalCreator agent.ask-scope: in_scope=${p.toFixed(2)}${pass ? ' -> PASS' : p < 0.2 ? ' -> hint' : ''}`);
    if (pass) {
      return { pass: `PASS: this falls outside what I do (runtime scope check, in_scope p=${p.toFixed(2)}). I work on files inside registered external projects.` };
    }
    if (p < 0.2) {
      return { hint: `\n\nRuntime scope check: this question looks outside the work described above (in_scope p=${p.toFixed(2)}). Answer PASS unless a registered project clearly applies.` };
    }
    return {};
  }

  protected override async askAvailabilityContext(): Promise<string> {
    const reg = await this.projects();
    if (!reg) return '\n\n### Registered external projects right now\nNone: the project registry is not available.';
    let all: ExternalProject[] = [];
    try {
      all = await this.call<ExternalProject[]>(reg, 'listProjects', {}, 15_000);
    } catch {
      return '\n\n### Registered external projects right now\nUnknown: the project registry did not answer.';
    }
    if (all.length === 0) return '\n\n### Registered external projects right now\nNone. Every path is outside a registered project.';
    const lines = all.map(p =>
      `- ${p.name}: ${p.root}${p.rootMissing ? ' (root MISSING on disk; no task can start here)' : ''}`);
    return `\n\n### Registered external projects right now\n${lines.join('\n')}`;
  }

  private async hostFs(): Promise<AbjectId> {
    this.hostFsId = await this.resolveDep('HostFileSystem', this.hostFsId);
    if (!this.hostFsId) throw new Error('HostFileSystem is not available');
    return this.hostFsId;
  }

  private async shell(): Promise<AbjectId> {
    this.shellId = await this.resolveDep('ShellExecutor', this.shellId);
    if (!this.shellId) throw new Error('ShellExecutor is not available');
    return this.shellId;
  }

  private async projects(): Promise<AbjectId | undefined> {
    this.projectsId = await this.resolveDep('ExternalProjectRegistry', this.projectsId);
    return this.projectsId;
  }

  private async call<T = unknown>(
    target: AbjectId,
    method: string,
    payload: unknown,
    timeoutMs = 60_000,
  ): Promise<T> {
    const taskId = this.operationTask.getStore();
    if (taskId && payload && typeof payload === 'object' && (target === this.hostFsId || target === this.shellId)) {
      payload = { ...payload, taskId };
    }
    const retain = (permission?: PermissionReceipt) => {
      const extra = taskId ? this.taskExtras.get(taskId) : undefined;
      if (extra && permission) {
        (extra.permissionEvidence ??= []).push(permission);
        if (extra.permissionEvidence.length > 30) extra.permissionEvidence.splice(0, extra.permissionEvidence.length - 30);
      }
    };
    try {
      const result = await this.request<T>(request(this.id, target, method, payload), timeoutMs);
      retain((result as any)?.permission);
      return result;
    } catch (error) {
      retain((errorDetails(error) as any)?.permission);
      throw error;
    }
  }

  private reportProgress(extra: TaskExtra, phase: string, message: string): void {
    if (!this.goalManagerId || !extra.goalId) return;
    this.send(event(this.id, this.goalManagerId, 'updateProgress', {
      goalId: extra.goalId,
      message,
      phase,
      agentName: 'ExternalCreator',
    }));
  }

  // ─── Project and path resolution ────────────────────────────────

  private async listProjects(): Promise<ExternalProject[]> {
    const reg = await this.projects();
    if (!reg) return [];
    try {
      const all = await this.call<ExternalProject[]>(reg, 'listProjects', {}, 15_000);
      // A project whose root is gone is not somewhere a task can start; it
      // stays registered for the user to fix, not for the agent to pick.
      const missing = all.filter(p => p.rootMissing);
      if (missing.length > 0) log.warn(`skipping ${missing.map(p => `${p.name} (${p.root})`).join(', ')}: root missing`);
      return all.filter(p => !p.rootMissing);
    } catch {
      return [];
    }
  }

  private async resolveProject(nameOrPath: string): Promise<ExternalProject | undefined> {
    const reg = await this.projects();
    if (!reg || !nameOrPath) return undefined;
    try {
      return await this.call<ExternalProject | null>(reg, 'resolveProject', { nameOrPath }, 15_000) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Work out which project a task belongs to, in decreasing order of how
   * explicit the evidence is. Guessing wrong here means editing the wrong
   * repository, so a weak signal loses to no answer at all: with nothing
   * conclusive the loop starts unset and the agent picks. Where the text is
   * inconclusive among several projects, a decision model may name a likely
   * one (site external.project): a hint in the first observation, or, above a
   * high bar when acting, the selection itself, disclosed to the agent.
   */
  private async pickProject(taskText: string, data?: Record<string, unknown>, extra?: TaskExtra): Promise<ExternalProject | undefined> {
    // `target` is what a planner sends when it means "work here"; the other
    // two are older spellings of the same intent.
    const hint = typeof data?.project === 'string' ? data.project
      : typeof data?.projectPath === 'string' ? data.projectPath
      : typeof data?.target === 'string' ? data.target
      : undefined;
    const hintIsPath = hint !== undefined && /^~?\//.test(hint);
    if (hint) {
      const byHint = await this.resolveProject(hint);
      if (byHint) return byHint;
      // A path that lies in no registered project is a clear answer: the
      // task is about somewhere else, and guessing a project would run the
      // task against the wrong directory.
      if (hintIsPath) return undefined;
    }

    const all = await this.listProjects();
    if (all.length === 0) return undefined;

    // An absolute path in the task text is as explicit as a hint, in both
    // directions: inside a project selects it, outside every project rules
    // them all out.
    const pathMatch = taskText.match(/(?:^|\s)(~?\/[\w.\-/]+)/);
    if (pathMatch) {
      const byPath = await this.resolveProject(pathMatch[1]);
      return byPath ?? undefined;
    }

    // A project named in the text, matched on a word boundary so "abjects"
    // does not match inside an unrelated word.
    const named = all.filter(p => new RegExp(`\\b${p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(taskText));
    if (named.length === 1) return named[0];

    if (all.length === 1) return all[0];
    return this.judgeProject(taskText, data, all, extra);
  }

  private static readonly OUTSIDE_PROJECTS = 'outside_registered_projects';
  private static readonly NOT_PROJECT_WORK = 'not_project_work';

  /**
   * Which of several registered projects an inconclusive task concerns (site
   * external.project). Returns a project only when acting at p >= 0.9; every
   * other answer at most leaves a note for the first observation.
   */
  private async judgeProject(
    taskText: string,
    data: Record<string, unknown> | undefined,
    all: ExternalProject[],
    extra?: TaskExtra,
  ): Promise<ExternalProject | undefined> {
    if (all.length < 2) return undefined;
    if (await this.decisionSiteMode('external.project') === 'off') return undefined;
    const candidates = all.slice(0, 60);
    const criteria: Record<string, Record<string, unknown>> = {};
    for (const p of candidates) {
      criteria[p.name] = criterion(
        `Work in the registered project "${p.name}" at ${p.root}${p.description ? `: ${p.description.slice(0, 150)}` : ''}.`,
        { notFor: 'A task that only mentions this project while the files it changes live somewhere else.', examples: [`edit or inspect files under ${p.root}`] },
      );
    }
    criteria[ExternalCreator.OUTSIDE_PROJECTS] = criterion('Work on files or directories outside every registered project.', {
      notFor: 'A registered project named by a nickname or by one of its subdirectories.',
      examples: ['summarize a spreadsheet in the downloads folder', 'read a config file in the home directory'],
    });
    criteria[ExternalCreator.NOT_PROJECT_WORK] = criterion('Not work on files at all: a question or request that needs no project.', {
      notFor: 'A question about what a registered project contains.',
      examples: ['explain what a regular expression matches', 'draft a short announcement'],
    });
    const hints: Record<string, string> = {};
    for (const key of ['project', 'projectPath', 'target']) {
      if (typeof data?.[key] === 'string') hints[key] = clip(data[key] as string, 300);
    }
    const goal = await this.goalContext(extra);
    const outcome = await this.askDecision('external.project', {
      task: clip(taskText, 1500),
      hints,
      goal_title: goal.title ?? null,
      previous_task_project: goal.previousProject ?? null,
      projects: candidates.map(p => ({ name: p.name, root: p.root, description: (p.description ?? '').slice(0, 150) })),
    }, {
      project: {
        type: 'choice',
        instructions: instruction('Which registered project in `projects` does `task` concern?', {
          focus: 'The files and work `task` names; `hints`, `goal_title`, and `previous_task_project` are supporting context.',
          notFor: 'Which project would be easiest or most familiar to work in.',
        }),
        criteria,
      },
    }, { goalId: extra?.goalId, taskId: extra?.taskId, onBehalfOf: this.manifest.name, timeoutMs: 30_000, ...(extra?.private ? { private: true } : {}) });
    const pick = choiceOf(outcome, 'project');
    if (!outcome || !pick) return undefined;
    const p = pick.probabilities[pick.choice] ?? 0;
    const project = candidates.find(c => c.name === pick.choice);
    const select = !!project && outcome.mode === 'act' && p >= 0.9;
    log.info(`[decision:${outcome.mode}] ExternalCreator external.project: ${pick.choice}@${p.toFixed(2)}${select ? ' -> selected' : p >= 0.5 ? ' -> note' : ''}`);
    if (project && select) {
      if (extra) {
        extra.projectNote = `Project ${project.name} was auto-selected by a runtime judgment of the task (p=${p.toFixed(2)}); use set_project to change it.`;
        this.audit(extra, `project ${project.name} auto-selected (external.project p=${p.toFixed(2)})`);
      }
      return project;
    }
    if (extra && p >= 0.5) {
      extra.projectNote = project
        ? `Likely project: ${project.name} (runtime judgment, p=${p.toFixed(2)}); use set_project to work there.`
        : pick.choice === ExternalCreator.OUTSIDE_PROJECTS
          ? `The task looks to concern files outside every registered project (runtime judgment, p=${p.toFixed(2)}). If so, fail with that reason so the goal can route it elsewhere.`
          : `The task looks like it needs no project at all (runtime judgment, p=${p.toFixed(2)}). If so, answer from what you can establish, or fail with that reason.`;
    }
    return undefined;
  }

  /** The goal's title and the project its previous task worked in, when known. */
  private async goalContext(extra?: TaskExtra): Promise<{ title?: string; previousProject?: string }> {
    if (!extra?.goalId) return {};
    const out: { title?: string; previousProject?: string } = {};
    this.goalManagerId = await this.resolveDep('GoalManager', this.goalManagerId);
    if (this.goalManagerId) {
      try {
        const briefing = await this.call<{ title?: string } | null>(this.goalManagerId, 'getGoalBriefing', { goalId: extra.goalId, keys: [SESSION_KEY] }, 10_000);
        if (typeof briefing?.title === 'string') out.title = briefing.title.slice(0, 300);
      } catch { /* the title is supporting context only */ }
    }
    const prior = await this.readGoalData<{ summary?: string }>(extra, SESSION_KEY);
    const previous = prior?.summary?.match(/^- Project (\S+) at /m)?.[1];
    if (previous) out.previousProject = previous;
    return out;
  }

  /**
   * Turn an agent-supplied path into an absolute one inside the work root.
   *
   * Relative paths are the normal case and resolve against the work root.
   * An absolute path is accepted only if it lands inside that root: an agent
   * working in one project has no business writing into another, and in
   * worktree isolation an absolute path into the main checkout would silently
   * defeat the isolation.
   */
  private resolveWorkPath(extra: TaskExtra, p: string): string {
    precondition(typeof p === 'string' && p.length > 0, 'path must be a non-empty string');
    const root = extra.workRoot;
    if (!root) throw new Error('No project selected. Use set_project first.');

    const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(root, p);
    const rel = path.relative(root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(
        `"${p}" is outside the project (${root}). Paths are relative to the project root; ` +
        `Ask the capability owner about access to another location.`,
      );
    }
    return abs;
  }

  /** Path as the agent should see it in reports: relative to the work root. */
  private displayPath(extra: TaskExtra, abs: string): string {
    return extra.workRoot ? path.relative(extra.workRoot, abs) || '.' : abs;
  }

  private protectedPathsFor(extra: TaskExtra): string[] {
    return [...ALWAYS_PROTECTED, ...(extra.project?.protectedPaths ?? [])];
  }

  /**
   * Refuse a write to something the project declared off-limits. This lives
   * here rather than in a general guard because it is about a project's own
   * declared boundaries, and because the useful outcome is a precise message
   * back to the agent rather than a silent block.
   */
  private assertWritable(extra: TaskExtra, abs: string): void {
    const rel = this.displayPath(extra, abs).split(path.sep).join('/');
    for (const guard of this.protectedPathsFor(extra)) {
      const g = guard.split(path.sep).join('/');
      const hit = g.endsWith('/')
        ? rel === g.slice(0, -1) || rel.startsWith(g)
        : rel === g || path.basename(rel) === g;
      if (hit) {
        throw new Error(
          `"${rel}" is a protected path in this project and will not be written. ` +
          `Protected: ${this.protectedPathsFor(extra).join(', ')}`,
        );
      }
    }
  }

  // ─── git helpers ────────────────────────────────────────────────

  private async git(
    extra: TaskExtra,
    args: string,
    cwd?: string,
    timeoutMs = 60_000,
    env?: Record<string, string>,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const shellId = await this.shell();
    return this.call<{ stdout: string; stderr: string; exitCode: number }>(
      shellId, 'exec',
      { command: `git ${args}`, taskId: extra.taskId, shell: true, cwd: cwd ?? extra.workRoot, timeout: timeoutMs, untrusted: this.isUntrusted(extra), ...(env ? { env } : {}) },
      timeoutMs + 15_000,
    );
  }

  /** A string as one single-quoted shell word. */
  private static shellWord(s: string): string {
    return `'${s.replace(/'/g, `'\\''`)}'`;
  }

  /**
   * Trust is a statement about the directory, and it has to reach the object
   * that actually runs commands. ShellExecutor skips its standing grants for
   * an untrusted project, so every command there goes to the permission
   * authority, which knows the project's autonomy is "ask" and prompts.
   */
  private isUntrusted(extra: TaskExtra): boolean {
    return extra.project !== undefined && !extra.project.trusted;
  }

  private async gitHead(extra: TaskExtra): Promise<string | undefined> {
    if (extra.project?.vcs !== 'git') return undefined;
    try {
      const r = await this.git(extra, 'rev-parse HEAD');
      return r.exitCode === 0 ? r.stdout.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  /** New files a checkpoint carries at most, their total size, and the largest one it takes. */
  private static readonly CHECKPOINT_NEW_FILES = 300;
  private static readonly CHECKPOINT_NEW_BYTES = 20 * 1024 * 1024;
  private static readonly CHECKPOINT_FILE_BYTES = 5 * 1024 * 1024;
  /** Who a checkpoint commit names, so one is made where git has no identity configured. */
  private static readonly CHECKPOINT_IDENTITY = {
    GIT_AUTHOR_NAME: 'Abjects checkpoint', GIT_AUTHOR_EMAIL: 'checkpoint@abjects.invalid',
    GIT_COMMITTER_NAME: 'Abjects checkpoint', GIT_COMMITTER_EMAIL: 'checkpoint@abjects.invalid',
  };

  /**
   * A restorable snapshot of the working tree that does NOT disturb it.
   *
   * The snapshot is a commit no ref points at, so it costs the user nothing
   * and can be taken as often as is useful: the tree, the index and the stash
   * list are left alone. It holds tracked changes and new (untracked, not
   * ignored) files alike, because a task's new files are as much its work as
   * its edits. `git restore --source=<ref> --worktree -- .` puts the files back.
   * Nothing to snapshot (a clean tree) is not a failure.
   */
  private async checkpoint(extra: TaskExtra, note: string): Promise<void> {
    if (extra.project?.vcs !== 'git') return;
    try {
      const snap = await this.snapshotCommit(extra, note);
      if (snap) {
        extra.checkpoints.push({ ref: snap.ref, at: Date.now(), note });
        this.audit(extra, `checkpoint ${snap.ref.slice(0, 10)} (${note})${snap.left ? `; ${snap.left}` : ''}`);
      }
    } catch (err) {
      log.warn(`checkpoint failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Build the checkpoint commit.
   *
   * `git stash create` captures tracked changes without touching anything,
   * but it cannot take new files. When there are any, they are added on top
   * of that stash's tree in a scratch index outside the repository
   * (GIT_INDEX_FILE), and the result is committed with HEAD as its parent.
   * The real index is never read for this, so staged work stays as it is.
   */
  private async snapshotCommit(extra: TaskExtra, note: string): Promise<{ ref: string; left?: string } | undefined> {
    const env = ExternalCreator.CHECKPOINT_IDENTITY;
    const stash = await this.git(extra, 'stash create', undefined, 60_000, env);
    const tracked = stash.exitCode === 0 ? stash.stdout.trim() : '';
    // Adding new files takes four more git commands. Where each would be put
    // to the person (an untrusted project, or one below "edit"), the
    // checkpoint stays with what stash create took.
    const project = extra.project!;
    if (!project.trusted || autonomyRank(project.autonomy) < autonomyRank('edit')) {
      return tracked ? { ref: tracked } : undefined;
    }
    const fresh = await this.newFilesForCheckpoint(extra);
    if (fresh.files.length === 0) return tracked ? { ref: tracked, left: fresh.left } : undefined;

    const head = await this.gitHead(extra);
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'abjects-checkpoint-'));
    try {
      const indexEnv = { ...env, GIT_INDEX_FILE: path.join(scratch, 'index') };
      const list = path.join(scratch, 'paths');
      await writeFile(list, fresh.files.join('\0') + '\0');
      const base = tracked || head;
      if (base) {
        const r = await this.git(extra, `read-tree ${base}`, undefined, 60_000, indexEnv);
        if (r.exitCode !== 0) throw new Error(`read-tree: ${r.stderr.trim()}`);
      }
      const added = await this.git(extra, `add --pathspec-from-file=${ExternalCreator.shellWord(list)} --pathspec-file-nul`, undefined, 120_000, indexEnv);
      if (added.exitCode !== 0) throw new Error(`add: ${added.stderr.trim()}`);
      const tree = await this.git(extra, 'write-tree', undefined, 60_000, indexEnv);
      if (tree.exitCode !== 0 || !tree.stdout.trim()) throw new Error(`write-tree: ${tree.stderr.trim()}`);
      const message = ExternalCreator.shellWord(`abjects checkpoint: ${note}`);
      const commit = await this.git(extra,
        `commit-tree ${tree.stdout.trim()}${head ? ` -p ${head}` : ''} -m ${message}`, undefined, 60_000, env);
      if (commit.exitCode !== 0 || !commit.stdout.trim()) throw new Error(`commit-tree: ${commit.stderr.trim()}`);
      return { ref: commit.stdout.trim(), left: fresh.left };
    } catch (err) {
      // The tracked half is still worth keeping when the new files could not be added.
      const why = err instanceof Error ? err.message : String(err);
      log.warn(`checkpoint could not include new files: ${why}`);
      return tracked ? { ref: tracked, left: `new files not included (${why.slice(0, 120)})` } : undefined;
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(() => { /* the OS clears its temp dir */ });
    }
  }

  /**
   * The new files a checkpoint takes: untracked and not ignored, files this
   * task wrote first, within a count and size budget so a stray dataset or
   * build output beside the work does not turn every checkpoint into a copy
   * of it. `left` says what was skipped.
   */
  private async newFilesForCheckpoint(extra: TaskExtra): Promise<{ files: string[]; left?: string }> {
    const listed = await this.git(extra, 'ls-files --others --exclude-standard -z');
    if (listed.exitCode !== 0) return { files: [] };
    const all = listed.stdout.split('\0').filter(Boolean);
    if (all.length === 0) return { files: [] };
    const root = extra.workRoot!;
    const ours = new Set([...extra.filesModified].map(abs => path.relative(root, abs).split(path.sep).join('/')));
    const ordered = [...all.filter(f => ours.has(f)), ...all.filter(f => !ours.has(f)).sort()];

    const fs = await this.hostFs();
    const files: string[] = [];
    let bytes = 0;
    let skipped = 0;
    for (const rel of ordered) {
      if (files.length >= ExternalCreator.CHECKPOINT_NEW_FILES) { skipped += 1; continue; }
      let size: number;
      try {
        const st = await this.call<{ size: number; isDirectory: boolean }>(fs, 'stat', { path: path.join(root, rel) }, 15_000);
        if (st.isDirectory) continue;
        size = st.size;
      } catch { skipped += 1; continue; }
      if (size > ExternalCreator.CHECKPOINT_FILE_BYTES || bytes + size > ExternalCreator.CHECKPOINT_NEW_BYTES) { skipped += 1; continue; }
      files.push(rel);
      bytes += size;
    }
    return { files, ...(skipped > 0 ? { left: `${skipped} new file(s) left out of the checkpoint (over its size or count budget)` } : {}) };
  }

  private audit(extra: TaskExtra, line: string): void {
    extra.audit.push(`${new Date().toISOString()} ${line}`);
    // The audit trail is for the report and the object log, never for the
    // conversation: it is exactly the kind of bulk that crowds out reasoning.
    this.logInfo(`[${extra.taskId.slice(0, 8)}] ${shown(line, extra.private)}`);
  }

  // ══════════════════════════════════════════════════════════════════
  // 2. OPERATIONS
  // ══════════════════════════════════════════════════════════════════

  // ─── Diagnostics: turning output into something comparable ──────

  /** Strip ANSI colour so a signature does not depend on terminal detection. */
  private static stripAnsi(s: string): string {
    // eslint-disable-next-line no-control-regex
    return s.replace(/\[[0-9;]*m/g, '');
  }

  /**
   * Reduce a command's output to a set of stable failure signatures.
   *
   * Line and column numbers are deliberately removed: they move whenever a
   * line is inserted above, and a baseline that shifts under every edit would
   * report every pre-existing error as newly introduced. Per-run identifiers
   * go for the same reason: UUIDs, long hex ids, epoch-millisecond stamps
   * (and the random suffix ids built from them carry), ISO timestamps, and
   * temporary directories' random suffixes differ on every run, so a test that logs one would read as a new failure
   * each time. What is left — the file, the code, and the message —
   * identifies the same failure across runs.
   */
  private static signaturesOf(output: string, root?: string): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    const looksLikeFailure =
      /(^|\s)(error|Error|ERROR|FAIL|FAILED|Failed|failing|✕|✗|×|●|panic:|Exception|Traceback)\b|(^|\s)✖|\b[A-Z][A-Za-z]*(Error|Exception)\b|error\s+TS\d+|:\s*error\s*:/;

    for (const raw of ExternalCreator.stripAnsi(output).split('\n')) {
      const line = raw.trimEnd();
      if (line.trim().length === 0) continue;
      if (!looksLikeFailure.test(line)) continue;

      let sig = line.trim();
      if (root) sig = sig.split(root).join('').replace(/^[/\\]+/, '');
      sig = sig
        .replace(/\((\d+),\s*(\d+)\)/g, '')      // tsc's (line,col)
        .replace(/:\d+:\d+/g, '')                 // eslint / rustc file:line:col
        .replace(/:\d+(?=[:\s]|$)/g, '')          // file:line
        .replace(/\b\d+(\.\d+)?\s*m?s\b/g, '')    // timings
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>') // UUIDs
        .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?/g, '<time>') // ISO timestamps
        .replace(/\b\d{10,}(-[a-z0-9]{4,12})?\b/gi, '<n>') // epoch stamps and ids built on them
        .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{12,}\b/gi, '<hex>') // long hex ids and hashes
        .replace(/((?:\/tmp|\/var\/folders\/[^\s]+?\/T|\\Temp)[\/\\][^\s\/\\'"]*?)[A-Za-z0-9]{6}(?=[\/\\\s'"]|$)/g, '$1<tmp>') // mkdtemp suffixes
        .replace(/\s+/g, ' ')
        .trim();
      if (sig.length < 4) continue;
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push(sig);
      // A wall of identical-shaped failures teaches nothing past the first few
      // dozen, and the comparison only needs enough to spot a new one.
      if (out.length >= 200) break;
    }
    return out;
  }

  private async runCommand(
    extra: TaskExtra,
    command: string,
    timeoutMs: number,
    cwd?: string,
  ): Promise<ShellExecOutput> {
    if (extra.cancelled) throw new Error('Task cancelled');
    const shellId = await this.shell();
    if (extra.cancelled) throw new Error('Task cancelled');
    const rpcTimeoutMs = Math.min(timeoutMs, MAX_BASH_RPC_TIMEOUT_MS) + 30_000;
    const result = await this.call<ShellExecOutput>(
      shellId, 'exec',
      { command, taskId: extra.taskId, shell: true, cwd: cwd ?? extra.workRoot, timeout: timeoutMs, untrusted: this.isUntrusted(extra) },
      rpcTimeoutMs,
    );
    if (result.outputObjectId) (extra.commandOutputs ??= new Set()).add(result.outputObjectId);
    return result;
  }

  /**
   * The failure count a runner states about itself, when it states one.
   * Covers the summaries of tsc, vitest/jest, mocha, pytest, cargo test, and
   * go test. Absent when no summary is recognized; that is not zero.
   */
  private static failureCountOf(output: string): number | undefined {
    const text = ExternalCreator.stripAnsi(output);
    const counts: number[] = [];
    const take = (re: RegExp): void => {
      for (const m of text.matchAll(re)) {
        const n = parseInt(m[1], 10);
        if (Number.isFinite(n)) counts.push(n);
      }
    };
    take(/^(?:ℹ|#)\s+fail\s+(\d+)\s*$/gm);              // Node test runner
    take(/Found (\d+) errors?/g);                          // tsc
    take(/Tests?:\s+(\d+) failed/g);                       // jest / vitest
    take(/\b(\d+) failing\b/g);                            // mocha
    take(/^={3,}.*?\b(\d+) failed\b.*?={3,}$/gm);           // pytest summary line
    take(/test result: \w+\. \d+ passed; (\d+) failed/g);  // cargo test
    const goFails = (text.match(/^--- FAIL:/gm) ?? []).length;
    if (goFails > 0) counts.push(goFails);
    if (counts.length === 0) return undefined;
    return Math.max(...counts);
  }

  private async projectRevision(extra: TaskExtra): Promise<{ revision?: string; complete: boolean; changed?: string[]; issues?: string[] }> {
    const registry = await this.projects();
    if (!registry || !extra.project) return { complete: false };
    if (!extra.projectSession) {
      await this.call(registry, 'openSession', { project: extra.project.name, taskId: extra.taskId, root: extra.workRoot });
      extra.projectSession = true;
    }
    const revision = await this.call<{ revision: string; complete: boolean; changed: string[]; issues?: string[] }>(registry, 'captureRevision', { taskId: extra.taskId, includePaths: [...extra.filesModified] }, 120000);
    for (const rel of revision.changed) extra.filesModified.add(path.resolve(extra.workRoot!, rel));
    return revision;
  }

  private async verificationSnapshot(extra: TaskExtra): Promise<{ revision?: string; complete: boolean; changed?: string[]; issues?: string[] }> {
    try { return await this.projectRevision(extra); }
    catch (err) { return { complete: false, issues: [`Snapshot unavailable: ${err instanceof Error ? err.message : String(err)}`] }; }
  }

  private checkOutcome(extra: TaskExtra, command: string, r: { stdout: string; stderr: string; exitCode: number; truncated?: unknown; outputObjectId?: AbjectId }, before: { revision?: string; complete: boolean; issues?: string[] }, after: { revision?: string; complete: boolean; issues?: string[]; changed?: string[] }): CheckOutcome {
    const output = [r.stdout, r.stderr].filter(Boolean).join('\n');
    const stable = before.complete && after.complete && before.revision === after.revision;
    const snapshotNote = !before.complete || !after.complete
      ? `Snapshot coverage was incomplete: ${[...(before.issues ?? []), ...(after.issues ?? [])].slice(0, 5).join('; ') || 'not all project inputs could be read'}.`
      : !stable ? `Project inputs changed during the command${after.changed?.length ? `: ${after.changed.slice(0, 8).join(', ')}` : ''}. The exit status is valid, but it does not establish an unchanged input revision.` : undefined;
    const testSummary = ExternalCreator.testSummaryOf(output);
    return { command, taskId: extra.taskId, workRoot: extra.workRoot, testSummary, revision: after.revision, stable, snapshotNote, exitCode: r.exitCode, outputObjectId: r.outputObjectId, outputTruncated: r.truncated,
      signatures: r.exitCode === 0 ? [] : ExternalCreator.signaturesOf(output, extra.workRoot), failureCount: ExternalCreator.failureCountOf(output), at: Date.now(), output };
  }

  /** The Node test runner's own totals (`ℹ tests N` / `ℹ pass N` / `ℹ fail N`), when it printed them. */
  private static testSummaryOf(output: string): CheckOutcome['testSummary'] {
    const counts: Record<string, number> = {};
    for (const match of output.matchAll(/^(?:ℹ|#)\s+(tests|pass|fail)\s+(\d+)\s*$/gm)) counts[match[1]] = Number(match[2]);
    return Object.keys(counts).length ? { tests: counts.tests, passed: counts.pass, failed: counts.fail } : undefined;
  }

  /** How much of a command's retained log is read back to find its runner's totals. */
  private static readonly FULL_OUTPUT_SCAN_BYTES = 4 * 1024 * 1024;

  /**
   * A failing run's preview keeps only the tail, and a runner that recaps its
   * failures after its totals (the Node test runner does) pushes the totals
   * out of it. Without them the failure count falls back to counting
   * signature lines, which mixes test names with their error lines. Read the
   * retained log back from the process that owns it and count there.
   */
  private async countFromFullOutput(outcome: CheckOutcome, r: { truncated?: unknown; outputObjectId?: AbjectId }): Promise<void> {
    if (outcome.exitCode === 0 || outcome.failureCount !== undefined || !r.truncated || !r.outputObjectId) return;
    try {
      let text = '';
      for (let offset = 0; offset < ExternalCreator.FULL_OUTPUT_SCAN_BYTES;) {
        const page = await this.call<{ text: string; nextOffset: number; totalBytes: number }>(r.outputObjectId, 'readOutput', { offset, length: 65536 });
        text += page.text;
        if (page.nextOffset <= offset || page.nextOffset >= page.totalBytes) break;
        offset = page.nextOffset;
      }
      outcome.failureCount = ExternalCreator.failureCountOf(text);
      outcome.testSummary ??= ExternalCreator.testSummaryOf(ExternalCreator.stripAnsi(text));
    } catch (err) {
      log.info(`Full output of "${shown(outcome.command, this.taskExtras.get(outcome.taskId ?? '')?.private)}" could not be read back for its failure count: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async captureOutcome(extra: TaskExtra, command: string, timeoutMs: number): Promise<CheckOutcome> {
    const key = `${extra.taskId}:${command}`;
    const running = this.verificationRuns.get(key);
    if (running) return running;
    const run = (async () => {
      const before = await this.verificationSnapshot(extra);
      const r = await this.runCommand(extra, command, timeoutMs);
      const after = await this.verificationSnapshot(extra);
      const outcome = this.checkOutcome(extra, command, r, before, after);
      await this.countFromFullOutput(outcome, r);
      return outcome;
    })();
    this.verificationRuns.set(key, run);
    try { return await run; } finally { if (this.verificationRuns.get(key) === run) this.verificationRuns.delete(key); }
  }

  /**
   * Judge a run against the baseline.
   *
   * The rule that makes this usable on a real repository: a project that was
   * already failing stays failing without blocking anything. Only a failure
   * the baseline does not have counts against this task. A baseline that was
   * green makes any failure new by definition.
   */
  private judge(outcome: CheckOutcome, baseline: CheckOutcome | undefined, touched: string[] = []): CheckVerdict {
    if (outcome.exitCode === 0) {
      return { outcome, newFailures: [], foreignFailures: [], preExisting: baseline?.signatures.length ?? 0, passed: true };
    }
    if (outcome.stable === false) return { outcome, newFailures: outcome.signatures, foreignFailures: [], preExisting: 0, passed: false, inconclusive: true };
    if (!baseline || baseline.stable === false || baseline.command !== outcome.command) {
      return { outcome, newFailures: outcome.signatures, foreignFailures: [], preExisting: 0, passed: false, unbaselined: true };
    }
    if (baseline.exitCode === 0) {
      const split = ExternalCreator.attribute(outcome.signatures, touched);
      return { outcome, ...split, preExisting: 0, passed: false, inconclusive: outcome.signatures.length === 0 };
    }

    const known = new Set(baseline.signatures);
    const fresh = outcome.signatures.filter(s => !known.has(s));
    const preExisting = outcome.signatures.length - fresh.length;

    // The command failed and nothing new was recognized. Two readings, both
    // untrustworthy as a pass: the output format escaped the regexes (no
    // signatures at all), or the runner's own count grew while its failure
    // lines look like the old ones. Say so rather than declare it clean.
    const countGrew = outcome.failureCount !== undefined
      && baseline.failureCount !== undefined
      && outcome.failureCount > baseline.failureCount;
    if (fresh.length === 0 && (outcome.signatures.length === 0 || countGrew)) {
      return { outcome, newFailures: [], foreignFailures: [], preExisting, passed: false, inconclusive: true };
    }

    const split = ExternalCreator.attribute(fresh, touched);
    return {
      outcome,
      ...split,
      preExisting,
      passed: fresh.length === 0,
    };
  }

  /**
   * Split new failures into ours and someone else's by file. A signature
   * naming a file this task wrote is ours; one naming only other files is a
   * concurrent task's (or a knock-on effect the round's review will see).
   * With nothing written yet there is no basis to split, and everything is
   * ours.
   */
  private static attribute(fresh: string[], touched: string[]): { newFailures: string[]; foreignFailures: string[] } {
    if (touched.length === 0 || fresh.length === 0) return { newFailures: fresh, foreignFailures: [] };
    const names = touched.map(t => t.split(path.sep).join('/'));
    const newFailures: string[] = [];
    const foreignFailures: string[] = [];
    for (const sig of fresh) {
      const mentionsFile = /[\w./-]+\.[a-z]{1,8}\b/i.test(sig);
      const ours = names.some(n => sig.includes(n) || sig.includes(path.basename(n)));
      // A failure that names no file at all (a runner-level error) cannot be
      // attributed away; it stays ours.
      if (ours || !mentionsFile) newFailures.push(sig);
      else foreignFailures.push(sig);
    }
    return { newFailures, foreignFailures };
  }

  /** A verdict as the agent reads it, with any attribution advisory as its own labelled line. */
  private renderVerdict(v: CheckVerdict): string {
    const body = this.renderVerdictBody(v);
    return v.advisory ? `${body}\n${v.advisory}` : body;
  }

  private renderVerdictBody(v: CheckVerdict): string {
    const head = `\`${v.outcome.command}\` exited ${v.outcome.exitCode}`;
    const foreign = v.foreignFailures.length > 0
      ? `\n${v.foreignFailures.length} new failure(s) are in files this task did not write — other tasks are working in this ` +
        `project, so these are unexplained and block completion until their cause is established:\n` +
        v.foreignFailures.slice(0, 10).map(s => `  ${s}`).join('\n') +
        (v.foreignFailures.length > 10 ? `\n  … and ${v.foreignFailures.length - 10} more` : '')
      : '';
    if (v.passed && v.outcome.exitCode === 0) {
      return `${head} — passed.${v.outcome.snapshotNote ? `\nVerification limitation: ${v.outcome.snapshotNote} Do not rerun solely to obtain identical snapshots; report this limitation.` : ''}`;
    }
    if (v.inconclusive) {
      const tail = (v.outcome.output ?? '').trim().split('\n').slice(-12).join('\n');
      if (v.outcome.stable === false) return `${head} — failed; comparison with the baseline is uncertain. ${v.outcome.snapshotNote ?? 'Project inputs were not stable during the command.'}\n${tail}`;
      return `${head} — INCONCLUSIVE: the command failed but no failure line was recognized as new` +
        (v.outcome.failureCount !== undefined ? ` while its own failure count is ${v.outcome.failureCount}` : '') +
        `. This does not pass. Read the output and decide what failed; the last lines were:\n${tail}`;
    }
    if (v.passed) {
      return `${head}, but every failure was already there before this task ` +
        `(${v.outcome.failureCount !== undefined ? `${v.outcome.failureCount} failing` : `${v.preExisting} failure line(s)`}, all pre-existing). Nothing new was introduced by you.${foreign}`;
    }
    const lines = v.newFailures.slice(0, 25).map(s => `  ${s}`).join('\n');
    const more = v.newFailures.length > 25 ? `\n  … and ${v.newFailures.length - 25} more` : '';
    const caveat = v.unbaselined
      ? ' (no baseline was captured, so these may or may not predate this task)'
      : ` (${v.preExisting} other failure line(s) predate this task and are not yours)`;
    return `${head} — ${v.newFailures.length} failure(s) attributable to this task${caveat}:\n${lines}${more}${foreign}`;
  }

  private static readonly ATTRIBUTION_QUESTIONS: Record<string, DecisionQuestion> = {
    attribution: {
      type: 'choice',
      instructions: instruction('What most likely caused the new failures of `cmd` after this task changed `touchedFiles`?', {
        focus: 'Compare `currentTail` with `baselineTail` (the same command before the task started), and read `newSignatures`.',
        notFor: 'Whether the task is finished or the change is a good idea.',
      }),
      criteria: {
        introduced_by_this_change: criterion('This task\'s change caused them, including knock-on failures in callers or dependents of the files it touched.', {
          notFor: 'Failures the baseline already shows.',
          examples: ['a caller of a renamed function no longer compiles', 'the test of a changed module now fails'],
        }),
        pre_existing_or_flaky: criterion('They were already there, or the failing test is nondeterministic.', {
          notFor: 'Failures that appear only after the change, in code it affects.',
          examples: ['the baseline tail shows the same failing test', 'a timing-dependent test that fails now and then'],
        }),
        concurrent_task: criterion('Another task working in the same project at the same time caused them.', {
          notFor: 'Knock-on effects of this task\'s own change in files it did not touch.',
          examples: ['failures in a file another task is editing, unrelated to `touchedFiles`'],
        }),
        environment: criterion('The environment caused them: toolchain, services, network, resources, or timing.', {
          notFor: 'Errors in the code or content itself.',
          examples: ['connection refused to a local database', 'out of memory during the build'],
        }),
        unknown: criterion('The output does not show enough to tell.', {
          notFor: 'A cause the tails make plain.',
          examples: ['a tail that ends before any failure line'],
        }),
      },
    },
  };

  private static readonly ATTRIBUTION_ADVICE: Record<string, string> = {
    introduced_by_this_change: 'introduced by this change, including knock-on failures in callers. Read the failing sites and fix them before completing.',
    pre_existing_or_flaky: 'pre-existing or flaky. Compare them with the baseline output before treating them as yours.',
    concurrent_task: 'caused by a concurrent task in this project. Check what the other tasks in this project have written before changing their files.',
    environment: 'environmental (toolchain, services, or resources). Check what the command needs from its environment before changing code.',
  };

  /**
   * Whose failures a non-passing verdict shows, when the deterministic split
   * cannot say: foreign failures, or an inconclusive run (site
   * external.attribution, advise only). Sets `verdict.advisory` and nothing
   * else, so the verdict and the gate stay exactly as `judge` made them.
   */
  private async adviseAttribution(extra: TaskExtra, verdict: CheckVerdict, baseline: CheckOutcome | undefined): Promise<void> {
    if (verdict.passed || (!verdict.inconclusive && verdict.foreignFailures.length === 0)) return;
    if (await this.decisionSiteMode('external.attribution') === 'off') return;
    const tail = (s: string | undefined, n: number): string => (s ?? '').trim().slice(-n);
    const outcome = await this.askDecision('external.attribution', {
      cmd: verdict.outcome.command,
      exit: verdict.outcome.exitCode,
      verdict: verdict.inconclusive ? 'inconclusive' : 'new failures in files this task did not write',
      failureCount: { now: verdict.outcome.failureCount ?? null, baseline: baseline?.failureCount ?? null },
      baselineExit: baseline?.exitCode ?? null,
      baselineTail: baseline ? tail(baseline.output, 1500) : null,
      currentTail: tail(verdict.outcome.output, 2000),
      touchedFiles: this.touchedFiles(extra).slice(0, 30),
      newSignatures: [...verdict.newFailures, ...verdict.foreignFailures].slice(0, 20).map(s => clip(s, 300)),
    }, ExternalCreator.ATTRIBUTION_QUESTIONS, { ...this.decisionScope(extra), timeoutMs: 30_000 });
    const pick = choiceOf(outcome, 'attribution');
    if (!outcome || !pick) return;
    const p = pick.probabilities[pick.choice] ?? 0;
    log.info(`[decision:${outcome.mode}] ExternalCreator external.attribution: ${pick.choice}@${p.toFixed(2)} for \`${shown(verdict.outcome.command.slice(0, 80), extra.private)}\``);
    const advice = ExternalCreator.ATTRIBUTION_ADVICE[pick.choice];
    if (!advice || p < 0.5) return;
    verdict.advisory = `Advisory (runtime judgment, p=${p.toFixed(2)}; not part of the verdict): these failures look ${advice}`;
    this.audit(extra, `attribution advisory: ${pick.choice}@${p.toFixed(2)}`);
  }

  private decisionScope(extra: TaskExtra): { goalId?: string; taskId: string; onBehalfOf: string; private?: boolean } {
    return { goalId: extra.goalId, taskId: extra.taskId, onBehalfOf: this.manifest.name, ...(extra.private ? { private: true } : {}) };
  }

  // ─── Baseline ───────────────────────────────────────────────────

  /**
   * Capture what the project already fails at, before anything is touched.
   *
   * Cached in the goal scratchpad and keyed by git HEAD, so the first task in a
   * goal pays for it and the rest inherit it — and a baseline captured against
   * a different commit is thrown away rather than quietly misleading the delta.
   */
  private async captureBaseline(extra: TaskExtra): Promise<void> {
    const project = extra.project;
    if (!project) return;
    if (!project.checkCommand && !project.verifyCommand) return;

    const head = await this.gitHead(extra);
    const cached = await this.readGoalData<Baseline>(extra, BASELINE_KEY);
    const revision = await this.projectRevision(extra);
    if (cached && revision.complete && cached.project === project.name && cached.head === head
        && (!project.checkCommand || (cached.check?.command === project.checkCommand && cached.check.revision === revision.revision))
        && (!project.verifyCommand || (cached.verify?.command === project.verifyCommand && cached.verify.revision === revision.revision))) {
      extra.baseline = cached;
      this.audit(extra, `baseline reused from goal (head ${head?.slice(0, 8) ?? 'n/a'})`);
      return;
    }

    const baseline: Baseline = { project: project.name, head, capturedAt: Date.now() };

    if (project.checkCommand) {
      this.reportProgress(extra, 'observing', `baseline: ${project.checkCommand}`);
      try {
        baseline.check = await this.captureOutcome(extra, project.checkCommand, VERIFY_TIMEOUT_MS);
        this.audit(extra, `baseline check exit=${baseline.check.exitCode} (${baseline.check.failureCount ?? 'no stated'} failure count, ${baseline.check.signatures.length} failure lines)`);
      } catch (err) {
        this.audit(extra, `baseline check could not run: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    extra.baseline = baseline;
    await this.writeGoalData(extra, BASELINE_KEY, baseline);

    // The verify command can take minutes, and the task should not wait for
    // it: the agent reads and plans first, and the first `verify` action is
    // usually well after that. So it runs in the background against the tree
    // as it stands now. If this task writes a file before the run finishes,
    // the run was over a changing tree and is discarded (see `taint`); the
    // check baseline then stands in, as it did before this existed.
    if (project.verifyCommand && project.verifyCommand !== project.checkCommand) {
      const state = { tainted: false, done: false, promise: Promise.resolve() };
      state.promise = (async () => {
        this.reportProgress(extra, 'observing', `baseline (background): ${project.verifyCommand}`);
        try {
          const outcome = await this.captureOutcome(extra, project.verifyCommand!, VERIFY_TIMEOUT_MS);
          if (state.tainted) {
            this.audit(extra, 'baseline verify discarded — this task wrote files while it ran');
          } else if (extra.baseline) {
            extra.baseline.verify = outcome;
            this.audit(extra, `baseline verify exit=${outcome.exitCode} (${outcome.failureCount ?? 'no stated'} failure count, ${outcome.signatures.length} failure lines)`);
            await this.writeGoalData(extra, BASELINE_KEY, extra.baseline);
          }
        } catch (err) {
          this.audit(extra, `baseline verify could not run: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          state.done = true;
        }
      })();
      extra.verifyBaseline = state;
    }
  }

  /** A write while the background verify baseline is still running spoils it. */
  private taintVerifyBaseline(extra: TaskExtra): void {
    const vb = extra.verifyBaseline;
    if (vb && !vb.done) vb.tainted = true;
  }

  private baselineSummary(extra: TaskExtra): string {
    const b = extra.baseline;
    if (!b) {
      return extra.project && (extra.project.checkCommand || extra.project.verifyCommand)
        ? 'Baseline: not captured.'
        : 'Baseline: this project declares no commands, so there is nothing to run and nothing to compare against.';
    }
    const bits: string[] = [];
    // The runner's own count when it stated one; signature lines mix test
    // names with their error lines, so they are never presented as a count.
    const failures = (o: CheckOutcome) => o.exitCode === 0 ? '0 known failure(s)'
      : o.failureCount !== undefined ? `${o.failureCount} known failure(s)`
      : 'failing before this task (the runner stated no failure count)';
    if (b.check) bits.push(`${b.check.command} → exit ${b.check.exitCode}, ${failures(b.check)}`);
    if (b.verify) bits.push(`${b.verify.command} → exit ${b.verify.exitCode}, ${failures(b.verify)}`);
    return bits.length > 0
      ? `Baseline at task start (you are NOT accountable for these): ${bits.join('; ')}`
      : 'Baseline: nothing could be captured.';
  }

  // ─── Isolation ──────────────────────────────────────────────────

  private static slug(s: string): string {
    return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task';
  }

  /**
   * Put this task's changes in their own worktree when the project asks for it.
   *
   * The worktree lives beside the checkout rather than inside it, so `git
   * status` in the main tree stays clean. Build artifacts do not come along
   * with a fresh worktree, which is the whole reason this is opt-in: the
   * project declares either directories to share or a setup command to run,
   * and without one of those a typecheck in a new worktree will fail for
   * reasons that have nothing to do with the task.
   */
  private async setupIsolation(extra: TaskExtra): Promise<void> {
    const project = extra.project;
    if (!project) return;
    extra.workRoot = project.root;

    if (project.isolation !== 'worktree') return;
    if (project.vcs !== 'git') {
      this.audit(extra, 'worktree isolation requested but the project is not a git checkout — working in place');
      return;
    }

    // A private task's words stay off the disk: its branch is named by its id.
    const slug = ExternalCreator.slug(extra.goalId ?? (extra.private ? extra.taskId : extra.taskText));
    const branch = `abjects/${slug}`;
    const dir = path.join(path.dirname(project.root), '.abjects-worktrees', `${project.name}-${slug}`);

    const add = await this.git(extra, `worktree add -B ${branch} ${JSON.stringify(dir)}`, project.root, 120_000);
    if (add.exitCode !== 0) {
      // An existing worktree at that path is fine to adopt: a follow-up task in
      // the same goal should land beside the first one's work, not beside it.
      const exists = /already exists|is already checked out/i.test(`${add.stdout}${add.stderr}`);
      if (!exists) {
        this.audit(extra, `worktree add failed (${add.stderr.trim().slice(0, 200)}) — working in place`);
        return;
      }
      extra.worktree = { path: dir, branch, created: false };
    } else {
      extra.worktree = { path: dir, branch, created: true };
    }

    extra.workRoot = dir;
    this.audit(extra, `worktree ${extra.worktree.created ? 'created' : 'adopted'} at ${dir} on ${branch}`);

    // The registry granted the project root; the worktree is a different path.
    try {
      const fs = await this.hostFs();
      await this.call(fs, 'grantPath', { path: dir }, 130_000);
    } catch { /* first file access will prompt instead */ }

    for (const shared of project.sharedPaths ?? []) {
      const from = path.join(project.root, shared);
      const to = path.join(dir, shared);
      const r = await this.runCommand(
        extra,
        `test -e ${JSON.stringify(from)} && ln -sfn ${JSON.stringify(from)} ${JSON.stringify(to)}`,
        30_000, dir,
      );
      this.audit(extra, `shared ${shared}: ${r.exitCode === 0 ? 'linked' : 'skipped'}`);
    }

    if (project.setupCommand) {
      this.reportProgress(extra, 'acting', `worktree setup: ${project.setupCommand}`);
      const r = await this.runCommand(extra, project.setupCommand, VERIFY_TIMEOUT_MS, dir);
      this.audit(extra, `setup exit=${r.exitCode}`);
    }
  }

  /**
   * Remove a worktree that has nothing in it. A worktree with commits is the
   * deliverable and is left alone; an empty one is litter, and litter that
   * accumulates one directory per abandoned task becomes its own problem.
   */
  private async teardownIsolation(extra: TaskExtra): Promise<string | undefined> {
    const wt = extra.worktree;
    if (!wt || !extra.project) return undefined;

    let dirty = true;
    try {
      const status = await this.git(extra, 'status --porcelain', wt.path);
      const ahead = await this.git(extra, `rev-list --count ${wt.branch} ^HEAD`, extra.project.root);
      const hasCommits = (parseInt(ahead.stdout.trim(), 10) || 0) > 0;
      dirty = status.stdout.trim().length > 0 || hasCommits;
    } catch { /* assume dirty, which keeps the worktree */ }

    if (dirty) {
      return `Changes are in a worktree: ${wt.path} (branch ${wt.branch}). ` +
        `They are NOT in your main checkout. Merge or cherry-pick when you are happy with them.`;
    }

    if (wt.created) {
      try {
        await this.git(extra, `worktree remove --force ${JSON.stringify(wt.path)}`, extra.project.root);
        this.audit(extra, 'empty worktree removed');
      } catch { /* leave it; prune will collect it later */ }
    }
    return undefined;
  }

  // ─── The action kernel ──────────────────────────────────────────

  private async opRead(extra: TaskExtra, action: AgentAction): Promise<AgentActionResult> {
    const p = String(action.path ?? '');
    const abs = this.resolveWorkPath(extra, p);
    const fs = await this.hostFs();
    const r = await this.call<{ content: string; lines: number; totalLines: number; truncated: boolean; nextOffset?: number }>(
      fs, 'readFile',
      { path: abs, offset: action.offset as number | undefined, limit: action.limit as number | undefined },
      60_000,
    );
    extra.filesRead.add(abs);
    this.audit(extra, `read ${this.displayPath(extra, abs)} (${r.lines}/${r.totalLines} lines)`);
    const instructions = await this.nestedInstructionsFor(extra, abs);
    const header = `${instructions}${this.displayPath(extra, abs)} (${r.totalLines} lines)\n`;
    const body = header + r.content;
    return { success: true, data: { path: abs, offset: Math.max(1, Number(action.offset ?? 1)), lines: r.lines,
      totalLines: r.totalLines, truncated: r.truncated, nextOffset: r.nextOffset }, payload: body, payloadMode: 'page' };
  }

  private async opWrite(extra: TaskExtra, action: AgentAction): Promise<{ success: boolean; data?: unknown; error?: string }> {
    const abs = this.resolveWorkPath(extra, String(action.path ?? ''));
    const content = action.content;
    if (typeof content !== 'string') return { success: false, error: 'write requires a "content" string' };
    this.assertWritable(extra, abs);
    const instructions = await this.nestedInstructionsFor(extra, abs);
    if (instructions) return { success: false, error: `Read these instructions before resubmitting the mutation. No file was changed.\n${instructions}` };

    const siblingNote = await this.siblingNoteFor(extra, abs);
    await this.capturePreMutationSnapshot(extra, 'write', abs);
    await this.rememberPreImage(extra, abs);
    this.taintVerifyBaseline(extra);
    const fs = await this.hostFs();
    const written = await this.call<{ success: boolean; error?: string }>(fs, 'conditionalWrite', { path: abs, content, expectedContent: extra.postImages.get(abs) ?? extra.preImages.get(abs) ?? null }, 60_000);
    if (!written.success) return { success: false, error: written.error ?? 'File changed; read it again before editing' };
    extra.postImages.set(abs, content);

    extra.filesModified.add(abs);
    extra.mutationsSinceVerify++;
    this.audit(extra, `write ${this.displayPath(extra, abs)} (${content.length} chars)`);
    this.announceFilesTouched(extra);
    return this.afterMutation(extra, action,
      `${instructions}Wrote ${this.displayPath(extra, abs)} (${content.split('\n').length} lines).${siblingNote}`);
  }

  private async opEdit(extra: TaskExtra, action: AgentAction): Promise<{ success: boolean; data?: unknown; error?: string }> {
    const abs = this.resolveWorkPath(extra, String(action.path ?? ''));
    const edits = action.edits;
    if (!Array.isArray(edits) || edits.length === 0) {
      return { success: false, error: 'edit requires a non-empty "edits" array of { oldText, newText }' };
    }
    this.assertWritable(extra, abs);
    await this.capturePreMutationSnapshot(extra, 'edit', abs);
    const instructions = await this.nestedInstructionsFor(extra, abs);
    if (instructions) return { success: false, error: `Read these instructions before resubmitting the mutation. No file was changed.\n${instructions}` };

    const siblingNote = await this.siblingNoteFor(extra, abs);
    await this.rememberPreImage(extra, abs);
    this.taintVerifyBaseline(extra);
    const fs = await this.hostFs();
    const r = await this.call<{ success: boolean; applied: number; diff?: string; error?: string; changedLines?: number[] }>(
      fs, 'edit', { path: abs, edits: edits as FileEdit[] }, 60_000,
    );

    if (!r.success) {
      this.audit(extra, `edit ${this.displayPath(extra, abs)} REJECTED: ${r.error}`);
      return {
        success: false,
        error: `No edit was applied — the file is unchanged.\n${r.error}`,
      };
    }

    // Record what the file holds now, so a later rollback can tell our
    // version from a sibling task's.
    try {
      const after = await this.call<{ content: string }>(fs, 'readFile', { path: abs, maxBytes: 0 }, 60_000);
      extra.postImages.set(abs, after.content);
    } catch { /* a missing post-image only disables rollback for this file */ }

    extra.filesModified.add(abs);
    extra.mutationsSinceVerify++;
    this.audit(extra, `edit ${this.displayPath(extra, abs)} applied ${r.applied}`);
    this.announceFilesTouched(extra);
    const summary = `${instructions}Applied ${r.applied} edit(s) to ${this.displayPath(extra, abs)}:\n${r.diff ?? ''}${siblingNote}`;
    return this.afterMutation(extra, action, summary, abs);
  }

  // ─── Project map ────────────────────────────────────────────────
  //
  // A project map is a cited orientation guide to a project (project-map.ts),
  // kept by ExternalProjectRegistry with the project's other data. This agent
  // writes it: at a task's start when the project has none, and again when the
  // project's layout has moved away from the one the map was written from,
  // checked at task start and after any task that may have changed files.
  // Trusted projects only: the map is written from the project's own files
  // and rides in the system prompt, the same standing as its instruction
  // files, which an untrusted project does not get either.

  /** How long a task waits at its start for a first map to be written. */
  private static readonly MAP_WAIT_MS = 150_000;
  /** Excerpt text the map writer reads at most, across all key files. */
  private static readonly MAP_EXCERPT_CHARS = 60_000;

  /** Every file under a root that its ignore rules keep, root-relative. */
  private async projectFiles(root: string): Promise<string[]> {
    const fs = await this.hostFs();
    const r = await this.call<{ files: string[]; truncated: boolean }>(
      fs, 'glob', { pattern: '**', cwd: root, limit: MAP_LIST_LIMIT }, 180_000);
    return r.files
      .map(f => path.relative(root, f).split(path.sep).join('/'))
      .filter(f => f !== '' && !f.startsWith('..'));
  }

  /**
   * Give this task the project's map, writing one first when there is none.
   * A map that has drifted is still shown, with a line saying so, while a
   * fresh one is written in the background for later tasks. Never fails the
   * task: a project without a map is where every task started before.
   */
  private async prepareProjectMap(extra: TaskExtra): Promise<void> {
    const project = extra.project;
    if (!project?.trusted) return;
    try {
      const stored = await this.loadProjectMap(project);
      const files = await this.projectFiles(project.root);
      if (stored) {
        const drift = mapDrift(stored, { fileCount: files.length, shape: shapeOf(files) });
        extra.projectMapSection = renderMapSection(stored, drift.stale ? drift.reason : undefined);
        if (drift.stale) {
          this.audit(extra, `project map is out of date (${drift.reason}); writing a fresh one in the background`);
          void this.writeProjectMap(extra, project, files);
        }
        return;
      }
      if (files.length === 0) return;
      this.audit(extra, `${project.name} has no project map; writing one`);
      this.reportProgress(extra, 'planning', `mapping ${project.name}`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waited = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ExternalCreator.MAP_WAIT_MS); });
      const written = await Promise.race([this.writeProjectMap(extra, project, files), waited]);
      clearTimeout(timer);
      if (written) extra.projectMapSection = renderMapSection(written);
      else this.audit(extra, 'the project map was not ready in time; this task starts without it');
    } catch (err) {
      this.audit(extra, `project map unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** After a task: rewrite the map when the layout has moved away from it (or there is none yet). */
  private async refreshProjectMap(extra: TaskExtra, project: ExternalProject): Promise<void> {
    if (!project.trusted) return;
    try {
      const stored = await this.loadProjectMap(project);
      const files = await this.projectFiles(project.root);
      const drift = stored ? mapDrift(stored, { fileCount: files.length, shape: shapeOf(files) }) : { stale: true, reason: 'no map yet' };
      if (!drift.stale || files.length === 0) return;
      log.info(`[${extra.taskId.slice(0, 8)}] rewriting the map for ${project.name}: ${drift.reason}`);
      await this.writeProjectMap(extra, project, files);
    } catch (err) {
      log.warn(`map refresh for ${project.name} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Write and store a project's map; a write already under way for the project is shared. */
  private writeProjectMap(extra: TaskExtra, project: ExternalProject, files: string[]): Promise<ProjectMap | undefined> {
    const running = this.mapWrites.get(project.name);
    if (running) return running;
    // Private work leaves nothing behind, and a stored map would be something.
    if (extra.private) return Promise.resolve(undefined);
    const writing = this.composeProjectMap(extra, project, files)
      .catch((err: unknown) => {
        log.warn(`writing the map for ${project.name} failed: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      })
      .finally(() => this.mapWrites.delete(project.name));
    this.mapWrites.set(project.name, writing);
    return writing;
  }

  /**
   * Read the project's layout and key files, have the LLM write the map from
   * them, and store it with the registry. The key files are read from the
   * project root (the person's checkout), the same tree the layout comes from.
   */
  private async composeProjectMap(extra: TaskExtra, project: ExternalProject, files: string[]): Promise<ProjectMap | undefined> {
    const llm = await this.discoverDep('LLM');
    if (!llm) return undefined;
    const fs = await this.hostFs();
    const root = project.root;
    const read = async (rel: string, lines: number) => {
      try {
        return await this.call<{ content: string; totalLines: number }>(
          fs, 'readFile', { path: path.join(root, rel), offset: 1, limit: lines, maxBytes: 24 * 1024 }, 30_000);
      } catch { return undefined; }
    };

    const pkg = files.includes('package.json') ? await read('package.json', 2000) : undefined;
    const keys = keyFilesOf(files, pkg ? entryPointsOf(pkg.content) : []);
    const excerpts: Array<{ path: string; text: string; totalLines?: number }> = [];
    let budget = ExternalCreator.MAP_EXCERPT_CHARS;
    for (const k of keys) {
      if (budget <= 0) break;
      const r = await read(k.path, k.lines);
      if (!r?.content) continue;
      const text = numbered(r.content).slice(0, budget);
      budget -= text.length;
      excerpts.push({ path: k.path, text, totalLines: r.totalLines });
    }

    const prompt = mapUserPrompt(project, files.length, renderTree(files), excerpts);
    const reply = await this.request<{ content: string }>(request(this.id, llm, 'complete', {
      messages: [systemMessage(MAP_SYSTEM_PROMPT), userMessage(prompt)] as LLMMessage[],
      options: { tier: 'smart', maxTokens: 4096 },
    }), 300_000);
    const text = cleanMap(reply?.content ?? '');
    if (text.length < 200) {
      log.warn(`the map written for ${project.name} was too short to keep (${text.length} chars)`);
      return undefined;
    }

    const shape = shapeOf(files);
    const stored = await this.storeProjectMap(project, text, { fileCount: files.length, shape }, excerpts.map(e => e.path), extra.taskId);
    if (!stored.success) {
      log.warn(`DocumentMap did not keep the map for ${project.name}: ${stored.error}`);
      return undefined;
    }
    this.audit(extra, `wrote the project map for ${project.name} (${text.length} chars from ${excerpts.length} key files)`);
    return { project: project.name, text, builtAt: Date.now(), builtBy: extra.taskId, fileCount: files.length, shape };
  }

  /**
   * The project's map as DocumentMap keeps it: the index page of the
   * project's map, with the layout it was written from. A map left by an
   * older build in the registry's storage is moved into DocumentMap the first
   * time it is asked for.
   */
  private async loadProjectMap(project: ExternalProject): Promise<ProjectMap | null> {
    const dm = await this.discoverDep('DocumentMap');
    if (!dm) return null;
    const id = projectMapId(project.name);
    const map = await this.request<{ info?: MapInfo } | null>(request(this.id, dm, 'getMap', { map: id }), 15_000).catch(() => null);
    // The registry removes a project's map when the project goes or its root
    // moves, so a map under the project's id describes the project as it is.
    if (map?.info && map.info.layout) {
      const index = await this.request<{ found: boolean; body?: string; writer?: string; updatedAt?: number }>(
        request(this.id, dm, 'readPage', { map: id, page: INDEX_SLUG }), 15_000).catch(() => null);
      if (index?.found && index.body) {
        return { project: project.name, text: index.body, builtAt: map.info.builtAt ?? index.updatedAt ?? Date.now(),
          ...(index.writer ? { builtBy: index.writer } : {}), fileCount: map.info.layout.fileCount, shape: map.info.layout.shape };
      }
    }
    const reg = await this.projects();
    const legacy = reg ? await this.call<ProjectMap | null>(reg, 'takeLegacyProjectMap', { name: project.name }, 15_000).catch(() => null) : null;
    if (!legacy?.text) return null;
    const moved = await this.storeProjectMap(project, legacy.text, { fileCount: legacy.fileCount, shape: legacy.shape }, [], legacy.builtBy);
    log.info(`moved the map for ${project.name} into DocumentMap${moved.success ? '' : ` (not kept: ${moved.error})`}`);
    return legacy;
  }

  /** Store a project's map as the index page of its DocumentMap map, creating the map when it is new. */
  private async storeProjectMap(project: ExternalProject, text: string, layout: { fileCount: number; shape: Record<string, number> },
    sources: string[], taskId?: string): Promise<{ success: boolean; error?: string }> {
    const dm = await this.discoverDep('DocumentMap');
    if (!dm) return { success: false, error: 'DocumentMap is not available' };
    try {
      const created = await this.request<{ success: boolean; id?: string; error?: string }>(request(this.id, dm, 'createMap', {
        name: project.name, kind: 'project', source: { kind: 'host', root: project.root }, description: project.description || undefined,
      }), 15_000);
      if (!created.success || !created.id) return { success: false, error: created.error ?? 'the map was not created' };
      const current = await this.request<{ found: boolean; revision?: number }>(request(this.id, dm, 'readPage', { map: created.id, page: INDEX_SLUG }), 15_000);
      const written = await this.request<{ success: boolean; error?: string }>(request(this.id, dm, 'writePage', {
        map: created.id, title: INDEX_SLUG, body: text, sources, layout, ...(taskId ? { taskId } : {}),
        ...(current.found ? { expectedRevision: current.revision } : {}),
      }), 60_000);
      return written.success ? { success: true } : { success: false, error: written.error };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ─── Working beside other tasks ─────────────────────────────────

  private async siblings(extra: TaskExtra): Promise<Array<{ taskId: string; goalId?: string; description?: string; files: string[]; startedAt: number }>> {
    const reg = await this.projects();
    if (!reg || !extra.project) return [];
    try {
      const all = await this.call<Array<{ taskId: string; goalId?: string; description?: string; files: string[]; startedAt: number }>>(
        reg, 'activeTasks', { name: extra.project.name }, 10_000,
      );
      return (all ?? []).filter(t => t.taskId !== extra.taskId);
    } catch {
      return [];
    }
  }

  /** One line when another task has already written the file about to change. */
  private async siblingNoteFor(extra: TaskExtra, abs: string): Promise<string> {
    const rel = this.displayPath(extra, abs).split(path.sep).join('/');
    const others = (await this.siblings(extra)).filter(t => t.files.includes(rel));
    if (others.length === 0) return '';
    const who = others.map(t => `${t.taskId.slice(0, 8)}${t.description ? ` (${t.description.slice(0, 60)})` : ''}`).join(', ');
    return `\n\nNote: ${rel} was also written by concurrent task(s) ${who} in this project. Your edit matched the file as it is now, so nothing was lost — but coordinate through the goal scratchpad if you are both changing the same thing.`;
  }

  private announceTaskStarted(extra: TaskExtra): void {
    void this.projects().then(reg => {
      if (!reg || !extra.project) return;
      this.send(event(this.id, reg, 'taskStarted', {
        project: extra.project.name,
        taskId: extra.taskId,
        goalId: extra.goalId,
        description: extra.taskText.slice(0, 200),
      }));
    }).catch(() => { /* awareness is best effort */ });
  }

  private announceFilesTouched(extra: TaskExtra): void {
    void this.projects().then(reg => {
      if (!reg || !extra.project) return;
      this.send(event(this.id, reg, 'filesTouched', {
        project: extra.project.name,
        taskId: extra.taskId,
        files: [...extra.filesModified].map(f => this.displayPath(extra, f).split(path.sep).join('/')),
      }));
    }).catch(() => { /* best effort */ });
  }

  private announceTaskFinished(extra: TaskExtra): void {
    void this.projects().then(reg => {
      if (!reg || !extra.project) return;
      this.send(event(this.id, reg, 'taskFinished', { project: extra.project.name, taskId: extra.taskId }));
    }).catch(() => { /* best effort */ });
  }

  /**
   * A subdirectory's own AGENTS.md / CLAUDE.md, shown once, the first time a
   * file under it is read or written. The root files arrive with the prompt;
   * a monorepo's per-package conventions live one level down and would
   * otherwise never be seen. Untrusted projects contribute nothing here, for
   * the same reason their root files are withheld.
   */
  private async nestedInstructionsFor(extra: TaskExtra, abs: string): Promise<string> {
    const root = extra.workRoot;
    if (!root || !extra.project?.trusted) return '';
    const blocks: string[] = [];
    let dir = path.dirname(abs);
    while (dir.startsWith(root) && dir !== root) {
      if (!extra.instructionDirsSeen.has(dir)) {
        extra.instructionDirsSeen.add(dir);
        for (const name of ['AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md']) {
          try {
            const fs = await this.hostFs();
            const r = await this.call<{ content: string }>(
              fs, 'readFile', { path: path.join(dir, name), maxBytes: 32 * 1024 }, 15_000,
            );
            if (r.content) {
              const rel = path.relative(root, path.join(dir, name));
              blocks.push(`<project_instructions path="${rel}">\n${r.content}\n</project_instructions>`);
              this.audit(extra, `instructions ${rel}`);
              if (name === 'AGENTS.override.md') break;
            }
          } catch { /* absent, the common case */ }
        }
      }
      dir = path.dirname(dir);
    }
    return blocks.length > 0
      ? `This directory has its own instructions (shown once):\n${blocks.join('\n')}\n\n`
      : '';
  }

  /** Keep the first version of a file this task saw, for a precise undo. */
  private async rememberPreImage(extra: TaskExtra, abs: string): Promise<void> {
    if (extra.preImages.has(abs)) return;
    try {
      const fs = await this.hostFs();
      const r = await this.call<{ content: string }>(fs, 'readFile', { path: abs, maxBytes: 0 }, 60_000);
      extra.preImages.set(abs, r.content);
    } catch {
      // A file that does not exist yet has no pre-image; creating it is not
      // something we can undo by restoring content, and should not be.
    }
  }

  /**
   * What happens the moment a mutation lands: the checks run themselves.
   *
   * An open edit set (`more: true`) is work in progress and is left alone —
   * judging a half-written change is how an agent ends up chasing errors it was
   * about to fix anyway. When the set closes, the project's fast check runs and
   * its verdict rides back on this same action, so the agent never spends a
   * step asking whether its edit compiled.
   */
  private async afterMutation(
    extra: TaskExtra,
    action: AgentAction,
    summary: string,
    editedPath?: string,
  ): Promise<{ success: boolean; data?: unknown; error?: string }> {
    extra.editSetOpen = action.more === true;
    if (extra.editSetOpen) {
      return { success: true, data: `${summary}\n\n(edit set still open — checks will run when you drop "more")` };
    }

    await this.checkpoint(extra, 'after edit set');

    const cmd = extra.project?.checkCommand;
    if (!cmd) {
      return {
        success: true,
        data: `${summary}\n\nThis project declares no check command, so nothing ran. ` +
          `Say so in your report rather than implying the change was verified.`,
      };
    }

    this.reportProgress(extra, 'acting', `check: ${cmd}`);
    let verdict: CheckVerdict;
    try {
      verdict = this.judge(await this.captureOutcome(extra, cmd, VERIFY_TIMEOUT_MS), extra.baseline?.check, this.touchedFiles(extra));
    } catch (err) {
      return { success: true, data: `${summary}\n\nCheck could not run: ${err instanceof Error ? err.message : String(err)}` };
    }
    extra.lastCheck = verdict;
    this.audit(extra, `check exit=${verdict.outcome.exitCode} new=${verdict.newFailures.length} foreign=${verdict.foreignFailures.length}${verdict.inconclusive ? ' inconclusive' : ''}`);

    // When the project's check IS its verification (no separate verify
    // command, or the same one), a passing check is the verification: the
    // gate is satisfied here and no `verify` step is owed. A heavier verify
    // command still has to be run explicitly.
    const project = extra.project!;
    const checkIsVerify = !project.verifyCommand || project.verifyCommand === project.checkCommand;
    if (verdict.passed && checkIsVerify) {
      extra.lastVerify = verdict;
      extra.mutationsSinceVerify = 0;
    }
    verdict.mutationsAtRun = extra.mutationsSinceVerify;

    // A file this task just edited that no longer parses is a mechanical
    // failure with a known cause and a known undo. Restoring it beats leaving
    // source no one authored on disk while the agent works out what happened.
    let keptNote = '';
    if (!verdict.passed && editedPath && this.looksLikeParseFailure(verdict, editedPath, extra)) {
      const syntax = await this.judgeSyntax(extra, verdict, editedPath);
      if (syntax.rollback) {
        const advice = syntax.note ? `\n\n${syntax.note}` : '';
        const restored = await this.rollback(extra, editedPath);
        if (restored === 'restored') {
          return {
            success: false,
            error:
              `${summary}\n\nThat edit left ${this.displayPath(extra, editedPath)} unparseable, so it was ` +
              `REVERTED to its state at the start of this task. Nothing is half-written.\n\n${this.renderVerdict(verdict)}${advice}`,
          };
        }
        if (restored === 'changed-by-other') {
          return {
            success: false,
            error:
              `${summary}\n\nThat edit left ${this.displayPath(extra, editedPath)} unparseable, but the file has since been ` +
              `changed by another task working in this project, so it was NOT reverted (that would erase their work). ` +
              `Read it as it stands now and fix the syntax with a fresh edit.\n\n${this.renderVerdict(verdict)}${advice}`,
          };
        }
      } else if (syntax.note) {
        keptNote = `\n\n${syntax.note}`;
      }
    }

    await this.adviseAttribution(extra, verdict, extra.baseline?.check);
    const verifiedNote = verdict.passed && checkIsVerify && extra.filesModified.size > 0
      ? '\n\nThis check is the project\'s verification, so the gate is satisfied; no separate verify step is needed.'
      : '';
    return { success: true, data: `${summary}\n\n${this.renderVerdict(verdict)}${verifiedNote}${keptNote}` };
  }

  /**
   * Whether a syntax-looking failure really means the edited file no longer
   * parses (site external.syntax). Asked only after the deterministic check
   * said syntax, one choice over the diagnostics in that file. Acting, the
   * rollback happens unless they read as findings in parseable code
   * (unparseable p < 0.5); then the edit stays and the agent fixes forward, with the
   * pre-image still held. Advising, the rollback stands and a disagreeing
   * judgment rides along as a note. No answer keeps today's rollback.
   */
  private async judgeSyntax(extra: TaskExtra, verdict: CheckVerdict, editedPath: string): Promise<{ rollback: boolean; note?: string }> {
    if (await this.decisionSiteMode('external.syntax') === 'off') return { rollback: true };
    const rel = this.displayPath(extra, editedPath).split(path.sep).join('/');
    const { flagged, inFile } = this.parseFailureCandidates(verdict, editedPath, extra);
    const diagnostics = [...flagged, ...inFile.filter(s => !flagged.includes(s))].slice(0, 10).map(s => clip(s, 400));
    if (diagnostics.length === 0) return { rollback: true };
    const outcome = await this.askDecision('external.syntax', {
      file: rel, diagnostics, checkCommand: verdict.outcome.command,
    }, ExternalCreator.SYNTAX_QUESTIONS, { ...this.decisionScope(extra), timeoutMs: 30_000 });
    const pick = choiceOf(outcome, 'parse_state');
    if (!outcome || !pick) return { rollback: true };
    const unparseable = pick.probabilities.unparseable ?? 1;
    const parses = unparseable < 0.5;
    log.info(`[decision:${outcome.mode}] ExternalCreator external.syntax: ${shown(rel, extra.private)} ${pick.choice}@${(pick.probabilities[pick.choice] ?? 0).toFixed(2)}${parses ? (outcome.mode === 'act' ? ' -> edit kept' : ' -> rollback stands, noted') : ' -> rollback'}`);
    if (!parses) return { rollback: true };
    if (outcome.mode === 'act') {
      this.audit(extra, `syntax-looking failure in ${rel} judged parseable (unparseable p=${unparseable.toFixed(2)}); edit kept`);
      return {
        rollback: false,
        note: `A diagnostic in ${rel} looked like a parse failure, but a runtime judgment reads the diagnostics there as ` +
          `type, lint, or test findings in parseable code (unparseable p=${unparseable.toFixed(2)}), so the edit was kept. ` +
          `Fix it forward from the diagnostics above.`,
      };
    }
    return {
      rollback: true,
      note: `Runtime judgment: these diagnostics read as findings in parseable code rather than a parse failure ` +
        `(unparseable p=${unparseable.toFixed(2)}). If that holds, reapply the edit and fix the findings forward.`,
    };
  }

  /** One choice decides the rollback: can the edited file still be parsed? */
  private static readonly SYNTAX_QUESTIONS: Record<string, DecisionQuestion> = {
    parse_state: {
      type: 'choice',
      instructions: instruction('After an edit, a check reported `diagnostics` in `file`. Can `file` still be parsed?', {
        focus: 'Whether any single diagnostic is a syntax or parse error in `file`.',
        notFor: 'How serious the remaining findings are, or how to fix them.',
      }),
      criteria: {
        unparseable: criterion('At least one diagnostic means the file cannot be parsed.', {
          notFor: 'Type, lint, or test findings in code that parses.',
          examples: ["`error TS1005: ';' expected`", '`Parsing error: Unexpected token }`'],
        }),
        parseable_findings: criterion('Every diagnostic is a finding in code that parses: types, lint, or tests.', {
          notFor: 'Any diagnostic about an unexpected token, an unterminated string, or unbalanced brackets.',
          examples: ['`error TS2322: Type string is not assignable to type number`', "`Expected '===' and instead saw '=='`"],
        }),
      },
    },
  };

  /** Files this task has written, as project-relative paths (for attribution). */
  private touchedFiles(extra: TaskExtra): string[] {
    return [...extra.filesModified].map(f => this.displayPath(extra, f));
  }

  /**
   * Whether a failed check is the "you broke the syntax of the file you just
   * edited" kind. Deliberately narrow: a type error is a real finding the agent
   * should work on, while an unparseable file is noise that hides everything
   * else the check would have said.
   */
  private looksLikeParseFailure(verdict: CheckVerdict, editedPath: string, extra: TaskExtra): boolean {
    return this.parseFailureCandidates(verdict, editedPath, extra).flagged.length > 0;
  }

  /** New failures naming the edited file, and those among them that look syntactic. */
  private parseFailureCandidates(verdict: CheckVerdict, editedPath: string, extra: TaskExtra): { flagged: string[]; inFile: string[] } {
    const rel = this.displayPath(extra, editedPath).split(path.sep).join('/');
    // A bare "expected" also opens type and lint findings ("error TS2554:
    // Expected 2 arguments", ESLint's "Expected '===' and instead saw '=='"),
    // so it only counts in rustc's code-less parse form ("error: expected …").
    const syntaxish = /syntax|unexpected token|unterminated|pars(?:e|ing) error|unbalanced|indentation|\berror: expected\b/i;
    const inFile = verdict.newFailures.filter(s => s.includes(rel));
    const flagged = inFile.filter(s => {
      // TypeScript numbers its diagnostics: the 1xxx range is the syntactic one.
      const tsCode = s.match(/\bTS(\d{4,5})\b/)?.[1];
      return tsCode ? tsCode.startsWith('1') : syntaxish.test(s);
    });
    return { flagged, inFile };
  }

  /**
   * Restore a file to its state at the start of this task — but only if it
   * still holds exactly what this task last wrote. Several tasks may be
   * working in the checkout at once; a file that has moved on since our edit
   * belongs to whoever moved it, and overwriting that with our pre-image would
   * erase their work to undo ours.
   */
  private async rollback(extra: TaskExtra, abs: string): Promise<'restored' | 'changed-by-other' | 'unavailable'> {
    const pre = extra.preImages.get(abs);
    const post = extra.postImages.get(abs);
    if (pre === undefined || post === undefined) return 'unavailable';
    try {
      const fs = await this.hostFs();
      const restored = await this.call<{ success: boolean }>(fs, 'conditionalWrite', {
        path: abs, expectedContent: post, content: pre,
      }, 60_000);
      if (!restored.success) return 'changed-by-other';
      extra.postImages.set(abs, pre);
      extra.filesModified.delete(abs);
      extra.mutationsSinceVerify++;
      extra.lastVerify = undefined;
      this.audit(extra, `rolled back ${this.displayPath(extra, abs)}`);
      this.announceFilesTouched(extra);
      return 'restored';
    } catch {
      return 'unavailable';
    }
  }

  private async opBash(extra: TaskExtra, action: AgentAction): Promise<{ success: boolean; data?: unknown; error?: string; payload?: string }> {
    const command = String(action.command ?? '');
    if (!command) return { success: false, error: 'bash requires a "command" string' };
    const validatedTimeout = validateBashTimeout(action.timeout);
    if (!validatedTimeout.ok) return { success: false, error: validatedTimeout.error };
    const timeout = validatedTimeout.timeoutMs;
    const cwd = action.cwd ? this.resolveWorkPath(extra, String(action.cwd)) : extra.workRoot;

    // A declared check has the same evidence/reuse rules regardless of which
    // action requested it. Do not guess equivalence for arbitrary shell code.
    if (cwd === extra.workRoot && [extra.project?.checkCommand, extra.project?.verifyCommand].includes(command.trim())) {
      const verifyAction = validatedTimeout.explicit
        ? { ...action, timeout, full: command.trim() === extra.project?.verifyCommand }
        : { ...action, full: command.trim() === extra.project?.verifyCommand };
      const verified = await this.opVerify(extra, verifyAction);
      const data = verified.data as { exitCode?: number; verification?: string; outputTruncated?: unknown } | undefined;
      extra.lastCommand = { command: command.slice(0, 300), exitCode: data?.exitCode ?? null,
        stdoutTail: (data?.verification ?? '').slice(-1500), stderrTail: '', truncated: !!data?.outputTruncated };
      return { ...verified, success: verified.success && data?.exitCode === 0,
        ...(data?.exitCode !== 0 ? { error: `Command exited ${data?.exitCode}; inspect verification evidence.` } : {}) };
    }

    this.reportProgress(extra, 'acting', command.slice(0, 80));
    if (!ExternalCreator.isReadOnlyCommand(command)) extra.shellMayHaveWritten = true;
    const before = await this.verificationSnapshot(extra);
    let r: ShellExecOutput;
    try { r = await this.runCommand(extra, command, timeout, cwd); }
    catch (err) {
      extra.unknownEffects = true; extra.mutationsSinceVerify++; this.taintVerifyBaseline(extra);
      extra.lastCommand = { command: command.slice(0, 300), exitCode: null,
        stdoutTail: '', stderrTail: (err instanceof Error ? err.message : String(err)).slice(-1500), truncated: false };
      throw err;
    }
    extra.lastCommand = { command: command.slice(0, 300), exitCode: r.exitCode,
      stdoutTail: r.stdout.slice(-1500), stderrTail: r.stderr.slice(-1500), truncated: !!r.truncated };
    const after = await this.verificationSnapshot(extra);
    if (before.revision !== after.revision) {
      this.taintVerifyBaseline(extra);
      extra.unknownEffects = true;
      extra.mutationsSinceVerify++;
    } else if ((!before.complete || !after.complete) && !ExternalCreator.isReadOnlyCommand(command)) {
      // An incomplete snapshot cannot vouch that nothing changed, so the effects
      // are unknown; a command that cannot write leaves nothing to verify.
      extra.unknownEffects = true;
    }
    this.audit(extra, `bash exit=${r.exitCode}${r.effectiveTimeoutMs !== undefined ? ` timeout=${r.effectiveTimeoutMs}ms${r.timeoutClamped ? '(clamped)' : ''}` : ''}: ${command.slice(0, 160)}`);

    const body = [
      `exit ${r.exitCode}${r.timeoutClamped && r.effectiveTimeoutMs !== undefined ? ` (timeout clamped to ${r.effectiveTimeoutMs}ms)` : ''}`,
      r.stdout ? `stdout:\n${r.stdout}` : '',
      r.stderr ? `stderr:\n${r.stderr}` : '',
      r.truncated && r.retainedOutputHint ? `[output truncated (${r.truncationMode ?? 'middle'}): ${r.retainedOutputHint}]` : '',
    ].filter(Boolean).join('\n');

    // Preserve the real command outcome and its output reference on both paths.
    const continuation = r.truncated
      ? (r.retainedOutputHint
          ?? (r.outputObjectId
            ? 'The command preview omitted middle output (head + tail kept). Read retained output from offset 0 before rerunning a diff or inspection command; continue at nextOffset until totalBytes.'
            : undefined))
      : undefined;
    const summary = {
      exitCode: r.exitCode,
      outputObjectId: r.outputObjectId,
      truncated: r.truncated,
      ...(r.effectiveTimeoutMs !== undefined ? { effectiveTimeoutMs: r.effectiveTimeoutMs } : {}),
      ...(r.timeoutClamped !== undefined ? { timeoutClamped: r.timeoutClamped } : {}),
      ...(r.truncationMode !== undefined ? { truncationMode: r.truncationMode } : {}),
      ...(r.retainedOutputHint !== undefined ? { retainedOutputHint: r.retainedOutputHint } : {}),
      ...(r.outputLogPath !== undefined ? { outputLogPath: r.outputLogPath } : {}),
      continuation,
      stdoutTail: r.stdout.slice(-2000),
      stderrTail: r.stderr.slice(-2000),
      readOutput: r.outputObjectId ? { action: 'read_output', id: r.outputObjectId, offset: 0, length: 30000 } : undefined,
    };
    return { ...bulkAwareResult(body), success: r.exitCode === 0,
      data: body.length > 8000 ? summary : { ...summary, output: body },
      ...(r.exitCode !== 0 ? { error: `Command exited ${r.exitCode}; inspect output and truncation metadata.` } : {}) };
  }

  /** Programs that only read, whatever their arguments. */
  private static readonly READ_ONLY_PROGRAMS = new Set([
    'cat', 'ls', 'head', 'tail', 'wc', 'grep', 'rg', 'pwd', 'stat', 'file', 'du', 'tree',
    'which', 'realpath', 'basename', 'dirname', 'diff', 'cmp', 'echo',
  ]);
  /** Git subcommands that only read the repository. */
  private static readonly READ_ONLY_GIT = new Set([
    'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame', 'grep', 'describe', 'shortlog',
  ]);

  /**
   * Whether a shell command provably cannot write: simple invocations of
   * read-only programs, optionally piped into each other, with no chaining,
   * redirection or substitution. Deliberately narrow (sed, awk and find's
   * -delete/-exec forms can all write); anything it does not recognize keeps
   * the conservative unknown-effects treatment.
   */
  private static isReadOnlyCommand(command: string): boolean {
    const c = command.trim();
    if (!c || /[;&<>`\n]|\$\(/.test(c)) return false;
    return c.split('|').every(segment => {
      const [prog, ...args] = segment.trim().split(/\s+/);
      if (!prog) return false;
      if (prog === 'git') return ExternalCreator.READ_ONLY_GIT.has(args.find(a => !a.startsWith('-')) ?? '');
      if (prog === 'find') return !args.some(a => /^-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/.test(a));
      return ExternalCreator.READ_ONLY_PROGRAMS.has(prog);
    });
  }

  private async opGrep(extra: TaskExtra, action: AgentAction): Promise<{ success: boolean; data?: unknown; error?: string; payload?: string }> {
    const pattern = String(action.pattern ?? '');
    if (!pattern) return { success: false, error: 'grep requires a "pattern"' };
    const searchPath = action.path ? this.resolveWorkPath(extra, String(action.path)) : extra.workRoot;
    const fs = await this.hostFs();
    const r = await this.call<{
      matches: Array<{ file: string; line: number; content: string; before?: string[]; after?: string[] }>;
      truncated: boolean; filesSearched: number;
    }>(fs, 'grep', {
      pattern,
      path: searchPath,
      glob: action.glob,
      maxResults: action.maxResults,
      ignoreCase: action.ignoreCase,
      context: action.context,
    }, 120_000);

    const lines = r.matches.map(m => {
      const head = `${this.displayPath(extra, m.file)}:${m.line}: ${m.content}`;
      if (!m.before && !m.after) return head;
      return [
        ...(m.before ?? []).map(b => `  | ${b}`),
        head,
        ...(m.after ?? []).map(a => `  | ${a}`),
      ].join('\n');
    });
    const note = r.truncated ? `\n[truncated — narrow the pattern or pass a glob]` : '';
    this.audit(extra, `grep "${pattern.slice(0, 60)}" → ${r.matches.length} match(es)`);
    return bulkAwareResult(
      `${r.matches.length} match(es) in ${r.filesSearched} file(s):\n${lines.join('\n')}${note}`,
    );
  }

  private async opFind(extra: TaskExtra, action: AgentAction): Promise<{ success: boolean; data?: unknown; error?: string; payload?: string }> {
    const pattern = String(action.pattern ?? '');
    if (!pattern) return { success: false, error: 'find requires a glob "pattern"' };
    const base = action.path ? this.resolveWorkPath(extra, String(action.path)) : extra.workRoot;
    const fs = await this.hostFs();
    const r = await this.call<{ files: string[]; truncated: boolean }>(
      fs, 'glob', { pattern, cwd: base, limit: action.limit }, 120_000,
    );
    const list = r.files.map(f => this.displayPath(extra, f)).join('\n');
    this.audit(extra, `find "${pattern}" → ${r.files.length} file(s)`);
    return bulkAwareResult(`${r.files.length} file(s)${r.truncated ? ' (truncated)' : ''}:\n${list}`);
  }

  private async opLs(extra: TaskExtra, action: AgentAction): Promise<{ success: boolean; data?: unknown; error?: string }> {
    const dir = action.path ? this.resolveWorkPath(extra, String(action.path)) : extra.workRoot!;
    const fs = await this.hostFs();
    const r = await this.call<{ entries: string[]; truncated: boolean }>(
      fs, 'ls', { path: dir, limit: action.limit }, 60_000,
    );
    return {
      success: true,
      data: `${this.displayPath(extra, dir)}:\n${r.entries.join('\n')}${r.truncated ? '\n[truncated]' : ''}`,
    };
  }

  /**
   * Run the project's own verification and record it.
   *
   * This is a named action rather than "just bash" because the report needs a
   * canonical answer to "what was verified, when, and against what" — a bash
   * invocation that happens to run the tests is indistinguishable from one that
   * does not, and a claim of verification has to point at something.
   */
  private async opVerify(extra: TaskExtra, action: AgentAction): Promise<{ success: boolean; data?: unknown; error?: string }> {
    const project = extra.project;
    if (!project) return { success: false, error: 'No project selected.' };

    const full = action.full !== false;
    const command = (full ? project.verifyCommand : project.checkCommand)
      ?? project.verifyCommand ?? project.checkCommand;

    if (!command) {
      return {
        success: true,
        data:
          `This project declares no ${full ? 'verify' : 'check'} command, so there is nothing to run. ` +
          `Your report must say what you changed and that it could not be verified automatically. ` +
          `If a sensible command exists, propose it to the user rather than inventing one now.`,
      };
    }

    // The verify baseline may still be running in the background; a verdict
    // needs it, so this is the one place that waits for it.
    if (full && extra.verifyBaseline && !extra.verifyBaseline.done) {
      this.reportProgress(extra, 'acting', 'waiting for the baseline verify run to finish');
      await extra.verifyBaseline.promise;
    }

    const current = await this.verificationSnapshot(extra);
    const candidates = [extra.lastVerify?.outcome, extra.lastCheck?.outcome, extra.baseline?.verify, extra.baseline?.check]
      .filter((v): v is CheckOutcome => !!v && v.command === command)
      .sort((a, b) => b.at - a.at);
    const newest = candidates[0];
    const reusable = action.force !== true && current.complete && extra.mutationsSinceVerify === 0
      && newest?.taskId === extra.taskId && newest.workRoot === extra.workRoot
      && newest.exitCode === 0 && newest.stable === true && newest.revision === current.revision ? newest : undefined;
    this.reportProgress(extra, 'acting', `${reusable ? 'reusing' : 'verify:'} ${command}`);
    const outcome = reusable ?? await this.captureOutcome(extra, command, typeof action.timeout === 'number' ? action.timeout : VERIFY_TIMEOUT_MS);
    const baseline = command === extra.baseline?.verify?.command ? extra.baseline.verify
      : command === extra.baseline?.check?.command ? extra.baseline.check : undefined;
    const verdict = this.judge(outcome, baseline, this.touchedFiles(extra));

    if (full) extra.lastVerify = verdict; else extra.lastCheck = verdict;
    if (verdict.passed && command === (project.verifyCommand ?? project.checkCommand)) extra.mutationsSinceVerify = 0;
    verdict.mutationsAtRun = extra.mutationsSinceVerify;
    this.audit(extra, `verify(${full ? 'full' : 'check'}) exit=${outcome.exitCode} new=${verdict.newFailures.length} foreign=${verdict.foreignFailures.length}${verdict.inconclusive ? ' inconclusive' : ''}`);
    await this.adviseAttribution(extra, verdict, baseline);

    return { success: true, data: { verification: this.renderVerdict(verdict), command, exitCode: outcome.exitCode,
      reused: !!reusable, testSummary: outcome.testSummary, revision: outcome.revision, snapshotNote: outcome.snapshotNote,
      outputObjectId: outcome.outputObjectId, outputTruncated: outcome.outputTruncated,
      readOutput: outcome.outputObjectId ? { action: 'read_output', id: outcome.outputObjectId, offset: 0, length: 30000 } : undefined } };
  }

  private async opReadOutput(extra: TaskExtra, action: AgentAction): Promise<import('./agent-abject.js').AgentActionResult> {
    const id = String(action.id ?? '') as AbjectId;
    if (!extra.commandOutputs?.has(id)) throw new Error('Output does not belong to this task, or its process has expired');
    const output = await this.call<{ text: string; offset: number; nextOffset: number; totalBytes: number }>(id, 'readOutput', { offset: action.offset, length: typeof action.length === 'number' && Number.isFinite(action.length) ? Math.max(1, Math.min(30000, Math.floor(action.length))) : 30000 }, 30000);
    // This is a requested page, not unsolicited bulk. The runtime must show
    // its body before offering the next byte offset.
    return { success: true, payload: output.text, payloadMode: 'page', data: { outputObjectId: id, offset: output.offset, nextOffset: output.nextOffset, totalBytes: output.totalBytes,
      readOutput: output.nextOffset < output.totalBytes ? { action: 'read_output', id, offset: output.nextOffset, length: 30000 } : undefined } };

  }

  private async opSetProject(extra: TaskExtra, action: AgentAction): Promise<{ success: boolean; data?: unknown; error?: string }> {
    const name = String(action.name ?? action.project ?? '');
    if (!name) return { success: false, error: 'set_project requires a "name" (a project handle or a path inside one)' };
    const project = await this.resolveProject(name);
    if (!project) {
      const all = await this.listProjects();
      return {
        success: false,
        error: `No external project matches "${name}". Registered: ${all.map(p => p.name).join(', ') || '(none)'}. ` +
          `When the user named this directory for the work, register it with {"action":"add_project","root":"${name}"}.`,
      };
    }
    if (extra.project?.name === project.name) return { success: true, data: `Already working in ${project.name} at ${extra.workRoot}. Project instructions and baseline evidence are unchanged; continue from the existing context.` };
    if (extra.project && !this.gateVerdict(extra).ok) return { success: false, error: 'Finish verification in the current project before switching projects.' };
    if (extra.project) {
      await this.writeSessionSummary(extra, 'Project session suspended for switch', this.gateVerdict(extra));
      this.announceTaskFinished(extra);
    }
    extra.filesRead.clear(); extra.filesModified.clear(); extra.preImages.clear(); extra.postImages.clear();
    extra.instructionDirsSeen.clear(); extra.mutationsSinceVerify = 0; extra.unknownEffects = false;
    extra.lastCheck = undefined; extra.lastVerify = undefined; extra.baseline = undefined;
    extra.verifyBaseline = undefined; extra.workRoot = undefined; extra.worktree = undefined;
    extra.checkpoints = []; extra.editSetOpen = false;
    extra.projectSession = false;
    extra.project = project;
    await this.setupIsolation(extra);
    await this.setDefaultCwd(extra);
    await this.captureBaseline(extra);
    await this.checkpoint(extra, 'task start');
    this.announceTaskStarted(extra);
    const others = await this.siblings(extra);
    const projectInstructions = await this.buildProjectBlock(extra);
    await this.request(request(this.id, this.agentAbjectId!, 'setTaskProject', { taskId: extra.taskId, name: project.name, systemPrompt: `${this.buildSystemPrompt()}\n\n${projectInstructions}` }));
    const siblingLine = others.length > 0 ? `\n${this.renderSiblings(others)}` : '';
    return { success: true, data: `Working in ${project.name} at ${extra.workRoot}.\n${projectInstructions}\n${this.baselineSummary(extra)}${siblingLine}` };
  }

  /**
   * Register a directory the user named as an external project, then work in
   * it. ExternalProjectRegistry decides what an agent may register: the new
   * project starts untrusted, so its own instruction files and scripts wait
   * until the user vouches for it, and a name already in use is refused.
   */
  private async opAddProject(extra: TaskExtra, action: AgentAction): Promise<{ success: boolean; data?: unknown; error?: string }> {
    const given = String(action.root ?? action.path ?? '').trim();
    if (!given) return { success: false, error: 'add_project requires "root": the directory the user named, absolute or starting with ~/' };
    const root = given === '~' || given.startsWith('~/') ? path.join(os.homedir(), given.slice(1)) : path.resolve(given);
    const name = String(action.name ?? '').trim() || path.basename(root);
    if (name.includes('/')) return { success: false, error: `add_project "name" is a short handle without slashes; "${name}" is not` };

    const known = await this.resolveProject(root);
    if (known && path.resolve(known.root) === root) {
      const selected = await this.opSetProject(extra, { action: 'set_project', name: known.name });
      return selected.success
        ? { success: true, data: `${root} is already registered as ${known.name}.\n${selected.data}` }
        : selected;
    }

    const reg = await this.projects();
    if (!reg) return { success: false, error: 'The project registry is not available' };
    const added = await this.call<{ success: boolean; project?: ExternalProject; error?: string }>(reg, 'addProject', {
      name, root, ...(typeof action.description === 'string' && action.description.trim() ? { description: action.description.trim() } : {}),
    }, 30_000);
    if (!added.success || !added.project) return { success: false, error: added.error ?? 'The registry did not register the project' };
    this.audit(extra, `registered project ${added.project.name} at ${added.project.root}`);

    const trust = added.project.trusted
      ? ''
      : ' It starts untrusted: its own instruction files are not loaded and its commands ask the user first, until the user marks it trusted in External Projects.';
    const selected = await this.opSetProject(extra, { action: 'set_project', name: added.project.name });
    return selected.success
      ? { success: true, data: `Registered ${added.project.name} at ${added.project.root}.${trust}\n${selected.data}` }
      : { success: false, error: `Registered ${added.project.name} at ${added.project.root}, but could not start working there: ${selected.error}` };
  }

  private renderSiblings(others: Array<{ taskId: string; goalId?: string; description?: string; files: string[] }>): string {
    const lines = others.map(t => {
      const files = t.files.length > 0 ? ` — has written: ${t.files.slice(0, 12).join(', ')}${t.files.length > 12 ? ', …' : ''}` : ' — no files written yet';
      return `- ${t.taskId.slice(0, 8)}${t.goalId ? ` (goal ${t.goalId.slice(0, 8)})` : ''}: ${t.description ?? '(no description)'}${files}`;
    });
    return `${others.length} other task(s) are working in this project right now. Stay out of the files they have written unless your task requires it; diagnostic location alone does not establish which task caused a failure.\n${lines.join('\n')}`;
  }

  private async opCall(extra: TaskExtra, action: AgentAction): Promise<{ success: boolean; data?: unknown; error?: string; payload?: string }> {
    const target = String(action.target ?? '');
    const method = String(action.method ?? '');
    if (!target || !method) return { success: false, error: 'call requires "target" and "method"' };

    let targetId = target as AbjectId;
    if (!/^[0-9a-f]{8}-/i.test(target)) {
      const found = await this.discoverDep(target);
      if (!found) return { success: false, error: `No object named "${target}" is registered` };
      targetId = found;
    }
    const timeout = typeof action.timeout === 'number' ? action.timeout : 30_000;
    const supplied = (action.payload ?? {}) as Record<string, unknown>;
    const shellId = await this.discoverDep('ShellExecutor');
    const fsId = await this.discoverDep('HostFileSystem');
    // Convenience actions and generic owner messages share the same safeguards.
    if (targetId === shellId && method === 'exec' && supplied.shell === true && typeof supplied.command === 'string' && !supplied.args && !supplied.env) {
      return this.opBash(extra, { ...action, action: 'bash', command: supplied.command, timeout: supplied.timeout, cwd: supplied.cwd });
    }
    const mutatesFile = targetId === fsId && ['writeFile', 'conditionalWrite', 'editFile', 'edit', 'mkdir', 'deleteFile'].includes(method);
    let mutationPath: string | undefined;
    if (mutatesFile) {
      mutationPath = this.resolveWorkPath(extra, String(supplied.path ?? ''));
      this.assertWritable(extra, mutationPath);
    }
    const payload = targetId === shellId ? { ...supplied, taskId: extra.taskId, cwd: extra.workRoot, untrusted: this.isUntrusted(extra) }
      : targetId === fsId ? { ...supplied, ...(mutationPath ? { path: mutationPath } : {}), taskId: extra.taskId } : supplied;
    const before = targetId === shellId ? await this.verificationSnapshot(extra) : undefined;
    let response: unknown;
    try { response = await this.call<unknown>(targetId, method, payload, timeout); }
    catch (error) {
      if (targetId === shellId && !errorDetails(error)) { extra.unknownEffects = true; extra.mutationsSinceVerify++; this.taintVerifyBaseline(extra); }
      throw error;
    }
    if (mutationPath && (response as any)?.success !== false) {
      extra.filesModified.add(mutationPath);
      extra.mutationsSinceVerify++;
      this.taintVerifyBaseline(extra);
      this.announceFilesTouched(extra);
    }
    if (before) {
      const after = await this.verificationSnapshot(extra);
      if (method === 'start' || !before.complete || !after.complete || before.revision !== after.revision) {
        extra.unknownEffects = true; extra.mutationsSinceVerify++; this.taintVerifyBaseline(extra);
      }
    }
    const contract = await this.call<ResultContract|null>(targetId,'getResultContract',{method},10000).catch(()=>null);
    const rejected=domainFailure(response,contract);
    if(rejected)return {success:false,data:response,error:rejected};
    this.audit(extra, `call ${target}.${method}`);
    const text = typeof response === 'string' ? response : JSON.stringify(response, null, 2);
    return bulkAwareResult(text ?? 'null');
  }

  // ─── The gate ───────────────────────────────────────────────────

  /**
   * Whether this task may honestly claim to be done.
   *
   * The framework decides a task is finished the moment the agent emits its
   * terminal action, so this is not an interception — it is the check applied
   * to the result before it leaves this object. An agent that says "done" with
   * unverified changes gets its claim downgraded, with the precise reason, and
   * the caller sees the truth rather than the claim.
   *
   * `kind` names which refusal it is, so the completion check can tell an
   * unverified claim (which the runtime may verify itself) from a failed or
   * inconclusive run. An attribution advisory rides along in the reason text
   * only; nothing here reads it.
   */
  private gateVerdict(extra: TaskExtra): { ok: boolean; reason?: string; note: string; kind?: 'unverified' | 'inconclusive' | 'failed' } {
    const project = extra.project;
    if (!project) return { ok: true, note: 'No project was selected, so nothing was changed on disk.' };

    const changed = extra.filesModified.size;
    if (changed === 0 && !extra.unknownEffects) {
      return { ok: true, note: 'Source edits made by this task: 0.' };
    }
    // What needs verifying: edits this task made, or commands whose effect on
    // the tree could not be observed. The reason names which, so a task that
    // edited nothing is not told it changed files.
    const pending = changed > 0 || extra.mutationsSinceVerify > 0
      ? `${changed} file(s) were changed and ${extra.mutationsSinceVerify} mutation(s) have not been verified since.`
      : 'No file edits were recorded, but a command ran while the project snapshot was incomplete, so its effect on the project is unknown.';

    const hasCommands = Boolean(project.checkCommand || project.verifyCommand);
    if (!hasCommands) {
      // Nothing to run means nothing to block on — but the absence of
      // verification is reported as absence, never as a pass.
      return {
        ok: true,
        note:
          `${changed} file(s) changed. This project declares no check or verify command, ` +
          `so NOTHING was verified automatically.`,
      };
    }

    const requiredCommand = project.verifyCommand ?? project.checkCommand;
    const latest = [extra.lastVerify, extra.lastCheck]
      .filter((v): v is CheckVerdict => !!v && v.outcome.command === requiredCommand)
      .sort((a, b) => b.outcome.at - a.outcome.at)[0];
    if (!latest || extra.mutationsSinceVerify > 0) {
      return {
        ok: false,
        reason:
          `${pending} Run \`${project.verifyCommand ?? project.checkCommand}\` (the verify action) ` +
          `and address anything it newly reports before claiming this is done.`,
        note: `${changed} file(s) changed, unverified.`,
        kind: 'unverified',
      };
    }

    if (latest.inconclusive) {
      return {
        ok: false,
        reason: `${this.renderVerdict(latest)}\nInspect the command failure before deciding whether another run is useful.`,
        note: `${changed} file(s) changed, verification inconclusive.`,
        kind: 'inconclusive',
      };
    }

    if (!latest.passed) {
      // New failures that name only files this task did not write still block,
      // until their cause (concurrent work, or a knock-on effect of this
      // change) is established; say that rather than "nothing recognized".
      const ours = latest.newFailures;
      const foreign = latest.foreignFailures;
      const detail = ours.length
        ? `${ours.length} new diagnostic(s):\n${ours.slice(0, 15).map(s => `  ${s}`).join('\n')}`
        : foreign.length
          ? `${foreign.length} new failure(s) are in files this task did not write; establish their cause ` +
            `(concurrent work, or a knock-on effect of this change) before claiming done:\n` +
            foreign.slice(0, 15).map(s => `  ${s}`).join('\n') +
            (latest.advisory ? `\n${latest.advisory}` : '')
          : 'No diagnostic line was recognized; inspect the command output.';
      return {
        ok: false,
        reason: `\`${latest.outcome.command}\` exited ${latest.outcome.exitCode} and did not pass. ${detail}`,
        note: `${changed} file(s) changed, ${ours.length} new failure(s)${foreign.length ? `, ${foreign.length} in other files` : ''}.`,
        kind: 'failed',
      };
    }

    const foreign = latest.foreignFailures.length > 0
      ? ` ${latest.foreignFailures.length} new failure(s) in files this task did not write are attributed to concurrent work.`
      : '';
    return {
      ok: true,
      note:
        `${changed} file(s) changed; \`${latest.outcome.command}\` exited ${latest.outcome.exitCode}` +
        (latest.outcome.exitCode !== 0 && latest.preExisting > 0
          ? latest.outcome.failureCount !== undefined ? ` with ${latest.outcome.failureCount} pre-existing failure(s) untouched` : ' with its pre-existing failures untouched'
          : '') +
        `, no new failures in files this task wrote.${foreign}${latest.outcome.snapshotNote ? ` Verification limitation: ${latest.outcome.snapshotNote}` : ''}`,
    };
  }

  /** Describe checks against the live inputs, including a commit-only task's baseline. */
  private async completionChecks(extra: TaskExtra, current?: { revision?: string; complete: boolean }): Promise<string> {
    if (!extra.project) return '';
    current ??= await this.verificationSnapshot(extra);
    const commands = [...new Set([extra.project.checkCommand, extra.project.verifyCommand].filter((c): c is string => !!c))];
    const outcomes = [extra.lastVerify?.outcome, extra.lastCheck?.outcome, extra.baseline?.verify, extra.baseline?.check]
      .filter((v): v is CheckOutcome => !!v).sort((a, b) => b.at - a.at);
    return commands.map(command => {
      const outcome = outcomes.find(o => o.command === command);
      if (!outcome) return `${command}: ${extra.verifyBaseline && !extra.verifyBaseline.done && command === extra.project?.verifyCommand ? 'still running; no completed result' : 'no completed result'}.`;
      const applicable = current.complete && outcome.stable === true && outcome.taskId === extra.taskId
        && outcome.workRoot === extra.workRoot && outcome.revision === current.revision && extra.mutationsSinceVerify === 0;
      const tests = outcome.testSummary;
      const summary = tests ? `; tests: ${tests.passed ?? '?'} passed, ${tests.failed ?? '?'} failed, ${tests.tests ?? '?'} total` : '';
      return `${command}: exit ${outcome.exitCode}${summary}; ${applicable ? 'applies to the current project inputs' : 'historical result; current coverage is not established'}.${outcome.snapshotNote ? ` ${outcome.snapshotNote}` : ''}`;
    }).join('\n');
  }

  /**
   * The completion check for a done claim (this agent's completionMethod).
   *
   * The gate decides. One addition: a claim refused only because the change
   * is unverified may be verified by the runtime itself (site
   * external.auto-verify, act, once per task), so the agent's one correction
   * goes to what the verification finds rather than to running it. The gate
   * then judges that run exactly as it judges the agent's own.
   */
  private async settleCandidate(extra: TaskExtra, result: unknown): Promise<{
    accepted: boolean; reason?: string; evidence?: { taskId: string; note: string; autoVerified?: string }; result?: string;
  }> {
    const taskId = extra.taskId;
    let inputs = await this.completionInputs(extra);
    if (inputs.rejection) return { accepted: false, reason: inputs.rejection };
    let gate = this.gateVerdict(extra);
    const auto = !gate.ok && gate.kind === 'unverified' ? await this.autoVerify(extra) : undefined;
    if (auto) {
      inputs = await this.completionInputs(extra);
      if (inputs.rejection) {
        return { accepted: false, reason: `${auto.note}\n${inputs.rejection}`, evidence: { taskId, note: auto.note, autoVerified: auto.command } };
      }
      gate = this.gateVerdict(extra);
    }
    const note = [auto?.note, gate.note, await this.completionChecks(extra, inputs.current), inputs.warning].filter(Boolean).join('\n');
    // After a run that did not pass, the gate still reads "unverified" (only
    // a pass clears the mutation count); what the agent needs then is what
    // the run found, not an instruction to run it.
    const reason = auto && !gate.ok
      ? [auto.note, auto.verification, auto.verification && gate.kind === 'unverified' ? 'Address what it reports, then claim done again.' : gate.reason]
        .filter(Boolean).join('\n')
      : gate.reason;
    return { accepted: gate.ok, reason, evidence: { taskId, note, ...(auto ? { autoVerified: auto.command } : {}) },
      ...(gate.ok && typeof result === 'string' ? { result: `${result}\n\nVerification: ${note}` } : {}) };
  }

  /** Whether project inputs moved after the last passing verification, plus the snapshot it was judged on. */
  private async completionInputs(extra: TaskExtra): Promise<{ rejection?: string; current?: { revision?: string; complete: boolean }; warning?: string }> {
    if (!extra.project) return {};
    const current = await this.verificationSnapshot(extra);
    const required = extra.project.verifyCommand ?? extra.project.checkCommand;
    const latest = [extra.lastVerify, extra.lastCheck].filter((v): v is CheckVerdict => !!v && v.outcome.command === required).sort((a, b) => b.outcome.at - a.outcome.at)[0];
    if (latest?.passed && current.complete && latest.outcome.revision && current.revision !== latest.outcome.revision) {
      return { rejection: `Project inputs changed after ${required}. Review ${current.changed?.slice(0, 8).join(', ') || 'the changed inputs'} and verify once after those edits.` };
    }
    return { current, ...(!current.complete ? { warning: `Current snapshot coverage is incomplete. ${current.issues?.slice(0, 3).join('; ') ?? ''}` } : {}) };
  }

  /** One choice decides the auto-run; the refusal kind is checked in code first. */
  private static readonly AUTO_VERIFY_QUESTIONS: Record<string, DecisionQuestion> = {
    verification: {
      type: 'choice',
      instructions: instruction('Done was claimed with unverified changes. Should the runtime run `verifyCommand` now?', {
        focus: 'What `task` and `projectInstructions` say about running tests or verification.',
        notFor: 'Whether the change itself is correct; the run will show that.',
      }),
      criteria: {
        run_now: criterion('Nothing in the task or the project instructions asks to skip verification here.', {
          notFor: 'Instructions that say verification must not run locally or belongs somewhere else.',
          examples: ['a bug fix in a project whose instructions say to run the tests before committing', 'a task and instructions that never mention tests'],
        }),
        skip_requested: criterion('The task or project instructions ask not to run tests or verification here: too slow, needs services, or told to skip.', {
          notFor: 'Instructions that only explain how to run the tests.',
          examples: ['"do not run the test suite locally, it needs a database"', 'a task that says to skip the tests and only update the docs'],
        }),
      },
    },
  };

  /**
   * Run the project's own verification on the agent's behalf (site
   * external.auto-verify). Only for an unverified claim in a project that
   * declares a command, at most once per task, and only when neither the task
   * nor the project's instructions ask to skip verification. The run goes
   * through the ordinary verify action and shows in the audit and in the note
   * returned with the verdict.
   */
  private async autoVerify(extra: TaskExtra): Promise<{ note: string; command: string; verification?: string } | undefined> {
    const project = extra.project;
    if (!project || extra.autoVerified || extra.cancelled) return undefined;
    const command = project.verifyCommand ?? project.checkCommand;
    if (!command) return undefined;
    if (await this.decisionSiteMode('external.auto-verify') === 'off') return undefined;
    const instructions = await this.projectInstructionsExcerpt(extra, 1500);
    const outcome = await this.askDecision('external.auto-verify', {
      task: clip(extra.taskText, 1500),
      ...(instructions ? { projectInstructions: instructions } : {}),
      verifyCommand: command,
    }, ExternalCreator.AUTO_VERIFY_QUESTIONS, { ...this.decisionScope(extra), timeoutMs: 20_000 });
    const pick = choiceOf(outcome, 'verification');
    if (!outcome || !pick) return undefined;
    const runP = pick.probabilities.run_now ?? 0;
    // Held at advise, the site has nothing to add: the refusal already tells
    // the agent to run the command.
    const run = outcome.mode === 'act' && runP > 0.5;
    log.info(`[decision:${outcome.mode}] ExternalCreator external.auto-verify: ${pick.choice}@${(pick.probabilities[pick.choice] ?? 0).toFixed(2)} -> ${run ? `running \`${shown(command, extra.private)}\`` : 'left to the agent'}`);
    if (!run) return undefined;

    extra.autoVerified = true;
    this.audit(extra, `auto-verify: done was claimed with unverified changes, so the runtime is running \`${command}\` itself (run_now p=${runP.toFixed(2)})`);
    this.reportProgress(extra, 'acting', `runtime verify: ${command.slice(0, 80)}`);
    // The completion request waits on a stall timer and a verify can run for
    // minutes: progress beats keep it, and this task's ticket, alive.
    const heartbeat = this.setRecurringTimer(() => {
      this.resetPendingTicketTimeouts(extra.taskId);
      if (!this.agentAbjectId) return;
      try {
        this.send(event(this.id, this.agentAbjectId, 'progress', { taskId: extra.taskId, phase: 'acting', message: `runtime verification: ${command.slice(0, 80)}` }));
      } catch { /* bus gone */ }
    }, 10_000);
    try {
      const run = await this.opVerify(extra, { action: 'verify', full: Boolean(project.verifyCommand) });
      const data = run.data as { exitCode?: number; verification?: string } | undefined;
      this.audit(extra, `auto-verify finished: exit ${data?.exitCode ?? '?'}`);
      return { command, verification: data?.verification,
        note: `The runtime ran \`${command}\` itself (exit ${data?.exitCode ?? '?'}) because done was claimed with unverified changes.` };
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      this.audit(extra, `auto-verify could not run: ${why.slice(0, 200)}`);
      return { command, note: `The runtime tried to run \`${command}\` itself because done was claimed with unverified changes, but it could not run: ${why.slice(0, 300)}` };
    } finally {
      this.cancelTimer(heartbeat);
    }
  }

  /**
   * What the project's own instruction files say about running checks, for
   * the auto-verify judgment: lines about tests and verification first,
   * bounded. Untrusted projects contribute nothing, as everywhere else.
   */
  private async projectInstructionsExcerpt(extra: TaskExtra, max: number): Promise<string | undefined> {
    if (!extra.project?.trusted) return undefined;
    let files: Array<{ path: string; content: string }> = [];
    try { files = await this.loadProjectInstructions(extra); } catch { return undefined; }
    const text = files.map(f => `${f.path}:\n${f.content}`).join('\n\n').trim();
    if (!text) return undefined;
    if (text.length <= max) return text;
    const picked: string[] = [];
    let used = 0;
    for (const raw of text.split('\n')) {
      if (!/\b(tests?|testing|verif\w*|checks?|lint\w*|build|ci|slow|skip\w*)\b/i.test(raw)) continue;
      const line = clip(raw.trim(), 200);
      if (used + line.length + 1 > max) break;
      picked.push(line);
      used += line.length + 1;
    }
    return picked.length > 0 ? picked.join('\n') : text.slice(0, max);
  }

  // ─── Goal scratchpad ────────────────────────────────────────────

  private async readGoalData<T>(extra: TaskExtra, key: string): Promise<T | undefined> {
    if (!extra.goalId) return undefined;
    this.goalManagerId = await this.resolveDep('GoalManager', this.goalManagerId);
    if (!this.goalManagerId) return undefined;
    try {
      return await this.call<T>(this.goalManagerId, 'readGoalData', { goalId: extra.goalId, key }, 15_000) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private async writeGoalData(extra: TaskExtra, key: string, value: unknown): Promise<void> {
    if (!extra.goalId) return;
    this.goalManagerId = await this.resolveDep('GoalManager', this.goalManagerId);
    if (!this.goalManagerId) return;
    try {
      await this.call(this.goalManagerId, 'writeGoalData', { goalId: extra.goalId, key, value }, 15_000);
    } catch { /* the summary is a convenience, never a correctness requirement */ }
  }

  /**
   * The handoff to whatever runs next in this goal.
   *
   * Built from what actually happened rather than asked of a model: the file
   * lists, the commands run, and their exit codes are facts this object already
   * holds, and a summary assembled from them cannot hallucinate a step that was
   * never taken.
   */
  private async writeSessionSummary(extra: TaskExtra, report: string, gate: { ok: boolean; note: string }, outcome: { success: boolean; error?: string } = { success: false }): Promise<void> {
    if (!extra.goalId) return;
    const prev = await this.readGoalData<{ summary?: string }>(extra, SESSION_KEY);

    const rel = (s: Set<string>) => [...s].map(f => this.displayPath(extra, f)).sort();
    const modified = rel(extra.filesModified);
    const read = rel(extra.filesRead).filter(f => !modified.includes(f));

    const summary = [
      `## Goal`,
      extra.taskText,
      ``,
      `## Constraints & Preferences`,
      extra.project
        ? `- Project ${extra.project.name} at ${extra.workRoot}` +
          (extra.worktree ? ` (worktree on ${extra.worktree.branch})` : '')
        : `- (no project selected)`,
      extra.project?.checkCommand ? `- check: \`${extra.project.checkCommand}\`` : '',
      extra.project?.verifyCommand ? `- verify: \`${extra.project.verifyCommand}\`` : '',
      ``,
      `## Outcome`,
      outcome.success && gate.ok ? 'Completed' : extra.cancelled ? 'Cancelled; work remains' : 'Incomplete; work remains',
      `## Report`,
      report || '(no report)',
      outcome.error ? `Stop reason: ${outcome.error}` : '',
      `## Verification`,
      gate.note,
      `Permission explanations are worker claims unless supported by a capability response. Provider sandbox restrictions do not establish Abject permissions; Ask the owner when access is uncertain.`,
      `## Key Decisions`,
      extra.decisions.length > 0 ? extra.decisions.map(d => `- ${d}`).join('\n') : '- (none recorded)',
      `## Next Steps`,
      outcome.success && gate.ok ? 'Task reported complete; use the retained report and evidence for follow-up work.'
        : `Continue from the findings above. ${outcome.error || (!gate.ok ? gate.note : 'Execution stopped before completing the requested outcome.')}`,
      ``,
      `## Critical Context`,
      extra.checkpoints.length > 0
        ? `- Checkpoints (restore files with \`git restore --source=<ref> --worktree -- .\`): ${extra.checkpoints.map(c => c.ref.slice(0, 10)).join(', ')}`
        : `- No checkpoints (project is not a git checkout)`,
      extra.baseline ? `- ${this.baselineSummary(extra)}` : '',
      ``,
      modified.length > 0 ? `<modified-files>\n${modified.join('\n')}\n</modified-files>` : '',
      read.length > 0 ? `<read-files>\n${read.join('\n')}\n</read-files>` : '',
    ].filter(l => l !== '').join('\n');

    await this.writeGoalData(extra, SESSION_KEY, {
      summary,
      taskId: extra.taskId,
      project: extra.project?.name,
      outcome: { success: outcome.success && gate.ok, error: outcome.error, cancelled: extra.cancelled === true },
      report, verification: gate, decisions: [...extra.decisions], permissionEvidence: extra.permissionEvidence ?? [],
      previous: prev?.summary ? prev.summary.slice(0, 4000) : undefined,
      audit: extra.audit.slice(-200),
      at: Date.now(),
    });
    await this.writeGoalData(extra, `${VERIFICATION_KEY_PREFIX}${extra.taskId}`, this.verificationReceipt(extra, gate, outcome, modified.length));
  }

  /**
   * The task's verification as data: which commands ran, when, with what exit
   * code and test counts, next to the gate that judged them. Written beside
   * the narrative report so whoever summarizes the goal can quote the newest
   * run instead of whichever figure a prose entry happened to mention.
   */
  private verificationReceipt(
    extra: TaskExtra,
    gate: { ok: boolean; note: string },
    outcome: { success: boolean; error?: string },
    filesModified: number,
  ): VerificationReceipt {
    const run = (v?: CheckVerdict): VerificationRun | undefined => v ? {
      command: v.outcome.command,
      exitCode: v.outcome.exitCode,
      at: Number.isFinite(v.outcome.at) ? v.outcome.at : Date.now(),
      passed: v.passed,
      testSummary: v.outcome.testSummary,
      failureCount: v.outcome.failureCount,
      newFailures: v.newFailures.length,
      foreignFailures: v.foreignFailures.length,
      preExisting: v.preExisting,
    } : undefined;
    return {
      taskId: extra.taskId,
      agent: this.manifest.name,
      project: extra.project?.name,
      at: Date.now(),
      outcome: outcome.success && gate.ok ? 'complete' : extra.cancelled ? 'cancelled' : 'incomplete',
      filesModified,
      mutationsSinceVerify: extra.mutationsSinceVerify,
      gate: { ok: gate.ok, note: gate.note },
      verify: run(extra.lastVerify),
      check: run(extra.lastCheck),
    };
  }

  // ══════════════════════════════════════════════════════════════════
  // 3. AGENT SHELL
  // ══════════════════════════════════════════════════════════════════

  private async registerWithAgentAbject(): Promise<void> {
    if (!this.agentAbjectId) return;
    await this.request(request(this.id, this.agentAbjectId, 'registerAgent', {
      name: 'ExternalCreator',
      description: AGENT_DESCRIPTION,
      config: {
        completionMethod: 'candidateComplete',
            snapshotMethod: 'snapshotTask', restoreMethod: 'restoreTask',
        terminalActions: {
          done: { type: 'success' as const, resultFields: ['result', 'report'] },
          fail: { type: 'error' as const, resultFields: ['reason'] },
        },
        intermediateActions: ['reply'],
        queueName: `external-creator-${this.id}`,
        maxSteps: DEFAULT_TASK_STEPS,
      },
    }));
  }

  private onTaskMessage(method: string, handler: MessageHandlerFn): void {
    this.on(method, message => {
      const taskId = (message.payload as any)?.taskId;
      return typeof taskId === 'string' ? this.operationTask.run(taskId, () => handler(message)) : handler(message);
    });
  }

  private setupHandlers(): void {
    this.onTaskMessage('executeTask', async (msg: AbjectMessage) => {
      const { tupleId, taskId: explicitTaskId, goalId, description, data, approach, failureHistory } =
        msg.payload as {
          tupleId?: string; taskId?: string; goalId?: string; description: string;
          data?: Record<string, unknown>; approach?: string;
          failureHistory?: Array<{ agent: string; error: string }>;
        };

      const taskId = explicitTaskId ?? tupleId ?? `ext-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      return this.operationTask.run(taskId, () => this.runLoop({ taskId, taskText: description, goalId, data, tupleId, approach, failureHistory,
        ...(isPrivatePayload(msg.payload) ? { private: true } : {}) }));
    });

    this.onTaskMessage('runTask', async (msg: AbjectMessage) => {
      const { task, project } = msg.payload as { task: string; project?: string };
      const taskId = `ext-run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      return this.operationTask.run(taskId, () => this.runLoop({
        taskId, taskText: task, data: project ? { project } : undefined,
        ...(isPrivatePayload(msg.payload) ? { private: true } : {}),
      }));
    });

    this.onDelivery('taskResult', async (msg: AbjectMessage) => {
      if(msg.routing.from!==this.agentAbjectId)throw new Error('Task result must come from AgentAbject');
      this.retainTaskResult(msg.payload);
      const payload = msg.payload as { ticketId: string };
      this.pendingTickets.get(payload.ticketId)?.resolve(payload);
    });

    this.onTaskMessage('progress', (msg: AbjectMessage) => {
      this.resetPendingTicketTimeouts((msg.payload as { taskId?: string } | undefined)?.taskId);
      // A runtime keep-alive only feeds the watchdog; the goal's progress
      // already shows the phase and action it accompanies.
      if ((msg.payload as { keepAlive?: boolean } | undefined)?.keepAlive) return;
      // A beat with nothing to say (a permission dialog's heartbeat bubbling
      // up through the command it holds) is a sign of life, not progress.
      if (!(msg.payload as { message?: string } | undefined)?.message) return;
      // AgentAbject tags progress with the task's id, so only that task's
      // watchdog resets. The goal line quotes the message only when it can
      // be attributed to one task.
      if (this.goalManagerId) {
        const payload = msg.payload as { taskId?: string; phase?: string; message?: string } | undefined;
        const goals = new Set<string>();
        const task = payload?.taskId ? this.taskExtras.get(payload.taskId) : undefined;
        if (task?.goalId) goals.add(task.goalId);

        const attributable = goals.size === 1;
        for (const goalId of goals) {
          this.send(event(this.id, this.goalManagerId, 'updateProgress', {
            goalId,
            message: attributable ? (payload?.message ?? 'working...') : 'working...',
            phase: payload?.phase ?? 'acting',
            agentName: 'ExternalCreator',
          }));
        }
      }
    });

    // ── AgentAbject callbacks ──
    this.onTaskMessage('agentObserve', async (msg: AbjectMessage) => {
      await this.requireTaskRuntime(msg,this.agentAbjectId);
      this.resetPendingTicketTimeouts((msg.payload as { taskId?: string } | undefined)?.taskId);
      const { taskId } = msg.payload as { taskId: string };
      return this.handleObserve(taskId);
    });

    this.onTaskMessage('snapshotTask', async (msg: AbjectMessage) => {
      if (msg.routing.from !== this.agentAbjectId) throw new Error('Only the task runtime can snapshot this task');
      const extra = this.taskExtras.get((msg.payload as { taskId: string }).taskId);
      return extra ? encodeAgentState(extra) : null;
    });
    this.onTaskMessage('restoreTask', async (msg: AbjectMessage) => {
      if (msg.routing.from !== this.agentAbjectId) throw new Error('Only the task runtime can restore this task');
      const { taskId, snapshot } = msg.payload as { taskId: string; snapshot: unknown };
      // AgentAbject decodes the session before sending this message.
      const extra = structuredClone(snapshot) as TaskExtra;
      if (!extra) throw new Error('No specialist checkpoint');
      extra.taskId = taskId;
      extra.projectSession = false;
      extra.commandOutputs = new Set();
      extra.cancelled = false;
      extra.lastVerify = undefined; extra.lastCheck = undefined; extra.verifyBaseline = undefined;
      extra.mutationsSinceVerify++;
      this.taskExtras.set(taskId, extra);
      return { success: true };
    });

    this.onTaskMessage('candidateComplete', async (msg: AbjectMessage) => {
      if (msg.routing.from !== this.agentAbjectId) throw new Error('Only the task runtime can settle this candidate');
      const { taskId, result } = msg.payload as { taskId: string; result?: unknown };
      const extra = this.taskExtras.get(taskId);
      if (!extra) return { accepted: false, reason: 'Task state is unavailable' };
      return this.settleCandidate(extra, result);
    });

    this.onTaskMessage('taskCancelled', async (msg: AbjectMessage) => {
      if (msg.routing.from !== this.agentAbjectId) return;
      const { taskId } = msg.payload as { taskId: string };
      const extra = this.taskExtras.get(taskId);
      if (extra) extra.cancelled = true;
      const shell = await this.shell();
      await this.request(request(this.id, shell, 'stopTaskProcesses', { taskId }));
    });

    this.onTaskMessage('agentAct', async (msg: AbjectMessage) => {
      await this.requireTaskRuntime(msg,this.agentAbjectId);
      this.resetPendingTicketTimeouts((msg.payload as { taskId?: string } | undefined)?.taskId);
      const { taskId, action } = msg.payload as { taskId: string; action: AgentAction };
      // A verify can legitimately run for many minutes; without a heartbeat the
      // pending ticket would time out while real work is happening.
      const heartbeat = this.setRecurringTimer(() => this.resetPendingTicketTimeouts((msg.payload as { taskId?: string }).taskId), 30_000);
      try {
        return await this.operationTask.run(taskId, () => this.handleAct(taskId, action));
      } finally {
        this.cancelTimer(heartbeat);
      }
    });

    this.onTaskMessage('agentPhaseChanged', async (msg: AbjectMessage) => {
      this.resetPendingTicketTimeouts((msg.payload as { taskId?: string } | undefined)?.taskId);
      const { newPhase } = msg.payload as { newPhase: string };
      if (this.jobManagerId) {
        this.send(event(this.id, this.jobManagerId, 'progress', { phase: newPhase }));
      }
    });

    this.onTaskMessage('agentIntermediateAction', async (msg: AbjectMessage) => {
      await this.requireTaskRuntime(msg, this.agentAbjectId);
      const { taskId, action } = msg.payload as { taskId: string; action?: AgentAction };
      this.resetPendingTicketTimeouts(taskId);
      const extra = this.taskExtras.get(taskId);
      const text = action?.message ?? action?.text;
      if (extra && action?.action === 'reply' && typeof text === 'string' && text.trim()) extra.decisions.push(text);
    });
    this.onTaskMessage('agentActionResult', async (msg: AbjectMessage) => { this.resetPendingTicketTimeouts((msg.payload as { taskId?: string }).taskId); });

    this.on('listSnapshots', async (msg: AbjectMessage) => {
      const { project, limit } = (msg.payload ?? {}) as { project?: string; limit?: number };
      const resolved = await this.resolveSnapshotProject(project);
      if (!resolved.project) return { success: false, error: resolved.error ?? 'Project not found' };
      try {
        const safeLimit = typeof limit === 'number' && Number.isFinite(limit) && limit > 0
          ? Math.floor(limit)
          : undefined;
        return await this.snapshots.list(resolved.project.root, safeLimit);
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    });

    this.on('undoSnapshot', async (msg: AbjectMessage) => {
      const { project, snapshotId } = (msg.payload ?? {}) as { project?: string; snapshotId?: string };
      const resolved = await this.resolveSnapshotProject(project);
      if (!resolved.project) return { success: false, error: resolved.error ?? 'Project not found' };
      try {
        const id = typeof snapshotId === 'string' && snapshotId.trim() ? snapshotId.trim() : undefined;
        return await this.snapshots.restore(resolved.project.root, id);
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    });

    this.on('diffSnapshot', async (msg: AbjectMessage) => {
      const { project, snapshotId } = (msg.payload ?? {}) as { project?: string; snapshotId?: string };
      if (typeof snapshotId !== 'string' || !snapshotId.trim()) {
        return { success: false, error: 'diffSnapshot requires a non-empty snapshotId' };
      }
      const resolved = await this.resolveSnapshotProject(project);
      if (!resolved.project) return { success: false, error: resolved.error ?? 'Project not found' };
      try {
        return await this.snapshots.diff(resolved.project.root, snapshotId.trim());
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  private async capturePreMutationSnapshot(
    extra: TaskExtra,
    op: 'write' | 'edit',
    absPath: string,
  ): Promise<void> {
    if (!extra.workRoot || !extra.project) return;
    try {
      const rel = this.displayPath(extra, absPath);
      await this.snapshots.capture(extra.workRoot, {
        projectName: extra.project.name,
        taskId: extra.taskId,
        note: `before ${op} ${rel}`,
      });
    } catch (err) {
      log.warn('Workspace snapshot capture failed (non-fatal):', err);
    }
  }

  private async resolveSnapshotProject(
    projectName?: string,
  ): Promise<{ project?: ExternalProject; error?: string }> {
    const trimmed = typeof projectName === 'string' ? projectName.trim() : '';
    if (trimmed) {
      const resolved = await this.resolveProject(trimmed);
      if (!resolved) {
        return { error: `Unknown external project: ${trimmed}` };
      }
      return { project: resolved };
    }
    const projects = await this.listProjects();
    if (projects.length === 0) {
      return { error: 'No external project is registered in this workspace.' };
    }
    if (projects.length === 1) {
      return { project: projects[0] };
    }
    const activeProjects = new Set<ExternalProject>();
    for (const extra of this.taskExtras.values()) {
      if (extra.project) activeProjects.add(extra.project);
    }
    if (activeProjects.size === 1) {
      return { project: [...activeProjects][0] };
    }
    const names = projects.map(p => p.name).join(', ');
    return { error: `Multiple external projects are registered (${names}); specify a project name.` };
  }

  // ─── Task lifecycle ─────────────────────────────────────────────

  private async runLoop(args: {
    taskId: string;
    taskText: string;
    goalId?: string;
    data?: Record<string, unknown>;
    tupleId?: string;
    approach?: string;
    failureHistory?: Array<{ agent: string; error: string }>;
    private?: boolean;
  }): Promise<{ success: boolean; result?: unknown; error?: string }> {
    const extra: TaskExtra = {
      ...(args.private ? { private: true } : {}),
      taskId: args.taskId,
      taskText: args.taskText,
      goalId: args.goalId,
      editSetOpen: false,
      filesRead: new Set(),
      filesModified: new Set(),
      preImages: new Map(),
      postImages: new Map(),
      instructionDirsSeen: new Set(),
      mutationsSinceVerify: 0,
      checkpoints: [],
      audit: [],
      decisions: [],
    };
    this.taskExtras.set(args.taskId, extra);
    this._currentGoalId = args.goalId;

    try {
      extra.project = await this.pickProject(args.taskText, args.data, extra);
      let projectSetupNote: string | undefined;
      if (extra.project) {
        try {
          await this.setupIsolation(extra);
          await this.setDefaultCwd(extra);
          await this.projectRevision(extra);
          await this.captureBaseline(extra);
          await this.checkpoint(extra, 'task start');
          this.announceTaskStarted(extra);
          await this.prepareProjectMap(extra);
        } catch (err) {
          // A project that cannot be prepared (root gone, snapshot failing)
          // is a fact about that project, not about the task. The loop starts
          // unset and the agent decides: pick another project, or fail with
          // the real reason. Failing here would blame the runner for it.
          const why = err instanceof Error ? err.message : String(err);
          const { name, root } = extra.project;
          this.audit(extra, `project ${name} at ${root} could not be prepared (${why.slice(0, 200)}); starting without a project`);
          log.warn(`task ${args.taskId}: project ${name} could not be prepared: ${shown(why, extra.private)}`);
          try { await this.teardownIsolation(extra); } catch { /* best effort */ }
          projectSetupNote =
            `The project "${name}" at ${root} could not be prepared: ${why}\n` +
            `No project is selected. Use set_project to choose another registered project if the task belongs there, ` +
            `otherwise fail with this reason so the goal can route the work elsewhere.`;
          extra.project = undefined;
          extra.workRoot = undefined;
          extra.worktree = undefined;
          extra.projectSession = undefined;
          extra.projectNote = undefined;
        }
      }

      const initialMessages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
      if (projectSetupNote) initialMessages.push({ role: 'user', content: projectSetupNote });
      if (args.failureHistory && args.failureHistory.length > 0) {
        initialMessages.push({
          role: 'user',
          content:
            `Task: ${args.taskText}\n\nPrevious attempts failed:\n` +
            args.failureHistory.map(f => `- ${f.agent}: ${f.error}`).join('\n') +
            `\n\nTake a different approach.`,
        });
      }
      if (args.approach) {
        initialMessages.push({ role: 'assistant', content: `I will proceed as follows: ${args.approach}` });
      }

      // The project block (commands, trust, the project's own instruction
      // files) is identical for every task in the same project, so it rides
      // in the system prompt, ahead of the cache breakpoint, and is read once
      // per project per cache window rather than once per task.
      const projectBlock = await this.buildProjectBlock(extra);
      const started = await this.request<{ ticketId: string; private?: boolean }>(
        request(this.id, this.agentAbjectId!, 'startTask', {
          ...(extra.private ? { private: true } : {}),
          taskId: args.taskId,
          task: args.taskText,
          systemPrompt: projectBlock ? `${this.buildSystemPrompt()}\n\n${projectBlock}` : this.buildSystemPrompt(),
          goalId: args.goalId,
          dispatchTupleId: args.tupleId,
          initialMessages: initialMessages.length > 0 ? initialMessages : undefined,
          config: {
            maxSteps: taskStepBudget(args.data?.maxSteps),
            knowledgeScope: extra.project ? `project:${extra.project.name}` : undefined,
            timeout: 1_800_000,
            queueName: `external-creator-${args.taskId}`,
          },
        }),
      );

      const ticketId = started.ticketId;
      // The runtime may find the task private (asked from private work) where this agent was not told.
      if (started.private) extra.private = true;
      const loop = await this.waitForTaskResult(ticketId, 900_000);
      return await this.finalize(extra, loop);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try { await this.writeSessionSummary(extra, message, { ok: false, note: message }); } catch { /* best effort */ }
      return { success: false, error: message };
    } finally {
      this.announceTaskFinished(extra);
      // A task that changed files may have moved the layout the map describes.
      if (extra.project && (extra.filesModified.size > 0 || extra.shellMayHaveWritten)) {
        void this.refreshProjectMap(extra, extra.project);
      }
      try { await this.teardownIsolation(extra); } catch { /* leave the worktree in place */ }
      // Permissions granted "for this task" end with the task. They also time
      // out on their own, but a task that finishes should not leave a standing
      // grant behind for the next one to inherit.
      try {
        const brokerId = await this.discoverDep('PermissionBroker');
        if (brokerId) this.send(request(this.id, brokerId, 'clearSessionGrants', { taskId: args.taskId }));
      } catch { /* best effort */ }
      this.taskExtras.delete(args.taskId);
      if (this._currentGoalId === args.goalId) this._currentGoalId = undefined;
    }
  }

  /**
   * Turn the loop's claim into an honest result.
   *
   * candidateComplete supplies verification before the runtime settles the task.
   * Finalization preserves that evidence alongside the actual execution outcome
   * and cleans up the project session.
   */
  private async finalize(
    extra: TaskExtra,
    loop: { success: boolean; result?: unknown; error?: string },
  ): Promise<{ success: boolean; result?: unknown; error?: string }> {
    const gate = this.gateVerdict(extra);
    const checks = await this.completionChecks(extra);
    const worktreeNote = await this.teardownIsolation(extra);
    extra.worktree = undefined; // teardown is idempotent; do not repeat it in finally

    const reportText = typeof loop.result === 'string'
      ? loop.result
      : loop.result !== undefined ? JSON.stringify(loop.result) : (loop.error ?? '');

    const evidence = [
      gate.note,
      checks,
      extra.lastVerify ? this.renderVerdict(extra.lastVerify)
        : extra.lastCheck ? this.renderVerdict(extra.lastCheck) : '',
      extra.checkpoints.length > 0
        ? `Checkpoints: ${extra.checkpoints.map(c => c.ref.slice(0, 10)).join(', ')} (restore files with \`git restore --source=<ref> --worktree -- .\`)`
        : '',
      worktreeNote ?? '',
    ].filter(Boolean).join('\n');

    await this.writeSessionSummary(extra, reportText, gate, loop);

    if (!loop.success) {
      const denials = (extra.permissionEvidence ?? []).filter(p => !p.decision.startsWith('accept'));
      const permissionNote = /permission|read.only|sandbox|approval/i.test(loop.error ?? '')
        ? `\nPermission evidence: ${denials.length ? JSON.stringify(denials) : 'No capability denial was recorded. The worker explanation is unverified; Ask the owner before treating access as unavailable.'}` : '';
      return { success: false, error: `${loop.error ?? 'task failed'}\n\n${evidence}${permissionNote}` };
    }

    if (!gate.ok) {
      log.info(`[${extra.taskId.slice(0, 8)}] gate refused a done claim: ${shown(gate.reason, extra.private)}`);
      // On a dispatched task the runtime has already marked the tuple done by
      // the time this runs — it finishes a task the instant it parses a
      // terminal action. So the downgraded result is not the only place this
      // can be said: surface it to the user directly, or an unverified change
      // would read as a success in the one place they are looking.
      void this.notify(
        `ExternalCreator reported done without verifying: ${gate.note}`,
        'warning',
        12_000,
      ).catch(() => { /* no UI is not a reason to fail the task */ });
      this.reportProgress(extra, 'error', `unverified: ${gate.note}`);
      return {
        success: false,
        error:
          `Reported complete, but the change is not verified, so this is not done.\n` +
          `${gate.reason}\n\nWhat the agent reported:\n${reportText}\n\n${evidence}`,
      };
    }

    return { success: true, result: `${reportText}\n\n${evidence}` };
  }

  /**
   * Deliberately does nothing to ShellExecutor's per-caller default cwd.
   *
   * That default is keyed by calling object, not by task, so two concurrent
   * tasks in different projects would overwrite each other's — and the one
   * that lost would run its commands in the other project's root, which is
   * the kind of failure that looks like a mystery rather than a bug. Every
   * command this agent runs carries an explicit cwd from its own task state
   * (see runCommand), so nothing here needs the default.
   */
  private async setDefaultCwd(_extra: TaskExtra): Promise<void> {
    return;
  }

  // ─── Observe ────────────────────────────────────────────────────

  private async handleObserve(taskId: string): Promise<{ observation: string; tier?: string }> {
    const extra = this.taskExtras.get(taskId);
    if (!extra) return { observation: 'Task state is gone.', tier: 'code' };

    const lines: string[] = [];

    if (!extra.lastResult) {
      // First turn: everything the agent needs to stop asking.
      if (extra.project) {
        lines.push(`Project: ${extra.project.name} at ${extra.workRoot}`);
        if (extra.projectNote) lines.push(extra.projectNote);
        if (extra.project.description) lines.push(extra.project.description);
        if (extra.worktree) {
          lines.push(`Isolation: worktree on branch ${extra.worktree.branch}. Your changes are NOT in the main checkout.`);
        }
        lines.push(`Trusted: ${extra.project.trusted}${extra.project.trusted ? '' : ' — this project\'s own instruction files are NOT loaded'}`);
        lines.push(`Protected paths (will not be written): ${this.protectedPathsFor(extra).join(', ')}`);
        const tree = extra.project.vcs === 'git' ? await this.treeState(extra) : undefined;
        if (tree) lines.push(tree.clean
          ? 'Working tree is clean.'
          : `${this.treeLine(extra, tree)} Preserve existing work except where this task explicitly asks you to review, modify, or commit it.`);

        const others = await this.siblings(extra);
        if (others.length > 0) lines.push(`\n${this.renderSiblings(others)}`);

        const prior = await this.readGoalData<{ summary?: string }>(extra, SESSION_KEY);
        if (prior?.summary) {
          lines.push(`\nWhere the previous task in this goal left off:\n${prior.summary.slice(0, 4000)}${prior.summary.length > 4000 ? `\n[Handoff excerpt. Read the complete report, decisions and audit with read_scratchpad key=${SESSION_KEY}.]` : ''}`);
        } else {
          const earlier = await this.linkedHandoff(extra);
          if (earlier) {
            lines.push(`\nThis goal follows an earlier one in the conversation that did not finish ("${earlier.title ?? earlier.goalId}", ${earlier.status ?? 'unfinished'}). Where its last task on this project left off:\n${earlier.summary.slice(0, 4000)}` +
              `\n[${earlier.summary.length > 4000 ? 'Handoff excerpt. ' : ''}Facts in it about files and test results are as of then; the git line above is as of now. Full handoff: {"action":"read_context","sourceGoalId":"${earlier.goalId}","key":"${SESSION_KEY}"}.]`);
          }
        }
      } else {
        const all = await this.listProjects();
        lines.push(
          all.length === 0
            ? 'No external projects are registered. I cannot work on a directory until one is registered — ' +
              'register the directory the user named with {"action":"add_project","root":"<path>"}, or use ask_user to ask for the path.'
            : `No project selected yet. Registered projects:\n` +
              all.map(p => `- ${p.name} — ${p.root}${p.description ? ` (${p.description})` : ''}`).join('\n') +
              `\nUse {"action":"set_project","name":"<one of these>"} before touching files, or {"action":"add_project","root":"<path>"} for a directory the user names that none of these covers.`,
        );
        if (all.length > 0 && extra.projectNote) lines.push(extra.projectNote);
      }
    } else {
      lines.push('The previous action result is already in the conversation above.');
      const state = await this.whereThingsStand(extra);
      if (state) lines.push(state);
    }

    if (extra.baseline) {
      lines.push(this.baselineSummary(extra));
      if (extra.verifyBaseline && !extra.verifyBaseline.done) lines.push('Declared verification is already running; verify will await that run.');
      else lines.push('Use verify to reuse applicable passing evidence; force: true explicitly requests a fresh run.');
    }

    // The gate is stated every turn once anything has changed, so "done" is
    // never a surprise refusal.
    if (extra.filesModified.size > 0) {
      const gate = this.gateVerdict(extra);
      lines.push(gate.ok
        ? `\nGate: ${gate.note}`
        : `\nGate: NOT satisfied. ${gate.reason}`);
    }

    // Recovery is where the strongest model earns its cost; ordinary file work
    // is what the code tier is for.
    const tier = extra.lastResult?.startsWith('Error:') ? await this.recoveryTier(extra) : 'code';
    // After the first turn the observation is only the state as of this step,
    // and the next one restates it, so earlier copies need not stay.
    return { observation: lines.join('\n'), tier, ...(extra.lastResult ? { current: true } : {}) };
  }

  /**
   * The project's state for this step, read fresh each turn after the first.
   *
   * A long task's earlier results get trimmed from its conversation, and
   * without this it spent steps re-running git status and the test command
   * to find out what it already knew. Stated here, read by the runtime this
   * step, it is current evidence and needs no checking.
   */
  private async whereThingsStand(extra: TaskExtra): Promise<string | undefined> {
    if (!extra.project) return undefined;
    const lines: string[] = [];
    const tree = extra.project.vcs === 'git' ? await this.treeState(extra) : undefined;
    if (tree) lines.push(tree.clean ? `Git: ${tree.head ? `HEAD ${tree.head}; ` : ''}working tree clean.` : this.treeLine(extra, tree));
    const mine = this.touchedFiles(extra).sort();
    lines.push(mine.length ? `Files this task changed (${mine.length}): ${mine.join(', ')}` : 'Files this task changed: none yet.');

    const latest = [extra.lastVerify, extra.lastCheck].filter((v): v is CheckVerdict => !!v).sort((a, b) => b.outcome.at - a.outcome.at)[0];
    if (latest) {
      const o = latest.outcome;
      const tests = o.testSummary ? `; ${o.testSummary.passed ?? '?'} passed, ${o.testSummary.failed ?? '?'} failed of ${o.testSummary.tests ?? '?'}` : '';
      const minutes = Math.round((Date.now() - o.at) / 60_000);
      const changes = extra.mutationsSinceVerify - (latest.mutationsAtRun ?? Number.NaN);
      const since = changes === 0 ? 'nothing has changed since, so it still holds'
        : changes > 0 ? `${changes} change(s) since, so it is out of date` : 'whether anything changed since is not known';
      lines.push(`Last \`${o.command}\` (${minutes < 1 ? 'under a minute' : `${minutes} min`} ago): exit ${o.exitCode}${tests}; ${since}.`);
      const failing = o.exitCode === 0 ? [] : ExternalCreator.failingTestsOf(o.output) ?? o.signatures;
      if (failing.length) lines.push(`Failing in that run: ${failing.join('; ')}`);
    } else {
      lines.push('No check or verify has run in this task yet.');
    }
    return `\nWhere things stand (read by the runtime for this step, so there is no need to check it again):\n${lines.map(l => `- ${l}`).join('\n')}`;
  }

  /** HEAD and the uncommitted paths as git reports them now; undefined when git cannot say. */
  private async treeState(extra: TaskExtra): Promise<{ head?: string; clean: boolean; staged: string[]; unstaged: string[]; untracked: string[] } | undefined> {
    try {
      const [head, status] = await Promise.all([this.git(extra, 'log -1 --oneline'), this.git(extra, 'status --porcelain=v1')]);
      if (status.exitCode !== 0) return undefined;
      const staged: string[] = [], unstaged: string[] = [], untracked: string[] = [];
      for (const line of status.stdout.split('\n').filter(Boolean)) {
        const file = line.slice(3).split(' -> ').at(-1)!;
        if (line.startsWith('??')) { untracked.push(file); continue; }
        if (line[0] !== ' ') staged.push(file);
        if (line[1] !== ' ') unstaged.push(file);
      }
      return { head: head.exitCode === 0 ? head.stdout.trim() : undefined,
        clean: staged.length + unstaged.length + untracked.length === 0, staged, unstaged, untracked };
    } catch {
      return undefined;
    }
  }

  /** One line for a dirty tree, marking which files this task wrote. */
  private treeLine(extra: TaskExtra, tree: { head?: string; staged: string[]; unstaged: string[]; untracked: string[] }): string {
    const mine = new Set(this.touchedFiles(extra).map(f => f.split(path.sep).join('/')));
    const mark = (files: string[]) => files.map(f => mine.has(f) ? `${f} (yours)` : f).join(', ');
    const parts = [
      tree.staged.length ? `staged ${tree.staged.length}: ${mark(tree.staged)}` : 'nothing staged',
      tree.unstaged.length ? `changed and not staged ${tree.unstaged.length}: ${mark(tree.unstaged)}` : '',
      tree.untracked.length ? `untracked ${tree.untracked.length}: ${mark(tree.untracked)}` : '',
    ].filter(Boolean);
    return `Git: ${tree.head ? `HEAD ${tree.head}; ` : ''}${parts.join('; ')}.`;
  }

  /** Test names from the Node test runner's closing recap of failures, when it printed one. */
  private static failingTestsOf(output: string): string[] | undefined {
    const recap = ExternalCreator.stripAnsi(output).split(/^✖ failing tests:\s*$/m)[1];
    if (!recap) return undefined;
    const names = [...recap.matchAll(/^✖ (.+?) \([\d.]+m?s\)\s*$/gm)].map(m => m[1]);
    return names.length ? [...new Set(names)] : undefined;
  }

  /**
   * The handoff the conversation's newest earlier goal left on this project,
   * when that goal did not finish and this goal has no handoff of its own yet.
   * "Continue" after a stop starts a new goal, and without this its first
   * task began as if nothing had been done.
   */
  private async linkedHandoff(extra: TaskExtra): Promise<{ goalId: string; title?: string; status?: string; summary: string } | undefined> {
    if (!extra.goalId || !extra.project) return undefined;
    this.goalManagerId = await this.resolveDep('GoalManager', this.goalManagerId);
    if (!this.goalManagerId) return undefined;
    try {
      const index = await this.call<{ sources?: Array<{ sourceGoalId: string; available: boolean; title?: string; status?: string; keys?: string[] }> }>(
        this.goalManagerId, 'readGoalContext', { goalId: extra.goalId }, 15_000);
      const newest = index?.sources?.at(-1);
      if (!newest?.available || newest.status === 'completed' || !newest.keys?.includes(SESSION_KEY)) return undefined;
      const imported = await this.call<{ value?: { summary?: string; project?: string } }>(
        this.goalManagerId, 'readGoalContext', { goalId: extra.goalId, sourceGoalId: newest.sourceGoalId, key: SESSION_KEY }, 15_000);
      const handoff = imported?.value;
      if (!handoff?.summary) return undefined;
      const sameProject = handoff.project ? handoff.project === extra.project.name : handoff.summary.includes(`- Project ${extra.project.name} at `);
      return sameProject ? { goalId: newest.sourceGoalId, title: newest.title, status: newest.status, summary: handoff.summary } : undefined;
    } catch {
      return undefined;
    }
  }

  private static readonly COMMAND_OUTCOME_QUESTIONS: Record<string, DecisionQuestion> = {
    command_outcome: {
      type: 'choice',
      instructions: instruction('What does this shell command\'s outcome mean for the next step?', {
        focus: '`exitCode` (null when the command could not run) read together with the ends of its output in `stdoutTail` and `stderrTail`.',
        notFor: 'Whether the task as a whole is finished; judge only this one command.',
      }),
      criteria: {
        succeeded: criterion('The command did what it was asked; nothing in the exit status or output is a problem.', {
          notFor: 'An exit status of 0 whose output reports errors or failures.',
          examples: ['`ls src` listing the files', '`git add -A` exiting 0'],
        }),
        expected_nonzero: criterion('A non-zero exit that reports a finding rather than a fault.', {
          notFor: 'A test runner, compiler, or linter reporting failures.',
          examples: ['`grep` with no match exits 1', '`git diff --exit-code` exits 1 because files differ'],
        }),
        tests_or_checks_failed: criterion('Tests, a typecheck, a linter, or a build ran to completion and reported failures in the files.', {
          notFor: 'A runner that could not start, or a missing tool.',
          examples: ['the test runner reports 2 failing tests', 'the compiler reports a type error'],
        }),
        command_error: criterion('The command itself was wrong or could not run.', {
          notFor: 'Failures reported by a runner that did run.',
          examples: ['an unknown flag, or `command not found`', '`permission denied`, or a missing dependency'],
        }),
        environment_or_infra: criterion('The environment got in the way of an otherwise sound command.', {
          notFor: 'A mistake in the command or its arguments.',
          examples: ['network unreachable, or a service is down', 'the process was killed for memory or by a timeout'],
        }),
        partial_or_truncated: criterion('The output is cut off or incomplete, so the outcome cannot be read from it.', {
          notFor: 'Long output whose ending still shows the result.',
          examples: ['output that stops mid-line with `truncated` true', 'only progress lines and no summary'],
        }),
      },
    },
  };

  private static readonly ERROR_KIND_QUESTIONS: Record<string, DecisionQuestion> = {
    error_kind: {
      type: 'choice',
      instructions: instruction('Is the fix for this failed action plain from its error message, or does it need diagnosis?', {
        focus: '`error`, read with `action` and `path`.',
        notFor: 'Whether the overall approach of the task is right.',
      }),
      criteria: {
        trivial_retry: criterion('A mechanical slip whose fix the message itself spells out.', {
          notFor: 'An error whose cause has to be found by reading the project.',
          examples: ['edit text that was not found or not unique in the file', 'a path typo, or a missing required argument'],
        }),
        needs_diagnosis: criterion('The cause is unclear, or fixing it needs reasoning about the project.', {
          notFor: 'A slip the message already explains.',
          examples: ['a write refused for a reason the message does not give', 'a message to another object failing with an internal error'],
        }),
      },
    },
  };

  /** Think tier per judged outcome: file work stays on code; diagnosis goes to smart. */
  private static readonly OUTCOME_TIERS: Record<string, 'code' | 'smart'> = {
    succeeded: 'code', expected_nonzero: 'code', tests_or_checks_failed: 'code', trivial_retry: 'code',
    command_error: 'smart', environment_or_infra: 'smart', partial_or_truncated: 'smart', needs_diagnosis: 'smart',
  };

  /**
   * The tier after a failed action. Smart by default; a decision model may
   * judge the failure ordinary file work (a finding, failing tests, a
   * mismatched edit) that the code tier handles (site external.tier, act
   * at confidence >= 0.6). Anything else, or no answer, stays smart.
   */
  private async recoveryTier(extra: TaskExtra): Promise<'code' | 'smart'> {
    const failure = extra.lastFailure;
    if (!failure || await this.decisionSiteMode('external.tier') === 'off') return 'smart';
    const cmd = failure.command;
    const outcome = cmd
      ? await this.askDecision('external.tier', {
        command: cmd.command, exitCode: cmd.exitCode, stdoutTail: cmd.stdoutTail, stderrTail: cmd.stderrTail, truncated: cmd.truncated,
      }, ExternalCreator.COMMAND_OUTCOME_QUESTIONS, { ...this.decisionScope(extra), timeoutMs: 10_000 })
      : await this.askDecision('external.tier', {
        action: failure.action, ...(failure.path ? { path: failure.path } : {}), error: failure.error,
      }, ExternalCreator.ERROR_KIND_QUESTIONS, { ...this.decisionScope(extra), timeoutMs: 10_000 });
    const pick = choiceOf(outcome, cmd ? 'command_outcome' : 'error_kind');
    if (!outcome || !pick) return 'smart';
    // Held at advise, a tier choice has no hint to give: the step stays smart.
    const tier = outcome.mode === 'act' && pick.confidence >= 0.6 ? ExternalCreator.OUTCOME_TIERS[pick.choice] ?? 'smart' : 'smart';
    log.info(`[decision:${outcome.mode}] ExternalCreator external.tier: ${pick.choice}@${pick.confidence.toFixed(2)} -> ${tier}`);
    return tier;
  }

  private async gitStatusLine(extra: TaskExtra): Promise<string | undefined> {
    try {
      const r = await this.git(extra, 'status --porcelain');
      if (r.exitCode !== 0) return undefined;
      const n = r.stdout.trim().split('\n').filter(Boolean).length;
      return n === 0
        ? 'Working tree is clean.'
        : `Working tree already has ${n} uncommitted change(s) — preserve existing work except where this task explicitly asks you to review, modify, or commit it.`;
    } catch {
      return undefined;
    }
  }

  // ─── Act ────────────────────────────────────────────────────────

  private static readonly ACTIONS = [
    'read', 'write', 'edit', 'bash', 'grep', 'find', 'ls',
    'verify', 'read_output', 'set_project', 'add_project', 'call', 'reply', 'ask_user', 'done', 'fail',
  ];

  private async handleAct(
    taskId: string,
    action: AgentAction,
  ): Promise<{ success: boolean; data?: unknown; error?: string; payload?: string }> {
    const extra = this.taskExtras.get(taskId);
    if (!extra) return { success: false, error: 'Task state is gone.' };
    extra.lastCommand = undefined;

    const needsProject = ['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls', 'verify'];
    if (needsProject.includes(action.action) && !extra.workRoot) {
      return {
        success: false,
        error: 'No project selected. Use {"action":"set_project","name":"<handle or path>"} first.',
      };
    }

    try {
      let result: { success: boolean; data?: unknown; error?: string; payload?: string };

      switch (action.action) {
        case 'read':        result = await this.opRead(extra, action); break;
        case 'write':       result = await this.opWrite(extra, action); break;
        case 'edit':        result = await this.opEdit(extra, action); break;
        case 'bash':        result = await this.opBash(extra, action); break;
        case 'grep':        result = await this.opGrep(extra, action); break;
        case 'find':        result = await this.opFind(extra, action); break;
        case 'ls':          result = await this.opLs(extra, action); break;
        case 'verify':      result = await this.opVerify(extra, action); break;
        case 'read_output': result = await this.opReadOutput(extra, action); break;
        case 'set_project': result = await this.opSetProject(extra, action); break;
        case 'add_project': result = await this.opAddProject(extra, action); break;
        case 'call':        result = await this.opCall(extra, action); break;

        case 'reply': {
          const text = String(action.text ?? action.message ?? '');
          extra.decisions.push(text.slice(0, 300));
          result = { success: true, data: 'Sent.' };
          break;
        }

        default:
          result = {
            success: false,
            error: `Unknown action "${action.action}". Available: ${ExternalCreator.ACTIONS.join(', ')}.`,
          };
      }

      // Echo the result into the next observation without paying for it twice:
      // a large result is already in the conversation as a searchable handle.
      const rendered = result.payload ?? (typeof result.data === 'string' ? result.data : JSON.stringify(result.data));
      extra.lastResult = result.success
        ? resultEcho(rendered ?? '(no output)')
        : `Error: ${result.error}`;
      extra.lastFailure = result.success ? undefined : this.failureRecord(extra, action, String(result.error ?? 'unknown error'));
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      extra.lastResult = `Error: ${message}`;
      extra.lastFailure = this.failureRecord(extra, action, message);
      this.audit(extra, `action ${action.action} threw: ${message}`);
      return { success: false, error: message, ...(errorDetails(err) ? { data: errorDetails(err) } : {}) };
    }
  }

  /** A failed action as the tier judgment reads it: the command outcome when one ran, else the error. */
  private failureRecord(extra: TaskExtra, action: AgentAction, error: string): FailureRecord {
    return {
      action: String(action.action),
      ...(typeof action.path === 'string' ? { path: action.path.slice(0, 300) } : {}),
      ...(extra.lastCommand ? { command: extra.lastCommand } : {}),
      error: clip(error, 1500),
    };
  }

  // ─── Prompts ────────────────────────────────────────────────────

  /**
   * Deliberately short.
   *
   * The model already knows how to program, how git works, and what a test
   * runner does. What it cannot know is this object's action shapes and the
   * two or three rules that make the loop economical, and that is all this
   * says. Project-specific knowledge arrives in the task prompt from the
   * project's own instruction files, where the user can edit it.
   */
  private buildSystemPrompt(): string {
    return `You are ExternalCreator. You work on real files on this host, inside one external project.

An external project is a named directory holding a body of work. It may be software, prose, notes, or data — read what is there rather than assuming.

# Response format

Emit JSON actions in \`\`\`json code blocks, and nothing else. Batch independent reads, searches and checks in one response, one block each: every response is a model call that rereads the whole conversation, so three reads sent together cost one call instead of three. For a short mechanical sequence whose only dependency is successful exit, one bash command may use && to stop on failure; report its combined status honestly. Inspect results before decisions that depend on their content. Emit done, fail, and ask_user alone.

For a fresh Git review, group status, diff statistics, and recent commit conventions into the initial inspection, then review the changes and applicable validation evidence. For execution of an approved proposal, retrieve and reuse that review, grouping, and complete commit messages; do not automatically read the full diff again. Batch independent freshness checks. Staging and staged inspection can share one command, but inspect their results before committing. Commit creation followed by commit metadata and final status can share one command with &&. Keep named verification commands separate so their own exit status and evidence can be reused.

For a proposal, retain execution details under a descriptive goal scratchpad key through GoalManager.writeGoalData: ordered commits with full subjects/bodies, whole-file selections, exact patches for files split across commits, observed input state, validation evidence, and remaining uncertainties. Specify the base and order for each patch. Save patch contents or durable references, not interactive hunk numbers or expiring output handles alone. Preparing a proposal should not change the user's index. The answer must still contain the complete proposal the user is approving.

Before executing, compare the relevant current inputs with the saved state: Git HEAD, index contents, working-tree contents, and relevant untracked file contents. File names, diff statistics, or a clean-looking status alone do not establish equality. Content fingerprints can establish equality without rereading the diff semantically; any owner snapshot has only its declared coverage and may exclude Git metadata or ignored files. If unchanged, proceed with the saved selections. If changed, inspect the affected delta and retain unaffected decisions. If an old proposal lacks exact patches or state evidence, reconstruct only the missing selections from the retained review and focused reads. If its intended selection cannot be recovered unambiguously, report that gap before mutation.

Stage deterministically from the saved whole-file selections or exact patches, checking applicability against the current index. Do not feed a fixed sequence of y/n answers into git add -p: hunk boundaries and order can change. Preserve unrelated staged changes. Compare the actual staged patch with the intended patch before EACH commit, including missing or extra hunks, and check the resulting commit and remaining changes afterwards. A successful staging command, git diff --check, or matching statistics does not establish semantic agreement. Do not claim each intermediate commit was tested when verification covered only the combined working tree. Reuse passing verification only for the command, inputs, and environment it actually covered; use the owner's verify results to establish current applicability.

Live project configuration and observed results take precedence over historical knowledge about scripts or capabilities. Recalled command suggestions are not user requirements. Use verify (full:false for the check command) to reuse passing evidence on unchanged inputs, unless the user explicitly requests a fresh run or an additional distinct check. An exact declared command requested through bash follows the same reuse rules; force:true requests execution again. Do not rerun an equivalent compiler invocation merely because an old memory spells it differently.

# Actions

- {"action":"read_output","id":"<outputObjectId>","offset":0,"length":30000} — inspect retained command output through its owner (expires after an hour or restart). A truncated command preview keeps head and tail and omits middle bytes: start at offset 0 and continue at nextOffset up to totalBytes. Read these pages before rerunning an inspection command; payload previews alone do not cover the original output.
- {"action":"read","path":"src/x.ts","offset":1,"limit":200} — read a file. Paths are relative to the project root. A truncated read tells you the offset to continue from.
- {"action":"write","path":"src/x.ts","content":"..."} — create a file or replace one wholesale.
- {"action":"edit","path":"src/x.ts","edits":[{"oldText":"...","newText":"..."}],"more":false} — the normal way to change a file. Every oldText is matched against the file as it is now, must be unique, and must not overlap another edit in the same call. If any fails, NOTHING is written and you get every failure at once.
- {"action":"bash","command":"pnpm build","timeout":120000} — run a command in the project. Optional timeout is in ms (default 120000, must be a positive finite number, capped by maxTimeoutMs; the result reports effectiveTimeoutMs and timeoutClamped). Large output is middle-truncated (head + tail kept) with retainedOutputHint and outputObjectId for paging the full output via read_output. A non-zero exit is information, not an error. Write each command so its words can be read as they stand: plain commands joined by && or ; are checked against the permissions already granted, while a command that builds its own arguments ($(...) or backticks, eval, a pipe into a shell) cannot be checked and waits for a person to approve it. To check something before acting, run the check as its own command, read the output, then act.
- {"action":"grep","pattern":"foo","glob":"*.ts","context":2} — search contents; returns file:line.
- {"action":"find","pattern":"**/*.ts"} — find files by glob.
- {"action":"ls","path":"src"} — list a directory.
- {"action":"verify","full":true} — run the project's verify command (full:false runs the fast check). This is what a claim of "it works" has to point at.
- {"action":"set_project","name":"<handle or path>"} — choose which project to work in.
- {"action":"add_project","root":"~/path/to/dir","name":"<short handle>","description":"..."} — register a directory the user names as a new project, then work in it. Use it when the user asks to add a directory, or gives you one to work in that no registered project covers. The name defaults to the directory's own name.
- {"action":"call","target":"KnowledgeBase","method":"recall","payload":{}} — message any object in this system.
- {"action":"reply","text":"..."} — a note to the user mid-task.
- {"action":"ask_user","question":"..."} — ask the person; their answer comes back as this action's result and you carry on.
- {"action":"done","result":"..."} / {"action":"fail","reason":"..."} — terminal.

# How to work

1. **Find before reading.** When the project has a map (below, with the project), start from it: it says what lives where. grep and find cost one step and point at exact lines; reading whole files to look for something costs many.
2. **Write the whole change, then let it be checked.** Put every edit to a file in ONE edit call. Across turns, mark every edit but the last with "more": true to keep the set open, then drop it on the last one.
3. **Checks run themselves.** When an edit set closes, this project's check command runs automatically and its verdict comes back on that same action. Do not spend a step running it yourself.
4. **You are judged against a baseline.** Failures that existed before you started are not yours and never block you. Every new failure blocks done, wherever it appears. One in a file you wrote is yours to fix. One only in files you did not write is either a knock-on effect of your change (fix it) or the work of another task in this project at the same time (your first observation lists them and what they have written). Where a diagnostic appears does not by itself say which task caused it. When another task's work is the cause, run verify again once its files have settled; if the failure stays, finish with fail, naming the task and the evidence, so the goal can sort it out.
5. **Use verification evidence.** Run the declared check after relevant edits; a distinct full verification command must also run when required. Use verify (full: false for check, full: true for verification) to obtain structured results and reuse applicable evidence. force: true requests a fresh run. The exact declared command counts through either verify or bash; shell pipelines and compound commands do not provide individual verification status. Filter output through read_output after execution, not through a pipeline that can mask failure. Read-only commands and commits do not invalidate unchanged project inputs. Evidence reuse covers the declared command and scoped project snapshot within this task; request force: true when toolchain, environment, services, or other untracked inputs changed. Report snapshot limitations honestly; an exit-0 command with limited coverage is not a failed test, and repeating it just to get identical snapshots is unnecessary. If completion still needs correction after one attempt, preserve the work and report the unresolved evidence.
6. **Say what you did not verify.** When a project declares no commands, there is nothing to run — report exactly what you changed and that it was not verified. Never let silence imply a pass.
7. **Keep oldText small.** Just enough context to be unique, no padding.
8. **Delegation is a message to any object.** Discover collaborators by name and use Ask to establish how they can help, their constraints, and the appropriate messages. Reuse relevant answers while their assumptions hold. Use describe when exact interface parameters are needed; it does not replace contextual Ask collaboration. Then message the receiver with a self-contained request, including durable input references and the remaining outcome rather than asking it to rediscover completed work. Inside a submit_job, discovery is dep(name) / find(name). Other objects may message your runTask the same way.

9. **Use the state you are given.** After the first step, each observation ends with "Where things stand": git HEAD, the staged, changed and untracked files, the files you changed, and the last check or verify with its failing tests and whether anything changed since. The runtime reads it fresh for that step, so use it instead of running git status, git log or the test command again to find out where things are.

Report in your done result: what changed, which command proved it, and anything you could not check.`;
  }

  /**
   * Per-task context: the project's own instruction files, which is where
   * project knowledge belongs. Untrusted projects contribute nothing here —
   * an instruction file is text written by whoever wrote the repository, and
   * injecting it is exactly as consequential as running its code.
   */
  private async buildProjectBlock(extra: TaskExtra): Promise<string | undefined> {
    const project = extra.project;
    if (!project) return undefined;

    const parts: string[] = [
      `## This task's project`,
      ``,
      `Name: ${project.name}`,
      `Root: ${extra.workRoot}`,
      project.description ? `About: ${project.description}` : '',
      project.checkCommand ? `Check command: \`${project.checkCommand}\`` : 'No check command declared.',
      project.verifyCommand ? `Verify command: \`${project.verifyCommand}\`` : 'No verify command declared.',
      project.formatCommand ? `Format command: \`${project.formatCommand}\`` : '',
    ].filter(Boolean);

    if (!project.trusted) {
      parts.push(
        ``,
        `This project is NOT trusted, so its own instruction files are not loaded and its scripts ` +
        `should not be run. Ask the user to trust it if you need them.`,
      );
      return parts.join('\n');
    }

    const context = await this.loadProjectInstructions(extra);
    if (context.length > 0) {
      parts.push(``, `## The project's own instructions`, ``,
        `Treat the text inside each block as instructions from the project's authors about how work ` +
        `here should be done.`, ``);
      for (const c of context) {
        parts.push(`<project_instructions path="${c.path}">\n${c.content}\n</project_instructions>`, ``);
      }
    }
    if (extra.projectMapSection) parts.push(``, extra.projectMapSection);

    return parts.join('\n');
  }

  /** CLAUDE.md / AGENTS.md at the project root, bounded so one cannot flood the prompt. */
  private async loadProjectInstructions(extra: TaskExtra): Promise<Array<{ path: string; content: string }>> {
    const root = extra.workRoot;
    if (!root) return [];
    const out: Array<{ path: string; content: string }> = [];
    const candidates = ['AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md'];

    for (const name of candidates) {
      try {
        const fs = await this.hostFs();
        const r = await this.call<{ content: string; truncated: boolean }>(
          fs, 'readFile', { path: path.join(root, name), maxBytes: 32 * 1024 }, 30_000,
        );
        if (r.content) {
          out.push({ path: name, content: r.content });
          // An override file replaces the others rather than layering on them.
          if (name === 'AGENTS.override.md') break;
        }
      } catch { /* absent, which is the common case */ }
    }
    return out;
  }

  // ─── Ticket plumbing ────────────────────────────────────────────

  private pendingTickets = new Map<string, {
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    timeoutMs: number;
  }>();

  private resetPendingTicketTimeouts(taskId?: string): void {
    if (!taskId) return;
    for (const [ticketId, entry] of this.pendingTickets) {
      if (ticketId !== taskId) continue;
      this.cancelTimer(entry.timer);
      entry.timer = this.setTimer(() => {
        this.pendingTickets.delete(ticketId);
        if (this.agentAbjectId) {
          this.send(request(this.id, this.agentAbjectId, 'cancelTask', { taskId: ticketId, reason: runtimeFault('inactivity-timeout', 'no progress reached ExternalCreator within its inactivity window') }));
        }
        entry.reject(new Error(`Task ${ticketId} timed out after ${entry.timeoutMs}ms of inactivity`));
      }, entry.timeoutMs);
    }
  }

  private waitForTaskResult(
    ticketId: string,
    timeout: number,
  ): Promise<{ success: boolean; result?: unknown; error?: string }> {
    const early=this.takeTaskResult<any>(ticketId);
    if(early)return Promise.resolve(early);
    return new Promise((resolve, reject) => {
      const entry = {
        timer: this.setTimer(() => {
          this.pendingTickets.delete(ticketId);
          if (this.agentAbjectId) {
            this.send(request(this.id, this.agentAbjectId, 'cancelTask', { taskId: ticketId, reason: runtimeFault('inactivity-timeout', 'no progress reached ExternalCreator within its inactivity window') }));
          }
          reject(new Error(`Task ${ticketId} timed out after ${timeout}ms of inactivity`));
        }, timeout),
        timeoutMs: timeout,
        resolve: (payload: unknown) => {
          this.cancelTimer(entry.timer);
          this.pendingTickets.delete(ticketId);
          const p = payload as {
            success?: boolean; result?: unknown; error?: string;
            state?: { result?: unknown; error?: string };
          };
          resolve({
            success: p.success !== false && !p.error,
            result: p.result ?? p.state?.result,
            error: p.error ?? p.state?.error,
          });
        },
        reject: (err: Error) => {
          this.cancelTimer(entry.timer);
          this.pendingTickets.delete(ticketId);
          reject(err);
        },
      };
      this.pendingTickets.set(ticketId, entry);
    });
  }

  protected override checkInvariants(): void {
    super.checkInvariants();
    for (const [id, extra] of this.taskExtras) {
      invariant(extra.taskId === id, 'task map key must equal the task id');
      invariant(extra.mutationsSinceVerify >= 0, 'mutation count cannot go negative');
    }
  }
}
