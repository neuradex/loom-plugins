// The Loom sidebar panel. It has no network and no files: every fact comes from the worker
// (src/worker.ts) through plugin.request, and the worker posts a fresh status when it reads one.
import {
  atom,
  Button,
  Callout,
  Heading,
  IconButton,
  KeyValue,
  plugin,
  read,
  Row,
  Select,
  set,
  shell,
  Skeleton,
  Stack,
  Text,
  type PanelContext,
  type PluginRequests
} from 'orca'

/** The Select value for personal memory. Graph slugs never contain ':', so none can be it. */
export const PERSONAL = ':personal'

const status = atom<LoomStatus | null>(null)
const error = atom<string | null>(null)
const message = atom<string | null>(null)
/** The graph chosen in the Select, before "Use" is pressed, for the workspace it was chosen in. */
const choice = atom<{ workspaceId: string; value: string } | null>(null)

/** Keeps the newest status: an older read that finishes late is dropped. */
function accept(next: LoomStatus): void {
  const current = read(status)
  if (current && next.seq < current.seq) return
  set(status, next)
  if (!canSignIn(next)) set(loginNote, null)
}

async function load(refresh = false): Promise<void> {
  try {
    accept(await plugin.request('loom.status', { refresh }))
    set(error, null)
  } catch {
    set(error, 'The Loom worker did not answer.')
  }
}

const toValue = (graph: string | null) => graph ?? PERSONAL
const fromValue = (value: string) => (value === PERSONAL ? null : value)

function selectedValue(s: LoomStatus): string {
  const drafted = read(choice)
  if (drafted && drafted.workspaceId === s.workspace?.id) return drafted.value
  if (s.picked) return toValue(s.picked.graph)
  return s.destination.known ? toValue(s.destination.graph) : PERSONAL
}

async function pick(clear = false): Promise<void> {
  const s = read(status)
  const workspaceId = s?.workspace?.id
  if (!s || !workspaceId) return
  try {
    const answer = await plugin.request('loom.pickGraph', { workspaceId, graph: fromValue(selectedValue(s)), clear })
    accept(answer.status)
    set(message, answer.message)
    set(choice, null)
  } catch {
    set(message, 'The graph could not be picked.')
  }
}

/** What the sign-in says under Log in: a fixed sentence, never the link. */
const loginNote = atom<string | null>(null)
/** Log in is offered only where loom-memory's login can sign in: signed out, or a sign-in it
 * marked for renewal. Not for a sign-in Loom refuses (loom-memory 0.4.6 still counts it as signed
 * in and would not start a new one) or an unreadable config.json: those show what repairs them. */
const canSignIn = (s: LoomStatus) => s.connection === 'not_connected' || s.connection === 'reconnect_needed'

/** What repairs a refused sign-in: loom-memory renews the token, or marks the sign-in for renewal
 * (then Log in appears), the next time an agent uses Loom. The panel follows by itself. */
export const REJECTED_HELP =
  'Loom refused the saved sign-in. loom-memory renews it, or asks for a new sign-in, the next time an agent uses Loom (start any agent session); this panel follows by itself, and Log in appears here if a new sign-in is needed.'
export const CONFIG_HELP = "loom-memory's config.json cannot be read. Fix it, or move it aside to sign in again; this panel follows by itself."
/** Shown with Log in. A sign-in on this machine can retire the token family another computer still uses, so that computer has to sign in again. Deferred from the login work until this release. Not re-checked with a live sign-in here. */
export const OTHER_COMPUTER_NOTE = 'Signing in here can make an existing sign-in on another computer need to sign in again.'

/** The one-use key the worker posted to this panel for its next press; kept in memory only. */
let pressKey: string | null = null
function armLogin(): void {
  void plugin.request('loom.loginKey', {}).catch(() => undefined)
}

/** Signs loom-memory in: asks the worker for the link of loom-memory's login listener (the worker
 * starts one if none is running) and opens it in the browser. Only from a press: Orca refuses
 * openExternal otherwise. The link is used here and dropped: never drawn, stored or posted. The
 * panel shows Signed in by itself once loom-memory has saved the sign-in. */
async function logIn(): Promise<void> {
  const key = pressKey
  pressKey = null
  let answer: PluginRequests['loom.loginLink']['output']
  try {
    answer = key ? await plugin.request('loom.loginLink', { key }) : { kind: 'error', message: 'Press Log in again.' }
  } catch {
    answer = { kind: 'error', message: 'The Loom worker did not answer. Press Log in again.' }
  } finally {
    armLogin()
  }
  if (answer.kind === 'connected') {
    set(loginNote, null)
    void load(true)
    return
  }
  if (answer.kind === 'error') {
    set(loginNote, answer.message)
    return
  }
  let opened: { opened: boolean; reason?: string } | null
  try {
    opened = await shell.openExternal(answer.url)
  } catch {
    // Most often the press's allowance ran out while loom-memory started its listener; that
    // listener is running now, so the next press opens at once.
    opened = null
  }
  set(
    loginNote,
    opened === null
      ? 'The sign-in is ready. Press Log in again to open it.'
      : opened.opened
        ? 'Finish signing in in the browser. This panel shows Signed in by itself when it is done.'
        : 'The login page was not opened.'
  )
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('loom.status', accept))
  ctx.subscriptions.push(plugin.on('loom.loginKey', ({ key }) => (pressKey = key)))
  armLogin()
  void load()
}

function connectionText(s: LoomStatus): { text: string; tone: 'success' | 'warning' | 'danger' } {
  switch (s.connection) {
    case 'connected':
      return { text: 'Signed in', tone: 'success' }
    case 'expired':
      return { text: 'Access token expired', tone: 'warning' }
    case 'rejected':
      return { text: 'Loom refused the sign-in', tone: 'danger' }
    case 'reconnect_needed':
      return { text: 'Sign-in needs renewing', tone: 'danger' }
    case 'config_error':
      return { text: 'config.json is not usable', tone: 'danger' }
    default:
      return { text: 'Not signed in', tone: 'warning' }
  }
}

/** What a real Orca launch of commit c7d3a9e1 showed: Personal, and no pick. */
export const LAUNCH_OBSERVED =
  'On a real launch of commit c7d3a9e1, Personal set LOOM_MEMORY_GRAPH to an empty string and LOOM_MEMORY_GRAPH_ROOT to the workspace path, and loom-memory read those variables and chose Personal. With no pick, both variables were absent.'

function modeText(s: LoomStatus): string {
  if (s.graphMode === 'env') return `Should start new agents here with LOOM_MEMORY_GRAPH set, and LOOM_MEMORY_GRAPH_ROOT to this workspace’s real path. loom-memory 0.6.0 uses the graph inside that folder. ${LAUNCH_OBSERVED}`
  return 'Graph selection is off in Settings.'
}

const RELATIVE_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 24 * 60 * 60 * 1000],
  ['month', 30 * 24 * 60 * 60 * 1000],
  ['week', 7 * 24 * 60 * 60 * 1000],
  ['day', 24 * 60 * 60 * 1000],
  ['hour', 60 * 60 * 1000],
  ['minute', 60 * 1000],
  ['second', 1000]
]

/** English relative time. This panel's sentences are English. The host RelativeTime follows the
 * operating-system locale, which drew those sentences with "0秒前". */
export function englishRelativeTime(at: number, now = Date.now()): string {
  const delta = at - now
  let unit: Intl.RelativeTimeFormatUnit = 'second'
  let size = 1000
  for (const [name, ms] of RELATIVE_UNITS) {
    if (Math.abs(delta) >= ms) {
      unit = name
      size = ms
      break
    }
  }
  let value = Math.round(delta / size)
  // A negative zero is "0 seconds ago". A positive zero is "in 0 seconds".
  if (value === 0 && delta <= 0) value = -0
  return new Intl.RelativeTimeFormat('en', { numeric: 'always', style: 'long' }).format(value, unit)
}

export default function Panel() {
  const s = read(status)
  const failed = read(error)
  const note = read(message)
  if (!s) {
    return (
      <Stack gap="md">
        <Heading>Loom</Heading>
        {failed ? (
          <Callout tone="danger" title="No status">
            {failed}
          </Callout>
        ) : (
          <Skeleton lines={4} label="Reading Loom status" />
        )}
      </Stack>
    )
  }
  const connection = connectionText(s)
  const signedIn = s.connection === 'connected'
  const canLogIn = canSignIn(s)
  const loginText = read(loginNote)
  const options = (s.graphs ?? []).map((g) => ({
    value: toValue(g.slug),
    label: g.slug ? `${g.label}${g.isOrgDefault ? '' : ` · ${g.slug}`}` : 'Personal'
  }))
  const where = s.destination.known ? (s.destination.graph ?? 'personal') : 'unknown'
  const blocked = !s.workspace || s.graphMode === 'off' || !options.length
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Loom</Heading>
        <IconButton icon="refresh" label="Refresh" variant="ghost" onPress={() => load(true)} />
      </Row>

      {!signedIn ? (
        <Callout tone={connection.tone === 'danger' ? 'danger' : 'warning'} title={connection.text}>
          <Stack gap="sm">
            <Text>
              {s.connection === 'expired'
                ? 'loom-memory renews it the next time an agent uses Loom; capture is queued meanwhile.'
                : s.connection === 'rejected'
                  ? REJECTED_HELP
                  : s.connection === 'config_error'
                    ? CONFIG_HELP
                    : 'Capture and recall are off until you sign in.'}
            </Text>
            {canLogIn ? (
              <Stack gap="xs">
                <Row>
                  <Button icon="open-external" onPress={logIn}>
                    Log in
                  </Button>
                </Row>
                <Text muted size="xs">
                  Signs loom-memory in on this machine: opens Loom's sign-in in the browser.
                </Text>
                <Text size="xs">{OTHER_COMPUTER_NOTE}</Text>
                {s.devCli ? (
                  <Text size="xs" tone="warning">
                    Development: Log in runs the loom-memory LOOM_MEMORY_CLI names, not the one Claude Code enabled.
                  </Text>
                ) : null}
                {loginText ? <Text size="xs">{loginText}</Text> : null}
              </Stack>
            ) : null}
          </Stack>
        </Callout>
      ) : null}

      <KeyValue
        label="Account"
        items={[
          { label: 'Status', value: connection.text, tone: connection.tone },
          { label: 'Account', value: s.accountName ?? s.userId ?? '-' },
          { label: 'Server', value: s.apiOrigin ?? 'not set', code: Boolean(s.apiOrigin) }
        ]}
      />

      <KeyValue
        label="This workspace"
        items={[
          { label: 'Workspace', value: s.workspace?.name ?? 'none focused' },
          { label: 'New sessions capture to', value: where, tone: s.destination.known ? 'accent' : 'warning' },
          {
            label: '.loom.yml',
            value: s.loomYml === null ? 'not readable from here' : (s.loomYml.file ?? 'none'),
            code: Boolean(s.loomYml?.file)
          },
          { label: 'Queued here', value: s.queue.events ?? '-' },
          { label: 'Queued in all graphs', value: s.queue.allEvents ?? '-' }
        ]}
      />
      {!s.destination.known ? (
        <Text tone="warning" size="sm">
          {s.destination.reason}
        </Text>
      ) : null}
      <Row gap="xs">
        <Text muted size="sm">
          Last upload here
        </Text>
        {s.queue.events === null ? (
          <Text size="sm">unknown</Text>
        ) : s.queue.lastUpload ? (
          <Text size="sm" muted>
            {englishRelativeTime(s.queue.lastUpload)}
          </Text>
        ) : (
          <Text size="sm">none yet</Text>
        )}
      </Row>
      <Row gap="xs">
        <Text muted size="sm">
          Last upload, any graph
        </Text>
        {s.queue.allEvents === null ? (
          <Text size="sm">unknown</Text>
        ) : s.queue.lastUploadAny ? (
          <Text size="sm" muted>
            {englishRelativeTime(s.queue.lastUploadAny)}
          </Text>
        ) : (
          <Text size="sm">none yet</Text>
        )}
      </Row>
      {s.queue.error ? (
        <Text tone="warning" size="sm">
          {s.queue.error}
        </Text>
      ) : null}
      <Text muted size="xs">
        Sessions already running keep the graph they started with.
      </Text>

      {signedIn ? (
        <Stack gap="sm">
          <Heading level={3}>Graph for this workspace</Heading>
          {options.length ? (
            <Select
              label="Graph"
              value={selectedValue(s)}
              options={options}
              disabled={!s.workspace || s.graphMode === 'off'}
              onChange={(value) => s.workspace && set(choice, { workspaceId: s.workspace.id, value })}
            />
          ) : null}
          {s.graphsError ? (
            <Text tone="warning" size="sm">
              {s.graphsError}
            </Text>
          ) : null}
          <Row gap="xs">
            <Button disabled={blocked} onPress={() => pick()}>
              Use for this workspace
            </Button>
            {s.picked ? (
              <Button variant="ghost" onPress={() => pick(true)}>
                Clear pick
              </Button>
            ) : null}
          </Row>
          <Text muted size="xs">
            {modeText(s)}
          </Text>
        </Stack>
      ) : s.graphsError ? (
        <Text tone="warning" size="sm">
          {s.graphsError}
        </Text>
      ) : null}

      {note ? <Text size="sm">{note}</Text> : null}
      <Text muted size="xs">
        Read from {s.home}
      </Text>
    </Stack>
  )
}
