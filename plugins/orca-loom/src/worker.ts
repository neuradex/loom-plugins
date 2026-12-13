// The plugin's worker: it reads loom-memory's files on this machine, asks Loom for the graph
// list, answers the panel, keeps the status bar item current, and adds the picked graph to the
// environment of agents Orca launches. The panel has no network or file access; this does.
//
// loom.ts keeps the credential in a Secret that nothing here returns, stores or logs; every
// message below is a fixed sentence (at most with a file path or a slug in it).
import type { OrcaWorkerApi } from 'orca/worker'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import {
  dataHome,
  fetchGraphs,
  GRAPH_SLUG,
  GraphsError,
  readEnrollment,
  readQueue,
  resolveProject,
  writeWorkspaceGraph,
  WriteRefusedError,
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
type Picked = { applied: 'none' | 'env' | 'loom-yml'; file?: string; message: string; status: LoomStatus }
type Workspace = NonNullable<LoomStatus['workspace']>

/** Storage key of the pick for one workspace, by the exact id Orca gives it. Its value is
 * `{ graph: string | null }`: null is personal memory, so no slug can be mistaken for it. */
export const pickKey = (workspaceId: string) => `pick:${workspaceId}`

function storedPick(value: unknown): { graph: string | null } | null {
  if (!value || typeof value !== 'object' || !('graph' in value)) return null
  const graph = (value as { graph: unknown }).graph
  if (graph === null) return { graph: null }
  return typeof graph === 'string' && GRAPH_SLUG.test(graph) ? { graph } : null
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
    const value = await setting<string>('graphMode', 'env')
    return value === 'off' || value === 'loom-yml' ? value : 'env'
  }

  async function loginUrl(): Promise<string> {
    const value = await setting<string>('loginUrl', DEFAULT_LOGIN_URL)
    try {
      return new URL(value).protocol === 'https:' ? value : DEFAULT_LOGIN_URL
    } catch {
      return DEFAULT_LOGIN_URL
    }
  }

  /** The focused workspace, matched to its workspace.list row by the exact id Orca gives both
   * (Orca 1.4.259+). A row that is not listed (a truncated list, say) is treated as remote. */
  async function focused(): Promise<Workspace | null> {
    let context: { workspaceId?: string; displayName: string } | null
    try {
      context = await orca.host.call('workspace.readContext', {})
    } catch {
      return null
    }
    if (!context?.workspaceId) return null
    let rows: { id: string; name: string; path: string; hostId: string | null }[] = []
    try {
      rows = (await orca.host.call('workspace.list', {})).workspaces
    } catch {
      rows = []
    }
    const row = rows.find((r) => r.id === context.workspaceId)
    if (!row) return { id: context.workspaceId, name: context.displayName, path: null, hostId: null, local: false }
    return { id: row.id, name: row.name, path: row.path, hostId: row.hostId, local: isLocal(row) }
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

  async function status(refresh = false): Promise<LoomStatus> {
    const mine = ++seq
    const home = dataHome()
    const { enrollment, secret } = readEnrollment(home)
    const workspace = await focused()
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
    if (workspace) picked = storedPick(await orca.storage.get(pickKey(workspace.id)).catch(() => null))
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
      writeTarget: graphMode === 'loom-yml' && workspace?.local && workspace.path ? join(workspace.path, '.loom.yml') : null,
      graphs: listed?.graphs ?? null,
      graphsError,
      queue: await readQueue(home, secret, enrollment.graph, destination.known ? destination.graph : undefined)
    }
    // A slower, older read must not replace a newer one on screen.
    if (mine === seq) {
      await showInStatusBar(result)
      orca.panels.post('loom.status', result)
    }
    return result
  }

  async function showInStatusBar(s: LoomStatus): Promise<void> {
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

  orca.panels.handle('loom.status', async (input) => status(input?.refresh === true))

  orca.panels.handle('loom.pickGraph', async ({ workspaceId, graph, clear }): Promise<Picked> => {
    const refuse = async (message: string): Promise<Picked> => ({ applied: 'none', message, status: await status() })
    const workspace = await focused()
    if (!workspace || workspace.id !== workspaceId) {
      return refuse('The focused workspace changed before the pick arrived; nothing was changed.')
    }
    if (clear) {
      await orca.storage.delete(pickKey(workspace.id))
      return { applied: 'none', message: 'The pick for this workspace was cleared.', status: await status() }
    }
    const how = await mode()
    if (how === 'off') return refuse("Graph selection is off in this plugin's settings; nothing was changed.")
    if (graph !== null && !GRAPH_SLUG.test(graph)) return refuse('That is not a graph slug; nothing was changed.')
    // Only a graph Loom lists for the signed-in account, checked against a fresh-enough list.
    const { secret, enrollment } = readEnrollment(dataHome())
    if (!secret || enrollment.connection !== 'connected') return refuse('Loom is not signed in; nothing was changed.')
    const listed = (await graphs(secret, false)).value
    if (!listed) return refuse('The graph list could not be loaded, so the pick cannot be checked; nothing was changed.')
    if (!listed.graphs.some((g) => g.slug === graph)) return refuse('That graph is not in your Loom graph list; nothing was changed.')
    let file: string | undefined
    if (how === 'loom-yml') {
      if (!workspace.local || !workspace.path) {
        return refuse('This workspace is not on this machine, so its .loom.yml cannot be written from here; nothing was changed.')
      }
      try {
        file = await writeWorkspaceGraph(dataHome(), workspace.path, graph)
      } catch (error) {
        // loom.ts's own sentences (a path at most); anything else gets a fixed one.
        return refuse(error instanceof WriteRefusedError ? error.message : '.loom.yml could not be written; nothing was changed.')
      }
      orca.log('wrote the graph to a workspace .loom.yml')
    }
    // Stored only once it applied, so a refused pick never reaches a later launch.
    await orca.storage.set(pickKey(workspace.id), { graph })
    const label = graph ?? 'personal memory'
    if (file) {
      return {
        applied: 'loom-yml',
        file,
        message: `Wrote ${file}. New agent sessions here capture to ${label}; running sessions keep the graph they started with.`,
        status: await status()
      }
    }
    return {
      applied: 'env',
      message: `New agents in this workspace start with ${GRAPH_ENV}=${graph ?? ''}. loom-memory does not read it yet, so capture is unchanged.`,
      status: await status()
    }
  })

  // Adds the picked graph to the launch environment. The pick is looked up by the exact id the
  // launch carries; Orca gives launches the raw worktree id, which differs from the listed id
  // for identity-keyed workspaces, and then nothing is found and the launch is left unchanged.
  orca.hooks.on('agent.launch.before', async (event, next) => {
    if (!event.workspaceId) return next(event)
    let pick: { graph: string | null } | null = null
    try {
      if ((await mode()) !== 'env') return next(event)
      pick = storedPick(await orca.storage.get(pickKey(event.workspaceId)))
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
