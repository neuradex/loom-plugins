// A throwaway loom-memory home and workspace for tests: never the real ~/.loom.
// Queue directories are named with loom.ts's accountKey; tests/orca-loom-parity.test.ts (root
// CI) checks that it equals loom-memory's own accountKey, so these fixtures cannot drift alone.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { accountKey, readEnrollment } from '../loom.ts'

/** Looks like a token so a leak would be found by searching for it. */
export const FAKE_TOKEN = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.SECRET-TOKEN-VALUE'
export const FAKE_REFRESH = 'REFRESH-TOKEN-VALUE'
export const USER_ID = '11111111-2222-4333-8444-555555555555'

export function writeConfig(home: string, config: Record<string, unknown>): void {
  writeFileSync(join(home, 'config.json'), JSON.stringify(config))
}

export function makeHome(options: { connected?: boolean; expired?: boolean; url?: string; userId?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'loom-orca-'))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  mkdirSync(home, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  if (options.connected !== false) {
    writeConfig(home, {
      token: FAKE_TOKEN,
      userId: options.userId ?? USER_ID,
      oauth: { refreshToken: FAKE_REFRESH, expiresAt: Date.now() + (options.expired ? -1000 : 3_600_000) },
      url: options.url ?? 'https://loom.test'
    })
  }
  return { root, home, workspace }
}

/** A capture store with loom-memory's tables. `routes` fills the routing ledger, which only the
 * installation graph's (base) store holds. */
export function addStore(
  home: string,
  graph: string | null,
  options: { events?: number; lastSuccess?: number; routes?: (string | null)[]; dir?: string } = {}
): string {
  const { secret } = readEnrollment(home)
  const dir = join(home, 'accounts', options.dir ?? accountKey(secret!, graph))
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'capture.sqlite'))
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, segment TEXT NOT NULL,
      body TEXT NOT NULL, bytes INTEGER NOT NULL, queued_at INTEGER NOT NULL DEFAULT (unixepoch()*1000));
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE project_sessions (session TEXT PRIMARY KEY, cwd TEXT NOT NULL, file TEXT, graph TEXT);
    CREATE TABLE project_graphs (graph TEXT PRIMARY KEY);`)
  for (let i = 0; i < (options.events ?? 0); i++) {
    db.prepare('INSERT INTO outbox(id,segment,body,bytes) VALUES (?,?,?,?)').run(`e${i}`, 's', '{}', 2)
  }
  if (options.lastSuccess) {
    db.prepare('INSERT INTO settings VALUES (?,?)').run('delivery', JSON.stringify({ retryAt: 0, failures: 0, lastSuccess: options.lastSuccess }))
  }
  for (const [i, route] of (options.routes ?? []).entries()) {
    db.prepare('INSERT INTO project_sessions VALUES (?,?,?,?)').run(`session-${i}`, '/w', null, route)
  }
  db.close()
  return dir
}

export const GRAPHS = {
  graphs: [
    { id: USER_ID, slug: null, kind: 'personal', name: 'someone@example.com', isOrgDefault: false, label: 'Personal' },
    { id: 'g1', slug: 'acme', kind: 'shared', name: 'Acme', isOrgDefault: true, label: 'Acme (team)' },
    { id: 'g2', slug: 'acme-research', kind: 'shared', name: 'research', isOrgDefault: false, label: 'research (Acme)' },
    { id: 'g3', slug: 'personal', kind: 'shared', name: 'personal', isOrgDefault: false, label: 'a graph named personal' }
  ]
}

export interface Seen {
  calls: { url: string; headers: Record<string, string>; body: string }[]
}

/** A fetch that answers like Loom's /mcp and records every request in full. `answer` replaces
 * the list_graphs text, or the whole Response. */
export function fakeLoom(seen: Seen = { calls: [] }, answer?: { text?: string; response?: () => Response }): typeof fetch {
  return (async (url: unknown, init?: RequestInit) => {
    seen.calls.push({
      url: String(url),
      headers: { ...((init?.headers as Record<string, string>) ?? {}) },
      body: String(init?.body ?? '')
    })
    if (answer?.response) return answer.response()
    const text = answer?.text ?? JSON.stringify(GRAPHS)
    return new Response(JSON.stringify({ result: { content: [{ type: 'text', text }] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }) as typeof fetch
}

/** A fake login key, of the shape loom-memory's keys have (a fake secret). */
export const fakeKey = (tag = 'A') => `FAKE-LOGIN-KEY-${tag}-0123456789abcdefghijklmnop`.slice(0, 48)

export type FakeListener = {
  port: number
  key: string
  url: string
  /** What loom-memory writes to login.json for this listener. */
  login: Record<string, unknown>
  /** Writes that login.json into `home`. */
  publish(home: string): void
  /** How many /status?touch=1 it answered. */
  touches(): number
  close(): Promise<void>
}

/** A stand-in for loom-memory's login listener (in this test process): a loopback server that
 * answers /status as loom-memory's does. */
export async function fakeListener(options: { tag?: string; acceptsUntil?: number; expiresAt?: number; id?: string; answerId?: string; delayMs?: number } = {}): Promise<FakeListener> {
  const id = options.id ?? `listener-${options.tag ?? 'A'}-0123456789abcdef`
  const key = fakeKey(options.tag)
  const expiresAt = options.expiresAt ?? Date.now() + 30 * 60_000
  let touched = 0
  const server = createServer((request, response) => {
    if (request.url?.startsWith('/status')) {
      if (request.url.includes('touch=1')) touched++
      if (options.delayMs) {
        setTimeout(() => {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ id: options.answerId ?? id, expiresAt, acceptsUntil: options.acceptsUntil ?? Date.now() + 100 * 60_000 }))
        }, options.delayMs)
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ id: options.answerId ?? id, expiresAt, acceptsUntil: options.acceptsUntil ?? Date.now() + 100 * 60_000 }))
      return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const login = { pid: process.pid, port, id, key, cliKey: fakeKey('CLI'), expiresAt }
  return {
    port,
    key,
    url: `http://127.0.0.1:${port}/login/${key}`,
    login,
    publish: (home) => writeFileSync(join(home, 'login.json'), JSON.stringify(login)),
    touches: () => touched,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

/** A stand-in for loom-memory's `cli.js`, run as `node <cli> login`. `body` is CommonJS run for
 * that command; `runs` has one entry per run: its arguments, the LOOM_MEMORY_HOME it was given,
 * the names of the environment variables it saw, and its pid. */
export function fakeCli(body: string): { cli: string; runs: () => { args: string[]; home: string | undefined; api: string | null; env: string[]; pid: number }[] } {
  const dir = mkdtempSync(join(tmpdir(), 'loom-orca-cli-'))
  const cli = join(dir, 'cli.js')
  const log = join(dir, 'runs.log')
  writeFileSync(
    cli,
    `const fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), home: process.env.LOOM_MEMORY_HOME, api: process.env.LOOM_MEMORY_API_URL ?? null, env: Object.keys(process.env).sort(), pid: process.pid }) + '\\n');\n${body}\n`
  )
  return {
    cli,
    runs: () => {
      try {
        return readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
      } catch {
        return []
      }
    }
  }
}

/** What loom-memory 0.4.6's `login` prints first, then a long wait (as if asking Loom for the
 * direct link). With `login`, it first writes that login.json, as its new listener does. */
export function printsLink(url: string, login?: Record<string, unknown>): string {
  const publish = login ? `fs.writeFileSync(require('node:path').join(process.env.LOOM_MEMORY_HOME, 'login.json'), ${JSON.stringify(JSON.stringify(login))});` : ''
  return `${publish} console.log(['Sign in to Loom with a browser on this machine:', '  ${url}', '', 'Browser on another machine? Either forward the port and open the link above there:', '  ssh -L 1:127.0.0.1:1 <this host>'].join('\\n')); setTimeout(() => {}, 30000);`
}

/** Whether a process is still running. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
