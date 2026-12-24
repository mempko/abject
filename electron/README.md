# electron/ - Desktop App Shell

Electron main-process code for the packaged desktop app. The app embeds the
desktop edition of the Node backend (compiled to `dist-server/` by
`build-server.mjs`) in its main process, serves the browser client
(`dist-client/`) to its own window over local HTTP, and carries a copy of the
`abject` command (`resources/cli`). Packaging is configured in
`electron-builder.yml` at the repository root and driven by the
`pnpm incarnate*` scripts.

## Architecture

```
  Electron main process (dist-electron/main.js, built from main.ts)
    |
    |-- single-instance lock; a second launch focuses the first window
    |-- ABJECTS_DATA_DIR := OS per-user directory (server/data-dir.ts)
    |-- claimDataDir(): a headless backend already on that directory?
    |       stop it (cli/backend.ts stopBackend) or quit
    |-- client HTTP server on 127.0.0.1:<random>  -> ABJECTS_CLIENT_ORIGIN
    |-- import dist-server/server/index.js  (the desktop backend boots here,
    |       UI WebSocket on WS_PORT, CLI gateway, workers)
    '-- BrowserWindow -> http://127.0.0.1:<random>  (client connects to WS_PORT)

  resources/cli/abject[.cmd]  ->  the app binary as Node (ELECTRON_RUN_AS_NODE=1,
                                  ABJECT_EDITION=desktop) running abject.mjs
```

## Files

- **main.ts**: the main process.
  - Starts Electron's `crashReporter` locally (`uploadToServer: false`) so native
    crashes write Crashpad minidumps to `app.getPath('crashDumps')` instead of
    vanishing silently when Linux `apport` skips AppImage FUSE mounts.
  - Sets `ELECTRON_PACKAGED=1` (compiled workers, no dev-client origin), and
    `ABJECTS_DATA_DIR` to `defaultDataDir()` unless set, the same directory
    the `abject` command uses, so the app and the terminal share workspaces.
  - Swallows `EPIPE` on stdout and stderr, so a closed terminal does not turn
    every log line into an error dialog.
  - Takes the single-instance lock. Only the holder opens a remote debugging
    port (`remote-debugging-port=0`, read back by BrowserWindowHost from
    `DevToolsActivePort`) so WebBrowser can drive the app's own Chromium
    through Playwright, and turns off the `AutomationControlled` blink
    feature.
  - Builds the menu: File, Edit (its Undo and Redo type Ctrl/Cmd+Z and
    Ctrl/Cmd+Shift+Z into the page, which routes them to the focused window;
    the rest are the standard roles), View, Window, and Help (Abject Website; in a
    packaged app, Check for Updates, which emits `abjects:check-for-updates`
    on `app` for AppUpdater, and Install the abject Command).
  - `claimDataDir()`: when `instance.json` names a live headless backend on
    the data directory, asks whether to stop it and open the app, or quit;
    another desktop backend is an error.
  - Serves `dist-client/` from 127.0.0.1 on a free port, puts that origin in
    `ABJECTS_CLIENT_ORIGIN` (the UI socket refuses other pages), imports the
    compiled server, replaces its SIGINT and SIGTERM handlers with
    `app.quit()`, and opens the window 2.5 s later. Closing the window quits.
  - Quitting: flush the open windows' sessions (at most 1 s), kill Electron's
    own child processes, run the backend's `backendShutdown` (at most 5 s),
    then let Electron quit; `will-quit` kills children again and calls
    `app.exit(0)` after 1.5 s. Those bounds are all timers on the main
    thread, so `before-quit` also arms `quit-watchdog.ts`.
- **quit-watchdog.ts**: the deadline that does not depend on the main
  thread. A quit can wedge it in native code (Dec 2026: a quit during
  startup sat in a futex wait with the pool's worker threads alive), and then
  no timer runs, the process outlives its window, and a GPU-fallback
  relaunch waiting for it never starts. `armQuitWatchdog()` starts a detached
  `/bin/sh` that, if this process is still alive 15 s after quitting began,
  SIGKILLs it and its Electron descendants, the processes running the same
  binary (the zygotes, which hold the AppImage mount, included). Other
  children, the watchdog itself and a pending GPU-fallback relaunch, are left
  alone. A quit that finishes in time leaves it nothing to do. macOS (no
  /proc) kills only the process; not on Windows.
- **gpu-fallback.ts**: software rendering when the GPU fails. The desktop
  draws with WebGL2, and Chromium turns WebGL off for the session after three
  GPU-process crashes (a graphics driver updated without a reboot does this),
  so `setupGpuFallback()` (before ready) watches `child-process-gone` for the
  GPU and the WebGL feature status, and relaunches once with
  `--disable-gpu --enable-unsafe-swiftshader` (SwiftShader WebGL2) and the
  reason in `--abject-software-gl=<reason>`. At startup (until 20 s after the
  window opens) it relaunches without asking; later it asks first, since a
  relaunch restarts the backend. The window loads `?render=software&why=...`
  so the page says so (`client/render-notice.ts`). The relaunch waits for this
  process to exit and starts the AppImage file itself, as AppUpdater does.
  `ABJECTS_SOFTWARE_GL=1` starts in software rendering on purpose.
- **cli-command.ts**: `installCliCommand()`, behind Help, Install the abject
  Command. Linux: a script in `~/.local/bin/abject` (for an AppImage it
  re-enters the AppImage with `ABJECT_DESKTOP_CLI=1`, since the mount path
  changes on every launch). macOS: a link in `/usr/local/bin`, with an
  administrator prompt when needed. Windows: `resources\cli` added to the
  user's PATH. A command already there that the app did not write (the
  headless edition's) is left alone; it talks to the app too.
- **afterPack.cjs**: the electron-builder hook. On every platform it writes
  the command's launcher beside `resources/cli/abject.mjs` (`abject`, or
  `abject.cmd` on Windows), which runs the app's binary with
  `ELECTRON_RUN_AS_NODE=1` and `ABJECT_EDITION=desktop`. For the Linux package
  formats it also removes `chrome-sandbox`, renames the Electron binary to
  `<name>.bin`, and puts a shell wrapper in its place that passes
  `--no-sandbox` (AppImage cannot host the SUID sandbox helper, and recent
  Ubuntu blocks unprivileged user namespaces; the same technique VS Code
  uses) and that runs the `abject` command instead when `ABJECT_DESKTOP_CLI`
  is set. An unpacked `dir` build keeps the bare binary.

## Packaging

- **`electron-builder.yml`** (repository root): app id `world.abject.app`,
  product name Abject, output in `release/`. Its `files` list names
  `dist-electron`, `dist-server`, `dist-client`, `package.json`, and the
  modules node-datachannel, `@lydell` (node-pty), ws, uuid, ajv and yaml
  (other production dependencies come in on their own). It trims libav.js
  to the WebM build the VP8 encoder loads (`src/objects/video-encoder.ts`):
  the package's other variants and its C sources were ~170 MB of a 250 MB
  asar. A change to how `loadLibAv` loads it must keep those patterns in
  step. Extra resources:
  `native/` (each package's `abject.json`, `.wasm` and `.md`), ingested at boot
  from `resources/native`, and `dist-cli/abject.mjs` as `resources/cli/abject.mjs`.
  Workers and native addons are unpacked from asar (worker threads and
  `dlopen` cannot load from inside it). Targets: Linux AppImage and deb,
  Windows NSIS (artifact name without spaces, so the updater can find it),
  macOS dmg and zip for arm64 and x64. The `publish` block (GitHub,
  `mempko/abject`) is what the updater reads.
- **`build-electron.mjs`** (root): bundles `main.ts` to `dist-electron/main.js`
  (ESM; `electron` and `ws` external, `ws` shipping in the app's
  node_modules), which `package.json` names as `main`.
- **Scripts**: `pnpm incarnate` builds everything the app loads
  (`build-electron.mjs`, `pnpm bind`, `pnpm etch`, `pnpm distill`);
  `pnpm incarnate:linux`, `:win`, `:mac` add `electron-builder --publish never`
  for that platform. The release workflow runs them on each OS
  (`.github/workflows/`).
- The app icon is `build/icon.png`, electron-builder's default build-resources
  location.

## Signing the Mac app

macOS opens a downloaded app without a warning only when it is signed with a
Developer ID and notarized by Apple. electron-builder does both during
`pnpm incarnate:mac` when it finds credentials, with the hardened runtime and
its default entitlements; without any it builds an unsigned (ad hoc) app.

It needs an Apple Developer Program membership and two things made from it:

1. A **Developer ID Application** certificate (not "Apple Development" or
   "Apple Distribution"; only the Account Holder can make one), in the login
   keychain with its private key. In Xcode: **Settings → Accounts → Manage
   Certificates → `+` → Developer ID Application** (then right-click → **Export
   Certificate** to get the `.p12`). `security find-identity -v -p codesigning`
   lists it.
2. An **App Store Connect API key** (Users and Access, Integrations, Team
   Keys; role Developer): a `.p8` file that downloads once, its key ID and the
   issuer ID.

**On a Mac**, save the API key in the keychain once, then build:

```bash
xcrun notarytool store-credentials abject --key AuthKey_XXXX.p8 --key-id XXXX --issuer <issuer-id>
APPLE_KEYCHAIN_PROFILE=abject pnpm incarnate:mac
scripts/check-mac-signing.sh release/mac*/Abject.app
```

**In the release workflow**, add these repository secrets:

| Secret | Value |
|--------|-------|
| `MAC_CERT_P12_BASE64` | the certificate and private key, exported from Keychain Access as `.p12`, then `base64 -i cert.p12` |
| `MAC_CERT_PASSWORD` | the password given to that export |
| `APPLE_API_KEY_P8` | the text of the `.p8` file |
| `APPLE_API_KEY_ID` | the key ID |
| `APPLE_API_ISSUER` | the issuer ID |

Never commit the `.p12` or `.p8`.

## Software updates

Packaged builds update themselves (`app.isPackaged`; dev runs, the headless
server and an unpackaged Electron never spawn the updater). `AppUpdater`
(`src/objects/app-updater.ts`, main thread) wraps `electron-updater` and reads
the feed from `resources/app-update.yml`, which electron-builder writes from
the `publish` block in `electron-builder.yml` (GitHub releases). Its UI is the
Updates tab of the Settings window (GlobalSettings shows the tab only when
AppUpdater exists), plus a notification in the active workspace when a new
version is ready (or found, when it will not download by itself). Help, Check
for Updates opens Settings on that tab. Terminals reach it through `/update`
(CliServer's `getUpdateStatus` and `updateAction`).

- **Linux AppImage** downloads in the background and replaces itself, at its
  own path (shortcuts keep working), as soon as the download is verified; the
  new version starts with the next launch or a restart.
- **Windows (NSIS)** downloads in the background; the installer starts when
  the user restarts to update or as the app begins to quit, and installs once
  the app has exited.
- Installs never wait for the end of shutdown, which a native crash or the
  exit watchdog can cut short. A restart relaunches from a detached waiter
  that starts the new version once the old process is gone.
- **Linux .deb** installs only on an explicit restart (dpkg asks for a password).
- **macOS**: the window offers the DMG as a download. Squirrel.Mac replaces an
  app only with one signed by the same developer, so a copy installed before
  builds were signed has to be replaced by hand once. After a signed release
  is out, `detectInstallKind()` in `app-updater.ts` can install in place for
  signed copies.

A release must carry `latest*.yml` and the `.blockmap` files next to the
installers (the release workflow uploads them). To try an update end to end
without publishing, build two versions (`-c.extraMetadata.version=X` on the
second), serve the newer one's output directory over HTTP, and start the older
one with `ABJECTS_UPDATE_FEED_URL=http://host:port`. The first check runs a
minute after boot.

## Gotchas

- **A second instance needs three things of its own**: a data directory
  (`ABJECTS_DATA_DIR`), a port (`WS_PORT`; the terminal and HTTP gateways
  follow at +4 and +5) and an Electron profile (`--user-data-dir=<dir>`, where
  the single-instance lock lives). The window is told the port in its URL
  (`?ws=<WS_PORT>`): the client bundle is built once with 7719 as its
  default, so without that a second instance's window would dial the first
  one's backend and be refused. `run-test-instance.sh` at the repository root
  starts such a copy from an AppImage (`--reset` wipes its data for a clean
  first run).
- **One backend per data directory.** The app and a headless backend share
  the default data directory; the app asks before stopping a headless one, and
  refuses to start beside another desktop backend.
- **Exit through Electron.** The backend's own signal handlers end in
  `process.exit()`, which would orphan Electron's zygote and network service
  (holding the AppImage mount and blocking the next update), so `main.ts`
  replaces them and calls `backendShutdown`, which releases without exiting.
- **`ws` is external.** `main.ts` imports `cli/backend.ts` (to stop a
  headless backend), which reaches the CLI gateway with `ws`; it must stay in
  the files list of `electron-builder.yml`.
- **A driver update needs a reboot.** After the NVIDIA userspace libraries
  are upgraded, a new process loads them against the old kernel module
  (`nvidia-smi`: "Driver/library version mismatch"), the GPU process crashes
  and the app comes up in software rendering until the computer restarts.
  `abject.log` names the GPU exits; the app's own `DevTools listening on`
  port reaches the page for diagnosis.
- **The dev client cannot reach a packaged app's socket.** With
  `ELECTRON_PACKAGED=1` the origin policy drops the Vite client's origin.

## Related

- [server/README.md](../server/README.md): the backend the app embeds
- [cli/README.md](../cli/README.md): the `abject` command and its desktop edition
- [build/README.md](../build/README.md): the app icon
- [.github/workflows/README.md](../.github/workflows/README.md): the release builds
