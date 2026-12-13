// Runs src/worker.ts's activate(orca) over a mock host, against a throwaway loom-memory home.
import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { addQueue, FAKE_REFRESH, FAKE_TOKEN, fakeLoom, makeHome } from './fixtures/home.ts'
import * as main from './worker.ts'

const realFetch = globalThis.fetch
let worker: TestWorker | undefined
afterEach(async () => {
  await worker?.deactivate()
  worker = undefined
  globalThis.fetch = realFetch
  delete process.env.LOOM_MEMORY_HOME
})

function setup(options: { connected?: boolean; graphMode?: string; loomYml?: string } = {}) {
  const dirs = makeHome({ connected: options.connected })
  process.env.LOOM_MEMORY_HOME = dirs.home
  globalThis.fetch = fakeLoom()
  if (options.loomYml !== undefined) writeFileSync(join(dirs.workspace, '.loom.yml'), options.loomYml)
  const host = mockHost({
    settings: options.graphMode ? { graphMode: options.graphMode } : {},
    results: {
      'workspace.readContext': { workspaceId: 'wt-1', branch: 'main', displayName: 'web', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'wt-1', kind: 'worktree', name: 'web', path: dirs.workspace, branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'statusBar.update': { ok: true }
    }
  })
  return { ...dirs, host }
}

/** Everything the worker could have leaked a credential into. */
function leaks(w: TestWorker, ...values: unknown[]): boolean {
  const text = JSON.stringify([w.logs, w.posts, w.host.data(), w.host.calls, values])
  return text.includes(FAKE_TOKEN) || text.includes(FAKE_REFRESH)
}

test('reports the account, graph and queue without the token', async () => {
  const { home, host } = setup({ loomYml: 'graph: acme\n' })
  addQueue(home, 'acme', 4, 1234)
  worker = await mountWorker(main, { host })
  const status = await worker.request('loom.status', { refresh: true })
  assert.equal(status.connection, 'connected')
  assert.equal(status.accountName, 'someone@example.com')
  assert.equal(status.graph, 'acme')
  assert.equal(status.workspace?.local, true)
  assert.deepEqual(status.graphs?.map((g) => g.slug), [null, 'acme', 'acme-research'])
  assert.equal(status.queue.events, 4)
  assert.equal(status.queue.lastUpload, 1234)
  const bar = host.callsOf('statusBar.update').at(-1) as { text: string; tone: string }
  assert.equal(bar.text, 'Loom: acme ✓')
  assert.ok(!leaks(worker, status), 'a credential reached a log, post, storage or host call')
  assert.deepEqual(worker.refusals, [])
})

test('shows a signed-out state and the login page', async () => {
  const { host } = setup({ connected: false })
  worker = await mountWorker(main, { host })
  const status = await worker.request('loom.status', {})
  assert.equal(status.connection, 'not_connected')
  assert.equal(status.loginUrl, 'https://withloom.ai/login')
  assert.equal(status.graphs, null)
  const bar = host.callsOf('statusBar.update').at(-1) as { text: string; tone: string }
  assert.equal(bar.text, 'Loom: personal ✗')
  assert.equal(bar.tone, 'danger')
})

test('env mode: a picked graph reaches the launch environment', async () => {
  const { host } = setup()
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  const picked = await worker.request('loom.pickGraph', { graph: 'acme-research' })
  assert.equal(picked.applied, 'env')
  assert.equal(picked.status.picked, 'acme-research')
  const decision = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude', workspaceId: 'wt-1', workspaceKind: 'worktree', command: 'claude', env: { KEEP: '1' }
  })
  assert.equal(decision.kind, 'continue')
  if (decision.kind === 'continue') assert.deepEqual(decision.event.env, { KEEP: '1', LOOM_MEMORY_GRAPH: 'acme-research' })
  // Another workspace, or none, launches unchanged.
  const other = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude', workspaceId: null, workspaceKind: null, command: 'claude', env: {}
  })
  if (other.kind === 'continue') assert.deepEqual(other.event.env, {})
  assert.deepEqual(worker.refusals, [])
})

test('refuses a graph that is not in the list', async () => {
  const { host } = setup()
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  const picked = await worker.request('loom.pickGraph', { graph: 'someone-else' })
  assert.equal(picked.applied, 'none')
  assert.equal(picked.status.picked, null)
})

test('loom-yml mode writes the workspace file and keeps its other lines', async () => {
  const { workspace, host } = setup({ graphMode: 'loom-yml', loomYml: '# team\ngraph: acme\nnotifications:\n  recall_errors: true\n' })
  worker = await mountWorker(main, { host })
  await worker.request('loom.status', { refresh: true })
  const picked = await worker.request('loom.pickGraph', { graph: null })
  assert.equal(picked.applied, 'loom-yml')
  assert.equal(readFileSync(join(workspace, '.loom.yml'), 'utf8'), '# team\ngraph: ""\nnotifications:\n  recall_errors: true\n')
  assert.equal(picked.status.graph, null)
  // The hook leaves launches alone in this mode: the file is what loom-memory reads.
  const decision = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude', workspaceId: 'wt-1', workspaceKind: 'worktree', command: 'claude', env: {}
  })
  if (decision.kind === 'continue') assert.deepEqual(decision.event.env, {})
})

test('does not touch files of a workspace on another host', async () => {
  const dirs = makeHome()
  process.env.LOOM_MEMORY_HOME = dirs.home
  globalThis.fetch = fakeLoom()
  const host = mockHost({
    settings: { graphMode: 'loom-yml' },
    results: {
      'workspace.readContext': { workspaceId: 'r-1', branch: 'main', displayName: 'remote', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'r-1', kind: 'worktree', name: 'remote', path: dirs.workspace, branch: 'main', hostId: 'runtime:bmax' }],
        truncated: false
      },
      'statusBar.update': { ok: true }
    }
  })
  worker = await mountWorker(main, { host })
  const status = await worker.request('loom.status', { refresh: true })
  assert.equal(status.workspace?.local, false)
  assert.equal(status.loomYml, null)
  const picked = await worker.request('loom.pickGraph', { graph: 'acme' })
  assert.equal(picked.applied, 'none')
})
