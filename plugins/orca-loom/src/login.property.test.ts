// Random-input checks of how `cli.js login`'s output is read: however it is cut into chunks, the
// link taken is a whole line printed before loom-memory's one-time-link section, and a single
// chunk gives exactly what a plain line-by-line reading gives.
import { assert, test } from 'orca/testing'
import fc from 'fast-check'
import { fakeKey } from './fixtures/home.ts'
import { LOGIN_LINK, LoginReader, NO_LINK, OLD_CLI, type LoginAnswer } from './login.ts'

const links = [1, 2, 3].map((n) => `http://127.0.0.1:4712${n}/login/${fakeKey(String.fromCharCode(64 + n))}`)
const line = fc.oneof(
  fc.constantFrom(...links).map((l) => `  ${l}`),
  // Almost links: a prefix, another host, a short key, a link inside other text.
  fc.constantFrom(...links).map((l) => l.slice(0, l.length - 5)),
  fc.constant(`  https://evil.test/login/${fakeKey()}`),
  fc.constant('  http://127.0.0.1:47123/login/short'),
  fc.constant(`see ${links[0]} here`),
  fc.constant('The login listener was just replaced; use this link and port instead of the ones above:'),
  fc.constant('or open this one-time link there (valid for 10 minutes; do not share it):'),
  fc.constant('Loom is already signed in on this machine.'),
  fc.constant('Usage: node cli.js configure < config.json | mcp | hook | flush | status'),
  fc.string({ maxLength: 40 }).filter((s) => !s.includes('\n')),
  fc.constant('x'.repeat(5000))
)
const output = fc.record({ lines: fc.array(line, { maxLength: 12 }), newlineAtEnd: fc.boolean() }).map(({ lines, newlineAtEnd }) => lines.join('\n') + (newlineAtEnd && lines.length ? '\n' : ''))

/** The plain reading: line by line over the whole output. An unfinished last line is read only
 * once the command ends, so only when no finished line held a link. */
function reference(text: string): LoginAnswer {
  let link: string | null = null
  let usage = false
  const lines = text.split('\n')
  const last = lines.pop()!
  const settle = (l: string): LoginAnswer | null => {
    if (l.length > 4096) return null
    if (/already signed in/i.test(l)) return { kind: 'connected' }
    if (/one-time link|direct link/i.test(l)) return link ? { kind: 'link', url: link } : { kind: 'error', message: NO_LINK }
    if (l.trim().startsWith('Usage:')) usage = true
    if (LOGIN_LINK.test(l.trim())) link = l.trim()
    return null
  }
  for (const l of lines) {
    const answer = settle(l)
    if (answer) return answer
  }
  if (!link) {
    const answer = settle(last)
    if (answer) return answer
  }
  return link ? { kind: 'link', url: link } : { kind: 'error', message: usage ? OLD_CLI : NO_LINK }
}
/** The whole link lines printed before the first line that settles the answer. */
function linksBeforeSettled(text: string): string[] {
  const out: string[] = []
  for (const l of text.split('\n')) {
    if (/already signed in|one-time link|direct link/i.test(l)) break
    if (l.length <= 4096 && LOGIN_LINK.test(l.trim())) out.push(l.trim())
  }
  return out
}
function readInChunks(text: string, cuts: number[]): LoginAnswer {
  const reader = new LoginReader()
  let at = 0
  for (const cut of [...new Set(cuts.map((c) => c % (text.length + 1)))].sort((a, b) => a - b)) {
    const answer = reader.push(text.slice(at, cut))
    at = cut
    if (answer) return answer
  }
  return reader.push(text.slice(at)) ?? reader.end()
}

test('one chunk reads exactly as a line-by-line reading does', () => {
  fc.assert(
    fc.property(output, (text) => {
      const reader = new LoginReader()
      assert.deepEqual(reader.push(text) ?? reader.end(), reference(text))
    }),
    { numRuns: 500 }
  )
})

test('however the output is cut, a link taken is a whole line printed before the one-time-link section', () => {
  fc.assert(
    fc.property(output, fc.array(fc.nat(), { maxLength: 30 }), (text, cuts) => {
      const answer = readInChunks(text, cuts)
      const expected = reference(text)
      if (answer.kind === 'link') assert.ok(linksBeforeSettled(text).includes(answer.url), `${answer.url} was not a whole link line before the one-time section`)
      // Any other answer is the one a plain reading gives.
      else assert.deepEqual(answer, expected)
    }),
    { numRuns: 1000 }
  )
})
