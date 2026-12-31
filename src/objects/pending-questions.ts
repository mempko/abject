/**
 * Per-task tracking and TaskSession serialization for non-blocking `ask_user`
 * requests, strictly enforcing "Silence is not consent".
 *
 * Pending, declined, cancelled, timed-out, or unknown dialogs NEVER fabricate
 * consent (`consented` is true if and only if the person explicitly answered
 * and confirmed).
 */

import { require as precondition, ensure, invariant, requireNonEmpty } from '../core/contracts.js';
import type { DialogAnswer, DialogStatus } from './dialog-broker.js';

export type PendingQuestionStatus = DialogStatus;

export const SILENCE_IS_NOT_CONSENT_NOTICE =
  'Silence is not consent: no affirmative answer was received from the user. Do not assume approval or proceed with actions that require user consent.';

export const DECLINED_CONSENT_NOTICE =
  'The user declined to answer or confirm. Do not assume consent or proceed with actions that require user approval.';

export interface PendingQuestionRecord {
  /** Request handle exposed to the agent as `request_id`. Defaults to `dialogId`. */
  requestId: string;
  /** Backing DialogBroker dialogId. */
  dialogId: string;
  /** Owning task id. */
  taskId: string;
  /** Optional goal id associated with the task. */
  goalId?: string;
  /** Question text shown to the person. */
  question: string;
  /** Optional quick-pick choices shown to the person. */
  choices?: string[];
  /** Whether this question gates an action requiring explicit user consent. */
  requiresConsent?: boolean;
  /** Epoch ms when the question was opened. */
  openedAt: number;
  /** Current lifecycle status. */
  status: PendingQuestionStatus;
  /** True ONLY when the person explicitly answered and confirmed. */
  consented: boolean;
  /** Typed response text, populated only when `status === 'answered'`. */
  answer?: string;
  /** Selected option id, populated only when `status === 'answered'`. */
  option?: string;
  /** Which surface delivered the person's response. */
  via?: 'presenter' | 'responder' | 'chat';
  /** Epoch ms when the question reached a resolved state. */
  resolvedAt?: number;
}

export interface OpenPendingQuestionInput {
  taskId: string;
  dialogId: string;
  requestId?: string;
  goalId?: string;
  question: string;
  choices?: string[];
  requiresConsent?: boolean;
  openedAt?: number;
}

export interface DialogOutcomeInput {
  answered: boolean;
  confirmed: boolean;
  status?: DialogStatus;
  timedOut?: boolean;
  value?: string;
  option?: string;
  via?: 'presenter' | 'responder' | 'chat';
  resolvedAt?: number;
}

export interface QuestionResolution {
  requestId: string;
  dialogId: string;
  status: PendingQuestionStatus;
  /** True ONLY when the person explicitly answered and confirmed. */
  consented: boolean;
  /** True when the person actively responded (answered or declined). */
  answered: boolean;
  value?: string;
  option?: string;
  via?: 'presenter' | 'responder' | 'chat';
  /** Non-empty guidance whenever consent was not granted. */
  notice?: string;
}

export interface SerializedPendingQuestions {
  version: 1;
  taskId: string;
  questions: PendingQuestionRecord[];
}

const VALID_STATUSES: ReadonlySet<string> = new Set<PendingQuestionStatus>([
  'pending',
  'answered',
  'declined',
  'cancelled',
  'timed_out',
  'unknown',
]);

function isTerminalStatus(status: PendingQuestionStatus): boolean {
  return status === 'answered' || status === 'declined' || status === 'cancelled';
}

function cloneRecord(record: PendingQuestionRecord): PendingQuestionRecord {
  return {
    ...record,
    ...(record.choices ? { choices: [...record.choices] } : {}),
  };
}

/**
 * Normalize a DialogBroker response/poll/await outcome into a QuestionResolution
 * while strictly enforcing "Silence is not consent".
 */
export function interpretDialogOutcome(
  requestId: string,
  dialogId: string,
  outcome: DialogOutcomeInput,
): QuestionResolution {
  requireNonEmpty(requestId, 'requestId');
  requireNonEmpty(dialogId, 'dialogId');

  let resolution: QuestionResolution;

  if (outcome.timedOut === true || outcome.status === 'timed_out') {
    resolution = {
      requestId,
      dialogId,
      status: 'timed_out',
      consented: false,
      answered: false,
      notice: SILENCE_IS_NOT_CONSENT_NOTICE,
    };
  } else if (outcome.status === 'pending') {
    resolution = {
      requestId,
      dialogId,
      status: 'pending',
      consented: false,
      answered: false,
      notice: SILENCE_IS_NOT_CONSENT_NOTICE,
    };
  } else if (outcome.status === 'unknown') {
    resolution = {
      requestId,
      dialogId,
      status: 'unknown',
      consented: false,
      answered: false,
      notice: SILENCE_IS_NOT_CONSENT_NOTICE,
    };
  } else if (outcome.status === 'cancelled' || !outcome.answered) {
    resolution = {
      requestId,
      dialogId,
      status: 'cancelled',
      consented: false,
      answered: false,
      notice: SILENCE_IS_NOT_CONSENT_NOTICE,
    };
  } else if (outcome.confirmed) {
    resolution = {
      requestId,
      dialogId,
      status: 'answered',
      consented: true,
      answered: true,
      ...(outcome.value !== undefined ? { value: outcome.value } : {}),
      ...(outcome.option !== undefined ? { option: outcome.option } : {}),
      ...(outcome.via !== undefined ? { via: outcome.via } : {}),
    };
  } else {
    resolution = {
      requestId,
      dialogId,
      status: 'declined',
      consented: false,
      answered: true,
      ...(outcome.via !== undefined ? { via: outcome.via } : {}),
      notice: DECLINED_CONSENT_NOTICE,
    };
  }

  ensure(
    resolution.status === 'answered' ? resolution.consented : !resolution.consented,
    'Silence is not consent: consented may be true only for status === "answered"',
  );
  return resolution;
}

/** True if and only if the record/resolution reflects explicit affirmative user confirmation. */
export function hasExplicitConsent(
  record: Pick<PendingQuestionRecord, 'status' | 'consented'> | undefined | null,
): boolean {
  return Boolean(record && record.status === 'answered' && record.consented === true);
}

/**
 * Contract guard for callers about to perform a consent-gated action.
 * Throws when the question is missing, pending, timed out, cancelled, declined, or unknown.
 */
export function assertExplicitConsent(
  record: Pick<PendingQuestionRecord, 'status' | 'consented'> | undefined | null,
  context?: string,
): void {
  const label = context ? `${context}: ` : '';
  if (!record) {
    precondition(false, `${label}${SILENCE_IS_NOT_CONSENT_NOTICE} (no question record found)`);
  }
  if (record.status === 'declined') {
    precondition(false, `${label}${DECLINED_CONSENT_NOTICE}`);
  }
  precondition(
    hasExplicitConsent(record),
    `${label}${SILENCE_IS_NOT_CONSENT_NOTICE} (current status: ${record.status})`,
  );
}

/**
 * Tracks per-task non-blocking `ask_user` requests across turns and TaskSession
 * checkpoints, keeping orphaned dialog tracking and consent invariants in one place.
 */
export class PendingQuestionTracker {
  private readonly byTask = new Map<string, Map<string, PendingQuestionRecord>>();
  private readonly requestToTask = new Map<string, string>();

  open(input: OpenPendingQuestionInput): PendingQuestionRecord {
    requireNonEmpty(input.taskId, 'taskId');
    requireNonEmpty(input.dialogId, 'dialogId');
    requireNonEmpty(input.question, 'question');
    const requestId = input.requestId ?? input.dialogId;
    requireNonEmpty(requestId, 'requestId');
    precondition(!this.requestToTask.has(requestId), `Duplicate pending question requestId: ${requestId}`);

    const openedAt = input.openedAt ?? Date.now();
    precondition(typeof openedAt === 'number' && Number.isFinite(openedAt) && openedAt >= 0, 'openedAt must be non-negative');

    const record: PendingQuestionRecord = {
      requestId,
      dialogId: input.dialogId,
      taskId: input.taskId,
      ...(input.goalId ? { goalId: input.goalId } : {}),
      question: input.question,
      ...(input.choices && input.choices.length > 0 ? { choices: [...input.choices] } : {}),
      ...(input.requiresConsent !== undefined ? { requiresConsent: input.requiresConsent } : {}),
      openedAt,
      status: 'pending',
      consented: false,
    };

    let taskMap = this.byTask.get(input.taskId);
    if (!taskMap) {
      taskMap = new Map();
      this.byTask.set(input.taskId, taskMap);
    }
    taskMap.set(requestId, record);
    this.requestToTask.set(requestId, input.taskId);
    this.checkInvariants();
    return cloneRecord(record);
  }

  get(requestId: string): PendingQuestionRecord | undefined {
    requireNonEmpty(requestId, 'requestId');
    const taskId = this.requestToTask.get(requestId);
    if (!taskId) return undefined;
    const record = this.byTask.get(taskId)?.get(requestId);
    return record ? cloneRecord(record) : undefined;
  }

  getForTask(taskId: string, requestId: string): PendingQuestionRecord | undefined {
    requireNonEmpty(taskId, 'taskId');
    requireNonEmpty(requestId, 'requestId');
    const record = this.byTask.get(taskId)?.get(requestId);
    return record ? cloneRecord(record) : undefined;
  }

  listForTask(taskId: string, opts?: { onlyPending?: boolean }): PendingQuestionRecord[] {
    requireNonEmpty(taskId, 'taskId');
    const taskMap = this.byTask.get(taskId);
    if (!taskMap) return [];
    const records = [...taskMap.values()].filter(r => !opts?.onlyPending || r.status === 'pending');
    records.sort((a, b) => a.openedAt - b.openedAt);
    return records.map(cloneRecord);
  }

  hasPending(taskId: string): boolean {
    requireNonEmpty(taskId, 'taskId');
    const taskMap = this.byTask.get(taskId);
    if (!taskMap) return false;
    for (const record of taskMap.values()) {
      if (record.status === 'pending') return true;
    }
    return false;
  }

  /** Dialog ids still awaiting user response (`pending` or `timed_out` while not cancelled). */
  listUnresolvedDialogIds(taskId: string): string[] {
    requireNonEmpty(taskId, 'taskId');
    const taskMap = this.byTask.get(taskId);
    if (!taskMap) return [];
    return [...taskMap.values()]
      .filter(r => r.status === 'pending' || r.status === 'timed_out')
      .sort((a, b) => a.openedAt - b.openedAt)
      .map(r => r.dialogId);
  }

  /** Apply an observed DialogBroker outcome (from pollDialog or awaitDialog) to a tracked question. */
  applyOutcome(requestId: string, outcome: DialogOutcomeInput): QuestionResolution {
    requireNonEmpty(requestId, 'requestId');
    const taskId = this.requestToTask.get(requestId);
    precondition(taskId !== undefined, `Unknown pending question requestId: ${requestId}`);
    const record = this.byTask.get(taskId!)?.get(requestId);
    precondition(record !== undefined, `Missing pending question record: ${requestId}`);

    // Once a question reaches a terminal user/cancellation verdict, preserve that verdict.
    if (isTerminalStatus(record!.status)) {
      return interpretDialogOutcome(record!.requestId, record!.dialogId, {
        answered: record!.status === 'answered' || record!.status === 'declined',
        confirmed: record!.status === 'answered' && record!.consented,
        status: record!.status,
        value: record!.answer,
        option: record!.option,
        via: record!.via,
      });
    }

    const resolution = interpretDialogOutcome(record!.requestId, record!.dialogId, outcome);
    record!.status = resolution.status;
    record!.consented = resolution.consented;
    if (resolution.status === 'answered') {
      record!.answer = resolution.value;
      record!.option = resolution.option;
      record!.via = resolution.via;
      record!.resolvedAt = outcome.resolvedAt ?? Date.now();
    } else if (resolution.status === 'declined') {
      delete record!.answer;
      delete record!.option;
      record!.via = resolution.via;
      record!.resolvedAt = outcome.resolvedAt ?? Date.now();
    } else if (resolution.status === 'cancelled' || resolution.status === 'unknown') {
      delete record!.answer;
      delete record!.option;
      delete record!.via;
      record!.resolvedAt = outcome.resolvedAt ?? Date.now();
    } else if (resolution.status === 'timed_out') {
      delete record!.answer;
      delete record!.option;
      delete record!.via;
    }

    this.checkInvariants();
    return resolution;
  }

  /**
   * Mark one question (by requestId) or all unresolved questions for a task as cancelled.
   * Returns the cancelled records so the caller can withdraw them in DialogBroker.
   */
  markCancelled(taskId: string, requestId?: string): PendingQuestionRecord[] {
    requireNonEmpty(taskId, 'taskId');
    const taskMap = this.byTask.get(taskId);
    if (!taskMap) return [];
    const now = Date.now();
    const cancelled: PendingQuestionRecord[] = [];

    const targets = requestId
      ? (taskMap.has(requestId) ? [taskMap.get(requestId)!] : [])
      : [...taskMap.values()];

    for (const record of targets) {
      if (isTerminalStatus(record.status)) continue;
      record.status = 'cancelled';
      record.consented = false;
      delete record.answer;
      delete record.option;
      delete record.via;
      record.resolvedAt = now;
      cancelled.push(cloneRecord(record));
    }

    this.checkInvariants();
    return cancelled;
  }

  /**
   * Mark all unresolved questions for a task as cancelled and invoke `cancelDialog`
   * for each backing dialogId (used on task cancellation/cleanup to prevent orphans).
   */
  async withdrawTask(
    taskId: string,
    cancelDialog?: (dialogId: string) => Promise<unknown> | unknown,
  ): Promise<string[]> {
    const cancelled = this.markCancelled(taskId);
    const dialogIds = cancelled.map(r => r.dialogId);
    if (cancelDialog && dialogIds.length > 0) {
      await Promise.allSettled(dialogIds.map(id => Promise.resolve().then(() => cancelDialog(id))));
    }
    return dialogIds;
  }

  clearTask(taskId: string): void {
    requireNonEmpty(taskId, 'taskId');
    const taskMap = this.byTask.get(taskId);
    if (!taskMap) return;
    for (const requestId of taskMap.keys()) {
      this.requestToTask.delete(requestId);
    }
    this.byTask.delete(taskId);
    this.checkInvariants();
  }

  /** Export a task's tracked questions as a JSON-serializable TaskSession snapshot. */
  serializeTask(taskId: string): SerializedPendingQuestions {
    requireNonEmpty(taskId, 'taskId');
    return {
      version: 1,
      taskId,
      questions: this.listForTask(taskId),
    };
  }

  /**
   * Restore a TaskSession snapshot for a task, replacing any prior entries for that task.
   * Strictly sanitizes every record so non-answered entries can never deserialize with consent.
   */
  restoreTask(snapshot: SerializedPendingQuestions | unknown): PendingQuestionRecord[] {
    if (!snapshot || typeof snapshot !== 'object') return [];
    const raw = snapshot as Partial<SerializedPendingQuestions>;
    if (raw.version !== 1 || typeof raw.taskId !== 'string' || raw.taskId.length === 0 || !Array.isArray(raw.questions)) {
      return [];
    }

    const taskId = raw.taskId;
    this.clearTask(taskId);

    const restored: PendingQuestionRecord[] = [];
    for (const item of raw.questions) {
      if (!item || typeof item !== 'object') continue;
      const q = item as Partial<PendingQuestionRecord>;
      if (
        typeof q.requestId !== 'string' || q.requestId.length === 0 ||
        typeof q.dialogId !== 'string' || q.dialogId.length === 0 ||
        typeof q.question !== 'string' || q.question.length === 0 ||
        typeof q.openedAt !== 'number' || !Number.isFinite(q.openedAt) || q.openedAt < 0
      ) {
        continue;
      }
      if (this.requestToTask.has(q.requestId)) continue;

      const status: PendingQuestionStatus =
        typeof q.status === 'string' && VALID_STATUSES.has(q.status)
          ? (q.status as PendingQuestionStatus)
          : 'unknown';
      // Enforce "Silence is not consent" even against corrupted/hand-edited session snapshots.
      const consented = status === 'answered' && q.consented === true;
      const effectiveStatus: PendingQuestionStatus =
        status === 'answered' && !consented ? 'declined' : status;

      const choices = Array.isArray(q.choices)
        ? q.choices.filter((c): c is string => typeof c === 'string' && c.length > 0)
        : undefined;

      const record: PendingQuestionRecord = {
        requestId: q.requestId,
        dialogId: q.dialogId,
        taskId,
        ...(typeof q.goalId === 'string' && q.goalId.length > 0 ? { goalId: q.goalId } : {}),
        question: q.question,
        ...(choices && choices.length > 0 ? { choices } : {}),
        ...(typeof q.requiresConsent === 'boolean' ? { requiresConsent: q.requiresConsent } : {}),
        openedAt: q.openedAt,
        status: effectiveStatus,
        consented,
        ...(consented && typeof q.answer === 'string' ? { answer: q.answer } : {}),
        ...(consented && typeof q.option === 'string' ? { option: q.option } : {}),
        ...((effectiveStatus === 'answered' || effectiveStatus === 'declined') &&
          (q.via === 'presenter' || q.via === 'responder' || q.via === 'chat')
          ? { via: q.via }
          : {}),
        ...(typeof q.resolvedAt === 'number' && Number.isFinite(q.resolvedAt) ? { resolvedAt: q.resolvedAt } : {}),
      };

      let taskMap = this.byTask.get(taskId);
      if (!taskMap) {
        taskMap = new Map();
        this.byTask.set(taskId, taskMap);
      }
      taskMap.set(record.requestId, record);
      this.requestToTask.set(record.requestId, taskId);
      restored.push(cloneRecord(record));
    }

    this.checkInvariants();
    return restored;
  }

  checkInvariants(): void {
    let total = 0;
    for (const [taskId, taskMap] of this.byTask) {
      invariant(taskId.length > 0, 'PendingQuestionTracker: empty taskId');
      for (const [requestId, record] of taskMap) {
        total++;
        invariant(record.requestId === requestId, 'PendingQuestionTracker: requestId key mismatch');
        invariant(record.taskId === taskId, 'PendingQuestionTracker: taskId mismatch');
        invariant(record.dialogId.length > 0, 'PendingQuestionTracker: empty dialogId');
        invariant(record.question.length > 0, 'PendingQuestionTracker: empty question');
        invariant(
          this.requestToTask.get(requestId) === taskId,
          'PendingQuestionTracker: requestToTask index out of sync',
        );
        invariant(
          record.status === 'answered' ? record.consented === true : record.consented === false,
          'PendingQuestionTracker: Silence is not consent invariant violated',
        );
      }
    }
    invariant(
      total === this.requestToTask.size,
      'PendingQuestionTracker: reverse index contains stale entries',
    );
  }
}
