# src/core/ - Core Foundation

The object model every other module builds on: the `Abject` base class, the
message envelope and its builders, Design by Contract, manifests,
introspection, and peer identity. Around that sit small shared
libraries that several objects (and sometimes the browser client or the CLI)
need to agree on: shell-command analysis, path containment, exact-text file
edits, decision-site policy, the KnowledgeBase vocabulary, skill parsing,
and theme data.

Core is workspace-agnostic: nothing here knows about workspaces, windows or a
display. Workspaces, the UI and agents are built on top of it in
`src/objects/`.

## Architecture

```
            ┌──────────────────────── Abject (abject.ts) ────────────────────────┐
 manifest ─►│ id (UUID) + typeId    handlers: Map<method, fn>                    │
            │ init(bus) ─► bus.register(id) ─► Mailbox ─► processMessages()      │
            │   loop: reply/error ─► resolve the pending request()               │
            │         anything else ─► handleMessage() ─► handler (not awaited)  │
            │                          return value ─► automatic reply           │
            │ send(msg)    request<T>(msg, timeoutMs)    sendDeferredReply()     │
            └───────────────┬────────────────────────────────────────────────────┘
                            │ AbjectMessage built by message.ts
                            ▼
                  MessageBusLike (src/runtime): MessageBus on the main
                  thread, WorkerBus inside a worker thread
```

An Abject never calls another Abject's methods. It builds a message with
`request()` / `event()` from `message.ts` and hands it to the bus with
`this.request()` (wait for the reply) or `this.send()` (fire and forget). The
receiver's processing loop pulls the message from its mailbox and calls the
handler registered for `routing.method`. Whatever the handler returns (or
resolves to) becomes the reply.

Dependencies point down. `abject.ts` needs `Mailbox` and the
`MessageBusLike` type from `src/runtime/`, and it and `decision-questions.ts`
take decision types from `src/llm/decision.ts`. Everything else in core
depends only on other core files, Node built-ins, `uuid` and `yaml`.

## The Abject base class

`abject.ts` holds `Abject` (abstract) and `SimpleAbject` (name, description
and a handler dictionary, no subclass needed).

**Identity.** `id` is an ephemeral UUID (or one passed as `options.id`).
`typeId` is the durable, scoped identity set before init with `setTypeId()`:
`{peerId}/system/{Name}` for system objects, `{peerId}/{workspaceId}/{Name}`
for workspace built-ins, `{peerId}/{workspaceId}/user/{Name}` for user
objects.

**Trust.** Privileged handlers admit callers with `isBuiltInCaller(id,
names?)`: the caller's registration says it is an instance of a class
compiled into the server (no `source`, no package owner, not a remote peer's;
`built-in.ts`), registered under one of `names` or carrying one as its
manifest name (the registry renames a class's later instances "Chat-2",
"Chat-3", so one Chat per conversation still matches "Chat"). A name alone, or a name from
a payload, proves nothing. Built-in cannot be claimed: the Factory builds a
server class only for a built-in requester, and the registries take writes
to another object's entry only from built-in senders.

**Manifest.** `AbjectManifest` has a single `interface: InterfaceDeclaration`
(not an array). The constructor merges `INTROSPECT_METHODS` and
`INTROSPECT_EVENTS` into it unless it already declares `describe`.

**Lifecycle.** `init(bus, parentId?, registryHint?)` registers the mailbox,
installs the built-in handlers, starts the processing loop, awaits `onInit()`,
runs `checkInvariants()`, and sends `childReady` to the parent. `stop()` sets
the status to `stopped`, awaits `onStop()`, cancels managed timers, rejects
outgoing requests and unregisters from the bus. Inside `onStop()`, `send()`
still works and `request()` rejects at once. Queued requests and deferred
requests left unanswered by `onStop()` receive a `RECIPIENT_STOPPED` error.
An async handler already running can still return its result.
States: `initializing`, `ready`,
`busy`, `error`, `stopped`. `error` is a sticky health flag, not a gate: an
object in `error` keeps sending, and the next successful handler clears it.

**Built-in handlers** (installed by `init()`): `describe`, `ask`, `ping`,
`addDependent`, `removeDependent`, `getRegistry`, `getResultContract`, and
`progress`. `addDependent` asks `admitsDependent(callerId)` first (everyone
by default); an object whose events carry content only some callers should
see narrows it and the request answers false. A subclass's own `ping` handler is kept, and its own `progress`
handler runs after the built-in one; the others are overwritten, so customize
`ask` and `describe` through the hooks below (`handleAsk()`,
`handleDescribe()`).

**Messaging.**
- `on(method, handler)` / `off(method)`; `'*'` is the catch-all. A request
  with no handler gets a `METHOD_NOT_FOUND` error reply.
- `send(msg)` is fire and forget. `request<T>(msg, timeoutMs = 30000)` takes
  a pre-built request message and resolves with the reply payload or rejects
  with an `Error` whose message is `CODE: message` (with `.code`, `.details`).
- The request timeout is a stall timer: every `progress` event from the target
  resets it. The default `progress` handler also bubbles the event to whoever
  is waiting on this object, so long work anywhere down a call chain keeps
  every caller alive. Events carrying a `taskId` reach only callers serving
  that task.
- Return `DEFERRED_REPLY` from a handler to answer later with
  `sendDeferredReply(original, result)`; `forgetDeferredRequest()` drops the
  bookkeeping when someone else will answer.
- `changed(aspect, value)` notifies dependents twice: a generic `changed`
  event `{ aspect, value }` and an event named after the aspect. Subscribe to
  one shape, not both. A dependent that stops without `removeDependent` is
  dropped when the bus answers with `recipientGone`.
- `onDelivery(method, handler)` makes a method idempotent per
  `(sender, payload.deliveryId)`: retries join the same work.
- `rejectPendingRequestsTo()`, `rejectPendingRequest()`, `resetRequestTimeout()`
  manage outstanding requests by hand.

**Discovery.** `discoverDep(name)` sends the Registry a `discover` request
with `{ name, idsOnly: true }` and returns the first matching id or `null`.
The compact reply avoids copying manifests between workers.
`requireDep(name, { timeoutMs })` retries with backoff (default
10s) and throws, for hard dependencies whose registration may lag;
`resolveDep(name, cached)` discovers only when the cached id is missing. The
Registry id comes from `setRegistryHint()` / the `registryHint` init argument,
or from asking the parent chain (`getRegistry`).

**Ask protocol.** `ask` answers a natural-language question about the object
by calling the `LLM` object: `askPrompt()` builds the system prompt (default:
the manifest as prose), `askTier()` picks the model tier (default `'fast'`),
`handleAsk()` can be overridden wholesale, and `askLlm()` is reusable for
custom prompts. The requester's question is wrapped in nonce-marked fences
so it cannot rewrite the instructions. `askBusyStatus()` returning a string
answers at once from the manifest instead of queuing behind LLM work
(`askAvailabilityContext()` adds non-LLM facts). Without an LLM the reply is
`[No LLM available]` plus the manifest description; `isTemporaryAskResponse()`
recognizes these stand-in answers. `handleAsk()` also receives the request
message. `describe` answers through `handleDescribe(msg)`, by default the
manifest and its prose description.

**People.** `confirm()` and `prompt()` send `askPerson` to `DialogBroker`
and wait (with a 10 minute stall timer that the broker's heartbeats keep
resetting). With no DialogBroker they fail closed: `confirm()` returns
`false`, `prompt()` returns `null`. `promptOutcome()` is `prompt()` saying
how the question ended (`answered`, `declined`, `unanswered`), for a caller
that reports back. `awaitingHuman(what, taskId?)` sends a
`progress` heartbeat every 2s so callers behind a dialog do not time out;
call the returned stop function in a `finally`.

**Other helpers.** `askDecision()` and `decisionSiteMode()` (decision model
via `LLM.decide`, see `decision-sites.ts`); `notify()` (toast through
NotificationCenter, a no-op when absent); `fetchTheme()` plus automatic
`themeChanged` / `activeThemeChanged` tracking into `this.theme`;
`playWindowEffect()` and `setWindowModal()`; `logDebug/Info/Warn/Error()` to
the workspace Console (never throws); `setTimer()`, `setRecurringTimer()`,
`cancelTimer()` (timers that `stop()` cancels, preferred over raw
`setTimeout` for anything that sends); `resolveCallerName()` /
`resolveCallerIdentity()` (who sent this, from the Registry: name, typeId,
`builtIn`; for an object still in its onInit, which no registry knows yet,
from the built-in Factory's `describeBuilding`) and `isBuiltInCaller()` (the
admission check privileged handlers make);
`capabilityCaller()` and `requireTaskRuntime()` (recover the real caller
behind JobManager or AgentAbject); `retainTaskResult()` / `takeTaskResult()`;
`undoCallerKey()` (whose undo history a sender writes to: its durable typeId)
and `forwardUndo()` (undo this object's newest change among the owners it
changed; see Undo below).

## Undo

`undo.ts` is the protocol and the bookkeeping; the abjects do the rest by
message.

- **The owner of the data keeps the history, one per caller.** An abject
  that offers undo declares `undoMethods()` (`undo`, `redo`, `getUndoState`)
  and `UNDO_EVENTS` (`undoStateChanged`, sent to the caller whose history
  moved). `undo` answers `UndoResult` `{ ok, label, reason }`; nothing to
  undo, or a step that no longer applies, is `ok: false` with a reason, never
  a thrown error. Histories are keyed by `undoCallerKey(from)`, so a window
  asks the owner to undo *its own* last change and the undo arrives from the
  same caller the change did: the owner's admission checks still hold.
- **A window forwards.** An object whose window changes other owners'
  data answers `undo` / `redo` with `forwardUndo([owners], action)`, which
  asks each `getUndoState` and acts on the newest step (`undoAt` for undo,
  `redoAt` for redo). An object that owns both the window and the data keeps
  one history of its own and answers from it.
- **`UndoHistory`** keeps labeled steps; a step recorded within `mergeMs`
  of the last with the same label and `mergeKey` merges into it when a
  `merge` function is given. `undo(apply)` / `redo(apply)` run one at a time
  and move the step across only when `apply` succeeds. `apply` throws
  `UndoRefused` when the step can no longer apply (the data changed since,
  what it brings back expired): the step is dropped. Any other error keeps
  it. `toJSON()` / `load()` persist it; `UndoHistories` is one per caller.
- **Routing.** A key press of Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z or Ctrl+Y
  (`undoKeyAction()`) that no widget consumes makes the window emit
  `undoRequested` / `redoRequested`; WidgetManager sends `undo` / `redo` to
  the window's owner when its manifest `isUndoable()`, and shows the result
  as a quiet toast (NotificationCenter `notify { quiet: true }` keeps it out
  of history). A text field consumes the keys only while it has typing to
  take back, so typing is undone first, then the app's steps. The desktop
  app's Edit menu types the same keys.
- **Undo never grants.** No step is recorded for a change whose reversal
  would widen access, re-admit a peer or bring back a credential; such
  changes keep their confirm dialogs.
- Storage journals `set` / `delete` / `setMany` given `undo: 'Label'`;
  ScriptableAbject records `saveData({ undo })`; AbjectStore sets removed
  objects aside for the session and three days. See their READMEs.

## Surprise and learning

`surprise.ts` is the vocabulary of the predict, judge, blame, update loop;
the objects do the rest by message. A system that states what it expects can
measure how surprised it was, surprise is where its model needs updating, and
learning shows as being surprised less in repeated contexts.

- **Predictions carry a confidence.** An agent's action states `expect` and
  `confidence` (`sure`, `likely`, `guess`; `CONFIDENCE_P` maps them to 0.95,
  0.75, 0.5). Once judged, `surpriseBits()` and `brier()` say how surprising
  the outcome was and how calibrated the agent is. Each prediction has a
  `contextKey()` (agent, action, target, method); surprise per context by
  `occurrenceBucket()` is the learning curve GoalManager keeps.
- **Goals state assumptions.** A plan names what it assumes about what the
  person wants (`about`: intent, scope, preference) and about the world, each
  with a confidence and a `costIfWrong` (`undoable`, `costly`,
  `irreversible`). `needsAsking()` picks the ones to put to the person (a
  guess, or a likely claim that cannot be taken back), within
  `QUESTION_BUDGET`; the answer confirms or corrects the guess, which is the
  safe way to seek surprise. `needsCheck()` picks world claims worth a
  read-only check step (`isReadOperation()` decides what a check may call),
  at most `CHECK_TASKS_PER_GOAL`. Nothing runs outside a goal the person
  started.
- **The person's reactions are the most valuable surprise.** A correction,
  redirect or unhappy reply after a result (`ReactionKind`,
  `isNegativeReaction()`) is recorded on the goal and reviewed first.
- **Blame names a belief.** A miss is attributed to an `AttributionSource`:
  prior, entry, pattern, link, world, runtime, assumption, or `unassigned`
  (recorded and counted, never refused). `BELIEF_SOURCES` are the ones the
  system can correct; knowledge entries keep `EntryEvidence` counters
  (`observe_entry` in `learning.ts`).

## Private conversations

`privacy.ts` is the vocabulary of private conversations. A conversation made
private when ChatManager creates it keeps its contents to a small circle: its
Chat, that Chat's window, ChatManager, the person's own views of it
(ChatBrowser, the `abject` terminal), and for each goal it starts, the agents
working on that goal. Nothing in it is learned, and its goals live in memory
only and are deleted once their outcome reaches the Chat.

Most stores answer any caller (Storage, SharedState, TupleSpace, the LLM
ledger), so privacy keeps private content out of them rather than gating
every reader. The few places it must live admit only their owners: Storage
keys under `PRIVATE_KEY_PREFIX` (`private:`) are readable only by ChatManager
and Chat, and a SharedState or TupleSpace namespace created `private: true`
lives in memory, never syncs, and answers only the object that made it. The
`private: true` flag on a payload only takes access away, so any caller may
set it; widening access still goes through `isBuiltInCaller`. Logs and
notices show `shown(text, isPrivate)`, which is `[private]` for private text.

## Files

### Object model and messages

- **abject.ts**: `Abject`, `SimpleAbject`, `DEFERRED_REPLY`,
  `isTemporaryAskResponse()`, `MessageHandlerFn`, `AbjectOptions`. See above.
- **types.ts**: all shared types. Ids (`AbjectId`, `TypeId`, `InterfaceId`,
  `MessageId`, `AgreementId`, `PeerId`), the envelope
  (`AbjectMessage` = `header` + `routing` + `payload` + `protocol`;
  `MessageType` is `request | reply | event | error`), `AbjectError`,
  interface declarations, `AbjectManifest` (with `lineage`,
  `icon`, `sharing: SharingPolicy`), `ProtocolAgreement`, `AbjectStatus`,
  registry types (`ObjectRegistration`, `ObjectSummary`, `DiscoveryQuery`),
  and `SpawnRequest` / `SpawnResult`. WASM ABI types live in
  `src/sandbox/wasm-abi.ts`.
- **undo.ts**: the undo protocol. `undoMethods()`, `UNDO_EVENTS`,
  `UndoState`, `UndoResult`, `UndoHistory`, `UndoHistories`, `UndoRefused`,
  `isUndoable()`, `undoKeyAction()`, `sameValue()`. See Undo above.
- **built-in.ts**: which objects the system trusts. `isBuiltInRegistration()`
  (a registration with no source, no package owner, no remote peer: an
  instance of a server class) and `BOOTSTRAP_SENDER_ID`, the sender the
  bootstrap uses. Used by `Abject.isBuiltInCaller()`, the Factory and the
  registries.
- **contracts.ts**: `require`, `ensure`, `invariant`, `requireDefined`
  (returns the narrowed value), `requireNonEmpty`, `requireNonEmptyArray`,
  `requirePositive`, `requireNonNegative`. Each throws `ContractViolation`
  with `type` set to `require`, `ensure` or `invariant`. Always enabled.
- **message.ts**: builders `request()`, `reply()`, `event()`, `error()`,
  `errorFromException()` (lifts an embedded `CODE: ` prefix back into the
  error code instead of stacking `UNHANDLED_EXCEPTION`); guards `isRequest`,
  `isReply`, `isEvent`, `isError`, `isReplyTo`; JSON `serialize` /
  `deserialize`; `validateMessageShape()` (also used by the binary wire
  codec); per-sender sequence numbers with `resetSequence()`, which the bus
  calls on unregister.
- **introspect.ts**: `IntrospectResult`, `INTROSPECT_METHODS`
  (`getResultContract`, `describe`, `ask`, `getRegistry`),
  `INTROSPECT_EVENTS` (`childReady`, `changed`), and
  `formatManifestAsDescription()`, the plain-text manifest that `describe`,
  `ask` and the code generators read. Meta methods are filtered out of it.
- **protocol-description.ts**: `describeMessages(manifest, methods)` appends
  declarations for methods the manifest does not list yet (objects that build
  their manifest with an empty method list and describe it afterwards), plus
  `protocolText` / `protocolNumber` / `protocolObject` type shorthands. A
  parameter key ending in `?` is optional.
- **result-contract.ts**: `ResultContract` (`successField`, `errorField`) and
  `domainFailure()`. A method declares how its own result signals failure;
  callers learn it through the built-in `getResultContract` request.
- **permission-modes.ts**: the permission-mode vocabulary. A mode has a
  `reach` (`ask` < `read` < `edit` < `full`: how far the holder's tools go
  without asking), a `beyond` (`deny` < `ask` < `allow`: what happens past
  reach) and `readOnly` (plan mode). `MODE_PRESETS`: Plan (read/ask,
  read-only), Manual (read/ask), Accept edits (edit/ask), Auto (full/ask),
  Unattended (edit/deny, or the reach it is given), Full access (full/allow);
  `ASK_EVERY_TIME` is the grant-less default. `DEFAULT_ROOT_MODE` (Auto,
  full/ask: new chats run what each project's autonomy allows, as before
  modes) and `DEFAULT_ROOT_CEILING` (full/ask) are a workspace root's starting point;
  `DEFAULT_APP_MODE` and `DEFAULT_APP_CEILING` (read/ask) are defined beside
  them. A `Grant` with `inherit` follows its parent's effective mode live
  (goal and task grants). The meet of two modes, `ceilingMode`, `modeWithin`, `modeAtMost`, `parseMode` /
  `parseCeiling` (a preset name or a `{ reach, beyond, readOnly }` object) and
  `modeLabel`. Used by GrantStore, PermissionBroker and the mode pickers.
- **permission-outcome.ts**: `PermissionReceipt` (evidence produced by the
  object that owns an operation), `PermissionDenied` (code
  `PERMISSION_DENIED`, receipt in `details`, optional caller-facing message),
  `refusalMessage()` (the one sentence a refused outward action reports:
  declined by the person, refused by a rule or setting, or nobody reachable),
  `errorDetails()`.

### Identity, encoding, ownership

- **identity.ts**: peer identity crypto on WebCrypto. `PeerId` is the hex
  SHA-256 of the ECDSA P-256 public signing key (raw export). JWK
  import/export for signing and ECDH P-256 exchange keys,
  `derivePeerId()` / `derivePeerIdFromJwk()`, `deriveSessionKey()` (ECDH to
  AES-256-GCM), `aesEncrypt` / `aesDecrypt` (base64) and `aesEncryptBytes` /
  `aesDecryptBytes` (raw bytes for hot paths). Also `PeerIdentity`,
  `PeerContact`, `PeerConnectionState`.
- **encoding.ts**: base64, base64url, hex, UTF-8 as base64url, and
  `randomToken()`. Runs in Node, workers and the browser client (uses `Buffer`
  when present).
- **packages.ts**: package ownership. Script-package abjects are spawned with
  owner `package:<name>` (`packageOwner()`, `isPackageOwner()`,
  `packageNameOf()`); their data lives under `packageDataKey(type)` =
  `package/<Type>`.

### Concurrency, logging, formatting

- **keyed-lock.ts**: `withKeyedLock(key, fn)`: callers with the same key run
  one at a time, different keys run concurrently. In-process and cooperative.
  Derive the key synchronously before calling. `heldLockCount()`,
  `isLockHeld()`.
- **file-mutation-queue.ts**: `withFileMutationQueue(path, fn)` serializes
  writes to the same real file (symlinks resolved synchronously) on top of
  `keyed-lock.ts`. Reads do not queue. `pendingMutationCount()`.
- **bounded.ts**: `runBounded(count, limit, fn)` runs `fn(0..count-1)` with at
  most `limit` in flight (boot-time restores).
- **timed-log.ts**: `Log` (alias `TimedLog`): `new Log('TAG')` with `info`,
  `warn`, `error` stamped with time since process start, and `timed()` /
  `summary()` for step profiling.
- **format.ts**: `safeStringify(value, maxLen?)`, which never throws and never
  returns `undefined`.
- **redaction.ts**: credential scrubbing (`SECRET_NAME_STEM`, `redactUrl`,
  `redactHeaders`, `redactBodyText`) shared by HttpClient and ScriptableAbject
  so recorded HTTP exchanges and handler invocations apply the same rules
  before evidence leaves the caller.
- **offline.ts**: `isOffline()`, true when `ABJECTS_OFFLINE` is `1`/`true`/
  `yes`/`on`, read on every call. PeerRegistry and RemoteUIAccess make no
  signaling connection and the public model-catalog fetches in `src/llm`
  are skipped (#19).

### Host files, shell and sandboxed code

All but `file-edit.ts` and `tool-output.ts` import Node built-ins (`fs`,
`path`, `os` or `vm`), so they run on the backend only.

- **command-analysis.ts**: parses a shell command line into the commands it
  really runs, classifies each (`read`, `write`, `exec`, `network`,
  `dangerous`), and reports touched paths. Unknown programs are `exec`;
  anything it cannot reduce with confidence is `opaque`. Pure code, no LLM.
  `analyzeCommand`, `checkContainment`, `pathsOutside`, `protectedWrites`,
  `isSensitivePath`, `redactCommand`, `isCredentialVarName`,
  `describeAnalysis`. Used by PermissionBroker and ShellExecutor.
- **path-scope.ts**: `expandHome`, `isInside` (boundary-correct, so
  `/a/project` does not contain `/a/project-secrets`), `isInsideAny`,
  `deepestContaining`. String arithmetic only.
- **physical-path.ts**: `physicalPath()` resolves symlinks in existing
  ancestors (and dangling links) so a new file cannot escape a grant;
  `physicalGrantRoots()` drops grants that cannot be resolved. Uses
  `original-fs` under Electron.
- **ignore-rules.ts**: a small `.gitignore` matcher (`IgnoreSet`) and
  `ALWAYS_IGNORED_DIRS` for directory walks. Rules it does not understand
  never match, so walks get broader, not narrower.
- **file-edit.ts**: `applyEdits(original, edits)` applies a set of exact-text
  replacements as one transaction: every `oldText` is matched against the
  original and must be unique and non-overlapping, or nothing is applied.
  Returns a diff. `formatEditFailures()`.
- **tool-output.ts**: one truncation contract for bulk text handed to agents:
  `truncateHead` (file reads) and `truncateTail` (command output), line and
  byte budgets (`DEFAULT_MAX_LINES` 2000, `DEFAULT_MAX_BYTES` 50 KB),
  `continuationNotice`, `droppedNotice`, `formatSize`.
- **sandbox.ts**: `Sandbox`, the context untrusted JavaScript runs in (job
  code, generated and package objects, trigger expressions). The context is
  created with `DONT_CONTEXTIFY`, so nothing in it belongs to the host; values
  cross as copies (JSON, plus Uint8Array and the non-finite numbers, like the
  wire codec), and helpers are wrappers inside the sandbox that reach the host
  through one function taking and returning strings. Every entry into
  sandbox code (a call, an answered helper call's continuation, a timer) is a
  timed slice under `microtaskMode: 'afterEvaluate'`, so code after an
  `await` is limited too; a slice that runs over fails every pending call
  (`SandboxTimeLimitError`). Source is checked with acorn first: it must stay
  in its wrapper, `import()` is refused, and for job code and expressions
  `require`/`fetch`/`process` are refused with a reach-it-by-message hint
  (`SandboxSourceError`). `compileBody` (JobManager), `compileExpression`
  (TriggerManager), `installHandlers` (ScriptableAbject), `checkHandlers`
  (compile checks, forge). The `owner` option names the abject whose code it
  is, for memory attribution. The `inherited` option gives a handler map a
  parent: `super.<name>(...)` in a method (method syntax only) calls the host
  helper of that name, as ScriptableAbject does for `ask` and `describe`. Do not enable `async_hooks.createHook` in a
  process that runs sandboxes: Node aborts when a slice is stopped inside a
  promise continuation while a hook is enabled.
- **sandbox-memory.ts**: what each sandbox in a thread holds. Every Sandbox
  is a V8 context, and `vm.measureMemory` measures each context but does not
  say which is which: it answers newest first. So every sandbox context is
  recorded as it is made (held weakly) and a measurement is read against the
  record; when V8 reports a context the record lacks, the reading is left
  unattributed. `measureSandboxMemory()` gives each owning abject's bytes
  (`SandboxHeap`); `SandboxMeter` keeps the latest, one measurement at a time.
  A measurement waits for the next garbage collection, so it takes seconds.
  Used by the worker heap probe and HeapMonitor.

### Agents, goals and decisions

- **decision-sites.ts**: every named call point where the system asks a
  decision model to judge (`DECISION_SITES`, ids like `agent.progress`,
  `chat.route`, `scrum.quick-dispatch`), each with a mode (`advise` or
  `act`) and an emulation rule. `DecisionPolicy` (global gates on/off plus
  per-site overrides), `DEFAULT_DECISION_POLICY`, `capMode()`,
  `resolveSiteMode()`.
- **decision-questions.ts**: shared question builders for those judgments
  (`progressQuestions`, `failureQuestions`, `completionQuestions`,
  `interjectionQuestions`, and others) plus `criterion()` / `instruction()`
  for writing new ones. Builders stay generic: no object or agent names.
- **claims.ts**: cheap regex reads of agent reports: `looksLikeClaim`,
  `looksLikeAbsenceClaim`, `hasEvidenceMarkers`, `looksLikeUngroundedClaim`,
  `looksLikeBareAcknowledgement`. They route text to a second look, they are
  not verdicts. Used by Chat and ScrumMaster.
- **task-graph.ts**: UI-agnostic reading of a round's task DAG for the
  scheduler, the goal widgets and the CLI: `isSatisfied`, `isTerminal`,
  `blockedOn`, `indexById`, `orderTopologically`,
  `transitiveDependentCounts`, `deriveContractEdges` (edges implied by
  produces/consumes keys), `validateDataFlow`.
- **choices.ts**: `cleanChoices`, the short answers a question offers the
  person to tap (two to four, trimmed, short, no repeats), for GoalManager's
  `requestClarification` and Chat's `clarify`.
- **conversation-context.ts**: the bounded chat history a goal carries
  (`captureConversation`, at most 40 messages), `conversationBriefing()` for
  prompts, `identifyMessages()`, `CONVERSATION_CONTEXT_KEY`.
- **agent-session-codec.ts**: `encodeAgentState` / `decodeAgentState`: JSON
  persistence that keeps `Map` and `Set` and drops promises, functions and
  deferred messages.
- **runtime-fault.ts**: errors for a task the system itself ended, not the
  world: `runtimeFault(code, detail)` writes `[runtime:<code>] detail`
  (`inactivity-timeout` from a delegating agent's watchdog, `superseded` by a
  newer plan, `worker-died`) and `parseRuntimeFault()` reads it back, so the
  reviewer attributes those misses to `runtime` and keeps them out of the
  world model.
- **step-budget.ts**: `plannedStepBudget(requested, {min, default, max})`
  clamps a planner-sized `maxSteps` into an agent's own range; anything
  unusable means the agent's default.
- **scratchpad-keys.ts**: `isInternalScratchpadKey()` and
  `INTERNAL_SCRATCHPAD_PREFIXES` (`learning/`, `routing/`, `context/`,
  `scrum/`): the runtime's records about how the work went, which the writer
  of the user's answer does not see.

### Knowledge and learning

- **knowledge.ts**: the message vocabulary of the KnowledgeBase, which is the
  C++/WASM package in `native/knowledge-base` (there is no TypeScript
  KnowledgeBase). `KNOWLEDGE_BASE_ID`, `PROFILE_TAG`, `COMPETING_TAG`, `KnowledgeEntry`,
  `KnowledgeType` (`learned`, `fact`, `insight`, `reference`, `pattern`),
  `KnowledgeOrigin`.
- **learning.ts**: durable learning decisions and effects
  (`LearningDecision`, `LearningEffect`, `KnowledgeLearning`),
  `validateLearningEffect()` (the accepted knowledge dispositions such as
  `save_entry`, `supersede_entry`, `record_pattern_application`),
  `canonical()` and `learningFingerprint()`. `observe_pattern` is a verdict on
  a pattern the goal did not formally apply, kept beside its recorded uses;
  `observe_entry` counts one prediction or assumption that rested on an entry
  and held or missed (`EntryEvidence`), without changing the entry's claim.
- **surprise.ts**: the vocabulary of surprise (see Surprise and learning):
  `Confidence`, `surpriseBits()`, `brier()`, `AttributionSource`,
  `Assumption` with `parseAssumption()`, `needsAsking()`, `needsCheck()`,
  `QUESTION_BUDGET`, `CHECK_TASKS_PER_GOAL`, `Reaction` and
  `ReactionKind`, `contextKey()`, `occurrenceBucket()`, `weekOf()`, and
  `isReadOperation()` for read-only check steps.
- **privacy.ts**: the vocabulary of private conversations (see Private
  conversations): `PRIVATE_KEY_PREFIX`, `isPrivateKey()`,
  `privateHistoryKey()`, `PRIVATE_STORAGE_READERS`, `shown()`,
  `PrivateGoalOutcome`, `isPrivatePayload()`, and the texts a private chat
  shows (`PRIVATE_BANNER`, `PRIVATE_REMEMBER_REFUSAL`). Two prompt texts
  are shared too: `PRIVATE_ELSEWHERE_CHAT_PROMPT`, which every Chat's routing
  prompt carries (another private conversation is read only in its own
  window, so answer instead of starting a goal, also when asked again or for
  a screenshot), `PRIVATE_AUDIT_EXCEPTION`, which the routing self-audit
  carries so that answer is not re-prompted into a goal, and
  `PRIVATE_REFUSAL_GUIDANCE`, which the planner and every agent task carry
  (a refusal naming private content is final; report it rather than look for
  another route).
- **evidence.ts**: learning evidence by reference. A decision or knowledge
  receipt cites a record as `{hash, digest}` (`evidenceReference()`,
  `evidenceDigest()`: expectation, outcome, verdict, explanation, attribution,
  each clipped); GoalManager stores the whole record once under
  `evidence:<sha256>` (`evidenceKey()`). The digest fields match
  `evidence_digest` in `native/knowledge-base`.
- **map-page.ts**: the page format of a DocumentMap map: markdown with a YAML
  frontmatter (title, aliases, sources with their fingerprints, writer,
  revision, updatedAt, flags), `[[Page Name]]` links resolved by `linkKey`
  (the same normalization pattern links use), where pages live under `/maps`
  (`mapIdOf`, `mapDir`, `pagePath`), `parsePage` / `serializePage`,
  `replaceSection`, `wikiLinks`, `fingerprintOf`, and the limits
  (`PAGE_MAX_CHARS`, `BLOAT_RATIO`).
- **pattern.ts**: the structured pattern-language entry (`PatternBody`:
  context, forces, therefore, evidence, links, ...) stored as JSON and
  rendered for people. `makePattern`, `serializePattern`, `readPattern`,
  `renderPatternText`, `patternSearchText`, `normalizeLinks`, and
  `parseLegacyPatternText` for old prose entries.
- **plan-patterns.ts**: reads the patterns a goal's recorded plan revisions
  declare (`declaredPatterns`, `planPatternIds`, `planPatternTrail`), so
  ScrumMaster (declares) and TaskReviewer (judges) agree.

### Skills and MCP

- **skill-types.ts**: `SkillInfo`, `MCPServerMeta`, `SkillConfig`,
  `EnabledSkillSummary`.
- **skill-parser.ts**: `parseSkillMd()` for SKILL.md files (YAML frontmatter
  plus instructions), detecting Claude Code, OpenClaw and MCP flavors. An MCP
  skill is local (`mcp-command`, `mcp-args`) or remote (`mcp-url`, optional
  `mcp-headers` with `${VAR}` values from the skill's env, optional
  `mcp-oauth-client-id`).
- **skill-synth.ts**: turns an MCP registry entry into a SKILL.md: a package
  becomes a local server, a hosted endpoint a remote one (`packageToMcpCommand`,
  `remoteMcpUrl`, `sanitiseSkillName`, `buildMcpSkillMd`).
- **host-mcp-import.ts**: finds MCP servers already configured on the host
  (mcporter for commands and remote endpoints, openclaw for credentials) and
  synthesizes SKILL.md files for them (`discoverHostMcpServers`,
  `synthesizeHostSkillMd`). Remote headers move into env vars so their values
  stay out of the file.
- **mcp-types.ts**: JSON-RPC 2.0 and MCP request/response types.
- **mcp-format.ts**: renders MCP tool definitions as prompt text
  (`formatMCPTool`, `formatMCPToolList`, `formatMCPInputSchema`).

### Shared UI data (no drawing)

- **theme-data.ts**: `ThemeData` and its design tokens, the built-in theme
  presets (`DEFAULT_THEME` is Red Sigil), `BUILTIN_THEME_PRESETS`,
  `getBuiltinThemeById`, `fillThemeDefaults`, `shapeOf`. Lives in core so
  `Abject` can hold a theme without importing widget code.
- **dock-layout.ts**: `SIDEBAR_WIDTH` and `SIDEBAR_COMPACT_WIDTH`, shared by
  the Sidebar and WorkspaceManager so WorkspaceManager (which runs headless
  too) does not import the Sidebar.

## Writing an Abject

```typescript
import { Abject } from '../core/abject.js';
import { AbjectId, AbjectMessage, InterfaceId } from '../core/types.js';
import { require as contractRequire, invariant } from '../core/contracts.js';

export const GREETER_ID = 'abjects:greeter' as AbjectId;

export class Greeter extends Abject {
  private greetings = 0;

  constructor() {
    super({
      manifest: {
        name: 'Greeter',
        description: 'Greets people by name.',
        version: '1.0.0',
        interface: {
          id: 'abjects:greeter' as InterfaceId,
          name: 'Greeter',
          description: 'Greetings',
          methods: [{
            name: 'greet',
            description: 'Return a greeting',
            parameters: [{ name: 'name', type: { kind: 'primitive', primitive: 'string' }, description: 'Who to greet' }],
            returns: { kind: 'primitive', primitive: 'string' },
          }],
        },
        tags: ['system'],
      },
    });
    this.on('greet', (msg: AbjectMessage) => {
      const { name } = msg.payload as { name: string };
      contractRequire(typeof name === 'string' && name.length > 0, 'name required');
      this.greetings++;
      this.checkInvariants();
      return `Hello, ${name}`;               // becomes the reply
    });
  }

  protected override checkInvariants(): void {
    super.checkInvariants();
    invariant(this.greetings >= 0, 'greetings must be non-negative');
  }
}
```

Async setup (discovering dependencies with `discoverDep()` or `requireDep()`)
goes in `protected override async onInit()`, cleanup in `onStop()`. Another
object calls it with
`await this.request<string>(request(this.id, greeterId, 'greet', { name: 'Ada' }))`
(`request` from `message.ts`).
To make it a running system or workspace object, register its constructor and
spawn it as described in the root `CLAUDE.md` (bootstrap in `server/boot.ts`,
worker tables in `workers/core-constructors.ts`).

## Adding to core

- Put something here only when several modules must agree on it, or when it
  must be importable from places that cannot pull in objects (the browser
  client, the CLI, worker entry points).
- Keep it workspace-agnostic and display-free. Headless bundles are checked
  for UI modules (`scripts/headless-bundle-check.mjs`), so shared numbers or
  data a UI object also needs belong in a plain module here (as
  `dock-layout.ts` does), not behind an import of the UI object.
- New behavior every Abject needs (a discover-then-send helper, say) goes on
  `Abject` as a protected method; facts about the environment (display,
  edition) come from an owning object by message, not from a base-class
  helper.
- Export it from `src/index.ts` if it is public API.

## Gotchas

- **Handlers run concurrently.** The processing loop calls each handler and
  does not await it, so two async handlers on one object interleave at every
  `await`. Guard read-modify-write state with `withKeyedLock()`.
- **`request()` takes a message, not arguments:**
  `this.request(request(this.id, to, 'method', payload), timeoutMs)`.
- **Timeouts are stall timers.** Long work stays alive by sending `progress`
  events; a deferred handler keeps the caller reachable for progress until
  `sendDeferredReply()` runs.
- **Built-in handlers overwrite yours.** `init()` registers `describe`,
  `ask`, `addDependent`, `removeDependent`, `getRegistry` and
  `getResultContract` after your constructor; customize `ask` through
  `askPrompt()`, `askTier()` or `handleAsk()`.
- **`require` shadows Node's `require`.** Many files import it renamed:
  `import { require as contractRequire } from './contracts.js'`.
- **`changed()` sends two events per dependent.** Handle either `changed` or
  the per-aspect event, never both.
- **Use managed timers.** A raw `setTimeout` that calls `send()` after
  `stop()` throws from a timer callback with no caller to catch it; use
  `setTimer()` / `setRecurringTimer()`.
- **Sequence numbers are module state** in `message.ts`; call
  `resetSequence()` in tests that reuse sender ids.
- Imports always use the `.js` extension.

## Related

- [../runtime/README.md](../runtime/README.md): MessageBus, Mailbox, workers, Supervisor
- [../protocol/README.md](../protocol/README.md): Negotiator and HealthMonitor
- [../objects/README.md](../objects/README.md): the system objects built on `Abject`
- [../sandbox/README.md](../sandbox/README.md): WASM and script packages
- [../../docs/WASM_ABI.md](../../docs/WASM_ABI.md), [../../docs/PACKAGES.md](../../docs/PACKAGES.md)
