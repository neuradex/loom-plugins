// The plugin's worker: it reads loom-memory's files on this machine, asks Loom for the graph
// list, answers the panel, keeps the status bar item current, and adds the picked graph to the
// environment of agents Orca launches. The panel has no network or file access; this does.
//
// loom.ts keeps the credential in a Secret that nothing here returns, stores or logs. Text the
// panel shows is a stable code from src/i18n.ts; the panel draws it. The status bar and the
// loom.status command use the panel's language: an en, ko or ja setting, else the Orca UI
// language the panel reported, else the language that panel chose. This process's locale is
// not an input. Orca does not give its UI language to the worker.
import type { OrcaWorkerApi } from 'orca/worker'
import { readCodex } from './codex.ts'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, lstatSync, readlinkSync, statSync, watch, type FSWatcher } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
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
import { isLang, resolveLang, say, type Lang } from './i18n.ts'
import { findLoomMemoryCli, liveLink, NO_LINK, realHome, runLogin, type LoginAnswer, type LoginRun } from './login.ts'

export const STATUS_ITEM = 'loom-status'
/** The variable the agent.launch.before hook sets: the picked graph's slug, '' for personal. */
export const GRAPH_ENV = 'LOOM_MEMORY_GRAPH'
/** Set with GRAPH_ENV: the workspace's real path. loom-memory (0.6.0) lets GRAPH_ENV outrank
 * .loom.yml only inside it, so a subagent or shell that leaves the workspace keeps its own. */
export const GRAPH_ROOT_ENV = 'LOOM_MEMORY_GRAPH_ROOT'
/** Orca's limit for a status bar item's text. */
export const STATUS_TEXT_MAX = 64
/** Fixed status bar texts that replace one revealing a token: the first that reveals none. */
const SAFE_BAR = ['Loom', 'L', '·', '-', '?']
const GRAPHS_TTL_MS = 5 * 60_000
const POLL_MS = 60_000
/** After a link is handed out, how often and for how long sign-in is looked for, besides the
 * folder watcher. */
const LOGIN_CHECK_MS = 2_000
const LOGIN_WAIT_MS = 15 * 60_000
/** What a press on Log in says while Loom refuses a sign-in that looks valid here. A stable code;
 * the panel draws it. loom-memory 0.4.6 signs in again only once it has marked the sign-in for
 * renewal, which it does itself. */
export const REJECTED = 'login.rejected'
/** What a press says while config.json is unusable: loom-memory's login cannot read it either. */
export const CONFIG_ERROR = 'login.configError'
const sameKey = (a: string, b: string) => {
  const x = createHash('sha256').update(a).digest()
  const y = createHash('sha256').update(b).digest()
  return timingSafeEqual(x, y)
}

/** One-use keys, one per open panel (by the panel id Orca gives each open panel). `take` is true
 * only for the key last issued to that same panel, and spends it either way. */
export class PressKeys {
  private keys = new Map<string, string>()
  issue(panel: string): string {
    const key = randomBytes(24).toString('base64url')
    this.keys.set(panel, key)
    return key
  }
  take(panel: string, key: unknown): boolean {
    const expected = this.keys.get(panel)
    this.keys.delete(panel)
    return typeof key === 'string' && key !== '' && expected !== undefined && sameKey(key, expected)
  }
  clear(): void {
    this.keys.clear()
  }
}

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

/** The workspace's real path (symlinks resolved), for GRAPH_ROOT_ENV, or null when there is
 * none to give: no path, an empty or relative one, a workspace on another host (its path names
 * nothing here), or one that does not resolve (missing, a dangling link, unreadable). Read on
 * every launch, never cached, so a folder created or a link retargeted later is followed. */
export async function workspaceRoot(row: { hostId: string | null; path: string } | null): Promise<string | null> {
  // An empty path is not absolute either.
  if (!row || !isAbsolute(row.path) || !isLocal(row)) return null
  try {
    return await realpath(row.path)
  } catch {
    return null
  }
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

/**
 * Calls `publish` when `read()` differs (by `same`) from what was last published. What was read
 * is recorded only once `publish` resolves, so a failed publish is tried again at the next check;
 * one publish runs at a time, and a check that comes meanwhile is made again when it ends. The
 * first check only records.
 */
export function changeWatch<T>(read: () => T, publish: () => Promise<unknown>, same: (a: T, b: T) => boolean = Object.is) {
  let last: { value: T } | null = null
  let busy = false
  /** A check came while a publish ran: it is made again once that publish ends. */
  let again = false
  async function check(): Promise<void> {
    const now = read()
    if (last === null) {
      last = { value: now }
      return
    }
    if (busy) {
      again = true
      return
    }
    if (same(now, last.value)) return
    busy = true
    try {
      await publish()
      last = { value: now }
    } catch {
      // Kept as it was: the next check publishes again.
    } finally {
      busy = false
    }
    if (again) {
      again = false
      await check()
    }
  }
  return { check }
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
        ? { file: s.loomYml.file, graph: null, error: 'cred.loomYml' }
        : s.loomYml,
    destination:
      s.destination.known && hidden(s.destination.graph)
        ? { known: false, reason: 'cred.destination' }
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

export default function activate(orca: OrcaWorkerApi): Promise<void> {
  let graphsCache: { credential: string; at: number; value: Graphs } | null = null
  let seq = 0
  /** pickGraph requests are numbered as they start. Per pick key, `owner` is the request whose
   * write last succeeded (a clear counts). Writes to one key run one at a time (withKey), so the
   * owner check and the storage call cannot interleave with another request's: a request never
   * overwrites or takes back a pick that a newer request stored, and a failed write changes
   * nothing. */
  let requests = 0
  const owner = new Map<string, number>()
  /** Per pick key, tokens a cleanup (removeIfSecret) of that key saw before its read, kept for the
   * life of the worker: a stored slug, or a launch's read of it taken before the cleanup removed it,
   * that reveals one of them is never launched, even after the token has rotated away. A slug that
   * reveals none of them is not affected. */
  const suspect = new Map<string, string[]>()
  const withSuspect = (key: string, credentials: readonly string[]) => [...credentials, ...(suspect.get(key) ?? [])]
  const keyLocks = new Map<string, Promise<unknown>>()
  async function withKey<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = keyLocks.get(key) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.catch(() => undefined)
    keyLocks.set(key, tail)
    try {
      return await run
    } finally {
      if (keyLocks.get(key) === tail) keyLocks.delete(key)
    }
  }

  /** What the status bar may be showing now: set before each update is sent, since Orca can
   * apply it before the call returns. Every update runs through `barQueue`, one at a time. */
  let barShown: { text: string; tooltip: string } | null = null
  let barQueue: Promise<void> = Promise.resolve()
  const barTask = (task: () => Promise<void>): Promise<void> => (barQueue = barQueue.then(task, task).catch(() => undefined))
  const credentialsNow = () => readEnrollment(dataHome()).credentials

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

  /** Plugin setting `language`, read at startup and on change. auto until then. */
  let languageSetting = 'auto'
  /** Orca's UI language as the panel last read it. Null until a panel reports; '' when Orca gave none. */
  let orcaTag: string | null = null
  /** Language the panel resolved when it last spoke. Kept when Orca's language is not en, ko or ja. */
  let panelChoice: Lang | null = null
  /** A panel report arrived, so a storage read still in flight must not overwrite it. */
  let languageReports = 0
  let languageWrite = false
  let languageDirty = false
  const LANGUAGE_KEY = 'loom.language'
  /** Same rule as the panel. This process's locale is never an input: it is not Orca's UI language,
   * and before a panel has spoken the bar would otherwise diverge from an English Orca. */
  const langNow = (): Lang =>
    resolveLang({
      setting: languageSetting,
      orca: orcaTag === null ? undefined : orcaTag,
      runtime: panelChoice ?? undefined
    })
  function acceptOrcaTag(value: string): string | null {
    const tag = value.trim()
    if (tag === '') return ''
    return /^[A-Za-z]{1,8}(?:[_-][A-Za-z0-9]{1,8}){0,3}$/.test(tag) ? tag : null
  }
  function noteLanguage(language: unknown, orcaLocale: unknown): void {
    const tag = typeof orcaLocale === 'string' ? acceptOrcaTag(orcaLocale) : null
    if (!isLang(language) && tag === null) return
    languageReports += 1
    if (isLang(language)) panelChoice = language
    if (tag !== null) orcaTag = tag
    void persistLanguage()
  }
  function languageRecord(): { lang?: Lang; orca?: string } | null {
    const value: { lang?: Lang; orca?: string } = {}
    if (panelChoice) value.lang = panelChoice
    if (orcaTag !== null) value.orca = orcaTag
    return value.lang || value.orca !== undefined ? value : null
  }
  async function persistLanguage(): Promise<void> {
    languageDirty = true
    if (languageWrite) return
    languageWrite = true
    try {
      while (languageDirty) {
        languageDirty = false
        const value = languageRecord()
        if (!value) continue
        await orca.storage.set(LANGUAGE_KEY, value).catch(() => undefined)
      }
    } finally {
      languageWrite = false
      if (languageDirty) void persistLanguage()
    }
  }
  async function restoreLanguage(): Promise<void> {
    const value = await orca.storage.get(LANGUAGE_KEY).catch(() => null)
    if (languageReports > 0 || !value || typeof value !== 'object') return
    const record = value as { lang?: unknown; orca?: unknown }
    if (isLang(record.lang)) panelChoice = record.lang
    if (typeof record.orca === 'string') {
      const tag = acceptOrcaTag(record.orca)
      if (tag !== null) orcaTag = tag
    }
  }
  async function refreshLang(): Promise<void> {
    const before = langNow()
    languageSetting = await setting<string>('language', 'auto')
    if (langNow() !== before) await status().catch(() => undefined)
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
        error: error instanceof GraphsError ? error : new GraphsError('bad_answer', 'graphs.badAnswer')
      }
    }
  }

  function destinationOf(
    workspace: Workspace | null,
    loomYml: LoomStatus['loomYml'],
    installationGraph: string | null,
    isNamed: boolean
  ): LoomStatus['destination'] {
    if (!workspace) return { known: false, reason: isNamed ? 'dest.notListed' : 'dest.noWorkspace' }
    if (!workspace.local || !workspace.path) {
      return { known: false, reason: 'dest.remote' }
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
      project && hidden(project.graph) ? { file: project.file, graph: null, error: 'cred.loomYml' } : project
    const destination: LoomStatus['destination'] =
      real.known && hidden(real.graph) ? { known: false, reason: 'cred.destination' } : real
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
      graphsError = 'graphs.expired'
    }
    let picked: LoomStatus['picked'] = null
    const account = enrollment.connection === 'connected' || enrollment.connection === 'expired' ? accountOf(secret) : null
    if (workspace?.listed) {
      const key = pickKey(workspace.id)
      const value = await orca.storage.get(key).catch(() => null)
      picked = storedPick(value, account, withSuspect(key, credentials))
    }
    const graphMode = await mode()
    const result: LoomStatus = {
      seq: mine,
      checkedAt: Date.now(),
      codex: await readCodex(home),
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
      devCli: Boolean(process.env.LOOM_MEMORY_CLI),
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
    if (mine === seq) await showInStatusBar(out)
    out = scrub(out)
    if (mine === seq) orca.panels.post('loom.status', out)
    return out
  }

  /** Shows `s` in the status bar (unless a newer status started), then makes sure what the bar
   * shows reveals no token read after that update returned (ensureBarSafe). */
  function showInStatusBar(s: LoomStatus): Promise<void> {
    return barTask(async () => {
      if (s.seq === seq) await sendBar({ ...barOf(scrubStatus(s, credentialsNow())), visible: true })
      await ensureBarSafe()
    })
  }

  /** Sends one status bar update; `barShown` holds it from the moment it is sent. Orca keeps the
   * fields an update omits, so every update names text and tooltip. */
  async function sendBar(fields: { text: string; tooltip: string; tone?: 'neutral' | 'warning' | 'danger'; visible: boolean }) {
    // Never draw a token: a redraw computed before a rotation (or a label that happens to equal the new
    // token) is replaced in both fields, since the host keeps any field an update leaves out.
    const now = credentialsNow()
    if (exposes(fields.text, now) || exposes(fields.tooltip, now)) {
      const safe = safeBarText(now)
      fields = { ...fields, text: safe, tooltip: safe }
    }
    const before = barShown
    barShown = { text: fields.text, tooltip: fields.tooltip }
    try {
      await orca.host.call('statusBar.update', { id: STATUS_ITEM, ...fields })
    } catch {
      barShown = before // Desktop only; a browser client or a test host without it has no status bar.
    }
  }

  const barReveals = (now: readonly string[]) => barShown !== null && (exposes(barShown.text, now) || exposes(barShown.tooltip, now))
  /** Fixed replacement text that reveals none of `now`; the empty text when every fixed text does
   * (it cannot contain a non-empty token). */
  const safeBarText = (now: readonly string[]) => SAFE_BAR.find((t) => !exposes(t, now)) ?? ''

  /** Replaces what the bar shows while it reveals a token, checking each replacement against the
   * tokens read after it was sent (a token can change while an update waits, even to the very
   * text just sent). It runs whatever status request is newest, so the bar an older call showed
   * is still cleared. Replacements are fixed text with nothing from Loom or config.json in it;
   * after two the item is also hidden, and the last resort is empty text and tooltip. */
  async function ensureBarSafe(): Promise<void> {
    for (let attempt = 0; attempt < SAFE_BAR.length + 2; attempt++) {
      const now = credentialsNow()
      if (!barReveals(now)) return
      await sendBar({ text: safeBarText(now), tooltip: safeBarText(now), tone: 'neutral', visible: attempt < 2 })
    }
    if (barReveals(credentialsNow())) await sendBar({ text: '', tooltip: '', tone: 'neutral', visible: false })
  }

  /** Called when loom-memory's folder changes. It does not wait behind an update whose reply is
   * still pending (Orca may already show it): a bar that reveals a token read now is hidden at
   * once with empty text and tooltip, which no token can match (so a token that keeps turning
   * into the replacement cannot keep it cycling); the next status shows the bar again. */
  function barChanged(): void {
    if (barReveals(credentialsNow())) void sendBar({ text: '', tooltip: '', tone: 'neutral', visible: false })
    void barTask(ensureBarSafe)
  }

  function barOf(s: LoomStatus): { text: string; tone: 'neutral' | 'warning' | 'danger'; tooltip: string } {
    const lang = langNow()
    const where = s.destination.known ? (s.destination.graph ?? say(lang, 'word.personalLower')) : '?'
    const ok = s.connection === 'connected'
    const tone = ok ? (s.graphsError ? 'warning' : 'neutral') : s.connection === 'expired' ? 'warning' : 'danger'
    const tooltip = ok
      ? say(lang, 'bar.ok', { account: s.accountName ?? say(lang, 'bar.signedIn'), where })
      : s.connection === 'expired'
        ? say(lang, 'bar.expired')
        : say(lang, 'bar.signedOut')
    return { text: statusText(where, ok ? '✓' : '✗'), tone, tooltip: tooltip.slice(0, 200) }
  }

  // `workspaceId` (dev requests; the panel never sends it) reads that workspace without
  // moving focus. An id Orca does not list answers with workspace null.
  orca.panels.handle('loom.status', async (input) => {
    const refresh = input?.refresh === true
    // The panel's own read carries the language it resolved. A named dev read does not retarget the bar.
    if (typeof input?.workspaceId !== 'string') {
      noteLanguage(input?.language, input?.orcaLocale)
      return status(refresh)
    }
    return status(refresh, { workspace: await named(input.workspaceId) })
  })

  /** Under the key's lock: removes the stored pick when its slug reveals a token read now
   * (delete, else overwrite with a value storedPick never accepts). */
  async function removeIfSecret(key: string): Promise<void> {
    // A token seen before the read counts too: rotating it away mid-read must not keep a pick that was a secret.
    // They also guard launches and status while the read is held, since the pick is still stored.
    // Kept even after a removal: a launch may have read the pick before it was removed and get
    // that read back only after the token rotated away.
    const before = [...new Set(withSuspect(key, credentialsNow()))]
    suspect.set(key, before)
    const value = await orca.storage.get(key).catch(() => null)
    const graph = value && typeof value === 'object' && 'graph' in value ? (value as { graph: unknown }).graph : null
    if (typeof graph !== 'string' || !exposes(graph, [...before, ...credentialsNow()])) return
    if (await orca.storage.delete(key).then(() => true, () => false)) return
    await orca.storage.set(key, { revoked: true }).catch(() => undefined)
  }

  // Sign-in. Nothing is run until a press on Log in. The link is read from loom-memory's running
  // listener at each press and handed to that press only: never posted, stored, logged or cached.
  /** One key per open panel, posted to that panel only and good for one loom.loginLink: a
   * request without it (`orca plugin dev request`, which sees no posts) never gets the link. */
  const pressKeys = new PressKeys()
  /** The one login command that may be running, owned here: stopped on deactivate. */
  let loginRun: { run: LoginRun; answer: Promise<LoginAnswer> } | null = null
  /** Starts `cli.js login` (once at a time) to bring a listener up, and answers with its link.
   * Never after deactivate: a press still waiting on a probe must not start a command no one
   * would stop. */
  function startListener(home: string): Promise<LoginAnswer> {
    if (stopped) return Promise.resolve({ kind: 'error', message: NO_LINK })
    if (loginRun) return loginRun.answer
    const choice = findLoomMemoryCli()
    if ('error' in choice) return Promise.resolve({ kind: 'error', message: choice.error })
    const run = runLogin(choice.cli, home, { dev: choice.dev })
    const current = { run, answer: run.answer }
    loginRun = current
    // Free the slot only once the command has really exited (SIGKILL included).
    void run.exited.then(() => {
      if (loginRun === current) loginRun = null
    })
    return run.answer
  }
  async function loginLink(): Promise<LoginAnswer> {
    const local = readEnrollment(dataHome()).enrollment.connection
    if (local === 'config_error') return { kind: 'error', message: CONFIG_ERROR }
    if (local === 'connected' || local === 'expired') {
      // Loom may refuse a credential that looks good here: ask Loom again before saying so.
      const now = await status(true)
      if (now.connection === 'rejected') {
        awaitSignIn()
        return { kind: 'error', message: REJECTED }
      }
      return { kind: 'connected' }
    }
    // not_connected, or reconnect_needed (loom-memory's login signs in again for that one).
    const home = realHome(dataHome())
    const running = await liveLink(home)
    if (stopped) return { kind: 'error', message: NO_LINK }
    if (running) return { kind: 'link', url: running }
    const started = await startListener(home)
    if (started.kind === 'connected') void status(true).catch(() => undefined)
    if (started.kind !== 'link' || stopped) return started.kind === 'link' ? { kind: 'error', message: NO_LINK } : started
    // The listener login.json names now: the one just started, or one that replaced it since.
    const url = await liveLink(home)
    if (stopped) return { kind: 'error', message: NO_LINK }
    return url ? { kind: 'link', url } : { kind: 'error', message: NO_LINK }
  }
  /** Until sign-in completes (or LOGIN_WAIT_MS passes), looks for it every LOGIN_CHECK_MS too, in
   * case the folder watcher misses config.json being written. */
  let loginTimer: ReturnType<typeof setInterval> | null = null
  function awaitSignIn(): void {
    if (loginTimer) clearInterval(loginTimer)
    const until = Date.now() + LOGIN_WAIT_MS
    loginTimer = setInterval(() => {
      if (Date.now() > until || stopped) {
        if (loginTimer) clearInterval(loginTimer)
        loginTimer = null
        return
      }
      connectionChanged()
    }, LOGIN_CHECK_MS)
    loginTimer.unref?.()
  }
  /** Reads the status again (and posts it) when loom-memory's connection changed: a sign-in
   * finished, was removed, or needs renewing. While a press waits for a sign-in, a renewed token
   * counts too (it can end a refusal). */
  const signInWatch = changeWatch(
    () => {
      const { enrollment, credentials } = readEnrollment(dataHome())
      return { connection: enrollment.connection, credential: createHash('sha256').update(credentials.join('\n')).digest('hex') }
    },
    async () => {
      const posted = await status(true)
      if (posted.connection === 'connected' || posted.connection === 'expired') {
        if (loginTimer) clearInterval(loginTimer)
        loginTimer = null
      }
    },
    (a, b) => a.connection === b.connection && (loginTimer === null || a.credential === b.credential)
  )
  const connectionChanged = () => void signInWatch.check()
  orca.panels.handle('loom.loginKey', (_input, { panel }) => {
    const key = pressKeys.issue(panel.id)
    orca.panels.post('loom.loginKey', { key }, { panel: panel.id })
    return { ok: true as const }
  })
  // The link itself, for the panel to open right away: a press on Log in, with its panel's key.
  orca.panels.handle('loom.loginLink', async (input, { panel }) => {
    const key = input && typeof input === 'object' ? (input as { key?: unknown }).key : undefined
    if (!pressKeys.take(panel.id, key)) return { kind: 'error' as const, message: 'login.pressAgain' }
    const answer = await loginLink()
    if (answer.kind === 'link') awaitSignIn()
    return answer
  })

  orca.panels.handle('loom.pickGraph', async ({ workspaceId, graph, clear, named: byName }): Promise<Picked> => {
    const mine = ++requests
    // The panel picks for the focused workspace it showed. A dev request may pass `named` to
    // pick for any workspace Orca lists, so a launch there can be checked without focus.
    const workspace = byName === true ? await named(workspaceId) : await focused()
    const after = () => (byName === true ? status(false, { workspace }) : status())
    const refuse = async (message: string): Promise<Picked> => ({ applied: 'none', message, status: await after() })
    // A named raw worktree id resolves to its listed id, which is then the only key used.
    if (!workspace || (byName !== true && workspace.id !== workspaceId)) {
      return refuse(
        byName === true
          ? 'pick.notListedNamed'
          : 'pick.focusMoved'
      )
    }
    if (clear) {
      const key = pickKey(workspace.id)
      const cleared = await withKey(key, async () => {
        if ((owner.get(key) ?? 0) > mine) return 'newer'
        await orca.storage.delete(key)
        owner.set(key, mine)
        return 'cleared'
      })
      if (cleared === 'newer') return refuse('pick.newer')
      return { applied: 'none', message: 'pick.cleared', status: await after() }
    }
    // A pick is kept only under an id workspace.list returned: an unlisted id's launches cannot
    // be told apart from another workspace's, so its pick could reach the wrong agents.
    if (!workspace.listed) return refuse('pick.unlisted')
    if ((await mode()) === 'off') return refuse('pick.off')
    if (graph !== null && !GRAPH_SLUG.test(graph)) return refuse('pick.badSlug')
    // Only a graph Loom lists for the signed-in account, checked against a fresh-enough list.
    const { secret, enrollment, credentials } = readEnrollment(dataHome())
    if (!secret || enrollment.connection !== 'connected') return refuse('pick.signedOut')
    const account = accountOf(secret)
    if (!account) return refuse('pick.noAccount')
    if (graph !== null && exposes(graph, credentials)) return refuse('pick.credential')
    const listed = (await graphs(secret, credentials, false)).value
    if (!listed) return refuse('pick.listFailed')
    if (!listed.graphs.some((g) => g.slug === graph)) return refuse('pick.notInList')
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
    if (!still()) return refuse('pick.signinChanged')
    const key = pickKey(workspace.id)
    // Takes a stored pick back. A failed delete is overwritten with a value storedPick never
    // accepts (not null, which is personal memory); only if that fails too does the slug stay,
    // and the reply says so. storedPick still refuses a slug that reveals a credential.
    const takeBack = async (): Promise<Picked> => {
      // Under the key's lock, and only while this request still owns the pick: a newer request
      // that stored its own pick meanwhile keeps it.
      const outcome = await withKey(key, async () => {
        if (owner.get(key) !== mine) return 'newer'
        if (await orca.storage.delete(key).then(() => true, () => false)) return 'gone'
        return (await orca.storage.set(key, { revoked: true }).then(() => true, () => false)) ? 'gone' : 'stuck'
      })
      return refuse(
        outcome === 'newer' ? 'pick.replaced' : outcome === 'gone' ? 'pick.notKept' : 'pick.stuck'
      )
    }
    // Stored only once it is checked, so a refused pick never reaches a later launch; never over
    // a pick a newer request stored, and a write that fails is no pick at all.
    const stored = await withKey(key, async () => {
      if ((owner.get(key) ?? 0) > mine) return 'newer'
      if (!still()) return 'changed'
      const ok = await orca.storage.set(key, { graph, account }).then(() => true, () => false)
      if (ok) {
        owner.set(key, mine)
        return 'stored'
      }
      // The pick still stored (an earlier one) may have become a credential while this write
      // was in flight: it is removed, still under the key's lock, so no launch gets it later.
      await removeIfSecret(key)
      return 'failed'
    })
    if (stored === 'newer') return refuse('pick.newer')
    if (stored === 'changed') return refuse('pick.signinChanged')
    if (stored === 'failed') return refuse('pick.failed')
    // The sign-in can change while storage writes or while the reply's status is read: checked
    // after each, with no await between the last check and the reply. The reply never names the
    // slug, so it cannot echo one that has just become a credential.
    if (!still()) return takeBack()
    const shown = await after()
    if (!still()) return takeBack()
    return {
      applied: 'env',
      message: 'pick.saved',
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
    let key = ''
    let root: string | null = null
    try {
      if ((await mode()) !== 'env') return next(event)
      current = currentAccount()
      if (!current) return next(event)
      const row = resolveRow(await orca.host.call('workspace.list', {}), event.workspaceId)
      if (!row) return next(event)
      key = pickKey(row.id)
      // Read before the pick, so every await is behind the checks below.
      root = await workspaceRoot(row)
      pick = storedPick(await orca.storage.get(key), current.account, current.credentials)
    } catch {
      return next(event)
    }
    if (!pick) return next(event)
    // Checked again with no await before next(): the token may have rotated while the list or
    // storage answered, and a slug that now reveals a credential must not reach the agent.
    const now = currentAccount()
    if (!now || now.account !== current.account) return next(event)
    // Also the tokens a cleanup of this pick saw: its read may still be held, so the slug that
    // was a token is still stored, though the token has rotated away.
    if (pick.graph !== null && exposes(pick.graph, withSuspect(key, [...current.credentials, ...now.credentials]))) return next(event)
    // The two variables always name the same workspace, so the root is always set with the
    // graph: "" when this workspace has none to give. Orca calls this hook with an empty env and
    // spreads what it returns over the launch's own env, so a key left out here would keep a root
    // already in that env (another workspace's), and loom-memory treats "" as no root.
    return next({ ...event, env: { ...event.env, [GRAPH_ENV]: pick.graph ?? '', [GRAPH_ROOT_ENV]: root ?? '' } })
  })

  orca.events.on('workspace.changed', async () => {
    await status().catch(() => undefined)
  })

  orca.commands.register('loom.status', async () => {
    const s = await status(true)
    const lang = langNow()
    if (s.connection !== 'connected') return say(lang, `cmd.${s.connection}`)
    const where = s.destination.known ? (s.destination.graph ?? say(lang, 'word.personalLower')) : say(lang, 'word.unknown')
    const account = s.accountName ?? s.userId ?? say(lang, 'bar.signedIn')
    return say(lang, 'cmd.connected', { account, where, queued: s.queue.events ?? '?' })
  })

  try {
    orca.settings.onDidChange(() => {
      void refreshLang()
    })
  } catch {
    // A host without settings keeps the language a panel already reported.
  }

  // A plugin with main and status bar items keeps its worker running while it is enabled.
  connectionChanged()
  const timer = setInterval(() => {
    void barTask(ensureBarSafe)
    void status().catch(() => undefined)
  }, POLL_MS)
  timer.unref?.()
  // A token can change at any time after the bar was set (loom-memory rotates it, a sign-in
  // writes it): when anything in loom-memory's folder changes, the bar is checked against the
  // tokens read then. Without a watcher (the folder is missing), the poll above still checks.
  // If the folder does not exist yet, its nearest existing parent is watched until it appears;
  // then the folder itself is watched and the bar checked at once (a sign-in may have written
  // config.json before the folder's watch began).
  // Watch the data folder and its parent, and, when the path goes through a symlink, its target and
  // the target's parent. A parent sees its child renamed, removed or recreated; the folder's inode
  // tells a recreated folder from the old one. Whenever what should be watched changes, it is
  // watched again. A missing folder is watched from its nearest existing parent.
  let watchers: FSWatcher[] = []
  let stopped = false
  const inodeOf = (path: string): number | null => {
    try {
      return statSync(path).ino
    } catch {
      return null
    }
  }
  const nearest = (path: string): string => {
    let dir = path
    while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir)
    return dir
  }
  const watchPlan = (): { paths: string[]; key: string } => {
    const home = dataHome()
    const paths = new Set<string>()
    const add = (path: string) => {
      paths.add(nearest(path))
      if (existsSync(path) && dirname(path) !== path) paths.add(dirname(path))
    }
    add(home)
    // Follow a symlinked folder (even a dangling one) to its target, a few links deep.
    let link = home
    for (let depth = 0; depth < 8; depth++) {
      let target: string
      try {
        if (!lstatSync(link).isSymbolicLink()) break
        target = resolve(dirname(link), readlinkSync(link))
      } catch {
        break
      }
      add(target)
      add(dirname(target))
      link = target
    }
    const list = [...paths].sort()
    return { paths: list, key: JSON.stringify([list, inodeOf(home)]) }
  }
  const watchHome = (): void => {
    if (stopped) return
    for (const w of watchers) w.close()
    watchers = []
    const plan = watchPlan()
    const onEvent = () => {
      if (stopped) return
      if (watchPlan().key !== plan.key) watchHome()
      barChanged()
      connectionChanged()
    }
    for (const path of plan.paths) {
      try {
        const w = watch(path, onEvent)
        w.on('error', () => undefined)
        w.unref?.()
        watchers.push(w)
      } catch {
        // Best effort; the poll still re-checks the bar.
      }
    }
    barChanged()
  }
  watchHome()
  stopTimer = () => {
    stopped = true
    clearInterval(timer)
    if (loginTimer) clearInterval(loginTimer)
    loginRun?.run.stop()
    pressKeys.clear()
    for (const w of watchers) w.close()
  }
  return (async () => {
    await restoreLanguage()
    languageSetting = await setting<string>('language', 'auto')
    await status().catch(() => undefined)
  })()
}

let stopTimer: (() => void) | null = null

export function deactivate(): void {
  stopTimer?.()
  stopTimer = null
}
