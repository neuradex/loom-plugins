// Reads what the loom-memory plugin keeps on this machine, the way loom-memory itself does
// (plugins/loom-memory/src/agent/config.ts, project.ts, store.ts, routing.ts, graphs.ts,
// capture-lock.ts). Worker-only: it uses node:fs. tests/orca-loom-parity.test.ts (run by the
// repository's CI) checks the copied rules against loom-memory's own functions.
//
// The access token lives only in a `Secret`, which nothing returns to a panel, stores or logs.
// Text from Loom's answers passes `safeText` before it can reach a panel or the status bar.
import { createHash, randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { parse, parseDocument } from '../vendor/yaml.js'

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
  /** The installation-wide graph (rare; normally .loom.yml decides). */
  graph: string | null
  /** When the access token stops working; loom-memory renews it on its next call. */
  tokenExpiresAt: number | null
}

/** What only loom.ts uses to call Loom and to name queue directories. Never leaves the worker. */
export interface Secret {
  token: string
  url: string
  userId: string | null
}

export function readEnrollment(home: string, now = Date.now()): { enrollment: Enrollment; secret: Secret | null } {
  const empty: Enrollment = { connection: 'not_connected', userId: null, apiOrigin: null, graph: null, tokenExpiresAt: null }
  let value: unknown
  try {
    value = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
    return { enrollment: { ...empty, connection: missing ? 'not_connected' : 'config_error' }, secret: null }
  }
  const config = isRecord(value) ? value : {}
  const oauth = isRecord(config.oauth) ? config.oauth : null
  const token = typeof config.token === 'string' && config.token ? config.token : null
  const url = validApiUrl(config.url ?? DEFAULT_API_URL)
  const userId = typeof config.userId === 'string' ? config.userId : null
  const enrollment: Enrollment = {
    connection: 'config_error',
    userId,
    apiOrigin: url ? new URL(url).origin : null,
    graph: typeof config.graph === 'string' && config.graph ? config.graph : null,
    tokenExpiresAt: oauth && typeof oauth.expiresAt === 'number' ? oauth.expiresAt : null
  }
  // loom-memory refuses this config (validateConfig), so it captures nothing and so do we.
  if (!token || !url || !acceptedConfig(value)) return { enrollment, secret: null }
  if (oauth?.needsReconnect === true) enrollment.connection = 'reconnect_needed'
  else if (enrollment.tokenExpiresAt !== null && enrollment.tokenExpiresAt <= now) enrollment.connection = 'expired'
  else enrollment.connection = 'connected'
  return { enrollment, secret: { token, url, userId } }
}

/** loom-memory's accountKey(): the queue directory of one account and graph. */
export function accountKey(secret: Secret, graph: string | null): string {
  const owner = secret.userId ? `user:${secret.userId}` : secret.token
  return createHash('sha256')
    .update(JSON.stringify([secret.url, graph ?? '', owner]))
    .digest('hex')
}

/** Text from a Loom answer, or null when it is not safe to show: not a one-line string of at
 * most `max` characters, or it could be a credential (the token itself, a bearer, a JWT). */
export function safeText(value: unknown, secret: Secret | null, max = 200): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.length > max || /[\u0000-\u001f\u007f\u2028\u2029]/.test(text)) return null
  if (secret && (text.includes(secret.token) || (secret.token.length >= 16 && secret.token.includes(text) && text.length >= 16))) return null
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

// --- loom-memory's capture.lock (capture-lock.ts): graph switches write .loom.yml under it. ---
const STALE_HOLD_MS = 120_000
const UNPUBLISHED_GRACE_MS = 30_000

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function evictIfStale(path: string): boolean {
  let info
  try {
    info = lstatSync(path)
  } catch {
    return true
  }
  const age = Date.now() - info.mtimeMs
  let pid = NaN
  try {
    pid = Number(readFileSync(join(path, 'pid'), 'utf8'))
  } catch {
    /* not published yet */
  }
  const published = Number.isInteger(pid) && pid > 0
  if (published ? alive(pid) && age <= STALE_HOLD_MS : age <= UNPUBLISHED_GRACE_MS) return false
  const again = (() => {
    try {
      return lstatSync(path)
    } catch {
      return undefined
    }
  })()
  if (!again || again.ino !== info.ino) return true
  const tomb = `${path}.${randomUUID()}.evicted`
  try {
    renameSync(path, tomb)
  } catch {
    return true
  }
  rmSync(tomb, { recursive: true, force: true })
  return true
}

/** The same directory lock, pid and owner files as loom-memory's captureLock(). */
export async function withCaptureLock<T>(home: string, fn: () => T, waitMs = 3000): Promise<T> {
  const path = join(home, 'capture.lock')
  const owner = randomUUID()
  const deadline = Date.now() + waitMs
  mkdirSync(home, { recursive: true, mode: 0o700 })
  for (;;) {
    try {
      mkdirSync(path, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      // mkdir says EEXIST for a dangling symlink too; nothing but loom-memory's directory is a
      // lock, and something else in its place is not this plugin's to remove.
      let held
      try {
        held = lstatSync(path)
      } catch {
        held = undefined
      }
      if (held && !held.isDirectory()) {
        throw new WriteRefusedError(`${path} is not loom-memory's lock directory; nothing was changed.`)
      }
      const evicted = evictIfStale(path)
      // Every retry checks the deadline and yields, so nothing here can hold the worker.
      if (Date.now() >= deadline) throw new LockBusyError()
      await new Promise((done) => setTimeout(done, evicted ? 0 : 25))
      continue
    }
    try {
      writeFileSync(join(path, 'pid'), String(process.pid))
      writeFileSync(join(path, 'owner'), owner)
    } catch (error) {
      rmSync(path, { recursive: true, force: true })
      throw error
    }
    break
  }
  try {
    return fn()
  } finally {
    let current: string | undefined
    try {
      current = readFileSync(join(path, 'owner'), 'utf8')
    } catch {
      current = undefined
    }
    if (current === owner) rmSync(path, { recursive: true, force: true })
  }
}

/** A refusal whose message is this file's own sentence (a path at most): safe to show. */
export class WriteRefusedError extends Error {}

export class LockBusyError extends WriteRefusedError {
  constructor() {
    super('loom-memory is busy (capture.lock); try again shortly. Nothing was changed.')
  }
}

/** Reads a .loom.yml this plugin may edit or copy: a regular file (never a symlink, FIFO or
 * device) that loom-memory can read. Returns its text and mode, or null when there is none. */
function readEditable(file: string): { source: string; mode: number } | null {
  let info
  try {
    info = lstatSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new WriteRefusedError(`${file} cannot be read; nothing was changed.`)
  }
  if (!info.isFile()) throw new WriteRefusedError(`${file} is not a regular file (a symlink?); it was left as it is.`)
  if (info.size > PROJECT_FILE_MAX) throw new WriteRefusedError(`${file} is larger than loom-memory reads; it was left as it is.`)
  try {
    return { source: readFileSync(file, 'utf8'), mode: info.mode & 0o777 }
  } catch {
    throw new WriteRefusedError(`${file} cannot be read; nothing was changed.`)
  }
}

/** Sets `graph` in `<workspace>/.loom.yml` with the yaml library, as loom-memory's
 * writeProjectGraph() does (comments and other keys kept, the value quoted where YAML needs it;
 * null writes "", personal memory). Only that file is written: never an ancestor's .loom.yml,
 * never through a symlink. When the workspace has no file of its own but a parent folder's
 * .loom.yml applies, the new file starts as a copy of that one, so the settings the workspace
 * inherited still apply there; the parent file is not changed. /loom-memory:switch instead edits
 * the nearest file wherever it is. Refused, leaving everything as it is, when loom-memory could
 * not read the result (a broken file, over 64 KiB) or when `graph` carries a YAML anchor that
 * another key reuses. Under loom-memory's capture.lock. */
export async function writeWorkspaceGraph(home: string, workspace: string, graph: string | null): Promise<string> {
  if (!isAbsolute(workspace)) throw new WriteRefusedError('The workspace path is not absolute.')
  if (graph !== null && !GRAPH_SLUG.test(graph)) throw new WriteRefusedError('That is not a graph slug.')
  const file = join(workspace, '.loom.yml')
  return withCaptureLock(home, () => {
    let own = readEditable(file)
    let from = file
    let mode = own?.mode ?? 0o644
    if (!own) {
      const inherited = resolveProject(workspace).file
      if (inherited && inherited !== file) {
        own = readEditable(inherited)
        from = inherited
      }
    }
    const source = own?.source ?? ''
    const doc = parseDocument(source, { maxAliasCount: 20 })
    if (doc.errors.length) throw new WriteRefusedError(`Repair ${from} before picking a graph; it was left as it is.`)
    let value: unknown
    try {
      value = doc.toJS({ maxAliasCount: 20 }) ?? {}
    } catch {
      throw new WriteRefusedError(`Repair ${from} before picking a graph; it was left as it is.`)
    }
    if (typeof value !== 'object' || Array.isArray(value)) throw new WriteRefusedError(`${from} is not a mapping; it was left as it is.`)
    const current = doc.get('graph', true) as { anchor?: string } | undefined
    if (current && typeof current === 'object' && current.anchor) {
      throw new WriteRefusedError(`${from} names its graph with a YAML anchor (&${current.anchor}); edit it by hand. Nothing was changed.`)
    }
    doc.set('graph', graph ?? '')
    const text = doc.toString()
    if (Buffer.byteLength(text) > PROJECT_FILE_MAX) {
      throw new WriteRefusedError(`${file} would grow past the 64 KiB loom-memory reads; nothing was changed.`)
    }
    const temporary = `${file}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, text, { flag: 'wx', mode })
      renameSync(temporary, file)
    } finally {
      rmSync(temporary, { force: true })
    }
    return file
  })
}

export interface Queue {
  /** Records waiting for this workspace's graph; null when its graph or store is unknown. */
  events: number | null
  /** Records waiting in every graph of this account (loom-memory's routing ledger). */
  allEvents: number | null
  /** Last successful upload for this workspace's graph (ms), null when none or unknown. */
  lastUpload: number | null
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
  const unknown: Queue = { events: null, allEvents: null, lastUpload: null }
  if (!secret) return unknown
  const lib = await sqlite()
  if (!lib) return { ...unknown, error: 'node:sqlite is not available in this worker runtime' }
  let graphs: (string | null)[]
  try {
    graphs = routedGraphs(lib, home, secret, base)
  } catch {
    return { ...unknown, error: 'loom-memory’s queue could not be read' }
  }
  const queue: Queue = { events: graph === undefined ? null : 0, allEvents: 0, lastUpload: null }
  let failed = false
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
    if (graph !== undefined && g === graph) {
      queue.events = store.events
      queue.lastUpload = store.lastUpload
    }
  }
  if (failed) {
    queue.allEvents = null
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
export async function fetchGraphs(secret: Secret, fetcher: typeof fetch = fetch): Promise<Graphs> {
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
      accountName = safeText(g.name, secret, 254)
      graphs.push({ slug: null, label: 'Personal', isOrgDefault: false })
    } else if (typeof g.slug === 'string' && GRAPH_SLUG.test(g.slug) && safeText(g.slug, secret, 101) === g.slug) {
      // A slug is shown, stored and put into agents' environments, so one that could be the
      // credential (a legacy bearer can look like a slug) is dropped like any other such text.
      const label = safeText(g.label, secret) ?? safeText(g.name, secret) ?? g.slug
      graphs.push({ slug: g.slug, label, isOrgDefault: g.isOrgDefault === true })
    }
  }
  return { graphs, accountName }
}
