// The panel against a stand-in worker: what each plugin.request answers.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import { SIGNED_IN, SIGNED_OUT } from './fixtures/status.ts'
import * as panel from './panel.tsx'

let view: TestPanel | undefined
/** Whether `text` is drawn anywhere, KeyValue values and Callout titles included. */
const shows = (v: TestPanel, text: string) => JSON.stringify(v.tree()).includes(JSON.stringify(text))
afterEach(async () => {
  await view?.unmount()
  view = undefined
})

test('signed out: offers the login page, opened only by a press', async () => {
  const host = mockHost({ requests: { 'loom.status': () => SIGNED_OUT } })
  view = await mount(panel, { host })
  assert.ok(shows(view, 'Not signed in'))
  assert.equal(host.callsOf('shell.openExternal').length, 0)
  await view.press({ role: 'button', text: 'Log in' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: 'https://withloom.ai/login' }])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('signed in: shows the account and graph, and picks another', async () => {
  let picked: { graph: string | null } | undefined
  const host = mockHost({
    requests: {
      'loom.status': () => SIGNED_IN,
      'loom.pickGraph': (input) => {
        picked = input
        return { applied: 'env', message: 'New agents start with LOOM_MEMORY_GRAPH=acme-research.', status: { ...SIGNED_IN, picked: 'acme-research' } }
      }
    }
  })
  view = await mount(panel, { host })
  assert.ok(shows(view, 'someone@example.com'))
  assert.equal(view.valueOf({ label: 'Graph' }), 'acme')
  assert.equal(view.find({ role: 'button', text: 'Log in' }), null)
  await view.select({ label: 'Graph' }, 'acme-research')
  await view.press({ role: 'button', text: 'Use for this workspace' })
  assert.deepEqual(picked, { graph: 'acme-research', clear: false })
  assert.ok(shows(view, 'New agents start with LOOM_MEMORY_GRAPH=acme-research.'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('a worker post updates the panel', async () => {
  const host = mockHost({ requests: { 'loom.status': () => SIGNED_OUT } })
  view = await mount(panel, { host })
  await view.post('loom.status', SIGNED_IN)
  assert.ok(shows(view, 'someone@example.com'))
})
