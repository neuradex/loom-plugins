// Reads what the loom-memory plugin keeps on this machine, the way loom-memory itself does
// (plugins/loom-memory/src/agent/config.ts, project.ts, store.ts, graphs.ts). Worker-only: it
// uses node:fs. The access token is read into memory to call Loom and to name the queue
// directory of a legacy enrollment; it is never returned, stored, logged or put in an error.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const DEFAULT_API_URL = 'https://api.neuradex.ai'
/** Same rule as loom-memory's graphs.ts: what .loom.yml may hold. */
export const GRAPH_SLUG = /^[a-z0-9][a-z0-9-]{0,49}(\/[a-z0-9][a-z0-9-]{0,49})?$/

/** loom-memory's dataHome(): LOOM_MEMORY_HOME, else ~/.loom/agent-memory. */
export function dataHome(env: Record<string, string | undefined> = process.env): string {
  return resolve(env.LOOM_MEMORY_HOME ?? join(homedir(), '.loom', 'agent-memory'))
}

export type Connection = 'connected' | 'not_connected' | 'reconnect_needed' | 'config_error'

/** config.json without its secrets. */
export interface Enrollment {
  connection: Connection
  userId: string | null
  url: string
  /** The installation-wide graph (rare; normally .loom.yml decides). */
  graph: string | null
  /** When the access token stops working; loom-memory refreshes it on its next call. */
  tokenExpiresAt: number | null
}

/** Kept apart from Enrollment so that nothing that is returned to a panel can carry it. */
interface Secret {
  token: string | null
}

export function readEnrollment(home: string): Enrollment & Secret {
  const none = { userId: null, url: DEFAULT_API_URL, graph: null, tokenExpiresAt: null, token: null }
  let value: unknown
  try {
    value = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
    return { ...none, connection: missing ? 'not_connected' : 'config_error' }
  }
  const config = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const oauth = (config.oauth && typeof config.oauth === 'object' ? config.oauth : null) as Record<string, unknown> | null
  const token = typeof config.token === 'string' && config.token ? config.token : null
  const url = typeof config.url === 'string' ? config.url.replace(/\/+$/, '') : DEFAULT_API_URL
  const enrollment = {
    userId: typeof config.userId === 'string' ? config.userId : null,
    url,
    graph: typeof config.graph === 'string' && config.graph ? config.graph : null,
    tokenExpiresAt: oauth && typeof oauth.expiresAt === 'number' ? oauth.expiresAt : null,
    token
  }
  if (!token) return { ...enrollment, connection: 'config_error' }
  return { ...enrollment, connection: oauth?.needsReconnect === true ? 'reconnect_needed' : 'connected' }
}

/** loom-memory's accountKey(): the queue directory of one account and graph. */
export function accountKey(e: Enrollment & Secret, graph: string | null): string {
  const owner = e.userId ? `user:${e.userId}` : e.token
  return createHash('sha256')
    .update(JSON.stringify([e.url, graph ?? '', owner]))
    .digest('hex')
}

export interface ProjectFile {
  /** Nearest .loom.yml at or above the workspace, as loom-memory's resolveProject() finds it. */
  file: string | null
  /** null = personal memory (no file, empty or missing `graph`). */
  graph: string | null
  error?: string
}

/** Reads only the top-level `graph:` line. loom-memory parses the whole YAML document; this
 * spike has no YAML library (no bundling), which is enough for the files loom-memory and
 * Loom CLI write. */
export function readGraphLine(source: string): string | null {
  for (const line of source.split(/\r?\n/)) {
    const match = /^graph:\s*(.*)$/.exec(line)
    if (!match) continue
    let value = match[1]!.replace(/\s+#.*$/, '').trim()
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1).trim()
    return value && value !== '~' && value !== 'null' ? value : null
  }
  return null
}

export function resolveProject(cwd: string): ProjectFile {
  if (!isAbsolute(cwd)) return { file: null, graph: null, error: 'not an absolute path' }
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const file = join(dir, '.loom.yml')
    if (existsSync(file)) {
      try {
        if (statSync(file).size > 65_536) throw new Error('too large')
        return { file, graph: readGraphLine(readFileSync(file, 'utf8')) }
      } catch {
        return { file, graph: null, error: '.loom.yml cannot be read' }
      }
    }
    if (dirname(dir) === dir) return { file: null, graph: null }
  }
}

/** Sets the top-level `graph:` line (adding it when missing) and keeps every other line, as
 * loom-memory's writeProjectGraph() keeps comments and other settings. null writes `graph: ""`
 * (personal memory), as loom-memory does. Atomic: a temporary file, then rename. */
export function writeGraphLine(file: string, graph: string | null): void {
  if (graph !== null && !GRAPH_SLUG.test(graph)) throw new Error('not a graph slug')
  const value = graph === null ? '""' : graph
  const source = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const lines = source === '' ? [] : source.split('\n')
  const at = lines.findIndex((line) => /^graph:/.test(line))
  if (at >= 0) lines[at] = `graph: ${value}`
  else lines.unshift(`graph: ${value}`)
  let text = lines.join('\n')
  if (!text.endsWith('\n')) text += '\n'
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, text, { flag: 'wx', mode: existsSync(file) ? statSync(file).mode & 0o777 : 0o644 })
    renameSync(temporary, file)
  } finally {
    rmSync(temporary, { force: true })
  }
}

export interface Queue {
  /** Records waiting to upload for this workspace's graph; null when unknown. */
  events: number | null
  /** Records waiting in every graph of this machine. */
  allEvents: number | null
  /** Last successful upload for this workspace's graph (ms), null when none yet. */
  lastUpload: number | null
  /** Last successful upload in any graph. */
  anyLastUpload: number | null
  error?: string
}

type Sqlite = typeof import('node:sqlite')

/** node:sqlite is in Node 22.13+ without a flag. Orca's worker runtime may not have it. */
async function sqlite(): Promise<Sqlite | null> {
  try {
    return await import('node:sqlite')
  } catch {
    return null
  }
}

function readStore(lib: Sqlite, file: string): { events: number; lastUpload: number | null } {
  const db = new lib.DatabaseSync(file, { readOnly: true })
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM outbox').get() as { n: number } | undefined
    const delivery = db.prepare("SELECT value FROM settings WHERE key='delivery'").get() as { value: string } | undefined
    const parsed = delivery ? (JSON.parse(delivery.value) as { lastSuccess?: unknown }) : {}
    const last = typeof parsed.lastSuccess === 'number' && parsed.lastSuccess > 0 ? parsed.lastSuccess : null
    return { events: Number(row?.n ?? 0), lastUpload: last }
  } finally {
    db.close()
  }
}

/** Reads every queue under <home>/accounts read-only. loom-memory keeps one SQLite store per
 * account and graph (accountKey), so the workspace's graph is the one whose key matches. */
export async function readQueue(home: string, enrollment: Enrollment & Secret, graph: string | null): Promise<Queue> {
  const empty: Queue = { events: null, allEvents: null, lastUpload: null, anyLastUpload: null }
  if (enrollment.connection === 'not_connected' || enrollment.connection === 'config_error') return empty
  const lib = await sqlite()
  if (!lib) return { ...empty, error: 'node:sqlite is not available in this worker runtime' }
  const want = accountKey(enrollment, graph)
  let dirs: string[]
  try {
    dirs = readdirSync(join(home, 'accounts'))
  } catch {
    return { ...empty, events: 0, allEvents: 0 }
  }
  const queue: Queue = { events: 0, allEvents: 0, lastUpload: null, anyLastUpload: null }
  let failed = 0
  for (const dir of dirs) {
    const file = join(home, 'accounts', dir, 'capture.sqlite')
    if (!existsSync(file)) continue
    try {
      const store = readStore(lib, file)
      queue.allEvents! += store.events
      if (store.lastUpload && store.lastUpload > (queue.anyLastUpload ?? 0)) queue.anyLastUpload = store.lastUpload
      if (dir === want) {
        queue.events = store.events
        queue.lastUpload = store.lastUpload
      }
    } catch {
      failed++
    }
  }
  if (failed) queue.error = `${failed} queue file(s) could not be read`
  return queue
}

export interface Graph {
  /** null for personal memory. */
  slug: string | null
  label: string
  kind: string
  isOrgDefault: boolean
}

export interface Graphs {
  graphs: Graph[]
  /** The personal graph's name, which Loom sets to the account's e-mail. */
  accountName: string | null
}

/** list_graphs through Loom's public MCP endpoint, as loom-memory's graphs.ts does. The worker
 * does not refresh an expired token: a refresh rotates the refresh token, which only
 * loom-memory may do (under its auth.lock). */
export async function fetchGraphs(enrollment: Enrollment & Secret, fetcher: typeof fetch = fetch): Promise<Graphs> {
  if (enrollment.connection !== 'connected' || !enrollment.token) throw new Error('Loom is not signed in')
  if (enrollment.tokenExpiresAt !== null && enrollment.tokenExpiresAt < Date.now() + 10_000) {
    throw new Error('The Loom access token has expired; loom-memory renews it the next time an agent uses Loom')
  }
  let response: Response
  try {
    response = await fetcher(`${enrollment.url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${enrollment.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_graphs', arguments: {} } }),
      redirect: 'error',
      signal: AbortSignal.timeout(8000)
    })
  } catch {
    throw new Error('Loom could not be reached')
  }
  if (!response.ok) throw new Error(`Loom answered HTTP ${response.status}`)
  let rpc: { result?: { isError?: boolean; content?: { type: string; text?: string }[] } }
  try {
    rpc = (await response.json()) as typeof rpc
  } catch {
    throw new Error('Loom sent an unreadable answer')
  }
  const text = rpc.result?.content?.find((item) => item.type === 'text')?.text
  if (rpc.result?.isError || !text) throw new Error('Loom refused list_graphs')
  const listed = (JSON.parse(text) as { graphs?: Record<string, unknown>[] }).graphs ?? []
  const graphs: Graph[] = []
  let accountName: string | null = null
  for (const g of listed) {
    const kind = typeof g.kind === 'string' ? g.kind : 'shared'
    const slug = typeof g.slug === 'string' ? g.slug : null
    if (kind === 'personal') {
      accountName = typeof g.name === 'string' ? g.name : null
      graphs.push({ slug: null, label: 'Personal', kind, isOrgDefault: false })
    } else if (slug) {
      const label = typeof g.label === 'string' ? g.label : typeof g.name === 'string' ? g.name : slug
      graphs.push({ slug, label, kind, isOrgDefault: g.isOrgDefault === true })
    }
  }
  return { graphs, accountName }
}
