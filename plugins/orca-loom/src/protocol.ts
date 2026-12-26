// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
// Nothing here carries a credential, a full API URL or raw text from Loom's answers.
export {}

declare global {
  /** What the panel and the status bar show. */
  interface LoomStatus {
    /** Rises with every status the worker starts; the panel keeps only the newest. */
    seq: number
    checkedAt: number
    codex?: import('./codex.ts').CodexNotice | null
    /** loom-memory's data folder (LOOM_MEMORY_HOME or ~/.loom/agent-memory). */
    home: string
    /** `expired`: the access token ran out; loom-memory renews it the next time an agent uses
     * Loom. `rejected`: Loom refused a sign-in that looks valid here; loom-memory renews it, or
     * marks it for a new sign-in (`reconnect_needed`), the next time an agent uses Loom. */
    connection: 'connected' | 'expired' | 'rejected' | 'not_connected' | 'reconnect_needed' | 'config_error'
    /** The personal graph's name from list_graphs (the account e-mail), when safe to show. */
    accountName: string | null
    userId: string | null
    /** Origin of the API URL loom-memory uses; null when config.json has none it accepts. */
    apiOrigin: string | null
    workspace: {
      /** The id `workspace.list` gives (what `pick` storage is keyed by). */
      id: string
      name: string
      path: string | null
      hostId: string | null
      /** False when the workspace is on another host (SSH, WSL, runtime:) or not listed. */
      local: boolean
      /** Whether workspace.list returned this id; a pick is kept only for a listed one. */
      listed: boolean
    } | null
    /** Nearest .loom.yml at or above the workspace, as loom-memory finds it. Shown only; the
     * plugin never writes it. */
    loomYml: { file: string | null; graph: string | null; error?: string } | null
    /** Where new sessions in this workspace capture, when it can be known from here. */
    destination:
      | { known: true; graph: string | null; source: 'loom-yml' | 'installation' }
      | { known: false; reason: string /* stable code from src/i18n.ts when the worker sets it */ }
    /** The graph picked in this panel for this workspace (null graph = personal memory). */
    picked: { graph: string | null } | null
    graphMode: 'off' | 'env'
    graphs: { slug: string | null; label: string; isOrgDefault: boolean }[] | null
    /** Why `graphs` is missing: a stable code from src/i18n.ts, never server text. */
    graphsError: string | null
    /** LOOM_MEMORY_CLI is set: Log in runs that development loom-memory, not the one Claude Code
     * enabled. The panel says so. */
    devCli: boolean
    /** `lastUpload`: this workspace's graph; `lastUploadAny`: the newest across this account's
     * graphs. null = none recorded, or not read (then `error` says why, or the graph is unknown). */
    queue: { events: number | null; allEvents: number | null; lastUpload: number | null; lastUploadAny: number | null; error?: string }
  }
}

declare module 'orca' {
  interface PluginRequests {
    /** Reads loom-memory's state; `refresh` asks Loom for the graph list again. `workspaceId`
     * (dev requests; the panel never sends it) reads that workspace instead of the focused one,
     * without posting to the panel or the status bar. `language` is the language the panel is
     * drawing; `orcaLocale` is Orca's UI language as the panel read it (empty when Orca gave
     * none). The worker uses both for the status bar and the loom.status command. A named dev
     * read does not change that language. */
    'loom.status': {
      input: { refresh?: boolean; workspaceId?: string; language?: 'en' | 'ko' | 'ja'; orcaLocale?: string }
      output: LoomStatus
    }
    /** Picks a graph (null = personal memory) for the workspace the panel showed; refused when
     * focus has moved since. `clear` forgets the pick. `named` (dev requests; the panel never
     * sends it) picks for the workspace `workspaceId` names, focused or not, if Orca lists it. */
    'loom.pickGraph': {
      input: { workspaceId: string; graph: string | null; clear?: boolean; named?: boolean }
      output: { applied: 'none' | 'env'; message: string; status: LoomStatus }
    }
    /** Has the worker post a fresh one-use key to this panel only ('loom.loginKey'). */
    'loom.loginKey': { input: Record<string, never> | undefined; output: { ok: true } }
    /** A press on Log in, with the key last posted to this panel: loom-memory's loopback login
     * link (http://127.0.0.1:<port>/login/<key>) for the panel to open at once and forget. It
     * holds a secret key: never shown, stored or logged. Without the key, an error. */
    'loom.loginLink': { input: { key: string }; output: { kind: 'link'; url: string } | { kind: 'connected' } | { kind: 'error'; message: string } }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel whenever the worker reads a new status. */
    'loom.status': LoomStatus
    /** To one panel: the key its next loom.loginLink must carry. Never stored. */
    'loom.loginKey': { key: string }
  }
}
