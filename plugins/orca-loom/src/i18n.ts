// Languages the Loom panel speaks. Orca's UI language wins when it is one of these; otherwise the
// locale where the panel runs does; anything else is English. A setting may override. Worker text
// that the panel shows is a stable code from this file, and the panel draws it. Unknown text is
// left as it is: this file does not translate English sentences it happens to see.
export type Lang = 'en' | 'ko' | 'ja'

const LANGS: readonly Lang[] = ['en', 'ko', 'ja']

/** The language subtag when `tag` is English, Korean or Japanese, ignoring region. */
export function matchLang(tag: string | null | undefined): Lang | null {
  if (!tag) return null
  const primary = tag.trim().toLowerCase().split(/[-_]/)[0]
  return primary === 'en' || primary === 'ko' || primary === 'ja' ? primary : null
}

/**
 * Which language the person sees.
 * An explicit en, ko or ja setting wins. Otherwise Orca's UI language, when Orca gives one:
 * a language this panel does not speak is English, not the machine locale. When Orca gives
 * nothing, the locale where the panel runs is used the same way.
 */
export function resolveLang(input: { setting?: string | null; orca?: string | null; runtime?: string | null }): Lang {
  const setting = input.setting?.trim()
  if (setting && setting !== 'auto') {
    const picked = matchLang(setting)
    if (picked) return picked
  }
  if (input.orca && input.orca.trim()) return matchLang(input.orca) ?? 'en'
  return matchLang(input.runtime) ?? 'en'
}

/** The locale of the JavaScript realm the caller is running in. */
export function runtimeLocale(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || 'en'
  } catch {
    return 'en'
  }
}

/** What a real Orca launch of commit c7d3a9e1 showed: Personal, and no pick. */
export const LAUNCH_OBSERVED =
  'On a real launch of commit c7d3a9e1, Personal set LOOM_MEMORY_GRAPH to an empty string and LOOM_MEMORY_GRAPH_ROOT to the workspace path, and loom-memory read those variables and chose Personal. With no pick, both variables were absent.'

/** What repairs a refused sign-in. The panel follows by itself. */
export const REJECTED_HELP =
  'Loom refused the saved sign-in. loom-memory renews it, or asks for a new sign-in, the next time an agent uses Loom (start any agent session); this panel follows by itself, and Log in appears here if a new sign-in is needed.'

export const CONFIG_HELP =
  "loom-memory's config.json cannot be read. Fix it, or move it aside to sign in again; this panel follows by itself."

/** Shown with Log in. A sign-in here can retire the token family another computer still uses. */
export const OTHER_COMPUTER_NOTE =
  'Signing in here can make an existing sign-in on another computer need to sign in again.'

const modeEnvEn =
  'Should start new agents here with LOOM_MEMORY_GRAPH set, and LOOM_MEMORY_GRAPH_ROOT to this workspace\u2019s real path. loom-memory 0.6.0 uses the graph inside that folder. ' +
  LAUNCH_OBSERVED

/** Codes the worker puts in status, pick replies and login errors. The values are the codes. */
export const code = {
  destNoWorkspace: 'dest.noWorkspace',
  destNotListed: 'dest.notListed',
  destRemote: 'dest.remote',
  credLoomYml: 'cred.loomYml',
  credDestination: 'cred.destination',
  projectNotAbsolute: 'project.notAbsolute',
  projectUnreadable: 'project.unreadable',
  projectGraphType: 'project.graphType',
  queueNoSqlite: 'queue.noSqlite',
  queueUnreadable: 'queue.unreadable',
  queueWorkspace: 'queue.workspace',
  queuePartial: 'queue.partial',
  graphsUnreachable: 'graphs.unreachable',
  graphsRejected: 'graphs.rejected',
  graphsHttp: 'graphs.http',
  graphsBadAnswer: 'graphs.badAnswer',
  graphsExpired: 'graphs.expired',
  loginNoCli: 'login.noCli',
  loginManyCli: 'login.manyCli',
  loginOutsideCli: 'login.outsideCli',
  loginDevCli: 'login.devCli',
  loginManyInstalls: 'login.manyInstalls',
  loginOldCli: 'login.oldCli',
  loginNoLink: 'login.noLink',
  loginRejected: 'login.rejected',
  loginConfigError: 'login.configError',
  pickNotListedNamed: 'pick.notListedNamed',
  pickFocusMoved: 'pick.focusMoved',
  pickNewer: 'pick.newer',
  pickCleared: 'pick.cleared',
  pickUnlisted: 'pick.unlisted',
  pickOff: 'pick.off',
  pickBadSlug: 'pick.badSlug',
  pickSignedOut: 'pick.signedOut',
  pickNoAccount: 'pick.noAccount',
  pickCredential: 'pick.credential',
  pickListFailed: 'pick.listFailed',
  pickNotInList: 'pick.notInList',
  pickSigninChanged: 'pick.signinChanged',
  pickReplaced: 'pick.replaced',
  pickNotKept: 'pick.notKept',
  pickStuck: 'pick.stuck',
  pickFailed: 'pick.failed',
  pickSaved: 'pick.saved'
} as const

const en = {
  refresh: 'Refresh',
  loading: 'Reading Loom status',
  noStatus: 'No status',
  'panel.noAnswer': 'The Loom worker did not answer.',
  'panel.pickFailed': 'The graph could not be picked.',
  'connection.connected': 'Signed in',
  'connection.expired': 'Access token expired',
  'connection.rejected': 'Loom refused the sign-in',
  'connection.reconnect': 'Sign-in needs renewing',
  'connection.config': 'config.json is not usable',
  'connection.signedOut': 'Not signed in',
  'body.expired': 'loom-memory renews it the next time an agent uses Loom; capture is queued meanwhile.',
  'body.captureOff': 'Capture and recall are off until you sign in.',
  'body.rejected': REJECTED_HELP,
  'body.config': CONFIG_HELP,
  'login.button': 'Log in',
  'login.hint': "Signs loom-memory in on this machine: opens Loom's sign-in in the browser.",
  'login.other': OTHER_COMPUTER_NOTE,
  'login.dev': 'Development: Log in runs the loom-memory LOOM_MEMORY_CLI names, not the one Claude Code enabled.',
  'login.pressAgain': 'Press Log in again.',
  'login.workerSilent': 'The Loom worker did not answer. Press Log in again.',
  'login.ready': 'The sign-in is ready. Press Log in again to open it.',
  'login.browser': 'Finish signing in in the browser. This panel shows Signed in by itself when it is done.',
  'login.notOpened': 'The login page was not opened.',
  'section.account': 'Account',
  'field.status': 'Status',
  'field.account': 'Account',
  'field.server': 'Server',
  'word.notSet': 'not set',
  'section.workspace': 'This workspace',
  'field.workspace': 'Workspace',
  'word.noneFocused': 'none focused',
  'field.capture': 'New sessions capture to',
  'word.personal': 'Personal',
  'word.personalLower': 'personal',
  'word.unknown': 'unknown',
  'word.notReadable': 'not readable from here',
  'word.none': 'none',
  'field.queuedHere': 'Queued here',
  'field.queuedAll': 'Queued in all graphs',
  'field.lastHere': 'Last upload here',
  'field.lastAny': 'Last upload, any graph',
  'word.noneYet': 'none yet',
  'note.running': 'Sessions already running keep the graph they started with.',
  'section.graph': 'Graph for this workspace',
  'field.graph': 'Graph',
  'button.use': 'Use for this workspace',
  'button.clear': 'Clear pick',
  'mode.off': 'Graph selection is off in Settings.',
  'mode.env': modeEnvEn,
  'launch.observed': LAUNCH_OBSERVED,
  'note.readFrom': 'Read from {home}',
  'bar.ok': 'Loom: {account} \u00b7 {where}',
  'bar.signedIn': 'signed in',
  'bar.expired': 'Loom: the access token has expired; it renews the next time an agent uses Loom.',
  'bar.signedOut': 'Loom is not signed in. Open the Loom panel to log in.',
  'cmd.not_connected': 'Loom: not connected.',
  'cmd.expired': 'Loom: expired.',
  'cmd.rejected': 'Loom: rejected.',
  'cmd.reconnect_needed': 'Loom: reconnect needed.',
  'cmd.config_error': 'Loom: config error.',
  'cmd.connected': 'Loom: {account} \u00b7 graph {where} \u00b7 {queued} queued',
  [code.destNoWorkspace]: 'No workspace is focused.',
  [code.destNotListed]: 'Orca does not list that workspace.',
  [code.destRemote]: 'This workspace is not on this machine, so its .loom.yml cannot be read from here.',
  [code.credLoomYml]: 'The graph in .loom.yml looks like a credential, so it is not shown.',
  [code.credDestination]: 'The graph this workspace captures to looks like a credential, so it is not shown.',
  [code.projectNotAbsolute]: 'not an absolute path',
  [code.projectUnreadable]: '.loom.yml cannot be read; loom-memory pauses capture until it is repaired',
  [code.projectGraphType]: '.loom.yml graph is not a string; loom-memory pauses capture until it is repaired',
  [code.queueNoSqlite]: 'node:sqlite is not available in this worker runtime',
  [code.queueUnreadable]: 'loom-memory\u2019s queue could not be read',
  [code.queueWorkspace]: 'This workspace\u2019s queue could not be read',
  [code.queuePartial]: 'Part of loom-memory\u2019s queue could not be read',
  [code.graphsUnreachable]: 'Loom could not be reached.',
  [code.graphsRejected]: 'Loom refused the saved sign-in. Sign in again.',
  [code.graphsHttp]: 'Loom answered HTTP {status}.',
  [code.graphsBadAnswer]: 'Loom sent an answer this plugin cannot read.',
  [code.graphsExpired]: 'The access token has expired; loom-memory renews it the next time an agent uses Loom.',
  [code.loginNoCli]: 'loom-memory is not enabled in Claude Code. Install and enable the loom-memory plugin there, then try again.',
  [code.loginManyCli]: 'More than one loom-memory is enabled in Claude Code, so none is run. Leave one enabled, then try again.',
  [code.loginOutsideCli]: "The enabled loom-memory is not inside Claude Code's plugin cache, so it is not run.",
  [code.loginDevCli]: 'LOOM_MEMORY_CLI does not name an existing cli.js by its full path.',
  [code.loginManyInstalls]:
    'Claude Code lists more than one install of the enabled loom-memory, so none is run. Reinstall loom-memory in Claude Code, then try again.',
  [code.loginOldCli]: 'This loom-memory cannot sign in from Orca. Update the loom-memory plugin to 0.4.6 or later.',
  [code.loginNoLink]: 'loom-memory could not prepare a login link. Check the network connection and press Log in again.',
  [code.loginRejected]:
    'Loom still refuses the saved sign-in. loom-memory renews it, or asks for a new sign-in, the next time an agent uses Loom; this panel follows by itself, and Log in works here once a new sign-in is needed.',
  [code.loginConfigError]:
    "loom-memory's config.json cannot be read, so Log in cannot sign in. Fix or remove config.json in the data folder, then sign in again.",
  [code.pickNotListedNamed]: 'Orca does not list that workspace; nothing was changed.',
  [code.pickFocusMoved]: 'The focused workspace changed before the pick arrived; nothing was changed.',
  [code.pickNewer]: 'A newer pick for this workspace was saved meanwhile; nothing was changed.',
  [code.pickCleared]: 'The pick for this workspace was cleared.',
  [code.pickUnlisted]: 'Orca does not list this workspace, so a pick for it cannot be kept; nothing was changed.',
  [code.pickOff]: "Graph selection is off in this plugin's settings; nothing was changed.",
  [code.pickBadSlug]: 'That is not a graph slug; nothing was changed.',
  [code.pickSignedOut]: 'Loom is not signed in; nothing was changed.',
  [code.pickNoAccount]:
    'This sign-in has no Loom account id (an older token-only setup). Log in again to pick a graph; nothing was changed.',
  [code.pickCredential]: 'That graph looks like a credential; nothing was changed.',
  [code.pickListFailed]: 'The graph list could not be loaded, so the pick cannot be checked; nothing was changed.',
  [code.pickNotInList]: 'That graph is not in your Loom graph list; nothing was changed.',
  [code.pickSigninChanged]: 'The Loom sign-in changed while the graph list loaded; nothing was changed.',
  [code.pickReplaced]: 'The Loom sign-in changed while the pick was saved; a newer pick for this workspace replaced it.',
  [code.pickNotKept]: 'The Loom sign-in changed while the pick was saved; the pick was not kept.',
  [code.pickStuck]:
    'The Loom sign-in changed while the pick was saved, and the pick could not be removed; it will not be used while it matches a credential.',
  [code.pickFailed]: 'The pick could not be saved; nothing was changed.',
  [code.pickSaved]:
    "New agents in this workspace should start with LOOM_MEMORY_GRAPH set to the picked graph and LOOM_MEMORY_GRAPH_ROOT to this workspace's real path. loom-memory 0.6.0 captures to that graph inside the workspace."
}

type Key = keyof typeof en

const ko: Record<Key, string> = {
  refresh: '새로고침',
  loading: 'Loom 상태를 읽는 중',
  noStatus: '상태 없음',
  'panel.noAnswer': 'Loom 워커가 응답하지 않았습니다.',
  'panel.pickFailed': '그래프를 고르지 못했습니다.',
  'connection.connected': '로그인됨',
  'connection.expired': '액세스 토큰 만료',
  'connection.rejected': 'Loom이 로그인을 거부함',
  'connection.reconnect': '로그인 갱신 필요',
  'connection.config': 'config.json을 쓸 수 없음',
  'connection.signedOut': '로그인 안 됨',
  'body.expired': '에이전트가 다음에 Loom을 쓰면 loom-memory가 갱신합니다. 그때까지 기록은 대기합니다.',
  'body.captureOff': '로그인하기 전에는 기록과 회상이 꺼져 있습니다.',
  'body.rejected':
    'Loom이 저장된 로그인을 거부했습니다. 에이전트가 다음에 Loom을 쓰면 loom-memory가 갱신하거나 다시 로그인을 요청합니다. 이 패널은 스스로 따라가며, 새 로그인이 필요하면 여기에 로그인이 나옵니다.',
  'body.config': 'loom-memory의 config.json을 읽을 수 없습니다. 고치거나 치운 뒤 다시 로그인하세요. 이 패널은 스스로 따라갑니다.',
  'login.button': '로그인',
  'login.hint': '이 컴퓨터의 loom-memory에 로그인합니다. 브라우저에서 Loom 로그인을 엽니다.',
  'login.other': '여기서 로그인하면 다른 컴퓨터의 로그인이 다시 필요할 수 있습니다.',
  'login.dev': '개발용: 로그인은 LOOM_MEMORY_CLI의 loom-memory를 실행합니다. Claude Code에서 켠 것이 아닙니다.',
  'login.pressAgain': '로그인을 다시 누르세요.',
  'login.workerSilent': 'Loom 워커가 응답하지 않았습니다. 로그인을 다시 누르세요.',
  'login.ready': '로그인이 준비되었습니다. 로그인을 다시 누르면 열립니다.',
  'login.browser': '브라우저에서 로그인을 마치세요. 끝나면 이 패널이 스스로 로그인됨을 표시합니다.',
  'login.notOpened': '로그인 페이지가 열리지 않았습니다.',
  'section.account': '계정',
  'field.status': '상태',
  'field.account': '계정',
  'field.server': '서버',
  'word.notSet': '설정 안 됨',
  'section.workspace': '이 작업 공간',
  'field.workspace': '작업 공간',
  'word.noneFocused': '선택된 작업 공간 없음',
  'field.capture': '새 세션의 기록 대상',
  'word.personal': '개인',
  'word.personalLower': '개인',
  'word.unknown': '알 수 없음',
  'word.notReadable': '여기서 읽을 수 없음',
  'word.none': '없음',
  'field.queuedHere': '여기 대기',
  'field.queuedAll': '모든 그래프 대기',
  'field.lastHere': '여기 마지막 업로드',
  'field.lastAny': '마지막 업로드, 모든 그래프',
  'word.noneYet': '아직 없음',
  'note.running': '이미 실행 중인 세션은 시작할 때의 그래프를 유지합니다.',
  'section.graph': '이 작업 공간의 그래프',
  'field.graph': '그래프',
  'button.use': '이 작업 공간에 쓰기',
  'button.clear': '선택 지우기',
  'mode.off': '설정에서 그래프 선택이 꺼져 있습니다.',
  'mode.env':
    '여기서 새 에이전트는 LOOM_MEMORY_GRAPH와, 이 작업 공간의 실제 경로인 LOOM_MEMORY_GRAPH_ROOT로 시작합니다. loom-memory 0.6.0은 그 폴더 안에서 이 그래프를 씁니다. 커밋 c7d3a9e1의 실제 실행에서 개인은 LOOM_MEMORY_GRAPH를 빈 문자열로, LOOM_MEMORY_GRAPH_ROOT를 작업 공간 경로로 넣었고, loom-memory는 그 변수를 읽어 개인을 골랐습니다. 선택이 없으면 두 변수 모두 없었습니다.',
  'launch.observed':
    '커밋 c7d3a9e1의 실제 실행에서 개인은 LOOM_MEMORY_GRAPH를 빈 문자열로, LOOM_MEMORY_GRAPH_ROOT를 작업 공간 경로로 넣었고, loom-memory는 그 변수를 읽어 개인을 골랐습니다. 선택이 없으면 두 변수 모두 없었습니다.',
  'note.readFrom': '{home}에서 읽음',
  'bar.ok': 'Loom: {account} \u00b7 {where}',
  'bar.signedIn': '로그인됨',
  'bar.expired': 'Loom: 액세스 토큰이 만료되었습니다. 에이전트가 다음에 Loom을 쓰면 갱신됩니다.',
  'bar.signedOut': 'Loom에 로그인되어 있지 않습니다. Loom 패널에서 로그인하세요.',
  'cmd.not_connected': 'Loom: 로그인 안 됨.',
  'cmd.expired': 'Loom: 만료됨.',
  'cmd.rejected': 'Loom: 거부됨.',
  'cmd.reconnect_needed': 'Loom: 재로그인 필요.',
  'cmd.config_error': 'Loom: config 오류.',
  'cmd.connected': 'Loom: {account} \u00b7 그래프 {where} \u00b7 대기 {queued}',
  [code.destNoWorkspace]: '선택된 작업 공간이 없습니다.',
  [code.destNotListed]: 'Orca가 그 작업 공간을 목록에 두지 않습니다.',
  [code.destRemote]: '이 작업 공간은 이 컴퓨터에 없어서, 여기서 .loom.yml을 읽을 수 없습니다.',
  [code.credLoomYml]: '.loom.yml의 그래프가 자격 증명처럼 보여 표시하지 않습니다.',
  [code.credDestination]: '이 작업 공간의 기록 대상 그래프가 자격 증명처럼 보여 표시하지 않습니다.',
  [code.projectNotAbsolute]: '절대 경로가 아닙니다.',
  [code.projectUnreadable]: '.loom.yml을 읽을 수 없습니다. 고칠 때까지 loom-memory는 기록을 멈춥니다.',
  [code.projectGraphType]: '.loom.yml의 graph가 문자열이 아닙니다. 고칠 때까지 loom-memory는 기록을 멈춥니다.',
  [code.queueNoSqlite]: '이 워커 런타임에는 node:sqlite가 없습니다.',
  [code.queueUnreadable]: 'loom-memory의 대기열을 읽지 못했습니다.',
  [code.queueWorkspace]: '이 작업 공간의 대기열을 읽지 못했습니다.',
  [code.queuePartial]: 'loom-memory 대기열의 일부를 읽지 못했습니다.',
  [code.graphsUnreachable]: 'Loom에 닿지 못했습니다.',
  [code.graphsRejected]: 'Loom이 저장된 로그인을 거부했습니다. 다시 로그인하세요.',
  [code.graphsHttp]: 'Loom이 HTTP {status}로 응답했습니다.',
  [code.graphsBadAnswer]: 'Loom의 응답을 이 플러그인이 읽지 못했습니다.',
  [code.graphsExpired]: '액세스 토큰이 만료되었습니다. 에이전트가 다음에 Loom을 쓰면 loom-memory가 갱신합니다.',
  [code.loginNoCli]: 'Claude Code에서 loom-memory가 켜져 있지 않습니다. 거기서 설치하고 켠 뒤 다시 시도하세요.',
  [code.loginManyCli]: 'Claude Code에서 loom-memory가 둘 이상 켜져 있어 실행하지 않습니다. 하나만 남기고 다시 시도하세요.',
  [code.loginOutsideCli]: '켜진 loom-memory가 Claude Code 플러그인 캐시 밖에 있어 실행하지 않습니다.',
  [code.loginDevCli]: 'LOOM_MEMORY_CLI가 존재하는 cli.js의 전체 경로가 아닙니다.',
  [code.loginManyInstalls]: '켜진 loom-memory의 설치 기록이 둘 이상이라 실행하지 않습니다. Claude Code에서 loom-memory를 다시 설치한 뒤 시도하세요.',
  [code.loginOldCli]: '이 loom-memory는 Orca에서 로그인할 수 없습니다. loom-memory 플러그인을 0.4.6 이상으로 올리세요.',
  [code.loginNoLink]: 'loom-memory가 로그인 링크를 만들지 못했습니다. 네트워크를 확인하고 로그인을 다시 누르세요.',
  [code.loginRejected]:
    'Loom이 아직 저장된 로그인을 거부합니다. 에이전트가 다음에 Loom을 쓰면 loom-memory가 갱신하거나 새 로그인을 요청합니다. 이 패널은 스스로 따라가며, 새 로그인이 필요해지면 여기서 로그인이 됩니다.',
  [code.loginConfigError]:
    'loom-memory의 config.json을 읽을 수 없어 로그인할 수 없습니다. 데이터 폴더의 config.json을 고치거나 지운 뒤 다시 로그인하세요.',
  [code.pickNotListedNamed]: 'Orca가 그 작업 공간을 목록에 두지 않습니다. 바뀐 것은 없습니다.',
  [code.pickFocusMoved]: '선택이 도착하기 전에 작업 공간이 바뀌었습니다. 바뀐 것은 없습니다.',
  [code.pickNewer]: '그동안 이 작업 공간의 더 새로운 선택이 저장되었습니다. 바뀐 것은 없습니다.',
  [code.pickCleared]: '이 작업 공간의 선택을 지웠습니다.',
  [code.pickUnlisted]: 'Orca가 이 작업 공간을 목록에 두지 않아 선택을 보관할 수 없습니다. 바뀐 것은 없습니다.',
  [code.pickOff]: '이 플러그인 설정에서 그래프 선택이 꺼져 있습니다. 바뀐 것은 없습니다.',
  [code.pickBadSlug]: '그래프 슬러그가 아닙니다. 바뀐 것은 없습니다.',
  [code.pickSignedOut]: 'Loom에 로그인되어 있지 않습니다. 바뀐 것은 없습니다.',
  [code.pickNoAccount]: '이 로그인에는 Loom 계정 id가 없습니다(예전 토큰만 있는 구성). 그래프를 고르려면 다시 로그인하세요. 바뀐 것은 없습니다.',
  [code.pickCredential]: '그 그래프가 자격 증명처럼 보입니다. 바뀐 것은 없습니다.',
  [code.pickListFailed]: '그래프 목록을 불러오지 못해 선택을 확인할 수 없습니다. 바뀐 것은 없습니다.',
  [code.pickNotInList]: '그 그래프는 Loom 그래프 목록에 없습니다. 바뀐 것은 없습니다.',
  [code.pickSigninChanged]: '그래프 목록을 불러오는 동안 Loom 로그인이 바뀌었습니다. 바뀐 것은 없습니다.',
  [code.pickReplaced]: '선택을 저장하는 동안 Loom 로그인이 바뀌었고, 이 작업 공간의 더 새로운 선택이 대신 들어갔습니다.',
  [code.pickNotKept]: '선택을 저장하는 동안 Loom 로그인이 바뀌어, 선택은 보관되지 않았습니다.',
  [code.pickStuck]: '선택을 저장하는 동안 Loom 로그인이 바뀌었고, 선택을 지우지 못했습니다. 자격 증명과 일치하는 동안은 쓰이지 않습니다.',
  [code.pickFailed]: '선택을 저장하지 못했습니다. 바뀐 것은 없습니다.',
  [code.pickSaved]:
    '이 작업 공간의 새 에이전트는 LOOM_MEMORY_GRAPH에 고른 그래프를, LOOM_MEMORY_GRAPH_ROOT에 이 작업 공간의 실제 경로를 넣고 시작합니다. loom-memory 0.6.0은 작업 공간 안에서 그 그래프에 기록합니다.'
}

const ja: Record<Key, string> = {
  refresh: '更新',
  loading: 'Loomの状態を読み込み中',
  noStatus: '状態なし',
  'panel.noAnswer': 'Loomのワーカーが応答しませんでした。',
  'panel.pickFailed': 'グラフを選べませんでした。',
  'connection.connected': 'ログイン中',
  'connection.expired': 'アクセストークンの期限切れ',
  'connection.rejected': 'Loomがログインを拒否',
  'connection.reconnect': 'ログインの更新が必要',
  'connection.config': 'config.jsonが使えない',
  'connection.signedOut': '未ログイン',
  'body.expired': 'エージェントが次にLoomを使うと、loom-memoryが更新します。それまで記録は待機します。',
  'body.captureOff': 'ログインするまで、記録と想起はオフです。',
  'body.rejected':
    'Loomが保存されたログインを拒否しました。エージェントが次にLoomを使うと、loom-memoryが更新するか、再ログインを求めます。このパネルは自分で追随し、再ログインが必要ならここにログインが出ます。',
  'body.config': 'loom-memoryのconfig.jsonを読めません。直すか脇へ移してから、もう一度ログインしてください。このパネルは自分で追随します。',
  'login.button': 'ログイン',
  'login.hint': 'このマシンのloom-memoryにログインします。ブラウザでLoomのログインを開きます。',
  'login.other': 'ここでログインすると、別のコンピュータではログインをやり直す必要が出ることがあります。',
  'login.dev': '開発用: ログインは LOOM_MEMORY_CLI の loom-memory を実行します。Claude Code で有効なものではありません。',
  'login.pressAgain': 'ログインをもう一度押してください。',
  'login.workerSilent': 'Loomのワーカーが応答しませんでした。ログインをもう一度押してください。',
  'login.ready': 'ログインの準備ができました。ログインをもう一度押すと開きます。',
  'login.browser': 'ブラウザでログインを終えてください。終わると、このパネルが自分でログイン中と表示します。',
  'login.notOpened': 'ログインページは開きませんでした。',
  'section.account': 'アカウント',
  'field.status': '状態',
  'field.account': 'アカウント',
  'field.server': 'サーバー',
  'word.notSet': '未設定',
  'section.workspace': 'このワークスペース',
  'field.workspace': 'ワークスペース',
  'word.noneFocused': 'フォーカスなし',
  'field.capture': '新しいセッションの記録先',
  'word.personal': '個人',
  'word.personalLower': '個人',
  'word.unknown': '不明',
  'word.notReadable': 'ここから読めない',
  'word.none': 'なし',
  'field.queuedHere': 'ここでの待機',
  'field.queuedAll': '全グラフの待機',
  'field.lastHere': 'ここの最終アップロード',
  'field.lastAny': '最終アップロード（全グラフ）',
  'word.noneYet': 'まだなし',
  'note.running': '実行中のセッションは、開始したときのグラフのままです。',
  'section.graph': 'このワークスペースのグラフ',
  'field.graph': 'グラフ',
  'button.use': 'このワークスペースで使う',
  'button.clear': '選択を解除',
  'mode.off': '設定でグラフ選択がオフです。',
  'mode.env':
    'ここでの新しいエージェントは LOOM_MEMORY_GRAPH と、このワークスペースの実パスである LOOM_MEMORY_GRAPH_ROOT で始まります。loom-memory 0.6.0 はそのフォルダの中でこのグラフを使います。コミット c7d3a9e1 の実際の起動では、個人は LOOM_MEMORY_GRAPH を空文字に、LOOM_MEMORY_GRAPH_ROOT をワークスペースのパスにし、loom-memory はその変数を読んで個人を選びました。選択がなければ両方の変数はありませんでした。',
  'launch.observed':
    'コミット c7d3a9e1 の実際の起動では、個人は LOOM_MEMORY_GRAPH を空文字に、LOOM_MEMORY_GRAPH_ROOT をワークスペースのパスにし、loom-memory はその変数を読んで個人を選びました。選択がなければ両方の変数はありませんでした。',
  'note.readFrom': '{home} から読んだ',
  'bar.ok': 'Loom: {account} \u00b7 {where}',
  'bar.signedIn': 'ログイン中',
  'bar.expired': 'Loom: アクセストークンの期限が切れました。エージェントが次にLoomを使うと更新されます。',
  'bar.signedOut': 'Loomはログインしていません。Loomパネルでログインしてください。',
  'cmd.not_connected': 'Loom: 未ログイン。',
  'cmd.expired': 'Loom: 期限切れ。',
  'cmd.rejected': 'Loom: 拒否。',
  'cmd.reconnect_needed': 'Loom: 再ログインが必要。',
  'cmd.config_error': 'Loom: configのエラー。',
  'cmd.connected': 'Loom: {account} \u00b7 グラフ {where} \u00b7 待機 {queued}',
  [code.destNoWorkspace]: 'フォーカス中のワークスペースがありません。',
  [code.destNotListed]: 'Orcaはそのワークスペースを一覧に持っていません。',
  [code.destRemote]: 'このワークスペースはこのマシンにないので、ここから .loom.yml を読めません。',
  [code.credLoomYml]: '.loom.yml のグラフが資格情報のように見えるため、表示しません。',
  [code.credDestination]: 'このワークスペースの記録先グラフが資格情報のように見えるため、表示しません。',
  [code.projectNotAbsolute]: '絶対パスではありません。',
  [code.projectUnreadable]: '.loom.yml を読めません。直るまで loom-memory は記録を止めます。',
  [code.projectGraphType]: '.loom.yml の graph が文字列ではありません。直るまで loom-memory は記録を止めます。',
  [code.queueNoSqlite]: 'このワーカーのランタイムには node:sqlite がありません。',
  [code.queueUnreadable]: 'loom-memory の待ち行列を読めませんでした。',
  [code.queueWorkspace]: 'このワークスペースの待ち行列を読めませんでした。',
  [code.queuePartial]: 'loom-memory の待ち行列の一部を読めませんでした。',
  [code.graphsUnreachable]: 'Loomに届きませんでした。',
  [code.graphsRejected]: 'Loomが保存されたログインを拒否しました。もう一度ログインしてください。',
  [code.graphsHttp]: 'Loomは HTTP {status} で応答しました。',
  [code.graphsBadAnswer]: 'Loomの応答をこのプラグインは読めませんでした。',
  [code.graphsExpired]: 'アクセストークンの期限が切れました。エージェントが次にLoomを使うと、loom-memoryが更新します。',
  [code.loginNoCli]: 'Claude Codeで loom-memory が有効ではありません。そこでインストールして有効にしてから、もう一度試してください。',
  [code.loginManyCli]: 'Claude Codeで loom-memory が複数有効なため、実行しません。一つだけ残して、もう一度試してください。',
  [code.loginOutsideCli]: '有効な loom-memory が Claude Code のプラグインキャッシュの外にあるため、実行しません。',
  [code.loginDevCli]: 'LOOM_MEMORY_CLI が、存在する cli.js のフルパスではありません。',
  [code.loginManyInstalls]: '有効な loom-memory のインストール記録が複数あるため、実行しません。Claude Codeで loom-memory を入れ直してから試してください。',
  [code.loginOldCli]: 'この loom-memory は Orca からログインできません。loom-memory プラグインを 0.4.6 以上にしてください。',
  [code.loginNoLink]: 'loom-memory がログインリンクを用意できませんでした。ネットワークを確認し、ログインをもう一度押してください。',
  [code.loginRejected]:
    'Loomはまだ保存されたログインを拒否しています。エージェントが次にLoomを使うと、loom-memoryが更新するか、新しいログインを求めます。このパネルは自分で追随し、新しいログインが必要になるとここでログインできます。',
  [code.loginConfigError]:
    'loom-memory の config.json を読めないため、ログインできません。データフォルダの config.json を直すか削除してから、もう一度ログインしてください。',
  [code.pickNotListedNamed]: 'Orcaはそのワークスペースを一覧に持っていません。変更はありません。',
  [code.pickFocusMoved]: '選択が届く前にワークスペースが変わりました。変更はありません。',
  [code.pickNewer]: 'その間に、このワークスペースのより新しい選択が保存されました。変更はありません。',
  [code.pickCleared]: 'このワークスペースの選択を解除しました。',
  [code.pickUnlisted]: 'Orcaがこのワークスペースを一覧に持たないため、選択を保存できません。変更はありません。',
  [code.pickOff]: 'このプラグインの設定でグラフ選択がオフです。変更はありません。',
  [code.pickBadSlug]: 'グラフのスラッグではありません。変更はありません。',
  [code.pickSignedOut]: 'Loomにログインしていません。変更はありません。',
  [code.pickNoAccount]: 'このログインには Loom のアカウント id がありません（古いトークンだけの構成です）。グラフを選ぶにはもう一度ログインしてください。変更はありません。',
  [code.pickCredential]: 'そのグラフは資格情報のように見えます。変更はありません。',
  [code.pickListFailed]: 'グラフ一覧を読めなかったため、選択を確認できません。変更はありません。',
  [code.pickNotInList]: 'そのグラフは Loom のグラフ一覧にありません。変更はありません。',
  [code.pickSigninChanged]: 'グラフ一覧の読み込み中に Loom のログインが変わりました。変更はありません。',
  [code.pickReplaced]: '選択の保存中に Loom のログインが変わり、このワークスペースのより新しい選択が代わりに入りました。',
  [code.pickNotKept]: '選択の保存中に Loom のログインが変わったため、選択は保存されませんでした。',
  [code.pickStuck]: '選択の保存中に Loom のログインが変わり、選択を消せませんでした。資格情報と一致する間は使われません。',
  [code.pickFailed]: '選択を保存できませんでした。変更はありません。',
  [code.pickSaved]:
    'このワークスペースの新しいエージェントは、LOOM_MEMORY_GRAPH に選んだグラフ、LOOM_MEMORY_GRAPH_ROOT にこのワークスペースの実パスを入れて始まります。loom-memory 0.6.0 はワークスペースの中でそのグラフに記録します。'
}

const copy: Record<Lang, Record<Key, string>> = { en, ko, ja }

export const textKeys = Object.keys(en) as Key[]

/** Every catalog has the same keys. Exported so a test can fail when one language drops a line. */
export function catalogKeys(lang: Lang): string[] {
  return Object.keys(copy[lang])
}

const HTTP_CODE = /^graphs\.http:(\d{3})$/

/**
 * The sentence for `code` in `lang`. A code this file does not know is returned unchanged, so an
 * English sentence from outside is not translated again. `graphs.http:<status>` fills {status}.
 */
export function say(lang: Lang, code: string, vars?: Record<string, string | number>): string {
  const http = HTTP_CODE.exec(code)
  const key = (http ? 'graphs.http' : code) as Key
  const template = copy[lang][key]
  if (!template) return code
  const data: Record<string, string | number> = http ? { status: http[1], ...vars } : { ...vars }
  if (!http && !vars) return template
  return template.replace(/\{(\w+)\}/g, (all, name: string) => (data[name] === undefined ? all : String(data[name])))
}

export function isLang(value: unknown): value is Lang {
  return value === 'en' || value === 'ko' || value === 'ja'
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

/** Relative time in the panel's language. The locale is always passed, so the host default cannot mix another language in. */
export function relativeTime(at: number, now: number, lang: Lang): string {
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
  return new Intl.RelativeTimeFormat(lang, { numeric: 'always', style: 'long' }).format(value, unit)
}

export { LANGS }
