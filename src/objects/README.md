# src/objects/ - System, Workspace and Agent Objects

Most of the system's Abjects live here: the global system objects (Registry,
Factory, LLM, settings, permissions, the dialog broker), the objects every
workspace gets (its registry, store, goal and job machinery, agents, chat), the
desktop's windows, and the peer, package and web-gateway layers. Each file holds
one Abject class with its manifest, handlers and well-known id, or a small
helper module those classes share. Capability objects (Storage, HttpClient,
ShellExecutor and the rest) are in [capabilities/](capabilities/README.md); the
widget toolkit is in [widgets/](widgets/README.md).

## Architecture

### Editions, threads and scope

One bootstrap serves two editions. `server/boot.ts` registers and spawns the
core objects that run on any instance; `server/ui-layer.ts` adds the display:
the display server (`BackendUI` in `server/backend-ui.ts`, registered as
`UIServer`), WindowManager, WidgetManager, GlobalSettings and every window. The
desktop edition (`server/index.ts`) uses both. The headless edition
(`server/headless.ts`) never imports `ui-layer.ts`, so its registry has no
WidgetManager, UIServer or windows; a person reaches it through the terminal
gateway (`CliServer`, `server/cli-server.ts`). Every non-UI object here must
work when the display objects are absent.

Where an object runs:

- **Pool worker**: every constructor marked worker-eligible (the `workerEligible`
  lists in `server/boot.ts` and `server/ui-layer.ts`), and every ScriptableAbject,
  WasmAbject and Organism. The pool defaults to one worker per core less one,
  at most 8 (`ABJECTS_WORKER_COUNT`; `0` puts everything on the main thread).
- **Main thread**: Registry and Factory (created by `Runtime`), objects that
  hold this process's sockets or state (AuthGate, CliServer, WebGateway,
  HeapMonitor, InstanceInfo), objects that must outlive a worker (Supervisor,
  WorkerRecovery), PeerRouter (a synchronous bus interceptor), and any
  constructor left out of `workerEligible`.
- **Dedicated P2P worker**: Identity, PeerRegistry, RemoteRegistry,
  SignalingRelay, PeerDiscovery and, on a desktop, RemoteUIAccess. With
  `ABJECTS_DEDICATED_WORKERS=0` they run on the main thread.
- **Dedicated UI worker**: the display server (desktop only).

Scope:

- **Global**: one per instance, spawned at boot, most of them under the
  Supervisor and with typeId `{peerId}/system/{Name}`.
- **Workspace**: one per workspace, spawned by WorkspaceManager from the
  workspace's profile, typeId `{peerId}/{workspaceId}/{Name}`.
- **On demand**: spawned by another object when needed (a Chat per
  conversation, its ChatWindow, an MCPBridge per enabled MCP server, user
  objects).

### Spawning an object

Every object comes from a `spawn` request to the Factory (`factory.ts`) carrying
a manifest. The Factory picks the body:

- a wasm source ref (`wasm:sha256:...`) spawns a WasmAbject;
- a registered constructor for the manifest name spawns that class (an
  installed package that `replaces` a built-in takes over its name);
- `source` tagged `organism` spawns an Organism, and any other `source` spawns a
  ScriptableAbject.

When the pool is on and the constructor is worker-eligible, the Factory mints
the id on the main thread and the WorkerPool constructs the object in a worker
from that worker's own constructor table (`workers/core-constructors.ts`, plus
`workers/ui-constructors.ts` on a desktop). Otherwise the object is built in
process. Either way the Factory registers it, with its typeId, in the registry
named by `registryHint` (a workspace's WorkspaceRegistry) or in the global
Registry. A constructor's key is the name used to spawn it, and the object
registers under its own manifest name: `LLMObject` registers as `LLM`.

Objects find each other through their registry: `discoverDep(name)` and
`requireDep(name)` on Abject. A WorkspaceRegistry answers from its own objects
and falls back to the global Registry on a miss, so a workspace object reaches
its workspace's services and the global ones by the same call. The
`discover` message returns full registrations by default. With `idsOnly: true`
it returns `{ id }` entries in the same order, after applying the same filters,
fallback and caller visibility checks. A query still needs a name, interface
or tags.

### Building a workspace

WorkspaceManager (global) owns the workspace list. The bootstrap sends it
`boot` once it is spawned, and `createWorkspace` makes new ones. For each
workspace it:

1. spawns a WorkspaceRegistry, registered in itself as `Registry`, with the
   global Registry registered in it as `SystemRegistry` and set as its fallback;
2. spawns the workspace's Storage and FileSystem (capabilities, spawned
   explicitly);
3. spawns the profile's objects in dependency order, then the workspace-scope
   packages that join the profile, each with `registryHint` set to the new
   registry;
4. asks AbjectStore to `restoreAll`, which brings back the workspace's user
   objects.

A profile (`workspace-profiles.ts`, [docs/WORKSPACE_PROFILES.md](../../docs/WORKSPACE_PROFILES.md))
names a workspace's objects. `default` is `INFRA_OBJECTS` plus `UI_OBJECTS`;
`service` is AbjectStore, SharedState, Console, CollectionStore and WebExposure;
more can be defined in `$ABJECTS_DATA_DIR/profiles.json`. INFRA objects run
whenever the workspace is up, shown or not. UI objects wait until the workspace
is first shown, and are skipped when InstanceInfo reports no display.
`WORKSPACE_OBJECT_REQUIRES` lists what each object needs at init; a profile
missing a requirement is refused.

An object learns its workspace by asking the registry it was spawned into:
`getWorkspaceId` on WorkspaceRegistry (AbjectStore, ChatManager, Chat and
WebExposure do this), so the answer depends on nothing that draws.
WorkspaceManager's `getWorkspaceForObject` answers the same question for any
object id.

### How agents get work

An agent is an Abject that registers with its workspace's AgentAbject
(`registerAgent`) and answers `agentObserve` and `agentAct`. AgentAbject runs
the observe-think-act loop, the LLM conversation and a task queue per agent.
Each running task has its own FIFO queue for `submit_job`, so one slow tool
call leaves the agent's other running tasks free to proceed.
Chat, ScrumMaster, ObjectCreator, ObjectAgent, WebAgent, SkillAgent,
ExternalCreator, AgentCreator and TaskReviewer all register this way.

A request becomes work like this:

1. Chat turns what the person asks into a goal (`GoalManager.createGoal`).
2. ScrumMaster hears `goalCreated` and runs a scrum as a task of its own:
   `review_scrum` loads the goal, `poll_team` sends `ask` to the registered
   agents (from `AgentAbject.listAgents`) to learn who can do what, `add_task`
   stages tasks assigned to agents, and `dispatch_scrum` commits the round. A
   one-step goal can go straight to one agent with `quick_dispatch`.
3. Committing adds each task to GoalManager, which keeps it as a tuple in
   TupleSpace (namespaced per top-level goal, synced to peers through
   SharedState). ScrumMaster pushes each task whose dependencies are done to
   its agent with `AgentAbject.enqueueTask`; dependents are enqueued as their
   upstream tasks finish.
4. AgentAbject reports each result to GoalManager (`completeTask` /
   `failTask`). When every task in the round is terminal, GoalManager emits
   `goalReadyForCompletion` and ScrumMaster runs the next scrum: `complete_goal`,
   more tasks, or `fail_goal`.
5. TaskReviewer reviews the finished goal afterwards and writes what was
   learned to the KnowledgeBase. GoalObserver fails a goal that has made no
   progress for 30 minutes.

The KnowledgeBase is the workspace's world model, and the loop that keeps it
honest runs through these objects. Every action an agent takes states what it
expects (`expect`) and may cite the entries and patterns it rests on
(`basis`, `patterns`); AgentAbject records the prediction beside what happened
(`recordObservation`). TaskReviewer judges each prediction, blames the belief
that failed (`prior`, `entry`, `pattern`, `link`, `world`, or `runtime` when
the system itself ended the task) and journals corrections as learning
decisions in GoalManager, which the KnowledgeBase applies with receipts.
GoalManager stores cited records once by hash (`evidence:<sha256>`, see
`src/core/evidence.ts`) and sweeps the ones nothing cites; TaskReviewer
settles what needs no model (a pattern verdict with no recorded use becomes
an `observe_pattern` observation, one about an entry that is not a pattern
becomes that entry's confirmation, dispute or no change, a spent repair is
abandoned with its reason) before the queue picks work. Patterns grow from
recurrence: the KnowledgeBase counts the distinct goals behind each entry's
receipts, and when a review confirms or revises knowledge that earlier goals
met too, its one correction offers it for the pattern language, written as
the general problem the instances share. `getLearningFunnel` reports how much of
the loop reaches the world model; KnowledgeBrowser shows it. Each action counts
once there (its `:prediction` record, which holds the citations, merged with the
observation of its result), and citing is measured over `withRelated`: actions
that had related knowledge in view (they cited, declared a pattern, or the
runtime found `basisCandidates`).

Surprise is measured, not only noticed (`src/core/surprise.ts`). Each
prediction carries a `confidence` (`sure`, `likely`, `guess`) and a context
(agent, action, target, method); GoalManager keeps weekly stats and the
learning curve (surprise per context by how often it has been seen,
`getLearningCurve`, Storage key `goals:learning-stats`) so archiving never
erases them. Shown knowledge is labelled `K1`, `P1` so citing is cheap; the
per-step reminder at the end of the newest message names the labelled entries
and patterns in view (profile facts left out) and how to cite them, since a
model that skips optional fields cites far more with the labels in front of it.
An
uncited prediction records the shown entries that could have misled it
(`basisCandidates`), so a miss can still be blamed on a belief
(`reviewer.blame`; `unassigned` when no one can tell). Every judged
prediction that rested on an entry becomes an `observe_entry` count on that
entry, and the KnowledgeBase turns the counts into a confidence and an
uncertainty.

The person is the most important source of surprise. ScrumMaster states each
goal's assumptions about what the person wants and about the world
(`state_assumptions`, kept by GoalManager), asks about the low-probability ones
in one question with its guess as the default (`QUESTION_BUDGET`: one at the
start, one more while the goal runs), judges the answer (`goal.assumption`),
stages read-only check steps for uncertain claims about the world (`add_task`
`check: true`, enforced by AgentAbject, JobManager and PermissionBroker), and
names the assumptions it acted on without asking under the result. A note that
redirects a running goal, and the person's first reply after a result
(classified by Chat, `chat.reaction`), are recorded as reactions
(`recordReaction`); a correction, redirect or unhappy reply puts the goal back
in front of TaskReviewer, ahead of routine work, even when it was archived.
Nothing runs outside a goal the person started.

A conversation can be private (`src/core/privacy.ts`), chosen when it is
created (ChatBrowser "+ Private chat", CommandPalette, `/private` in the
terminal). Only its Chat, that Chat's window, ChatManager, the person's views
(ChatBrowser, the terminal) and, for each goal it starts, the goal's crew can
read it. Its transcript lives under `private:` Storage keys; its goals live in
memory only, in a private SharedState namespace and task queue, run on
built-in agents only, and are deleted once their outcome reaches the Chat
(GoalManager `privateGoalOutcome`, then `forgetPrivateGoal` to every runtime
that held a piece of it). Nothing in it is learned: no knowledge writes,
reviews or learning statistics, knowledge read with `track: false`, and LLM
calls marked private so the ledger keeps cost but no text. Logs and notices
show `[private]` in place of its text, its window is refused to screenshots,
and a private Chat is never offered to peers.
Every job's calls arrive from JobManager, whoever wrote the job, so no
privacy gate admits JobManager by name: a job reads a private goal, task or
conversation only when JobManager's invocation context
(`getInvocationContext`) shows AgentAbject submitted it for that private
task.

The ask protocol underlies all of it. Every Abject answers `describe` (its
manifest) and `ask` (a plain-language question, answered by the LLM from the
object's manifest and the guidance it adds), and the Registry's `ask` answers
"which object can do X" from its catalog. That is how agents, ScrumMaster and
ObjectCreator learn what an object or a teammate can do.

### How a question reaches the person

DialogBroker (`dialog-broker.ts`, global) owns every question to a person. An
asker sends `askPerson` with a kind (`confirm`, `prompt` or `options`). The
broker holds the call open with a deferred reply and a heartbeat, so the asker
waits as long as the person takes, and the first surface to answer decides:

- **Presenters** draw dialogs of the kinds they registered for on a desktop,
  one at a time: WidgetManager for `confirm` and `prompt` (it builds a
  ModalDialog), and GlobalSettings for `options` (the permission questions).
  The broker sends them `presentDialog` and `dismissDialog`.
- **Responders** are remote surfaces; CliServer is the one. They get
  `dialogOpened` and `dialogClosed`, can `listOpen`, and can `respond` to any
  open dialog.

The bootstrap registers both (`registerPresenter`, `registerResponder`) and
sends `seal` before WorkspaceManager spawns, so no user object can register
itself and answer its own question. Only the asker can `cancel` its dialog, by
dialog id or by the id of its `askPerson` request. On
a headless instance there are no presenters, and a question waits for a
terminal. Abjects ask through `this.confirm()` and `this.prompt()` on the
Abject base class, which fail closed: no broker, a refusal or a withdrawn
question returns `false` (confirm) or `null` (prompt). Both take an optional
`signal`; aborting it withdraws the question, for when the answer arrived
another way (OAuthHelper's paste-the-address dialog closes when the browser
reports back on its own).

### How permissions are decided

PermissionBroker (`permission-broker.ts`, global) decides what the host
capabilities may do. At start it claims the permissions authority on
ShellExecutor, HostFileSystem, HttpClient and StreamClient (first caller wins);
ShellExecutor, HostFileSystem and StreamClient send it `requestPermission`. It
decides in this order:

1. standing rules, protected paths and remembered deny decisions;
2. the external project's autonomy (`ask`, `read`, `edit` or `full`, held by
   ExternalProjectRegistry; an untrusted project counts as `ask`), capped by
   the calling workspace's access mode: `local` keeps it, `shared` caps it at
   `edit`, `public` at `ask`, and an object exposed to remote peers gets `ask`;
3. the prompt mode, a global setting (SettingsManager section `permissions`):
   `ask` (the default) puts the question to the person; `allow` allows it once
   without asking, without the host's credentials, and still asks about a
   dangerous or unreadable command; `deny` refuses without asking.

Outward actions have their own path. WebBrowser asks (type `web_action`,
scope the site's origin) before a click, key or page-script call that submits
a form or activates a button, and an MCPBridge asks (type `mcp_tool`, scope
`server/tool`) before a tool its server annotates `destructiveHint: true`.
Only those two built-in owners may ask, each on behalf of the object that
wanted the action. No autonomy level approves one and `allow` mode still asks;
a deny rule or `deny` mode refuses; a remembered answer ("Always allow
WebAgent on https://example.com", an exact rule keyed `web_action:<origin>` or
`mcp_tool:<server>/<tool>` for that caller) lets one through, except in a
public workspace or for an object exposed to remote peers, where every one
goes to the person. A refusal reaches the agent as a failure naming who
declined (`refusalMessage` in `src/core/permission-outcome.ts`).

A shell question first asks LLM (fast tier, the redacted command plus what
command-analysis found, at most 20 s) to explain the command in everyday
words, and sends that as the dialog's `summary`. The desktop dialog and the
terminal show it before the command, marked as written by AI; the command and
the analysis lines stay under it. The explanation decides nothing, and no
model, an error or a slow answer opens the question without one. Explanations
are cached per command and working directory (64 kept).

A question goes to DialogBroker as an `options` dialog and waits indefinitely:
the broker's heartbeat keeps the request alive, and the 30-minute timer fires
only if the broker itself is gone. Concurrent questions are all open at once (a
terminal can list and answer any of them; the desktop shows them one at a
time). Autonomy approvals are budgeted at 200 per caller; the next request
takes the asking path (and its prompt mode), which resets the count.
Rule changes (`addRule`, `updateRule`, `removeRule`) need the person's approval
through a dialog in every mode (refused outright in `deny`), and an update or
removal is refused if the rule changed while the question was open.
`takeTheWheel` puts every project back to `ask` and drops session grants and
allow rules; deny rules stay.

### Permission modes and grants

A permission mode says how far an agent's tool calls go without asking (see
`src/core/permission-modes.ts`). Modes travel as grants, which PermissionBroker
alone owns (`grant-store.ts`, persisted beside its rules; task grants are not
persisted):

- **Root.** ChatManager claims its workspace's root grant (`claimRootGrant`):
  Auto, with ceiling Auto, unless Settings → Grants changed it
  (`grantMode`, GlobalSettings and CliServer only). The root's mode is the
  default a new chat starts at; its ceiling is what bounds every chat. Auto
  reaches as far as each project's own autonomy level, so a new chat behaves
  as the broker did before modes: trusted projects run at their level,
  everything else asks.
- **Chat.** ChatManager derives one grant per conversation, rebound by
  conversation id when the chat respawns. A fork derives from the source
  chat's grant (Chat `deriveForkGrant`), or from the root when the source is
  not running or holds none.
- **Task.** Chat derives a grant for each turn task (revoked after the turn)
  and for each goal it creates (held by GoalManager, which derives one per
  dispatched task for the agent that runs it, and revokes the goal's when
  the goal completes, fails or is stopped; after a restart GoalManager takes
  its workspace's goal grants back with `claimGoalGrants`). These grants
  *inherit*: they follow the chat's mode live, so switching the chat to Auto
  mid-goal moves the running work too, until a task lowers its own. The grant id rides
  `AgentAbject.startTask` and the job's invocation context in JobManager, so
  `capabilityCaller` finds it and capabilities send it with
  `requestPermission`. A task's grant is dropped when the task ends.

Only a grant's holder may derive from it, and a child is never wider than its
parent (mode, ceiling, covered types, folders, pass-on depth, `maySetMode`,
expiry, workspace). `setMode` raises a grant up to its ceiling when it
`maySetMode`; a task grant may only lower. The effective mode is the meet of
the chain below the root, bounded by the root's ceiling, so lowering or
revoking a chat (or lowering the workspace ceiling) narrows everything under
it, while changing the workspace default only affects chats created after.
Other methods: `deriveGrant`, `getMyGrant`,
`describeGrant`, `listGrants`, `revokeGrant` (the grant and everything under
it); every change emits `grantsChanged`.

When a request presents a grant, the grant's reach caps the effective level,
Plan mode denies every write (a filesystem write or a command that is not a
read) before any rule, and the grant's `beyond` takes the place of the
prompt mode (deny or allow without asking, or ask the person); rules, protected
paths and the other floors still apply, and a revoked or expired grant denies.
An Unattended grant never asks, even about a request type it does not cover
(a web action, say): that request is denied instead.
Decision records and receipts carry the basis (`grant` or `person`) and the
grant chain. A question asked under a grant adds *Authorized by* (the chain
with each mode) and *Effective mode*, and a *This chat's grant* group:

- **Switch this chat to Unattended** (a live chat grant is in the chain):
  switches the chat's grant to Unattended so no further permission dialogs
  appear for this chat, still held to its ceiling, and allows this request.
  If the broker refuses, the request is allowed once and a *Chat mode not
  changed* notice tells the person why.
- **Deny and stop this task** (the caller holds a task grant): revokes that
  grant and everything under it, denies, then stops the work: the whole goal
  through GoalManager `stopGoal` for a goal task, otherwise AgentAbject
  `cancelTask`. If neither stops it, a *Task not stopped* notice says so.

Where the person sees it:

- **The chat's mode picker** (ChatWindow): a pill first in the composer row
  shows the chat's effective mode (*Ask every time* with no grant). Clicking
  opens *Mode for this chat* above the message box, listing the presets with
  the current one marked. Modes past the ceiling (Full access, unless the
  person allowed it in Settings → Grants) are disabled with the reason, as is
  every mode when the grant may not change its own. A
  note names the grant's source and ceiling and says when the workspace caps
  it. A choice goes through Chat `setMode` to the broker, where the chat's own
  window counts as the person. The pill follows the broker's `grantsChanged`,
  so a change from the approval dialog or the terminal shows at once. The terminal's `/mode` does the same
  ([../../cli/README.md](../../cli/README.md)).
- **Settings → Grants** (GlobalSettings): one row per workspace root grant to
  edit its default mode, ceiling (reach and beyond), how many levels it may
  pass the grant on, what it covers (shell, directory, clipboard, terminal,
  outward) and whether it may change its own mode. Raising a ceiling's beyond
  to `allow` (which makes Full access possible) asks the person to confirm a
  warning first. Each change is sent as
  `grantMode` and read back from `listGrants`; folder limits are shown, not
  editable. An *Always enforced* card lists what no grant overrides.
- **Live grant chains**, on the same tab: every grant as a tree, root → chat
  → task, with stored, effective and ceiling modes and flags for grants
  limited by an ancestor or revoked. It rebuilds when the broker emits
  `grantsChanged` (or on Refresh), deferred while the tab is hidden or a menu
  is open.

SettingsManager owns the global settings (sections `ai`, `auth`, `filesystem`,
`shell`, `web`, `permissions`). It loads them from global Storage,
applies them (LLM `configure`, AuthGate `updateAuth`, permissions and the prompt
mode through PermissionBroker), validates and persists every change, and
emits `settingsChanged`. It follows the LLM object's `providersChanged`, so a
provider an abject registers after boot can be routed to at once (and a saved
route to one that is away is kept). GlobalSettings is its window. Writes are taken from
GlobalSettings, CliServer, and abjects in a local workspace this peer hosts;
only GlobalSettings reads secrets back. AuthGate (`server/auth-gate.ts`) owns
the login and sessions every socket checks.

## Files

Runs: **global**, **workspace** (`INFRA_OBJECTS`), **workspace UI**
(`UI_OBJECTS`, desktop only) or **on demand**, then where: **worker** (pool
worker), **main** (main thread) or **P2P** (dedicated P2P worker). **desktop**
marks an object that exists only in the desktop edition (every workspace UI
object does too). **module** is a plain module with no Abject. Global windows
sit with the objects they show; every per-workspace window is under
Per-workspace UI.

### Global system objects

| File | Object | Runs | Role |
|------|--------|------|------|
| `registry.ts` | Registry | global, main | Directory of objects by id, name, interface, capability, tags and typeId; `ask`, `findCapable`, `search` for discovery; filters what remote callers see. Also lists kept objects that sleep (`registerAsleep`, from AbjectStore): `search` returns them marked `asleep`, and `resolveType` or a local name lookup (`discover`, so `dep(name)`) wakes them through AbjectStore first |
| `factory.ts` | Factory | global, main | Spawns, kills, clones and respawns objects; picks constructor, ScriptableAbject, Organism or WasmAbject; places worker-eligible types in the pool. `clone` may start the copy with new `data` (more of the same thing). A `kill` that removes a kept object tells AbjectStore who asked (`for`), so the requester's undo brings it back. `describeBuilding` answers for an object whose init is still running (manifest name, built-in or not): objects ask for things during onInit, before any registry knows them, and `resolveCallerIdentity` asks here when the registry has no entry |
| `llm-object.ts` | LLM (class `LLMObject`) | global, worker | Provider-agnostic LLM service: `complete`, `stream`, tier routing, built-in and abject-backed providers, call ledger and spend, speech. `getContextBudget` answers a tier's (or a provider and model's) context window and the conversation budget that follows from it; agents ask it by message to size their conversations and what one step shows. `killRequest` (Kill in the monitor) ends a call's wait at once, before its first chunk too, with an error the caller does not retry or route elsewhere. `getDailySpend` gives today's spend by requester, kept across restarts in one small Storage record (`llm:daily-spend`; daily budgets read it). `markPrivate {goalId?|taskId?, active}` (built-in goal, agent, chat, planner and job objects): calls for that scope, or with payload `private: true`, are metered but keep no text, goal or task id in the ledger and skip cache keepalive |
| `proxy-generator.ts` | ProxyGenerator | global, worker | LLM-generated protocol-translation proxies (JavaScript handler maps spawned as ScriptableAbjects) for the Negotiator |
| `object-catalog.ts` | ObjectCatalog | global, worker | Cached snapshot of every registry source (system, local and remote workspaces), refreshed on timers, for browsers and agents |
| `cassette-recorder.ts` | CassetteRecorder | global, worker | Records HttpClient exchanges and ScriptableAbject handler invocations per caller typeId as replayable evidence |
| `instance-info.ts` | InstanceInfo | global, main | Version, readiness, uptime, platform, edition and `display` for abjects; the same report backs `GET /healthz` |
| `heap-monitor.ts` | HeapMonitor | global, main | Watches every isolate's heap (pool, UI and P2P workers report samples) and logs regime changes; in the desktop app also the sum of all isolates against the heap cage they share, naming each thread's share when it climbs. Restarts a user abject whose sandbox holds more than a quarter of its thread's ceiling (or the largest on a thread or cage gone critical) with its data kept, and stops one that needs it again within ten minutes, its saved copy kept; built-in objects are never restarted |
| `worker-recovery.ts` | WorkerRecovery | global, main | Told when a pool worker dies; has WorkspaceManager, SkillRegistry and the Supervisor rebuild what it hosted |
| `app-updater.ts` | AppUpdater | global, desktop (packaged app), main | Downloads and installs app updates; GlobalSettings' Updates tab drives it |

### Workspaces and per-workspace infrastructure

| File | Object | Runs | Role |
|------|--------|------|------|
| `workspace-manager.ts` | WorkspaceManager | global, worker | Workspace lifecycle (create with a profile, delete, switch, access mode, exposure, invite links, joined mirrors); spawns each workspace's objects. Name, description and tag edits are undoable per caller (in memory; one Save is one step); access, sharing and delete stay final. Children whose manifest says `sharing: 'user-local'` (a private Chat) are never exposed to peers, curated or not |
| `workspace-profiles.ts` | (module) | module | `INFRA_OBJECTS`, `UI_OBJECTS`, `WORKSPACE_OBJECT_REQUIRES`, the `default` and `service` profiles, `profiles.json` loading |
| `workspace-registry.ts` | WorkspaceRegistry | workspace (spawned first), worker | The workspace's Registry: chains to the global one on a miss, `listLocal` for what the workspace owns, `getWorkspaceId`, remote entries and sharing policy |
| `abject-store.ts` | AbjectStore | workspace, worker | Keeps user objects (code and data) in folders with tags, and brings them back: those that load at `boot` start with the workspace, those that load when `needed` sleep until looked up, shown in a slot or held (`hold`/`release`), and sleep again when idle. `create`, `copy` (with new data), `place`, `list` by folder/tag, `listFolders`, `removeFolder`, previews (`savePreview`/`getPreview`, the last picture a slot drew), 10 prior source versions, script packages' data. Storage: a small index, one body per object, each source once by hash (the old single-array layout moves over on first boot). A save with the same source and manifest writes only changed data, and nothing when the data is unchanged too. Undo (`src/core/undo.ts`): `remove` and `removeFolder` set the object aside (record, data, preview; sources kept) for the session and three days, capped at 200 objects / 64 MB; `undo` from whoever removed it brings it back, running again if it ran or loads at boot. `place`, `copy` and a `save` given `undo: 'Label'` (a source change) are undoable too. One history per caller, on disk with the trash; `listRemoved` / `restoreRemoved` reach removed objects directly |
| `theme.ts` | Theme (class `ThemeAbject`) | workspace, worker | The workspace's UI theme and presets; broadcasts `themeChanged`. Set, reset, switch, register and remove a preset are undoable per caller (in memory); undo re-applies and broadcasts `themeChanged` like a set |
| `notification-center.ts` | NotificationCenter | workspace, worker | `notify` events with history; announces each one (terminals show them) and draws toasts where there is a desktop. `quiet: true` shows the toast only (undo's "Undid ..." toasts). Clearing the history is undoable |
| `job-manager.ts` | JobManager | workspace, worker | Runs submitted code jobs in FIFO queues, each in a `Sandbox` of its own, and broadcasts their progress. A stretch of job code may run 10 s without pausing; a job waiting on something that cannot arrive fails at once; `timeoutMs` (at most a day) stops a job that goes that long without progress (`submit_job` and Scheduler pass a day); a job's `call` waits up to a day, since jobs wait on other jobs. A job whose task is a read-only check step makes only calls that read (`isReadOperation`); AgentAbject's own loop jobs (`runtimeStep`, admitted from AgentAbject only) are exempt. A job for a private task (payload `private: true`, or AgentAbject `getTaskStatus` says so) is logged and broadcast without its text, listed only to its submitter, AgentAbject and GoalManager, marks its LLM calls private, and is dropped once delivered or at `forgetPrivateGoal` |
| `scheduler.ts` | Scheduler | workspace, worker | Time-based entries (`at T do X`) that submit jobs to JobManager; persisted. An entry whose job is still running is not fired again until it ends. Add, remove, enable and disable are undoable per caller (in memory, one entry per step, ids kept); firing times never block an undo and a fired one-shot stays gone |
| `trigger-manager.ts` | TriggerManager | workspace, worker | Declarative event rules (`when E on A, send Y to B`), addressed by registered name; persisted. Filters and payload templates are synchronous expressions, one `Sandbox` per rule, 250 ms each. Add, remove, enable and disable are undoable per caller (in memory); a removed rule comes back under its own id, a rule changed since refuses, firing stats never count |
| `collection-store.ts` | CollectionStore | workspace, worker | SQLite-backed collections (`<dataDir>/ws-<id>/collections.db`) with change events and read-only SQL. Writes given `undo: 'Label'` are journaled per caller (old rows kept, in memory); a labeled drop sets the table aside for the session and at least three days |

The KnowledgeBase in `INFRA_OBJECTS` is the C++/WASM package in `native/knowledge-base`; there is no TypeScript KnowledgeBase here. Storage, FileSystem, Console, SharedState, FileTransfer and MediaStream are capabilities.

### Agents and goal machinery

| File | Object | Runs | Role |
|------|--------|------|------|
| `agent-abject.ts` | AgentAbject | workspace, worker | Agent runtime: registration, observe-think-act loop, per-agent task queues (`enqueueTask`, `startTask`), delegation, task status and cancellation (a `reason` names a runtime fault). Trims each task's conversation to the budget LLM's `getContextBudget` gives for the model it thinks on, and sizes what one step shows (a `submit_job` result, an observation, a `read_chunk`, grep output, the size at which a result becomes a payload handle, the transcript sent for review) as a share of that budget, never below the fixed floors. Sends task-tagged keep-alives to the delegating agent (streaming, each think, a running `submit_job`, a pending `ask_user`), so its inactivity watchdog never cancels working tasks. Runtime verbs every agent has: `remember` (a different claim under the title of established knowledge comes back as a competing claim), `recall` (with a `map` field it reads DocumentMap instead: a page, a search in one map or all (`*`), or a map's page list), `replan`, `submit_job`, `read_chunk`, `read_context`, and `ask_user` (asks the person through DialogBroker; a question they cancel comes back as declined, apart from one nobody answered) unless the agent declares its own. Arguments a model nests under the action's name (`{"action":"x","x":{...}}`) are read as the flat form. Knowledge recall searches the task text with the goal's own words and the caller's `recallQuery`; a `## Maps` block then points at up to three map pages sharing several words with the task (titles only). The user's notes on a goal reach its tasks: in the briefing at task start, and as a message at the next step when GoalManager forwards one mid-task (`goalNote`); the step reminder keeps them beside the task line. Each step's header (task line, notes, retained evidence) is restated, so an older step keeps only its step line and body, and an observation its agent marks `current` (only the state as of that step) keeps only the step line. Shown knowledge is labelled `K1`.., patterns `P1`.., with each entry's test record ("held 9 of 10", "untested"); citations by label map back to ids, and the per-step reminder names the labels in view with how to cite them. Predictions carry `confidence`, `contextKey` and, when uncited, `basisCandidates`. A task dispatched with `check: true` is a read-only check step: `getTaskStatus` reports `readOnly`, and the runtime refuses its actions that change things. Private tasks (`private: true`, inherited by delegated and asked work) run only on built-in agents and in memory only: no TaskSession checkpoint, no learning sends, knowledge read with `track: false`, LLM and decision calls marked private, content-free broadcasts, reads limited to the task's agent, caller, GoalManager, ScrumMaster and JobManager; `forgetPrivateGoal` from GoalManager drops them |
| `scrum-master.ts` | ScrumMaster | workspace, worker | Plans each goal as a sprint of scrums: review, poll the team, stage, dispatch, complete or fail; `quick_dispatch` for one-step goals. A task's planned `maxSteps` travels in its dispatch data (each agent clamps it with `src/core/step-budget.ts`); the final answer is written from result keys only (`src/core/scratchpad-keys.ts`), sized to the question. A note the user types mid-goal is triaged against the in-flight tasks and the agents doing them: one that changes the work, or makes it another agent's kind of work, replans now; one that fits waits for the next planning step, and one that redirects the goal is recorded as a reaction (`recordReaction`). States each goal's assumptions (`state_assumptions`, GoalManager `recordAssumptions`), asks the ones `needsAsking` picks in one question with the guess as default within `QUESTION_BUDGET` (`ask_user` past the budget is refused back to the planner), judges the reply (`goal.assumption`), stages at most `CHECK_TASKS_PER_GOAL` read-only check tasks (`add_task` `check: true`) and settles them (`resolve_assumption`), and ends the result with the assumptions it acted on without asking ("Assumed: ..."). A private goal (`private: true` on its record and events) is planned with built-in agents only, enqueues private tasks, reads knowledge with `track: false` and writes none, keeps its commit receipts in memory, and forgets everything at GoalManager's `forgetPrivateGoal` |
| `goal-manager.ts` | GoalManager | workspace, worker | The goal tree, tasks, results, budgets and scratchpad; emits `goalCreated` and `goalReadyForCompletion`; shares goals with peers through SharedState. Owns the learning journal and its evidence store (`evidence:<sha256>`: decisions cite records by reference, large observation results are stored by hash and `readGoalData` returns them whole, `getLearningEvidence` gives TaskReviewer whole records, maintenance sweeps unreferenced bodies). A swept goal's learning checkpoint (`goals:learning:<id>`) stays as its retained evidence (`getGoal`, `readGoalData`, follow-up context); the boot scan reads those one at a time and keeps only goals whose learning is unfinished, `getLearningStatus` (decisions and effects as separate units, lifetime totals) and `getLearningFunnel`. User notes on a running goal (`appendGoalNote`, from Chat only) go to ScrumMaster and to every task working on the goal or a goal under it. Progress lines may name their task (`taskId`, the tuple id) and step (`step`, `maxSteps`), and carry `say`, the step in everyday words; AgentAbject tags its own, and the goal card files the rest by agent. `requestClarification` may offer `choices` (two to four short answers, cleaned by `src/core/choices.ts`). Keeps the learning curve (`getLearningCurve`; Storage `goals:learning-stats`, survives archiving), a goal's assumptions (`goal/assumptions`; `recordAssumptions`, `updateAssumption` from ScrumMaster only, `getAssumptions`, `assumptionResolved`) and the person's reactions (`recordReaction` from Chat or ScrumMaster, `learning/reaction/<n>`); a negative reaction marks the goal for a reaction review (`goalReaction`, `pendingReactionReviews`), bringing a cold-archived goal back until it is reviewed. A goal created with `private: true` (or under one) lives in memory only, in a private SharedState namespace and task queue; only its circle (owner, ScrumMaster, AgentAbject, GoalObserver, JobManager, CliServer and its crew, added by `addTask` or `addCrew`) can read it, and events about it go only to circle members that subscribed. It is never learned from, archived or offered to peers. When it ends, its outcome goes to the owner (`privateGoalOutcome`, falling back to ChatManager `deliverPrivateOutcome`) and it is deleted (`forgetPrivateGoal`); `purgeConversationGoals` (ChatManager only) deletes a deleted conversation's goals |
| `tuple-space.ts` | TupleSpace | workspace, worker | Task tuples over SharedState (last writer wins), one namespace per top-level goal; a stale claim becomes reclaimable after 5 minutes. `ensureNamespace { private: true }` gives an owner-only namespace backed by a private SharedState namespace: not in the persisted index, its tuple events go to the owner directly, and `removeNamespace` drops its tuples |
| `goal-observer.ts` | GoalObserver | workspace, worker | Watchdog: sweeps goals every minute, fails one with no progress for 30 minutes. Watches private goals too (it is in their circle) with private decisions and redacted logs, and drops them at `forgetPrivateGoal` |
| `task-session.ts` | TaskSession | workspace, worker | Durable task sessions: checkpoint, resume, fork, reconcile, result delivery. Refuses to checkpoint a private task |
| `task-reviewer.ts` | TaskReviewer | workspace, worker | Reviews finished work into the KnowledgeBase, judges which knowledge helped, proposes skills, and writes the workspace's patterns. Shows each miss with the beliefs in its task's prompt (ids and sources) so it can be blamed on an entry or pattern; attributes runtime faults to `runtime` and tells the person (NotificationCenter) instead of learning from them; settles stuck learning effects without a model before draining actionable ones. Reviews a goal again, ahead of routine work, when the person reacts to it (GoalManager `goalReaction`, recovered at start from `pendingReactionReviews`, acked with `reaction: true`); the dossier opens with the person's reactions and the goal's assumptions. Keeps whole expectations (fewer episodes rather than clipped ones), orders misses by surprise (a sure miss makes the review a priority), reads whole results with `read_evidence { ref }`, settles a prediction when the automated judge and the agent's own reading agree (`origin: 'agreement'`), blames each miss on a belief (`reviewer.blame`, else `unassigned`), and records `observe_entry` counts on the entries predictions and assumptions rested on. The dossier also offers open competing claims (an agent's different claim kept beside established knowledge) for reconciliation and the entries bearing on the work that are relied on most and tested least (KnowledgeBase `recall` with `order: 'uncertain'`, read untracked); the Curate listing carries both too. `flag_map_page` reports a DocumentMap page that misled the work. Model work (reviews, repairs) runs on the daily learning budget from Settings, measured with LLM `getDailySpend` across workspaces: the last quarter waits for reviews judged valuable, repairs use at most a quarter and start at most every 2 minutes, 100 tasks a day is a backstop for unpriced models, and the day's count survives restarts (`task-reviewer:daily`). Skips everything marked `private: true` |
| `agent-evaluation.ts` | AgentEvaluation | workspace, worker | Evaluation runs of an agent (driver) checked by an independent verifier, with durable reports |
| `agent-creator.ts` | AgentCreator | workspace, worker | Advisory agent for designing agents, schedules and watchers; answers through `ask` and declines tasks |
| `object-creator.ts` | ObjectCreator | workspace, worker | Creates and modifies Abjects through one ReAct loop whose primitive is `call(target, method, payload)`; `deploy_spawn` places the new object (`folder`, `tags`, `loading`), and its guide covers copies with new data and objects shown inline (answering `render` for a slot). Source changes go through three verbs: `draft_source` (a whole new source), `edit_source` (a change-set of name-addressed `replace`/`add`/`remove` members and `{ oldText, newText }` text edits, all-or-nothing) and `draft_via_llm` (a large source written outside the JSON action); the retired `draft_diff` and `*_handler` verbs answer with the `edit_source` form. An `investigate` loop that deploys is held to the deployed-and-exercised gate like a modify |
| `object-agent.ts` | ObjectAgent | workspace, worker | Does tasks by discovering objects (Registry `ask`) and sending them `ask`, `describe` and calls |
| `cartographer.ts` | Cartographer | workspace, worker | Builds and repairs maps of documents (DocumentMap) when a goal the person started reaches it through the ask poll: lists and reads the sources (FileSystem for a Files folder, HostFileSystem for a host folder, under the usual permissions), writes one cited page per subject with `[[links]]` and an index, merges on a revision conflict instead of overwriting, and finishes with `lint` (unwritten links, orphans, stale and flagged pages, size against the sources). Listing a whole collection records its size with DocumentMap for the bloat check |
| `web-agent.ts` | WebAgent | workspace, worker | Browser agent over the WebBrowser capability: page observation, screenshots, real input. Its `listTasks` and `getTaskStatus` pass on no private task |
| `skill-agent.ts` | SkillAgent | workspace, worker | Does tasks with the enabled skills, using ShellExecutor, HttpClient, HostFileSystem, WebSearch and WebFetch; keeps the images an MCP tool returns in the workspace FileSystem (`/mcp/<server>/`) and writes an `![…](abject://…)` line where each one appeared, which a reply copies to show it |
| `external-creator.ts` | ExternalCreator | workspace, worker | On-disk authoring agent for registered external projects (read, write, edit, bash, grep, find, ls; the project's own checks). `add_project` registers a directory the user names (untrusted, as any agent-registered project) and starts work there. After the first step each observation ends with "Where things stand", read fresh that step: git HEAD and the staged, changed and untracked files, the files the task changed, and the last check or verify with its failing tests and whether anything changed since. A goal's first task picks up the handoff of the conversation's newest earlier goal when that goal did not finish and worked on the same project. In a trusted project the system prompt carries the project map (`project-map.ts`), the index page of the project's map in DocumentMap (a map an older build left in ExternalProjectRegistry is moved over on first use): written at task start when the project has none (the task waits for it, up to 150 s), rewritten in the background when the layout has drifted from it (checked at task start, and after a task that wrote files or ran a command that may have). Checkpoints are commits no ref points at, holding tracked changes and new files (within a count and size budget, files the task wrote first; tracked-only below `edit` autonomy), built in a scratch index so the tree, index and stash list are untouched; `git restore --source=<ref> --worktree -- .` puts the files back. Reads `private` from its task and marks its decisions private; private work writes no map |
| `external-project-registry.ts` | ExternalProjectRegistry | workspace, worker | Named host directories with their commands, trust and autonomy; adds roots to HostFileSystem's allowed paths. Only a trust authority (the user's windows, the CLI) replaces a project by name; an agent reusing a name is refused. Per-caller undo of add, edit and remove, kept in Storage for three days; a restored project comes back untrusted at `ask`; trust, autonomy, root and protected paths stay final. A project's map lives in DocumentMap (`project/<name>`); removing a project or moving its root sends `deleteMap`. `takeLegacyProjectMap` hands ExternalCreator, once, a map an older build kept under `external-projects:map:<name>` |
| `document-map.ts` | DocumentMap | workspace, worker | The workspace's maps: small wikis over collections of sources (a Files folder, a host folder, or a registered project), stored as markdown under `/maps/<kind>/<slug>/` in the workspace FileSystem (map.json, index.md, pages/, archive/; page format in `src/core/map-page.ts`) and editable in Files. Reads (`listMaps`, `getMap`, `readPage`, `search`, `explore`) are open; writes (`createMap`, `writePage`, `editSection`, `renamePage`, `archivePage`, `flagPage`, `setSourceStats`, `deleteMap`) take built-in callers only. A write to an existing page needs `expectedRevision` and answers a stale one with a conflict. Each cited source is fingerprinted (size and modification time, by `stat` to FileSystem or HostFileSystem) so `checkDrift` names stale pages; `lint` reports unwritten and broken links, orphans, uncited, flagged and Files-edited pages, and map size against the sources. The in-memory search index (MiniSearch) is rebuilt from the files and re-read when one changes. Makes no LLM calls; maps never sync between peers |

### Chat

| File | Object | Runs | Role |
|------|--------|------|------|
| `chat.ts` | Chat | on demand (ChatManager), worker | One conversation as data: routes requests into goals, keeps the transcript, emits `messageAdded`; draws nothing, and `show` returns false with no display. Cards: a ```card block in a reply, `card` in a goal result, or `postCard` (card data, or the typeId of any kept object that draws itself) puts a card under the message; a standard card is its own object (`standard-card.ts`) in the conversation's folder `chats/<id>`, asleep until shown, and the message keeps its typeId and plain text (what the model and the terminal read). Questions (its own `clarify`, a goal's `ask_user`) are saved with their `choices` and marked answered by the next reply (`messageAnswered`). The person's first message after a goal result (within a day, no goal running) is read as a reaction (site `chat.reaction`, riding on the `chat.route` call when there is one) and anything but neutral goes to GoalManager `recordReaction`; errors and pause notes are saved display-only (`media`), outside the model's context. The assistant's messages are signed `Abject`. An `![…](abject://…)` image in a reply goes to listeners as the image itself (a view cannot reach the FileSystem); the transcript keeps the reference. `clearHistory` and `setTitle` are undoable from one history per conversation; undo restores the cleared messages ahead of newer ones and redraws the window (`chatReloaded`). A Chat spawned with `private: true` is a private conversation: only its window, ChatManager and CliServer may subscribe or read and drive it; it saves to `private:` Storage keys (history, active goal, uploads), starts private turns and goals, learns nothing, keeps card content in the message instead of card objects, gives a private goal its attachments through the goal's data, takes private goal outcomes through `privateGoalOutcome`, and is marked `sharing: 'user-local'`. Every Chat's routing prompt, private or not, says another private conversation is read only in its own window (`PRIVATE_ELSEWHERE_CHAT_PROMPT`) |
| `acp-bridge.ts` | AcpBridge | system, main thread | The backend half of `abject acp` (Agent Client Protocol agent mode): an ACP session is a conversation (sessionId = conversationId). `newSession` makes an `[ACP]` conversation for an absolute `cwd` (kept in Storage under `acp:session:<id>`), `prompt` sends to its Chat and the turn's end arrives as `acpTurnEnded` with an ACP `stopReason` (`end_turn`, `cancelled`, or null for a failure) from Chat's `turnEnded`; assistant messages stream as `acpUpdate` chunks; `cancel` stops the goal; `loadSession` replays `getHistory`; `setMode` applies a permission preset; `listSessions`, `sessionForGoal`. Serves only CliServer, which exposes it as the `acp*` gateway ops. |
| `chat-turns.ts` | (TurnTracker, not an Abject) | used by Chat | When a conversation's turns end, and how: Chat emits `turnEnded` `{ conversationId, turnId, outcome: completed \| cancelled \| failed, text, error?, goalId?, userMessageId? }` once per turn, when its loop finishes, or, for a turn that handed off to a goal, when that goal ends (a stop the person or the ACP bridge asked for is `cancelled`). `ChatManager.newConversation({ origin: 'acp' })` marks the title with `ACP_TITLE_PREFIX` (`[ACP] `) so chats an outside agent harness made are easy to find. |
| `chat-window.ts` | ChatWindow | on demand (Chat `show`), desktop, worker | The desktop view of one Chat: the permission-mode pill and picker in the composer, bubbles (new ones rise in), the live activity (kept under the newest message; a running goal shows as one sentence of what it is doing, with its steps behind Show details and a link to the Goals window), a question's answers as buttons that send the answer, a message's card in a slot (a card's `say` action is sent as the person's words, `open` shows that object), the welcome (greeting and tiles), composer whose placeholder follows what typing does; sends what the person does back to Chat. Forwards Ctrl+Z to its Chat. A private Chat's window shows a lock and the privacy banner and is created `private: true` |
| `chat-manager.ts` | ChatManager | workspace, worker | The conversation roster and Chat lifecycle: `newConversation({ show })`, `openConversation` (no window, as a terminal does), `showConversation`; deleting a conversation removes its cards' folder. `listConversations` rows carry `working: true` while the conversation works, and `activityChanged` (naming none) says when that changes. Deleting a conversation sets it aside (roster row, transcript, goal marker on disk for the session and three days; its cards through AbjectStore); per-caller `undo` brings it back and the Chat respawns when opened. Renames are undoable in memory. A conversation created with `private: true` keeps its row in `private:chats:roster` and its history and goal marker under `private:` keys, and is listed and readable only by the person's views (ChatBrowser, CliServer, ChatWindow, CommandPalette; a Chat only its own); roster events show `PRIVATE_TITLE`. Deleting one purges its goals and keys, kept for undo in memory until restart; a fork of one is private and copies its attachments. `deliverPrivateOutcome` (GoalManager only) hands a private goal's outcome to its Chat. The private roster is never written until it has been read, so a failed read (tried again a few times) cannot erase it |

ChatBrowser, the roster window, is under Per-workspace UI.

### Settings, permissions and dialogs

| File | Object | Runs | Role |
|------|--------|------|------|
| `settings-manager.ts` | SettingsManager | global, worker | Owns the global settings: load, validate, persist, apply, `settingsChanged`; presets; admits writers. AI section includes `learningBudgetUsdPerDay` (default 3, about $90 to $100 a month; 0 turns learning model work off), shown in the AI tab and the `abject` command. Undo/redo per caller for the AI section's plain fields and saved presets, re-applied through `setSettings`; credentials and access sections are never undone. Providers: `listProviders` gives each one's state (connected, needsKey, unreachable, missing), looked up through the LLM object's `probeProvider`; `connectProvider` checks a key with its provider before saving it and, when no tier is set, routes every tier to that provider's recommended models. Removing a key moves the tiers that used it to a provider that still serves. No tier set at all is valid. `applyPreset` refuses a preset whose providers are not all connected unless `onlyReady`: then the ready part applies and the rest waits in `ai.pending` until its provider connects |
| `permission-broker.ts` | PermissionBroker | global, worker | Decides capability permissions by rules, project autonomy, workspace access mode, the caller's permission-mode grant and prompt mode; owns the grants (`grant-store.ts`, see Permission modes and grants); asks through DialogBroker. Denies, without asking, anything but reads for a task its AgentAbject reports `readOnly` (a check step); this only restricts |
| `dialog-broker.ts` | DialogBroker | global, worker | Holds every open question to a person; presenters and responders answer; sealed at boot. A confirm or prompt may carry a `card` ({ typeId, storeId, text }): shown in a slot on the desktop, as text in a terminal; only the dialog's own buttons answer. A prompt naming its `goalId` (an agent's `ask_user`, optionally with `choices`) is first offered (`offerQuestion`) to built-in Chats that called `watchQuestions`; the Chat following that goal shows it as a card and alone may answer it, and hears `questionClosed`. Unclaimed or released questions (`releaseQuestion`, `unwatchQuestions` when a Chat stops) go to the presenter window as before |
| `question-card.ts` | (data, not an Abject) | with Chat | Standard card data for an agent's question shown in a conversation: waiting, then Answered (with the answer), Declined or Closed |
| `global-settings.ts` | GlobalSettings | global, desktop, worker | The Settings window over SettingsManager (plus Grants, Skills, Packages, Updates tabs); presenter for permission dialogs; opens itself on first boot. Forwards Ctrl+Z to SettingsManager and repaints the AI tab |
| `ai-settings-pane.ts` | (part of GlobalSettings, not an Abject) | with GlobalSettings | The Settings window's AI tab: a status line (whether an AI is connected) and Undo over three sub-tabs. Providers: what each needs (key field, CLI found or not, local server answering or not). Models: presets with what they still need, then the model behind each tier. Advanced: the less-used rows. Opens on Providers until a tier is set, then on Models. No Save button: each control writes its one change through SettingsManager, and Undo takes the last back. Having no provider is a state it shows, with the way out, not an error |
| `modal-dialog.ts` | ModalDialog | on demand (WidgetManager), desktop, in WidgetManager's thread | Draws one confirm or prompt dialog for WidgetManager and reports the answer; a dialog's card sits in a slot above the buttons, and its taps never answer the dialog |

### Skills, MCP and credentials

| File | Object | Runs | Role |
|------|--------|------|------|
| `skill-registry.ts` | SkillRegistry | global, worker | SKILL.md skills in the data directory's `skills/`: scan, install, enable, config; spawns an MCPBridge per enabled MCP server. Enabling again replaces a failed bridge, and an enable waits while the person signs in to a remote server. `uninstallSkill` sets the folder aside in `skills-trash/` (session and three days); uninstall, enable and disable are undoable per caller; config changes stay final |
| `mcp-bridge.ts` | MCPBridge | on demand (SkillRegistry), worker | Owns one MCP server's transport (stdio for `mcp-command`, HTTP for `mcp-url`) and exposes its tools as methods (`callTool`, `listTools`, `readResource`); `callTool` returns text plus any images as data (`images`, each marked in the text), and names content it cannot pass on; a tool annotated `destructiveHint: true` asks PermissionBroker first and a refusal returns as an `isError` result. A remote server's 401 puts it in `signing_in` while OAuthHelper signs the person in; status changes go to SkillRegistry as `bridgeStatus` |
| `mcp-registry-client.ts` | MCPRegistryClient | global, worker | Read-only client for the official MCP registry, cached 24 hours |
| `clawhub-client.ts` | ClawHubClient | global, worker | Client for clawhub.ai skills; downloads bundles for SkillRegistry |
| `secrets-vault.ts` | SecretsVault | global, worker | Encrypted credentials for skills and MCP servers; values leave only through `bindEnv` and owner-gated `reveal` |
| `oauth-helper.ts` | OAuthHelper | global, worker | OAuth 2.0 + PKCE sign-ins: asks the person through DialogBroker, opens the sign-in page, takes the approval on a localhost callback or a pasted address; tokens go to SecretsVault. For MCP bridges it discovers the server's authorization server (RFC 9728/8414), registers a client (RFC 7591), binds tokens to the server (RFC 8707), refreshes them, and gives them only to that skill's built-in bridge for that address |
| `skill-browser.ts` | SkillBrowser | global, desktop, worker | Window for installed skills. Uninstall shows an undo toast; Ctrl+Z forwards to SkillRegistry |
| `catalog-browser.ts` | CatalogBrowser | global, desktop, worker | Window to browse and install MCP servers and ClawHub skills through SkillRegistry |

### Peer network and sharing

| File | Object | Runs | Role |
|------|--------|------|------|
| `identity.ts` | Identity (class `IdentityObject`) | global, P2P | ECDSA P-256 signing and ECDH P-256 key agreement; keys persisted via Storage |
| `peer-registry.ts` | PeerRegistry | global, P2P | Contacts, WebRTC connections via signaling, fixed signaling and peer admission, blocking, introductions. Never dials remote UI endpoints (phones, UI bridges) found on signaling |
| `peer-discovery.ts` | PeerDiscovery (class `PeerDiscoveryObject`) | global, P2P | Gossip discovery: peer exchange, find-peer floods, speculative mesh links |
| `signaling-relay.ts` | SignalingRelay (class `SignalingRelayObject`) | global, P2P | Relays SDP and ICE between peers over data channels when the signaling server is down |
| `remote-registry.ts` | RemoteRegistry | global, P2P | Finds objects on connected peers, with a 5-minute cache |
| `remote-ui-access.ts` | RemoteUIAccess | global, desktop, P2P | Pairs remote browsers (QR token) and attaches them to the display over encrypted WebRTC. Holds its signaling client while it retries, checks it every minute and rebuilds it after five minutes down; making a pairing starts listening if it is off; a newer offer from a phone supersedes an older one mid-answer. Only the built-in PeerNetwork window mints pairing tokens, turns remote access on or off, and revokes devices: a pairing token makes any browser a desktop client |
| `workspace-share-registry.ts` | WorkspaceShareRegistry | global, worker | Shared-workspace catalogs, multi-hop workspace discovery, join and leave, members |
| `peer-network.ts` | PeerNetwork | global, desktop, worker | Window for identity, signaling servers and contacts |
| `workspace-browser.ts` | WorkspaceBrowser | global, desktop, worker | Window to browse peers' discovered workspaces |
| `workspace-collaborator-inspector.ts` | WorkspaceCollaboratorInspector | global, desktop, worker | Window over joined and shared workspaces: members, presence, measured latency, catalog, shared goals |

### Packages and scripting

| File | Object | Runs | Role |
|------|--------|------|------|
| `packages.ts` | Packages | global, worker | Lists installed packages, edits `packages.json` (enable, directories, settings), serves `getSettings` and system-scope package data |
| `scriptable-abject.ts` | ScriptableAbject | on demand, worker | Abject whose behavior is a JavaScript handler map run in a `Sandbox` (`src/core/sandbox.ts`): messages, replies and `this.data` cross as copies, each handler or timer may run 1 s without pausing (past that the call fails and the object goes on), timers stop with the object or its source; emits `sourceUpdated`. The source may override `ask` and `describe` (method syntax, `super.ask(msg)` / `super.describe(msg)` for the system's own; describe always carries the real manifest); the other system handlers in `PROTECTED_HANDLERS` stay the system's and a member with their name never runs. `freeMemory` (HeapMonitor only) restarts it in a fresh sandbox with its data, or stops it with its saved copy kept. Undo of `this.data`: `saveData({ undo: 'Label' })` records the top-level keys changed since the last save as one step (same label within a second merges); the host's `undo` / `redo` put them back while they still hold what the step left, save, then call the source's `restored({ action, label })` (or show it again when showing). The source may define its own `undo` / `redo` / `getUndoState` and reach these with `super.undo(msg)` |
| `wasm-abject.ts` | WasmAbject | on demand, worker | Host side of [docs/WASM_ABI.md](../../docs/WASM_ABI.md): forwards messages to a WebAssembly module referenced by `wasm:sha256:` |
| `organism.ts` | Organism | on demand, worker | Composite Abject with its own internal registry; organelles (ScriptableAbjects) behind one interface |

### Web gateway

| File | Object | Runs | Role |
|------|--------|------|------|
| `web-gateway.ts` | WebGateway | global, main | The one inbound HTTP listener: routes, generated interfaces, OpenAPI, method calls, `http`-mode handlers, API tokens. Switched on, moved and given tokens only by its window, PeerNetwork and abjects in a local workspace; a workspace's routes come only from its own WebExposure |
| `web-exposure.ts` | WebExposure | workspace, main | The workspace's web whitelist (per abject access level and methods), pushed to WebGateway |
| `web-gateway-browser.ts` | WebGatewayBrowser | global, desktop, main | Window to turn the gateway on or off, see routes, manage tokens |

### Desktop shell and global windows

| File | Object | Runs | Role |
|------|--------|------|------|
| `widget-manager.ts` | WidgetManager | global, desktop, worker | Spawns windows and widgets (their tree lives in its worker) and decides who may change a window (its owner, its widgets, objects the owner granted with `grantWindowAccess`, built-in objects; `admitsToWindow`); window effects, widget types, Exposé; presenter for confirm and prompt. Undo routing: a window's `undoRequested` / `redoRequested` (a Ctrl+Z no widget took) becomes `undo` / `redo` to the window's owner when its manifest offers undo, and the result a quiet toast. A window created `private: true` shows `PRIVATE_TITLE` to everyone but its owner and the person's views, and is refused to screenshots (see widgets/README.md) |
| `window-manager.ts` | WindowManager | global, desktop, worker | Window policy: z-order, drag, resize; registers each workspace's Taskbar |
| `scene-library.ts` | SceneLibrary | global, desktop, worker | Named 3D material and look presets, pushed to UIServer |
| `sidebar.ts` | Sidebar | global, desktop, worker | The dock window and its three sections (System, Spaces, Abjects), and its compact (icon-only) mode (`toggleCompact`). Ctrl+Z in the dock forwards to the section providers that offer undo (the Taskbar's stars) |
| `global-toolbar.ts` | GlobalToolbar | global, desktop, worker | The dock's System section: Settings, PeerNetwork, abjects tagged `launcher`, and the dock's collapse toggle in its header |
| `workspace-switcher.ts` | WorkspaceSwitcher | global, desktop, worker | The dock's Spaces section; lives outside workspaces so a switch never hides it |
| `object-browser.ts` | ObjectBrowser | global, desktop, worker | Four-pane object explorer: scope, kinds, methods, detail with send-message. Deleting a kept object shows an undo toast and Ctrl+Z brings it back through its workspace's AbjectStore; killing anything AbjectStore does not keep stays final behind its confirm |
| `method-inspector.ts` | MethodInspector | global, desktop, worker | Opens on a window's `?` button: the owner's methods, detail and a send form |
| `process-explorer.ts` | ProcessExplorer | global, desktop, worker | Table of running objects with state, worker placement, stop and restart |
| `llm-monitor.ts` | LLMMonitor | global, desktop, worker | View of the LLM call ledger: active, history, stats, map |

### Per-workspace UI

| File | Object | Runs | Role |
|------|--------|------|------|
| `settings.ts` | Settings | workspace UI, worker | Workspace settings: General, Access, Web and Appearance tabs. Ctrl+Z forwards to AbjectStore (object deletes), WorkspaceManager (name, description, tags) and Theme, then rebuilds the open tab |
| `taskbar.ts` | Taskbar | workspace UI, worker | The dock's Abjects section: a fixed header and search field over a scrolling body of every row: the built-in launch rows, favorite user objects (starred, kept in the workspace's Storage), the rest, and minimized windows. Starring and unstarring are undoable through Storage's journal (`undo`/`redo`); Ctrl+Z in the dock reaches it through Sidebar |
| `command-palette.ts` | CommandPalette (class `CommandPaletteAbject`) | workspace UI, worker | Ctrl-K launcher over objects that have `show`. "New Private Chat" opens an empty private conversation |
| `window-switcher.ts` | WindowSwitcher (class `WindowSwitcherAbject`) | workspace UI, worker | Ctrl+backtick switcher over open windows |
| `app-explorer.ts` | AppExplorer | workspace UI, worker | Three-pane explorer of object kinds and instances, local or remote. The person's kept objects show their folder and tags (searchable), sleeping ones are listed as asleep, and the detail pane moves, retags, switches loading, copies (AbjectStore) and wakes them. Ctrl+Z undoes its last delete, move, tag, loading change or copy through AbjectStore (`forwardUndo`) |
| `abject-editor.ts` | AbjectEditor | workspace UI, worker | Source editor for ScriptableAbjects, with History from AbjectStore. Save passes an undo label to AbjectStore, so Ctrl+Z (past the editor's own typing) switches the object back to its previous source |
| `chat-browser.ts` | ChatBrowser | workspace UI, worker | Conversation roster window over ChatManager: the count, New chat and Private buttons, All / Working / Private tabs, and a flat list grouped by last activity (Today, Yesterday, This week, Earlier). Each row has a marker (green while working, a gold lock when private), its title on up to two lines, and its time and status. A click or Enter opens a chat, arrows only select; rename (a prompt) and delete show on the selected or hovered row, with F2 and Del. Delete shows an undo toast; Ctrl+Z forwards to ChatManager. Private rows are searched by title only, never renamed from here, and their toast never names them. Each chat's message text for search is re-read only when it has been active since |
| `pinboard.ts` | Pinboard | workspace UI, worker | Cards pinned to the desktop: `pin` copies a card (any kept object that draws itself) into the `desktop` folder and shows it in a window of its own; pins reopen with the workspace; closing one unpins it and removes the copy. Unpinning (closing a card) and moves/resizes at the pin windows are undoable (the card copy comes back by its trash id and reopens in place); pin/unpin requests have per-caller undo |
| `goal-browser.ts` | GoalBrowser | workspace UI, worker | The Goals window over GoalManager (`showGoal` opens it on one goal): a list (needs you, running, then finished goals by day; filters and search) beside the selected goal's card (its state, question, planner line, tasks with each running task's recent steps, result, notes, what was learned); Open the conversation and Run again for goals that came from a chat. Below 760 px wide it shows one pane at a time |
| `job-browser.ts` | JobBrowser | workspace UI, worker | Job status over JobManager. Private jobs are not listed |
| `agent-browser.ts` | AgentBrowser | workspace UI, worker | Agents, watchers (TriggerManager rules), sessions and a map. Ctrl+Z undoes an agent delete (restored and re-registered) or a rule change, forwarding to AbjectStore and TriggerManager; both deletes show an undo toast instead of a confirm |
| `knowledge-browser.ts` | KnowledgeBrowser | workspace UI, worker | Search and manage the KnowledgeBase, including the pattern map. The Maps tab shows DocumentMap's maps: every page (index first, badges for flagged and Files-edited pages), DocumentMap search, a page's body, sources, flags and link chips (unwritten links dimmed, a Linked-from row), the map's link graph in the same graph pane the patterns use, and for an index page a plain summary of `lint`; it follows DocumentMap's `pageChanged`/`mapsChanged` events. Forget (which archives) and Restore made in its window are undoable with the opposite `archive`; permanent delete stays final behind its confirm. The Learning tab shows the funnel and GoalManager's learning curve (a weekly table, surprise by repetition, the most-judged kinds of action); an entry's detail shows its test record |
| `scheduler-browser.ts` | SchedulerBrowser | workspace UI, worker | Schedules over Scheduler, with the 24-hour dial. Delete shows an undo toast instead of a confirm; Ctrl+Z forwards to Scheduler |
| `external-project-browser.ts` | ExternalProjectBrowser | workspace UI, worker | External projects: add, trust, autonomy, checks. Remove shows an undo toast instead of a confirm; Ctrl+Z forwards to the registry |
| `data-browser.ts` | DataBrowser | workspace UI, worker | CollectionStore collections and read-only SQL |
| `file-manager.ts` | FileManager | workspace UI, worker | Browse, upload and remove files in the workspace FileSystem. Delete and rename show an undo toast instead of a confirm; Ctrl+Z forwards to FileSystem |
| `file-viewer.ts` | FileViewer | workspace UI, worker | Preview of images and text from the workspace FileSystem |
| `web-browser-viewer.ts` | WebBrowserViewer | workspace UI, worker | Live view of WebBrowser pages, with human takeover (`requestControl`) |
| `peers-viewer.ts` | PeersViewer | workspace UI, worker | Peers in the active shared workspace |

### Utilities

| File | Role |
|------|------|
| `exposure-selectors.ts` | The one "may a remote caller see this object?" predicate, by name and typeId; shared by Registry and WorkspaceShareRegistry |
| `host-local-objects.ts` | Names of the host's own objects that a shared workspace never shares (WorkspaceManager, WorkspaceShareRegistry, AppExplorer) |
| `goal-tree.ts` | UI-free row model for goals, shared by GoalBrowser and ChatWindow: `buildGoalDetailRows` (one goal as a card; progress lines filed under their task as a step trail, the rest as the planner's line; older rounds folded), `buildGoalChatRows` (Chat's view: the latest `say` line as a headline, the steps behind a details toggle) and `buildGoalListRows` (the Goals list) |
| `standard-card.ts` | The standard card: a script source shipped with the system (each card is its own object made from it with its data, drawn in a slot), `cleanCardData` (the check card data passes), `cardText` (the card as plain text), `CARD_GUIDANCE` (how Chat and ScrumMaster add a ```card block to an answer) |
| `source-diff.ts` | SEARCH/REPLACE block format with tolerant matching (ObjectCreator, JobManager) |
| `project-map.ts` | Project maps, the index page of a project's DocumentMap map (`projectMapId`): the layout fingerprint and drift test, the key files a map is written from, the writer's prompt, and how a map shows in a task's system prompt (ExternalCreator, ExternalProjectRegistry) |
| `mcp-input-validation.ts` | Validates MCP tool arguments against each tool's JSON Schema before the call (MCPBridge) |
| `ui-kit.ts` | Pure style, text and scene helpers for system windows |
| `dock-style.ts` | Shared styling for the dock's section providers (GlobalToolbar, WorkspaceSwitcher, Taskbar) |
| `data-dir-layout.ts` | Where FileSystem and CollectionStore keep data in the data directory (`ws-<id>/files`, `ws-<id>/collections.db`), and the one-time move of what older builds left under `~/.abject` |
| `workspace-snapshots.ts` | Workspace file snapshots and `/undo` restore helpers (ExternalCreator, CliServer) |
| `agent-cache-telemetry.ts` | Prompt-cache hit/miss and token telemetry tracking per agent turn (AgentAbject) |
| `trace-archive.ts` | Lossless per-task turn/message trace archives with privacy-gated transcript reconstruction (AgentAbject, TaskReviewer) |
| `message-healing.ts` | Provider-fault classification, conversation message healing, and per-task compaction circuit breaker (AgentAbject) |
| `pending-questions.ts` | PendingQuestionTracker and explicit-consent dialog outcome handling for `ask_user` prompts through DialogBroker (AgentAbject) |

### Tests

`*.test.ts` files sit beside the code they test and run with `pnpm test`
(node:test through tsx). `agent-system.*.test.ts` cover the agent runtime and
also run alone with `pnpm test:agents`; `agent-system.native-knowledge.ts` is
their fixture, hosting the native KnowledgeBase package through WasmAbject. The
rest are named after what they cover, one object (`scrum-master.synthesis`,
`settings-manager.writers`, `web-gateway.http-mode`) or a cross-object behavior
(`registry-scoping.integration`, `workspace-share-registry.p1p3`).

## Adding a Per-Workspace Abject

1. **Write the class** in `src/objects/` (a capability goes in `capabilities/`):
   extend `Abject` with a full manifest (interface, methods, parameters,
   returns, descriptions), register a handler for every method in
   `setupHandlers()` with `this.on(...)`, use `require` / `ensure` /
   `invariant` from `src/core/contracts.ts`, override `checkInvariants()`
   calling `super.checkInvariants()` first, and export a well-known id
   (`export const MY_THING_ID = 'abjects:my-thing' as AbjectId`).
2. **Register the constructor on the main thread**:
   `runtime.objectFactory.registerConstructor('MyThing', () => new MyThing())`
   in `server/boot.ts`. An object with windows registers in `registerConstructors`
   in `server/ui-layer.ts` instead, so the headless edition never loads it.
3. **Register it in the worker table**: `map.set('MyThing', () => new MyThing())`
   in `workers/core-constructors.ts`, or `workers/ui-constructors.ts` for an
   object with windows.
4. **Mark it worker-eligible**: add the name to the `workerEligible` list in
   `server/boot.ts`, or the UI layer's `workerEligible` in `server/ui-layer.ts`.
   An object left out runs on the main thread; leave it out only when it holds
   this process's sockets or state.
5. **Add it to a spawn list** in `src/objects/workspace-profiles.ts`, after
   everything it needs at init: `INFRA_OBJECTS` for an object without windows
   (spawned whenever the workspace is up), `UI_OBJECTS` for one with windows
   (spawned when the workspace is first shown, and only where there is a
   display). If it `requireDep`s other per-workspace objects at init, list them
   in `WORKSPACE_OBJECT_REQUIRES`. This puts it in the `default` profile; the
   `service` profile and `profiles.json` profiles name their objects explicitly.
6. **Export it** from `src/index.ts`.

**Critical**: the main thread and the worker table must both have the
constructor. With the main-thread registration alone, the spawn fails in the
worker (workers are on by default); the Factory logs it, and WorkspaceManager
skips the object and carries on, so the workspace comes up without it.

A non-UI Abject must not import window or widget modules (WidgetManager,
WindowManager, ModalDialog, ChatWindow, GlobalSettings, Sidebar, Taskbar, any
`*-browser.ts` or `*-viewer.ts`, the widgets). `pnpm bind` runs
`scripts/headless-bundle-check.mjs`, which fails the build and prints the
import chain. Reach display objects by message and handle their absence, ask
InstanceInfo (`getInfo`, field `display`) whether there is a display, and ask
the person through `this.confirm()` / `this.prompt()`, which reach a window or
a terminal through DialogBroker.

## Adding a Global Abject

Steps 1 to 4 and 6 are the same. Instead of step 5, spawn it in `bootServer()`
in `server/boot.ts`, after the objects it depends on:
`await supervisedSpawn('MyThing', 'permanent', systemTypeId('MyThing'))`. A
global window spawns in `spawnGlobalUi` in `server/ui-layer.ts`.

## Gotchas

- **Ids are ephemeral.** An object gets a new AbjectId on every spawn and
  restore; its registered name and typeId survive. Key anything persistent or
  shared by name or typeId, as `exposure-selectors.ts`, WebExposure,
  TriggerManager and CassetteRecorder do.
- **Constructor key and registered name can differ.** The Factory spawns by the
  constructor key and registers the object under its manifest name (`LLMObject`
  is discovered as `LLM`).
- **Main thread by omission.** A constructor missing from `workerEligible` runs
  on the main thread, which is kept for the bus, transports and PeerRouter.
- **Timers.** Use `this.setTimer`, `this.setRecurringTimer` and
  `this.cancelTimer` for any timer that sends, requests or emits. A raw timer
  that fires after `stop()` throws a contract violation with no caller to catch
  it, inside a worker shared with other objects.
- **`onStop`.** The object is already stopped: `send()` works, `request()`
  rejects at once. Notify with events.
- **Dialog surfaces are sealed.** Only the bootstrap registers presenters and
  responders. A workspace object asks; it never answers.
- **Settings writers are checked.** SettingsManager takes writes from
  GlobalSettings, CliServer and abjects in a local workspace this peer hosts.
  A user object named like a system object runs code, so it is not built-in
  (`src/core/built-in.ts`) and is refused.
- **Only built-in objects are trusted.** An object that runs code (a
  ScriptableAbject, WASM, an Organism, a package's abject, a proxy, a remote
  peer's object) cannot pass for a built-in one:
  - The Factory spawns server classes, built-in typeId shapes and `respawn`
    only for built-in requesters. Code may spawn more code, into its own
    registry, and may stop only itself and the objects it owns.
  - The registries take `rename`, curation, `setFallback`, remote entries,
    and writes to other objects' entries from built-in objects only. An
    object may refresh its own entry but not change its name, typeId, owner
    or source.
  - AbjectStore saves and version changes come from built-ins, the object, or
    its owner.
  - The Supervisor takes `addChild`, `removeChild` and `childFailed` from
    built-in objects only.

  Privileged handlers check with `isBuiltInCaller(id, names)` (on Abject).
- **Background workspaces run.** INFRA objects are up for every workspace,
  shown or not; only UI objects wait for the first switch.
- **Boot work outside `onInit`.** The bootstrap sends WorkspaceManager `boot`
  as a separate request after spawning it, because booting workspaces during
  `onInit` would deadlock the Factory (see `server/boot.ts`).

## Related

- [capabilities/README.md](capabilities/README.md): capability objects (Storage, HttpClient, ShellExecutor, SharedState, WebBrowser, ...)
- [widgets/README.md](widgets/README.md): the canvas widget toolkit
- [../core/README.md](../core/README.md): the Abject base class, contracts, messages, introspection
- [../runtime/README.md](../runtime/README.md): MessageBus, mailboxes, WorkerPool, Supervisor
- [../protocol/README.md](../protocol/README.md): Negotiator and HealthMonitor
- [../network/README.md](../network/README.md): PeerRouter and transports
- [../llm/README.md](../llm/README.md): LLM providers
- [../sandbox/README.md](../sandbox/README.md): packages and the WASM host
- [../ui/README.md](../ui/README.md): the browser client and 3D compositor
- [../../server/README.md](../../server/README.md): bootstrap and editions
- [../../workers/README.md](../../workers/README.md): worker entry points and constructor tables
- [../../native/knowledge-base/README.md](../../native/knowledge-base/README.md): the KnowledgeBase
- [../../docs/WORKSPACE_PROFILES.md](../../docs/WORKSPACE_PROFILES.md), [../../docs/PACKAGES.md](../../docs/PACKAGES.md), [../../docs/WASM_ABI.md](../../docs/WASM_ABI.md), [../../docs/WEB_GATEWAY.md](../../docs/WEB_GATEWAY.md), [../../docs/LLM_PROVIDERS.md](../../docs/LLM_PROVIDERS.md)
