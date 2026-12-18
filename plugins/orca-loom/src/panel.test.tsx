import type { PluginRequests } from 'orca'
import { afterEach, assert, hostError, mockHost, mount, mountWorker, test, type TestPanel, type TestWorker } from 'orca/testing'
import { realpathSync } from 'node:fs'
import { fakeLoom, makeHome } from './fixtures/home.ts'
import { EXPIRED, REMOTE, SIGNED_IN, SIGNED_OUT } from './fixtures/status.ts'
import * as panel from './panel.tsx'
import { CONFIG_HELP, OTHER_COMPUTER_NOTE, PERSONAL, REJECTED_HELP } from './panel.tsx'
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

const LINK = 'http://127.0.0.1:47123/login/FAKE-LOGIN-KEY-0123456789abcdefghijklmnop'
/** A worker stand-in for sign-in: posts a fresh key to the panel when asked for one, and answers
 * loom.loginLink with `answer` only for the key it posted last. */
type LinkAnswer = PluginRequests['loom.loginLink']['output']
function signInHost(status: () => LoomStatus, answer: () => LinkAnswer, asked: string[] = [], results?: Record<string, unknown>) {
  let key = 0
  const host = mockHost({
    results,
    requests: {
      'loom.status': status,
      'loom.loginKey': () => {
        asked.push('key')
        key++
        return { ok: true }
      },
      'loom.loginLink': (input: { key: string }): LinkAnswer => {
        asked.push(`link:${input?.key}`)
        return input?.key === `key-${key}` ? answer() : { kind: 'error', message: 'Press Log in again.' }
      }
    }
  })
  /** As the worker does: posts the key it made last to the panel. */
  const deliver = async () => view!.post('loom.loginKey', { key: `key-${key}` })
  return Object.assign(host, { deliver })
}

test('signed out: Log in opens loom-memory’s login link, only on a press, with the key the worker posted, and never draws it', async () => {
  const asked: string[] = []
  const host = signInHost(() => SIGNED_OUT, () => ({ kind: 'link', url: LINK }), asked)
  view = await mount(panel, { host })
  await view.settled()
  await host.deliver()
  assert.ok(shows(view, 'Not signed in'))
  assert.ok(shows(view, OTHER_COMPUTER_NOTE))
  // Nothing asks for the link before the press.
  assert.ok(!asked.some((a) => a.startsWith('link')), JSON.stringify(asked))
  assert.equal(host.callsOf('shell.openExternal').length, 0)
  await view.press({ role: 'button', text: 'Log in' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: LINK }])
  assert.ok(asked.includes('link:key-1'), JSON.stringify(asked))
  assert.ok(shows(view, 'Finish signing in in the browser. This panel shows Signed in by itself when it is done.'))
  assert.ok(shows(view, OTHER_COMPUTER_NOTE))
  assert.ok(!JSON.stringify(view.tree()).includes('FAKE-LOGIN-KEY'), 'the login link was drawn')
  assert.ok(!JSON.stringify(view.persisted).includes('key-1'), 'the press key was persisted')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  // A second press uses a new key.
  await host.deliver()
  await view.press({ role: 'button', text: 'Log in' })
  assert.equal(host.callsOf('shell.openExternal').length, 2)
})

test('Log in says why when loom-memory cannot sign in, and opens nothing', async () => {
  const message = 'This loom-memory cannot sign in from Orca. Update the loom-memory plugin to 0.4.6 or later.'
  const host = signInHost(() => SIGNED_OUT, () => ({ kind: 'error', message }))
  view = await mount(panel, { host })
  await view.settled()
  await host.deliver()
  await view.press({ role: 'button', text: 'Log in' })
  assert.equal(host.callsOf('shell.openExternal').length, 0)
  assert.ok(shows(view, message))
})

test('when the browser could not be opened in time, Log in asks for another press', async () => {
  const host = signInHost(() => SIGNED_OUT, () => ({ kind: 'link', url: LINK }), [], {
    'shell.openExternal': () => {
      throw hostError('not_permitted', 'Needs a click or key press')
    }
  })
  view = await mount(panel, { host })
  await view.settled()
  await host.deliver()
  await view.press({ role: 'button', text: 'Log in' })
  assert.ok(shows(view, 'The sign-in is ready. Press Log in again to open it.'))
})

test('Log in when loom-memory turns out to be signed in already reads the status again', async () => {
  let reads = 0
  const host = signInHost(() => (reads++ === 0 ? SIGNED_OUT : SIGNED_IN), () => ({ kind: 'connected' }))
  view = await mount(panel, { host })
  await view.settled()
  await host.deliver()
  await view.press({ role: 'button', text: 'Log in' })
  assert.equal(host.callsOf('shell.openExternal').length, 0)
  assert.ok(shows(view, 'Signed in'))
})

test('a development loom-memory (LOOM_MEMORY_CLI) is labelled next to Log in', async () => {
  const host = signInHost(() => ({ ...SIGNED_OUT, devCli: true }), () => ({ kind: 'link', url: LINK }))
  view = await mount(panel, { host })
  assert.ok(JSON.stringify(view.tree()).includes('LOOM_MEMORY_CLI'))
  view = await mount(panel, { host: signInHost(() => SIGNED_OUT, () => ({ kind: 'link', url: LINK })) })
  assert.ok(!JSON.stringify(view.tree()).includes('LOOM_MEMORY_CLI'))
})

test('a sign-in Loom refused offers no Log in that could not work, and says what repairs it', async () => {
  const host = signInHost(() => ({ ...SIGNED_IN, connection: 'rejected', graphs: null }), () => ({ kind: 'link', url: LINK }))
  view = await mount(panel, { host })
  await view.settled()
  assert.equal(view.find({ role: 'button', text: 'Log in' }), null)
  assert.ok(shows(view, REJECTED_HELP))
})

test('an unreadable config.json offers no Log in, and says what repairs it', async () => {
  const host = signInHost(() => ({ ...SIGNED_OUT, connection: 'config_error' }), () => ({ kind: 'link', url: LINK }))
  view = await mount(panel, { host })
  await view.settled()
  assert.equal(view.find({ role: 'button', text: 'Log in' }), null)
  assert.ok(shows(view, CONFIG_HELP))
})

test('a sign-in loom-memory marked for renewal offers Log in, which opens the link', async () => {
  const host = signInHost(() => ({ ...SIGNED_IN, connection: 'reconnect_needed', graphs: null }), () => ({ kind: 'link', url: LINK }))
  view = await mount(panel, { host })
  await view.settled()
  await host.deliver()
  await view.press({ role: 'button', text: 'Log in' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: LINK }])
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
