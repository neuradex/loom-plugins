# Loom for Orca

An Orca plugin (`loom-orca`, version 1.0.0) that shows the state of the **loom-memory** agent plugin
(`plugins/loom-memory`) inside Orca.

- **Panel** (`src/panel.tsx`, components UI, right sidebar "Loom"): whether loom-memory is
  signed in and as whom, which graph this workspace captures to (nearest `.loom.yml`, as
  loom-memory finds it), the graphs you can pick, queued records, and the last upload for
  this workspace's graph and for any graph of the account ("unknown" when it could not be
  read, "none yet" only when it was read and nothing has uploaded).
- **Workspace matching.** A workspace is read only through the `workspace.list` row listed
  under exactly its id (Orca 1.4.302 lists a folder workspace as `folder:<id>`, the id
  readContext and launches give it). A truncated list, two rows with that id, or a `folder:` id
  on a non-folder row leave it unknown: no other row is borrowed by name, bare id or suffix.
  A raw worktree id `<repo>::<path>` (what a launch carries) resolves only through its own
  `identity:` row: the one row on any host at that path, an identity-keyed worktree whose id
  no other row shares. It may be on SSH or a WSL path (then it is shown as not readable from
  here). A pick is stored only under an id `workspace.list` returned, clearing it removes it,
  and a launch reads only the pick under its resolved row's id.
- **Last upload, any graph** is the newest upload across the graphs loom-memory drains for
  this account, the same whichever workspace is shown, and "unknown" if any of those stores
  could not be read.
- **Log in** signs loom-memory itself in (loom-memory 0.4.6 or later). Nothing runs before the
  press. A press asks the worker for the link of loom-memory's loopback login listener
  (`http://127.0.0.1:<port>/login/<key>`) and opens it with `shell.openExternal`; in the browser,
  loom-memory's listener sends the person to Loom and saves the sign-in to `config.json`.
  - The link is read at each press from the `login.json` loom-memory keeps in its data folder,
    and handed out only while that listener answers its own `/status` with the same id and still
    takes a new sign-in. Nothing is cached, so a link never outlives its listener, and a listener
    another session started in its place is the one used.
  - Only when no listener is running does the press run loom-memory's `cli.js login` (one at a
    time) to start one, with a minimal environment (`PATH`, `HOME` and the like,
    `ELECTRON_RUN_AS_NODE=1`, `LOOM_MEMORY_HOME` with symlinks resolved, and
    and `LOOM_MEMORY_API_URL` exactly as Orca has it, empty included, or not at all when unset;
    loom-memory alone decides which issuer applies and whether the value is valid). The command is
    stopped once its link line is read (SIGTERM, then SIGKILL after 2 seconds), and on
    deactivate. If starting it took longer than Orca allows after a press, the panel asks for
    another press, which finds the listener running.
  - `cli.js` is the loom-memory Claude Code has enabled for this user (exactly one
    `loom-memory@<marketplace>` set to true in `enabledPlugins` of its `settings.json`, under
    `CLAUDE_CONFIG_DIR` or `~/.claude`), at that name's user-scope install in
    `installed_plugins.json`, and only when its `dist/cli.js`, symlinks resolved, is inside
    Claude Code's `plugins/cache`. `LOOM_MEMORY_CLI` (an absolute path) overrides that for
    development, and the panel says so next to Log in. With two user-scope install records for
    the enabled name, none is run.
  - The worker hands the link only to a request carrying the one-use key it posted to that panel,
    so a request with no panel open (`orca plugin dev request`) never gets it. The link holds a
    secret key: it is never drawn, posted, stored or logged.
  - The worker sees the sign-in through the folder watcher plus a check every 2 seconds for up to
    15 minutes after the press, and posts a signed-in status, so the panel shows **Signed in** by
    itself.
  - While Log in is offered, including on the line that asks you to finish in the browser, the panel
    says that signing in here can make an existing sign-in on another computer need to sign in
    again. That sentence was held until this release. It was not re-checked with a live sign-in
    while preparing 1.0.0.
  - Log in is offered only when signed out or when loom-memory marked the sign-in for renewal
    (`reconnect_needed`, which its login signs in again for). While Loom refuses a sign-in that
    looks valid here (`rejected`), loom-memory 0.4.6 still counts it as signed in and would not
    start a new one, so the panel shows no Log in and says what repairs it: loom-memory renews the
    token, or marks the sign-in for renewal, the next time an agent uses Loom, and the panel
    follows by itself. An unreadable `config.json` (`config_error`) shows no Log in either.
- **Status bar** item `Loom: <graph> ✓/✗`; pressing it toggles the right sidebar.
- **Worker** (`src/worker.ts`, `src/loom.ts`): reads `LOOM_MEMORY_HOME` or
  `~/.loom/agent-memory` (`config.json`, and this account's `accounts/*/capture.sqlite`
  read-only), and asks Loom for `list_graphs` with loom-memory's access token, only at a URL
  loom-memory itself accepts. The token stays in the worker's memory: it is never returned to
  the panel, stored, logged or put into an error, and text from Loom's answers is shown only
  when it cannot be a credential. Nothing shown (account id, API origin, `.loom.yml` or
  installation graph, graph slugs, picks) may contain the access or refresh token in any
  case, or share a run of 8 or more characters with one: such a value is hidden, and a hidden
  installation graph still routes the queue. The graph list is cached per access and refresh
  token and checked again on every answer, cached or not. A pick, and a launch's environment,
  are checked against the tokens once more after the last host call, so a token that rotates
  meanwhile never lets its slug be stored, echoed or injected. Every status is checked again
  with the tokens read after its last await, before it is shown. The status bar is updated
  one call at a time; after each update, and whenever loom-memory's folder changes (a file
  watcher) or the poll runs, what it shows is checked against the tokens read then and, if it
  reveals one, replaced with fixed text (and hidden after two tries, text and tooltip too).
  Each replacement is checked against the tokens read after it was sent; the last resort is
  empty text and tooltip, which no token can match. A folder change hides a revealing bar at
  once with empty text, without waiting behind an update whose reply is still pending. If the
  folder does not exist yet, its nearest existing parent is watched until it appears; its
  parent is watched too, so a folder renamed and recreated at the same path is watched again.
  When the path is a symlink, its target and the target's parent are watched as well, so a
  replaced target is watched again.
  Every bar update is checked against the tokens read as it is sent: one that would show a token
  draws fixed text in both text and tooltip instead (Orca keeps a field an update leaves out).
  A write to a pick that fails also removes the pick already stored if its slug has meanwhile
  become a token, counting a token seen before that removal's read, so rotating it away
  mid-read does not keep (or launch) the pick. From the moment that removal starts, and
  for as long as the worker runs, a launch never uses a slug of that pick (stored, or read before
  the removal) that reveals a token it saw, though the token has rotated away; other slugs are
  not affected. A pick's reply never names the
  slug; a pick taken back is deleted, or overwritten if the delete fails, and the reply says
  plainly when neither worked. Requests are numbered as they start and writes to one pick run
  one at a time: a request never writes over, or takes back, a pick a newer request (or a
  clear) stored, and a failed write is no pick at all. An expired token is not refreshed here (only loom-memory
  rotates it); the panel says it has expired.
- **Graph pick** (setting `graphMode`):
  - `env` (default): an `agent.launch.before` hook starts new agents in that workspace with
    `LOOM_MEMORY_GRAPH=<slug>` (`""` = personal) and `LOOM_MEMORY_GRAPH_ROOT=<the workspace's
    real path>` (symlinks resolved). loom-memory 0.6.0 lets the graph outrank `.loom.yml` only
    inside that root. The root is added only with the graph, and left out when the workspace has
    no absolute path on this machine that resolves (empty, relative, another host, missing,
    unreadable); a root already in the launch is then dropped. The pick is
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

## Install

Orca installs this plugin from `orca-catalog.json` at the repository root. That file lists only
`neuradex.loom-orca`. Its `source.path` is `plugins/orca-loom`, so the pinned commit installs this
directory and not `plugins/loom-memory`. The release is the commit named in the catalog. There is
no `vX.Y.Z` tag for it, so the repository's newest version tag (loom-memory's) stays as it is.

`source.ref` is this release branch, `laptise/orca-loom-1.0.0`, because the pinned commit is on
that branch and not yet on `main`. `catalog add --ref` chooses the branch whose tip holds
`orca-catalog.json`. Changing `source.ref` does not change that. `source.ref` is the branch Orca
fetches when it checks out the pinned commit.

Until this commit is on `main`:

```sh
orca plugin catalog add neuradex/loom-plugins --ref laptise/orca-loom-1.0.0
orca plugin install neuradex.loom-orca
```

After this is merged, change `source.ref` to `main` before deleting `laptise/orca-loom-1.0.0`.
Adding the catalog is then:

```sh
orca plugin catalog add neuradex/loom-plugins
orca plugin install neuradex.loom-orca
```

A plugin that runs code stops at `approval_required` and prints the `--approve` command for that
version, those files and that access. This release was not installed on a host: the machine that
prepared it has no plugin service.

Picking a graph still only sets `LOOM_MEMORY_GRAPH` and `LOOM_MEMORY_GRAPH_ROOT` for the next
agent in that workspace. Tests cover that hook. It has not been checked on a real Orca launch.

## Check the graph env without moving focus

The panel picks only for the focused workspace. A dev request can read and pick for any
workspace Orca lists, without reading or moving focus: pass its listed id (`identity:…`,
`folder:<id>`), or a raw worktree id `<repo>::<path>` as a launch carries it (it resolves to
its `identity:` row, whose id is then the pick's key). Then run the launch hook for it:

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
