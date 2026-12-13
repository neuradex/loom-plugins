// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
// Nothing here carries a credential, a full API URL or raw text from Loom's answers.
export {}

declare global {
  /** What the panel and the status bar show. */
  interface LoomStatus {
    /** Rises with every status the worker starts; the panel keeps only the newest. */
    seq: number
    checkedAt: number
    /** loom-memory's data folder (LOOM_MEMORY_HOME or ~/.loom/agent-memory). */
    home: string
    /** `expired`: the access token ran out; loom-memory renews it the next time an agent uses
     * Loom. `rejected`: Loom refused the saved sign-in (sign in again). */
    connection: 'connected' | 'expired' | 'rejected' | 'not_connected' | 'reconnect_needed' | 'config_error'
    /** The personal graph's name from list_graphs (the account e-mail), when safe to show. */
    accountName: string | null
    userId: string | null
    /** Origin of the API URL loom-memory uses; null when config.json has none it accepts. */
    apiOrigin: string | null
    /** Opened by the panel's Log in button (setting `loginUrl`). */
    loginUrl: string
    workspace: {
      /** The id `workspace.list` gives (what `pick` storage is keyed by). */
      id: string
      name: string
      path: string | null
      hostId: string | null
      /** False when the workspace is on another host (SSH, WSL, runtime:) or not listed. */
      local: boolean
    } | null
    /** Nearest .loom.yml at or above the workspace, as loom-memory finds it. */
    loomYml: { file: string | null; graph: string | null; error?: string } | null
    /** Where new sessions in this workspace capture, when it can be known from here. */
    destination:
      | { known: true; graph: string | null; source: 'loom-yml' | 'installation' }
      | { known: false; reason: string }
    /** The graph picked in this panel for this workspace (null graph = personal memory). */
    picked: { graph: string | null } | null
    graphMode: 'off' | 'env' | 'loom-yml'
    /** The file the loom-yml mode would write: always `<workspace>/.loom.yml`. */
    writeTarget: string | null
    graphs: { slug: string | null; label: string; isOrgDefault: boolean }[] | null
    /** Why `graphs` is missing: a fixed sentence, never server text. */
    graphsError: string | null
    queue: { events: number | null; allEvents: number | null; lastUpload: number | null; error?: string }
  }
}

declare module 'orca' {
  interface PluginRequests {
    /** Reads loom-memory's state; `refresh` asks Loom for the graph list again. */
    'loom.status': { input: { refresh?: boolean }; output: LoomStatus }
    /** Picks a graph (null = personal memory) for the workspace the panel showed; refused when
     * focus has moved since. `clear` forgets the pick. */
    'loom.pickGraph': {
      input: { workspaceId: string; graph: string | null; clear?: boolean }
      output: { applied: 'none' | 'env' | 'loom-yml'; file?: string; message: string; status: LoomStatus }
    }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel whenever the worker reads a new status. */
    'loom.status': LoomStatus
  }
}
