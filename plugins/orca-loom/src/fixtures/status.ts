// Statuses the worker could answer, for panel tests and `orca plugin check` scenarios.
export const SIGNED_OUT: LoomStatus = {
  checkedAt: 0,
  home: '/home/me/.loom/agent-memory',
  connection: 'not_connected',
  accountName: null,
  userId: null,
  apiUrl: 'https://api.neuradex.ai',
  loginUrl: 'https://withloom.ai/login',
  workspace: { id: 'wt-1', name: 'web', path: '/src/web', hostId: 'local', local: true },
  loomYml: { file: null, graph: null },
  graph: null,
  picked: null,
  graphMode: 'env',
  graphs: null,
  graphsError: null,
  queue: { events: null, allEvents: null, lastUpload: null, anyLastUpload: null }
}

export const SIGNED_IN: LoomStatus = {
  ...SIGNED_OUT,
  connection: 'connected',
  accountName: 'someone@example.com',
  userId: '11111111-2222-4333-8444-555555555555',
  loomYml: { file: '/src/web/.loom.yml', graph: 'acme' },
  graph: 'acme',
  graphs: [
    { slug: null, label: 'Personal', kind: 'personal', isOrgDefault: false },
    { slug: 'acme', label: 'Acme (team)', kind: 'shared', isOrgDefault: true },
    { slug: 'acme-research', label: 'research (Acme)', kind: 'shared', isOrgDefault: false }
  ],
  queue: { events: 4, allEvents: 7, lastUpload: 1_700_000_000_000, anyLastUpload: 1_700_000_000_000 }
}

export const REMOTE: LoomStatus = {
  ...SIGNED_IN,
  workspace: { id: 'r-1', name: 'remote', path: '/home/me/src', hostId: 'runtime:bmax', local: false },
  loomYml: null,
  graph: null,
  queue: { events: 0, allEvents: 7, lastUpload: null, anyLastUpload: 1_700_000_000_000 }
}
