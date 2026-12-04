# CLAUDE.md - Working with the Abjects Codebase

## Project Overview

Abjects is an LLM-mediated distributed object system where objects communicate via message passing, negotiate protocols using an LLM, and self-heal when communication breaks down. Everything in the system is an object (Abject): the Registry, Factory, LLM service, and UI server included.

**Tech Stack**: TypeScript on Node (worker threads), WASM and script packages (sandboxed objects), an X11-style display server driving a Canvas/WebGL browser client, Electron for the desktop app, Vite and esbuild for bundles.

Every directory has a `README.md` describing what is in it and how it fits together; read the one for the area you are changing before changing it, and keep it current when you change the code. The one exception is `.github/`: GitHub shows a README there on the repository's front page instead of the root `README.md`, so `.github/workflows/README.md` documents it.

## Build & Run Commands

```bash
pnpm conjure                      # Gather dependencies
pnpm awaken                       # Awaken the backend, desktop edition (ws://localhost:7719)
pnpm awaken:headless              # Awaken the headless edition: no display, no WidgetManager
pnpm scry                         # Scry into the abyss (http://localhost:5174)
pnpm whisper                      # Start P2P signaling server (:7720)
pnpm abject                       # The `abject` command line: chat TUI, setup, start/stop, questions
pnpm incarnate                    # Build the desktop app's bundles (then incarnate:linux|win|mac)
pnpm incarnate:headless           # Package the headless edition: one dir, `abject` binary + lib/
pnpm incarnate:server             # Package the desktop edition for a server (opened from browsers by pairing)
pnpm forge <dir>                  # Build, check and install a package (WASM or script) into .abjects/extensions
pnpm smelt                        # Rebuild the bundled native KnowledgeBase (native/knowledge-base)
pnpm typecheck                    # tsc --noEmit
pnpm test                         # The existing node:test suite (src/**/*.test.ts, client/*.test.ts, cli/*.test.ts, server/*.test.ts)
```

Two editions share one bootstrap. **Desktop** (`server/index.ts`, also what
the Electron app imports) is `server/boot.ts` plus the display layer in
`server/ui-layer.ts`. **Headless** (`server/headless.ts`) is `boot.ts` alone,
with its own worker entries and bundles; `build-server.mjs` checks that those
bundles carry no display code (`scripts/headless-bundle-check.mjs`). Each
running backend writes `instance.json` (pid, edition, ports, owner token) into
its data directory; that is how the `abject` command finds it.

## Project Structure

```
src/
  index.ts              # Public API re-export barrel
  core/                 # Types, contracts, message builders, base Abject class, capabilities
  runtime/              # Runtime orchestrator, MessageBus, Mailbox, Supervisor, worker pool
  objects/              # System, per-workspace and agent objects: Registry, Factory, LLMObject, ObjectCreator, ...
  objects/capabilities/ # Capability objects: HttpClient, Storage, Timer, Clipboard, Console, FileSystem, Shell, ...
  objects/widgets/      # Window and widget toolkit (desktop edition only)
  protocol/             # Negotiator, Agreement management, HealthMonitor
  llm/                  # LLM provider interface and providers (API, CLI-agent, abject-backed), tier routing
  network/              # Transports, WebSocket, wire codec, signaling, peer transport and routing
  sandbox/              # Packages (WASM + script): discovery, packages.json, ingest; WASM ABI, instance, module store
  ui/                   # Compositor and the WebGL desktop (ui/gl)
  evaluation/           # Agent evaluation cases
client/                 # The thin browser client: renderer, input, wire protocol
server/
  boot.ts               # The bootstrap both editions run: core registrations, spawns, shutdown
  ui-layer.ts           # The desktop's display layer (UIServer, WidgetManager, windows, UI worker)
  index.ts, headless.ts # Edition entries
workers/
  core-constructors.ts  # Constructors every pool worker knows (both editions)
  ui-constructors.ts    # Constructors only the desktop's pool worker adds
  abject-worker-node.ts, abject-worker-headless.ts  # Pool worker entries per edition
cli/                    # The `abject` command: TUI, setup, start/stop/serve, service, update, doctor
electron/               # Desktop app main process; ships the `abject` command in resources/cli
native/                 # Bundled WASM system packages (committed main.wasm, e.g. C++ KnowledgeBase)
sdk/cpp/                # C++ SDK for writing WASM abjects
sdk/script/             # TypeScript types for script packages
examples/               # User-loadable abject packages, WASM and script (pnpm forge)
docs/                   # PACKAGES.md, WASM_ABI.md and other specs
scripts/                # Build and packaging scripts (forge, package-headless, SEA bootstrap, bundle check)
deploy/, packaging/     # Running the headless edition as a service; package-manager manifests
site/                   # abject.world (Astro, its own package)
```

## Key Conventions

### Design by Contract

**Always use `require`/`ensure`/`invariant` from `src/core/contracts.ts`.** Contracts are never disabled - correctness over performance.

- `require(condition, message)` - Preconditions at function entry
- `ensure(condition, message)` - Postconditions before return
- `invariant(condition, message)` - Class state consistency in `checkInvariants()`
- Helpers: `requireDefined`, `requireNonEmpty`, `requireNonEmptyArray`, `requirePositive`, `requireNonNegative`

Call `checkInvariants()` after state mutations. Override it calling `super.checkInvariants()` first.

### The Abject Pattern

Every system service follows this pattern:

1. **Extend Abject** with a manifest in the constructor:
   ```typescript
   constructor() {
     super({
       manifest: {
         name: 'MyObject',
         description: 'What it does',
         version: '1.0.0',
         interface: { id: 'abjects:my-object' as InterfaceId, name: '...', description: '...', methods: [...] },
         tags: ['system'],
       },
     });
     this.setupHandlers();
   }
   ```
2. **Register handlers** in `setupHandlers()` using `this.on('methodName', handler)`
3. **Use `this.send()`** for fire-and-forget, **`this.request<T>()`** for request/reply (30s default timeout)
4. **Override `onInit()`** for async initialization, **`onStop()`** for cleanup
5. **Export a well-known ID constant**: `export const MY_OBJECT_ID = 'abjects:my-object' as AbjectId`

### Trust

Only built-in objects (instances of classes compiled into the server) are
trusted; anything that runs code (ScriptableAbjects, WASM, Organisms,
packages, proxies, remote objects) is not, whatever it is named. A handler
that does something privileged admits its caller with
`await this.isBuiltInCaller(msg.routing.from, ['AllowedName'])`
(`src/core/built-in.ts`, `src/core/abject.ts`); never trust a name, a typeId
shape or a payload field on its own.

### Message Handlers

- Handlers receive `AbjectMessage`, extract payload via type assertion: `const { key } = msg.payload as { key: string }`
- Returning a value from a request handler auto-creates a reply message
- Method `'*'` is a wildcard/catch-all handler
- Unhandled requests get a `METHOD_NOT_FOUND` error reply

### Naming Conventions

- **Interface IDs**: `'abjects:module-name'` (e.g., `'abjects:registry'`, `'abjects:http'`)
- **Well-known IDs**: `UPPER_SNAKE_CASE` with `_ID` suffix (e.g., `REGISTRY_ID`, `FACTORY_ID`)
- **Tags**: lowercase strings in arrays (e.g., `['system', 'core']`, `['capability', 'http']`)

### TypeScript

- **Target**: ES2022, **Module**: ESNext, **Strict**: true
- Imports use `.js` extension: `import { Abject } from './abject.js'`
- `noEmit: true` (Vite handles bundling)
- Libs: ES2022, DOM, DOM.Iterable, WebWorker

### File Organization

- One class per file (except `types.ts` which has all type definitions)
- Interfaces declared in same file as implementing class
- Well-known IDs and factory functions exported from same file as class
- Public API re-exported from `src/index.ts`

## How to Add Things

### New Global Object

Global objects are singletons spawned once during bootstrap in `server/boot.ts`
(or, for objects that need a display, in `server/ui-layer.ts`).

1. Create file in appropriate directory
2. Extend `Abject` with full manifest (include complete `InterfaceDeclaration` with method params, returns, descriptions)
3. Add handlers for every method in the interface
4. Use contracts for all preconditions/postconditions
5. Override `checkInvariants()` calling `super.checkInvariants()` first
6. Export well-known ID constant
7. Add to `src/index.ts` exports
8. Register its constructor and spawn it in `server/boot.ts` `bootServer()`; one that draws
   windows goes in `server/ui-layer.ts` instead, so the headless edition never loads it

### New Per-Workspace Object

Per-workspace objects are spawned automatically for every workspace by `WorkspaceManager`. They run in worker threads when workers are enabled (the default). **You must register the constructor in both the main thread AND the worker.**

1. Create file in `src/objects/`
2. Extend `Abject` with full manifest, handlers, contracts, well-known ID (same as global)
3. Register constructor on the main thread in **`server/boot.ts`**: `runtime.objectFactory.registerConstructor('Name', () => new MyAbject())`
   (a UI Abject: `registerConstructors()` in **`server/ui-layer.ts`**)
4. Register constructor for the pool workers in **`workers/core-constructors.ts`**: import + `map.set('Name', () => new MyAbject())`
   (a UI Abject: **`workers/ui-constructors.ts`**)
5. (Optional) Mark worker-eligible in the `workerEligible` array in `server/boot.ts` (UI: `server/ui-layer.ts`) if it should run in a worker thread
6. Add to spawn list in **`src/objects/workspace-profiles.ts`** (WorkspaceManager spawns from it; `WORKSPACE_OBJECT_REQUIRES` lists dependencies):
   - `INFRA_OBJECTS`: non-UI Abjects (always spawned, including for inactive workspaces)
   - `UI_OBJECTS`: Abjects with show/hide windows (only spawned for active workspaces)
7. Export from `src/index.ts`

**CRITICAL**: Forgetting the worker registration (`workers/core-constructors.ts` or `workers/ui-constructors.ts`) causes silent spawn failures when workers are enabled. Always register in both places.

A non-UI Abject must not import UI modules (widgets, `sidebar.ts`, WidgetManager): the
headless bundle check fails the build. To learn whether there is a display, ask
`InstanceInfo` (`getInfo` reports `edition` and `display`); to ask the person something,
use `this.confirm()` / `this.prompt()`, which go to `DialogBroker` and reach whoever
answers (a window on the desktop, the `abject` command in a terminal).

### New Capability Object

A capability object is the one Abject that owns a resource outside the object
system (files, the shell, the network, a device). Generated code has no access
of its own, so its only way to that resource is a message to this object, and
this object decides.

1. Create in `src/objects/capabilities/`, tag with `['capability', '<name>']`
2. If it acts on the host or the network on another object's behalf, ask
   PermissionBroker (`requestPermission`) before acting, as `shell-executor.ts`
   and `host-filesystem.ts` do; settings it enforces come from SettingsManager
3. Follow existing patterns (see `http-client.ts` for domain allow/deny and
   private-host refusal, `storage.ts` for the SQLite-backed store)

### New WASM Abject (other languages)

Abjects can be written in any language that compiles to WebAssembly and run
as first-class objects. The host/guest contract is `docs/WASM_ABI.md`; the
C++ SDK is `sdk/cpp/` (see its README). Working example: `examples/echo-cpp`
(full ABI surface, user-loadable via forge). Bundled system packages live in
`native/` (committed with their built `main.wasm`, ingested at every boot,
shipped in the desktop app via extraResources); `native/knowledge-base` is
the KnowledgeBase (there is no TypeScript one; its message vocabulary lives in
`src/core/knowledge.ts`), marked `required` so boot stops without it. Rebuild
bundled packages with `pnpm smelt` after changing their sources.

1. Write the object against `sdk/cpp/include/abject/abject.hpp` (`Object`
   subclass + `ABJECT_OBJECT(Class)` in one translation unit)
2. Add an `abject.json`: name, version, `abi: 1`, `scope` ('system' spawns
   once at boot, 'workspace' spawns per workspace), optional
   `replaces: '<BuiltinName>'` to take over a built-in type, and a `build`
   command (usually `bash ../../sdk/cpp/build.sh <src> -o main.wasm`;
   requires the WASI SDK, default `~/tools/wasi-sdk`, override with
   `WASI_SDK`)
3. `pnpm forge <dir>` compiles, validates the ABI, extracts the module's
   manifest, and installs into `.abjects/extensions/`; the server ingests
   extensions at boot
4. No constructor registration is needed anywhere: WASM objects spawn
   through the generic `WasmAbject` host (already registered on main +
   worker) and are referenced by content hash (`wasm:sha256:...`) riding the
   normal `source` field, so persistence/clone/respawn work unchanged

### New Script Package (TypeScript or JavaScript)

Abjects can also ship as script packages: a JavaScript handler map run as a
ScriptableAbject in the sandbox, optionally authored in TypeScript. This is
the way to add abjects to an instance by configuration rather than by
changing the server. Format, load order, `packages.json` and settings:
`docs/PACKAGES.md`. Working examples: `examples/tally-ts` (TypeScript, with
settings) and `examples/scene-showcase` (plain JS, no build).

1. Write the handler map in `<name>.ts` against `sdk/script/abject.d.ts`
   (`({ ... }) satisfies AbjectHandlers<State>`, type-only imports)
2. Add an `abject.json`: name, version, `runtime: 'script'`,
   `scope: 'workspace'` (one per workspace) or `'system'` (one per instance,
   data kept by `Packages`), `entry`, `manifest` (inline or a path), optional
   `replaces`, `settings` and `profiles` (the workspace profiles it joins:
   `docs/WORKSPACE_PROFILES.md`). To serve web pages, expose it in `http` mode
   (`docs/WEB_GATEWAY.md`)
3. `pnpm forge <dir>` compiles, checks the handler map in the sandbox, and
   installs into `.abjects/extensions/`; or point `ABJECTS_PACKAGE_DIRS` /
   Settings → Packages at the directory (`--build-only` first for a `.ts`
   entry)
4. No constructor registration is needed: the Factory spawns package types as
   ScriptableAbjects (on the worker pool), owned by `package:<name>`, which
   keeps them read-only and their data under `package/<Type>` in AbjectStore

The `Packages` system abject (`src/objects/packages.ts`, worker-eligible)
lists packages, edits `packages.json`, and serves `getSettings` to a package's
own abjects; the Packages tab of GlobalSettings is its UI.

### New Global Setting

Global settings (AI keys and tiers, auth, filesystem, shell, web, capability
enforcement) are owned by `SettingsManager` (`src/objects/settings-manager.ts`):
it persists them, validates writes, applies them to LLM, UIServer and the
capability objects, and emits `settingsChanged`. `GlobalSettings` is only its
window (its AI tab is drawn by `src/objects/ai-settings-pane.ts`, which saves each
change as it is made: an AI setting gets its control there, not a Save button), and `CliServer` exposes the same `getSettingsSchema` / `getSettings` /
`setSettings` to the `abject` command. Add a field to the section's type, `schema()`
and the section's setter in SettingsManager; then show it in the window. Only
GlobalSettings, CliServer and abjects in a local workspace this machine hosts may write (shared and public workspaces may not), and only GlobalSettings may read secrets.

### New LLM Provider

Prefer an abject-backed provider, which needs no core change: any abject (usually a script package
tagged `autostart`) sends `registerProvider` to `LLM` on startup and answers `providerComplete` (and
optionally `providerStream` / `providerModels`). It then appears in Settings → AI, tier routing, fallbacks
and the ledger like a built-in. Protocol: `docs/LLM_PROVIDERS.md`; adapter: `src/llm/remote-provider.ts`;
example: `examples/openai-compatible-provider`. `HttpClient` refuses private and loopback addresses
(checked after DNS resolution and on every redirect) unless the owner lists them under Private hosts in
Settings → Permissions, so a provider for a local model server needs an entry such as `localhost:11434`.

A built-in provider (compiled into the server):

1. Create in `src/llm/`
2. Implement `LLMProvider` interface (or extend `BaseLLMProvider`)
3. Include both `complete()` and `stream()` methods
4. Report each model's context window from `listModels()`: spread `windowField(row)`
   (`src/llm/context-window.ts`) into each `ModelInfo`. A provider that reports none makes every
   agent on its models trim at a small fixed budget, unless the public model catalog knows the model
5. Add configuration to `LLMObject.configure()` and an entry to `LLMObject.PROVIDER_DESCRIPTORS`
   (which also reserves its name against abject-backed providers). An API-keyed provider goes in
   `LLMObject.KEYED_PROVIDERS` instead of `configure()`: that list is what registers it when a key
   is saved, withdraws it when the key is removed, and checks a key before Settings saves it. Make
   its model listing go through `BaseLLMProvider.fetch`, which is how a wrong key is told from a
   right one; set `credentialUrl` in `describe()` so the Settings window can link to where keys are made
6. Export from `src/index.ts`

## Common Pitfalls

- **Object initialization**: All objects must be `init(bus)` before use; `factory.spawnInstance()` handles this
- **Mailbox bounds**: Default max queue size is 1000; a message sent to a full mailbox is dropped (counted in `droppedFull`, logged with a throttled warning), so a flooded object loses messages rather than failing the sender
- **API keys**: Set via `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` environment variables
- **Compositor**: Needs a real `HTMLCanvasElement`
- **Sequence numbers**: Per-sender, tracked in module-level state in `message.ts`; use `resetSequence()` in tests
- **Import extensions**: Always use `.js` in imports even though source files are `.ts`
- **Bootstrap**: Global system objects must be registered and spawned in `server/boot.ts` (display objects: `server/ui-layer.ts`).
- **Worker constructors**: Per-workspace Abjects must have their constructors registered in BOTH `server/boot.ts` (or `ui-layer.ts`) AND `workers/core-constructors.ts` (or `ui-constructors.ts`). Missing the worker registration causes silent spawn failures.
- **Headless edition**: there is no WidgetManager, WindowManager or UIServer in its registry. Code that looks them up must work when they are absent.

## Bootstrap Order

Bootstrap happens in `server/boot.ts` `bootServer()`, with the desktop's `UiLayer`
(`server/ui-layer.ts`) called at fixed points:

1. `Runtime.start()` creates MessageBus, initializes Registry and Factory on the bus (desktop: the display server registers first)
2. Spawns: LLMObject, HttpClient, Storage, Timer, Clipboard, Console, FileSystem
3. Spawns: ProxyGenerator, Negotiator, HealthMonitor, ObjectCreator
4. Spawns: DialogBroker (desktop: its presenters, then CliServer as responder, then sealed), SettingsManager, AuthGate
5. Spawns: Workspaces, P2P, and remaining system objects (desktop: the windows over them)
6. Writes `instance.json`; removes it first thing at shutdown

When adding a new global system object, register its constructor and spawn it in `server/boot.ts`.
Per-workspace objects are spawned by `WorkspaceManager`: add them to `INFRA_OBJECTS` or `UI_OBJECTS` in `src/objects/workspace-profiles.ts`, and register their constructors in both `server/boot.ts` and `workers/core-constructors.ts` (UI: `server/ui-layer.ts` and `workers/ui-constructors.ts`).

## Dependencies

- **uuid**: Message ID generation (v4)
- **ajv**: JSON schema validation
- **assemblyscript**: WASM compilation toolchain (devDependency)
- **vite**: Build tool and dev server
- **typescript**: Language compiler
