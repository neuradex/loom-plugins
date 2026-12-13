import { assert, test } from 'orca/testing'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { addQueue, FAKE_REFRESH, FAKE_TOKEN, fakeLoom, makeHome, USER_ID } from './fixtures/home.ts'
import { dataHome, fetchGraphs, readEnrollment, readGraphLine, readQueue, resolveProject, writeGraphLine } from './loom.ts'

test('finds the data home the way loom-memory does', () => {
  assert.equal(dataHome({ LOOM_MEMORY_HOME: '/x/y' }), '/x/y')
  assert.match(dataHome({}), /\.loom[\\/]agent-memory$/)
})

test('reads the enrollment without handing out its secrets', () => {
  const { home } = makeHome()
  const e = readEnrollment(home)
  assert.equal(e.connection, 'connected')
  assert.equal(e.userId, USER_ID)
  assert.equal(e.url, 'https://loom.test')
  const { token: _token, ...shown } = e
  assert.ok(!JSON.stringify(shown).includes(FAKE_TOKEN))
  assert.ok(!JSON.stringify(e).includes(FAKE_REFRESH))
  assert.equal(readEnrollment(makeHome({ connected: false }).home).connection, 'not_connected')
})

test('reads a reconnect request and a broken config', () => {
  const { home } = makeHome()
  writeFileSync(join(home, 'config.json'), JSON.stringify({ token: 't', userId: USER_ID, oauth: { refreshToken: 'r', expiresAt: 1, needsReconnect: true } }))
  assert.equal(readEnrollment(home).connection, 'reconnect_needed')
  writeFileSync(join(home, 'config.json'), '{not json')
  assert.equal(readEnrollment(home).connection, 'config_error')
})

test('counts the queue of the workspace graph and of every graph', async () => {
  const { home } = makeHome()
  addQueue(home, 'acme', 3, 1000)
  addQueue(home, null, 2, 5000)
  const e = readEnrollment(home)
  assert.deepEqual(await readQueue(home, e, 'acme'), { events: 3, allEvents: 5, lastUpload: 1000, anyLastUpload: 5000 })
  assert.deepEqual(await readQueue(home, e, null), { events: 2, allEvents: 5, lastUpload: 5000, anyLastUpload: 5000 })
  assert.equal((await readQueue(home, e, 'other')).events, 0)
})

test('reads the graph line as loom-memory and Loom CLI write it', () => {
  assert.equal(readGraphLine('graph: acme/backend\n'), 'acme/backend')
  assert.equal(readGraphLine('# c\ngraph: "acme" # team\nnotifications:\n  recall_errors: true\n'), 'acme')
  assert.equal(readGraphLine('graph: ""\n'), null)
  assert.equal(readGraphLine('graph:\n'), null)
  assert.equal(readGraphLine('notifications:\n  graph: nested\n'), null)
})

test('finds the nearest .loom.yml and writes only its graph line', () => {
  const { root, workspace } = makeHome()
  assert.deepEqual(resolveProject(workspace), { file: null, graph: null })
  const parent = join(root, '.loom.yml')
  writeFileSync(parent, '# shared\ngraph: acme\nnotifications:\n  recall_errors: true\n')
  assert.deepEqual(resolveProject(workspace), { file: parent, graph: 'acme' })
  writeGraphLine(parent, 'acme-research')
  assert.equal(readFileSync(parent, 'utf8'), '# shared\ngraph: acme-research\nnotifications:\n  recall_errors: true\n')
  writeGraphLine(parent, null)
  assert.equal(resolveProject(workspace).graph, null)
  const fresh = join(workspace, '.loom.yml')
  writeGraphLine(fresh, 'acme')
  assert.equal(readFileSync(fresh, 'utf8'), 'graph: acme\n')
  assert.throws(() => writeGraphLine(fresh, 'Not A Slug'))
})

test('lists graphs with the token only in the request header', async () => {
  const { home } = makeHome()
  const seen = { auth: [] as string[] }
  const result = await fetchGraphs(readEnrollment(home), fakeLoom(seen))
  assert.deepEqual(seen.auth, [`Bearer ${FAKE_TOKEN}`])
  assert.equal(result.accountName, 'someone@example.com')
  assert.deepEqual(result.graphs.map((g) => g.slug), [null, 'acme', 'acme-research'])
  assert.ok(!JSON.stringify(result).includes(FAKE_TOKEN))
})

test('does not use or refresh an expired token', async () => {
  const { home } = makeHome({ expired: true })
  const seen = { auth: [] as string[] }
  await assert.rejects(fetchGraphs(readEnrollment(home), fakeLoom(seen)), /expired/)
  assert.deepEqual(seen.auth, [])
})

test('keeps the token out of a failure message', async () => {
  const { home } = makeHome()
  const failing = (async () => {
    throw new Error(`boom ${FAKE_TOKEN}`)
  }) as unknown as typeof fetch
  await assert.rejects(fetchGraphs(readEnrollment(home), failing), (e: unknown) => !String((e as Error).message).includes(FAKE_TOKEN))
})
