import { assert, test } from 'orca/testing'
import { catalogKeys, relativeTime, resolveLang, say, textKeys } from './i18n.ts'

const HANGUL = /[가-힣]/
const KANA = /[ぁ-んァ-ン]/

test('every language has the same lines, and only that language’s letters', () => {
  assert.deepEqual(catalogKeys('ko'), textKeys)
  assert.deepEqual(catalogKeys('ja'), textKeys)
  for (const key of textKeys) {
    const en = say('en', key)
    const ko = say('ko', key)
    const ja = say('ja', key)
    assert.equal(HANGUL.test(en) || KANA.test(en), false, key)
    if (ko !== en) assert.equal(HANGUL.test(ko), true, key)
    if (ja !== en) assert.equal(KANA.test(ja) || /[々〆一-龯]/.test(ja), true, key)
  }
})

test('English wording of the worker codes stays the sentence the panel used to show', () => {
  assert.match(say('en', 'login.rejected'), /refuses the saved sign-in/)
  assert.match(say('en', 'login.devCli'), /LOOM_MEMORY_CLI/)
  assert.match(say('en', 'login.configError'), /config\.json/)
  assert.equal(say('en', 'pick.cleared'), 'The pick for this workspace was cleared.')
  assert.equal(say('en', 'graphs.expired'), 'The access token has expired; loom-memory renews it the next time an agent uses Loom.')
  assert.equal(say('en', 'dest.remote'), 'This workspace is not on this machine, so its .loom.yml cannot be read from here.')
  assert.equal(say('en', 'graphs.http:404'), 'Loom answered HTTP 404.')
  assert.equal(say('en', 'not a known sentence'), 'not a known sentence')
})

test('the setting wins, then Orca, then the machine, and anything else is English', () => {
  assert.equal(resolveLang({ setting: 'ko', orca: 'ja', runtime: 'en-US' }), 'ko')
  assert.equal(resolveLang({ setting: 'ja', orca: 'en' }), 'ja')
  assert.equal(resolveLang({ setting: 'auto', orca: 'ko-KR', runtime: 'en-US' }), 'ko')
  assert.equal(resolveLang({ setting: 'auto', orca: 'fr', runtime: 'ja-JP' }), 'en')
  assert.equal(resolveLang({ setting: '', orca: 'ja' }), 'ja')
  assert.equal(resolveLang({ setting: 'de', orca: 'ko' }), 'ko')
  assert.equal(resolveLang({ setting: 'auto', orca: '   ', runtime: 'ja-JP' }), 'ja')
  assert.equal(resolveLang({ setting: 'auto', orca: '', runtime: 'de-DE' }), 'en')
  assert.equal(resolveLang({ runtime: 'en-US' }), 'en')
})

test('relative time uses the language it is given when the default locale is Japanese', () => {
  const Real = Intl.RelativeTimeFormat
  function Patched(locales?: Intl.LocalesArgument, options?: Intl.RelativeTimeFormatOptions): Intl.RelativeTimeFormat {
    const locale = locales == null || (Array.isArray(locales) && locales.length === 0) ? 'ja-JP' : locales
    return Reflect.construct(Real, [locale, options], Real) as Intl.RelativeTimeFormat
  }
  Patched.prototype = Real.prototype
  Object.setPrototypeOf(Patched, Real)
  Patched.supportedLocalesOf = Real.supportedLocalesOf
  Intl.RelativeTimeFormat = Patched as unknown as typeof Intl.RelativeTimeFormat
  const now = 1_700_000_000_000
  try {
    assert.equal(relativeTime(now - 1, now, 'en'), '0 seconds ago')
    assert.equal(relativeTime(now - 5 * 60_000, now, 'en'), '5 minutes ago')
    assert.equal(relativeTime(now + 3_600_000, now, 'en'), 'in 1 hour')
    assert.equal(relativeTime(now - 1, now, 'ja'), '0 秒前')
    assert.equal(relativeTime(now - 5 * 60_000, now, 'ja'), '5 分前')
    assert.equal(relativeTime(now + 3_600_000, now, 'ja'), '1 時間後')
    assert.equal(relativeTime(now - 1, now, 'ko'), '0초 전')
    assert.equal(relativeTime(now - 5 * 60_000, now, 'ko'), '5분 전')
    assert.equal(relativeTime(now + 3_600_000, now, 'ko'), '1시간 후')
    const narrow = new Real('ja-JP', { numeric: 'always', style: 'narrow' }).format(-0, 'second')
    assert.equal(narrow, '0秒前')
    assert.notEqual(relativeTime(now - 1, now, 'ja'), narrow)
    assert.notEqual(relativeTime(now - 1, now, 'en'), narrow)
  } finally {
    Intl.RelativeTimeFormat = Real
  }
})
