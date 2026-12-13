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

const PERSONAL = 'personal'

const status = atom<LoomStatus | null>(null)
const error = atom<string | null>(null)
const message = atom<string | null>(null)
/** The graph chosen in the Select, before "Use" is pressed. */
const choice = atom<string | null>(null)

async function load(refresh = false): Promise<void> {
  try {
    set(status, await plugin.request('loom.status', { refresh }))
    set(error, null)
  } catch (e) {
    set(error, e instanceof Error ? e.message : 'The Loom worker did not answer.')
  }
}

async function pick(clear = false): Promise<void> {
  const s = read(status)
  const wanted = read(choice) ?? s?.picked ?? s?.graph ?? PERSONAL
  try {
    const answer = await plugin.request('loom.pickGraph', { graph: wanted === PERSONAL ? null : wanted, clear })
    set(status, answer.status)
    set(message, answer.message)
    set(choice, null)
  } catch (e) {
    set(message, e instanceof Error ? e.message : 'The graph could not be picked.')
  }
}

/** Opens Loom's login page. Only from a press: Orca refuses openExternal otherwise. */
async function logIn(): Promise<void> {
  const url = read(status)?.loginUrl
  if (!url) return
  const result = await shell.openExternal(url)
  if (!result.opened) set(message, 'The login page was not opened.')
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('loom.status', (payload) => set(status, payload)))
  void load()
}

function connectionText(s: LoomStatus): { text: string; tone: 'success' | 'warning' | 'danger' } {
  switch (s.connection) {
    case 'connected':
      return { text: 'Signed in', tone: 'success' }
    case 'reconnect_needed':
      return { text: 'Sign-in expired', tone: 'danger' }
    case 'config_error':
      return { text: 'config.json is unreadable', tone: 'danger' }
    default:
      return { text: 'Not signed in', tone: 'warning' }
  }
}

function modeText(mode: LoomStatus['graphMode']): string {
  if (mode === 'loom-yml') return "Writes the workspace's .loom.yml, as /loom-memory:switch does. New sessions use it."
  if (mode === 'env') return 'Starts new agents with LOOM_MEMORY_GRAPH set. loom-memory does not read it yet.'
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
        {failed ? <Callout tone="danger" title="No status">{failed}</Callout> : <Skeleton lines={4} label="Reading Loom status" />}
      </Stack>
    )
  }
  const connection = connectionText(s)
  const signedIn = s.connection === 'connected'
  const options = (s.graphs ?? []).map((g) => ({
    value: g.slug ?? PERSONAL,
    label: g.slug ? `${g.label}${g.isOrgDefault ? '' : ` · ${g.slug}`}` : 'Personal'
  }))
  const selected = read(choice) ?? s.picked ?? s.graph ?? PERSONAL
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Loom</Heading>
        <IconButton icon="refresh" label="Refresh" variant="ghost" onPress={() => load(true)} />
      </Row>

      {!signedIn ? (
        <Callout tone={connection.tone === 'danger' ? 'danger' : 'warning'} title={connection.text}>
          <Stack gap="sm">
            <Text>Capture and recall are off until you sign in.</Text>
            <Row>
              <Button icon="open-external" onPress={logIn}>
                Log in
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      <KeyValue
        label="Account"
        items={[
          { label: 'Status', value: connection.text, tone: connection.tone },
          { label: 'Account', value: s.accountName ?? s.userId ?? '-' },
          { label: 'Server', value: s.apiUrl, code: true }
        ]}
      />

      <KeyValue
        label="This workspace"
        items={[
          { label: 'Workspace', value: s.workspace?.name ?? 'none focused' },
          { label: 'Captures to', value: s.graph ?? 'personal', tone: 'accent' },
          {
            label: '.loom.yml',
            value: s.workspace && !s.workspace.local ? 'on another host' : (s.loomYml?.file ?? 'none (personal)'),
            code: Boolean(s.loomYml?.file)
          },
          { label: 'Queued here', value: s.queue.events ?? '-' },
          { label: 'Queued in all graphs', value: s.queue.allEvents ?? '-' }
        ]}
      />
      <Row gap="xs">
        <Text muted size="sm">
          Last upload
        </Text>
        {s.queue.lastUpload ? <RelativeTime at={s.queue.lastUpload} muted /> : <Text size="sm">none yet</Text>}
      </Row>
      {s.queue.error ? <Text tone="warning" size="sm">{s.queue.error}</Text> : null}
      {s.loomYml?.error ? <Text tone="warning" size="sm">{s.loomYml.error}</Text> : null}

      {signedIn ? (
        <Stack gap="sm">
          <Heading level={3}>Graph for this workspace</Heading>
          {options.length ? (
            <Select
              label="Graph"
              value={selected}
              options={options}
              disabled={!s.workspace || s.graphMode === 'off'}
              onChange={(value) => set(choice, value)}
            />
          ) : (
            <Text muted size="sm">{s.graphsError ?? 'The graph list is not loaded.'}</Text>
          )}
          <Row gap="xs">
            <Button
              disabled={!s.workspace || s.graphMode === 'off' || !options.length}
              onPress={() => pick()}
            >
              Use for this workspace
            </Button>
            {s.picked ? (
              <Button variant="ghost" onPress={() => pick(true)}>
                Clear pick
              </Button>
            ) : null}
          </Row>
          <Text muted size="xs">{modeText(s.graphMode)}</Text>
        </Stack>
      ) : null}

      {note ? <Text size="sm">{note}</Text> : null}
      <Text muted size="xs">
        Read from {s.home}
      </Text>
    </Stack>
  )
}
