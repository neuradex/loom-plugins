// Random orders of sign-in changes, checks (the folder watcher, the 2-second poll) and status
// posts that succeed, fail or finish late: the watch never runs two posts at once, never drops a
// change because a post failed, and ends having posted the final state.
import { assert, test } from 'orca/testing'
import fc from 'fast-check'
import { changeWatch } from './worker.ts'

type Step = { kind: 'set'; value: number } | { kind: 'check' } | { kind: 'settle'; ok: boolean }
const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant('set' as const), value: fc.integer({ min: 0, max: 2 }) }),
  fc.constant({ kind: 'check' as const }),
  fc.record({ kind: fc.constant('settle' as const), ok: fc.boolean() })
)
const tick = () => new Promise((resolve) => setImmediate(resolve))

test('the sign-in watch posts each change once, one post at a time, and retries a failed post', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 2 }), fc.array(step, { maxLength: 25 }), async (initial, steps) => {
      let state = initial
      /** What each post read when it started, and how it is settled. */
      const posts: { value: number; settle: (ok: boolean) => void }[] = []
      let open = 0
      let maxOpen = 0
      /** The value of the last post that succeeded: what the panel shows. */
      let shown = initial
      let reading = initial
      const watch = changeWatch(
        () => (reading = state),
        () =>
          new Promise<void>((resolve, reject) => {
            open++
            maxOpen = Math.max(maxOpen, open)
            const value = reading
            posts.push({
              value,
              settle: (ok) => {
                open--
                if (ok) {
                  shown = value
                  resolve()
                } else reject(new Error('post failed'))
              }
            })
          })
      )
      await watch.check()
      let settled = 0
      /** Whether a check (a watcher event or a poll) came after the last change. */
      let checkedSinceChange = true
      for (const s of steps) {
        if (s.kind === 'set') {
          if (s.value !== state) checkedSinceChange = false
          state = s.value
        } else if (s.kind === 'check') {
          checkedSinceChange = true
          void watch.check()
        } else if (settled < posts.length) posts[settled++]!.settle(s.ok)
        await tick()
      }
      // Then every post succeeds; no further check comes.
      for (let i = 0; i < 20 && settled < posts.length; i++) {
        while (settled < posts.length) posts[settled++]!.settle(true)
        await tick()
        await tick()
      }
      assert.ok(maxOpen <= 1, `${maxOpen} posts ran at once`)
      // A failed post is retried only by a later check; with every post succeeding after the last
      // check, what that check saw is shown, unless a failure came after it.
      const failedAfterLastCheck = (() => {
        let failed = false
        for (const s of steps) {
          if (s.kind === 'check') failed = false
          else if (s.kind === 'settle' && !s.ok) failed = true
        }
        return failed
      })()
      if (checkedSinceChange && !failedAfterLastCheck) assert.equal(shown, state, 'a change seen by a check was never posted')
    }),
    { numRuns: 300 }
  )
})

test('a check with nothing changed posts nothing, and the first check only records', async () => {
  let posts = 0
  let state = 'a'
  const watch = changeWatch(
    () => state,
    async () => void posts++
  )
  await watch.check()
  await watch.check()
  assert.equal(posts, 0)
  state = 'b'
  await watch.check()
  await watch.check()
  assert.equal(posts, 1)
})

test('a failed post is posted again at the next check, and only then recorded', async () => {
  let fail = true
  let posts = 0
  let state = 0
  const watch = changeWatch(
    () => state,
    async () => {
      posts++
      if (fail) throw new Error('down')
    }
  )
  await watch.check()
  state = 1
  await watch.check()
  assert.equal(posts, 1)
  fail = false
  await watch.check()
  assert.equal(posts, 2)
  await watch.check()
  assert.equal(posts, 2)
})
