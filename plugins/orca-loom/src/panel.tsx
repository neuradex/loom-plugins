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
  RelativeTime,
  Row,
  Select,
  set,
  shell,
  Skeleton,
  Stack,
  Text,
  type PanelContext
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

/** Loom's login page. Fixed: the worker sends the panel no URL from settings or config. */
export const LOGIN_URL = 'https://withloom.ai/login'

/** Opens Loom's login page. Only from a press: Orca refuses openExternal otherwise. */
async function logIn(): Promise<void> {
  const result = await shell.openExternal(LOGIN_URL)
  if (!result.opened) set(message, 'The login page was not opened.')
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('loom.status', accept))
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

function modeText(s: LoomStatus): string {
  if (s.graphMode === 'env') return 'Should start new agents here with LOOM_MEMORY_GRAPH set, and LOOM_MEMORY_GRAPH_ROOT to this workspace’s real path (not yet checked on a real Orca launch). loom-memory 0.6.0 uses the graph inside that folder.'
  return 'Graph selection is off in Settings.'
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
  const canLogIn = s.connection !== 'connected' && s.connection !== 'expired'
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
                  Opens the Loom website. Connecting loom-memory itself still goes through an agent's /mcp sign-in.
                </Text>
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
          <RelativeTime at={s.queue.lastUpload} muted />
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
          <RelativeTime at={s.queue.lastUploadAny} muted />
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
