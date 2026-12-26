import type { PluginRequests } from 'orca'
import { afterEach, assert, hostError, mockHost, mount, mountWorker, test, type TestPanel, type TestWorker } from 'orca/testing'
import { linkSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readCodex } from './codex.ts'
import { fakeLoom, makeHome } from './fixtures/home.ts'
import { EXPIRED, REMOTE, SIGNED_IN, SIGNED_OUT } from './fixtures/status.ts'
import * as panel from './panel.tsx'
import { say, relativeTime, type Lang } from './i18n.ts'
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
  assert.ok(shows(view, say('en', 'graphs.expired')))
  assert.ok(!shows(view, 'graphs.expired'))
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

/** Calls that omit a locale get Japanese, so a formatter that follows the OS locale fails these tests. */
function japaneseDefaultLocale(): () => void {
  const Real = Intl.RelativeTimeFormat
  function Patched(locales?: Intl.LocalesArgument, options?: Intl.RelativeTimeFormatOptions): Intl.RelativeTimeFormat {
    const locale = locales == null || (Array.isArray(locales) && locales.length === 0) ? 'ja-JP' : locales
    return Reflect.construct(Real, [locale, options], Real) as Intl.RelativeTimeFormat
  }
  Patched.prototype = Real.prototype
  Object.setPrototypeOf(Patched, Real)
  Patched.supportedLocalesOf = Real.supportedLocalesOf
  Intl.RelativeTimeFormat = Patched as unknown as typeof Intl.RelativeTimeFormat
  return () => {
    Intl.RelativeTimeFormat = Real
  }
}

test('the panel leaves launch internals and the data directory out of the graph controls', async () => {
  view = await mount(panel, { host: mockHost({ requests: { 'loom.status': () => SIGNED_IN } }) })
  const tree = JSON.stringify(view.tree())
  assert.ok(!tree.includes('c7d3a9e1') && !tree.includes('LOOM_MEMORY_GRAPH'), tree)
  assert.ok(!tree.includes(SIGNED_IN.home), tree)
  assert.ok(!tree.includes('not yet checked'), tree)
  assert.ok(!tree.includes('has not been checked'), tree)
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  for (const file of ['README.md', 'orca-plugin.json', 'src/panel.tsx', 'src/worker.ts']) {
    const text = readFileSync(join(root, file), 'utf8')
    assert.ok(!text.includes('not yet checked'), file)
    assert.ok(!text.includes('has not been checked'), file)
  }
  const readme = readFileSync(join(root, 'README.md'), 'utf8').replace(/\s+/g, ' ')
  assert.ok(readme.includes('c7d3a9e1'))
  assert.ok(readme.includes('empty string'))
  assert.ok(readme.includes('read those variables and chose Personal'))
  assert.ok(readme.includes('both variables were absent'))
  assert.equal(JSON.parse(readFileSync(join(root, 'orca-plugin.json'), 'utf8')).version, '1.0.3')
})

/** Whole labels from the other two languages. A label that is also inside this language's own line is skipped. */
function otherLanguageSentences(lang: Lang): string[] {
  const keys = [
    'connection.signedOut',
    'connection.connected',
    'login.button',
    'login.hint',
    'login.other',
    'body.captureOff',
    'button.use',
    'section.graph',
    'field.lastHere',
    'word.notReadable',
    'mode.off'
  ] as const
  const foreign: string[] = []
  for (const other of ['en', 'ko', 'ja'] as const) {
    if (other === lang) continue
    for (const key of keys) {
      const sentence = say(other, key)
      if (sentence.length < 4 || say(lang, key).includes(sentence)) continue
      foreign.push(sentence)
    }
  }
  return foreign
}

test('relative upload times follow the panel language when the default locale is Japanese', async () => {
  const now = 1_700_000_000_000
  const japaneseNarrow = new Intl.RelativeTimeFormat('ja-JP', { numeric: 'always', style: 'narrow' }).format(-0, 'second')
  assert.equal(japaneseNarrow, '0秒前')
  const restoreLocale = japaneseDefaultLocale()
  const clock = Date.now
  Date.now = () => now
  try {
    assert.equal(relativeTime(now, now, 'en'), '0 seconds ago')
    assert.equal(relativeTime(now - 1, now, 'en'), '0 seconds ago')
    assert.equal(relativeTime(now - 5 * 60_000, now, 'en'), '5 minutes ago')
    assert.equal(relativeTime(now + 3_600_000, now, 'en'), 'in 1 hour')
    assert.notEqual(relativeTime(now - 1, now, 'en'), japaneseNarrow)
    assert.equal(relativeTime(now - 1, now, 'ja'), '0 秒前')
    assert.equal(relativeTime(now - 5 * 60_000, now, 'ja'), '5 分前')
    assert.equal(relativeTime(now + 3_600_000, now, 'ja'), '1 時間後')
    assert.equal(relativeTime(now - 1, now, 'ko'), '0초 전')
    assert.equal(relativeTime(now - 5 * 60_000, now, 'ko'), '5분 전')
    assert.equal(relativeTime(now + 3_600_000, now, 'ko'), '1시간 후')
    const status: LoomStatus = {
      ...SIGNED_IN,
      queue: { events: 4, allEvents: 7, lastUpload: now - 1, lastUploadAny: now - 5 * 60_000 }
    }
    view = await mount(panel, { host: mockHost({ requests: { 'loom.status': () => status } }) })
    assert.ok(shows(view, '0 seconds ago'))
    assert.ok(shows(view, '5 minutes ago'))
    assert.ok(shows(view, 'Signed in'))
    assert.ok(shows(view, 'Use for this workspace'))
    let tree = JSON.stringify(view.tree())
    assert.ok(!tree.includes('秒'), tree)
    assert.ok(!tree.includes('分'), tree)
    assert.ok(!tree.includes('초'), tree)
    assert.ok(!tree.includes('RelativeTime'), tree)
    assert.ok(!tree.includes(japaneseNarrow), tree)
    for (const sentence of otherLanguageSentences('en')) assert.ok(!tree.includes(sentence), sentence)

    await view.unmount()
    view = await mount(panel, { host: mockHost({ requests: { 'loom.status': () => status } }), locale: 'ja' })
    assert.ok(shows(view, '0 秒前'))
    assert.ok(shows(view, '5 分前'))
    assert.ok(shows(view, 'ログイン中'))
    assert.ok(shows(view, 'このワークスペースで使う'))
    tree = JSON.stringify(view.tree())
    assert.ok(!tree.includes('0 seconds ago'), tree)
    assert.ok(!tree.includes('5 minutes ago'), tree)
    assert.ok(!tree.includes('in 1 hour'), tree)
    assert.ok(!tree.includes('0초 전'), tree)
    assert.ok(!tree.includes('5분 전'), tree)
    assert.ok(!tree.includes('RelativeTime'), tree)
    assert.ok(!tree.includes(japaneseNarrow), tree)
    for (const sentence of otherLanguageSentences('ja')) assert.ok(!tree.includes(sentence), sentence)

    await view.unmount()
    view = await mount(panel, { host: mockHost({ requests: { 'loom.status': () => status } }), locale: 'ko' })
    assert.ok(shows(view, '0초 전'))
    assert.ok(shows(view, '5분 전'))
    assert.ok(shows(view, '로그인됨'))
    assert.ok(shows(view, '이 작업 공간에 쓰기'))
    tree = JSON.stringify(view.tree())
    assert.ok(!tree.includes('0 seconds ago'), tree)
    assert.ok(!tree.includes('5 minutes ago'), tree)
    assert.ok(!tree.includes('0 秒前'), tree)
    assert.ok(!tree.includes('5 分前'), tree)
    assert.ok(!tree.includes('RelativeTime'), tree)
    for (const sentence of otherLanguageSentences('ko')) assert.ok(!tree.includes(sentence), sentence)
  } finally {
    Date.now = clock
    restoreLocale()
    await view?.unmount()
    view = undefined
  }
})

test('Korean and Japanese show sign-in state, Log in, and Use in that language only', async () => {
  view = await mount(panel, { host: mockHost({ requests: { 'loom.status': () => SIGNED_OUT } }), locale: 'ko' })
  assert.ok(shows(view, '로그인 안 됨'))
  assert.ok(view.find({ role: 'button', text: '로그인' }))
  let tree = JSON.stringify(view.tree())
  assert.ok(!tree.includes('Not signed in'), tree)
  assert.ok(!tree.includes('Log in'), tree)
  assert.ok(!tree.includes('未ログイン'), tree)
  assert.ok(!tree.includes('ログイン'), tree)
  assert.ok(!tree.includes('Use for this workspace'), tree)
  for (const sentence of otherLanguageSentences('ko')) assert.ok(!tree.includes(sentence), sentence)

  await view.unmount()
  view = await mount(panel, { host: mockHost({ requests: { 'loom.status': () => SIGNED_IN } }), locale: 'ko' })
  assert.ok(view.find({ role: 'button', text: '이 작업 공간에 쓰기' }))
  tree = JSON.stringify(view.tree())
  assert.ok(!tree.includes('Use for this workspace'), tree)
  assert.ok(!tree.includes('このワークスペースで使う'), tree)
  assert.ok(!tree.includes('Signed in'), tree)
  for (const sentence of otherLanguageSentences('ko')) assert.ok(!tree.includes(sentence), sentence)

  await view.unmount()
  view = await mount(panel, { host: mockHost({ requests: { 'loom.status': () => SIGNED_OUT } }), locale: 'ja' })
  assert.ok(shows(view, '未ログイン'))
  assert.ok(view.find({ role: 'button', text: 'ログイン' }))
  tree = JSON.stringify(view.tree())
  assert.ok(!tree.includes('Not signed in'), tree)
  assert.ok(!tree.includes('Log in'), tree)
  assert.ok(!tree.includes('로그인 안 됨'), tree)
  assert.ok(!tree.includes('로그인'), tree)
  assert.ok(!tree.includes('Use for this workspace'), tree)
  for (const sentence of otherLanguageSentences('ja')) assert.ok(!tree.includes(sentence), sentence)

  await view.unmount()
  view = await mount(panel, { host: mockHost({ requests: { 'loom.status': () => SIGNED_IN } }), locale: 'ja' })
  assert.ok(view.find({ role: 'button', text: 'このワークスペースで使う' }))
  tree = JSON.stringify(view.tree())
  assert.ok(!tree.includes('Use for this workspace'), tree)
  assert.ok(!tree.includes('이 작업 공간에 쓰기'), tree)
  assert.ok(!tree.includes('Signed in'), tree)
  for (const sentence of otherLanguageSentences('ja')) assert.ok(!tree.includes(sentence), sentence)
})

test('a worker message code is drawn in the panel language, and an unknown English sentence is not translated', async () => {
  const host = signInHost(() => SIGNED_OUT, () => ({ kind: 'error', message: 'login.devCli' }))
  view = await mount(panel, { host })
  await view.settled()
  await host.deliver()
  await view.press({ role: 'button', text: 'Log in' })
  assert.ok(shows(view, say('en', 'login.devCli')))
  assert.ok(!JSON.stringify(view.tree()).includes('login.devCli'))

  const raw = 'This loom-memory cannot sign in from Orca. Update the loom-memory plugin to 0.4.6 or later.'
  await view.unmount()
  const english = signInHost(() => SIGNED_OUT, () => ({ kind: 'error', message: raw }))
  view = await mount(panel, { host: english, locale: 'ko' })
  await view.settled()
  await english.deliver()
  await view.press({ role: 'button', text: '로그인' })
  assert.ok(shows(view, raw))
  assert.ok(shows(view, '로그인 안 됨'))
})

test('an Orca language outside en, ko and ja stays English even when the machine locale is Japanese', async () => {
  const Real = Intl.DateTimeFormat
  const original = Real.prototype.resolvedOptions
  Real.prototype.resolvedOptions = function resolvedOptions(this: Intl.DateTimeFormat) {
    return { ...original.call(this), locale: 'ja-JP' }
  }
  const restoreLocale = japaneseDefaultLocale()
  try {
    view = await mount(panel, { host: mockHost({ requests: { 'loom.status': () => SIGNED_OUT } }), locale: 'fr' })
    assert.ok(shows(view, 'Not signed in'))
    assert.ok(view.find({ role: 'button', text: 'Log in' }))
    const tree = JSON.stringify(view.tree())
    assert.ok(!tree.includes('未ログイン'), tree)
    assert.ok(!tree.includes('로그인 안 됨'), tree)
    assert.ok(!tree.includes('秒'), tree)
  } finally {
    Real.prototype.resolvedOptions = original
    restoreLocale()
  }
})

test('the language setting overrides Orca without opening the settings screen', async () => {
  const host = mockHost({ settings: { language: 'ja' }, requests: { 'loom.status': () => SIGNED_OUT } })
  view = await mount(panel, { host, locale: 'en' })
  await view.settled()
  assert.ok(shows(view, '未ログイン'), JSON.stringify(view.tree()))
  assert.ok(view.find({ role: 'button', text: 'ログイン' }))
  assert.ok(!JSON.stringify(view.tree()).includes('Not signed in'))
})

for (const [locale, line, review] of [
  ['ko', '2분 전에 시작한 Codex 대화 기준', '시작 화면에서 {command} 를 골라 Loom 항목을 확인하고 승인합니다'],
  ['en', 'As of a Codex conversation started 2 minutes ago', 'On the startup screen, choose {command}, then review the Loom entries and approve them'],
  ['ja', '2 分前に開始した Codex の会話時点', '起動画面で {command} を選び、Loom の項目を確認して承認します']
] as const) {
  test(`Codex approval and elapsed time in ${locale}`, async () => {
    const checked = Date.now() - 120_000
    const codex = { kind: 'all', modified: true, checked } as const
    view = await mount(panel, { locale, host: mockHost({ requests: { 'loom.status': () => ({ ...SIGNED_IN, codex }) } }) })
    const drawn = (text: string) => {
      assert.ok(!text.includes('\u2060'))
      const expected = locale === 'ko' ? text.replace(/(?<=[가-힣A-Za-z])(?=[가-힣])/g, '\u2060') : text
      return shows(view!, expected)
    }
    assert.equal(JSON.stringify(view.tree()).includes('\u2060'), locale === 'ko')
    assert.equal(say(locale, 'codex.review'), review)
    const [before, after] = review.split('{command}')
    assert.ok(drawn(before) && drawn(after))
    const tree = JSON.stringify(view.tree())
    assert.ok(!tree.includes('/hooks'))
    assert.ok(tree.includes(JSON.stringify({ type: 'Code', children: ['Review\u00a0hooks'] })))
    assert.ok(shows(view, say(locale, 'note.running')))
    for (const text of [line, 'codex', 'Review\u00a0hooks', '1.', '2.', '3.', say(locale, 'codex.all'), say(locale, 'codex.modified'), say(locale, 'codex.start')]) {
      assert.ok(drawn(text), text)
    }
    await view.post('loom.status', { ...SIGNED_IN, seq: 3, codex: { kind: 'recall', modified: false, checked: checked - 60_000 } })
    assert.ok(drawn(say(locale, 'codex.recall')))
    assert.ok(shows(view, 'Review\u00a0hooks'))
    assert.ok(drawn(say(locale, 'codex.waiting')))
    assert.ok(!drawn(line))
    await view.post('loom.status', { ...SIGNED_IN, seq: 4, codex: { kind: 'approved', modified: false, checked } })
    assert.ok(drawn(say(locale, 'codex.approved')))
    assert.ok(!shows(view, 'Review\u00a0hooks'))
    await view.post('loom.status', { ...SIGNED_IN, seq: 5, codex: { ...codex, checked: checked - 7 * 86_400_000 } })
    assert.ok(!shows(view, 'Review\u00a0hooks'))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  })
}

test('the reader suppresses an otherwise valid approval for linked or journaled files', async () => {
  const { home } = makeHome({ connected: false })
  const file = join(home, 'codex-approval-v1.sqlite')
  const db = new DatabaseSync(file)
  try {
    db.exec('CREATE TABLE observations(profile, attempt, checked, version, state, blocked)')
    db.prepare('INSERT INTO observations VALUES (?, ?, ?, ?, ?, ?)').run(
      'a'.repeat(64), '11111111-2222-4333-8444-555555555555', Date.now(), '0.7.0', 'approved', '[]'
    )
  } finally { db.close() }
  assert.equal((await readCodex(home))?.kind, 'approved')
  linkSync(file, file + '.link')
  assert.equal(await readCodex(home), null)
  unlinkSync(file + '.link')
  for (const suffix of ['-journal', '-wal', '-shm']) {
    writeFileSync(file + suffix, '')
    assert.equal(await readCodex(home), null)
    unlinkSync(file + suffix)
  }
  assert.equal((await readCodex(home))?.kind, 'approved')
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
  const db = new DatabaseSync(join(home, 'codex-approval-v1.sqlite'))
  try {
    db.exec('CREATE TABLE observations(profile, attempt, checked, version, state, blocked)')
    db.prepare('INSERT INTO observations VALUES (?, ?, ?, ?, ?, ?)').run(
      'a'.repeat(64), '11111111-2222-4333-8444-555555555555', Date.now(), '0.7.0', 'untrusted', '["UserPromptSubmit"]'
    )
    await view.press({ label: 'Refresh' })
    assert.ok(shows(view, 'Automatic recall is off in Codex'))
    assert.ok(!JSON.stringify(view.tree()).includes('a'.repeat(64)))
    db.exec("UPDATE observations SET state='approved', blocked='[]'")
    await view.press({ label: 'Refresh' })
    assert.ok(!shows(view, 'Review\u00a0hooks'))
    assert.ok(shows(view, 'Loom approved in Codex'))
  } finally { db.close() }
  await view.select({ label: 'Graph' }, 'acme')
  await view.press({ role: 'button', text: 'Use for this workspace' })
  assert.ok(!JSON.stringify(view.tree()).includes('LOOM_MEMORY_GRAPH'))
  assert.ok(!JSON.stringify(view.tree()).includes('pick.saved'))
  const decision = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude', workspaceId: 'wt-1', workspaceKind: 'worktree', command: 'claude', env: {}
  })
  assert.equal(decision.kind, 'continue')
  if (decision.kind === 'continue') assert.deepEqual(decision.event.env, { LOOM_MEMORY_GRAPH: 'acme', LOOM_MEMORY_GRAPH_ROOT: realpathSync(workspace) })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})
