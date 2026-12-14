// Reads what the loom-memory plugin keeps on this machine, the way loom-memory itself does
// (plugins/loom-memory/src/agent/config.ts, project.ts, store.ts, routing.ts, graphs.ts).
// Read-only: it writes nothing of loom-memory's. Worker-only: it uses node:fs. tests/orca-loom-parity.test.ts (run by the
// repository's CI) checks the copied rules against loom-memory's own functions.
//
// The access token lives only in a `Secret`, which nothing returns to a panel, stores or logs.
// Text from Loom's answers passes `safeText` before it can reach a panel or the status bar.
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { parse } from '../vendor/yaml.js'

export const DEFAULT_API_URL = 'https://api.neuradex.ai'
/** Same rule as loom-memory's graphs.ts: what .loom.yml may hold. */
export const GRAPH_SLUG = /^[a-z0-9][a-z0-9-]{0,49}(\/[a-z0-9][a-z0-9-]{0,49})?$/
const PROJECT_FILE_MAX = 65_536

/** loom-memory's dataHome(): LOOM_MEMORY_HOME, else ~/.loom/agent-memory. */
export function dataHome(env: Record<string, string | undefined> = process.env): string {
  return resolve(env.LOOM_MEMORY_HOME ?? join(homedir(), '.loom', 'agent-memory'))
}

/** loom-memory's validateConfig() URL rule: https, or http on loopback only; no credentials,
 * query or fragment; trailing slashes dropped. null where loom-memory would refuse the config,
 * so a bearer is never sent anywhere loom-memory itself would not send it. */
export function validApiUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.username || url.password || url.search || url.hash) return null
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null
  return value.replace(/\/+$/, '')
}

const UUID = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/
type Bound = [number, number?]
const NUMBERS: Record<string, Bound> = {
  batchEvents: [1, 500],
  batchBytes: [16_384, 2_097_152],
  flushMs: [1_000, 60_000],
  maxQueueBytes: [1_048_576],
  segmentIdleMs: [10_000],
  segmentMaxMs: [60_000]
}
const KEYS = new Set(['token', 'userId', 'oauth', 'url', 'graph', 'capture', 'recall', ...Object.keys(NUMBERS)])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** loom-memory's validateConfig() (configSchema, strict, plus its OAuth and URL rules): true
 * only for a config.json loom-memory accepts, so a config it refuses is never "signed in". */
export function acceptedConfig(config: unknown): config is Record<string, unknown> & { token: string } {
  if (!isRecord(config)) return false
  if (Object.keys(config).some((key) => !KEYS.has(key))) return false
  if (typeof config.token !== 'string' || !config.token) return false
  if (config.userId !== undefined && (typeof config.userId !== 'string' || !UUID.test(config.userId))) return false
  if (config.oauth !== undefined) {
    const o = config.oauth
    if (!isRecord(o) || Object.keys(o).some((key) => !['refreshToken', 'expiresAt', 'needsReconnect'].includes(key))) return false
    if (typeof o.refreshToken !== 'string' || !o.refreshToken) return false
    if (typeof o.expiresAt !== 'number' || !Number.isFinite(o.expiresAt) || o.expiresAt <= 0) return false
    if (o.needsReconnect !== undefined && typeof o.needsReconnect !== 'boolean') return false
    if (config.userId === undefined) return false
  }
  if (config.url !== undefined && validApiUrl(config.url) === null) return false
  if (config.graph !== undefined && (typeof config.graph !== 'string' || !config.graph)) return false
  for (const key of ['capture', 'recall']) if (config[key] !== undefined && typeof config[key] !== 'boolean') return false
  for (const [key, [min, max]] of Object.entries(NUMBERS)) {
    const n = config[key]
    if (n === undefined) continue
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < min || (max !== undefined && n > max)) return false
  }
  return true
}

export type Connection = 'connected' | 'expired' | 'not_connected' | 'reconnect_needed' | 'config_error'

/** config.json as a panel may see it: no credential, no full URL. */
export interface Enrollment {
  connection: Connection
  userId: string | null
  /** Origin of the validated API URL; null when config.json has none loom-memory accepts. */
  apiOrigin: string | null
  /** The installation-wide graph as it may be shown (rare; normally .loom.yml decides): null
   * when it could be a credential. The real one, for routing, is `Secret.graph`. */
  graph: string | null
  /** When the access token stops working; loom-memory renews it on its next call. */
  tokenExpiresAt: number | null
}

/** What only loom.ts uses to call Loom and to name queue directories. Never leaves the worker. */
export interface Secret {
  token: string
  url: string
  userId: string | null
  /** The installation graph exactly as config.json holds it: what loom-memory routes by. */
  graph: string | null
}

/** Length of the shortest credential slice `exposes` looks for inside other text. */
const SLICE = 8

/** Whether `text` could reveal one of `credentials`, ignoring case (a hostname or a slug may be
 * lowercased): it contains a whole credential, or shares any run of at least 8 characters with
 * one (a slice of the token embedded in a hostname, a slug or a label). */
export function exposes(text: string, credentials: readonly string[]): boolean {
  const t = text.toLowerCase()
  for (const credential of credentials) {
    const c = credential.toLowerCase()
    if (!c) continue
    if (t.includes(c)) return true
    for (let i = 0; i + SLICE <= c.length; i++) if (t.includes(c.slice(i, i + SLICE))) return true
  }
  return false
}

/** Every credential string in a parsed config.json, accepted or not: the access token and the
 * refresh token. Used only to hide text that could reveal them; never sent or shown. */
function credentialsOf(config: Record<string, unknown>): string[] {
  const oauth = isRecord(config.oauth) ? config.oauth : {}
  return [config.token, oauth.refreshToken].filter((v): v is string => typeof v === 'string' && v.length > 0)
}

export function readEnrollment(
  home: string,
  now = Date.now()
): { enrollment: Enrollment; secret: Secret | null; credentials: string[] } {
  const empty: Enrollment = { connection: 'not_connected', userId: null, apiOrigin: null, graph: null, tokenExpiresAt: null }
  let value: unknown
  try {
    value = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
    return { enrollment: { ...empty, connection: missing ? 'not_connected' : 'config_error' }, secret: null, credentials: [] }
  }
  const config = isRecord(value) ? value : {}
  const oauth = isRecord(config.oauth) ? config.oauth : null
  const token = typeof config.token === 'string' && config.token ? config.token : null
  const url = validApiUrl(config.url ?? DEFAULT_API_URL)
  const userId = typeof config.userId === 'string' ? config.userId : null
  const credentials = credentialsOf(config)
  // What reaches the panel, from any config (a refused one can hold a token in any field): a
  // userId only when it is a UUID that reveals no credential, in any case; an origin likewise.
  const publicUserId = userId && UUID.test(userId) && !exposes(userId, credentials) ? userId : null
  const origin = url ? new URL(url).origin : null
  const enrollment: Enrollment = {
    connection: 'config_error',
    userId: publicUserId,
    apiOrigin: origin && !exposes(origin, credentials) ? origin : null,
    graph: null,
    tokenExpiresAt: oauth && typeof oauth.expiresAt === 'number' ? oauth.expiresAt : null
  }
  // loom-memory refuses this config (validateConfig), so it captures nothing and so do we.
  if (!token || !url || !acceptedConfig(value)) return { enrollment, secret: null, credentials }
  // Routing uses the graph as written; the panel and status bar get it only when it reveals no
  // credential (the access token in any case, a slice of it, or the refresh token).
  const graph = typeof config.graph === 'string' && config.graph ? config.graph : null
  if (graph && !exposes(graph, credentials)) enrollment.graph = graph
  if (oauth?.needsReconnect === true) enrollment.connection = 'reconnect_needed'
  else if (enrollment.tokenExpiresAt !== null && enrollment.tokenExpiresAt <= now) enrollment.connection = 'expired'
  else enrollment.connection = 'connected'
  return { enrollment, secret: { token, url, userId, graph }, credentials }
}

/** loom-memory's accountKey(): the queue directory of one account and graph. */
export function accountKey(secret: Pick<Secret, 'token' | 'url' | 'userId'>, graph: string | null): string {
  const owner = secret.userId ? `user:${secret.userId}` : secret.token
  return createHash('sha256')
    .update(JSON.stringify([secret.url, graph ?? '', owner]))
    .digest('hex')
}

/** Text from a Loom answer, or null when it is not safe to show: not a one-line string of at
 * most `max` characters, or it could be a credential (see exposes; a bearer, a JWT). */
export function safeText(value: unknown, credentials: Secret | readonly string[] | null, max = 200): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.length > max || /[\u0000-\u001f\u007f\u2028\u2029]/.test(text)) return null
  const known = credentials === null ? [] : Array.isArray(credentials) ? credentials : [(credentials as Secret).token]
  if (exposes(text, known)) return null
  if (/bearer\s/i.test(text) || /eyJ[\w-]{4,}\.[\w-]{4,}/.test(text)) return null
  return text
}

export interface ProjectFile {
  /** Nearest .loom.yml at or above the workspace, as loom-memory's resolveProject() finds it. */
  file: string | null
  /** null = personal memory (no file, empty or missing `graph`). Meaningless when `error`. */
  graph: string | null
  /** loom-memory pauses capture for a file it cannot read; the graph is then unknown. */
  error?: string
}

/** loom-memory's readProjectFile(): at most 64 KiB, YAML with at most 20 aliases, a mapping. */
function readProjectFile(file: string): Record<string, unknown> {
  // Never open a FIFO or device: reading one would block the worker. loom-memory cannot read
  // one either (it blocks or fails), so it is reported as unreadable.
  const info = statSync(file)
  if (!info.isFile()) throw new Error('not a regular file')
  if (info.size > PROJECT_FILE_MAX) throw new Error('too large')
  const value = parse(readFileSync(file, 'utf8'), { maxAliasCount: 20 }) ?? {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('not a mapping')
  return value as Record<string, unknown>
}

function exists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

/** loom-memory's resolveProject(): nearest .loom.yml, `graph` a string (blank = personal). */
export function resolveProject(cwd: string): ProjectFile {
  if (!isAbsolute(cwd)) return { file: null, graph: null, error: 'not an absolute path' }
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const file = join(dir, '.loom.yml')
    // existsSync, as loom-memory: a path it cannot stat counts as absent there too.
    if (exists(file)) {
      let doc: Record<string, unknown>
      try {
        doc = readProjectFile(file)
      } catch {
        return { file, graph: null, error: '.loom.yml cannot be read; loom-memory pauses capture until it is repaired' }
      }
      if (doc.graph != null && typeof doc.graph !== 'string') {
        return { file, graph: null, error: '.loom.yml graph is not a string; loom-memory pauses capture until it is repaired' }
      }
      return { file, graph: typeof doc.graph === 'string' ? doc.graph.trim() || null : null }
    }
    if (dirname(dir) === dir) return { file: null, graph: null }
  }
}

export interface Queue {
  /** Records waiting for this workspace's graph; null when its graph or store is unknown. */
  events: number | null
  /** Records waiting in every graph of this account (loom-memory's routing ledger). */
  allEvents: number | null
  /** Last successful upload for this workspace's graph (ms), null when none or unknown. */
  lastUpload: number | null
  /** Newest successful upload across the graphs loom-memory drains for this account (the same
   * whichever workspace is asked about); null when none, or when any of those stores could not
   * be read, since the unread one could be newer. */
  lastUploadAny: number | null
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

function open(lib: Sqlite, home: string, key: string) {
  const file = join(home, 'accounts', key, 'capture.sqlite')
  // Only "not there" means no store; a folder this worker cannot read is an error, not zero.
  try {
    statSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  return new lib.DatabaseSync(file, { readOnly: true })
}

function readStore(lib: Sqlite, home: string, key: string): { events: number; lastUpload: number | null } | null {
  const db = open(lib, home, key)
  if (!db) return null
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

/** The graphs loom-memory's Routing.all() drains for this account: the installation graph and
 * every graph its routing ledger (the base store) names. */
function routedGraphs(lib: Sqlite, home: string, secret: Secret, base: string | null): (string | null)[] {
  const graphs = new Set<string | null>([base])
  const db = open(lib, home, accountKey(secret, base))
  if (!db) return [...graphs]
  try {
    const rows = db
      .prepare("SELECT graph FROM project_sessions UNION SELECT NULLIF(graph,'') graph FROM project_graphs")
      .all() as { graph: string | null }[]
    for (const row of rows) graphs.add(row.graph || null)
  } finally {
    db.close()
  }
  return [...graphs]
}

/** Reads this account's queues read-only. `graph` undefined = the workspace's graph is unknown. */
export async function readQueue(home: string, secret: Secret | null, base: string | null, graph: string | null | undefined): Promise<Queue> {
  const unknown: Queue = { events: null, allEvents: null, lastUpload: null, lastUploadAny: null }
  if (!secret) return unknown
  const lib = await sqlite()
  if (!lib) return { ...unknown, error: 'node:sqlite is not available in this worker runtime' }
  let graphs: (string | null)[]
  try {
    graphs = routedGraphs(lib, home, secret, base)
  } catch {
    return { ...unknown, error: 'loom-memory’s queue could not be read' }
  }
  const queue: Queue = { events: graph === undefined ? null : 0, allEvents: 0, lastUpload: null, lastUploadAny: null }
  let failed = false
  // The workspace's own store is read even when the routing ledger does not name it yet (a
  // .loom.yml graph whose first session has not been routed); it is not counted in allEvents,
  // as loom-memory's Routing.all() would not drain it.
  const extra = graph !== undefined && !graphs.includes(graph)
  if (extra) {
    try {
      const store = readStore(lib, home, accountKey(secret, graph))
      if (store) {
        queue.events = store.events
        queue.lastUpload = store.lastUpload
      }
    } catch {
      // Only this workspace's numbers are unknown: the store is not one of the account's.
      queue.events = null
      queue.error = 'This workspace’s queue could not be read'
    }
  }
  for (const g of graphs) {
    let store
    try {
      store = readStore(lib, home, accountKey(secret, g))
    } catch {
      failed = true
      if (graph !== undefined && g === graph) queue.events = null
      continue
    }
    if (!store) continue
    queue.allEvents! += store.events
    if (store.lastUpload !== null && (queue.lastUploadAny === null || store.lastUpload > queue.lastUploadAny)) {
      queue.lastUploadAny = store.lastUpload
    }
    if (graph !== undefined && g === graph) {
      queue.events = store.events
      queue.lastUpload = store.lastUpload
    }
  }
  if (failed) {
    queue.allEvents = null
    queue.lastUploadAny = null
    queue.error = 'Part of loom-memory’s queue could not be read'
  }
  return queue
}

export interface Graph {
  /** null for personal memory. */
  slug: string | null
  label: string
  isOrgDefault: boolean
}

export interface Graphs {
  graphs: Graph[]
  /** The personal graph's name, which Loom sets to the account's e-mail; null if not safe. */
  accountName: string | null
}

/** Why the graph list is missing. Fixed sentences: no server text ever reaches them. */
export class GraphsError extends Error {
  constructor(readonly kind: 'unreachable' | 'rejected' | 'unavailable' | 'bad_answer', message: string) {
    super(message)
  }
}

/** list_graphs through Loom's public MCP endpoint, as loom-memory's graphs.ts does. Never
 * refreshes the token: a refresh rotates the refresh token, which only loom-memory may do. */
export async function fetchGraphs(
  secret: Secret,
  fetcher: typeof fetch = fetch,
  credentials: readonly string[] = [secret.token]
): Promise<Graphs> {
  let response: Response
  try {
    response = await fetcher(`${secret.url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secret.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_graphs', arguments: {} } }),
      redirect: 'error',
      signal: AbortSignal.timeout(8000)
    })
  } catch {
    throw new GraphsError('unreachable', 'Loom could not be reached.')
  }
  if (response.status === 401 || response.status === 403) {
    throw new GraphsError('rejected', 'Loom refused the saved sign-in. Sign in again.')
  }
  if (!response.ok) throw new GraphsError('unavailable', `Loom answered HTTP ${response.status}.`)
  let listed: unknown[]
  try {
    const rpc = (await response.json()) as { result?: { isError?: boolean; content?: { type: string; text?: string }[] } }
    const text = rpc.result?.content?.find((item) => item.type === 'text')?.text
    if (rpc.result?.isError || typeof text !== 'string') throw new Error()
    const body = JSON.parse(text) as { graphs?: unknown }
    if (!Array.isArray(body.graphs)) throw new Error()
    listed = body.graphs
  } catch {
    throw new GraphsError('bad_answer', 'Loom sent an answer this plugin cannot read.')
  }
  const graphs: Graph[] = []
  let accountName: string | null = null
  for (const item of listed) {
    if (!item || typeof item !== 'object') continue
    const g = item as Record<string, unknown>
    if (g.kind === 'personal') {
      accountName = safeText(g.name, credentials, 254)
      graphs.push({ slug: null, label: 'Personal', isOrgDefault: false })
    } else if (typeof g.slug === 'string' && GRAPH_SLUG.test(g.slug) && safeText(g.slug, credentials, 101) === g.slug) {
      // A slug is shown, stored and put into agents' environments, so one that could be the
      // credential (a legacy bearer can look like a slug) is dropped like any other such text.
      const label = safeText(g.label, credentials) ?? safeText(g.name, credentials) ?? g.slug
      graphs.push({ slug: g.slug, label, isOrgDefault: g.isOrgDefault === true })
    }
  }
  return { graphs, accountName }
}
