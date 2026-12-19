/**
 * TurnTracker: when a conversation's turns end, and how.
 *
 * A Chat turn starts with the person's message. A turn that is only talked
 * through ends when the agent loop finishes (Chat's turnPhase returns to
 * 'idle'). A turn that handed its work to a goal ends when that goal does, so
 * a caller waiting on the turn (the ACP bridge) learns the real outcome rather
 * than the routing reply. A goal can also end while its turn is still running;
 * that end is held and announced when the turn finishes. Each turn ends once.
 *
 * Pure bookkeeping, no messaging: Chat asks it what to announce and emits
 * `turnEnded` itself.
 */

import { require as precondition, requireNonEmpty } from '../core/contracts.js';

export type TurnOutcome = 'completed' | 'cancelled' | 'failed';

/** How a turn (or the goal it started) came out. */
export interface TurnResult {
  outcome: TurnOutcome;
  /** The final assistant text ('' when there is none). */
  text: string;
  /** Why it failed, when outcome is 'failed'. */
  error?: string;
}

/** The payload of Chat's turnEnded event, less conversationId. */
export interface TurnEnd extends TurnResult {
  turnId: string;
  /** The goal the turn handed off to, if any. */
  goalId?: string;
  /** The id of the user message that started the turn (as in messageAdded). */
  userMessageId?: string;
}

interface OpenTurn {
  turnId: string;
  userMessageId?: string;
  goalId?: string;
  /** The goal's end, when it came before the turn finished. */
  deferred?: TurnEnd;
}

const OUTCOMES: readonly string[] = ['completed', 'cancelled', 'failed'];

export class TurnTracker {
  private running?: OpenTurn;
  /** Finished turns still waiting for their goal, by goal id. */
  private awaiting = new Map<string, OpenTurn[]>();

  /** The id of the turn now running, if any. */
  get currentTurnId(): string | undefined {
    return this.running?.turnId;
  }

  /** A turn starts. One runs at a time; a turn left open is dropped. */
  begin(turnId: string, userMessageId?: string): void {
    requireNonEmpty(turnId, 'turnId');
    this.running = { turnId, ...(userMessageId ? { userMessageId } : {}) };
  }

  /** The running turn handed its work to this goal; it ends when the goal does. */
  bindGoal(goalId: string): void {
    requireNonEmpty(goalId, 'goalId');
    if (this.running) this.running.goalId = goalId;
  }

  /**
   * The running turn's agent loop finished with this result. Returns the end
   * to announce now, or undefined when there is none yet (its goal is still
   * running) or no turn was open.
   */
  finishTurn(plain: TurnResult): TurnEnd | undefined {
    precondition(OUTCOMES.includes(plain.outcome), `unknown turn outcome ${plain.outcome}`);
    const turn = this.running;
    if (!turn) return undefined;
    this.running = undefined;
    if (turn.deferred) return turn.deferred;
    if (turn.goalId) {
      const waiting = this.awaiting.get(turn.goalId) ?? [];
      waiting.push(turn);
      this.awaiting.set(turn.goalId, waiting);
      return undefined;
    }
    return endOf(turn, plain);
  }

  /**
   * A goal ended. Returns the ends of the finished turns that were waiting on
   * it; a turn still running is held until finishTurn.
   */
  goalEnded(goalId: string, result: TurnResult): TurnEnd[] {
    precondition(OUTCOMES.includes(result.outcome), `unknown turn outcome ${result.outcome}`);
    const ends = (this.awaiting.get(goalId) ?? []).map(turn => endOf(turn, result));
    this.awaiting.delete(goalId);
    if (this.running?.goalId === goalId && !this.running.deferred) {
      this.running.deferred = endOf(this.running, result);
    }
    return ends;
  }
}

function endOf(turn: OpenTurn, result: TurnResult): TurnEnd {
  return {
    turnId: turn.turnId,
    outcome: result.outcome,
    text: result.text,
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(turn.goalId ? { goalId: turn.goalId } : {}),
    ...(turn.userMessageId ? { userMessageId: turn.userMessageId } : {}),
  };
}
