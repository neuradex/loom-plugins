import { assert, test } from 'orca/testing'
import { chmodSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { addStore, FAKE_REFRESH, FAKE_TOKEN, fakeLoom, makeHome, USER_ID, writeConfig, type Seen } from './fixtures/home.ts'
import {
  dataHome,
  fetchGraphs,
  GraphsError,
  readEnrollment,
  readQueue,
  resolveProject,
  safeText,
  validApiUrl,
  writeWorkspaceGraph
} from './loom.ts'

const leaks = (value: unknown) => {
  const text = JSON.stringify(value)
  return text.includes(FAKE_TOKEN) || text.includes(FAKE_REFRESH)
}

test('finds the data home the way loom-memory does', () => {
  assert.equal(dataHome({ LOOM_MEMORY_HOME: '/x/y' }), '/x/y')
  assert.match(dataHome({}), /\.loom[\\/]agent-memory$/)
})

test('the public enrollment never holds a credential', () => {
  const { home } = makeHome()
  const { enrollment, secret } = readEnrollment(home)
  assert.equal(enrollment.connection, 'connected')
  assert.equal(enrollment.userId, USER_ID)
  assert.equal(enrollment.apiOrigin, 'https://loom.test')
  assert.ok(!leaks(enrollment), 'the enrollment a panel may see carries a credential')
  assert.equal(secret?.token, FAKE_TOKEN)
  assert.ok(!JSON.stringify(secret).includes(FAKE_REFRESH), 'the refresh token is never read')
})

test('states: signed out, reconnect, broken, expired', () => {
  assert.equal(readEnrollment(makeHome({ connected: false }).home).enrollment.connection, 'not_connected')
  const { home } = makeHome()
  writeConfig(home, { token: 't', userId: USER_ID, oauth: { refreshToken: 'r', expiresAt: 1, needsReconnect: true } })
  assert.equal(readEnrollment(home).enrollment.connection, 'reconnect_needed')
  writeFileSync(join(home, 'config.json'), '{not json')
  assert.equal(readEnrollment(home).enrollment.connection, 'config_error')
  const expired = readEnrollment(makeHome({ expired: true }).home)
  assert.equal(expired.enrollment.connection, 'expired')
})

test('refuses the same API URLs loom-memory refuses, and then has no secret to send', () => {
  assert.equal(validApiUrl('https://api.neuradex.ai/'), 'https://api.neuradex.ai')
  assert.equal(validApiUrl('http://localhost:8080'), 'http://localhost:8080')
  assert.equal(validApiUrl('http://127.0.0.1:1'), 'http://127.0.0.1:1')
  for (const bad of ['http://loom.example', 'https://u:p@loom.test', 'https://loom.test/?k=1', 'https://loom.test/#x', 'ftp://loom.test', 'nope']) {
    assert.equal(validApiUrl(bad), null, bad)
  }
  const { home } = makeHome({ url: 'http://loom.example' })
  const { enrollment, secret } = readEnrollment(home)
  assert.equal(enrollment.connection, 'config_error')
  assert.equal(enrollment.apiOrigin, null)
  assert.equal(secret, null)
  writeConfig(home, { token: FAKE_TOKEN, oauth: { refreshToken: 'r', expiresAt: Date.now() + 60_000 } })
  assert.equal(readEnrollment(home).secret, null, 'OAuth without an account is refused, as validateConfig does')
})

test('sends the token only in the Authorization header, to the validated URL', async () => {
  const { home } = makeHome()
  const seen: Seen = { calls: [] }
  const result = await fetchGraphs(readEnrollment(home).secret!, fakeLoom(seen))
  assert.equal(seen.calls.length, 1)
  const call = seen.calls[0]!
  assert.equal(call.url, 'https://loom.test/mcp')
  assert.equal(call.headers.authorization, `Bearer ${FAKE_TOKEN}`)
  const { authorization: _auth, ...otherHeaders } = call.headers
  assert.ok(!leaks([call.url, otherHeaders, call.body]), 'the token is in the URL, another header or the body')
  assert.equal(result.accountName, 'someone@example.com')
  assert.deepEqual(result.graphs.map((g) => g.slug), [null, 'acme', 'acme-research', 'personal'])
})

test('a hostile answer cannot put the token or raw server text into the result', async () => {
  const { home } = makeHome()
  const secret = readEnrollment(home).secret!
  const echo = JSON.stringify({
    graphs: [
      { slug: null, kind: 'personal', name: FAKE_TOKEN },
      { slug: 'acme', kind: 'shared', label: `Bearer ${FAKE_TOKEN}`, name: 'eyJhbGciOi.eyJzdWIiOi' },
      { slug: 'BAD SLUG', kind: 'shared', label: 'x' }
    ]
  })
  const result = await fetchGraphs(secret, fakeLoom(undefined, { text: echo }))
  assert.ok(!leaks(result))
  assert.equal(result.accountName, null)
  assert.deepEqual(result.graphs, [
    { slug: null, label: 'Personal', isOrgDefault: false },
    { slug: 'acme', label: 'acme', isOrgDefault: false }
  ])
  const garbage = `not json, my token is ${FAKE_TOKEN} and secret server text`
  for (const answer of [{ text: garbage }, { response: () => new Response(garbage, { status: 200 }) }]) {
    await assert.rejects(fetchGraphs(secret, fakeLoom(undefined, answer)), (e: unknown) => {
      const message = String((e as Error).message)
      return e instanceof GraphsError && !leaks(message) && !message.includes('server text')
    })
  }
  const failing = (async () => {
    throw new Error(`boom ${FAKE_TOKEN}`)
  }) as unknown as typeof fetch
  await assert.rejects(fetchGraphs(secret, failing), (e: unknown) => !leaks(String((e as Error).message)))
})

test('a 401 or 403 reads as a refused sign-in', async () => {
  const { home } = makeHome()
  const secret = readEnrollment(home).secret!
  for (const status of [401, 403]) {
    await assert.rejects(
      fetchGraphs(secret, fakeLoom(undefined, { response: () => new Response('denied', { status }) })),
      (e: unknown) => e instanceof GraphsError && e.kind === 'rejected'
    )
  }
})

test('safeText drops credential-shaped and multi-line text', () => {
  const secret = { token: FAKE_TOKEN, url: 'https://loom.test', userId: null }
  assert.equal(safeText('someone@example.com', secret), 'someone@example.com')
  assert.equal(safeText(FAKE_TOKEN.slice(5, 40), secret), null)
  assert.equal(safeText('a\nb', secret), null)
  assert.equal(safeText('x'.repeat(201), secret), null)
  assert.equal(safeText('Bearer abc', secret), null)
})

test('counts only this account’s routed queues, and unknown as unknown', async () => {
  const { home } = makeHome()
  const secret = readEnrollment(home).secret!
  addStore(home, null, { events: 2, lastSuccess: 5000, routes: ['acme', null] })
  addStore(home, 'acme', { events: 3, lastSuccess: 1000 })
  addStore(home, 'never-routed', { events: 50 })
  addStore(home, null, { events: 40, dir: 'f'.repeat(64) }) // another account's directory
  assert.deepEqual(await readQueue(home, secret, null, 'acme'), { events: 3, allEvents: 5, lastUpload: 1000 })
  assert.deepEqual(await readQueue(home, secret, null, null), { events: 2, allEvents: 5, lastUpload: 5000 })
  assert.deepEqual(await readQueue(home, secret, null, undefined), { events: null, allEvents: 5, lastUpload: null })
  assert.deepEqual(await readQueue(home, null, null, 'acme'), { events: null, allEvents: null, lastUpload: null })
})

test('an unreadable queue is reported, not counted as zero', async () => {
  const { home } = makeHome()
  const secret = readEnrollment(home).secret!
  addStore(home, null, { events: 1, routes: ['acme'] })
  const dir = addStore(home, 'acme', { events: 3 })
  writeFileSync(join(dir, 'capture.sqlite'), 'not a database')
  const queue = await readQueue(home, secret, null, 'acme')
  assert.equal(queue.events, null)
  assert.equal(queue.allEvents, null)
  assert.ok(queue.error)
})

test('reads .loom.yml with YAML rules, as loom-memory does', () => {
  const { root, workspace } = makeHome()
  const file = join(root, '.loom.yml')
  const cases: [string, string | null, boolean][] = [
    ['graph: acme/backend\n', 'acme/backend', false],
    ['"graph": acme # team\n', 'acme', false],
    ['graph: # personal\n', null, false],
    ['graph: ""\n', null, false],
    ['graph: true\n', null, true],
    ['graph: [a\n', null, true],
    ['- a\n', null, true]
  ]
  for (const [source, graph, broken] of cases) {
    writeFileSync(file, source)
    const project = resolveProject(workspace)
    assert.equal(project.file, file, source)
    assert.equal(project.graph, graph, source)
    assert.equal(Boolean(project.error), broken, source)
  }
})

test('writes only <workspace>/.loom.yml, quoted and with its comments', async () => {
  const { root, home, workspace } = makeHome()
  const parent = join(root, '.loom.yml')
  writeFileSync(parent, '# shared\ngraph: acme\n')
  const file = await writeWorkspaceGraph(home, workspace, 'acme-research')
  assert.equal(file, join(workspace, '.loom.yml'))
  assert.equal(readFileSync(parent, 'utf8'), '# shared\ngraph: acme\n', 'an ancestor .loom.yml was changed')
  assert.equal(resolveProject(workspace).graph, 'acme-research')

  writeFileSync(file, '# team\n"graph": acme # the team graph\nnotifications:\n  recall_errors: true\n')
  await writeWorkspaceGraph(home, workspace, null)
  assert.equal(
    readFileSync(file, 'utf8'),
    '# team\n"graph": "" # the team graph\nnotifications:\n  recall_errors: true\n',
    'comments, the quoted key and other settings must stay, with no second graph key'
  )
  assert.equal(resolveProject(workspace).graph, null)
  assert.equal(resolveProject(workspace).error, undefined)
})

test('refuses a symlink, a broken file or a bad slug, leaving the file as it was', async () => {
  const { root, home, workspace } = makeHome()
  const target = join(root, 'elsewhere.yml')
  writeFileSync(target, 'graph: acme\n')
  const link = join(workspace, '.loom.yml')
  symlinkSync(target, link)
  await assert.rejects(writeWorkspaceGraph(home, workspace, 'acme-research'), /symlink/)
  assert.ok(lstatSync(link).isSymbolicLink())
  assert.equal(readFileSync(target, 'utf8'), 'graph: acme\n')

  const other = join(root, 'w2')
  mkdirSync(other)
  writeFileSync(join(other, '.loom.yml'), 'graph: [broken\n')
  await assert.rejects(writeWorkspaceGraph(home, other, 'acme'), /Repair/)
  assert.equal(readFileSync(join(other, '.loom.yml'), 'utf8'), 'graph: [broken\n')
  await assert.rejects(writeWorkspaceGraph(home, other, 'Not A Slug'), /slug/)
})

test('waits for loom-memory’s capture.lock and gives up without writing', async () => {
  const { home, workspace } = makeHome()
  const lock = join(home, 'capture.lock')
  mkdirSync(lock)
  writeFileSync(join(lock, 'pid'), String(process.pid)) // a live owner
  await assert.rejects(writeWorkspaceGraph(home, workspace, 'acme'), /busy/)
  assert.throws(() => lstatSync(join(workspace, '.loom.yml')))

  writeFileSync(join(lock, 'pid'), '999999999') // a dead owner is evicted, as loom-memory does
  await writeWorkspaceGraph(home, workspace, 'acme')
  assert.equal(resolveProject(workspace).graph, 'acme')
  assert.throws(() => lstatSync(lock)) // the lock was released
  chmodSync(join(workspace, '.loom.yml'), 0o600)
  await writeWorkspaceGraph(home, workspace, 'acme-research')
  assert.equal(lstatSync(join(workspace, '.loom.yml')).mode & 0o777, 0o600, 'the file mode was not kept')
})
