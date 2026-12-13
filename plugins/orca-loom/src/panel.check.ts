// `orca plugin check` renders the panel once per scenario. `requests` stubs the worker, so a
// scenario never reads this machine's ~/.loom.
import { defineCheck } from 'orca/testing'
import { REMOTE, SIGNED_IN, SIGNED_OUT } from './fixtures/status.ts'

export default defineCheck({
  signedOut: { requests: { 'loom.status': () => SIGNED_OUT } },
  signedIn: { requests: { 'loom.status': () => SIGNED_IN } },
  remoteWorkspace: { requests: { 'loom.status': () => REMOTE } }
})
