import { afterEach, assert, mockHost, mount, mountWorker, test, type TestPanel, type TestWorker } from 'orca/testing'
import { realpathSync } from 'node:fs'
import { fakeLoom, makeHome } from './fixtures/home.ts'
import { EXPIRED, REMOTE, SIGNED_IN, SIGNED_OUT } from './fixtures/status.ts'
import * as panel from './panel.tsx'
import { PERSONAL } from './panel.tsx'
import * as main from './worker.ts'

let view: TestPanel | undefined
let worker: TestWorker | undefined
const realFetch = globalThis.fetch
afterEach(async () => {
  await view?.unmount()
  await worker?.deactivate()
  view = undefined
  worker = undefined
  globalThis.fetch = realFetch
  delete process.env.LOOM_MEMORY_HOME
})

/** Whether `text` is drawn anywhere, KeyValue values and Callout titles included. */
const shows = (v: TestPanel, text: string) => JSON.stringify(v.tree()).includes(JSON.stringify(text))

test('signed out: Log in opens loom-memory’s login link, only on a press, and never draws it', async () => {
  const asked: string[] = []
  const link = 'http://127.0.0.1:47123/login/FAKE-LOGIN-KEY-0123456789abcdefghijklmnop'
  const host = mockHost({
    requests: {
      'loom.status': () => SIGNED_OUT,
      'loom.prepareLogin': () => (asked.push('prepare'), { kind: 'ready' }),
      'loom.loginLink': () => (asked.push('link'), { kind: 'link', url: link })
    }
  })
  view = await mount(panel, { host })
  assert.ok(shows(view, 'Not signed in'))
  // The listener is started ahead of the press; nothing is opened yet.
  assert.deepEqual(asked, ['prepare'])
  assert.equal(host.callsOf('shell.openExternal').length, 0)
  await view.press({ role: 'button', text: 'Log in' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: link }])
  assert.ok(shows(view, 'Finish signing in in the browser. This panel shows Signed in by itself when it is done.'))
  assert.ok(!JSON.stringify(view.tree()).includes('FAKE-LOGIN-KEY'), 'the login link was drawn')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('Log in says why when loom-memory cannot sign in, and opens nothing', async () => {
  const message = 'This loom-memory cannot sign in from Orca. Update the loom-memory plugin to 0.4.6 or later.'
  const host = mockHost({
    requests: {
      'loom.status': () => SIGNED_OUT,
      'loom.prepareLogin': () => ({ kind: 'ready' }),
      'loom.loginLink': () => ({ kind: 'error', message })
    }
  })
  view = await mount(panel, { host })
  await view.press({ role: 'button', text: 'Log in' })
  assert.equal(host.callsOf('shell.openExternal').length, 0)
  assert.ok(shows(view, message))
})

test('Log in when loom-memory turns out to be signed in already reads the status again', async () => {
  let reads = 0
  const host = mockHost({
    requests: {
      'loom.status': () => (reads++ === 0 ? SIGNED_OUT : SIGNED_IN),
      'loom.prepareLogin': () => ({ kind: 'connected' }),
      'loom.loginLink': () => ({ kind: 'connected' })
    }
  })
  view = await mount(panel, { host })
  await view.press({ role: 'button', text: 'Log in' })
  assert.equal(host.callsOf('shell.openExternal').length, 0)
  assert.ok(shows(view, 'Signed in'))
})

test('expired: says so even though graphs were listed before, and offers no login', async () => {
  const host = mockHost({ requests: { 'loom.status': () => EXPIRED } })
  view = await mount(panel, { host })
  assert.ok(shows(view, 'Access token expired'))
  assert.ok(shows(view, EXPIRED.graphsError!))
  assert.equal(view.find({ role: 'button', text: 'Log in' }), null)
})

test('remote workspace: the destination is unknown, not the desktop’s graph', async () => {
  view = await mount(panel, { host: mockHost({ requests: { 'loom.status': () => REMOTE } }) })
  assert.ok(shows(view, 'unknown'))
  assert.ok(shows(view, 'not readable from here'))
})

test('an any-graph upload time with an unread store shows unknown, not the time', async () => {
  const at = 1_234_567_890_123
  const partial: LoomStatus = { ...SIGNED_IN, queue: { events: null, allEvents: null, lastUpload: at, lastUploadAny: at, error: 'x' } }
  view = await mount(panel, { host: mockHost({ requests: { 'loom.status': () => partial } }) })
  assert.ok(!JSON.stringify(view.tree()).includes(String(at)), 'an upload time was shown although a store was not read')
  assert.ok(shows(view, 'unknown'))
})

test('picks personal memory and a slug named "personal" as different things', async () => {
  const sent: unknown[] = []
  const host = mockHost({
    requests: {
      'loom.status': () => SIGNED_IN,
      'loom.pickGraph': (input) => {
        sent.push(input)
        return { applied: 'env', message: 'ok', status: SIGNED_IN }
      }
    }
  })
  view = await mount(panel, { host })
  assert.ok(shows(view, 'someone@example.com'))
  assert.equal(view.valueOf({ label: 'Graph' }), 'acme')
  await view.select({ label: 'Graph' }, PERSONAL)
  await view.press({ role: 'button', text: 'Use for this workspace' })
  await view.select({ label: 'Graph' }, 'personal')
  await view.press({ role: 'button', text: 'Use for this workspace' })
  assert.deepEqual(sent, [
    { workspaceId: 'wt-1', graph: null, clear: false },
    { workspaceId: 'wt-1', graph: 'personal', clear: false }
  ])
})

test('a draft choice does not follow the panel into another workspace', async () => {
  const sent: unknown[] = []
  const host = mockHost({
    requests: {
      'loom.status': () => SIGNED_IN,
      'loom.pickGraph': (input) => {
        sent.push(input)
        return { applied: 'env', message: 'ok', status: SIGNED_IN }
      }
    }
  })
  view = await mount(panel, { host })
  await view.select({ label: 'Graph' }, 'personal')
  await view.post('loom.status', { ...SIGNED_IN, seq: 10, workspace: { ...SIGNED_IN.workspace!, id: 'wt-2', name: 'api' } })
  assert.equal(view.valueOf({ label: 'Graph' }), 'acme')
  await view.press({ role: 'button', text: 'Use for this workspace' })
  assert.deepEqual(sent, [{ workspaceId: 'wt-2', graph: 'acme', clear: false }])
})

test('an older status arriving late does not replace a newer one', async () => {
  view = await mount(panel, { host: mockHost({ requests: { 'loom.status': () => SIGNED_IN } }) })
  await view.post('loom.status', { ...SIGNED_OUT, seq: 1 })
  assert.ok(shows(view, 'someone@example.com'))
})

test('against the real worker: signed in, picks a graph, the launch gets it', async () => {
  const { home, workspace } = makeHome()
  process.env.LOOM_MEMORY_HOME = home
  globalThis.fetch = fakeLoom()
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'wt-1', branch: 'main', displayName: 'web', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'wt-1', kind: 'worktree', name: 'web', path: workspace, branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'statusBar.update': { ok: true }
    }
  })
  worker = await mountWorker(main, { host })
  view = await mount(panel, { host })
  assert.ok(shows(view, 'someone@example.com'), 'the panel did not get the worker’s status')
  await view.select({ label: 'Graph' }, 'acme')
  await view.press({ role: 'button', text: 'Use for this workspace' })
  const decision = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude', workspaceId: 'wt-1', workspaceKind: 'worktree', command: 'claude', env: {}
  })
  assert.equal(decision.kind, 'continue')
  if (decision.kind === 'continue') assert.deepEqual(decision.event.env, { LOOM_MEMORY_GRAPH: 'acme', LOOM_MEMORY_GRAPH_ROOT: realpathSync(workspace) })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})
