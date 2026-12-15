import { assert, test } from 'orca/testing'
import { spawnSync } from 'node:child_process'
import { chmodSync, writeFileSync } from 'node:fs'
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
  validApiUrl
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
  const secret = { token: FAKE_TOKEN, url: 'https://loom.test', userId: null, graph: null }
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
  assert.deepEqual(await readQueue(home, secret, null, 'acme'), { events: 3, allEvents: 5, lastUpload: 1000, lastUploadAny: 5000 })
  assert.deepEqual(await readQueue(home, secret, null, null), { events: 2, allEvents: 5, lastUpload: 5000, lastUploadAny: 5000 })
  assert.deepEqual(await readQueue(home, secret, null, undefined), { events: null, allEvents: 5, lastUpload: null, lastUploadAny: 5000 })
  assert.deepEqual(await readQueue(home, null, null, 'acme'), { events: null, allEvents: null, lastUpload: null, lastUploadAny: null })
})

test('reads the workspace graph’s own store even before the ledger names it', async () => {
  const { home } = makeHome()
  const secret = readEnrollment(home).secret!
  addStore(home, null, { events: 1, lastSuccess: 2000 })
  addStore(home, 'fresh', { events: 3, lastSuccess: 9000 })
  // Not counted in allEvents (Routing.all() does not drain it), but its own count and upload show.
  assert.deepEqual(await readQueue(home, secret, null, 'fresh'), { events: 3, allEvents: 1, lastUpload: 9000, lastUploadAny: 2000 })
})

test('the any-graph upload time is the same whichever workspace is asked about', async () => {
  const { home } = makeHome()
  const secret = readEnrollment(home).secret!
  addStore(home, null, { events: 1, lastSuccess: 2000, routes: ['acme'] })
  addStore(home, 'acme', { lastSuccess: 3000 })
  addStore(home, 'fresh', { lastSuccess: 9000 })
  const times = await Promise.all([undefined, null, 'acme', 'fresh', 'other'].map(async (g) => (await readQueue(home, secret, null, g)).lastUploadAny))
  assert.deepEqual(times, [3000, 3000, 3000, 3000, 3000])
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

test('one unreadable store makes the any-graph upload time unknown, not an older time', async () => {
  const { home } = makeHome()
  const secret = readEnrollment(home).secret!
  addStore(home, null, { events: 1, lastSuccess: 5000, routes: ['acme'] })
  const dir = addStore(home, 'acme', { lastSuccess: 9000 })
  writeFileSync(join(dir, 'capture.sqlite'), 'not a database')
  for (const graph of [undefined, null, 'acme']) {
    const queue = await readQueue(home, secret, null, graph)
    assert.equal(queue.lastUploadAny, null)
    assert.equal(queue.allEvents, null)
  }
})

test('a refused config never puts the token in the public userId or graph', () => {
  const { home } = makeHome()
  writeConfig(home, { token: FAKE_TOKEN, userId: FAKE_TOKEN, graph: FAKE_TOKEN, url: 'https://loom.test' })
  const { enrollment, secret } = readEnrollment(home)
  assert.equal(enrollment.connection, 'config_error')
  assert.equal(secret, null)
  assert.equal(enrollment.userId, null)
  assert.equal(enrollment.graph, null)
  assert.ok(!leaks(enrollment))
  // A refused config with a real account id still names it; the graph waits for a valid config.
  writeConfig(home, { token: FAKE_TOKEN, userId: USER_ID, graph: 'acme', extra: true })
  assert.equal(readEnrollment(home).enrollment.userId, USER_ID)
  assert.equal(readEnrollment(home).enrollment.graph, null)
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

// --- Round 2 of the review: each test below failed before its fix. ---

test('a graph slug that reflects a legacy bearer is dropped (codex 2.1)', async () => {
  const { home } = makeHome({ connected: false })
  const token = 'legacy-bearer-0123456789abcdef'
  writeConfig(home, { token, url: 'https://loom.test' })
  const { secret } = readEnrollment(home)
  assert.ok(secret)
  const text = JSON.stringify({ graphs: [
    { slug: token, kind: 'shared', name: 'x' },
    { slug: `acme/${token}`, kind: 'shared' },
    { slug: 'legacy-bearer-0123', kind: 'shared' },
    { slug: 'acme', kind: 'shared', name: 'Acme' }
  ] })
  const result = await fetchGraphs(secret!, fakeLoom({ calls: [] }, { text }))
  assert.deepEqual(result.graphs.map((g) => g.slug), ['acme'])
  assert.ok(!JSON.stringify(result).includes(token))
})

test('only configs loom-memory accepts count as signed in (codex 2.7)', () => {
  const good = { token: FAKE_TOKEN, userId: USER_ID, oauth: { refreshToken: FAKE_REFRESH, expiresAt: Date.now() + 60_000 }, url: 'https://loom.test' }
  const bad: Record<string, unknown>[] = [
    { ...good, userId: 'not-a-uuid' },
    { ...good, oauth: { expiresAt: 1 } },
    { ...good, oauth: { ...good.oauth, extra: true } },
    { ...good, surprise: 1 },
    { ...good, batchEvents: 0 },
    { ...good, graph: '' }
  ]
  for (const config of bad) {
    const { home } = makeHome({ connected: false })
    writeConfig(home, config)
    const { enrollment, secret } = readEnrollment(home)
    assert.equal(secret, null, JSON.stringify(config))
    assert.equal(enrollment.connection, 'config_error')
  }
})

test('a .loom.yml that is a FIFO is reported, never opened (codex 2.7)', () => {
  const { workspace } = makeHome()
  const made = spawnSync('mkfifo', [join(workspace, '.loom.yml')])
  if (made.status !== 0) return // no mkfifo here
  const script = `import { resolveProject } from ${JSON.stringify(new URL('./loom.ts', import.meta.url).href)}
console.log(JSON.stringify(resolveProject(${JSON.stringify(workspace)})))`
  const run = spawnSync(process.execPath, [...process.execArgv, '--input-type=module', '-e', script], { timeout: 5000, encoding: 'utf8' })
  assert.equal(run.signal, null, 'reading the FIFO blocked')
  assert.ok(JSON.parse(run.stdout).error)
})

test('an unreadable accounts folder is an error, not an empty queue (codex 2.9)', async () => {
  if (process.getuid?.() === 0) return // root reads it anyway
  const { home } = makeHome()
  addStore(home, null, { events: 2 })
  const { secret } = readEnrollment(home)
  chmodSync(join(home, 'accounts'), 0o000)
  try {
    const queue = await readQueue(home, secret, null, null)
    assert.equal(queue.events, null)
    assert.ok(queue.error)
  } finally {
    chmodSync(join(home, 'accounts'), 0o700)
  }
})

// --- Review of 535f220 ---

test('a refused config shows no userId that is the token in another case, and no origin that holds it', () => {
  const { home } = makeHome()
  const uuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  writeConfig(home, { token: uuid.toUpperCase(), userId: uuid, unknownKey: true })
  assert.equal(readEnrollment(home).enrollment.connection, 'config_error')
  assert.equal(readEnrollment(home).enrollment.userId, null)
  const token = 'Hostile-Token-0123abcd'
  writeConfig(home, { token, userId: USER_ID, url: `https://${token}.example.com`, unknownKey: true })
  const { enrollment } = readEnrollment(home)
  assert.equal(enrollment.apiOrigin, null)
  assert.ok(!JSON.stringify(enrollment).toLowerCase().includes(token.toLowerCase()))
})

test('an accepted config never shows a graph that is the token in any case, a slice of it, or the refresh token', () => {
  const { home } = makeHome()
  const bearer = 'legacy-bearer-0123456789abcdef'
  const cases: [string, string][] = [
    [FAKE_TOKEN, FAKE_TOKEN.toUpperCase()],
    [bearer, 'legacy-bearer-0123'],
    [FAKE_TOKEN, FAKE_REFRESH]
  ]
  for (const [token, graph] of cases) {
    writeConfig(home, { token, userId: USER_ID, oauth: { refreshToken: FAKE_REFRESH, expiresAt: Date.now() + 60_000 }, url: 'https://loom.test', graph })
    const { enrollment, secret } = readEnrollment(home)
    assert.equal(enrollment.connection, 'connected')
    assert.equal(enrollment.graph, null, `graph ${graph} was shown`)
    assert.equal(secret?.graph, graph, 'routing must use the real graph')
  }
})

// --- Review of 3e2f6d3 ---

test('an 8-character slice of the token embedded in other text is hidden everywhere', async () => {
  const { home } = makeHome()
  const slice = FAKE_TOKEN.slice(3, 11).toLowerCase()
  const good = { token: FAKE_TOKEN, userId: USER_ID, oauth: { refreshToken: FAKE_REFRESH, expiresAt: Date.now() + 60_000 } }
  writeConfig(home, { ...good, url: `https://x${slice}y.example.com`, graph: `team-${slice}-x` })
  const accepted = readEnrollment(home)
  assert.equal(accepted.enrollment.connection, 'connected')
  assert.equal(accepted.enrollment.apiOrigin, null)
  assert.equal(accepted.enrollment.graph, null)
  writeConfig(home, { ...good, url: `https://x${slice}y.example.com`, unknownKey: true })
  assert.equal(readEnrollment(home).enrollment.apiOrigin, null)
  const listed = await fetchGraphs(
    accepted.secret!,
    fakeLoom(undefined, {
      text: JSON.stringify({
        graphs: [
          { kind: 'shared', slug: `a-${slice}`, label: 'fine' },
          { kind: 'shared', slug: 'acme', label: `Team ${slice} label` }
        ]
      })
    }),
    accepted.credentials
  )
  assert.deepEqual(listed.graphs, [{ slug: 'acme', label: 'acme', isOrgDefault: false }])
})
