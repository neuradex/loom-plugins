import { assert, test } from 'orca/testing'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FAKE_LINK, fakeCli, PRINTS_LINK } from './fixtures/home.ts'
import { findLoomMemoryCli, NO_LINK, OLD_CLI, runLogin } from './login.ts'

function claudeConfig(entries: { version: string; withCli: boolean }[]) {
  const config = mkdtempSync(join(tmpdir(), 'loom-orca-claude-'))
  const installs = entries.map(({ version, withCli }) => {
    const installPath = join(config, 'plugins', 'cache', 'loom-plugins', 'loom-memory', version)
    mkdirSync(join(installPath, 'dist'), { recursive: true })
    if (withCli) writeFileSync(join(installPath, 'dist', 'cli.js'), '')
    return { scope: 'user', installPath, version }
  })
  writeFileSync(
    join(config, 'plugins', 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: { 'loom-memory@loom-plugins': installs, 'other@x': [{ installPath: '/nowhere', version: '9.9.9' }] } })
  )
  return config
}

test('finds the newest installed loom-memory that has a cli.js', () => {
  const config = claudeConfig([
    { version: '0.4.6', withCli: true },
    { version: '0.10.0', withCli: true },
    { version: '0.11.0', withCli: false }
  ])
  assert.equal(findLoomMemoryCli({ CLAUDE_CONFIG_DIR: config }), join(config, 'plugins', 'cache', 'loom-plugins', 'loom-memory', '0.10.0', 'dist', 'cli.js'))
})

test('LOOM_MEMORY_CLI wins, and nothing is found without an install', () => {
  const { cli } = fakeCli('')
  assert.equal(findLoomMemoryCli({ LOOM_MEMORY_CLI: cli, CLAUDE_CONFIG_DIR: '/nowhere' }), cli)
  assert.equal(findLoomMemoryCli({ LOOM_MEMORY_CLI: '/nowhere/cli.js' }), null)
  assert.equal(findLoomMemoryCli({ CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'loom-orca-empty-')) }), null)
})

test('reads the login link loom-memory prints, for the data folder given, and stops the command', async () => {
  const { cli, runs } = fakeCli(PRINTS_LINK)
  const started = Date.now()
  assert.deepEqual(await runLogin(cli, '/data/home'), { kind: 'link', url: FAKE_LINK })
  assert.ok(Date.now() - started < 10_000, 'it waited for the command to end by itself')
  assert.deepEqual(runs(), ['login /data/home'])
})

test('a link that arrives in pieces is read whole', async () => {
  const half = Math.floor(FAKE_LINK.length * 0.8)
  const { cli } = fakeCli(
    `process.stdout.write('Sign in:\\n  ${FAKE_LINK.slice(0, half)}'); setTimeout(() => { process.stdout.write('${FAKE_LINK.slice(half)}\\n'); setTimeout(() => {}, 30000) }, 200);`
  )
  assert.deepEqual(await runLogin(cli, '/h'), { kind: 'link', url: FAKE_LINK })
})

test('already signed in, an old loom-memory, and no link are told apart', async () => {
  assert.deepEqual(await runLogin(fakeCli(`console.log('Loom is already signed in on this machine.')`).cli, '/h'), { kind: 'connected' })
  assert.deepEqual(await runLogin(fakeCli(`console.log('Usage: node cli.js configure < config.json | mcp | hook | flush | status')`).cli, '/h'), {
    kind: 'error',
    message: OLD_CLI
  })
  assert.deepEqual(await runLogin(fakeCli(`console.error('boom'); process.exit(1)`).cli, '/h'), { kind: 'error', message: NO_LINK })
  // Something that only looks like a link is not one.
  assert.deepEqual(await runLogin(fakeCli(`console.log('  https://evil.test/login/FAKE-LOGIN-KEY-0123456789abcdefghijklmnop')`).cli, '/h'), {
    kind: 'error',
    message: NO_LINK
  })
  assert.deepEqual(await runLogin(fakeCli(`setTimeout(() => {}, 30000)`).cli, '/h', 300), { kind: 'error', message: NO_LINK })
})
