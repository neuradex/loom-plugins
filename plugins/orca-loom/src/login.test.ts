import { assert, test } from 'orca/testing'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { alive, fakeCli, fakeKey, fakeListener, printsLink } from './fixtures/home.ts'
import { BAD_API_URL, findLoomMemoryCli, liveLink, MANY_INSTALLS, NO_LINK, OLD_CLI, realHome, runLogin } from './login.ts'

const LINK = `http://127.0.0.1:47123/login/${fakeKey()}`
const OTHER = `http://127.0.0.1:47124/login/${fakeKey('B')}`
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/** `promise`, or a failure after `ms`: a command that is never stopped fails the test, not hangs it. */
const within = <T>(promise: Promise<T>, ms = 5000) =>
  Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms).unref())])
/** Ends what a failed test left running, so the test fails instead of hanging. */
function reap(runs: { pid: number }[]): void {
  for (const { pid } of runs) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
}
async function gone(pid: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (!alive(pid)) return true
    await sleep(50)
  }
  return !alive(pid)
}

type Install = { key?: string; version: string; scope?: string; installPath?: string; withCli?: boolean }
/** A Claude Code config folder: installed_plugins.json, settings.json's enabledPlugins, and the
 * plugin cache. */
function claudeConfig(installs: Install[], enabled: Record<string, boolean> = { 'loom-memory@loom-plugins': true }) {
  const config = mkdtempSync(join(tmpdir(), 'loom-orca-claude-'))
  const plugins: Record<string, unknown[]> = {}
  for (const install of installs) {
    const key = install.key ?? 'loom-memory@loom-plugins'
    const installPath = install.installPath ?? join(config, 'plugins', 'cache', key.split('@')[1]!, 'loom-memory', install.version)
    mkdirSync(join(installPath, 'dist'), { recursive: true })
    if (install.withCli !== false) writeFileSync(join(installPath, 'dist', 'cli.js'), '')
    ;(plugins[key] ??= []).push({ scope: install.scope ?? 'user', installPath, version: install.version })
  }
  mkdirSync(join(config, 'plugins', 'cache'), { recursive: true })
  writeFileSync(join(config, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }))
  writeFileSync(join(config, 'settings.json'), JSON.stringify({ enabledPlugins: enabled }))
  return config
}
const cacheCli = (config: string, marketplace: string, version: string) =>
  realpathSync(join(config, 'plugins', 'cache', marketplace, 'loom-memory', version, 'dist', 'cli.js'))

test('finds the loom-memory Claude Code has enabled, inside its plugin cache', () => {
  const config = claudeConfig([{ version: '0.4.6' }, { key: 'loom-memory@elsewhere', version: '9.9.9' }])
  assert.deepEqual(findLoomMemoryCli({ CLAUDE_CONFIG_DIR: config }), { cli: cacheCli(config, 'loom-plugins', '0.4.6'), dev: false })
})

test('another marketplace’s loom-memory is never run, even when newer', () => {
  const config = claudeConfig([{ version: '0.4.6' }, { key: 'loom-memory@evil', version: '99.0.0' }], { 'loom-memory@evil': false, 'loom-memory@loom-plugins': true })
  assert.deepEqual(findLoomMemoryCli({ CLAUDE_CONFIG_DIR: config }), { cli: cacheCli(config, 'loom-plugins', '0.4.6'), dev: false })
})

test('nothing is run when loom-memory is not enabled, or more than one is', () => {
  const config = claudeConfig([{ version: '0.4.6' }], {})
  assert.ok('error' in findLoomMemoryCli({ CLAUDE_CONFIG_DIR: config }))
  const off = claudeConfig([{ version: '0.4.6' }], { 'loom-memory@loom-plugins': false })
  assert.ok('error' in findLoomMemoryCli({ CLAUDE_CONFIG_DIR: off }))
  const two = claudeConfig([{ version: '0.4.6' }, { key: 'loom-memory@other', version: '0.4.6' }], { 'loom-memory@loom-plugins': true, 'loom-memory@other': true })
  assert.ok('error' in findLoomMemoryCli({ CLAUDE_CONFIG_DIR: two }))
  // One enabled plugin with two user-scope install records: which one runs is not knowable.
  const doubled = claudeConfig([{ version: '0.4.6' }, { version: '0.4.7' }])
  assert.deepEqual(findLoomMemoryCli({ CLAUDE_CONFIG_DIR: doubled }), { error: MANY_INSTALLS })
  assert.ok('error' in findLoomMemoryCli({ CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'loom-orca-empty-')) }))
})

test('an install outside Claude’s plugin cache is never run, through a symlink either', () => {
  const outside = mkdtempSync(join(tmpdir(), 'loom-orca-outside-'))
  const config = claudeConfig([{ version: '0.4.6', installPath: outside }])
  assert.ok('error' in findLoomMemoryCli({ CLAUDE_CONFIG_DIR: config }))
  // Inside the cache by name, outside it in fact.
  const linked = claudeConfig([])
  const target = mkdtempSync(join(tmpdir(), 'loom-orca-target-'))
  mkdirSync(join(target, 'dist'))
  writeFileSync(join(target, 'dist', 'cli.js'), '')
  const path = join(linked, 'plugins', 'cache', 'loom-plugins', 'loom-memory')
  mkdirSync(path, { recursive: true })
  symlinkSync(target, join(path, '0.4.6'))
  writeFileSync(
    join(linked, 'plugins', 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: { 'loom-memory@loom-plugins': [{ scope: 'user', installPath: join(path, '0.4.6'), version: '0.4.6' }] } })
  )
  assert.ok('error' in findLoomMemoryCli({ CLAUDE_CONFIG_DIR: linked }))
})

test('a project-scope install is not the one Claude Code enabled for the user', () => {
  const config = claudeConfig([{ version: '0.4.6', scope: 'project' }])
  assert.ok('error' in findLoomMemoryCli({ CLAUDE_CONFIG_DIR: config }))
})

test('LOOM_MEMORY_CLI is a development override, marked as one; only an existing absolute file', () => {
  const { cli } = fakeCli('')
  assert.deepEqual(findLoomMemoryCli({ LOOM_MEMORY_CLI: cli, CLAUDE_CONFIG_DIR: '/nowhere' }), { cli: realpathSync(cli), dev: true })
  assert.ok('error' in findLoomMemoryCli({ LOOM_MEMORY_CLI: '/nowhere/cli.js' }))
  assert.ok('error' in findLoomMemoryCli({ LOOM_MEMORY_CLI: 'cli.js' }))
  assert.ok('error' in findLoomMemoryCli({ LOOM_MEMORY_CLI: tmpdir() }))
})

test('the data folder is given to loom-memory with symlinks resolved, also when it does not exist yet', () => {
  const real = mkdtempSync(join(tmpdir(), 'loom-orca-real-'))
  const link = join(mkdtempSync(join(tmpdir(), 'loom-orca-link-')), 'home')
  symlinkSync(real, link)
  assert.equal(realHome(link), realpathSync(real))
  assert.equal(realHome(join(link, 'later', 'agent-memory')), join(realpathSync(real), 'later', 'agent-memory'))
})

test('runs login with a minimal environment for the data folder, reads the link, and stops the command', async () => {
  const { cli, runs } = fakeCli(printsLink(LINK))
  const started = Date.now()
  const run = runLogin(cli, '/data/home', { env: { PATH: '/usr/bin', HOME: '/home/me', LOOM_SECRET_TEST: 'x', NODE_OPTIONS: '--require /evil.js' } })
  assert.deepEqual(await run.answer, { kind: 'link', url: LINK })
  await within(run.exited)
  assert.ok(Date.now() - started < 10_000, 'it waited for the command to end by itself')
  const [only] = runs()
  assert.deepEqual(only!.args, ['login'])
  assert.equal(only!.home, '/data/home')
  for (const name of ['LOOM_SECRET_TEST', 'LOOM_MEMORY_API_URL', 'NODE_OPTIONS']) assert.ok(!only!.env.includes(name), `${name} was passed on`)
  assert.ok(only!.env.includes('PATH') && only!.env.includes('HOME'))
  assert.ok(!alive(only!.pid))
})

test('an explicitly set LOOM_MEMORY_API_URL reaches loom-memory, so the sign-in goes to that issuer, for the installed one too', async () => {
  for (const dev of [false, true]) {
    for (const [given, passed] of [
      ['https://loom.example.com', 'https://loom.example.com'],
      ['https://loom.example.com/', 'https://loom.example.com'],
      ['http://localhost:3000', 'http://localhost:3000'],
      ['http://127.0.0.1:8787', 'http://127.0.0.1:8787']
    ] as const) {
      const { cli, runs } = fakeCli(printsLink(LINK))
      assert.deepEqual(await runLogin(cli, '/h', { env: { LOOM_MEMORY_API_URL: given }, dev }).answer, { kind: 'link', url: LINK })
      assert.equal(runs()[0]!.api, passed, `${given} (dev ${dev})`)
    }
  }
})

test('a LOOM_MEMORY_API_URL loom-memory would refuse runs nothing, rather than signing in at the default issuer', async () => {
  for (const bad of ['http://loom.example.com', 'https://user:pw@loom.example.com', 'https://loom.example.com/?x=1', 'https://loom.example.com/#a', 'not a url', 'ftp://loom.example.com']) {
    const { cli, runs } = fakeCli(printsLink(LINK))
    assert.deepEqual(await runLogin(cli, '/h', { env: { LOOM_MEMORY_API_URL: bad } }).answer, { kind: 'error', message: BAD_API_URL }, bad)
    assert.deepEqual(runs(), [], `${bad} ran login`)
  }
  // Unset: loom-memory's own default, nothing passed.
  const { cli, runs } = fakeCli(printsLink(LINK))
  await runLogin(cli, '/h', { env: {} }).answer
  assert.equal(runs()[0]!.api, null)
})

test('a command that ignores SIGTERM is killed', async () => {
  const { cli, runs } = fakeCli(`process.on('SIGTERM', () => {}); ${printsLink(LINK)}`)
  const run = runLogin(cli, '/h', { killAfterMs: 300 })
  try {
    assert.deepEqual(await run.answer, { kind: 'link', url: LINK })
    await within(run.exited)
    assert.ok(await gone(runs()[0]!.pid, 2000), 'the login command is still running')
  } finally {
    reap(runs())
  }
})

test('stop() ends a command still starting, as deactivating the plugin does', async () => {
  const { cli, runs } = fakeCli(`process.on('SIGTERM', () => {}); setTimeout(() => {}, 30000)`)
  const run = runLogin(cli, '/h', { killAfterMs: 300 })
  while (!runs().length) await sleep(20)
  try {
    run.stop()
    assert.deepEqual(await within(run.answer), { kind: 'error', message: NO_LINK })
    await within(run.exited)
    assert.ok(await gone(runs()[0]!.pid, 2000), 'the login command is still running')
  } finally {
    reap(runs())
  }
})

test('a replacement link printed later wins, and nothing after the one-time link line is read', async () => {
  const replaced = fakeCli(
    `console.log(['Sign in:', '  ${LINK}', '', 'The login listener was just replaced; use this link and port instead of the ones above:', '  ${OTHER}', 'or open this one-time link there (valid for 10 minutes; do not share it):', '  http://127.0.0.1:47125/login/${fakeKey('C')}'].join('\\n')); setTimeout(() => {}, 30000)`
  )
  assert.deepEqual(await runLogin(replaced.cli, '/h').answer, { kind: 'link', url: OTHER })
})

test('a link that arrives in pieces is read whole', async () => {
  const half = Math.floor(LINK.length * 0.8)
  const { cli } = fakeCli(
    `process.stdout.write('Sign in:\\n  ${LINK.slice(0, half)}'); setTimeout(() => { process.stdout.write('${LINK.slice(half)}\\n'); setTimeout(() => {}, 30000) }, 200);`
  )
  assert.deepEqual(await runLogin(cli, '/h').answer, { kind: 'link', url: LINK })
})

test('already signed in, an old loom-memory, and no link are told apart', async () => {
  assert.deepEqual(await runLogin(fakeCli(`console.log('Loom is already signed in on this machine.')`).cli, '/h').answer, { kind: 'connected' })
  assert.deepEqual(await runLogin(fakeCli(`console.log('Usage: node cli.js configure < config.json | mcp | hook | flush | status')`).cli, '/h').answer, {
    kind: 'error',
    message: OLD_CLI
  })
  assert.deepEqual(await runLogin(fakeCli(`console.error('boom'); process.exit(1)`).cli, '/h').answer, { kind: 'error', message: NO_LINK })
  // Something that only looks like a link is not one.
  assert.deepEqual(await runLogin(fakeCli(`console.log('  https://evil.test/login/${fakeKey()}')`).cli, '/h').answer, { kind: 'error', message: NO_LINK })
  assert.deepEqual(await runLogin(fakeCli(`setTimeout(() => {}, 30000)`).cli, '/h', { timeoutMs: 300 }).answer, { kind: 'error', message: NO_LINK })
})

test('the live listener’s link comes from login.json, only while that listener answers for itself', async () => {
  const home = mkdtempSync(join(tmpdir(), 'loom-orca-home-'))
  assert.equal(await liveLink(home), null)
  const listener = await fakeListener()
  try {
    listener.publish(home)
    assert.equal(await liveLink(home), listener.url)
    // Handing the link out extends the listener, as loom-memory's own hand-out does.
    assert.equal(listener.touches(), 1)
    // A login.json naming a process that is gone.
    writeFileSync(join(home, 'login.json'), JSON.stringify({ ...listener.login, pid: 2 ** 22 + 12345 }))
    assert.equal(await liveLink(home), null)
    // Malformed.
    writeFileSync(join(home, 'login.json'), JSON.stringify({ ...listener.login, key: 'short' }))
    assert.equal(await liveLink(home), null)
  } finally {
    await listener.close()
  }
  // Another listener on the port, or one that no longer takes a new sign-in, or a closed one.
  for (const options of [{ answerId: 'someone-else-0123456789abcdef' }, { acceptsUntil: Date.now() - 1 }]) {
    const other = await fakeListener(options)
    try {
      other.publish(home)
      assert.equal(await liveLink(home), null)
    } finally {
      await other.close()
    }
    assert.equal(await liveLink(home), null)
  }
})
