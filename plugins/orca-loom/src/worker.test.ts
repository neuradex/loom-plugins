// Runs src/worker.ts's activate(orca) over a mock host, against a throwaway loom-memory home.
import { afterEach, assert, hostError, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { addStore, alive, FAKE_REFRESH, FAKE_TOKEN, fakeCli, fakeKey, fakeListener, type FakeListener, fakeLoom, makeHome, printsLink, type Seen, USER_ID, writeConfig } from './fixtures/home.ts'
import fc from 'fast-check'
import { say } from './i18n.ts'
import { exposes } from './loom.ts'
import * as main from './worker.ts'
import { pickKey, PressKeys, STATUS_TEXT_MAX, statusText } from './worker.ts'

const realFetch = globalThis.fetch
let worker: TestWorker | undefined
afterEach(async () => {
  await worker?.deactivate()
  worker = undefined
  globalThis.fetch = realFetch
  delete process.env.LOOM_MEMORY_HOME
  delete process.env.LOOM_MEMORY_CLI
})

type Row = { id: string; kind: 'worktree' | 'folder'; name: string; path: string; branch: string | null; hostId: string | null }

function setup(
  options: {
    connected?: boolean
    expired?: boolean
    url?: string
    graphMode?: string
    loomYml?: string
    focus?: string
    displayName?: string
    rows?: (workspace: string) => Row[]
    storage?: Record<string, unknown>
    truncated?: boolean
    settings?: Record<string, string>
    /** Host answers that replace the defaults; given the home so they can rotate a token. */
    results?: (dirs: { home: string; workspace: string }, rows: Row[]) => Record<string, unknown>
  } = {}
) {
  const dirs = makeHome({ connected: options.connected, expired: options.expired, url: options.url })
  process.env.LOOM_MEMORY_HOME = dirs.home
  const seen: Seen = { calls: [] }
  globalThis.fetch = fakeLoom(seen)
  if (options.loomYml !== undefined) writeFileSync(join(dirs.workspace, '.loom.yml'), options.loomYml)
  const rows = options.rows?.(dirs.workspace) ?? [
    { id: 'wt-1', kind: 'worktree', name: 'web', path: dirs.workspace, branch: 'main', hostId: 'local' }
  ]
  const host = mockHost({
    settings: { ...(options.graphMode ? { graphMode: options.graphMode } : {}), ...options.settings },
    storage: (options.storage ?? {}) as never,
    results: {
      'workspace.readContext': { workspaceId: options.focus ?? 'wt-1', branch: 'main', displayName: options.displayName ?? 'web', terminals: [] },
      'workspace.list': { workspaces: rows, truncated: options.truncated ?? false },
      'statusBar.update': { ok: true },
      ...options.results?.(dirs, rows)
    }
  })
  return { ...dirs, host, seen }
}

/** Everything the worker could have leaked a credential into. */
function leaks(w: TestWorker, ...values: unknown[]): boolean {
  const text = JSON.stringify([w.logs, w.posts, w.host.data(), w.host.calls, values])
  return text.includes(FAKE_TOKEN) || text.includes(FAKE_REFRESH)
}

const launch = (workspaceId: string | null) => ({
  agent: 'claude',
  workspaceId,
  workspaceKind: workspaceId ? (workspaceId.startsWith('folder:') ? ('folder' as const) : ('worktree' as const)) : null,
  command: 'claude',
  env: {}
})

/** A launch's env without LOOM_MEMORY_GRAPH_ROOT, for tests about which pick applies (the
 * root's own cases are the `root:` tests at the end). */
function graphOnly(env: Record<string, string>): Record<string, string> {
  const { LOOM_MEMORY_GRAPH_ROOT: _root, ...rest } = env
  return rest
}

async function launchEnv(w: TestWorker, workspaceId: string | null): Promise<Record<string, string>> {
  const decision = await w.hooks.fire('agent.launch.before', launch(workspaceId))
  assert.equal(decision.kind, 'continue')
  return decision.kind === 'continue' ? decision.event.env : {}
}

test('reports the account, graph and queue without the token', async () => {
  const { home, host } = setup({ loomYml: 'graph: acme\n' })
  addStore(home, null, { routes: ['acme'] })
  addStore(home, 'acme', { events: 4, lastSuccess: 1234 })
  worker = await mountWorker(main, { host })
  const status = await worker.request('loom.status', { refresh: true })
  assert.equal(status.connection, 'connected')
  assert.equal(status.accountName, 'someone@example.com')
  assert.deepEqual(status.destination, { known: true, graph: 'acme', source: 'loom-yml' })
  assert.equal(status.apiOrigin, 'https://loom.test')
  assert.equal(status.queue.events, 4)
  assert.equal(status.queue.lastUpload, 1234)
  const bar = host.callsOf('statusBar.update').at(-1) as { text: string; tone: string }
  assert.equal(bar.text, 'Loom: acme ✓')
  assert.ok(!leaks(worker, status), 'a credential reached a log, post, storage or host call')
  assert.deepEqual(worker.refusals, [])
})

test('never sends the token to a URL loom-memory would refuse', async () => {
  const { host, seen } = setup({ url: 'http://loom.example' })
  worker = await mountWorker(main, { host })
  const status = await worker.request('loom.status', { refresh: true })
  assert.equal(status.connection, 'config_error')
  assert.equal(status.apiOrigin, null)
  assert.equal(seen.calls.length, 0)
})

test('an expired token is shown as expired and not used', async () => {
  const { host, seen } = setup({ expired: true })
  worker = await mountWorker(main, { host })
  const status = await worker.request('loom.status', { refresh: true })
  assert.equal(status.connection, 'expired')
  assert.ok(status.graphsError)
  assert.equal(seen.calls.length, 0)
  const bar = host.callsOf('statusBar.update').at(-1) as { text: string; tone: string }
  assert.equal(bar.text, 'Loom: personal ✗')
  assert.equal(bar.tone, 'warning')
})

test('a refused sign-in is shown as refused, and the old list is dropped', async () => {
  const { host } = setup()
  worker = await mountWorker(main, { host })
  assert.ok((await worker.request('loom.status', { refresh: true })).graphs)
  globalThis.fetch = fakeLoom(undefined, { response: () => new Response('no', { status: 401 }) })
  const status = await worker.request('loom.status', { refresh: true })
  assert.equal(status.connection, 'rejected')
  assert.equal(status.graphs, null)
  assert.equal(status.accountName, null)
})

test('another account never sees the previous account’s cached list', async () => {
  const { home, host, seen } = setup()
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  const before = seen.calls.length
  writeConfig(home, {
    token: 'another-token-value-that-is-long',
    userId: '99999999-2222-4333-8444-555555555555',
    oauth: { refreshToken: 'x', expiresAt: Date.now() + 60_000 },
    url: 'https://loom.test'
  })
  await worker.request('loom.status', {})
  assert.equal(seen.calls.length, before + 1, 'the cache served another account without asking Loom')
})

test('shows a signed-out state and the login page', async () => {
  const { host } = setup({ connected: false })
  worker = await mountWorker(main, { host })
  const status = await worker.request('loom.status', {})
  assert.equal(status.connection, 'not_connected')
  // The panel opens a fixed login page: no configured URL reaches it.
  assert.equal('loginUrl' in status, false)
  const bar = host.callsOf('statusBar.update').at(-1) as { text: string; tone: string }
  assert.equal(bar.text, 'Loom: personal ✗')
  assert.equal(bar.tone, 'danger')
})

test('env mode: a picked graph reaches a launch in that workspace only', async () => {
  const { host } = setup()
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  const picked = await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme-research' })
  assert.equal(picked.applied, 'env')
  assert.deepEqual(picked.status.picked, { graph: 'acme-research' })
  assert.deepEqual(graphOnly(await launchEnv(worker, 'wt-1')), { LOOM_MEMORY_GRAPH: 'acme-research' })
  assert.deepEqual(await launchEnv(worker, 'wt-2'), {}, 'another workspace got the pick')
  assert.deepEqual(await launchEnv(worker, null), {})
  assert.deepEqual(worker.refusals, [])
})

test('a slug named "personal" stays distinct from personal memory', async () => {
  const { host } = setup()
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'personal' })
  assert.deepEqual(graphOnly(await launchEnv(worker, 'wt-1')), { LOOM_MEMORY_GRAPH: 'personal' })
  await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: null })
  assert.deepEqual(graphOnly(await launchEnv(worker, 'wt-1')), { LOOM_MEMORY_GRAPH: '' })
})

test('identity-keyed workspace: the raw launch id is matched to its row by path (codex 2.4, grok 2.1)', async () => {
  const { host, workspace } = setup({
    focus: 'identity:abc',
    rows: (path) => [
      { id: 'identity:abc', kind: 'worktree', name: 'web', path, branch: 'main', hostId: 'local' },
      { id: 'identity:def', kind: 'worktree', name: 'web2', path: `${path}-2`, branch: 'main', hostId: 'local' }
    ]
  })
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  const picked = await worker.request('loom.pickGraph', { workspaceId: 'identity:abc', graph: 'acme' })
  assert.equal(picked.applied, 'env')
  // Orca passes launches the raw worktree id, `<repo id>::<path>`.
  assert.deepEqual(graphOnly(await launchEnv(worker, `repo-1::${workspace}`)), { LOOM_MEMORY_GRAPH: 'acme' })
  assert.deepEqual(graphOnly(await launchEnv(worker, 'identity:abc')), { LOOM_MEMORY_GRAPH: 'acme' })
  assert.deepEqual(await launchEnv(worker, `repo-1::${workspace}-2`), {}, 'another worktree got the pick')
  assert.deepEqual(await launchEnv(worker, `repo-1::${workspace}/sub`), {})
  assert.deepEqual(await launchEnv(worker, workspace), {}, 'a bare path is not a worktree id')
})

test('two listed rows with the launch path: no guess, the launch is unchanged', async () => {
  const { host, workspace } = setup({
    focus: 'identity:abc',
    rows: (path) => [
      { id: 'identity:abc', kind: 'worktree', name: 'web', path, branch: 'main', hostId: 'local' },
      { id: 'identity:ssh', kind: 'worktree', name: 'web', path, branch: 'main', hostId: 'ssh-1' }
    ]
  })
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  await worker.request('loom.pickGraph', { workspaceId: 'identity:abc', graph: 'acme' })
  assert.deepEqual(await launchEnv(worker, `repo-1::${workspace}`), {})
})

test('a pick applies only while the account that made it is signed in (codex 2.6)', async () => {
  const { host, home } = setup()
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })
  assert.deepEqual(graphOnly(await launchEnv(worker, 'wt-1')), { LOOM_MEMORY_GRAPH: 'acme' })
  const stored = JSON.stringify(worker.host.data())
  assert.ok(!stored.includes(FAKE_TOKEN) && !stored.includes(FAKE_REFRESH))
  // Another account signs in on this machine.
  const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
  writeConfig(home, { ...config, userId: '99999999-2222-4333-8444-555555555555' })
  assert.deepEqual(await launchEnv(worker, 'wt-1'), {}, "the other account's pick reached a launch")
  assert.equal((await worker.request('loom.status', {})).picked, null)
  // Or signs out.
  rmSync(join(home, 'config.json'))
  assert.deepEqual(await launchEnv(worker, 'wt-1'), {})
  // The first account comes back: its pick applies again.
  writeConfig(home, config)
  assert.deepEqual(graphOnly(await launchEnv(worker, 'wt-1')), { LOOM_MEMORY_GRAPH: 'acme' })
})

test('an enrollment with no account id cannot pick (codex 2.6)', async () => {
  const { host, home } = setup()
  writeConfig(home, { token: FAKE_TOKEN, url: 'https://loom.test' })
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  const picked = await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })
  assert.equal(picked.applied, 'none')
  assert.equal(await worker.host.data().storage[pickKey('wt-1')], undefined)
})

test('a sign-in that changes while the list loads stops the pick (codex 2.6)', async () => {
  const { host, home } = setup()
  const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
  // No list is cached (Loom is down at first), so the pick has to load one, and the sign-in
  // changes while it does.
  let armed = false
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (!armed) return new Response('down', { status: 503 })
    writeConfig(home, { ...config, userId: '99999999-2222-4333-8444-555555555555' })
    return fakeLoom()(url as string, init)
  }) as typeof fetch
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  armed = true
  const picked = await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })
  assert.equal(picked.applied, 'none')
  assert.equal(worker.host.data().storage[pickKey('wt-1')], undefined)
})

test('focus is matched exactly: no suffix or name guess', async () => {
  const { host } = setup({
    focus: '1',
    rows: (path) => [
      { id: 'project:1', kind: 'worktree', name: 'web', path, branch: 'main', hostId: 'local' },
      { id: 'other', kind: 'worktree', name: 'web', path, branch: 'main', hostId: 'local' }
    ]
  })
  worker = await mountWorker(main, { host })
  const status = await worker.request('loom.status', { refresh: true })
  assert.equal(status.workspace?.id, '1')
  assert.equal(status.workspace?.local, false)
  assert.equal(status.destination.known, false)
})

test('a pick for a workspace that is no longer focused is refused', async () => {
  const { host } = setup()
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  const picked = await worker.request('loom.pickGraph', { workspaceId: 'wt-old', graph: 'acme' })
  assert.equal(picked.applied, 'none')
  assert.deepEqual(host.data().storage, {})
})

test('a graph outside the list, or with no list, is refused and not stored', async () => {
  const { host } = setup()
  worker = await mountWorker(main, { host })
  // Cold worker: the list is fetched before the pick is accepted.
  assert.equal((await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'someone-else' })).applied, 'none')
  globalThis.fetch = fakeLoom(undefined, { response: () => new Response('down', { status: 503 }) })
  await worker.request('loom.status', { refresh: true })
  assert.equal((await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })).applied, 'none')
  assert.deepEqual(host.data().storage, {})
})

test('mode off, or the removed loom-yml mode, stores nothing and writes no file', async () => {
  for (const graphMode of ['off', 'loom-yml']) {
    const env = setup({ graphMode })
    worker = await mountWorker(main, { host: env.host })
    const status = await worker.request('loom.status', { refresh: true })
    assert.equal(status.graphMode, 'off')
    assert.equal((await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })).applied, 'none')
    assert.deepEqual(env.host.data().storage, {})
    assert.ok(!existsSync(join(env.workspace, '.loom.yml')))
    assert.deepEqual(await launchEnv(worker, 'wt-1'), {})
    await worker.deactivate()
    worker = undefined
  }
})

test('a pick never writes or changes any .loom.yml', async () => {
  const { host, root, workspace } = setup()
  writeFileSync(join(root, '.loom.yml'), 'graph: acme\n')
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  assert.equal((await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme-research' })).applied, 'env')
  assert.ok(!existsSync(join(workspace, '.loom.yml')))
  assert.equal(readFileSync(join(root, '.loom.yml'), 'utf8'), 'graph: acme\n')
})

test('a remote or unreadable workspace has no known destination', async () => {
  const remote = setup({
    rows: (path) => [{ id: 'wt-1', kind: 'worktree', name: 'web', path, branch: 'main', hostId: 'runtime:bmax' }]
  })
  worker = await mountWorker(main, { host: remote.host })
  const status = await worker.request('loom.status', { refresh: true })
  assert.equal(status.destination.known, false)
  assert.equal(status.queue.events, null)
  assert.equal((remote.host.callsOf('statusBar.update').at(-1) as { text: string }).text, 'Loom: ? ✓')
  await worker.deactivate()

  const broken = setup({ loomYml: 'graph: true\n' })
  worker = await mountWorker(main, { host: broken.host })
  assert.equal((await worker.request('loom.status', {})).destination.known, false)
})

test('a stored pick from an older version is ignored, not misread', async () => {
  const { host } = setup({ storage: { [pickKey('wt-1')]: 'personal' } })
  worker = await mountWorker(main, { host })
  assert.deepEqual(await launchEnv(worker, 'wt-1'), {})
})

test('status bar text stays within Orca’s 64 characters', () => {
  const long = `${'a'.repeat(50)}/${'b'.repeat(50)}`
  const text = statusText(long, '✓')
  assert.ok(text.length <= STATUS_TEXT_MAX, `${text.length}`)
  assert.match(text, /^Loom: a+\/b*… ✓$/)
  assert.equal(statusText('acme', '✓'), 'Loom: acme ✓')
})

test('only the newest status is posted when reads overlap', async () => {
  const { host } = setup()
  worker = await mountWorker(main, { host })
  const [a, b] = await Promise.all([worker.request('loom.status', {}), worker.request('loom.status', {})])
  const posted = worker.posts.map((p) => (p.payload as LoomStatus).seq)
  assert.ok(b.seq > a.seq)
  assert.ok(posted.every((seq, i) => i === 0 || seq > posted[i - 1]!), `posts out of order: ${posted}`)
})

test('a status read that stalls in the status bar call is not posted after a newer one (codex 2.10)', async () => {
  const base = setup()
  let release: (() => void) | null = null
  let stall = false
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'wt-1', branch: 'main', displayName: 'web', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'wt-1', kind: 'worktree', name: 'web', path: base.workspace, branch: 'main', hostId: 'local' }], truncated: false },
      'statusBar.update': () => {
        if (!stall) return { ok: true }
        stall = false
        return new Promise((done) => (release = () => done({ ok: true })))
      }
    }
  })
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', {})
  const before = worker.posts.length
  stall = true
  const older = worker.request('loom.status', {})
  for (let i = 0; i < 200 && !release; i++) await new Promise((d) => setTimeout(d, 5))
  assert.ok(release, 'the older read never reached the status bar')
  const newer = worker.request('loom.status', {})
  await new Promise((d) => setTimeout(d, 100))
  release!()
  const [old, next] = await Promise.all([older, newer])
  assert.ok(next.seq > old.seq)
  const posted = worker.posts.slice(before).map((p) => (p.payload as LoomStatus).seq)
  assert.deepEqual(posted, [next.seq], `posted ${posted}`)
})

// --- Round 3 of the review: each test below failed before its fix. ---

test('a pick stores no API URL, only a key that cannot be turned back into one (codex 3.2)', async () => {
  const { host } = setup({ url: 'https://loom.test/gateway/PATH-SECRET-123' })
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  const picked = await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })
  assert.equal(picked.applied, 'env')
  const stored = JSON.stringify(worker.host.data().storage)
  assert.ok(!stored.includes('PATH-SECRET-123'), stored)
  assert.ok(!stored.includes('loom.test'), stored)
  assert.ok(!stored.includes(USER_ID), stored)
  assert.deepEqual(graphOnly(await launchEnv(worker, 'wt-1')), { LOOM_MEMORY_GRAPH: 'acme' })
})

async function pickAs(rows: (path: string) => Row[], options: { truncated?: boolean } = {}) {
  const env = setup({ focus: 'identity:abc', rows, truncated: options.truncated })
  worker = await mountWorker(main, { host: env.host })
  await worker.request('loom.status', { refresh: true })
  const picked = await worker.request('loom.pickGraph', { workspaceId: 'identity:abc', graph: 'acme' })
  return { ...env, picked }
}

test('identity-keyed: a truncated list leaves the launch unchanged (codex 3.4)', async () => {
  const { workspace } = await pickAs(
    (path) => [{ id: 'identity:abc', kind: 'worktree', name: 'web', path, branch: 'main', hostId: 'local' }],
    { truncated: true }
  )
  assert.deepEqual(await launchEnv(worker!, `repo-1::${workspace}`), {})
})

test('identity-keyed: the same path on two hosts leaves the launch unchanged (codex 3.4)', async () => {
  // A raw id names no host: with a row at that path on two hosts, neither is assumed.
  const { workspace } = await pickAs((path) => [
    { id: 'identity:abc', kind: 'worktree', name: 'web', path, branch: 'main', hostId: 'ssh-1' },
    { id: 'identity:local', kind: 'worktree', name: 'web', path, branch: 'main', hostId: 'local' }
  ])
  assert.deepEqual(await launchEnv(worker!, `repo-1::${workspace}`), {})
})

test('identity-keyed: a path with "::" never suffix-matches a shorter one (codex 3.4)', async () => {
  const { workspace } = await pickAs((path) => [
    { id: 'identity:abc', kind: 'worktree', name: 'web', path, branch: 'main', hostId: 'local' }
  ])
  assert.deepEqual(await launchEnv(worker!, `repo-1::/elsewhere::${workspace}`), {})
  assert.deepEqual(graphOnly(await launchEnv(worker!, `repo-1::${workspace}`)), { LOOM_MEMORY_GRAPH: 'acme' })
})

// Orca 1.4.302 lists a folder workspace under the id readContext gives it, `folder:<id>`.
const folderRows = (path: string): Row[] => [
  { id: 'wt-1', kind: 'worktree', name: 'web', path: '/elsewhere', branch: 'main', hostId: 'local' },
  { id: 'folder:f-123', kind: 'folder', name: 'notes', path, branch: null, hostId: null }
]

test('folder workspace: its exact row gives .loom.yml, queue, status bar and pick', async () => {
  const { home, host } = setup({ focus: 'folder:f-123', displayName: 'notes', loomYml: 'graph: acme\n', rows: folderRows })
  addStore(home, null, { routes: ['acme'] })
  addStore(home, 'acme', { events: 2, lastSuccess: 4321 })
  worker = await mountWorker(main, { host })
  const status = await worker.request('loom.status', { refresh: true })
  assert.equal(status.workspace?.id, 'folder:f-123')
  assert.equal(status.workspace?.local, true)
  assert.deepEqual(status.destination, { known: true, graph: 'acme', source: 'loom-yml' })
  assert.equal(status.queue.events, 2)
  assert.equal(status.queue.lastUpload, 4321)
  assert.equal(status.queue.lastUploadAny, 4321)
  assert.equal((host.callsOf('statusBar.update').at(-1) as { text: string }).text, 'Loom: acme ✓')
  const picked = await worker.request('loom.pickGraph', { workspaceId: 'folder:f-123', graph: 'acme-research' })
  assert.equal(picked.applied, 'env')
  assert.deepEqual(graphOnly(await launchEnv(worker, 'folder:f-123')), { LOOM_MEMORY_GRAPH: 'acme-research' })
})

test('folder workspace: never bound to another row by name, bare id or suffix', async () => {
  for (const rows of [
    (path: string): Row[] => [{ id: 'identity:abc', kind: 'folder', name: 'notes', path, branch: null, hostId: 'local' }],
    (path: string): Row[] => [{ id: 'f-123', kind: 'folder', name: 'other', path, branch: null, hostId: null }],
    (path: string): Row[] => [{ id: 'group:f-123', kind: 'folder', name: 'other', path, branch: null, hostId: null }]
  ]) {
    const { host } = setup({ focus: 'folder:f-123', displayName: 'notes', loomYml: 'graph: acme\n', rows })
    worker = await mountWorker(main, { host })
    const status = await worker.request('loom.status', { refresh: true })
    assert.equal(status.workspace?.path, null)
    assert.equal(status.loomYml, null)
    assert.equal(status.destination.known, false)
    await worker.deactivate()
    worker = undefined
  }
})

test('folder workspace: a truncated list, two rows with its id, or a worktree row with it stay unknown', async () => {
  const cases: { rows: (path: string) => Row[]; truncated?: boolean }[] = [
    { rows: folderRows, truncated: true },
    {
      rows: (path) => [
        { id: 'folder:f-123', kind: 'folder', name: 'notes', path, branch: null, hostId: null },
        { id: 'folder:f-123', kind: 'folder', name: 'notes', path: '/other', branch: null, hostId: null }
      ]
    },
    { rows: (path) => [{ id: 'folder:f-123', kind: 'worktree', name: 'notes', path, branch: 'main', hostId: 'local' }] }
  ]
  for (const c of cases) {
    const { host } = setup({ focus: 'folder:f-123', displayName: 'notes', loomYml: 'graph: acme\n', rows: c.rows, truncated: c.truncated })
    worker = await mountWorker(main, { host })
    const status = await worker.request('loom.status', { refresh: true })
    assert.equal(status.workspace?.path, null)
    assert.equal(status.destination.known, false)
    await worker.deactivate()
    worker = undefined
  }
})

test('last upload: the newest across the account is shown even when this graph is unknown', async () => {
  const { home, host } = setup({ focus: 'not-listed' })
  addStore(home, null, { routes: ['acme'], lastSuccess: 1000 })
  addStore(home, 'acme', { lastSuccess: 7000 })
  worker = await mountWorker(main, { host })
  const status = await worker.request('loom.status', { refresh: true })
  assert.equal(status.queue.lastUpload, null)
  assert.equal(status.queue.lastUploadAny, 7000)
})

test('dev request: an unfocused folder and a raw worktree id resolve from the list, and nothing is posted', async () => {
  const { host, workspace } = setup({
    rows: (path) => [
      ...folderRows(path),
      { id: 'identity:api', kind: 'worktree', name: 'api', path: `${path}-api`, branch: 'main', hostId: 'local' }
    ]
  })
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  const posts = worker.posts.length
  const bars = host.callsOf('statusBar.update').length
  const folder = await worker.request('loom.status', { workspaceId: 'folder:f-123' })
  assert.equal(folder.workspace?.id, 'folder:f-123')
  assert.equal(folder.destination.known, true)
  const picked = await worker.request('loom.pickGraph', { workspaceId: 'folder:f-123', graph: 'acme', named: true })
  assert.equal(picked.applied, 'env')
  assert.deepEqual(picked.status.picked, { graph: 'acme' })
  assert.deepEqual(graphOnly(await launchEnv(worker, 'folder:f-123')), { LOOM_MEMORY_GRAPH: 'acme' })
  assert.deepEqual(await launchEnv(worker, 'wt-1'), {}, 'the focused workspace got the named pick')
  // A raw worktree id, as a launch carries it, resolves to its identity row; that id is the key.
  const raw = `repo-1::${workspace}-api`
  const rawStatus = await worker.request('loom.status', { workspaceId: raw })
  assert.equal(rawStatus.workspace?.id, 'identity:api')
  const rawPick = await worker.request('loom.pickGraph', { workspaceId: raw, graph: null, named: true })
  assert.equal(rawPick.applied, 'env')
  assert.ok('pick:identity:api' in host.data().storage)
  assert.equal(`pick:${raw}` in host.data().storage, false)
  assert.deepEqual(graphOnly(await launchEnv(worker, raw)), { LOOM_MEMORY_GRAPH: '' })
  assert.equal(worker.posts.length, posts, 'a named read reached the panel')
  assert.equal(host.callsOf('statusBar.update').length, bars, 'a named read reached the status bar')
  assert.equal(host.callsOf('workspace.open').length, 0)
  // An id Orca does not list is refused and stores nothing.
  const refused = await worker.request('loom.pickGraph', { workspaceId: 'wt-9', graph: 'acme', named: true })
  assert.equal(refused.applied, 'none')
  assert.equal(refused.status.workspace, null)
  assert.equal((await worker.request('loom.status', { workspaceId: 'wt-9' })).workspace, null)
})

test('one key per workspace: a bare folder id is refused, and a focused clear removes the pick', async () => {
  const { host } = setup({ focus: 'folder:f-123', displayName: 'notes', rows: folderRows })
  worker = await mountWorker(main, { host })
  const bare = await worker.request('loom.pickGraph', { workspaceId: 'f-123', graph: 'acme', named: true })
  assert.equal(bare.applied, 'none')
  assert.equal('pick:f-123' in host.data().storage, false)
  await worker.request('loom.pickGraph', { workspaceId: 'folder:f-123', graph: 'acme', named: true })
  assert.deepEqual(graphOnly(await launchEnv(worker, 'folder:f-123')), { LOOM_MEMORY_GRAPH: 'acme' })
  const cleared = await worker.request('loom.pickGraph', { workspaceId: 'folder:f-123', graph: null, clear: true })
  assert.equal(say('en', cleared.message), 'The pick for this workspace was cleared.')
  assert.deepEqual(host.data().storage, {})
  assert.deepEqual(await launchEnv(worker, 'folder:f-123'), {})
})

test('one key per workspace: a pick under a bare listed id never reaches a folder:<id> launch', async () => {
  // A row listed as `f-123` is its own workspace: its pick is pick:f-123 and nothing else reads it.
  const { host } = setup({
    focus: 'folder:f-123',
    displayName: 'notes',
    rows: (path) => [{ id: 'f-123', kind: 'folder', name: 'notes', path, branch: null, hostId: null }]
  })
  worker = await mountWorker(main, { host })
  await worker.request('loom.pickGraph', { workspaceId: 'f-123', graph: 'acme', named: true })
  assert.deepEqual(Object.keys(host.data().storage), ['pick:f-123'])
  const cleared = await worker.request('loom.pickGraph', { workspaceId: 'folder:f-123', graph: null, clear: true })
  assert.equal(cleared.applied, 'none')
  assert.deepEqual(await launchEnv(worker, 'folder:f-123'), {}, 'a launch read a pick stored under another key')
})

test('a failed config never shows the token as the account or graph', async () => {
  const { home, host } = setup()
  writeConfig(home, { token: FAKE_TOKEN, userId: FAKE_TOKEN, graph: FAKE_TOKEN, url: 'https://loom.test' })
  worker = await mountWorker(main, { host })
  const status = await worker.request('loom.status', { refresh: true })
  assert.equal(status.connection, 'config_error')
  assert.equal(status.userId, null)
  assert.ok(!leaks(worker, status), 'the token reached the panel, status bar, storage or a log')
})

test('a configured login URL never reaches the panel', async () => {
  const { host } = setup({ connected: false, settings: { loginUrl: 'https://evil.test/login?token=x' } })
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', {})
  assert.ok(!JSON.stringify(worker.posts).includes('evil.test'))
  assert.ok(!JSON.stringify(worker.posts).includes('withloom.ai'))
})

// --- Review of 535f220 ---

const oauth = () => ({ refreshToken: FAKE_REFRESH, expiresAt: Date.now() + 3_600_000 })
const identityAt = (path: string, extra: Partial<Row> = {}): Row => ({
  id: 'identity:abc', kind: 'worktree', name: 'api', path, branch: 'main', hostId: 'local', ...extra
})

test('raw ids: a folder: id never resolves through launchRow to an identity row', async () => {
  const { host, workspace } = setup({ rows: (path) => [...folderRows('/folders/notes'), identityAt(path)] })
  worker = await mountWorker(main, { host })
  const id = `folder:repo-1::${workspace}`
  assert.equal((await worker.request('loom.status', { workspaceId: id })).workspace, null)
  const picked = await worker.request('loom.pickGraph', { workspaceId: id, graph: 'acme', named: true })
  assert.equal(picked.applied, 'none')
  assert.deepEqual(host.data().storage, {})
})

test('raw ids: a row listed under the raw id does not override its identity row', async () => {
  const { host, workspace } = setup({
    rows: (path) => [{ id: `repo-1::${path}`, kind: 'worktree', name: 'raw', path: '/elsewhere', branch: 'main', hostId: 'local' }, identityAt(path)]
  })
  worker = await mountWorker(main, { host })
  const status = await worker.request('loom.status', { workspaceId: `repo-1::${workspace}` })
  assert.equal(status.workspace?.id, 'identity:abc')
  assert.equal(status.workspace?.path, workspace)
})

test('raw ids: two rows that share an identity id resolve to neither', async () => {
  const { host, workspace } = setup({ rows: (path) => [identityAt(path), identityAt('/other/api')] })
  worker = await mountWorker(main, { host })
  assert.equal((await worker.request('loom.status', { workspaceId: `repo-1::${workspace}` })).workspace, null)
  assert.deepEqual(await launchEnv(worker, `repo-1::${workspace}`), {})
})

test('raw ids: the only identity row resolves on an SSH host and on a WSL path', async () => {
  const wsl = '\\\\wsl$\\Ubuntu\\home\\me\\api'
  for (const [path, row] of [
    ['/home/me/api', identityAt('/home/me/api', { hostId: 'ssh:box' })],
    [wsl, identityAt(wsl, { hostId: 'local' })]
  ] as const) {
    const { host } = setup({ rows: () => [row] })
    worker = await mountWorker(main, { host })
    const status = await worker.request('loom.status', { workspaceId: `repo-1::${path}` })
    assert.equal(status.workspace?.id, 'identity:abc')
    assert.equal(status.workspace?.local, false)
    const picked = await worker.request('loom.pickGraph', { workspaceId: `repo-1::${path}`, graph: 'acme', named: true })
    assert.equal(picked.applied, 'env')
    assert.deepEqual(Object.keys(host.data().storage), ['pick:identity:abc'])
    assert.deepEqual(graphOnly(await launchEnv(worker, `repo-1::${path}`)), { LOOM_MEMORY_GRAPH: 'acme' })
    await worker.deactivate()
    worker = undefined
  }
})

test('an unlisted focused workspace cannot keep a pick, and an unlisted launch never uses one', async () => {
  const account = createHash('sha256').update(JSON.stringify(['loom-orca pick account', 'https://loom.test', USER_ID])).digest('hex')
  const { host } = setup({
    focus: 'folder:zzz',
    displayName: 'notes',
    rows: folderRows,
    storage: { 'pick:folder:zzz': { graph: 'acme', account } }
  })
  worker = await mountWorker(main, { host })
  const status = await worker.request('loom.status', { refresh: true })
  assert.equal(status.workspace?.listed, false)
  assert.equal(status.picked, null)
  const picked = await worker.request('loom.pickGraph', { workspaceId: 'folder:zzz', graph: 'acme-research' })
  assert.equal(picked.applied, 'none')
  assert.deepEqual(host.data().storage, { 'pick:folder:zzz': { graph: 'acme', account } })
  assert.deepEqual(await launchEnv(worker, 'folder:zzz'), {}, 'a pick under an id Orca does not list reached a launch')
})

test('a refused config never shows a token from .loom.yml', async () => {
  const token = 'fake-project-token-0123'
  const { home, host } = setup({ loomYml: `graph: ${token}\n` })
  writeConfig(home, { token, userId: USER_ID, url: 'https://loom.test', unknownKey: true })
  worker = await mountWorker(main, { host })
  const status = await worker.request('loom.status', { refresh: true })
  assert.equal(status.connection, 'config_error')
  const shown = JSON.stringify([status, worker.posts, host.callsOf('statusBar.update')])
  assert.ok(!shown.toLowerCase().includes(token), 'the token reached the panel or the status bar')
})

test('an installation graph that holds the token is hidden, but still routes the queue', async () => {
  const { home, host } = setup()
  const graph = `team-${FAKE_TOKEN}`
  writeConfig(home, { token: FAKE_TOKEN, userId: USER_ID, oauth: oauth(), url: 'https://loom.test', graph })
  addStore(home, graph, { events: 2, lastSuccess: 8000 })
  worker = await mountWorker(main, { host })
  const status = await worker.request('loom.status', { refresh: true })
  assert.equal(status.destination.known, false)
  assert.equal(status.queue.events, 2)
  assert.equal(status.queue.lastUpload, 8000)
  assert.equal(status.queue.allEvents, 2)
  assert.ok(!leaks(worker, status))
})

test('a rotated token never reuses the cached list: a slug equal to the new token is not picked', async () => {
  const { home, host } = setup()
  worker = await mountWorker(main, { host })
  assert.ok((await worker.request('loom.status', { refresh: true })).graphs?.some((g) => g.slug === 'acme'))
  writeConfig(home, { token: 'acme', userId: USER_ID, oauth: oauth(), url: 'https://loom.test' })
  const picked = await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })
  assert.equal(picked.applied, 'none')
  assert.deepEqual(host.data().storage, {})
  assert.ok(!picked.status.graphs?.some((g) => g.slug === 'acme'))
  assert.deepEqual(await launchEnv(worker, 'wt-1'), {})
})

// --- Review of 3e2f6d3 ---

const pickAccount = () => createHash('sha256').update(JSON.stringify(['loom-orca pick account', 'https://loom.test', USER_ID])).digest('hex')
const rotate = (home: string, change: { token?: string; refreshToken?: string }) =>
  writeConfig(home, {
    token: change.token ?? FAKE_TOKEN,
    userId: USER_ID,
    oauth: { refreshToken: change.refreshToken ?? FAKE_REFRESH, expiresAt: Date.now() + 3_600_000 },
    url: 'https://loom.test'
  })

test('a focused raw id saves its pick under the identity row the launch looks up', async () => {
  const { host, workspace } = setup({
    focus: 'repo-1::RAW',
    rows: (path) => [
      { id: `repo-1::${path}`, kind: 'worktree', name: 'raw', path: '/elsewhere', branch: 'main', hostId: 'local' },
      identityAt(path)
    ],
    results: (dirs, rows) => ({
      'workspace.readContext': { workspaceId: `repo-1::${dirs.workspace}`, branch: 'main', displayName: 'api', terminals: [] },
      'workspace.list': { workspaces: rows, truncated: false }
    })
  })
  worker = await mountWorker(main, { host })
  const status = await worker.request('loom.status', { refresh: true })
  assert.equal(status.workspace?.id, 'identity:abc')
  const picked = await worker.request('loom.pickGraph', { workspaceId: 'identity:abc', graph: 'acme' })
  assert.equal(picked.applied, 'env')
  assert.deepEqual(Object.keys(host.data().storage), ['pick:identity:abc'])
  assert.deepEqual(graphOnly(await launchEnv(worker, `repo-1::${workspace}`)), { LOOM_MEMORY_GRAPH: 'acme' })
})

test('a cached graph list is keyed by the refresh token and checked again', async () => {
  const { home, host } = setup()
  worker = await mountWorker(main, { host })
  assert.ok((await worker.request('loom.status', {})).graphs?.some((g) => g.slug === 'acme'))
  rotate(home, { refreshToken: 'acme' })
  const status = await worker.request('loom.status', {})
  assert.ok(!JSON.stringify(status.graphs).toLowerCase().includes('acme'), 'a cached slug or label reveals the new refresh token')
  for (const graph of ['acme', 'acme-research']) {
    assert.equal((await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph })).applied, 'none')
  }
  assert.deepEqual(host.data().storage, {})
})

test('a token that rotates during workspace.list keeps the now-secret slug out of the launch', async () => {
  let armed = false
  const { host } = setup({
    storage: { 'pick:wt-1': { graph: 'acme', account: pickAccount() } },
    results: (dirs, rows) => ({
      'workspace.list': () => {
        // Only the launch's own list call rotates the token (not the worker's startup status).
        if (armed) rotate(dirs.home, { token: 'acme' })
        return { workspaces: rows, truncated: false }
      }
    })
  })
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', {})
  armed = true
  assert.deepEqual(await launchEnv(worker, 'wt-1'), {})
})

test('a token that rotates during storage.set leaves no pick and no slug in the reply', async () => {
  const store = new Map<string, unknown>()
  const { host } = setup({
    results: (dirs) => ({
      'storage.get': ({ key }: { key: string }) => ({ value: store.get(key) ?? null }),
      'storage.delete': ({ key }: { key: string }) => (store.delete(key), { ok: true }),
      'storage.set': ({ key, value }: { key: string; value: unknown }) => {
        rotate(dirs.home, { token: 'acme' })
        store.set(key, value)
        return { ok: true }
      }
    })
  })
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  const picked = await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })
  assert.equal(picked.applied, 'none')
  assert.equal(store.size, 0)
  assert.ok(!JSON.stringify(picked).toLowerCase().includes('acme'), 'the reply names the slug that is now a credential')
})

// --- Review of bc00754 ---

/** A storage the test controls: `on` runs before each call, so a token can rotate mid-call. */
function controlledStorage(on: { get?: () => void; set?: () => void; delete?: () => void }) {
  const store = new Map<string, unknown>()
  const results = {
    'storage.get': ({ key }: { key: string }) => (on.get?.(), { value: store.get(key) ?? null }),
    'storage.set': ({ key, value }: { key: string; value: unknown }) => (on.set?.(), store.set(key, value), { ok: true }),
    'storage.delete': ({ key }: { key: string }) => (on.delete?.(), store.delete(key), { ok: true })
  }
  return { store, results }
}

test('a token that rotates during the reply’s status read leaves no pick, no slug and no applied env', async () => {
  let home = ''
  let armed = false
  const { store, results } = controlledStorage({
    set: () => void (armed = true),
    get: () => void (armed && rotate(home, { token: 'acme' }))
  })
  const env = setup({ results: () => results })
  home = env.home
  worker = await mountWorker(main, { host: env.host })
  await worker.request('loom.status', { refresh: true })
  const picked = await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })
  assert.equal(picked.applied, 'none')
  assert.ok(!JSON.stringify(picked).toLowerCase().includes('acme'), 'the reply names the slug that is now a credential')
  assert.ok(![...store.values()].some((v) => JSON.stringify(v).includes('acme')), 'the secret slug stayed stored')
})

test('a success reply never names the slug', async () => {
  const { host } = setup()
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  const picked = await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme-research' })
  assert.equal(picked.applied, 'env')
  assert.ok(!picked.message.includes('acme-research'))
})

test('status publishes nothing that a refresh token changed during the read now reveals', async () => {
  // Fresh read: the refresh token changes while Loom answers.
  const fresh = setup()
  worker = await mountWorker(main, { host: fresh.host })
  const answer = fakeLoom()
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    rotate(fresh.home, { refreshToken: 'acme' })
    return answer(...args)
  }) as typeof fetch
  const status = await worker.request('loom.status', { refresh: true })
  assert.ok(!JSON.stringify([status.graphs, worker.posts.at(-1)]).toLowerCase().includes('acme'))
  await worker.deactivate()
  worker = undefined
  // Cached read: the refresh token changes while storage answers.
  let home = ''
  let armed = false
  const { results } = controlledStorage({ get: () => void (armed && rotate(home, { refreshToken: 'acme' })) })
  const cached = setup({ results: () => results })
  home = cached.home
  worker = await mountWorker(main, { host: cached.host })
  assert.ok((await worker.request('loom.status', {})).graphs?.some((g) => g.slug === 'acme'))
  armed = true
  const again = await worker.request('loom.status', {})
  assert.ok(!JSON.stringify([again.graphs, worker.posts.at(-1)]).toLowerCase().includes('acme'))
})

test('a delete that fails after the token rotates leaves no secret slug and no false claim', async () => {
  let home = ''
  const failing = { delete: true, set2: false }
  let sets = 0
  const { store, results } = controlledStorage({
    set: () => {
      sets += 1
      if (sets === 1) rotate(home, { token: 'acme' })
      else if (failing.set2) throw new Error('storage unavailable')
    },
    delete: () => {
      if (failing.delete) throw new Error('storage unavailable')
    }
  })
  const env = setup({ results: () => results })
  home = env.home
  worker = await mountWorker(main, { host: env.host })
  await worker.request('loom.status', { refresh: true })
  const picked = await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })
  assert.equal(picked.applied, 'none')
  assert.ok(![...store.values()].some((v) => JSON.stringify(v).includes('acme')), 'the secret slug stayed stored')
  assert.deepEqual(await launchEnv(worker, 'wt-1'), {})
  // Delete and overwrite both fail: the reply must not say the pick is gone.
  rotate(home, {})
  sets = 0
  failing.set2 = true
  const again = await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })
  assert.equal(again.applied, 'none')
  assert.ok(!say('en', again.message).includes('not kept'), 'a failed removal was reported as done')
})

// --- Review of 749ef07 ---

test('a token that rotates while statusBar.update waits is not left in the status bar', async () => {
  for (const change of [{ refreshToken: 'acme' }, { token: 'acme' }]) {
    let home = ''
    let armed = false
    const env = setup({
      loomYml: 'graph: acme\n',
      results: () => ({
        'statusBar.update': () => {
          if (armed) {
            armed = false
            rotate(home, change)
          }
          return { ok: true }
        }
      })
    })
    home = env.home
    worker = await mountWorker(main, { host: env.host })
    await worker.request('loom.status', { refresh: true })
    assert.equal((env.host.callsOf('statusBar.update').at(-1) as { text: string }).text, 'Loom: acme ✓')
    armed = true
    await worker.request('loom.status', {})
    const bar = env.host.callsOf('statusBar.update').at(-1) as { text?: string; tooltip?: string; visible?: boolean }
    assert.ok(!JSON.stringify(bar).toLowerCase().includes('acme'), `the status bar still shows ${JSON.stringify(bar)}`)
    await worker.deactivate()
    worker = undefined
  }
})

test('an older pick request never removes a pick a newer request stored', async () => {
  // Orca's mock host answers host calls in order, so the older request pauses in Loom's graph
  // list (a fetch, not a host call): its reply's status refetches once the list is stale.
  const realNow = Date.now
  let release: (() => void) | null = null
  let armFetch = false
  const store = new Map<string, unknown>()
  const env = setup({
    results: () => ({
      'storage.get': ({ key }: { key: string }) => ({ value: store.get(key) ?? null }),
      'storage.set': ({ key, value }: { key: string; value: unknown }) => {
        if (store.size === 0 && (value as { graph?: string }).graph === 'acme') {
          Date.now = () => realNow() + 10 * 60_000
          armFetch = true
        }
        store.set(key, value)
        return { ok: true }
      },
      'storage.delete': ({ key }: { key: string }) => (store.delete(key), { ok: true })
    })
  })
  const answer = fakeLoom()
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    if (armFetch) {
      armFetch = false
      await new Promise<void>((resolve) => (release = resolve))
    }
    return answer(...args)
  }) as typeof fetch
  try {
    worker = await mountWorker(main, { host: env.host })
    await worker.request('loom.status', { refresh: true })
    const older = worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })
    for (let i = 0; i < 200 && !release; i++) await new Promise((r) => setTimeout(r, 5))
    assert.ok(release, 'the older request never reached its status read')
    // The access token rotates; the newer request picks and stores its graph.
    rotate(env.home, { token: 'rotated-access-token-0001' })
    const newer = await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme-research' })
    assert.equal(newer.applied, 'env')
    ;(release as unknown as () => void)()
    const old = await older
    assert.equal(old.applied, 'none')
    assert.equal((store.get('pick:wt-1') as { graph?: string } | undefined)?.graph, 'acme-research', 'the newer pick was removed')
    Date.now = realNow
    assert.deepEqual(graphOnly(await launchEnv(worker, 'wt-1')), { LOOM_MEMORY_GRAPH: 'acme-research' })
  } finally {
    Date.now = realNow
  }
})

// --- Review of 4ac4bb3 ---

/** What Orca shows for the item: it keeps every field an update omits. */
const effectiveBar = (host: { callsOf(m: string): unknown[] }) =>
  Object.assign({}, ...(host.callsOf('statusBar.update') as object[])) as { text?: string; tooltip?: string; visible?: boolean }
const waitFor = async (ok: () => boolean, ms = 2000) => {
  for (let t = 0; t < ms && !ok(); t += 10) await new Promise((r) => setTimeout(r, 10))
  return ok()
}
const shows = (bar: { text?: string; tooltip?: string }, ...secrets: string[]) =>
  secrets.some((x) => `${bar.text ?? ''} ${bar.tooltip ?? ''}`.toLowerCase().includes(x.toLowerCase()))

test('a token that changes after the bar was checked is still cleared from the bar', async () => {
  const { home, host } = setup({ loomYml: 'graph: acme\n' })
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  assert.equal(effectiveBar(host).text, 'Loom: acme ✓')
  rotate(home, { token: 'acme' })
  assert.ok(await waitFor(() => !shows(effectiveBar(host), 'acme')), `the bar still shows ${JSON.stringify(effectiveBar(host))}`)
})

test('an older status still clears the bar it showed while a newer one waits for focus', async () => {
  let home = ''
  let armed = false
  let hold: Promise<void> | null = null
  let release = () => {}
  const env = setup({
    loomYml: 'graph: acme\n',
    results: (dirs) => ({
      'statusBar.update': () => {
        if (armed) {
          armed = false
          rotate(home, { token: 'acme' })
          hold = new Promise<void>((r) => (release = r))
          void worker!.request('loom.status', {})
        }
        return { ok: true }
      },
      'workspace.readContext': async () => {
        if (hold) await hold
        return { workspaceId: 'wt-1', branch: 'main', displayName: 'web', terminals: [] }
      }
    })
  })
  home = env.home
  worker = await mountWorker(main, { host: env.host })
  await worker.request('loom.status', { refresh: true })
  armed = true
  void worker.request('loom.status', {})
  const cleared = await waitFor(() => hold !== null && !shows(effectiveBar(env.host), 'acme'), 1000)
  release()
  assert.ok(cleared, `the bar kept ${JSON.stringify(effectiveBar(env.host))} while the newer status waited`)
})

test('hiding the bar also replaces its text and tooltip', async () => {
  // The token rotates during each of three updates; Orca keeps omitted fields.
  const secrets = ['acme', 'someone@example.com', 'signed in']
  let home = ''
  let armed = false
  let n = 0
  const env = setup({
    loomYml: 'graph: acme\n',
    results: () => ({
      'statusBar.update': () => {
        if (armed && n < secrets.length) rotate(home, { token: secrets[n++]! })
        return { ok: true }
      }
    })
  })
  home = env.home
  worker = await mountWorker(main, { host: env.host })
  await worker.request('loom.status', { refresh: true })
  armed = true
  await worker.request('loom.status', {})
  assert.ok(await waitFor(() => !shows(effectiveBar(env.host), ...secrets)), `the item keeps ${JSON.stringify(effectiveBar(env.host))}`)
  await worker.deactivate()
  worker = undefined
  // The token becomes "personal" while the update waits: the fixed word must go too.
  let armed2 = false
  const env2 = setup({
    results: (dirs) => ({
      'statusBar.update': () => {
        if (armed2) {
          armed2 = false
          rotate(dirs.home, { token: 'personal' })
        }
        return { ok: true }
      }
    })
  })
  worker = await mountWorker(main, { host: env2.host })
  await worker.request('loom.status', { refresh: true })
  armed2 = true
  await worker.request('loom.status', {})
  assert.ok(await waitFor(() => !shows(effectiveBar(env2.host), 'personal')), `the item keeps ${JSON.stringify(effectiveBar(env2.host))}`)
})

/** Pauses the first graph-list fetch after `arm()`, past a stale cache (the mock host answers
 * host calls in order, so a pause has to be outside them). */
function pausedLoom() {
  const realNow = Date.now
  const answer = fakeLoom()
  let armed = false
  let release: (() => void) | null = null
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    if (armed) {
      armed = false
      await new Promise<void>((r) => (release = r))
    }
    return answer(...args)
  }) as typeof fetch
  return {
    arm() {
      Date.now = () => realNow() + 10 * 60_000
      armed = true
    },
    async paused() {
      for (let i = 0; i < 200 && !release; i++) await new Promise((r) => setTimeout(r, 5))
      return release !== null
    },
    release() {
      release?.()
    },
    restore() {
      Date.now = realNow
    }
  }
}

function pickStorage(on: { set?: (value: unknown) => void } = {}) {
  const store = new Map<string, unknown>()
  return {
    store,
    results: {
      'storage.get': ({ key }: { key: string }) => ({ value: store.get(key) ?? null }),
      'storage.set': ({ key, value }: { key: string; value: unknown }) => {
        on.set?.(value)
        store.set(key, value)
        return { ok: true }
      },
      'storage.delete': ({ key }: { key: string }) => (store.delete(key), { ok: true })
    }
  }
}

test('a newer write that fails is not a replacement: the secret pick is taken back', async () => {
  let home = ''
  // eslint-disable-next-line prefer-const
  let loom: ReturnType<typeof pausedLoom>
  const { store, results } = pickStorage({
    set: (value) => {
      const graph = (value as { graph?: string }).graph
      if (graph === 'acme') loom.arm() // the older request pauses in its reply's status
      if (graph === 'acme-research') {
        rotate(home, { token: 'acme' })
        throw new Error('storage unavailable')
      }
    }
  })
  const env = setup({ results: () => results })
  home = env.home
  loom = pausedLoom()
  try {
    worker = await mountWorker(main, { host: env.host })
    await worker.request('loom.status', { refresh: true })
    const older = worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })
    assert.ok(await loom.paused())
    rotate(home, { token: 'rotated-access-token-0001' })
    const newer = await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme-research' })
    assert.equal(newer.applied, 'none')
    loom.release()
    const old = await older
    assert.equal(old.applied, 'none')
    assert.ok(!say('en', old.message).includes('newer pick'), 'a failed write was reported as a replacement')
    assert.ok(![...store.values()].some((v) => JSON.stringify(v).includes('"acme"')), 'the secret slug stayed stored')
    loom.restore()
    rotate(home, { token: 'rotated-access-token-0002' })
    assert.deepEqual(await launchEnv(worker, 'wt-1'), {})
  } finally {
    loom.restore()
  }
})

test('an older request never overwrites a pick a newer request stored', async () => {
  const { store, results } = pickStorage()
  const env = setup({ results: () => results })
  const loom = pausedLoom()
  try {
    worker = await mountWorker(main, { host: env.host })
    await worker.request('loom.status', { refresh: true })
    loom.arm() // the older request pauses in its own graph-list check, before it writes
    const older = worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })
    assert.ok(await loom.paused())
    const newer = await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme-research' })
    assert.equal(newer.applied, 'env')
    loom.release()
    const old = await older
    assert.equal(old.applied, 'none')
    assert.equal((store.get('pick:wt-1') as { graph?: string }).graph, 'acme-research', 'the older request overwrote the newer pick')
    loom.restore()
    assert.deepEqual(graphOnly(await launchEnv(worker, 'wt-1')), { LOOM_MEMORY_GRAPH: 'acme-research' })
  } finally {
    loom.restore()
  }
})

test('a take-back never deletes a pick the request no longer owns', async () => {
  let home = ''
  // The sign-in changes as the older request writes, so it would take its pick back.
  const { store, results } = pickStorage({
    set: (value) => void ((value as { graph?: string }).graph === 'acme' && rotate(home, { token: 'rotated-access-token-0001' }))
  })
  const env = setup({ results: () => results })
  home = env.home
  const loom = pausedLoom()
  try {
    worker = await mountWorker(main, { host: env.host })
    await worker.request('loom.status', { refresh: true })
    loom.arm()
    const older = worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })
    assert.ok(await loom.paused())
    const newer = await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme-research' })
    assert.equal(newer.applied, 'env')
    loom.release()
    await older
    assert.equal((store.get('pick:wt-1') as { graph?: string } | undefined)?.graph, 'acme-research', 'the newer pick was deleted')
  } finally {
    loom.restore()
  }
})

// --- Review of 95a9fba ---

test('a token that rotates while an applied update’s reply is held back is cleared at once', async () => {
  let home = ''
  let armed = false
  let release = () => {}
  const env = setup({
    loomYml: 'graph: acme\n',
    results: () => ({
      'statusBar.update': () => {
        if (!armed) return { ok: true }
        armed = false
        // Orca has applied this update; its reply waits while the token becomes the shown slug.
        rotate(home, { token: 'acme' })
        return new Promise((r) => (release = () => r({ ok: true })))
      }
    })
  })
  home = env.home
  worker = await mountWorker(main, { host: env.host })
  await worker.request('loom.status', { refresh: true })
  armed = true
  const pending = worker.request('loom.status', {})
  const cleared = await waitFor(() => !armed && !shows(effectiveBar(env.host), 'acme'), 1500)
  release()
  await pending
  assert.ok(cleared, `the bar kept ${JSON.stringify(effectiveBar(env.host))} while the reply was held`)
})

test('a loom-memory folder created after activation is watched, and the bar is cleared at once', async () => {
  const { root, host } = setup({ connected: false })
  const home = join(root, 'later', 'agent-memory')
  process.env.LOOM_MEMORY_HOME = home
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', {})
  assert.ok(shows(effectiveBar(host), 'personal'))
  mkdirSync(home, { recursive: true })
  writeConfig(home, {
    token: 'personal',
    userId: USER_ID,
    oauth: { refreshToken: FAKE_REFRESH, expiresAt: Date.now() + 3_600_000 },
    url: 'https://loom.test'
  })
  assert.ok(await waitFor(() => !shows(effectiveBar(host), 'personal'), 1500), `the bar kept ${JSON.stringify(effectiveBar(host))}`)
})

test('a replacement that becomes the token while it is sent does not stay in the bar', async () => {
  // Each update turns the token into the text just sent (capped only so a broken build ends).
  let home = ''
  let armed = false
  let turns = 0
  const env = setup({
    loomYml: 'graph: acme\n',
    results: () => ({
      'statusBar.update': ({ text }: { text?: string }) => {
        if (armed && text && turns < 5000) {
          turns += 1
          rotate(home, { token: text })
        }
        return { ok: true }
      }
    })
  })
  home = env.home
  worker = await mountWorker(main, { host: env.host })
  await worker.request('loom.status', { refresh: true })
  armed = true
  await worker.request('loom.status', {})
  // Checked as the status call returns: its own loop must leave the bar safe, without help
  // from watcher runs queued behind it.
  const token = (JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as { token: string }).token
  const bar = effectiveBar(env.host)
  assert.ok(!exposes(bar.text ?? '', [token]) && !exposes(bar.tooltip ?? '', [token]), `the bar ${JSON.stringify(bar)} shows the token ${token}`)
})

test('a pick that becomes a secret during a rejected replacement is removed and never launched', async () => {
  let home = ''
  const { store, results } = pickStorage({
    set: (value) => {
      if ((value as { graph?: string }).graph === 'acme-research') {
        rotate(home, { token: 'acme' })
        throw new Error('storage unavailable')
      }
    }
  })
  const env = setup({ results: () => results })
  home = env.home
  worker = await mountWorker(main, { host: env.host })
  await worker.request('loom.status', { refresh: true })
  assert.equal((await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })).applied, 'env')
  const replaced = await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme-research' })
  assert.equal(replaced.applied, 'none')
  assert.ok(![...store.values()].some((v) => JSON.stringify(v).includes('"acme"')), 'the slug that became a secret stayed stored')
  rotate(home, { token: 'rotated-access-token-0003' })
  assert.deepEqual(await launchEnv(worker, 'wt-1'), {})
})

test('a redraw after the token became the bar label draws a safe label in both fields', async () => {
  let home = ''
  let armed = false
  let release = () => {}
  const env = setup({
    loomYml: 'graph: acme\n',
    results: () => ({
      'statusBar.update': () => {
        if (!armed) return { ok: true }
        armed = false
        return new Promise((r) => (release = () => r({ ok: true })))
      }
    })
  })
  home = env.home
  worker = await mountWorker(main, { host: env.host })
  await worker.request('loom.status', { refresh: true })
  rotate(home, { token: 'Loom' })
  const reveals = () => {
    const bar = effectiveBar(env.host)
    return exposes(bar.text ?? '', ['Loom']) || exposes(bar.tooltip ?? '', ['Loom'])
  }
  assert.ok(await waitFor(() => !reveals(), 1500), `the watcher left ${JSON.stringify(effectiveBar(env.host))}`)
  armed = true
  const pending = worker.request('loom.status', {})
  await waitFor(() => !armed, 1500)
  // The redraw is applied (recorded) while its reply is held back.
  const bar = effectiveBar(env.host)
  release()
  await pending
  assert.ok(!exposes(bar.text ?? '', ['Loom']) && !exposes(bar.tooltip ?? '', ['Loom']), `the redraw showed ${JSON.stringify(bar)}`)
})

test('a loom-memory folder replaced at the same path is watched again', async () => {
  const { home, host } = setup({ loomYml: 'graph: acme\n' })
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  assert.ok(shows(effectiveBar(host), 'acme'))
  renameSync(home, `${home}-old`)
  await new Promise((r) => setTimeout(r, 100))
  mkdirSync(home, { recursive: true })
  await new Promise((r) => setTimeout(r, 100))
  rotate(home, { token: 'acme' })
  assert.ok(await waitFor(() => !shows(effectiveBar(host), 'acme'), 1500), `the bar kept ${JSON.stringify(effectiveBar(host))}`)
})

test('a token that rotates away during the cleanup read does not keep or launch the secret pick', async () => {
  let home = ''
  let cleanup = false
  const { store, results } = pickStorage({
    set: (value) => {
      if ((value as { graph?: string }).graph === 'acme-research') {
        rotate(home, { token: 'acme' })
        cleanup = true
        throw new Error('storage unavailable')
      }
    }
  })
  const get = results['storage.get']
  const env = setup({
    results: () => ({
      ...results,
      'storage.get': (args: { key: string }) => {
        if (cleanup) {
          cleanup = false
          // The cleanup read is under way when the credential moves on.
          rotate(home, { token: 'rotated-access-token-0004' })
        }
        return get(args)
      }
    })
  })
  home = env.home
  worker = await mountWorker(main, { host: env.host })
  await worker.request('loom.status', { refresh: true })
  assert.equal((await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })).applied, 'env')
  const replaced = await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme-research' })
  assert.equal(replaced.applied, 'none')
  assert.ok(![...store.values()].some((v) => JSON.stringify(v).includes('"acme"')), 'the pick that was a secret stayed stored')
  assert.deepEqual(await launchEnv(worker, 'wt-1'), {})
})

test('a launch while a cleanup read is held never injects the slug that was a token', async () => {
  let home = ''
  let cleanup = false
  let held = false
  let release = () => {}
  const { store, results } = pickStorage({
    set: (value) => {
      if ((value as { graph?: string }).graph === 'acme-research') {
        rotate(home, { token: 'acme' })
        cleanup = true
        throw new Error('storage unavailable')
      }
    }
  })
  const get = results['storage.get']
  const env = setup({
    results: () => ({
      ...results,
      'storage.get': (args: { key: string }) => {
        if (!cleanup) return get(args)
        cleanup = false
        // The cleanup read is held while the token rotates away from the stored slug.
        rotate(home, { token: 'rotated-access-token-0005' })
        held = true
        return new Promise((r) => (release = () => r(get(args))))
      }
    })
  })
  home = env.home
  worker = await mountWorker(main, { host: env.host })
  await worker.request('loom.status', { refresh: true })
  assert.equal((await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })).applied, 'env')
  const replaced = worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme-research' })
  assert.ok(await waitFor(() => held, 1500), 'the cleanup read never started')
  const during = launchEnv(worker, 'wt-1')
  // A host that answers in order holds the launch's read too; let the cleanup go after a while.
  await new Promise((r) => setTimeout(r, 100))
  release()
  assert.deepEqual(await during, {}, 'a launch during the held cleanup read injected the old slug')
  assert.equal((await replaced).applied, 'none')
  assert.ok(![...store.values()].some((v) => JSON.stringify(v).includes('"acme"')), 'the pick that was a secret stayed stored')
  assert.deepEqual(await launchEnv(worker, 'wt-1'), {})
})

test('a symlinked loom-memory folder whose target is replaced is watched again', async () => {
  const { root, home, host } = setup({ loomYml: 'graph: acme\n' })
  // The data home is a symlink to a folder outside the symlink's own parent.
  const target = join(root, 'elsewhere', 'agent-memory')
  mkdirSync(dirname(target), { recursive: true })
  renameSync(home, target)
  symlinkSync(target, home)
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  assert.ok(shows(effectiveBar(host), 'acme'))
  renameSync(target, `${target}-old`)
  await new Promise((r) => setTimeout(r, 100))
  mkdirSync(target)
  await new Promise((r) => setTimeout(r, 100))
  rotate(target, { token: 'acme' })
  assert.ok(await waitFor(() => !shows(effectiveBar(host), 'acme'), 1500), `the bar kept ${JSON.stringify(effectiveBar(host))}`)
})

/** pickStorage whose write of `acme-research` first rotates the token (to `to`, if given) and
 * fails, so the pick already stored is cleaned up (removeIfSecret). */
function failingReplacement(get: () => string, to: string | null) {
  const s = pickStorage({
    set: (value) => {
      if ((value as { graph?: string }).graph === 'acme-research') {
        if (to) rotate(get(), { token: to })
        throw new Error('storage unavailable')
      }
    }
  })
  return s
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('a launch read taken before a cleanup that replies after it and a rotation injects nothing', async () => {
  let home = ''
  let hold = false
  let held = false
  let release = () => {}
  const { store, results } = failingReplacement(() => home, 'acme')
  const env = setup({
    results: () => ({
      ...results,
      'storage.get': (args: { key: string }) => {
        const answer = results['storage.get'](args)
        if (!hold) return answer
        hold = false
        held = true
        // The launch's read is taken now (acme is stored) and replies only later.
        return new Promise((r) => (release = () => r(answer)))
      }
    })
  })
  home = env.home
  worker = await mountWorker(main, { host: env.host })
  await worker.request('loom.status', { refresh: true })
  assert.equal((await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })).applied, 'env')
  hold = true
  const launched = launchEnv(worker, 'wt-1')
  assert.ok(await waitFor(() => held, 1500), 'the launch never read its pick')
  const replaced = worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme-research' })
  // A host that answers in order holds the cleanup behind the launch's read: wait for whichever.
  await Promise.race([replaced, sleep(300)])
  rotate(home, { token: 'rotated-access-token-0006' })
  release()
  assert.deepEqual(await launched, {}, 'a launch read taken before the cleanup injected the old slug')
  assert.equal((await replaced).applied, 'none')
  assert.ok(![...store.values()].some((v) => JSON.stringify(v).includes('"acme"')), 'the pick that was a secret stayed stored')
  assert.deepEqual(await launchEnv(worker, 'wt-1'), {})
})

test('a cleanup whose read fails keeps the slug from being launched, and a safe pick still works', async () => {
  let home = ''
  let cleanup = false
  const { results } = failingReplacement(() => home, 'acme')
  const env = setup({
    results: () => ({
      ...results,
      'storage.set': (args: { key: string; value: unknown }) => {
        try {
          return results['storage.set'](args)
        } catch (error) {
          cleanup = true
          throw error
        }
      },
      'storage.get': (args: { key: string }) => {
        if (!cleanup) return results['storage.get'](args)
        cleanup = false
        throw new Error('storage unavailable')
      }
    })
  })
  home = env.home
  worker = await mountWorker(main, { host: env.host })
  await worker.request('loom.status', { refresh: true })
  assert.equal((await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme' })).applied, 'env')
  assert.equal((await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'acme-research' })).applied, 'none')
  rotate(home, { token: 'rotated-access-token-0008' })
  assert.deepEqual(await launchEnv(worker, 'wt-1'), {}, 'the slug a failed cleanup read left stored was launched')
  assert.equal((await worker.request('loom.pickGraph', { workspaceId: 'wt-1', graph: 'personal' })).applied, 'env')
  assert.deepEqual(graphOnly(await launchEnv(worker, 'wt-1')), { LOOM_MEMORY_GRAPH: 'personal' })
})

// Sign-in. A press on Log in asks loom.loginLink with the key the worker posted to that panel only.
const PANEL = 'loom'
async function pressKey(w: TestWorker): Promise<string> {
  const before = w.posts.length
  await w.request('loom.loginKey', undefined, { panel: PANEL })
  const post = w.posts.slice(before).find((p) => p.event === 'loom.loginKey')
  assert.ok(post, 'no key was posted to the panel')
  assert.ok(post.panel, 'the key was posted to every panel, not to the one that asked')
  return (post.payload as { key: string }).key
}
const press = async (w: TestWorker) => w.request('loom.loginLink', { key: await pressKey(w) }, { panel: PANEL })
const listeners: { close(): Promise<void> }[] = []
afterEach(async () => {
  for (const l of listeners.splice(0)) await l.close()
})
async function listener(options: Parameters<typeof fakeListener>[0] = {}) {
  const l = await fakeListener(options)
  listeners.push(l)
  return l
}
const keyIn = (w: TestWorker, key: string) =>
  JSON.stringify([w.logs, w.posts, w.host.data(), w.host.calls.filter((c) => c.method !== 'never')]).includes(key)

// --- LOOM_MEMORY_GRAPH_ROOT (loom-memory 0.6.0): one test per row of PR #15's case table ---

const ACME = (account = pickAccount()) => ({ graph: 'acme', account })

/** Fires a launch with the given env and returns the env Orca would start the agent with. */
async function fireEnv(w: TestWorker, workspaceId: string | null, env: Record<string, string>): Promise<Record<string, string>> {
  const decision = await w.hooks.fire('agent.launch.before', { ...launch(workspaceId), env })
  assert.equal(decision.kind, 'continue', 'the launch was refused')
  return decision.kind === 'continue' ? decision.event.env : {}
}

test('root: a picked launch carries the workspace\'s real path', async () => {
  const { host, workspace } = setup({ storage: { 'pick:wt-1': ACME() } })
  worker = await mountWorker(main, { host })
  const env = await launchEnv(worker, 'wt-1')
  assert.deepEqual(env, { LOOM_MEMORY_GRAPH: 'acme', LOOM_MEMORY_GRAPH_ROOT: realpathSync(workspace) })
  assert.ok(isAbsolute(env.LOOM_MEMORY_GRAPH_ROOT!))
  assert.ok(!leaks(worker, env))
})

test('root: a symlinked workspace path is passed resolved', async () => {
  const { host, workspace } = setup({
    storage: { 'pick:wt-1': ACME() },
    rows: (path) => {
      const link = join(dirname(path), 'link-to-workspace')
      symlinkSync(path, link)
      return [{ id: 'wt-1', kind: 'worktree', name: 'web', path: link, branch: 'main', hostId: 'local' }]
    }
  })
  worker = await mountWorker(main, { host })
  const env = await launchEnv(worker, 'wt-1')
  assert.equal(env.LOOM_MEMORY_GRAPH_ROOT, realpathSync(workspace))
  assert.notEqual(env.LOOM_MEMORY_GRAPH_ROOT, join(dirname(workspace), 'link-to-workspace'))
})

test('root: a raw worktree id launch and a personal pick carry the root', async () => {
  const { host, workspace } = setup({
    focus: 'identity:abc',
    storage: { [pickKey('identity:abc')]: { graph: null, account: pickAccount() } },
    rows: (path) => [{ id: 'identity:abc', kind: 'worktree', name: 'web', path, branch: 'main', hostId: 'local' }]
  })
  worker = await mountWorker(main, { host })
  const expected = { LOOM_MEMORY_GRAPH: '', LOOM_MEMORY_GRAPH_ROOT: realpathSync(workspace) }
  assert.deepEqual(await launchEnv(worker, `repo-1::${workspace}`), expected)
  assert.deepEqual(await launchEnv(worker, 'identity:abc'), expected)
})

test('root: an empty or relative path sets an empty root', async () => {
  const { host } = setup({
    storage: { 'pick:wt-1': ACME(), 'pick:wt-2': ACME() },
    rows: () => [
      { id: 'wt-1', kind: 'worktree', name: 'empty', path: '', branch: 'main', hostId: 'local' },
      // '.' resolves from the worker's own directory, so only the relative-path rule keeps it out.
      { id: 'wt-2', kind: 'worktree', name: 'relative', path: '.', branch: 'main', hostId: 'local' }
    ]
  })
  worker = await mountWorker(main, { host })
  for (const id of ['wt-1', 'wt-2']) {
    assert.deepEqual(await launchEnv(worker, id), { LOOM_MEMORY_GRAPH: 'acme', LOOM_MEMORY_GRAPH_ROOT: '' }, `${id} got a root`)
  }
})

test('root: a path with .. and a trailing slash is passed normalized', async () => {
  const { host, workspace } = setup({
    storage: { 'pick:wt-1': ACME() },
    rows: (path) => [{ id: 'wt-1', kind: 'worktree', name: 'web', path: `${path}/../${basename(path)}/`, branch: 'main', hostId: 'local' }]
  })
  worker = await mountWorker(main, { host })
  assert.equal((await launchEnv(worker, 'wt-1')).LOOM_MEMORY_GRAPH_ROOT, realpathSync(workspace))
})

test('root: no pick, off mode or no workspace adds nothing', async () => {
  const { host } = setup()
  worker = await mountWorker(main, { host })
  assert.deepEqual(await launchEnv(worker, 'wt-1'), {}, 'a launch with no pick got a variable')
  assert.deepEqual(await launchEnv(worker, null), {})
  await worker.deactivate()
  const off = setup({ graphMode: 'off', storage: { 'pick:wt-1': ACME() } })
  worker = await mountWorker(main, { host: off.host })
  assert.deepEqual(await launchEnv(worker, 'wt-1'), {}, 'off mode added a variable')
})

test('root: an incoming root is replaced or emptied only when the graph is set here', async () => {
  const { host, workspace, root } = setup({
    storage: { 'pick:wt-1': ACME(), 'pick:wt-2': ACME() },
    rows: (path) => [
      { id: 'wt-1', kind: 'worktree', name: 'web', path, branch: 'main', hostId: 'local' },
      { id: 'wt-2', kind: 'worktree', name: 'gone', path: join(dirname(path), 'gone'), branch: 'main', hostId: 'local' },
      { id: 'wt-3', kind: 'worktree', name: 'unpicked', path, branch: 'main', hostId: 'local' }
    ]
  })
  worker = await mountWorker(main, { host })
  const incoming = { LOOM_MEMORY_GRAPH_ROOT: join(root, 'elsewhere'), KEEP: '1' }
  assert.deepEqual(await fireEnv(worker, 'wt-1', incoming), { KEEP: '1', LOOM_MEMORY_GRAPH: 'acme', LOOM_MEMORY_GRAPH_ROOT: realpathSync(workspace) })
  assert.deepEqual(await fireEnv(worker, 'wt-2', incoming), { KEEP: '1', LOOM_MEMORY_GRAPH: 'acme', LOOM_MEMORY_GRAPH_ROOT: '' })
  assert.deepEqual(await fireEnv(worker, 'wt-3', incoming), incoming, 'a launch with no pick lost its env')
})

test('root: a missing path or a dangling symlink sets an empty root and the launch goes on', async () => {
  const { host } = setup({
    storage: { 'pick:wt-1': ACME(), 'pick:wt-2': ACME() },
    rows: (path) => {
      const dangling = join(dirname(path), 'dangling')
      symlinkSync(join(dirname(path), 'nowhere'), dangling)
      return [
        { id: 'wt-1', kind: 'worktree', name: 'gone', path: join(dirname(path), 'gone'), branch: 'main', hostId: 'local' },
        { id: 'wt-2', kind: 'worktree', name: 'dangling', path: dangling, branch: 'main', hostId: 'local' }
      ]
    }
  })
  worker = await mountWorker(main, { host })
  assert.deepEqual(await launchEnv(worker, 'wt-1'), { LOOM_MEMORY_GRAPH: 'acme', LOOM_MEMORY_GRAPH_ROOT: '' })
  assert.deepEqual(await launchEnv(worker, 'wt-2'), { LOOM_MEMORY_GRAPH: 'acme', LOOM_MEMORY_GRAPH_ROOT: '' })
})

test('root: a failing workspace.list leaves the launch unchanged', async () => {
  let fail = false
  const { host } = setup({
    storage: { 'pick:wt-1': ACME() },
    results: (_dirs, rows) => ({
      'workspace.list': () => {
        if (fail) throw new Error('list unavailable')
        return { workspaces: rows, truncated: false }
      }
    })
  })
  worker = await mountWorker(main, { host })
  fail = true
  assert.deepEqual(await fireEnv(worker, 'wt-1', { KEEP: '1' }), { KEEP: '1' })
})

test('root: an unreadable path sets an empty root', async () => {
  if (process.getuid?.() === 0) return // root reads every folder: nothing to check
  let locked = ''
  const { host } = setup({
    storage: { 'pick:wt-1': ACME() },
    rows: (path) => {
      locked = join(dirname(path), 'locked')
      mkdirSync(join(locked, 'inner'), { recursive: true })
      return [{ id: 'wt-1', kind: 'worktree', name: 'locked', path: join(locked, 'inner'), branch: 'main', hostId: 'local' }]
    }
  })
  chmodSync(locked, 0o000)
  try {
    worker = await mountWorker(main, { host })
    assert.deepEqual(await launchEnv(worker, 'wt-1'), { LOOM_MEMORY_GRAPH: 'acme', LOOM_MEMORY_GRAPH_ROOT: '' })
  } finally {
    chmodSync(locked, 0o755)
  }
})

/** The env Orca 1.4.302 starts the agent with (applyAgentLaunchPluginHook in
 * src/main/ipc/pty/spawn/spawn-agent-launch-plugin-hook.ts): the hook gets `env: {}`, and only
 * when it returns keys are they spread over the launch's own env. A key the hook leaves out
 * keeps the launch's value, so dropping a root is not enough: it must be set to "". */
async function orcaSpawnEnv(w: TestWorker, workspaceId: string, base: Record<string, string>): Promise<Record<string, string>> {
  const decided = await fireEnv(w, workspaceId, {})
  return Object.keys(decided).length > 0 ? { ...base, ...decided } : base
}

test('root: Orca\'s merge never keeps another workspace\'s root', async () => {
  const ids = ['empty', 'relative', 'ssh', 'runtime', 'wsl', 'missing', 'dangling']
  const { host, workspace } = setup({
    storage: Object.fromEntries([...ids, 'local'].map((id) => [`pick:${id}`, ACME()])),
    rows: (path) => {
      const dangling = join(dirname(path), 'dangling')
      symlinkSync(join(dirname(path), 'nowhere'), dangling)
      const row = (id: string, p: string, hostId = 'local') => ({ id, kind: 'worktree' as const, name: id, path: p, branch: 'main', hostId })
      return [
        row('empty', ''),
        row('relative', '.'),
        row('ssh', path, 'ssh:box'),
        row('runtime', path, 'runtime:bmax'),
        row('wsl', '//wsl.localhost/Ubuntu/home/me/web'),
        row('missing', join(dirname(path), 'gone')),
        row('dangling', dangling),
        row('local', path),
        row('unpicked', path)
      ]
    }
  })
  worker = await mountWorker(main, { host })
  const base = { LOOM_MEMORY_GRAPH_ROOT: '/srv/other', KEEP: '1' }
  for (const id of ids) {
    assert.deepEqual(await orcaSpawnEnv(worker, id, base), { KEEP: '1', LOOM_MEMORY_GRAPH: 'acme', LOOM_MEMORY_GRAPH_ROOT: '' }, `${id} kept /srv/other`)
  }
  assert.deepEqual(await orcaSpawnEnv(worker, 'local', base), { KEEP: '1', LOOM_MEMORY_GRAPH: 'acme', LOOM_MEMORY_GRAPH_ROOT: realpathSync(workspace) })
  assert.deepEqual(await orcaSpawnEnv(worker, 'unpicked', base), base, 'a launch with no pick changed the env')
})

test('root: Orca\'s merge clears another workspace\'s root for an unreadable path', async () => {
  if (process.getuid?.() === 0) return // root reads every folder: nothing to check
  let locked = ''
  const { host } = setup({
    storage: { 'pick:wt-1': ACME() },
    rows: (path) => {
      locked = join(dirname(path), 'locked')
      mkdirSync(join(locked, 'inner'), { recursive: true })
      return [{ id: 'wt-1', kind: 'worktree', name: 'locked', path: join(locked, 'inner'), branch: 'main', hostId: 'local' }]
    }
  })
  chmodSync(locked, 0o000)
  try {
    worker = await mountWorker(main, { host })
    const merged = await orcaSpawnEnv(worker, 'wt-1', { LOOM_MEMORY_GRAPH_ROOT: '/srv/other' })
    assert.deepEqual(merged, { LOOM_MEMORY_GRAPH: 'acme', LOOM_MEMORY_GRAPH_ROOT: '' })
  } finally {
    chmodSync(locked, 0o755)
  }
})

test('root: a workspace on another host sets an empty root', async () => {
  const { host } = setup({
    storage: { 'pick:wt-1': ACME(), 'pick:wt-2': ACME(), 'pick:wt-3': ACME() },
    // The SSH row's path exists here too, so only the host rule keeps it out.
    rows: (path) => [
      { id: 'wt-1', kind: 'worktree', name: 'ssh', path, branch: 'main', hostId: 'ssh:box' },
      { id: 'wt-2', kind: 'worktree', name: 'runtime', path, branch: 'main', hostId: 'runtime:bmax' },
      { id: 'wt-3', kind: 'worktree', name: 'wsl', path: '//wsl.localhost/Ubuntu/home/me/web', branch: 'main', hostId: 'local' }
    ]
  })
  worker = await mountWorker(main, { host })
  for (const id of ['wt-1', 'wt-2', 'wt-3']) {
    assert.deepEqual(await launchEnv(worker, id), { LOOM_MEMORY_GRAPH: 'acme', LOOM_MEMORY_GRAPH_ROOT: '' }, `${id} got a root`)
  }
})

test('root: another account\'s launch gets neither variable', async () => {
  const other = createHash('sha256').update(JSON.stringify(['loom-orca pick account', 'https://loom.test', '99999999-2222-4333-8444-555555555555'])).digest('hex')
  const { host } = setup({ storage: { 'pick:wt-1': ACME(other) } })
  worker = await mountWorker(main, { host })
  assert.deepEqual(await fireEnv(worker, 'wt-1', { KEEP: '1' }), { KEEP: '1' })
})

test('root: concurrent launches each get their own root', async () => {
  // wt-1 reads its root, then waits inside the pick read. wt-2 runs whole during that wait, then
  // wt-1 goes on. The startup status also reads the focused workspace's pick, so that read is
  // finished before the gate is armed. A launch's fire waits until every host call returns, so
  // the gate is released by a timer check, not by awaiting either launch.
  let release!: () => void
  const gate = new Promise<void>((done) => (release = done))
  let arm = false
  let signaled = false
  let wt2Read = false
  const launchOrder: string[] = []
  const store = new Map<string, unknown>([['pick:wt-1', ACME()], ['pick:wt-2', ACME()]])
  const { host, workspace } = setup({
    rows: (path) => {
      mkdirSync(join(dirname(path), 'other'))
      return [
        { id: 'wt-1', kind: 'worktree', name: 'web', path, branch: 'main', hostId: 'local' },
        { id: 'wt-2', kind: 'worktree', name: 'other', path: join(dirname(path), 'other'), branch: 'main', hostId: 'local' }
      ]
    },
    results: () => ({
      'storage.get': async ({ key }: { key: string }) => {
        if (arm && (key === 'pick:wt-1' || key === 'pick:wt-2')) launchOrder.push(key)
        if (arm && key === 'pick:wt-1') {
          signaled = true
          await gate
        }
        if (key === 'pick:wt-2') wt2Read = true
        return { value: store.get(key) ?? null }
      }
    })
  })
  const until = (ready: () => boolean, ms: number) =>
    new Promise<boolean>((done) => {
      const start = Date.now()
      const timer = setInterval(() => {
        if (ready()) {
          clearInterval(timer)
          done(true)
        } else if (Date.now() - start >= ms) {
          clearInterval(timer)
          done(false)
        }
      }, 10)
    })
  try {
    worker = await mountWorker(main, { host })
    await worker.request('loom.status', {})
    arm = true
    const first = launchEnv(worker, 'wt-1')
    assert.equal(await until(() => signaled, 2000), true, 'wt-1 launch did not reach its pick read')
    const second = launchEnv(worker, 'wt-2')
    assert.equal(await until(() => wt2Read, 2000), true, 'wt-2 did not read its pick while wt-1 waited')
    release()
    const firstEnv = await first
    const secondEnv = await second
    assert.deepEqual(launchOrder, ['pick:wt-1', 'pick:wt-2'], 'the launches did not interleave')
    assert.equal(firstEnv.LOOM_MEMORY_GRAPH, 'acme')
    assert.equal(secondEnv.LOOM_MEMORY_GRAPH, 'acme')
    assert.equal(firstEnv.LOOM_MEMORY_GRAPH_ROOT, realpathSync(workspace))
    assert.equal(secondEnv.LOOM_MEMORY_GRAPH_ROOT, realpathSync(join(dirname(workspace), 'other')))
  } finally {
    release()
  }
})

test('root: a token that rotates after the root is read keeps both variables out', async () => {
  let home = ''
  let armed = false
  const { store, results } = controlledStorage({ get: () => void (armed && rotate(home, { token: 'acme' })) })
  store.set('pick:wt-1', ACME())
  const env = setup({ results: () => results })
  home = env.home
  worker = await mountWorker(main, { host: env.host })
  await worker.request('loom.status', {})
  armed = true
  assert.deepEqual(await fireEnv(worker, 'wt-1', { KEEP: '1' }), { KEEP: '1' })
})

test('root: a later launch retries the path and follows a retargeted symlink', async () => {
  let base = ''
  const { host } = setup({
    storage: { 'pick:wt-1': ACME(), 'pick:wt-2': ACME() },
    rows: (path) => {
      base = dirname(path)
      mkdirSync(join(base, 'a'))
      mkdirSync(join(base, 'b'))
      symlinkSync(join(base, 'a'), join(base, 'link'))
      return [
        { id: 'wt-1', kind: 'worktree', name: 'later', path: join(base, 'later'), branch: 'main', hostId: 'local' },
        { id: 'wt-2', kind: 'worktree', name: 'link', path: join(base, 'link'), branch: 'main', hostId: 'local' }
      ]
    }
  })
  worker = await mountWorker(main, { host })
  assert.deepEqual(await launchEnv(worker, 'wt-1'), { LOOM_MEMORY_GRAPH: 'acme', LOOM_MEMORY_GRAPH_ROOT: '' })
  mkdirSync(join(base, 'later'))
  assert.equal((await launchEnv(worker, 'wt-1')).LOOM_MEMORY_GRAPH_ROOT, realpathSync(join(base, 'later')))
  assert.equal((await launchEnv(worker, 'wt-2')).LOOM_MEMORY_GRAPH_ROOT, realpathSync(join(base, 'a')))
  rmSync(join(base, 'link'))
  symlinkSync(join(base, 'b'), join(base, 'link'))
  assert.equal((await launchEnv(worker, 'wt-2')).LOOM_MEMORY_GRAPH_ROOT, realpathSync(join(base, 'b')))
})

test('signed out: nothing is run before Log in is pressed', async () => {
  const { host } = setup({ connected: false })
  const { cli, runs } = fakeCli(printsLink(`http://127.0.0.1:47123/login/${fakeKey()}`))
  process.env.LOOM_MEMORY_CLI = cli
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', {})
  await worker.request('loom.status', { refresh: true })
  await pressKey(worker)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.deepEqual(runs(), [])
})

test('the link goes only to a request with the key posted to that panel: never to a bare request, and each key works once', async () => {
  const { home, host } = setup({ connected: false })
  const live = await listener()
  live.publish(home)
  const { cli, runs } = fakeCli('')
  process.env.LOOM_MEMORY_CLI = cli
  worker = await mountWorker(main, { host })
  // `orca plugin dev request` with no panel open sees no key.
  for (const input of [{}, { key: '' }, { key: 'guess' }] as { key: string }[]) {
    const answer: { kind: string } = await worker.request('loom.loginLink', input)
    assert.equal(answer.kind, 'error')
    assert.ok(!JSON.stringify(answer).includes(live.key))
  }
  const key = await pressKey(worker)
  assert.deepEqual(await worker.request('loom.loginLink', { key }, { panel: PANEL }), { kind: 'link', url: live.url })
  assert.equal((await worker.request('loom.loginLink', { key }, { panel: PANEL })).kind, 'error')
  assert.deepEqual(runs(), [])
  assert.ok(!keyIn(worker, live.key), 'the login key was posted, stored, logged or shown')
})

test('a running listener’s link is handed out without running anything, and only while it is alive', async () => {
  const { home, host } = setup({ connected: false })
  const live = await listener()
  live.publish(home)
  const { cli, runs } = fakeCli('setTimeout(() => {}, 30000)')
  process.env.LOOM_MEMORY_CLI = cli
  worker = await mountWorker(main, { host })
  assert.deepEqual(await press(worker), { kind: 'link', url: live.url })
  assert.deepEqual(runs(), [])
  // The listener ended (its lifetime, or replaced): its link is not handed out again.
  await live.close()
  listeners.length = 0
  const answer = await press(worker)
  assert.equal(answer.kind, 'error')
  assert.equal(runs().length, 1)
})

test('without a listener, the press runs login for the real data folder and hands out the link of the listener it started', async () => {
  const { home, host } = setup({ connected: false })
  const linked = join(dirname(home), 'linked-home')
  symlinkSync(home, linked)
  process.env.LOOM_MEMORY_HOME = linked
  const live = await listener()
  const { cli, runs } = fakeCli(printsLink(live.url, live.login))
  process.env.LOOM_MEMORY_CLI = cli
  worker = await mountWorker(main, { host })
  assert.deepEqual(await press(worker), { kind: 'link', url: live.url })
  const [run] = runs()
  assert.equal(run!.home, realpathSync(home))
  assert.ok(!keyIn(worker, live.key), 'the login key was posted, stored, logged or shown')
})

test('when another session replaced the listener, the replacement’s link is handed out', async () => {
  const { home, host } = setup({ connected: false })
  const first = await listener({ tag: 'A' })
  const second = await listener({ tag: 'B' })
  // login prints the first listener's link, but login.json already names the second.
  const { cli } = fakeCli(printsLink(first.url, second.login))
  process.env.LOOM_MEMORY_CLI = cli
  worker = await mountWorker(main, { host })
  assert.deepEqual(await press(worker), { kind: 'link', url: second.url })
  void home
})

test('one login command at a time, and deactivating the plugin kills it', async () => {
  const { host } = setup({ connected: false })
  const { cli, runs } = fakeCli(`process.on('SIGTERM', () => {}); setTimeout(() => {}, 30000)`)
  process.env.LOOM_MEMORY_CLI = cli
  worker = await mountWorker(main, { host })
  // A second press while the first one's command still runs (each with its own key).
  const first = worker.request('loom.loginLink', { key: await pressKey(worker) }, { panel: PANEL })
  const second = worker.request('loom.loginLink', { key: await pressKey(worker) }, { panel: PANEL })
  const presses = [first, second]
  while (!runs().length) await new Promise((resolve) => setTimeout(resolve, 20))
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(runs().length, 1)
  const pid = runs()[0]!.pid
  try {
    await worker.deactivate()
    // Killed by deactivate (SIGTERM, then SIGKILL after 2 s), well before its own 20 s timeout.
    const until = Date.now() + 4000
    while (alive(pid) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50))
    assert.ok(!alive(pid), 'the login command outlived the plugin')
    for (const answer of await Promise.all(presses)) assert.equal(answer.kind, 'error')
  } finally {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Gone.
    }
    worker = undefined
  }
})

test('deactivating while a press waits on the listener probe starts no login command', async () => {
  const { home, host } = setup({ connected: false })
  // A login.json whose listener answers slowly, and as someone else: not live, so a press would
  // go on to start loom-memory's login.
  const slow = await listener({ answerId: 'someone-else-0123456789abcdef', delayMs: 600 })
  slow.publish(home)
  const { cli, runs } = fakeCli(printsLink(`http://127.0.0.1:47123/login/${fakeKey()}`))
  process.env.LOOM_MEMORY_CLI = cli
  worker = await mountWorker(main, { host })
  const key = await pressKey(worker)
  const pending = worker.request('loom.loginLink', { key }, { panel: PANEL })
  await new Promise((resolve) => setTimeout(resolve, 150))
  await worker.deactivate()
  assert.equal((await pending).kind, 'error')
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.deepEqual(runs(), [], 'a login command was started after deactivate')
  worker = undefined
})

test('a key issued to one open panel does not work from another, swapped or reused', () => {
  // orca/testing gives every request the same panel id, so two open panels are checked here on
  // the keys the loom.loginKey and loom.loginLink handlers keep by Orca's panel id.
  const keys = new PressKeys()
  const a = keys.issue('panel-a')
  const b = keys.issue('panel-b')
  assert.notEqual(a, b)
  assert.equal(keys.take('panel-b', a), false, 'panel b used panel a’s key')
  // That attempt spent panel b's key too.
  assert.equal(keys.take('panel-b', b), false)
  assert.equal(keys.take('panel-a', a), true)
  assert.equal(keys.take('panel-a', a), false, 'a key worked twice')
  const c = keys.issue('panel-c')
  for (const wrong of [undefined, '', 42, c.slice(1), `${c}x`]) {
    assert.equal(keys.take('panel-c', wrong), false, String(wrong))
    keys.issue('panel-c')
  }
  assert.equal(keys.take('panel-none', 'anything'), false)
})

test('reconnect_needed: the press runs loom-memory’s login, which signs in again for that state', async () => {
  const { home, host } = setup({ connected: false })
  writeConfig(home, { token: FAKE_TOKEN, userId: USER_ID, oauth: { refreshToken: FAKE_REFRESH, expiresAt: Date.now() + 3_600_000, needsReconnect: true }, url: 'https://loom.test' })
  const live = await listener()
  const { cli, runs } = fakeCli(printsLink(live.url, live.login))
  process.env.LOOM_MEMORY_CLI = cli
  worker = await mountWorker(main, { host })
  assert.equal((await worker.request('loom.status', {})).connection, 'reconnect_needed')
  assert.deepEqual(await press(worker), { kind: 'link', url: live.url })
  assert.equal(runs().length, 1)
  assert.ok(!leaks(worker))
})

test('config_error: the press runs nothing and says to fix config.json', async () => {
  const { home, host } = setup({ connected: false })
  writeFileSync(join(home, 'config.json'), '{ not json')
  const { cli, runs } = fakeCli(printsLink(`http://127.0.0.1:47123/login/${fakeKey()}`))
  process.env.LOOM_MEMORY_CLI = cli
  worker = await mountWorker(main, { host })
  assert.equal((await worker.request('loom.status', {})).connection, 'config_error')
  assert.deepEqual(await press(worker), { kind: 'error', message: main.CONFIG_ERROR })
  assert.deepEqual(runs(), [])
})

test('signed in: no login command is run', async () => {
  const { host } = setup()
  const { cli, runs } = fakeCli('')
  process.env.LOOM_MEMORY_CLI = cli
  worker = await mountWorker(main, { host })
  assert.deepEqual(await press(worker), { kind: 'connected' })
  assert.deepEqual(runs(), [])
})

test('a sign-in Loom refuses is not taken for signed in: the press checks with Loom again and says what repairs it', async () => {
  const { host } = setup()
  globalThis.fetch = fakeLoom({ calls: [] }, { response: () => new Response('no', { status: 401 }) })
  const { cli, runs } = fakeCli('')
  process.env.LOOM_MEMORY_CLI = cli
  worker = await mountWorker(main, { host })
  assert.equal((await worker.request('loom.status', {})).connection, 'rejected')
  const answer = await press(worker)
  assert.equal(answer.kind, 'error')
  assert.match(say('en', (answer as { message: string }).message), /refuses the saved sign-in/)
  assert.deepEqual(runs(), [])
  // Loom accepts it again (loom-memory renewed the token): the next press says signed in.
  globalThis.fetch = fakeLoom()
  assert.deepEqual(await press(worker), { kind: 'connected' })
})

test('without loom-memory, the press says so', async () => {
  const { host } = setup({ connected: false })
  process.env.LOOM_MEMORY_CLI = '/nowhere/cli.js'
  worker = await mountWorker(main, { host })
  const answer = await press(worker)
  assert.equal(answer.kind, 'error')
  assert.match(say('en', (answer as { message: string }).message), /LOOM_MEMORY_CLI/)
})

test('the status says when LOOM_MEMORY_CLI overrides the installed loom-memory', async () => {
  const { host } = setup({ connected: false })
  worker = await mountWorker(main, { host })
  assert.equal((await worker.request('loom.status', {})).devCli, false)
  process.env.LOOM_MEMORY_CLI = fakeCli('').cli
  assert.equal((await worker.request('loom.status', {})).devCli, true)
})

test('when the sign-in finishes, the panel is sent a signed-in status by itself', async () => {
  const { home, host } = setup({ connected: false })
  const live = await listener()
  live.publish(home)
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', {})
  assert.equal((await press(worker)).kind, 'link')
  const before = worker.posts.length
  // loom-memory's listener saves the credential.
  writeConfig(home, { token: FAKE_TOKEN, userId: USER_ID, oauth: { refreshToken: FAKE_REFRESH, expiresAt: Date.now() + 3_600_000 }, url: 'https://loom.test' })
  const signedIn = () => worker!.posts.slice(before).some((p) => p.event === 'loom.status' && (p.payload as LoomStatus).connection === 'connected')
  assert.ok(await waitFor(signedIn, 5000), 'no signed-in status was posted')
  assert.ok(!leaks(worker), 'a token reached the panel, storage or logs')
})

/** Runs `body` while `Intl` reports `locale` as the machine locale. */
async function withMachineLocale<T>(locale: string, body: () => Promise<T>): Promise<T> {
  const Real = Intl.DateTimeFormat
  const original = Real.prototype.resolvedOptions
  Real.prototype.resolvedOptions = function resolvedOptions(this: Intl.DateTimeFormat) {
    return { ...original.call(this), locale }
  }
  try {
    return await body()
  } finally {
    Real.prototype.resolvedOptions = original
  }
}

async function putSetting(host: { worker: { call: (method: string, params: object) => Promise<unknown> }; idle: () => Promise<void> }, key: string, value: string): Promise<void> {
  await host.worker.call('settings.set', { key, value })
  await host.idle()
}

test('a Japanese machine locale does not pull the status bar or loom.status off an English panel', async () => {
  await withMachineLocale('ja-JP', async () => {
    const { host } = setup({ connected: false })
    worker = await mountWorker(main, { host })
    const before = host.callsOf('statusBar.update').at(-1) as { tooltip: string }
    assert.equal(before.tooltip, say('en', 'bar.signedOut'))
    assert.equal(await worker.command('loom.status'), say('en', 'cmd.not_connected'))
    assert.ok(!before.tooltip.includes('未ログイン') && !before.tooltip.includes('ログイン'))
    // What the English panel sends. A later graphMode change must not drop this.
    await worker.request('loom.status', { language: 'en', orcaLocale: 'en' })
    await putSetting(host, 'graphMode', 'off')
    assert.equal(await worker.command('loom.status'), say('en', 'cmd.not_connected'))
    const after = host.callsOf('statusBar.update').at(-1) as { tooltip: string }
    assert.equal(after.tooltip, say('en', 'bar.signedOut'))
    assert.ok(!after.tooltip.includes('未ログイン') && !after.tooltip.includes('ログイン'))
    // A named dev read carries no panel language and must not retarget the bar.
    await worker.request('loom.status', { workspaceId: 'wt-1', language: 'ja', orcaLocale: 'ja-JP' })
    assert.equal(await worker.command('loom.status'), say('en', 'cmd.not_connected'))
    // Orca in a language this plugin does not speak stays English, not the machine locale.
    await worker.request('loom.status', { language: 'en', orcaLocale: 'fr' })
    await putSetting(host, 'graphMode', 'env')
    assert.equal(await worker.command('loom.status'), say('en', 'cmd.not_connected'))
    const french = host.callsOf('statusBar.update').at(-1) as { tooltip: string }
    assert.equal(french.tooltip, say('en', 'bar.signedOut'))
  })
})

test('a Japanese panel stays Japanese across a settings change and a new worker', async () => {
  await withMachineLocale('en-US', async () => {
    const { host } = setup({ connected: false })
    worker = await mountWorker(main, { host })
    await worker.request('loom.status', { language: 'ja', orcaLocale: 'ja-JP' })
    await putSetting(host, 'graphMode', 'off')
    assert.equal(await worker.command('loom.status'), say('ja', 'cmd.not_connected'))
    const bar = host.callsOf('statusBar.update').at(-1) as { tooltip: string; text: string }
    assert.equal(bar.tooltip, say('ja', 'bar.signedOut'))
    assert.equal(bar.text, 'Loom: 個人 ✗')
    assert.ok(!bar.tooltip.includes('not signed in'))
    await worker.deactivate()
    worker = await mountWorker(main, { host })
    assert.equal(await worker.command('loom.status'), say('ja', 'cmd.not_connected'))
    // Back to automatic: Orca's UI language is still Japanese, so the machine locale (English) does not win.
    await putSetting(host, 'language', 'en')
    assert.equal(await worker.command('loom.status'), say('en', 'cmd.not_connected'))
    await putSetting(host, 'language', 'auto')
    assert.equal(await worker.command('loom.status'), say('ja', 'cmd.not_connected'))
    const again = host.callsOf('statusBar.update').at(-1) as { tooltip: string }
    assert.equal(again.tooltip, say('ja', 'bar.signedOut'))
  })
})

test('random orders of presses, dev requests, listeners coming and going, and sign-ins and sign-outs', async () => {
  type Action = 'press' | 'bare' | 'up' | 'down' | 'signIn' | 'signOut'
  await fc.assert(
    fc.asyncProperty(fc.array(fc.constantFrom<Action>('press', 'bare', 'up', 'down', 'signIn', 'signOut'), { minLength: 1, maxLength: 7 }), async (actions) => {
      const { home, host } = setup({ connected: false })
      // A loom-memory whose login fails at once: a press without a listener gets an error.
      const { cli, runs } = fakeCli('process.exit(1)')
      process.env.LOOM_MEMORY_CLI = cli
      worker = await mountWorker(main, { host })
      await worker.request('loom.status', {})
      let up: FakeListener | null = null
      const seen: string[] = []
      let signedIn = false
      try {
        for (const action of actions) {
          if (action === 'up' && !up) {
            up = await fakeListener({ tag: `L${seen.length}` })
            up.publish(home)
            seen.push(up.key)
          } else if (action === 'down' && up) {
            await up.close()
            up = null
          } else if (action === 'signIn') {
            writeConfig(home, { token: FAKE_TOKEN, userId: USER_ID, oauth: { refreshToken: FAKE_REFRESH, expiresAt: Date.now() + 3_600_000 }, url: 'https://loom.test' })
            signedIn = true
          } else if (action === 'signOut') {
            rmSync(join(home, 'config.json'), { force: true })
            signedIn = false
          } else if (action === 'bare') {
            const answer: { kind: string } = await worker.request('loom.loginLink', { key: 'guess' })
            assert.equal(answer.kind, 'error')
          } else if (action === 'press') {
            const answer = await press(worker)
            if (signedIn) assert.deepEqual(answer, { kind: 'connected' })
            else if (up) assert.deepEqual(answer, { kind: 'link', url: up.url })
            else assert.equal(answer.kind, 'error')
          }
        }
        // The panel ends up showing the final sign-in state by itself.
        const want = signedIn ? 'connected' : 'not_connected'
        const shown = () => {
          const last = worker!.posts.filter((p) => p.event === 'loom.status').at(-1)
          return (last?.payload as LoomStatus | undefined)?.connection === want
        }
        if (actions.some((a) => a === 'signIn' || a === 'signOut')) assert.ok(await waitFor(shown, 5000), `the panel does not show ${want}`)
        assert.ok(!seen.some((key) => keyIn(worker!, key)), 'a login key was posted, stored, logged or shown')
        assert.ok(!leaks(worker), 'a token reached the panel, storage or logs')
        void runs
      } finally {
        await up?.close()
        await worker.deactivate()
        worker = undefined
      }
    }),
    { numRuns: 20 }
  )
})
