/**
 * The card an agent's question gets when a conversation shows it instead of
 * a dialog window: who is asking and that they wait, then what became of the
 * question once it closed (the answer, a decline, or withdrawn). Standard card
 * data (standard-card.ts), so Chat makes and updates it like any other card.
 */

import type { CardData } from './standard-card.js';

/** How an agent's question shown in a conversation ended, as DialogBroker reports it. */
export interface QuestionEnd {
  answered: boolean;
  confirmed: boolean;
  value?: string;
}

/** Text on one line, at most `max` characters (an ellipsis marks a cut). */
function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * The question's card: open (the dialog's title, waiting for an answer), or,
 * once `ended`, answered with what was said, declined, or withdrawn.
 */
export function questionCardData(title: string, ended?: QuestionEnd): CardData {
  const heading = clip(title, 120) || 'A question for you';
  if (!ended) {
    return { label: 'Waiting for your answer', tone: 'caution', title: heading,
      body: 'Answer with a button below, or type your answer and send it.' };
  }
  if (ended.answered && ended.confirmed && typeof ended.value === 'string') {
    const said = clip(ended.value, 600);
    return { label: 'Answered', tone: 'done', title: heading, ...(said ? { body: said } : {}) };
  }
  if (ended.answered) return { label: 'Declined', tone: 'info', title: heading, body: 'You chose not to answer.' };
  return { label: 'Closed', tone: 'info', title: heading, body: 'The question was withdrawn before it was answered.' };
}

/** What became of a question, as a line of text (a private conversation keeps no card). */
export function questionOutcomeText(ended: QuestionEnd): string {
  if (ended.answered && ended.confirmed && typeof ended.value === 'string') return `Answered: ${clip(ended.value, 600)}`;
  if (ended.answered) return 'Declined to answer.';
  return 'No longer waiting for an answer.';
}
