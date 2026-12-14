// Signing loom-memory in from Orca. loom-memory (0.4.6+) runs the OAuth itself: its loopback
// listener serves `http://127.0.0.1:<port>/login/<key>`, and a browser on this machine that opens
// it is sent to Loom; when the person is done, loom-memory saves the credential to config.json.
//
// Nothing here runs before the person presses Log in. A press first looks for a running listener
// (the login.json loom-memory keeps in its data folder, confirmed by the listener's own /status);
// only when there is none does it run `cli.js login` once, to start one. The link holds a secret
// key: it is handed to the panel only to be opened, and is never stored, posted or logged.
import { spawn, type ChildProcess } from 'node:child_process'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { get } from 'node:http'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'

/** The only link the panel is ever given: loom-memory's loopback login link. */
export const LOGIN_LINK = /^http:\/\/127\.0\.0\.1:\d{4,5}\/login\/[A-Za-z0-9_-]{32,64}$/

export type LoginAnswer = { kind: 'link'; url: string } | { kind: 'connected' } | { kind: 'error'; message: string }

export const NO_CLI = 'loom-memory is not enabled in Claude Code. Install and enable the loom-memory plugin there, then try again.'
export const MANY_CLI = 'More than one loom-memory is enabled in Claude Code, so none is run. Leave one enabled, then try again.'
export const OUTSIDE_CLI = "The enabled loom-memory is not inside Claude Code's plugin cache, so it is not run."
export const DEV_CLI = 'LOOM_MEMORY_CLI does not name an existing cli.js by its full path.'
export const MANY_INSTALLS = 'Claude Code lists more than one install of the enabled loom-memory, so none is run. Reinstall loom-memory in Claude Code, then try again.'
export const BAD_API_URL = 'LOOM_MEMORY_API_URL is set to an address loom-memory does not accept (https, or http on localhost), so nothing was run.'
export const OLD_CLI = 'This loom-memory cannot sign in from Orca. Update the loom-memory plugin to 0.4.6 or later.'
export const NO_LINK = 'loom-memory could not prepare a login link. Check the network connection and press Log in again.'

export type CliChoice = { cli: string; dev: boolean } | { error: string }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}
function realFile(path: string): string | null {
  try {
    const real = realpathSync(path)
    return statSync(real).isFile() ? real : null
  } catch {
    return null
  }
}

/**
 * The cli.js to run, never run here. Normally the loom-memory Claude Code has enabled for this
 * user (`enabledPlugins` in its settings.json, exactly one `loom-memory@<marketplace>`), at the
 * user-scope install `installed_plugins.json` lists for that same name, and only when its cli.js
 * (symlinks resolved) is inside Claude Code's plugin cache. `LOOM_MEMORY_CLI`, an absolute path to
 * an existing file, overrides that for development; the panel labels it (`dev`).
 */
export function findLoomMemoryCli(env: Record<string, string | undefined> = process.env): CliChoice {
  if (env.LOOM_MEMORY_CLI) {
    const cli = isAbsolute(env.LOOM_MEMORY_CLI) ? realFile(env.LOOM_MEMORY_CLI) : null
    return cli ? { cli, dev: true } : { error: DEV_CLI }
  }
  const config = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  const settings = readJson(join(config, 'settings.json'))
  const enabledPlugins = isRecord(settings) && isRecord(settings.enabledPlugins) ? settings.enabledPlugins : {}
  const enabled = Object.keys(enabledPlugins).filter((name) => name.startsWith('loom-memory@') && enabledPlugins[name] === true)
  if (enabled.length > 1) return { error: MANY_CLI }
  if (!enabled.length) return { error: NO_CLI }
  const installed = readJson(join(config, 'plugins', 'installed_plugins.json'))
  const plugins = isRecord(installed) && isRecord(installed.plugins) ? installed.plugins : {}
  const entries = plugins[enabled[0]!]
  const user = (Array.isArray(entries) ? entries : []).filter((e): e is { installPath: string } => isRecord(e) && e.scope === 'user' && typeof e.installPath === 'string')
  if (user.length > 1) return { error: MANY_INSTALLS }
  if (!user.length) return { error: NO_CLI }
  const cli = realFile(join(user[0]!.installPath, 'dist', 'cli.js'))
  if (!cli) return { error: NO_CLI }
  let cache: string
  try {
    cache = realpathSync(join(config, 'plugins', 'cache'))
  } catch {
    return { error: OUTSIDE_CLI }
  }
  return cli.startsWith(cache + sep) ? { cli, dev: false } : { error: OUTSIDE_CLI }
}

/** `path` with symlinks resolved: through its nearest existing folder when it does not exist yet,
 * so loom-memory writes where the worker reads and watches. */
export function realHome(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    const parent = dirname(path)
    return parent === path ? path : join(realHome(parent), basename(path))
  }
}

/**
 * LOOM_MEMORY_API_URL as loom-memory itself takes it (its enrollmentUrl and validateConfig): an
 * explicitly set issuer is where a new sign-in goes, so it is passed on for the installed
 * loom-memory too, or the sign-in would land at the default issuer, in another account. `null`:
 * not set. `false`: set to an address loom-memory would refuse.
 */
export function apiUrlOf(env: Record<string, string | undefined>): string | null | false {
  const value = env.LOOM_MEMORY_API_URL
  if (value === undefined || value === '') return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash || value.includes('?') || value.includes('#')) return false
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return false
  return value.replace(/\/+$/, '')
}

/** What the login command may see of the worker's environment: enough to run Node and find the
 * home folder, the data folder, and the issuer when one is set (apiUrlOf). */
const PASSED = ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL']
export function childEnv(env: Record<string, string | undefined>, home: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of PASSED) {
    const value = env[name]
    if (value !== undefined) out[name] = value
  }
  const api = apiUrlOf(env)
  if (api) out.LOOM_MEMORY_API_URL = api
  // Orca's worker may run inside Electron: ELECTRON_RUN_AS_NODE makes its binary plain Node.
  return { ...out, ELECTRON_RUN_AS_NODE: '1', LOOM_MEMORY_HOME: home }
}

/** login.json, as loom-memory writes it for its running listener; null unless well-formed. */
function readLoginFile(home: string): { pid: number; port: number; id: string; key: string; expiresAt: number } | null {
  const v = readJson(join(home, 'login.json'))
  if (!isRecord(v)) return null
  const { pid, port, id, key, expiresAt } = v
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65_535) return null
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{22,64}$/.test(id)) return null
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{32,64}$/.test(key)) return null
  if (typeof expiresAt !== 'number') return null
  return { pid, port, id, key, expiresAt }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** The listener's own word on itself (GET /status), extending its life (`touch`) as loom-memory
 * does each time it hands the link out. */
function listenerStatus(port: number): Promise<{ id: string; expiresAt: number; acceptsUntil: number } | null> {
  return new Promise((resolve) => {
    const request = get({ host: '127.0.0.1', port, path: '/status?touch=1', timeout: 1_500 }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => {
        body += chunk
        if (body.length > 4_096) request.destroy()
      })
      response.on('end', () => {
        try {
          const v: unknown = JSON.parse(body)
          if (response.statusCode !== 200 || !isRecord(v)) return resolve(null)
          const { id, expiresAt, acceptsUntil } = v
          resolve(typeof id === 'string' && typeof expiresAt === 'number' && typeof acceptsUntil === 'number' ? { id, expiresAt, acceptsUntil } : null)
        } catch {
          resolve(null)
        }
      })
      response.on('error', () => resolve(null))
    })
    request.on('timeout', () => request.destroy())
    request.on('error', () => resolve(null))
  })
}

/** A sign-in started now must be able to finish (Loom's request lives 10 minutes). */
const FLOW_MS = 60_000

/**
 * The login link of the listener running for `home` now, or null: read from login.json each time
 * and handed out only while that listener is alive, says it is the one login.json names, and still
 * takes a new sign-in. Nothing is cached, so a link never outlives its listener.
 */
export async function liveLink(home: string): Promise<string | null> {
  const login = readLoginFile(home)
  if (!login || !pidAlive(login.pid)) return null
  const status = await listenerStatus(login.port)
  const now = Date.now()
  if (!status || status.id !== login.id || status.expiresAt <= now || status.acceptsUntil <= now + FLOW_MS) return null
  const url = `http://127.0.0.1:${login.port}/login/${login.key}`
  return LOGIN_LINK.test(url) ? url : null
}

/** Longest line kept while waiting for its end; a longer one is skipped whole. */
const LINE_MAX = 4_096

/**
 * Reads what `cli.js login` prints, chunk by chunk. Only complete lines are looked at (the last
 * one too once the command ended), so a link that has only partly arrived is never taken for a
 * shorter one. A later link line (loom-memory's "the login listener was just replaced" one)
 * replaces an earlier one; no line after the one that introduces loom-memory's one-time direct
 * link is looked at. Answers as soon as a link has been read and nothing complete is left.
 */
export class LoginReader {
  private rest = ''
  private skipping = false
  private link: string | null = null
  private usage = false
  private answer: LoginAnswer | null = null

  push(chunk: string): LoginAnswer | null {
    if (this.answer) return this.answer
    const lines = (this.rest + chunk).split('\n')
    this.rest = lines.pop()!
    for (const line of lines) {
      if (this.skipping) {
        this.skipping = false
        continue
      }
      if (this.line(line)) return this.answer
    }
    if (this.rest.length > LINE_MAX) {
      this.rest = ''
      this.skipping = true
    }
    if (this.link) this.answer = { kind: 'link', url: this.link }
    return this.answer
  }

  /** The command ended. */
  end(): LoginAnswer {
    if (this.answer) return this.answer
    if (!this.skipping && this.line(this.rest)) return this.answer!
    this.rest = ''
    this.answer = this.link ? { kind: 'link', url: this.link } : { kind: 'error', message: this.usage ? OLD_CLI : NO_LINK }
    return this.answer
  }

  /** True once the line settles the answer. */
  private line(line: string): boolean {
    if (/already signed in/i.test(line)) this.answer = { kind: 'connected' }
    else if (/one-time link|direct link/i.test(line)) this.answer = this.link ? { kind: 'link', url: this.link } : { kind: 'error', message: NO_LINK }
    else {
      const text = line.trim()
      if (text.startsWith('Usage:')) this.usage = true
      if (LOGIN_LINK.test(text)) this.link = text
    }
    if (this.answer) this.rest = ''
    return this.answer !== null
  }
}

export type LoginRun = {
  /** The link the command printed (the last one before its one-time link section), that
   * loom-memory is already signed in, or why there is no link. */
  answer: Promise<LoginAnswer>
  /** Ends the command: SIGTERM, then SIGKILL if it is still running `killAfterMs` later. */
  stop(): void
  /** Resolves once the command has exited. */
  exited: Promise<void>
}

/**
 * Runs `cli.js login` for the data folder `home`, with a minimal environment. Once a link has
 * been read the command is stopped: the listener it started runs on by itself. Only complete
 * lines are read, and none after the line that introduces loom-memory's one-time direct link,
 * which is never looked at. Nothing it prints is kept or logged.
 */
export function runLogin(
  cli: string,
  home: string,
  options: { env?: Record<string, string | undefined>; dev?: boolean; timeoutMs?: number; killAfterMs?: number } = {}
): LoginRun {
  const reader = new LoginReader()
  let settle!: (answer: LoginAnswer) => void
  const answer = new Promise<LoginAnswer>((resolve) => (settle = resolve))
  let child: ChildProcess
  let exited: Promise<void>
  let killTimer: ReturnType<typeof setTimeout> | null = null
  const stop = () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill('SIGTERM')
    killTimer ??= setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }, options.killAfterMs ?? 2_000)
    killTimer.unref?.()
  }
  let done = false
  const finish = (a: LoginAnswer) => {
    if (done) return
    done = true
    clearTimeout(timer)
    stop()
    settle(a)
  }
  const env = options.env ?? process.env
  if (apiUrlOf(env) === false) return { answer: Promise.resolve({ kind: 'error', message: BAD_API_URL }), stop: () => undefined, exited: Promise.resolve() }
  try {
    child = spawn(process.execPath, [cli, 'login'], {
      env: childEnv(env, home),
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    })
  } catch {
    return { answer: Promise.resolve({ kind: 'error', message: NO_LINK }), stop: () => undefined, exited: Promise.resolve() }
  }
  exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve()
    child.once('exit', () => resolve())
    child.once('error', () => resolve())
  }).then(() => {
    if (killTimer) clearTimeout(killTimer)
  })
  const timer = setTimeout(() => finish({ kind: 'error', message: NO_LINK }), options.timeoutMs ?? 20_000)
  child.on('error', () => finish({ kind: 'error', message: NO_LINK }))
  child.stdout!.setEncoding('utf8')
  child.stdout!.on('data', (chunk: string) => {
    // Read to the end so the command never blocks on a full pipe; once answered, nothing is kept.
    if (done) return
    const answered = reader.push(chunk)
    if (answered) finish(answered)
  })
  child.on('close', () => finish(reader.end()))
  return { answer, stop, exited }
}
