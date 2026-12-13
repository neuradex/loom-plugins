# Loom for Orca (spike)

An Orca plugin (`loom-orca`) that shows the state of the **loom-memory** agent plugin
(`plugins/loom-memory`) inside Orca. Research quality: it is not released.

- **Panel** (`src/panel.tsx`, components UI, right sidebar "Loom"): whether loom-memory is
  signed in and as whom, which graph this workspace captures to (nearest `.loom.yml`, as
  loom-memory finds it), the graphs you can pick, queued records and the last upload.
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
    found by the id the launch carries; for an identity-keyed workspace (listed as
    `identity:…`) Orca passes the raw worktree id `<repo id>::<path>`, which is matched to the
    one listed row with that path (Orca 1.4.302's source; not yet seen on a real launch). With
    no match, or two, the launch is left unchanged.
  - `loom-yml`: writes `graph` into `<workspace>/.loom.yml` only, with the same `yaml` library
    and output as loom-memory (comments kept, values quoted), under loom-memory's
    `capture.lock`. When the workspace has no file of its own but a parent folder's
    `.loom.yml` applies, the new file starts as a copy of it, so the inherited settings keep
    applying there (the parent file is not changed; `/loom-memory:switch` would edit the
    parent file itself). Refuses symlinks, broken files, a result over loom-memory's 64 KiB,
    a `graph` value with a YAML anchor, and workspaces on another host.
  - `off`.
  A pick is stored only after it applied, and only for a graph Loom lists for this account.
  It is kept with the account that made it (API URL and account id, nothing from the token)
  and applies only while that account is signed in; a token-only sign-in with no account id
  cannot pick.
- `vendor/yaml.js` is the `yaml` package loom-memory uses, bundled by
  `scripts/build-orca-loom-vendor.mjs` (`npm run build`; CI checks it is current).
- `tests/orca-loom-parity.test.ts` (repository root, run by CI) checks the rules copied from
  loom-memory (`config.json` rules, queue key, `.loom.yml` reading and writing, the lock) against
  loom-memory's own functions.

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
