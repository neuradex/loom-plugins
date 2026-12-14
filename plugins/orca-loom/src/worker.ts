// The plugin's worker: it reads loom-memory's files on this machine, asks Loom for the graph
// list, answers the panel, keeps the status bar item current, and adds the picked graph to the
// environment of agents Orca launches. The panel has no network or file access; this does.
//
// loom.ts keeps the credential in a Secret that nothing here returns, stores or logs; every
// message below is a fixed sentence (at most with a file path or a slug in it).
import type { OrcaWorkerApi } from 'orca/worker'
import { createHash } from 'node:crypto'
import {
  dataHome,
  exposes,
  fetchGraphs,
  GRAPH_SLUG,
  GraphsError,
  readEnrollment,
  readQueue,
  resolveProject,
  type Graphs,
  type Secret
} from './loom.ts'

export const STATUS_ITEM = 'loom-status'
/** The variable the agent.launch.before hook sets. loom-memory does not read it yet. */
export const GRAPH_ENV = 'LOOM_MEMORY_GRAPH'
/** Orca's limit for a status bar item's text. */
export const STATUS_TEXT_MAX = 64
const GRAPHS_TTL_MS = 5 * 60_000
const POLL_MS = 60_000

type Mode = LoomStatus['graphMode']
type Picked = { applied: 'none' | 'env'; message: string; status: LoomStatus }
type Workspace = NonNullable<LoomStatus['workspace']>

/** Storage key of the pick for one workspace, by the id workspace.list gives it. Its value is
 * `{ graph: string | null, account }`: null is personal memory, so no slug can be mistaken for
 * it, and `account` (see accountOf) is who picked it. */
export const pickKey = (workspaceId: string) => `pick:${workspaceId}`

/** Which Loom account a pick belongs to: a SHA-256 of the API URL and the account id, so
 * storage holds neither (a URL can carry a gateway credential in its path) and nothing
 * derived from the token. null for an enrollment with no account id (an old token-only one):
 * it cannot pick, since its picks could not be told apart from another such account's. */
function accountOf(secret: Secret | null): string | null {
  if (!secret?.userId) return null
  return createHash('sha256').update(JSON.stringify(['loom-orca pick account', secret.url, secret.userId])).digest('hex')
}

/** The stored pick, only when it is well formed, was made by `account`, and its graph reveals
 * none of the current `credentials` (a slug stored before the token changed to it). */
function storedPick(value: unknown, account: string | null, credentials: readonly string[]): { graph: string | null } | null {
  if (!account || !value || typeof value !== 'object' || !('graph' in value)) return null
  if ((value as { account?: unknown }).account !== account) return null
  const graph = (value as { graph: unknown }).graph
  if (graph === null) return { graph: null }
  return typeof graph === 'string' && GRAPH_SLUG.test(graph) && !exposes(graph, credentials) ? { graph } : null
}

/** The account whose picks apply now: loom-memory accepts its config and will use it (an
 * expired access token renews on the agent's next call; a reconnect does not). */
function currentAccount(): { account: string; credentials: string[] } | null {
  const { enrollment, secret, credentials } = readEnrollment(dataHome())
  if (enrollment.connection !== 'connected' && enrollment.connection !== 'expired') return null
  const account = accountOf(secret)
  return account ? { account, credentials } : null
}

type Row = { id: string; kind?: 'worktree' | 'folder'; name: string; path: string; hostId: string | null }
type List = { workspaces: Row[]; truncated: boolean }

/** The workspace.list row for an id Orca gives elsewhere (readContext, a launch, a dev request),
 * or null. Only the row listed under exactly that id, and only when nothing is in doubt: the
 * list is complete, exactly one row has the id, and a `folder:` id names a folder row (Orca
 * 1.4.302 lists a folder workspace as `folder:<id>`). No other row is ever borrowed, by name,
 * by a bare id or by a suffix: its path, .loom.yml and pick would belong to another workspace. */
export function workspaceRow(list: List, id: string): Row | null {
  if (list.truncated) return null
  const same = list.workspaces.filter((r) => r.id === id)
  if (same.length !== 1) return null
  const row = same[0]!
  if (id.startsWith('folder:') && row.kind !== 'folder') return null
  return row
}

/** The path in a raw worktree id (`<repo id>::<path>`), or null when `id` is not one: it holds
 * exactly one `::` with something on both sides, and is not a `folder:` or `identity:` id. */
function rawWorktreePath(id: string): string | null {
  if (id.startsWith('folder:') || id.startsWith('identity:')) return null
  const parts = id.split('::')
  return parts.length === 2 && parts[0] && parts[1] ? parts[1] : null
}

/** The identity-keyed workspace.list row a raw worktree id belongs to, or null. Orca gives
 * launches the raw id (`<repo id>::<path>`, Orca 1.4.302) and no host; the list names the
 * workspace `identity:<key>`. Used only when nothing is in doubt: the list is complete,
 * exactly one row on any host has that path, it is an identity-keyed worktree, and no other
 * row shares its id. A row listed under the raw id itself is not its identity row, so it is
 * never used. The host may be SSH or WSL: the row is still that workspace (fromRow marks it
 * not readable here). */
export function launchRow(list: List, launchId: string): Row | null {
  if (list.truncated) return null
  const path = rawWorktreePath(launchId)
  if (path === null) return null
  const same = list.workspaces.filter((r) => r.path === path)
  if (same.length !== 1) return null
  const row = same[0]!
  if (!row.id.startsWith('identity:') || row.kind === 'folder') return null
  return list.workspaces.filter((r) => r.id === row.id).length === 1 ? row : null
}

/** The row for any id Orca gives a workspace: a raw worktree id only through its identity row
 * (launchRow), anything else only as listed (workspaceRow). */
export function resolveRow(list: List, id: string): Row | null {
  return rawWorktreePath(id) === null ? workspaceRow(list, id) : launchRow(list, id)
}

/** A path Orca's desktop worker can read: the workspace is on this machine. */
function isLocal(row: { hostId: string | null; path: string }): boolean {
  if (row.hostId !== null && row.hostId !== 'local') return false
  return !/^(\\\\wsl\.localhost\\|\\\\wsl\$\\|\/\/wsl\.localhost\/)/i.test(row.path)
}

/** Which credentials a cached graph list belongs to: every token in config.json (access and
 * refresh), so a rotated token never reuses a list read and filtered for the previous ones. */
function credentialOf(secret: Secret, credentials: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify(['loom-orca graphs', secret.url, secret.userId, secret.token, [...credentials].sort()]))
    .digest('hex')
}

/** A graph list with every value that reveals one of `credentials` dropped again: a slug, its
 * label (the slug is shown instead) and the account name. Run on every answer, cached or not. */
export function scrubGraphs(value: Graphs, credentials: readonly string[]): Graphs {
  const graphs = value.graphs
    .filter((g) => g.slug === null || !exposes(g.slug, credentials))
    .map((g) => (exposes(g.label, credentials) ? { ...g, label: g.slug ?? 'Personal' } : g))
  const accountName = value.accountName !== null && exposes(value.accountName, credentials) ? null : value.accountName
  return { graphs, accountName }
}

/** A status with every shown value that reveals one of `credentials` hidden again. status()
 * runs it after its last await, with the tokens read then, so a token that rotated while the
 * status was being read (to a slug, say) is never published. */
export function scrubStatus(s: LoomStatus, credentials: readonly string[]): LoomStatus {
  const hidden = (v: string | null) => v !== null && exposes(v, credentials)
  const graphs = s.graphs && scrubGraphs({ graphs: s.graphs, accountName: null }, credentials).graphs
  return {
    ...s,
    accountName: hidden(s.accountName) ? null : s.accountName,
    userId: hidden(s.userId) ? null : s.userId,
    apiOrigin: hidden(s.apiOrigin) ? null : s.apiOrigin,
    loomYml:
      s.loomYml && hidden(s.loomYml.graph)
        ? { file: s.loomYml.file, graph: null, error: 'The graph in .loom.yml looks like a credential, so it is not shown.' }
        : s.loomYml,
    destination:
      s.destination.known && hidden(s.destination.graph)
        ? { known: false, reason: 'The graph this workspace captures to looks like a credential, so it is not shown.' }
        : s.destination,
    picked: s.picked && hidden(s.picked.graph) ? null : s.picked,
    graphs
  }
}

/** `Loom: <graph> ✓` within Orca's 64 characters, the graph cut first. */
export function statusText(graph: string, mark: string): string {
  const fixed = `Loom:  ${mark}`.length
  const room = STATUS_TEXT_MAX - fixed
  const shown = graph.length > room ? `${graph.slice(0, room - 1)}…` : graph
  return `Loom: ${shown} ${mark}`
}

export default function activate(orca: OrcaWorkerApi): void {
  let graphsCache: { credential: string; at: number; value: Graphs } | null = null
  let seq = 0
  /** Per pick key, which pickGraph request wrote it last. A request only takes back a pick it
   * wrote itself and that no newer request has written since. */
  const lastWriter = new Map<string, number>()
  let writes = 0

  async function setting<T>(key: string, fallback: T): Promise<T> {
    try {
      const value = await orca.settings.get(key)
      return (value ?? fallback) as T
    } catch {
      return fallback
    }
  }

  async function mode(): Promise<Mode> {
    // Only env and off: the plugin never writes .loom.yml (see README). An old `loom-yml`
    // value is read as off, so nothing changes behind the user's back.
    const value = await setting<string>('graphMode', 'env')
    return value === 'off' || value === 'loom-yml' ? 'off' : 'env'
  }

  async function list(): Promise<List> {
    try {
      return await orca.host.call('workspace.list', {})
    } catch {
      return { workspaces: [], truncated: true }
    }
  }

  const fromRow = (row: Row): Workspace => ({ id: row.id, name: row.name, path: row.path, hostId: row.hostId, local: isLocal(row), listed: true })

  /** The focused workspace, by the exact id readContext and workspace.list both give it (Orca
   * 1.4.259+; a folder workspace is `folder:<id>` in both). Not listed exactly once in a complete
   * list: kept by its id but treated as not on this machine, so nothing of another row is read. */
  async function focused(): Promise<Workspace | null> {
    let context: { workspaceId?: string; displayName: string } | null
    try {
      context = await orca.host.call('workspace.readContext', {})
    } catch {
      return null
    }
    if (!context?.workspaceId) return null
    // resolveRow, as named reads and launches use: a raw worktree id becomes its identity row,
    // so the pick saved here is the one a launch looks up.
    const row = resolveRow(await list(), context.workspaceId)
    return row ? fromRow(row) : { id: context.workspaceId, name: context.displayName, path: null, hostId: null, local: false, listed: false }
  }

  /** The workspace a dev request names, from workspace.list alone (focus is neither read nor
   * moved): the row listed under exactly that id, or for a raw worktree id (`<repo>::<path>`,
   * what a launch carries) its identity-keyed row (launchRow). Its `id` is always the listed
   * id, the one key its pick is stored under. null when Orca does not list it. */
  async function named(id: string): Promise<Workspace | null> {
    const row = resolveRow(await list(), id)
    return row ? fromRow(row) : null
  }

  /** The graph list for this credential. A failure drops the cached list, so an old answer (or
   * another account's) is never shown or used. */
  async function graphs(secret: Secret, credentials: readonly string[], refresh: boolean): Promise<{ value: Graphs | null; error: GraphsError | null }> {
    const credential = credentialOf(secret, credentials)
    if (graphsCache && graphsCache.credential !== credential) graphsCache = null
    if (!refresh && graphsCache && Date.now() - graphsCache.at < GRAPHS_TTL_MS) {
      return { value: scrubGraphs(graphsCache.value, credentials), error: null }
    }
    try {
      graphsCache = { credential, at: Date.now(), value: await fetchGraphs(secret, fetch, credentials) }
      return { value: scrubGraphs(graphsCache.value, credentials), error: null }
    } catch (error) {
      graphsCache = null
      return {
        value: null,
        error: error instanceof GraphsError ? error : new GraphsError('bad_answer', 'Loom sent an answer this plugin cannot read.')
      }
    }
  }

  function destinationOf(
    workspace: Workspace | null,
    loomYml: LoomStatus['loomYml'],
    installationGraph: string | null,
    isNamed: boolean
  ): LoomStatus['destination'] {
    if (!workspace) return { known: false, reason: isNamed ? 'Orca does not list that workspace.' : 'No workspace is focused.' }
    if (!workspace.local || !workspace.path) {
      return { known: false, reason: 'This workspace is not on this machine, so its .loom.yml cannot be read from here.' }
    }
    if (loomYml?.error) return { known: false, reason: loomYml.error }
    if (loomYml?.file) return { known: true, graph: loomYml.graph, source: 'loom-yml' }
    return { known: true, graph: installationGraph, source: 'installation' }
  }

  /** The status of the focused workspace, shown on the panel and the status bar. With `target`
   * (a dev request naming a workspace), that workspace's status, only returned: it never
   * reaches the panel or the status bar, and leaves `seq` alone so it cannot hold back a
   * focused read. */
  async function status(refresh = false, target?: { workspace: Workspace | null }): Promise<LoomStatus> {
    const mine = target ? seq : ++seq
    const home = dataHome()
    const { enrollment, secret, credentials } = readEnrollment(home)
    const workspace = target ? target.workspace : await focused()
    const project = workspace?.local && workspace.path ? resolveProject(workspace.path) : null
    // The real destination routes the queue; what is shown hides a graph that could reveal a
    // credential (a .loom.yml or installation graph that holds the token or a slice of it).
    const real = destinationOf(workspace, project, secret?.graph ?? null, target !== undefined)
    const hidden = (g: string | null) => g !== null && exposes(g, credentials)
    const loomYml: LoomStatus['loomYml'] =
      project && hidden(project.graph) ? { file: project.file, graph: null, error: 'The graph in .loom.yml looks like a credential, so it is not shown.' } : project
    const destination: LoomStatus['destination'] =
      real.known && hidden(real.graph) ? { known: false, reason: 'The graph this workspace captures to looks like a credential, so it is not shown.' } : real
    let connection: LoomStatus['connection'] = enrollment.connection
    let listed: Graphs | null = null
    let graphsError: string | null = null
    if (secret && connection === 'connected') {
      const answer = await graphs(secret, credentials, refresh)
      listed = answer.value
      if (answer.error) {
        graphsError = answer.error.message
        if (answer.error.kind === 'rejected') connection = 'rejected'
      }
    } else if (connection === 'expired') {
      graphsError = 'The access token has expired; loom-memory renews it the next time an agent uses Loom.'
    }
    let picked: LoomStatus['picked'] = null
    const account = enrollment.connection === 'connected' || enrollment.connection === 'expired' ? accountOf(secret) : null
    if (workspace?.listed) picked = storedPick(await orca.storage.get(pickKey(workspace.id)).catch(() => null), account, credentials)
    const graphMode = await mode()
    const result: LoomStatus = {
      seq: mine,
      checkedAt: Date.now(),
      home,
      connection,
      accountName: listed?.accountName ?? null,
      userId: enrollment.userId,
      apiOrigin: enrollment.apiOrigin,
      workspace,
      loomYml,
      destination,
      picked,
      graphMode,
      graphs: listed?.graphs ?? null,
      graphsError,
      queue: await readQueue(home, secret, secret?.graph ?? null, real.known ? real.graph : undefined)
    }
    // The tokens may have changed while this read waited (readContext, the graph list, storage,
    // the queue): everything is checked again with the tokens read now, right before each
    // publication, and with the ones it started with.
    const scrub = (s: LoomStatus) => scrubStatus(s, [...credentials, ...readEnrollment(home).credentials])
    let out = scrub(result)
    if (target) return out
    // A slower, older read must not replace a newer one on screen: checked again after the
    // status bar call, since a newer read can start and post while that call is pending.
    if (mine === seq) await showInStatusBar(out, () => readEnrollment(home).credentials)
    out = scrub(out)
    if (mine === seq) orca.panels.post('loom.status', out)
    return out
  }

  /** Shows `s` in the status bar. The tokens can change while Orca applies the update, so they
   * are read again once it returns: if the text or tooltip now reveals one, the bar is set again
   * from the status scrubbed with them, up to three times, then hidden. An older status never
   * overwrites a newer one. */
  async function showInStatusBar(s: LoomStatus, credentialsNow: () => string[]): Promise<void> {
    let shown = s
    for (let attempt = 0; attempt < 3; attempt++) {
      if (s.seq !== seq) return
      const bar = barOf(shown)
      try {
        await orca.host.call('statusBar.update', { id: STATUS_ITEM, ...bar, visible: true })
      } catch {
        return // Desktop only; a browser client or a test host without it has no status bar.
      }
      const now = credentialsNow()
      if (!exposes(bar.text, now) && !exposes(bar.tooltip, now)) return
      shown = scrubStatus(shown, now)
    }
    if (s.seq !== seq) return
    await orca.host.call('statusBar.update', { id: STATUS_ITEM, visible: false }).catch(() => undefined)
  }

  function barOf(s: LoomStatus): { text: string; tone: 'neutral' | 'warning' | 'danger'; tooltip: string } {
    const where = s.destination.known ? (s.destination.graph ?? 'personal') : '?'
    const ok = s.connection === 'connected'
    const tone = ok ? (s.graphsError ? 'warning' : 'neutral') : s.connection === 'expired' ? 'warning' : 'danger'
    const tooltip = ok
      ? `Loom: ${s.accountName ?? 'signed in'} · ${where}`
      : s.connection === 'expired'
        ? 'Loom: the access token has expired; it renews the next time an agent uses Loom.'
        : 'Loom is not signed in. Open the Loom panel to log in.'
    return { text: statusText(where, ok ? '✓' : '✗'), tone, tooltip: tooltip.slice(0, 200) }
  }

  // `workspaceId` (dev requests; the panel never sends it) reads that workspace without
  // moving focus. An id Orca does not list answers with workspace null.
  orca.panels.handle('loom.status', async (input) => {
    const refresh = input?.refresh === true
    if (typeof input?.workspaceId !== 'string') return status(refresh)
    return status(refresh, { workspace: await named(input.workspaceId) })
  })

  orca.panels.handle('loom.pickGraph', async ({ workspaceId, graph, clear, named: byName }): Promise<Picked> => {
    // The panel picks for the focused workspace it showed. A dev request may pass `named` to
    // pick for any workspace Orca lists, so a launch there can be checked without focus.
    const workspace = byName === true ? await named(workspaceId) : await focused()
    const after = () => (byName === true ? status(false, { workspace }) : status())
    const refuse = async (message: string): Promise<Picked> => ({ applied: 'none', message, status: await after() })
    // A named raw worktree id resolves to its listed id, which is then the only key used.
    if (!workspace || (byName !== true && workspace.id !== workspaceId)) {
      return refuse(
        byName === true
          ? 'Orca does not list that workspace; nothing was changed.'
          : 'The focused workspace changed before the pick arrived; nothing was changed.'
      )
    }
    if (clear) {
      lastWriter.set(pickKey(workspace.id), ++writes) // a clear is a newer write too
      await orca.storage.delete(pickKey(workspace.id))
      return { applied: 'none', message: 'The pick for this workspace was cleared.', status: await after() }
    }
    // A pick is kept only under an id workspace.list returned: an unlisted id's launches cannot
    // be told apart from another workspace's, so its pick could reach the wrong agents.
    if (!workspace.listed) return refuse('Orca does not list this workspace, so a pick for it cannot be kept; nothing was changed.')
    if ((await mode()) === 'off') return refuse("Graph selection is off in this plugin's settings; nothing was changed.")
    if (graph !== null && !GRAPH_SLUG.test(graph)) return refuse('That is not a graph slug; nothing was changed.')
    // Only a graph Loom lists for the signed-in account, checked against a fresh-enough list.
    const { secret, enrollment, credentials } = readEnrollment(dataHome())
    if (!secret || enrollment.connection !== 'connected') return refuse('Loom is not signed in; nothing was changed.')
    const account = accountOf(secret)
    if (!account) {
      return refuse('This sign-in has no Loom account id (an older token-only setup). Log in again to pick a graph; nothing was changed.')
    }
    if (graph !== null && exposes(graph, credentials)) return refuse('That graph looks like a credential; nothing was changed.')
    const listed = (await graphs(secret, credentials, false)).value
    if (!listed) return refuse('The graph list could not be loaded, so the pick cannot be checked; nothing was changed.')
    if (!listed.graphs.some((g) => g.slug === graph)) return refuse('That graph is not in your Loom graph list; nothing was changed.')
    // The list took a moment: the sign-in may have changed meanwhile (another account, a sign-out).
    const still = () => {
      const now = readEnrollment(dataHome())
      return (
        now.enrollment.connection === 'connected' &&
        accountOf(now.secret) === account &&
        now.secret?.token === secret.token &&
        (graph === null || !exposes(graph, now.credentials))
      )
    }
    if (!still()) return refuse('The Loom sign-in changed while the graph list loaded; nothing was changed.')
    const key = pickKey(workspace.id)
    // Takes a stored pick back. A failed delete is overwritten with a value storedPick never
    // accepts (not null, which is personal memory); only if that fails too does the slug stay,
    // and the reply says so. storedPick still refuses a slug that reveals a credential.
    const write = ++writes
    const takeBack = async (): Promise<Picked> => {
      // A newer request stored its own pick for this workspace meanwhile: that one stays.
      if (lastWriter.get(key) !== write) {
        return refuse('The Loom sign-in changed while the pick was saved; a newer pick for this workspace replaced it.')
      }
      let gone = await orca.storage.delete(key).then(() => true, () => false)
      if (!gone && lastWriter.get(key) !== write) {
        return refuse('The Loom sign-in changed while the pick was saved; a newer pick for this workspace replaced it.')
      }
      if (!gone) gone = await orca.storage.set(key, { revoked: true }).then(() => true, () => false)
      return refuse(
        gone
          ? 'The Loom sign-in changed while the pick was saved; the pick was not kept.'
          : 'The Loom sign-in changed while the pick was saved, and the pick could not be removed; it will not be used while it matches a credential.'
      )
    }
    // Stored only once it is checked, so a refused pick never reaches a later launch.
    lastWriter.set(key, write)
    await orca.storage.set(key, { graph, account })
    // The sign-in can change while storage writes or while the reply's status is read: checked
    // after each, with no await between the last check and the reply. The reply never names the
    // slug, so it cannot echo one that has just become a credential.
    if (!still()) return takeBack()
    const shown = await after()
    if (!still()) return takeBack()
    return {
      applied: 'env',
      message: `New agents in this workspace should start with ${GRAPH_ENV} set to the picked graph (not yet checked on a real Orca launch). loom-memory does not read it yet, so capture is unchanged.`,
      status: shown
    }
  })

  // Adds the picked graph to the launch environment, for the account that picked it. The pick
  // is read only under the launch's workspace.list row id (resolveRow): the id itself when it
  // is listed, a raw worktree id's identity row. Whenever anything is missing or fails, the
  // launch goes on unchanged.
  orca.hooks.on('agent.launch.before', async (event, next) => {
    if (!event.workspaceId) return next(event)
    let pick: { graph: string | null } | null = null
    let current: { account: string; credentials: string[] } | null = null
    try {
      if ((await mode()) !== 'env') return next(event)
      current = currentAccount()
      if (!current) return next(event)
      const row = resolveRow(await orca.host.call('workspace.list', {}), event.workspaceId)
      if (!row) return next(event)
      pick = storedPick(await orca.storage.get(pickKey(row.id)), current.account, current.credentials)
    } catch {
      return next(event)
    }
    if (!pick) return next(event)
    // Checked again with no await before next(): the token may have rotated while the list or
    // storage answered, and a slug that now reveals a credential must not reach the agent.
    const now = currentAccount()
    if (!now || now.account !== current.account) return next(event)
    if (pick.graph !== null && exposes(pick.graph, now.credentials)) return next(event)
    return next({ ...event, env: { ...event.env, [GRAPH_ENV]: pick.graph ?? '' } })
  })

  orca.events.on('workspace.changed', async () => {
    await status().catch(() => undefined)
  })

  orca.commands.register('loom.status', async () => {
    const s = await status(true)
    if (s.connection !== 'connected') return `Loom: ${s.connection.replace('_', ' ')}.`
    const where = s.destination.known ? (s.destination.graph ?? 'personal') : 'unknown'
    return `Loom: ${s.accountName ?? s.userId ?? 'signed in'} · graph ${where} · ${s.queue.events ?? '?'} queued`
  })

  // A plugin with main and status bar items keeps its worker running while it is enabled.
  void status().catch(() => undefined)
  const timer = setInterval(() => void status().catch(() => undefined), POLL_MS)
  timer.unref?.()
  stopTimer = () => clearInterval(timer)
}

let stopTimer: (() => void) | null = null

export function deactivate(): void {
  stopTimer?.()
  stopTimer = null
}
