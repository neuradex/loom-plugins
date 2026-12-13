// The plugin's worker: it reads loom-memory's files on this machine, asks Loom for the graph
// list, answers the panel, keeps the status bar item current, and adds the picked graph to the
// environment of agents Orca launches. The panel has no network or file access; this does.
//
// Never log, store or return loom-memory's token: loom.ts keeps it inside its own functions.
import type { OrcaWorkerApi } from 'orca/worker'
import { join } from 'node:path'
import {
  dataHome,
  fetchGraphs,
  GRAPH_SLUG,
  readEnrollment,
  readQueue,
  resolveProject,
  writeGraphLine,
  type Graphs
} from './loom.ts'

export const STATUS_ITEM = 'loom-status'
export const DEFAULT_LOGIN_URL = 'https://withloom.ai/login'
/** The variable the agent.launch.before hook sets. loom-memory does not read it yet. */
export const GRAPH_ENV = 'LOOM_MEMORY_GRAPH'
const GRAPHS_TTL_MS = 5 * 60_000
const POLL_MS = 60_000

type Mode = LoomStatus['graphMode']
type WorkspaceRow = { id: string; name: string; path: string; branch: string | null; hostId: string | null }

/** Storage key of the graph picked for one workspace ('personal' or a slug). Not a secret. */
const pickKey = (workspaceId: string) => `pick:${workspaceId}`

/** A path Orca's desktop worker can read: the workspace is on this machine. */
function isLocal(row: { hostId: string | null; path: string }): boolean {
  if (row.hostId !== null && row.hostId !== 'local') return false
  return !/^(\\\\wsl\.localhost\\|\\\\wsl\$\\|\/\/wsl\.localhost\/)/i.test(row.path)
}

export default function activate(orca: OrcaWorkerApi): void {
  let graphsCache: { at: number; value: Graphs } | null = null
  let graphsError: string | null = null
  let timer: ReturnType<typeof setInterval> | null = null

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

  /** workspace.list rows, or [] when the host refuses (no workspace:read on an old Orca). */
  async function workspaces(): Promise<WorkspaceRow[]> {
    try {
      return (await orca.host.call('workspace.list', {})).workspaces
    } catch {
      return []
    }
  }

  /** The workspace.list row for an id Orca gave elsewhere (readContext, a hook). The two ids
   * are documented separately (events carry a `workspaceListId`); match exactly first. */
  function findRow(rows: WorkspaceRow[], id: string, hint?: { branch?: string; name?: string }): WorkspaceRow | null {
    return (
      rows.find((row) => row.id === id) ??
      rows.find((row) => row.id.endsWith(`:${id}`) || id.endsWith(`:${row.id}`)) ??
      (hint ? rows.find((row) => row.branch === hint.branch && row.name === hint.name) : undefined) ??
      null
    )
  }

  async function focused(): Promise<LoomStatus['workspace']> {
    let context: { workspaceId?: string; branch: string; displayName: string } | null
    try {
      context = await orca.host.call('workspace.readContext', {})
    } catch {
      return null
    }
    if (!context?.workspaceId) return null
    const row = findRow(await workspaces(), context.workspaceId, { branch: context.branch, name: context.displayName })
    if (!row) return { id: context.workspaceId, name: context.displayName, path: null, hostId: null, local: false }
    return { id: row.id, name: row.name, path: row.path, hostId: row.hostId, local: isLocal(row) }
  }

  async function graphs(refresh: boolean, enrollment: ReturnType<typeof readEnrollment>): Promise<Graphs | null> {
    if (!refresh && graphsCache && Date.now() - graphsCache.at < GRAPHS_TTL_MS) return graphsCache.value
    try {
      graphsCache = { at: Date.now(), value: await fetchGraphs(enrollment) }
      graphsError = null
    } catch (error) {
      // fetchGraphs builds its own messages and never puts the token in one.
      graphsError = error instanceof Error ? error.message : 'Loom could not be asked'
    }
    return graphsCache?.value ?? null
  }

  async function status(refresh = false): Promise<LoomStatus> {
    const home = dataHome()
    const enrollment = readEnrollment(home)
    const workspace = await focused()
    const loomYml = workspace?.local && workspace.path ? resolveProject(workspace.path) : null
    // loom-memory's routing: a project file decides; without one, the installation's graph.
    const graph = loomYml?.file ? loomYml.graph : enrollment.graph
    const listed = enrollment.connection === 'connected' ? await graphs(refresh, enrollment) : null
    let picked: string | null = null
    if (workspace) {
      try {
        const value = await orca.storage.get(pickKey(workspace.id))
        picked = typeof value === 'string' ? value : null
      } catch {
        picked = null
      }
    }
    const result: LoomStatus = {
      checkedAt: Date.now(),
      home,
      connection: enrollment.connection,
      accountName: listed?.accountName ?? null,
      userId: enrollment.userId,
      apiUrl: enrollment.url,
      loginUrl: await loginUrl(),
      workspace,
      loomYml,
      graph,
      picked,
      graphMode: await mode(),
      graphs: listed?.graphs ?? null,
      graphsError: enrollment.connection === 'connected' ? graphsError : null,
      queue: await readQueue(home, enrollment, graph)
    }
    await showInStatusBar(result)
    orca.panels.post('loom.status', result)
    return result
  }

  async function showInStatusBar(s: LoomStatus): Promise<void> {
    const ok = s.connection === 'connected'
    const where = s.graph ?? 'personal'
    const queued = s.queue.events ?? s.queue.allEvents
    try {
      await orca.host.call('statusBar.update', {
        id: STATUS_ITEM,
        text: `Loom: ${where} ${ok ? '✓' : '✗'}`,
        tone: ok ? (s.graphsError ? 'warning' : 'neutral') : 'danger',
        tooltip: ok
          ? `Loom: ${s.accountName ?? 'signed in'} · ${where}${queued ? ` · ${queued} queued` : ''}`
          : 'Loom is not signed in. Open the Loom panel to log in.'
      })
    } catch {
      // Desktop only; a browser client or a test host without it has no status bar.
    }
  }

  orca.panels.handle('loom.status', async (input) => status(input?.refresh === true))

  type Picked = { applied: 'none' | 'env' | 'loom-yml'; file?: string; message: string; status: LoomStatus }
  orca.panels.handle('loom.pickGraph', async ({ graph, clear }): Promise<Picked> => {
    const workspace = await focused()
    if (!workspace) {
      return { applied: 'none', message: 'No workspace is focused.', status: await status() }
    }
    if (clear) {
      await orca.storage.delete(pickKey(workspace.id))
      return { applied: 'none', message: 'The pick for this workspace was cleared.', status: await status() }
    }
    if (graph !== null && !GRAPH_SLUG.test(graph)) {
      return { applied: 'none', message: 'That is not a graph slug.', status: await status() }
    }
    const listed = graphsCache?.value.graphs
    if (listed && !listed.some((g) => g.slug === graph)) {
      return { applied: 'none', message: 'That graph is not in your Loom graph list.', status: await status() }
    }
    await orca.storage.set(pickKey(workspace.id), graph ?? 'personal')
    const how = await mode()
    if (how === 'loom-yml') {
      if (!workspace.local || !workspace.path) {
        return {
          applied: 'none',
          message: 'This workspace is not on this machine, so its .loom.yml cannot be written from here.',
          status: await status()
        }
      }
      const file = resolveProject(workspace.path).file ?? join(workspace.path, '.loom.yml')
      try {
        writeGraphLine(file, graph)
      } catch {
        return { applied: 'none', message: `${file} could not be written.`, status: await status() }
      }
      orca.log(`wrote graph to ${file}`)
      return {
        applied: 'loom-yml',
        file,
        message: `Wrote ${file}. New agent sessions here capture to ${graph ?? 'personal'}; running ones keep their graph.`,
        status: await status()
      }
    }
    if (how === 'env') {
      return {
        applied: 'env',
        message: `New agents in this workspace start with ${GRAPH_ENV}=${graph ?? ''}. loom-memory does not read it yet, so capture is unchanged.`,
        status: await status()
      }
    }
    return { applied: 'none', message: 'Graph selection is off in this plugin\'s settings.', status: await status() }
  })

  // Adds the picked graph to the agent's environment. Decided from storage only, so the hook
  // stays well under Orca's 2 s budget; any failure passes the launch unchanged.
  orca.hooks.on('agent.launch.before', async (event, next) => {
    if (!event.workspaceId || (await mode()) !== 'env') return next(event)
    const row = findRow(await workspaces(), event.workspaceId)
    const value = await orca.storage.get(pickKey(row?.id ?? event.workspaceId)).catch(() => null)
    if (typeof value !== 'string') return next(event)
    return next({ ...event, env: { ...event.env, [GRAPH_ENV]: value === 'personal' ? '' : value } })
  })

  orca.events.on('workspace.changed', async () => {
    await status().catch(() => undefined)
  })

  orca.commands.register('loom.status', async () => {
    const s = await status(true)
    if (s.connection !== 'connected') return `Loom is not signed in (${s.connection}).`
    const queued = s.queue.events ?? 0
    return `Loom: ${s.accountName ?? s.userId ?? 'signed in'} · graph ${s.graph ?? 'personal'} · ${queued} queued`
  })

  // A plugin with main and status bar items keeps its worker running while it is enabled.
  void status().catch(() => undefined)
  timer = setInterval(() => void status().catch(() => undefined), POLL_MS)
  timer.unref?.()
  stopTimer = () => {
    if (timer) clearInterval(timer)
    timer = null
  }
}

let stopTimer: (() => void) | null = null

export function deactivate(): void {
  stopTimer?.()
  stopTimer = null
}
