// Statuses the worker could answer, for panel tests and `orca plugin check` scenarios.
export const SIGNED_OUT: LoomStatus = {
  seq: 1,
  checkedAt: 0,
  home: '/home/me/.loom/agent-memory',
  connection: 'not_connected',
  accountName: null,
  userId: null,
  apiOrigin: null,
  workspace: { id: 'wt-1', name: 'web', path: '/src/web', hostId: 'local', local: true, listed: true },
  loomYml: { file: null, graph: null },
  destination: { known: true, graph: null, source: 'installation' },
  picked: null,
  graphMode: 'env',
  graphs: null,
  graphsError: null,
  devCli: false,
  queue: { events: null, allEvents: null, lastUpload: null, lastUploadAny: null }
}

export const SIGNED_IN: LoomStatus = {
  ...SIGNED_OUT,
  seq: 2,
  connection: 'connected',
  accountName: 'someone@example.com',
  userId: '11111111-2222-4333-8444-555555555555',
  apiOrigin: 'https://api.neuradex.ai',
  loomYml: { file: '/src/web/.loom.yml', graph: 'acme' },
  destination: { known: true, graph: 'acme', source: 'loom-yml' },
  graphs: [
    { slug: null, label: 'Personal', isOrgDefault: false },
    { slug: 'acme', label: 'Acme (team)', isOrgDefault: true },
    { slug: 'personal', label: 'a graph named personal', isOrgDefault: false }
  ],
  queue: { events: 4, allEvents: 7, lastUpload: 1_700_000_000_000, lastUploadAny: 1_700_000_000_000 }
}

export const EXPIRED: LoomStatus = {
  ...SIGNED_IN,
  seq: 3,
  connection: 'expired',
  accountName: null,
  graphs: null,
  graphsError: 'The access token has expired; loom-memory renews it the next time an agent uses Loom.'
}

export const REMOTE: LoomStatus = {
  ...SIGNED_IN,
  seq: 4,
  workspace: { id: 'identity:r-1', name: 'remote', path: '/home/me/src', hostId: 'runtime:bmax', local: false, listed: true },
  loomYml: null,
  destination: { known: false, reason: 'This workspace is not on this machine, so its .loom.yml cannot be read from here.' },
  queue: { events: null, allEvents: 7, lastUpload: null, lastUploadAny: 1_700_000_000_000 }
}
