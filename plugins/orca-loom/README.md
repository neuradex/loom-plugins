# Loom for Orca (spike)

An Orca plugin (`loom-orca`) that shows the state of the **loom-memory** agent plugin
(`plugins/loom-memory`) inside Orca. Research quality: it is not released.

- **Panel** (`src/panel.tsx`, components UI, right sidebar "Loom"): whether loom-memory is
  signed in and as whom, which graph this workspace captures to (nearest `.loom.yml`, as
  loom-memory finds it), the graphs you can pick, queued records, and the last upload for
  this workspace's graph and for any graph of the account ("unknown" when it could not be
  read, "none yet" only when it was read and nothing has uploaded).
- **Folder workspaces.** Orca names a focused folder workspace `folder:<id>`, but
  `workspace.list` does not list it under that id (Orca 1.4.302). The worker matches it to
  the one folder row whose id is `<id>` (or ends in `:<id>`), else to the one folder row with
  the name Orca shows. Two candidates, or a truncated list, leave it unknown. Picks for it are
  stored under `folder:<id>`, the id a launch there carries.
  A **Log in** button opens the login page (setting `loginUrl`), only when pressed.
- **Status bar** item `Loom: <graph> ✓/✗`; pressing it toggles the right sidebar.
- **Worker** (`src/worker.ts`, `src/loom.ts`): reads `LOOM_MEMORY_HOME` or
  `~/.loom/agent-memory` (`config.json`, and this account's `accounts/*/capture.sqlite`
  read-only), and asks Loom for `list_graphs` with loom-memory's access token, only at a URL
  loom-memory itself accepts. The token stays in the worker's memory: it is never returned to
  the panel, stored, logged or put into an error, and text from Loom's answers is shown only
  when it cannot be a credential. An expired token is not refreshed here (only loom-memory
  rotates it); the panel says it has expired.
- **Graph pick** (setting `graphMode`):
  - `env` (default): an `agent.launch.before` hook starts new agents in that workspace with
    `LOOM_MEMORY_GRAPH=<slug>` (`""` = personal). loom-memory does not read it yet. The pick is
    found by the id the launch carries. For an identity-keyed workspace (listed as
    `identity:…`), Orca passes the raw worktree id `<repo id>::<path>` and no host (Orca
    1.4.302's source; not yet seen on a real launch). The pick is then used only when the
    workspace list is complete, the id holds exactly one `::`, exactly one listed row on any
    host has that path, and that row is identity-keyed and on this machine. Otherwise the
    launch is left unchanged.
  - `off`.

  A pick is stored only after it is checked, and only for a graph Loom lists for this account.
  It is kept with the account that made it, as a SHA-256 of the API URL and account id (no URL,
  nothing from the token), and applies only while that account is signed in. A token-only
  sign-in with no account id cannot pick.
- **No `.loom.yml` writing.** The panel shows which `.loom.yml` applies and its graph, read
  only. An earlier version could write the workspace's `.loom.yml`. Review kept finding edge
  cases in it: a private parent file copied with wider permissions, an account switch while
  the write waited for loom-memory's lock, and symlinked folders that inherit different
  parent files. It was removed. Choosing the graph belongs in loom-memory, which should read
  `LOOM_MEMORY_GRAPH` when a session starts. An old `graphMode: loom-yml` setting now reads
  as `off`.
- `vendor/yaml.js` is the `yaml` package loom-memory uses, bundled by
  `scripts/build-orca-loom-vendor.mjs` (`npm run build`; CI checks it is current).
- `tests/orca-loom-parity.test.ts` (repository root, run by CI) checks the rules copied from
  loom-memory (`config.json` rules, API URL, queue key, `.loom.yml` reading) against
  loom-memory's own functions.

## Check the graph env without moving focus

The panel picks only for the focused workspace. A dev request can pick for any workspace
Orca lists, then run the launch hook for it, so nobody has to click:

```sh
orca plugin dev load . --approve <fingerprint>
orca plugin dev request . loom.status --data '{"workspaceId":"folder:<id>"}'   # read it; posts nothing
orca plugin dev request . loom.pickGraph --data '{"workspaceId":"folder:<id>","graph":"<slug>","named":true}'
orca plugin dev hook . agent.launch.before --data '{"agent":"claude","workspaceId":"folder:<id>","workspaceKind":"folder","command":"claude","env":{}}'
orca plugin dev request . loom.pickGraph --data '{"workspaceId":"folder:<id>","graph":null,"clear":true,"named":true}'   # undo
```

The hook's decision should carry `LOOM_MEMORY_GRAPH=<slug>`. With no pick, it carries
nothing: that is expected. A named read or pick never reaches the panel or the status bar.

## Check locally

```sh
orca plugin types .                 # writes .orca/types (needs the Orca desktop app's resources)
../../node_modules/.bin/tsc -p .    # type-check; @types/node comes from the repository root
orca plugin validate . && orca plugin inspect .
orca plugin test .                  # src/*.test.ts(x): loom.ts, the worker and the panel
orca plugin check .                 # renders src/panel.check.ts scenarios
```

Do not run `npm install` inside this folder: Orca refuses a plugin folder that contains
symlinks, and `node_modules/.bin` has them.

The repository's root `tsconfig.json` excludes this folder, and CI runs only the parity test
above: Orca's plugin types and test kit come with the Orca app, not from npm.
