// The Loom sidebar panel. It has no network and no files: every fact comes from the worker
// (src/worker.ts) through plugin.request, and the worker posts a fresh status when it reads one.
// Visible sentences come from src/i18n.ts. The worker's own text is a stable code, drawn here.
import {
  atom,
  Box,
  Button,
  Callout,
  Code,
  env,
  Heading,
  IconButton,
  KeyValue,
  plugin,
  read,
  Row,
  Select,
  set,
  settings,
  shell,
  Skeleton,
  Stack,
  Text,
  type PanelContext,
  type PluginRequests
} from 'orca'
import {
  CONFIG_HELP,
  OTHER_COMPUTER_NOTE,
  REJECTED_HELP,
  relativeTime,
  resolveLang,
  runtimeLocale,
  say,
  type Lang
} from './i18n.ts'

export { CONFIG_HELP, OTHER_COMPUTER_NOTE, REJECTED_HELP }

/** The Select value for personal memory. Graph slugs never contain ':', so none can be it. */
export const PERSONAL = ':personal'

const status = atom<LoomStatus | null>(null)
const error = atom<string | null>(null)
const message = atom<string | null>(null)
/** The graph chosen in the Select, before "Use" is pressed, for the workspace it was chosen in. */
const choice = atom<{ workspaceId: string; value: string } | null>(null)
/** Plugin setting `language`: auto, or en, ko, ja. auto until the setting has been read. */
const languageSetting = atom('auto')

/** Orca's UI language, when this build of the panel API exposes it. */
function orcaLocale(): string {
  try {
    const value = env.locale
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

/** Language of this render: the setting, else Orca's UI language, else where the panel runs. */
function panelLang(): Lang {
  return resolveLang({ setting: read(languageSetting), orca: orcaLocale(), runtime: runtimeLocale() })
}

/** Keeps the newest status: an older read that finishes late is dropped. */
function accept(next: LoomStatus): void {
  const current = read(status)
  if (current && next.seq < current.seq) return
  set(status, next)
  if (!canSignIn(next)) set(loginNote, null)
}

async function load(refresh = false): Promise<void> {
  try {
    accept(await plugin.request('loom.status', { refresh, language: panelLang(), orcaLocale: orcaLocale() }))
    set(error, null)
  } catch {
    set(error, 'panel.noAnswer')
  }
}

/** Reads the language setting and, when it changes the language, asks the worker to follow. */
async function syncLanguage(): Promise<void> {
  let value = 'auto'
  try {
    const got = await settings.get('language')
    if (typeof got === 'string' && got) value = got
  } catch {
    return
  }
  const before = panelLang()
  if (read(languageSetting) !== value) set(languageSetting, value)
  if (panelLang() !== before) await load()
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
    set(message, answer.message === 'pick.saved' ? null : answer.message)
    set(choice, null)
  } catch {
    set(message, 'panel.pickFailed')
  }
}

/** What the sign-in says under Log in: a code or an unknown sentence, never the link. */
const loginNote = atom<string | null>(null)
/** Log in is offered only where loom-memory's login can sign in: signed out, or a sign-in it
 * marked for renewal. Not for a sign-in Loom refuses (loom-memory 0.4.6 still counts it as signed
 * in and would not start a new one) or an unreadable config.json: those show what repairs them. */
const canSignIn = (s: LoomStatus) => s.connection === 'not_connected' || s.connection === 'reconnect_needed'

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
    answer = key ? await plugin.request('loom.loginLink', { key }) : { kind: 'error', message: 'login.pressAgain' }
  } catch {
    answer = { kind: 'error', message: 'login.workerSilent' }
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
  set(loginNote, opened === null ? 'login.ready' : opened.opened ? 'login.browser' : 'login.notOpened')
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('loom.status', accept))
  ctx.subscriptions.push(plugin.on('loom.loginKey', ({ key }) => (pressKey = key)))
  try {
    const sub = settings.onDidChange(() => {
      void syncLanguage()
    })
    if (sub) ctx.subscriptions.push(sub)
  } catch {
    // A host without settings keeps Orca's language, or the locale where the panel runs.
  }
  void syncLanguage()
  armLogin()
  void load()
}

function connectionText(lang: Lang, s: LoomStatus): { text: string; tone: 'success' | 'warning' | 'danger' } {
  switch (s.connection) {
    case 'connected':
      return { text: say(lang, 'connection.connected'), tone: 'success' }
    case 'expired':
      return { text: say(lang, 'connection.expired'), tone: 'warning' }
    case 'rejected':
      return { text: say(lang, 'connection.rejected'), tone: 'danger' }
    case 'reconnect_needed':
      return { text: say(lang, 'connection.reconnect'), tone: 'danger' }
    case 'config_error':
      return { text: say(lang, 'connection.config'), tone: 'danger' }
    default:
      return { text: say(lang, 'connection.signedOut'), tone: 'warning' }
  }
}

function approval(lang: Lang, notice: LoomStatus['codex']) {
  if (!notice) return null
  const { kind, modified, checked } = notice
  const now = Date.now()
  if (checked > now || now - checked >= 7 * 86_400_000) return null
  // Orca does not expose word-break. Join Korean syllables only while drawing
  // this notice, leaving the command strings and translation catalog untouched.
  const label = (key: string, vars?: Record<string, string>) => {
    const text = say(lang, key, vars)
    return lang === 'ko' ? text.replace(/(?<=[가-힣A-Za-z])(?=[가-힣])/g, '\u2060') : text
  }
  if (kind === 'approved') {
    return (
      <Row gap="xs">
        <Text size="xs" tone="success">✓</Text>
        <Text size="xs" muted>{label('codex.approved')}</Text>
      </Row>
    )
  }
  const step = (number: string, key: string, command?: string) => {
    const [before, after] = label(key).split('{command}')
    return (
      <Row align="start" gap="xs">
        <Box shrink={false}><Text>{number}</Text></Box>
        <Text>{before}{command ? <Code>{command}</Code> : null}{after}</Text>
      </Row>
    )
  }
  return (
    <Callout tone="warning" title={label(kind === 'all' ? 'codex.all' : 'codex.recall')}>
      <Stack gap="xs">
        <Text>{label(modified ? 'codex.modified' : 'codex.waiting')}</Text>
        <Stack gap="none">
          {step('1.', 'codex.run', 'codex')}
          {/* Keep the startup menu name together in Orca's inline Code. */}
          {step('2.', 'codex.review', 'Review\u00a0hooks')}
          {step('3.', 'codex.start')}
        </Stack>
        <Text muted size="xs">{label('codex.asOf', { when: relativeTime(checked, now, lang) })}</Text>
      </Stack>
    </Callout>
  )
}

export default function Panel() {
  const lang = panelLang()
  const s = read(status)
  const failed = read(error)
  const note = read(message)
  if (!s) {
    return (
      <Stack gap="md">
        <Heading>Loom</Heading>
        {failed ? (
          <Callout tone="danger" title={say(lang, 'noStatus')}>
            {say(lang, failed)}
          </Callout>
        ) : (
          <Skeleton lines={4} label={say(lang, 'loading')} />
        )}
      </Stack>
    )
  }
  const connection = connectionText(lang, s)
  const signedIn = s.connection === 'connected'
  const canLogIn = canSignIn(s)
  const loginText = read(loginNote)
  const options = (s.graphs ?? []).map((g) => ({
    value: toValue(g.slug),
    label: g.slug ? `${g.label}${g.isOrgDefault ? '' : ` · ${g.slug}`}` : say(lang, 'word.personal')
  }))
  const where = s.destination.known ? (s.destination.graph ?? say(lang, 'word.personalLower')) : say(lang, 'word.unknown')
  const blocked = !s.workspace || s.graphMode === 'off' || !options.length
  const when = (at: number) => relativeTime(at, Date.now(), lang)
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Loom</Heading>
        <IconButton icon="refresh" label={say(lang, 'refresh')} variant="ghost" onPress={() => load(true)} />
      </Row>

      {approval(lang, s.codex)}

      {!signedIn ? (
        <Callout tone={connection.tone === 'danger' ? 'danger' : 'warning'} title={connection.text}>
          <Stack gap="sm">
            <Text>
              {s.connection === 'expired'
                ? say(lang, 'body.expired')
                : s.connection === 'rejected'
                  ? say(lang, 'body.rejected')
                  : s.connection === 'config_error'
                    ? say(lang, 'body.config')
                    : say(lang, 'body.captureOff')}
            </Text>
            {canLogIn ? (
              <Stack gap="xs">
                <Row>
                  <Button icon="open-external" onPress={logIn}>
                    {say(lang, 'login.button')}
                  </Button>
                </Row>
                <Text muted size="xs">
                  {say(lang, 'login.hint')}
                </Text>
                <Text size="xs">{say(lang, 'login.other')}</Text>
                {s.devCli ? (
                  <Text size="xs" tone="warning">
                    {say(lang, 'login.dev')}
                  </Text>
                ) : null}
                {loginText ? (
                  <Text size="xs">{say(lang, loginText)}</Text>
                ) : null}
              </Stack>
            ) : null}
          </Stack>
        </Callout>
      ) : null}

      <KeyValue
        label={say(lang, 'section.account')}
        items={[
          { label: say(lang, 'field.status'), value: connection.text, tone: connection.tone },
          { label: say(lang, 'field.account'), value: s.accountName ?? s.userId ?? '-' },
          { label: say(lang, 'field.server'), value: s.apiOrigin ?? say(lang, 'word.notSet'), code: Boolean(s.apiOrigin) }
        ]}
      />

      <KeyValue
        label={say(lang, 'section.workspace')}
        items={[
          { label: say(lang, 'field.workspace'), value: s.workspace?.name ?? say(lang, 'word.noneFocused') },
          { label: say(lang, 'field.capture'), value: where, tone: s.destination.known ? 'accent' : 'warning' },
          {
            label: '.loom.yml',
            value: s.loomYml === null ? say(lang, 'word.notReadable') : (s.loomYml.file ?? say(lang, 'word.none')),
            code: Boolean(s.loomYml?.file)
          },
          { label: say(lang, 'field.queuedHere'), value: s.queue.events ?? '-' },
          { label: say(lang, 'field.queuedAll'), value: s.queue.allEvents ?? '-' }
        ]}
      />
      {!s.destination.known ? (
        <Text tone="warning" size="sm">
          {say(lang, s.destination.reason)}
        </Text>
      ) : null}
      <Row gap="xs" wrap>
        <Text muted size="sm">
          {say(lang, 'field.lastHere')}
        </Text>
        {s.queue.events === null ? (
          <Text size="sm">{say(lang, 'word.unknown')}</Text>
        ) : s.queue.lastUpload ? (
          <Text size="sm" muted>
            {when(s.queue.lastUpload)}
          </Text>
        ) : (
          <Text size="sm">{say(lang, 'word.noneYet')}</Text>
        )}
      </Row>
      <Row gap="xs" wrap>
        <Text muted size="sm">
          {say(lang, 'field.lastAny')}
        </Text>
        {s.queue.allEvents === null ? (
          <Text size="sm">{say(lang, 'word.unknown')}</Text>
        ) : s.queue.lastUploadAny ? (
          <Text size="sm" muted>
            {when(s.queue.lastUploadAny)}
          </Text>
        ) : (
          <Text size="sm">{say(lang, 'word.noneYet')}</Text>
        )}
      </Row>
      {s.queue.error ? (
        <Text tone="warning" size="sm">
          {say(lang, s.queue.error)}
        </Text>
      ) : null}
      <Text muted size="xs">
        {say(lang, 'note.running')}
      </Text>

      {signedIn ? (
        <Stack gap="sm">
          <Heading level={3}>{say(lang, 'section.graph')}</Heading>
          {options.length ? (
            <Select
              label={say(lang, 'field.graph')}
              value={selectedValue(s)}
              options={options}
              disabled={!s.workspace || s.graphMode === 'off'}
              onChange={(value) => s.workspace && set(choice, { workspaceId: s.workspace.id, value })}
            />
          ) : null}
          {s.graphsError ? (
            <Text tone="warning" size="sm">
              {say(lang, s.graphsError)}
            </Text>
          ) : null}
          <Row gap="xs">
            <Button disabled={blocked} onPress={() => pick()}>
              {say(lang, 'button.use')}
            </Button>
            {s.picked ? (
              <Button variant="ghost" onPress={() => pick(true)}>
                {say(lang, 'button.clear')}
              </Button>
            ) : null}
          </Row>
          {s.graphMode === 'off' ? <Text muted size="xs">{say(lang, 'mode.off')}</Text> : null}
        </Stack>
      ) : s.graphsError ? (
        <Text tone="warning" size="sm">
          {say(lang, s.graphsError)}
        </Text>
      ) : null}

      {note ? <Text size="sm">{say(lang, note)}</Text> : null}
    </Stack>
  )
}
