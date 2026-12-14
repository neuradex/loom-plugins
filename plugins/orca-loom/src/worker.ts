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
export const DEFAULT_LOGIN_URL = 'https://withloom.ai/login'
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

/** The stored pick, only when it is well formed and was made by `account`. */
function storedPick(value: unknown, account: string | null): { graph: string | null } | null {
  if (!account || !value || typeof value !== 'object' || !('graph' in value)) return null
  if ((value as { account?: unknown }).account !== account) return null
  const graph = (value as { graph: unknown }).graph
  if (graph === null) return { graph: null }
  return typeof graph === 'string' && GRAPH_SLUG.test(graph) ? { graph } : null
}

/** The account whose picks apply now: loom-memory accepts its config and will use it (an
 * expired access token renews on the agent's next call; a reconnect does not). */
function currentAccount(): string | null {
  const { enrollment, secret } = readEnrollment(dataHome())
  if (enrollment.connection !== 'connected' && enrollment.connection !== 'expired') return null
  return accountOf(secret)
}

type Row = { id: string; kind?: 'worktree' | 'folder'; name: string; path: string; hostId: string | null }
type List = { workspaces: Row[]; truncated: boolean }

/** The workspace.list row for an id Orca gives elsewhere (readContext, a launch, a dev request),
 * or null. The exact id first. A folder workspace is named `folder:<id>` there but is listed
 * under another id (seen on Orca 1.4.302), so for `folder:<id>`, when the list is complete:
 * the one folder row whose id is `<id>` or ends in `:<id>`, else, given the name readContext
 * shows, the one folder row with that name. Anything ambiguous: null. */
export function workspaceRow(list: List, id: string, displayName?: string): Row | null {
  const exact = list.workspaces.find((r) => r.id === id)
  if (exact) return exact
  if (!id.startsWith('folder:') || list.truncated) return null
  const key = id.slice('folder:'.length)
  if (!key) return null
  const folders = list.workspaces.filter((r) => r.kind === 'folder')
  const byId = folders.filter((r) => r.id === key || r.id.endsWith(`:${key}`))
  if (byId.length === 1) return byId[0]!
  if (byId.length > 1 || !displayName) return null
  const byName = folders.filter((r) => r.name === displayName)
  return byName.length === 1 ? byName[0]! : null
}

/** The identity-keyed workspace.list row a launch belongs to, or null. Orca gives launches the
 * raw worktree id (`<repo id>::<path>`, Orca 1.4.302) and no host; the list names an
 * identity-keyed workspace `identity:<key>`. The row is used only when nothing is in doubt:
 * the list is complete, the raw id holds exactly one `::`, exactly one row anywhere has that
 * path, and that row is identity-keyed and on this machine. Anything else: null, and the
 * launch is left unchanged. */
export function launchRow(list: List, launchId: string): Row | null {
  if (list.truncated) return null
  const parts = launchId.split('::')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null
  const same = list.workspaces.filter((r) => r.path === parts[1])
  if (same.length !== 1) return null
  const row = same[0]!
  return row.id.startsWith('identity:') && isLocal(row) ? row : null
}

/** A path Orca's desktop worker can read: the workspace is on this machine. */
function isLocal(row: { hostId: string | null; path: string }): boolean {
  if (row.hostId !== null && row.hostId !== 'local') return false
  return !/^(\\\\wsl\.localhost\\|\\\\wsl\$\\|\/\/wsl\.localhost\/)/i.test(row.path)
}

/** Which credential a cached graph list belongs to. */
function credentialOf(secret: Secret): string {
  return createHash('sha256')
    .update(JSON.stringify([secret.url, secret.userId ?? secret.token]))
    .digest('hex')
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

  async function loginUrl(): Promise<string> {
    const value = await setting<string>('loginUrl', DEFAULT_LOGIN_URL)
    try {
      return new URL(value).protocol === 'https:' ? value : DEFAULT_LOGIN_URL
    } catch {
      return DEFAULT_LOGIN_URL
    }
  }

  async function list(): Promise<List> {
    try {
      return await orca.host.call('workspace.list', {})
    } catch {
      return { workspaces: [], truncated: true }
    }
  }

  /** A workspace by the id Orca gives it, matched to its workspace.list row (workspaceRow).
   * `id` stays the id given: picks are stored under it, and a launch in that workspace carries
   * the same id. Not listed (a truncated list, say): treated as not on this machine. */
  async function workspaceOf(id: string, displayName: string | undefined): Promise<Workspace> {
    const row = workspaceRow(await list(), id, displayName)
    if (!row) return { id, name: displayName ?? id, path: null, hostId: null, local: false }
    return { id, name: row.name, path: row.path, hostId: row.hostId, local: isLocal(row) }
  }

  /** The focused workspace (Orca 1.4.259+ gives readContext and workspace.list the same id for
   * a worktree; a folder workspace is matched by workspaceRow). */
  async function focused(): Promise<Workspace | null> {
    let context: { workspaceId?: string; displayName: string } | null
    try {
      context = await orca.host.call('workspace.readContext', {})
    } catch {
      return null
    }
    if (!context?.workspaceId) return null
    return workspaceOf(context.workspaceId, context.displayName)
  }

  /** The workspace a dev request names, without moving focus: the focused one when it is that
   * id (so a folder workspace keeps its name match), else only a listed one. null when it is
   * neither, so nothing is read or stored for an id Orca does not know. */
  async function named(id: string): Promise<Workspace | null> {
    const current = await focused()
    if (current?.id === id) return current
    const row = workspaceRow(await list(), id)
    return row ? { id, name: row.name, path: row.path, hostId: row.hostId, local: isLocal(row) } : null
  }

  /** The graph list for this credential. A failure drops the cached list, so an old answer (or
   * another account's) is never shown or used. */
  async function graphs(secret: Secret, refresh: boolean): Promise<{ value: Graphs | null; error: GraphsError | null }> {
    const credential = credentialOf(secret)
    if (graphsCache && graphsCache.credential !== credential) graphsCache = null
    if (!refresh && graphsCache && Date.now() - graphsCache.at < GRAPHS_TTL_MS) return { value: graphsCache.value, error: null }
    try {
      graphsCache = { credential, at: Date.now(), value: await fetchGraphs(secret) }
      return { value: graphsCache.value, error: null }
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
    installationGraph: string | null
  ): LoomStatus['destination'] {
    if (!workspace) return { known: false, reason: 'No workspace is focused.' }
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
    const { enrollment, secret } = readEnrollment(home)
    const workspace = target ? target.workspace : await focused()
    const loomYml = workspace?.local && workspace.path ? resolveProject(workspace.path) : null
    const destination = destinationOf(workspace, loomYml, enrollment.graph)
    let connection: LoomStatus['connection'] = enrollment.connection
    let listed: Graphs | null = null
    let graphsError: string | null = null
    if (secret && connection === 'connected') {
      const answer = await graphs(secret, refresh)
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
    if (workspace) picked = storedPick(await orca.storage.get(pickKey(workspace.id)).catch(() => null), account)
    const graphMode = await mode()
    const result: LoomStatus = {
      seq: mine,
      checkedAt: Date.now(),
      home,
      connection,
      accountName: listed?.accountName ?? null,
      userId: enrollment.userId,
      apiOrigin: enrollment.apiOrigin,
      loginUrl: await loginUrl(),
      workspace,
      loomYml,
      destination,
      picked,
      graphMode,
      graphs: listed?.graphs ?? null,
      graphsError,
      queue: await readQueue(home, secret, enrollment.graph, destination.known ? destination.graph : undefined)
    }
    // A slower, older read must not replace a newer one on screen: checked again after the
    // status bar call, since a newer read can start and post while that call is pending.
    if (target) return result
    if (mine === seq) await showInStatusBar(result)
    if (mine === seq) orca.panels.post('loom.status', result)
    return result
  }

  async function showInStatusBar(s: LoomStatus): Promise<void> {
    if (s.seq !== seq) return
    const where = s.destination.known ? (s.destination.graph ?? 'personal') : '?'
    const ok = s.connection === 'connected'
    const tone = ok ? (s.graphsError ? 'warning' : 'neutral') : s.connection === 'expired' ? 'warning' : 'danger'
    const tooltip = ok
      ? `Loom: ${s.accountName ?? 'signed in'} · ${where}`
      : s.connection === 'expired'
        ? 'Loom: the access token has expired; it renews the next time an agent uses Loom.'
        : 'Loom is not signed in. Open the Loom panel to log in.'
    try {
      await orca.host.call('statusBar.update', {
        id: STATUS_ITEM,
        text: statusText(where, ok ? '✓' : '✗'),
        tone,
        tooltip: tooltip.slice(0, 200)
      })
    } catch {
      // Desktop only; a browser client or a test host without it has no status bar.
    }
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
    if (!workspace || workspace.id !== workspaceId) {
      return refuse(
        byName === true
          ? 'Orca does not list that workspace; nothing was changed.'
          : 'The focused workspace changed before the pick arrived; nothing was changed.'
      )
    }
    if (clear) {
      await orca.storage.delete(pickKey(workspace.id))
      return { applied: 'none', message: 'The pick for this workspace was cleared.', status: await after() }
    }
    if ((await mode()) === 'off') return refuse("Graph selection is off in this plugin's settings; nothing was changed.")
    if (graph !== null && !GRAPH_SLUG.test(graph)) return refuse('That is not a graph slug; nothing was changed.')
    // Only a graph Loom lists for the signed-in account, checked against a fresh-enough list.
    const { secret, enrollment } = readEnrollment(dataHome())
    if (!secret || enrollment.connection !== 'connected') return refuse('Loom is not signed in; nothing was changed.')
    const account = accountOf(secret)
    if (!account) {
      return refuse('This sign-in has no Loom account id (an older token-only setup). Log in again to pick a graph; nothing was changed.')
    }
    const listed = (await graphs(secret, false)).value
    if (!listed) return refuse('The graph list could not be loaded, so the pick cannot be checked; nothing was changed.')
    if (!listed.graphs.some((g) => g.slug === graph)) return refuse('That graph is not in your Loom graph list; nothing was changed.')
    // The list took a moment: the sign-in may have changed meanwhile (another account, a sign-out).
    const still = () => {
      const now = readEnrollment(dataHome())
      return now.enrollment.connection === 'connected' && accountOf(now.secret) === account
    }
    if (!still()) return refuse('The Loom sign-in changed while the graph list loaded; nothing was changed.')
    // Stored only once it is checked, so a refused pick never reaches a later launch.
    await orca.storage.set(pickKey(workspace.id), { graph, account })
    return {
      applied: 'env',
      message: `New agents in this workspace should start with ${GRAPH_ENV}=${graph ?? ''} (not yet checked on a real Orca launch). loom-memory does not read it yet, so capture is unchanged.`,
      status: await after()
    }
  })

  // Adds the picked graph to the launch environment, for the account that picked it. The pick
  // is found by the launch's own id, else by its workspace.list row (launchRow). Whenever
  // anything is missing or fails, the launch goes on unchanged.
  orca.hooks.on('agent.launch.before', async (event, next) => {
    if (!event.workspaceId) return next(event)
    let pick: { graph: string | null } | null = null
    try {
      if ((await mode()) !== 'env') return next(event)
      const account = currentAccount()
      if (!account) return next(event)
      pick = storedPick(await orca.storage.get(pickKey(event.workspaceId)), account)
      if (!pick) {
        const rows = await orca.host.call('workspace.list', {})
        // A raw worktree id (launchRow), or a folder workspace's `folder:<id>` whose pick was
        // made by a dev request under its listed id (workspaceRow, by id only: no name here).
        const row = launchRow(rows, event.workspaceId) ?? workspaceRow(rows, event.workspaceId)
        if (row && row.id !== event.workspaceId) pick = storedPick(await orca.storage.get(pickKey(row.id)), account)
      }
    } catch {
      return next(event)
    }
    if (!pick) return next(event)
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
