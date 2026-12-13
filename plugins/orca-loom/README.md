# Loom for Orca (spike)

An Orca plugin (`loom-orca`) that shows the state of the **loom-memory** agent plugin
(`plugins/loom-memory`) inside Orca. Research quality: it is not released.

- **Panel** (`src/panel.tsx`, components UI, right sidebar "Loom"): whether loom-memory is
  signed in and as whom, which graph this workspace captures to (nearest `.loom.yml`, as
  loom-memory finds it), the graphs you can pick, queued records and the last upload.
  A **Log in** button opens the login page (setting `loginUrl`), only when pressed.
- **Status bar** item `Loom: <graph> ✓/✗`; pressing it toggles the right sidebar.
- **Worker** (`src/worker.ts`, `src/loom.ts`): reads `LOOM_MEMORY_HOME` or
  `~/.loom/agent-memory` (`config.json`, `accounts/*/capture.sqlite` read-only), and asks
  Loom for `list_graphs` with loom-memory's access token. The token stays in the worker's
  memory: it is never returned to the panel, stored, logged or put into an error. An expired
  token is not refreshed here (only loom-memory rotates it).
- **Graph pick** (setting `graphMode`):
  - `env` (default): an `agent.launch.before` hook starts new agents in that workspace with
    `LOOM_MEMORY_GRAPH=<slug>` (`""` = personal). loom-memory does not read it yet.
  - `loom-yml`: writes `graph:` into the workspace's `.loom.yml` (nearest existing one, else
    the workspace root), keeping the other lines. Only for workspaces on this machine.
  - `off`.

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

The repository's root `tsconfig.json` excludes this folder, and CI does not check it: Orca's
plugin types and test kit come with the Orca app, not from npm.
