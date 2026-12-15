// `orca plugin check` renders the panel once per scenario. These stub `loom.status` with canned
// answers, so they check how the panel draws each state, not the worker: a scenario cannot point
// the worker at a test home (it would read this machine's ~/.loom). The worker's behaviour is
// tested in src/worker.test.ts, and src/panel.test.tsx drives the panel against the real worker.
import { defineCheck } from 'orca/testing'
import { EXPIRED, REMOTE, SIGNED_IN, SIGNED_OUT } from './fixtures/status.ts'

export default defineCheck({
  signedOut: { requests: { 'loom.status': () => SIGNED_OUT } },
  signedIn: { requests: { 'loom.status': () => SIGNED_IN } },
  expired: { requests: { 'loom.status': () => EXPIRED } },
  remoteWorkspace: { requests: { 'loom.status': () => REMOTE } }
})
