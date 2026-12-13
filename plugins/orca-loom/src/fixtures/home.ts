// A throwaway loom-memory home and workspace for tests: never the real ~/.loom.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { accountKey, readEnrollment } from '../loom.ts'

/** Looks like a token so a leak would be found by searching for it. */
export const FAKE_TOKEN = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.SECRET-TOKEN-VALUE'
export const FAKE_REFRESH = 'REFRESH-TOKEN-VALUE'
export const USER_ID = '11111111-2222-4333-8444-555555555555'

export function makeHome(options: { connected?: boolean; expired?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'loom-orca-'))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  mkdirSync(home, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  if (options.connected !== false) {
    writeFileSync(
      join(home, 'config.json'),
      JSON.stringify({
        token: FAKE_TOKEN,
        userId: USER_ID,
        oauth: { refreshToken: FAKE_REFRESH, expiresAt: Date.now() + (options.expired ? -1000 : 3_600_000) },
        url: 'https://loom.test'
      })
    )
  }
  return { root, home, workspace }
}

/** A capture store as loom-memory's Store creates it, with `events` queued rows. */
export function addQueue(home: string, graph: string | null, events: number, lastSuccess: number): void {
  const key = accountKey(readEnrollment(home), graph)
  const dir = join(home, 'accounts', key)
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'capture.sqlite'))
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, segment TEXT NOT NULL,
      body TEXT NOT NULL, bytes INTEGER NOT NULL, queued_at INTEGER NOT NULL DEFAULT (unixepoch()*1000));
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`)
  for (let i = 0; i < events; i++) db.prepare('INSERT INTO outbox(id,segment,body,bytes) VALUES (?,?,?,?)').run(`e${i}`, 's', '{}', 2)
  db.prepare('INSERT INTO settings VALUES (?,?)').run('delivery', JSON.stringify({ retryAt: 0, failures: 0, lastSuccess }))
  db.close()
}

export const GRAPHS = {
  graphs: [
    { id: USER_ID, slug: null, kind: 'personal', name: 'someone@example.com', isOrgDefault: false, label: 'Personal' },
    { id: 'g1', slug: 'acme', kind: 'shared', name: 'Acme', isOrgDefault: true, label: 'Acme (team)' },
    { id: 'g2', slug: 'acme-research', kind: 'shared', name: 'research', isOrgDefault: false, label: 'research (Acme)' }
  ]
}

/** A fetch that answers list_graphs like Loom's /mcp and records what it was sent. */
export function fakeLoom(seen: { auth: string[] } = { auth: [] }): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    seen.auth.push(String((init?.headers as Record<string, string>)?.authorization ?? ''))
    return new Response(JSON.stringify({ result: { content: [{ type: 'text', text: JSON.stringify(GRAPHS) }] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }) as typeof fetch
}
