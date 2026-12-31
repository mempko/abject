/**
 * DialogBroker -- the questions waiting on a person, and who may answer them.
 *
 * A question to the user (a confirmation, a typed answer, a permission with
 * several ways to grant it) used to belong to whichever window drew it. That
 * made a question impossible without a desktop: the headless server has no
 * windows, so a permission prompt there could only be denied, and a terminal
 * could answer a question only by going through the widget layer that drew it.
 *
 * This object owns the question instead. It holds every open dialog, keeps
 * the asker's call alive while it waits (for as long as the person takes), and
 * takes the answer from whichever surface gives it first:
 *
 *   - a PRESENTER draws the dialog on a desktop and reports the click. The
 *     desktop registers one per dialog kind at boot (WidgetManager for
 *     confirm and prompt, the Settings window for permission options). A
 *     presenter shows one dialog at a time and gets the next as each closes.
 *   - a RESPONDER is a remote surface, such as the terminal gateway. It is
 *     told of every dialog as it opens and closes, can list the open ones, and
 *     can answer any of them.
 *   - a CONVERSATION (a built-in Chat) shows a goal's typed question as a
 *     card among its messages. Chats join after the seal, since they open and
 *     close with their windows. A question that names its goal is offered to
 *     them first; the chat following that goal takes it, and only that chat
 *     may answer it. No window draws a question a chat took; one no chat
 *     takes, or that a chat lets go of, goes to the presenter as before.
 *
 * Both sets are registered by the bootstrap and then sealed before any
 * workspace (and so any user abject) exists. Nothing else can answer a dialog:
 * that is what stops an object from granting itself permissions by answering
 * its own question. With no presenter at all (the headless server) the
 * question still opens and waits; a terminal answers it.
 */

import { AbjectId, AbjectMessage, InterfaceId } from '../core/types.js';
import { Abject, DEFERRED_REPLY } from '../core/abject.js';
import { event, request } from '../core/message.js';
import { cleanChoices } from '../core/choices.js';
import { require as precondition, invariant } from '../core/contracts.js';
import { Log } from '../core/timed-log.js';

const log = new Log('DialogBroker');

const DIALOG_BROKER_INTERFACE: InterfaceId = 'abjects:dialog-broker';

export const DIALOG_BROKER_ID = 'abjects:dialog-broker' as AbjectId;

export type DialogKind = 'confirm' | 'prompt' | 'options';
export const DIALOG_KINDS: readonly DialogKind[] = ['confirm', 'prompt', 'options'];

/** How long a conversation has to say whether it takes a question. */
const CHAT_OFFER_MS = 5_000;

/** Max recently closed dialogs retained for late pollDialog/awaitDialog callers. */
const MAX_RETAINED_ANSWERS = 200;

export interface DialogOption {
  id: string;
  label: string;
  tone?: 'default' | 'good' | 'bad';
}

export interface DialogGroup {
  label: string;
  options: DialogOption[];
}

/** What an asker puts to the person. */
export interface DialogSpec {
  kind: DialogKind;
  title: string;
  message: string;
  /** confirm */
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  /** prompt */
  defaultValue?: string;
  placeholder?: string;
  /** options: what the resource does in everyday words, shown before it. */
  summary?: string;
  /** options: the thing being decided on (a command line, a path), shown verbatim. */
  resource?: string;
  /** options: analysis lines shown under the resource. */
  detail?: string[];
  /** options: the answers, grouped narrowest scope first. */
  groups?: DialogGroup[];
  /** The task the question belongs to, so the wait keeps exactly its callers alive. */
  taskId?: string;
  /** What the question is about ('permission', 'confirm', ...), for presenters and terminals. */
  topic?: string;
  /** prompt: the goal the question comes from, so the conversation following it can show it. */
  goalId?: string;
  /** prompt: short answers the person can tap instead of typing. */
  choices?: string[];
  /**
   * confirm/prompt: a card shown with the question (a kept object that draws
   * itself, the AbjectStore that keeps it, and what it says as plain text for
   * terminals). The dialog's own buttons answer it; the card's do not.
   */
  card?: DialogCard;
}

export interface DialogCard {
  typeId: string;
  storeId: string;
  text: string;
}

/** An open dialog as presenters and responders see it. */
export interface OpenDialog extends DialogSpec {
  dialogId: string;
  openedAt: number;
  /** The asking object's registered name, when it could be established. */
  askedBy?: string;
}

/** How a dialog ended. `answered` false means it was withdrawn or abandoned. */
export interface DialogAnswer {
  answered: boolean;
  confirmed: boolean;
  value?: string;
  option?: string;
  /** Which kind of surface answered: a desktop presenter or a remote responder. */
  via?: 'presenter' | 'responder' | 'chat';
}

export type DialogStatus = 'pending' | 'answered' | 'declined' | 'cancelled' | 'timed_out' | 'unknown';

/** Immediate response from `openPrompt` when opening a non-blocking dialog. */
export interface OpenPromptResult {
  dialogId: string;
  status: 'pending';
  openedAt: number;
}

/** Non-blocking status snapshot from `pollDialog`. */
export interface DialogPollResult extends DialogAnswer {
  dialogId: string;
  status: DialogStatus;
  resolvedAt?: number;
}

/** Result from `awaitDialog`. Never fabricates consent on timeout, cancel, or unknown dialog. */
export interface AwaitDialogResult extends DialogAnswer {
  dialogId: string;
  status: Exclude<DialogStatus, 'pending'>;
  timedOut?: boolean;
}

interface DialogWaiter {
  msg: AbjectMessage;
  stopBeating: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface ResolvedDialog {
  dialogId: string;
  askedById: AbjectId;
  status: 'answered' | 'declined' | 'cancelled';
  answer: DialogAnswer;
  resolvedAt: number;
}

interface PendingDialog {
  dialog: OpenDialog;
  /** The blocking askPerson request, if opened via askPerson. Undefined for openPrompt. */
  msg?: AbjectMessage;
  askedById: AbjectId;
  /** Heartbeat for blocking askPerson, if any. */
  stopBeating?: () => void;
  /** Active awaitDialog waiters for this dialog. */
  waiters: DialogWaiter[];
}

/** The ids of every option an options dialog offers. */
function optionIds(dialog: DialogSpec): string[] {
  return (dialog.groups ?? []).flatMap(g => g.options.map(o => o.id));
}

export class DialogBroker extends Abject {
  /** Remote surfaces (terminal gateways): told of every dialog, may answer any. */
  private responders = new Set<AbjectId>();
  /** Desktop surfaces by the dialog kinds they draw. */
  private presenters = new Map<DialogKind, AbjectId>();
  private sealed = false;

  private open = new Map<string, PendingDialog>();
  /** Presenter id -> the dialog it is showing now. One at a time per presenter. */
  private presenting = new Map<AbjectId, string>();
  private counter = 0;
  /** Conversations (built-in Chats) that can show a goal's question instead of a dialog window. */
  private chats = new Set<AbjectId>();
  /** Dialog id -> the conversation showing it: it answers there and no window draws it. */
  private claimed = new Map<string, AbjectId>();
  /** Dialogs being offered to conversations; no window takes them until that settles. */
  private offering = new Set<string>();
  /** Recently closed dialogs retained so late pollDialog/awaitDialog callers still read the outcome. */
  private resolved = new Map<string, ResolvedDialog>();

  constructor() {
    super({
      manifest: {
        name: 'DialogBroker',
        description:
          'Holds every question waiting on the person (confirmations, typed answers, permission prompts) and takes ' +
          'the answer from the desktop or from a terminal, whichever comes first. Askers wait as long as the person takes.',
        version: '1.0.0',
        interface: {
          id: DIALOG_BROKER_INTERFACE,
          name: 'DialogBroker',
          description: 'Questions to the person and their answers',
          methods: [
            {
              name: 'askPerson',
              description: 'Put a question to the person and wait for the answer. kind: confirm, prompt (typed answer) or options (pick one of grouped options). Returns { answered, confirmed, value?, option? }.',
              parameters: [
                { name: 'kind', type: { kind: 'primitive', primitive: 'string' }, description: 'confirm | prompt | options' },
                { name: 'title', type: { kind: 'primitive', primitive: 'string' }, description: 'Short title' },
                { name: 'message', type: { kind: 'primitive', primitive: 'string' }, description: 'The question' },
                { name: 'groups', type: { kind: 'array', elementType: { kind: 'object', properties: {} } }, description: 'options: [{ label, options: [{ id, label, tone? }] }]', optional: true },
                { name: 'summary', type: { kind: 'primitive', primitive: 'string' }, description: 'options: what the resource does in everyday words, shown before it', optional: true },
                { name: 'resource', type: { kind: 'primitive', primitive: 'string' }, description: 'options: what is being decided on', optional: true },
                { name: 'taskId', type: { kind: 'primitive', primitive: 'string' }, description: 'Task the question belongs to', optional: true },
                { name: 'goalId', type: { kind: 'primitive', primitive: 'string' }, description: 'prompt: the goal asking, so the conversation following it shows the question as a card', optional: true },
                { name: 'choices', type: { kind: 'array', elementType: { kind: 'primitive', primitive: 'string' } }, description: 'prompt: two to four short answers the person can tap', optional: true },
              ],
              returns: { kind: 'object', properties: {
                answered: { kind: 'primitive', primitive: 'boolean' },
                confirmed: { kind: 'primitive', primitive: 'boolean' },
                value: { kind: 'primitive', primitive: 'string' },
                option: { kind: 'primitive', primitive: 'string' },
              } },
            },
            {
              name: 'openPrompt',
              description: 'Open a question without blocking and return { dialogId, status: "pending", openedAt } immediately. Defaults kind to "prompt" when omitted. Use pollDialog or awaitDialog to retrieve the answer.',
              parameters: [
                { name: 'kind', type: { kind: 'primitive', primitive: 'string' }, description: 'confirm | prompt | options (defaults to prompt)', optional: true },
                { name: 'title', type: { kind: 'primitive', primitive: 'string' }, description: 'Short title' },
                { name: 'message', type: { kind: 'primitive', primitive: 'string' }, description: 'The question' },
                { name: 'groups', type: { kind: 'array', elementType: { kind: 'object', properties: {} } }, description: 'options: [{ label, options: [{ id, label, tone? }] }]', optional: true },
                { name: 'summary', type: { kind: 'primitive', primitive: 'string' }, description: 'options: what the resource does in everyday words, shown before it', optional: true },
                { name: 'resource', type: { kind: 'primitive', primitive: 'string' }, description: 'options: what is being decided on', optional: true },
                { name: 'taskId', type: { kind: 'primitive', primitive: 'string' }, description: 'Task the question belongs to', optional: true },
                { name: 'goalId', type: { kind: 'primitive', primitive: 'string' }, description: 'prompt: the goal asking, so the conversation following it shows the question as a card', optional: true },
                { name: 'choices', type: { kind: 'array', elementType: { kind: 'primitive', primitive: 'string' } }, description: 'prompt: two to four short answers the person can tap', optional: true },
              ],
              returns: { kind: 'object', properties: {
                dialogId: { kind: 'primitive', primitive: 'string' },
                status: { kind: 'primitive', primitive: 'string' },
                openedAt: { kind: 'primitive', primitive: 'number' },
              } },
            },
            {
              name: 'awaitDialog',
              description: 'Wait for an open dialog to resolve (asker only). Returns immediately if already resolved, or defers until answered, cancelled, or timeoutMs elapses without fabricating consent.',
              parameters: [
                { name: 'dialogId', type: { kind: 'primitive', primitive: 'string' }, description: 'Dialog id returned by openPrompt' },
                { name: 'timeoutMs', type: { kind: 'primitive', primitive: 'number' }, description: 'Optional positive timeout in milliseconds', optional: true },
                { name: 'cancelOnTimeout', type: { kind: 'primitive', primitive: 'boolean' }, description: 'Withdraw the open dialog if this wait times out (default false)', optional: true },
              ],
              returns: { kind: 'object', properties: {
                dialogId: { kind: 'primitive', primitive: 'string' },
                status: { kind: 'primitive', primitive: 'string' },
                answered: { kind: 'primitive', primitive: 'boolean' },
                confirmed: { kind: 'primitive', primitive: 'boolean' },
                value: { kind: 'primitive', primitive: 'string' },
                option: { kind: 'primitive', primitive: 'string' },
                timedOut: { kind: 'primitive', primitive: 'boolean' },
              } },
            },
            {
              name: 'pollDialog',
              description: 'Check the current status and outcome of a dialog without blocking (asker only).',
              parameters: [
                { name: 'dialogId', type: { kind: 'primitive', primitive: 'string' }, description: 'Dialog id returned by openPrompt' },
              ],
              returns: { kind: 'object', properties: {
                dialogId: { kind: 'primitive', primitive: 'string' },
                status: { kind: 'primitive', primitive: 'string' },
                answered: { kind: 'primitive', primitive: 'boolean' },
                confirmed: { kind: 'primitive', primitive: 'boolean' },
                value: { kind: 'primitive', primitive: 'string' },
                option: { kind: 'primitive', primitive: 'string' },
                resolvedAt: { kind: 'primitive', primitive: 'number' },
              } },
            },
            {
              name: 'cancel',
              description: 'Withdraw a question you asked (the asker only), named by its dialog id or by the id of the askPerson request that opened it.',
              parameters: [
                { name: 'dialogId', type: { kind: 'primitive', primitive: 'string' }, description: 'Dialog id', optional: true },
                { name: 'requestId', type: { kind: 'primitive', primitive: 'string' }, description: 'Message id of the askPerson request', optional: true },
              ],
              returns: { kind: 'primitive', primitive: 'boolean' },
            },
            {
              name: 'respond',
              description: 'Answer an open dialog. Taken only from the surfaces registered at boot.',
              parameters: [
                { name: 'dialogId', type: { kind: 'primitive', primitive: 'string' }, description: 'Dialog id' },
                { name: 'confirmed', type: { kind: 'primitive', primitive: 'boolean' }, description: 'False declines' },
                { name: 'value', type: { kind: 'primitive', primitive: 'string' }, description: 'prompt: the typed answer', optional: true },
                { name: 'option', type: { kind: 'primitive', primitive: 'string' }, description: 'options: the chosen option id', optional: true },
              ],
              returns: { kind: 'primitive', primitive: 'boolean' },
            },
            {
              name: 'watchQuestions',
              description: 'A conversation (built-in Chat) asks to be offered typed questions from goals; it shows each it takes as a card and may then answer it.',
              parameters: [],
              returns: { kind: 'primitive', primitive: 'boolean' },
            },
            {
              name: 'unwatchQuestions',
              description: 'A conversation is closing: questions it was showing go to the dialog windows.',
              parameters: [],
              returns: { kind: 'primitive', primitive: 'boolean' },
            },
            {
              name: 'releaseQuestion',
              description: 'A conversation lets go of a question it took; a dialog window shows it instead.',
              parameters: [
                { name: 'dialogId', type: { kind: 'primitive', primitive: 'string' }, description: 'Dialog id' },
              ],
              returns: { kind: 'primitive', primitive: 'boolean' },
            },
            {
              name: 'listOpen',
              description: 'Every open dialog, oldest first. Registered surfaces only.',
              parameters: [],
              returns: { kind: 'array', elementType: { kind: 'reference', reference: 'OpenDialog' } },
            },
            {
              name: 'getState',
              description: 'How many dialogs are open, which kinds have a desktop presenter, how many remote responders.',
              parameters: [],
              returns: { kind: 'object', properties: {
                open: { kind: 'primitive', primitive: 'number' },
                presenterKinds: { kind: 'array', elementType: { kind: 'primitive', primitive: 'string' } },
                responders: { kind: 'primitive', primitive: 'number' },
                sealed: { kind: 'primitive', primitive: 'boolean' },
              } },
            },
          ],
          events: [
            { name: 'dialogOpened', description: 'Sent to responders when a dialog opens (payload: the OpenDialog).', payload: { kind: 'reference', reference: 'OpenDialog' } },
            { name: 'dialogClosed', description: 'Sent to responders when a dialog closes (payload: { dialogId, answered }).', payload: { kind: 'object', properties: {} } },
            { name: 'questionClosed', description: 'Sent to the conversation showing a question when it closes (payload: { dialogId, answered, confirmed, value? }).', payload: { kind: 'object', properties: {} } },
          ],
        },
        tags: ['system', 'security'],
      },
    });
    this.setupHandlers();
  }

  protected override checkInvariants(): void {
    super.checkInvariants();
    for (const [presenterId, dialogId] of this.presenting) {
      invariant(this.open.has(dialogId), 'DialogBroker: a presenter is showing a dialog that is not open');
      invariant([...this.presenters.values()].includes(presenterId), 'DialogBroker: an unregistered surface is presenting');
    }
    for (const [dialogId, chat] of this.claimed) {
      invariant(this.open.has(dialogId), 'DialogBroker: a conversation is showing a dialog that is not open');
      invariant(this.chats.has(chat), 'DialogBroker: a conversation that is not watching shows a dialog');
    }
    for (const dialogId of this.resolved.keys()) {
      invariant(!this.open.has(dialogId), 'DialogBroker: a dialog cannot be both open and resolved');
    }
    invariant(this.resolved.size <= MAX_RETAINED_ANSWERS, 'DialogBroker: retained answers exceeded cap');
  }

  private setupHandlers(): void {
    // ── Registration, sealed before any workspace exists ──────────────

    this.on('registerResponder', (msg: AbjectMessage) => {
      precondition(!this.sealed, 'Dialog surface registration is sealed');
      const { objectId } = (msg.payload ?? {}) as { objectId?: AbjectId };
      precondition(typeof objectId === 'string' && objectId.length > 0, 'objectId required');
      this.responders.add(objectId!);
      log.info(`Dialog responder registered: ${objectId!.slice(0, 8)}`);
      return true;
    });

    this.on('registerPresenter', (msg: AbjectMessage) => {
      precondition(!this.sealed, 'Dialog surface registration is sealed');
      const { objectId, kinds } = (msg.payload ?? {}) as { objectId?: AbjectId; kinds?: string[] };
      precondition(typeof objectId === 'string' && objectId.length > 0, 'objectId required');
      precondition(Array.isArray(kinds) && kinds.length > 0 && kinds.every(k => DIALOG_KINDS.includes(k as DialogKind)),
        `kinds must list dialog kinds (${DIALOG_KINDS.join(', ')})`);
      for (const kind of kinds as DialogKind[]) this.presenters.set(kind, objectId!);
      log.info(`Dialog presenter registered for ${kinds!.join(', ')}: ${objectId!.slice(0, 8)}`);
      return true;
    });

    this.on('seal', () => {
      this.sealed = true;
      log.info(`Dialog surfaces sealed (${this.responders.size} responder(s), presenters for ${[...this.presenters.keys()].join(', ') || 'nothing'})`);
      return true;
    });

    // ── Conversations: built-in Chats come and go with their windows, so
    // they join after the seal. Each may answer only what it took.

    this.on('watchQuestions', async (msg: AbjectMessage) => {
      const from = msg.routing.from;
      if (!(await this.isBuiltInCaller(from, ['Chat']))) throw new Error('Only a conversation may show questions');
      this.chats.add(from);
      return true;
    });

    this.on('unwatchQuestions', (msg: AbjectMessage) => {
      this.forgetChat(msg.routing.from);
      return true;
    });

    this.on('releaseQuestion', (msg: AbjectMessage) => {
      const { dialogId } = (msg.payload ?? {}) as { dialogId?: string };
      if (!dialogId || this.claimed.get(dialogId) !== msg.routing.from) return false;
      this.claimed.delete(dialogId);
      const pending = this.open.get(dialogId);
      if (pending) this.presentNext(pending.dialog.kind);
      return true;
    });

    // ── Asking ─────────────────────────────────────────────────────────

    this.on('askPerson', (msg: AbjectMessage) => {
      const spec = this.validateSpec(msg.payload);
      // The heartbeat is what lets the asker, and every caller stacked up
      // behind it, wait as long as the person does: their stall timers reset
      // on each beat, so they expire only if this object is gone.
      const stopBeating = this.awaitingHuman(`${spec.kind}: ${spec.title}`, spec.taskId);
      this.openDialog(spec, msg.routing.from, { msg, stopBeating });
      return DEFERRED_REPLY;
    });

    this.on('openPrompt', (msg: AbjectMessage) => {
      const raw = (msg.payload ?? {}) as Record<string, unknown>;
      const spec = this.validateSpec(raw.kind === undefined ? { ...raw, kind: 'prompt' } : raw);
      const dialog = this.openDialog(spec, msg.routing.from);
      return {
        dialogId: dialog.dialogId,
        status: 'pending',
        openedAt: dialog.openedAt,
      } satisfies OpenPromptResult;
    });

    this.on('pollDialog', (msg: AbjectMessage) => {
      const { dialogId } = (msg.payload ?? {}) as { dialogId?: string };
      precondition(typeof dialogId === 'string' && dialogId.length > 0, 'dialogId required');
      const retained = this.resolved.get(dialogId!);
      if (retained) {
        precondition(retained.askedById === msg.routing.from, 'Only the asker may inspect its dialog');
        return {
          dialogId: dialogId!,
          status: retained.status,
          ...retained.answer,
          resolvedAt: retained.resolvedAt,
        } satisfies DialogPollResult;
      }
      const pending = this.open.get(dialogId!);
      if (pending) {
        precondition(pending.askedById === msg.routing.from, 'Only the asker may inspect its dialog');
        return {
          dialogId: dialogId!,
          status: 'pending',
          answered: false,
          confirmed: false,
        } satisfies DialogPollResult;
      }
      return {
        dialogId: dialogId!,
        status: 'unknown',
        answered: false,
        confirmed: false,
      } satisfies DialogPollResult;
    });

    this.on('awaitDialog', (msg: AbjectMessage) => {
      const { dialogId, timeoutMs, cancelOnTimeout } = (msg.payload ?? {}) as {
        dialogId?: string;
        timeoutMs?: number;
        cancelOnTimeout?: boolean;
      };
      precondition(typeof dialogId === 'string' && dialogId.length > 0, 'dialogId required');
      if (timeoutMs !== undefined) {
        precondition(
          typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0,
          'timeoutMs must be a positive finite number',
        );
      }
      const retained = this.resolved.get(dialogId!);
      if (retained) {
        precondition(retained.askedById === msg.routing.from, 'Only the asker may await its dialog');
        return {
          dialogId: dialogId!,
          status: retained.status,
          ...retained.answer,
        } satisfies AwaitDialogResult;
      }
      const pending = this.open.get(dialogId!);
      if (!pending) {
        return {
          dialogId: dialogId!,
          status: 'unknown',
          answered: false,
          confirmed: false,
        } satisfies AwaitDialogResult;
      }
      precondition(pending.askedById === msg.routing.from, 'Only the asker may await its dialog');
      const stopBeating = this.awaitingHuman(`${pending.dialog.kind}: ${pending.dialog.title}`, pending.dialog.taskId);
      const waiter: DialogWaiter = { msg, stopBeating };
      if (timeoutMs !== undefined) {
        waiter.timer = setTimeout(() => {
          const idx = pending.waiters.indexOf(waiter);
          if (idx === -1) return;
          pending.waiters.splice(idx, 1);
          waiter.timer = undefined;
          waiter.stopBeating();
          if (cancelOnTimeout === true && this.open.has(dialogId!)) {
            this.close(dialogId!, { answered: false, confirmed: false });
          }
          try {
            this.sendDeferredReply(waiter.msg, {
              dialogId: dialogId!,
              status: 'timed_out',
              answered: false,
              confirmed: false,
              timedOut: true,
            } satisfies AwaitDialogResult);
          } catch { /* bus gone */ }
        }, timeoutMs);
      }
      pending.waiters.push(waiter);
      return DEFERRED_REPLY;
    });

    // Withdraw a question, named by its dialog id or by the id of the
    // askPerson request that opened it (all an asker still waiting knows).
    this.on('cancel', (msg: AbjectMessage) => {
      const { dialogId, requestId } = (msg.payload ?? {}) as { dialogId?: string; requestId?: string };
      const found = dialogId
        ? (this.open.has(dialogId) ? dialogId : undefined)
        : [...this.open.entries()].find(([, p]) => p.msg?.header.messageId === requestId)?.[0];
      const pending = found ? this.open.get(found) : undefined;
      if (!pending) return false;
      precondition(pending.askedById === msg.routing.from, 'Only the asker may withdraw its question');
      this.close(found!, { answered: false, confirmed: false });
      return true;
    });

    // ── Answering ──────────────────────────────────────────────────────

    this.on('respond', (msg: AbjectMessage) => {
      const { dialogId, confirmed, value, option } = (msg.payload ?? {}) as {
        dialogId?: string; confirmed?: boolean; value?: string; option?: string;
      };
      precondition(typeof dialogId === 'string' && dialogId.length > 0, 'dialogId required');
      const from = msg.routing.from;
      const isResponder = this.responders.has(from);
      const isItsPresenter = this.presenting.get(from) === dialogId;
      const isItsChat = this.claimed.get(dialogId!) === from;
      if (!isResponder && !isItsPresenter && !isItsChat) {
        log.warn(`respond DENIED for unauthorized sender ${from.slice(0, 8)}`);
        throw new Error('Not authorized to answer dialogs');
      }
      const pending = this.open.get(dialogId!);
      if (!pending) throw new Error('Unknown or already-answered dialog');
      const dialog = pending.dialog;
      const yes = confirmed === true;
      if (yes && dialog.kind === 'options') {
        precondition(typeof option === 'string' && optionIds(dialog).includes(option),
          `option must be one of: ${optionIds(dialog).join(', ')}`);
      }
      if (yes && dialog.kind === 'prompt') {
        precondition(typeof value === 'string', 'a prompt answer needs a value');
      }
      this.close(dialogId!, {
        answered: true,
        confirmed: yes,
        ...(yes && dialog.kind === 'prompt' ? { value } : {}),
        ...(yes && dialog.kind === 'options' ? { option } : {}),
        via: isItsPresenter ? 'presenter' : isItsChat ? 'chat' : 'responder',
      });
      return true;
    });

    this.on('listOpen', (msg: AbjectMessage) => {
      precondition(this.isSurface(msg.routing.from), 'Only registered dialog surfaces may list open dialogs');
      return [...this.open.values()]
        .map(p => p.dialog)
        .sort((a, b) => a.openedAt - b.openedAt);
    });

    this.on('getState', () => ({
      open: this.open.size,
      presenterKinds: [...this.presenters.keys()],
      responders: this.responders.size,
      sealed: this.sealed,
    }));
  }

  private isSurface(id: AbjectId): boolean {
    return this.responders.has(id) || [...this.presenters.values()].includes(id);
  }

  /** Check an `askPerson` payload and keep only the fields a dialog carries. */
  private validateSpec(payload: unknown): DialogSpec {
    const p = (payload ?? {}) as Record<string, unknown>;
    precondition(DIALOG_KINDS.includes(p.kind as DialogKind), `kind must be one of ${DIALOG_KINDS.join(', ')}`);
    precondition(typeof p.title === 'string' && p.title.trim().length > 0, 'title must be a non-empty string');
    precondition(typeof p.message === 'string', 'message must be a string');
    const kind = p.kind as DialogKind;
    const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
    const spec: DialogSpec = {
      kind,
      title: (p.title as string).trim(),
      message: p.message as string,
      confirmLabel: str(p.confirmLabel),
      cancelLabel: str(p.cancelLabel),
      destructive: p.destructive === true ? true : undefined,
      defaultValue: str(p.defaultValue),
      placeholder: str(p.placeholder),
      summary: str(p.summary),
      resource: str(p.resource),
      detail: Array.isArray(p.detail) ? (p.detail as unknown[]).filter((d): d is string => typeof d === 'string') : undefined,
      taskId: str(p.taskId),
      goalId: kind === 'prompt' ? str(p.goalId) : undefined,
      choices: kind === 'prompt' ? cleanChoices(p.choices) : undefined,
      topic: str(p.topic) ?? (kind === 'options' ? 'choice' : kind),
    };
    if (p.card !== undefined) {
      const c = p.card as Record<string, unknown>;
      precondition(kind !== 'options', 'a card goes with a confirm or prompt dialog');
      precondition(!!c && typeof c.typeId === 'string' && c.typeId.length > 0 && typeof c.storeId === 'string' && c.storeId.length > 0,
        'card needs { typeId, storeId, text }: a kept object and the AbjectStore that keeps it');
      precondition(typeof c.text === 'string' && c.text.length <= 2000, 'card text (what terminals show) is at most 2000 characters');
      spec.card = { typeId: c.typeId as string, storeId: c.storeId as string, text: c.text as string };
    }
    if (kind === 'options') {
      precondition(Array.isArray(p.groups) && p.groups.length > 0, 'an options dialog needs groups of options');
      const groups: DialogGroup[] = [];
      for (const g of p.groups as unknown[]) {
        const group = g as { label?: unknown; options?: unknown };
        precondition(typeof group?.label === 'string' && Array.isArray(group.options), 'each group needs a label and options');
        const options: DialogOption[] = [];
        for (const o of group.options as unknown[]) {
          const opt = o as { id?: unknown; label?: unknown; tone?: unknown };
          precondition(typeof opt?.id === 'string' && opt.id.length > 0 && typeof opt.label === 'string', 'each option needs an id and a label');
          const tone = opt.tone === 'good' || opt.tone === 'bad' ? opt.tone : 'default';
          options.push({ id: opt.id as string, label: opt.label as string, tone });
        }
        if (options.length > 0) groups.push({ label: group.label as string, options });
      }
      precondition(groups.length > 0, 'an options dialog needs at least one option');
      spec.groups = groups;
    }
    return spec;
  }

  /** Offer a goal's question to each conversation in turn; the first that follows the goal takes it. */
  private async offerToChats(dialog: OpenDialog): Promise<AbjectId | undefined> {
    for (const chat of [...this.chats]) {
      try {
        const took = await this.request<boolean>(request(this.id, chat, 'offerQuestion', dialog), CHAT_OFFER_MS);
        if (took === true) return chat;
      } catch {
        // Gone or not answering: it is offered nothing more.
        this.forgetChat(chat);
      }
    }
    return undefined;
  }

  /** A conversation is gone: what it was showing goes to the dialog windows. */
  private forgetChat(chat: AbjectId): void {
    this.chats.delete(chat);
    for (const [dialogId, holder] of [...this.claimed]) {
      if (holder !== chat) continue;
      this.claimed.delete(dialogId);
      const pending = this.open.get(dialogId);
      if (pending) this.presentNext(pending.dialog.kind);
    }
  }

  /** Register a new open dialog and announce it to surfaces without duplicating askPerson/openPrompt setup. */
  private openDialog(
    spec: DialogSpec,
    askedById: AbjectId,
    blocking?: { msg: AbjectMessage; stopBeating: () => void },
  ): OpenDialog {
    const dialogId = `dlg-${++this.counter}-${Date.now().toString(36)}`;
    const dialog: OpenDialog = { ...spec, dialogId, openedAt: Date.now() };
    this.open.set(dialogId, {
      dialog,
      msg: blocking?.msg,
      askedById,
      stopBeating: blocking?.stopBeating,
      waiters: [],
    });
    // A goal's typed question goes to the conversation following the goal
    // when one takes it; no window draws it while that is being settled.
    if (spec.kind === 'prompt' && spec.goalId && this.chats.size > 0) this.offering.add(dialogId);
    void this.announce(dialogId);
    return dialog;
  }

  /** Tell the remote surfaces, then hand the dialog to its presenter if free. */
  private async announce(dialogId: string): Promise<void> {
    const pending = this.open.get(dialogId);
    if (!pending) return;
    const who = await this.resolveCallerIdentity(pending.askedById).catch(() => undefined);
    if (who?.name) pending.dialog.askedBy = who.name;
    if (!this.open.has(dialogId)) return; // answered while we looked the asker up
    log.info(`open ${dialogId}: ${pending.dialog.kind} "${pending.dialog.title}"${who?.name ? ` from ${who.name}` : ''}`);
    for (const responder of this.responders) {
      try { this.send(event(this.id, responder, 'dialogOpened', pending.dialog)); } catch { /* surface gone */ }
    }
    if (this.offering.has(dialogId)) {
      const taker = await this.offerToChats(pending.dialog);
      this.offering.delete(dialogId);
      if (taker && this.open.has(dialogId) && this.chats.has(taker)) {
        this.claimed.set(dialogId, taker);
        log.info(`${dialogId} shown in a conversation: ${taker.slice(0, 8)}`);
        this.checkInvariants();
        return;
      }
      // Closed while it was being offered: the chat that took it hears so.
      if (taker && !this.open.has(dialogId)) {
        try { this.send(event(this.id, taker, 'questionClosed', { dialogId, answered: false, confirmed: false })); } catch { /* gone */ }
        return;
      }
    }
    this.presentNext(pending.dialog.kind);
  }

  /** Give a free presenter the oldest open dialog of a kind it draws. */
  private presentNext(kind: DialogKind): void {
    const presenter = this.presenters.get(kind);
    if (!presenter || this.presenting.has(presenter)) return;
    const kinds = [...this.presenters.entries()].filter(([, id]) => id === presenter).map(([k]) => k);
    const next = [...this.open.values()]
      .filter(p => kinds.includes(p.dialog.kind) && !this.claimed.has(p.dialog.dialogId) && !this.offering.has(p.dialog.dialogId))
      .sort((a, b) => a.dialog.openedAt - b.dialog.openedAt)[0];
    if (!next) return;
    this.presenting.set(presenter, next.dialog.dialogId);
    try {
      this.send(event(this.id, presenter, 'presentDialog', next.dialog));
    } catch {
      // The desktop is gone; the dialog stays open for the terminals.
      this.presenting.delete(presenter);
    }
  }

  /** Answer the asker, tell every surface, and move the presenter on. */
  private close(dialogId: string, answer: DialogAnswer): void {
    const pending = this.open.get(dialogId);
    if (!pending) return;
    this.open.delete(dialogId);
    const status: ResolvedDialog['status'] = !answer.answered
      ? 'cancelled'
      : answer.confirmed
        ? 'answered'
        : 'declined';
    this.resolved.set(dialogId, {
      dialogId,
      askedById: pending.askedById,
      status,
      answer,
      resolvedAt: Date.now(),
    });
    while (this.resolved.size > MAX_RETAINED_ANSWERS) {
      const oldest = this.resolved.keys().next().value;
      if (oldest === undefined) break;
      this.resolved.delete(oldest);
    }
    pending.stopBeating?.();
    if (pending.msg) {
      this.sendDeferredReply(pending.msg, answer);
    }
    const waiterResult: AwaitDialogResult = { dialogId, status, ...answer };
    for (const waiter of pending.waiters.splice(0)) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      waiter.stopBeating();
      try { this.sendDeferredReply(waiter.msg, waiterResult); } catch { /* bus gone */ }
    }
    log.info(`closed ${dialogId}: ${answer.answered ? (answer.confirmed ? `confirmed${answer.option ? ` (${answer.option})` : ''}` : 'declined') : 'withdrawn'}${answer.via ? ` via ${answer.via}` : ''}`);

    for (const responder of this.responders) {
      try { this.send(event(this.id, responder, 'dialogClosed', { dialogId, answered: answer.answered })); } catch { /* surface gone */ }
    }
    this.offering.delete(dialogId);
    const chat = this.claimed.get(dialogId);
    if (chat) {
      this.claimed.delete(dialogId);
      try {
        this.send(event(this.id, chat, 'questionClosed', {
          dialogId, answered: answer.answered, confirmed: answer.confirmed,
          ...(answer.value !== undefined ? { value: answer.value } : {}),
        }));
      } catch { /* conversation gone */ }
    }
    for (const [presenter, showing] of this.presenting) {
      if (showing !== dialogId) continue;
      this.presenting.delete(presenter);
      // The presenter that took the click has already closed its window.
      if (answer.via !== 'presenter') {
        try { this.send(event(this.id, presenter, 'dismissDialog', { dialogId })); } catch { /* gone */ }
      }
      const kinds = [...this.presenters.entries()].filter(([, id]) => id === presenter).map(([k]) => k);
      for (const kind of kinds) this.presentNext(kind);
    }
    this.checkInvariants();
  }

  protected override async onStop(): Promise<void> {
    // Nobody can answer once this object is gone: decline what is still open
    // rather than leave the askers waiting on beats that have stopped.
    for (const dialogId of [...this.open.keys()]) {
      const pending = this.open.get(dialogId)!;
      this.open.delete(dialogId);
      pending.stopBeating?.();
      if (pending.msg) {
        try { this.sendDeferredReply(pending.msg, { answered: false, confirmed: false }); } catch { /* bus gone */ }
      }
      const stoppedResult: AwaitDialogResult = {
        dialogId,
        status: 'cancelled',
        answered: false,
        confirmed: false,
      };
      for (const waiter of pending.waiters.splice(0)) {
        if (waiter.timer !== undefined) clearTimeout(waiter.timer);
        waiter.stopBeating();
        try { this.sendDeferredReply(waiter.msg, stoppedResult); } catch { /* bus gone */ }
      }
    }
    this.presenting.clear();
    this.claimed.clear();
    this.offering.clear();
    this.resolved.clear();
  }

  protected override askPrompt(question: string): string {
    return super.askPrompt(question) + `\n\n## DialogBroker Usage Guide

Puts a question to the person and waits for the answer, however long that takes.
The answer comes from the desktop, when there is one, or from a terminal.

### Ask (blocking)
  const r = await call(await dep('DialogBroker'), 'askPerson', {
    kind: 'confirm', title: 'Delete the draft?', message: 'This cannot be undone.', destructive: true,
  });
  // r: { answered, confirmed }
  // kind 'prompt' returns the typed text in r.value;
  // kind 'options' takes groups: [{ label, options: [{ id, label }] }] and returns r.option.

### Ask (non-blocking)
  const opened = await call(await dep('DialogBroker'), 'openPrompt', { title: 'Question', message: 'Which branch?' });
  // opened: { dialogId, status: 'pending', openedAt }
  const status = await call(await dep('DialogBroker'), 'pollDialog', { dialogId: opened.dialogId });
  const answer = await call(await dep('DialogBroker'), 'awaitDialog', { dialogId: opened.dialogId, timeoutMs: 30000 });

Open dialogs right now: ${this.open.size}.`;
  }
}
