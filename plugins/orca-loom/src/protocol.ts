// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
// Nothing here carries a token: the worker keeps loom-memory's credential in memory only.
export {}

declare global {
  /** What the panel and the status bar show. */
  interface LoomStatus {
    checkedAt: number
    /** loom-memory's data folder (LOOM_MEMORY_HOME or ~/.loom/agent-memory). */
    home: string
    connection: 'connected' | 'not_connected' | 'reconnect_needed' | 'config_error'
    /** The personal graph's name from list_graphs (the account e-mail), when Loom answered. */
    accountName: string | null
    userId: string | null
    apiUrl: string
    /** Opened by the panel's Log in button (setting `loginUrl`). */
    loginUrl: string
    workspace: {
      id: string
      name: string
      path: string | null
      hostId: string | null
      /** False when the workspace is on another host (SSH, WSL, runtime:): its files are not here. */
      local: boolean
    } | null
    /** Nearest .loom.yml at or above the workspace, as loom-memory finds it. */
    loomYml: { file: string | null; graph: string | null; error?: string } | null
    /** Where new sessions in this workspace capture: a slug, or null for personal memory. */
    graph: string | null
    /** The graph picked in this panel for this workspace, if any ('personal' = personal). */
    picked: string | null
    graphMode: 'off' | 'env' | 'loom-yml'
    graphs: { slug: string | null; label: string; kind: string; isOrgDefault: boolean }[] | null
    graphsError: string | null
    queue: {
      events: number | null
      allEvents: number | null
      lastUpload: number | null
      anyLastUpload: number | null
      error?: string
    }
  }
}

declare module 'orca' {
  interface PluginRequests {
    /** Reads loom-memory's state; `refresh` asks Loom for the graph list again. */
    'loom.status': { input: { refresh?: boolean }; output: LoomStatus }
    /** Picks a graph for the focused workspace (null = personal, clear = forget the pick). */
    'loom.pickGraph': {
      input: { graph: string | null; clear?: boolean }
      output: { applied: 'none' | 'env' | 'loom-yml'; file?: string; message: string; status: LoomStatus }
    }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel whenever the worker reads a new status. */
    'loom.status': LoomStatus
  }
}
