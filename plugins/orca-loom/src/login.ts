// Signing loom-memory in from Orca. loom-memory (0.4.6+) runs the OAuth itself: `cli.js login`
// starts (or reuses) its loopback listener and prints the listener's link,
// `http://127.0.0.1:<port>/login/<key>`. Opened in a browser on this machine, that link sends the
// person to Loom and, when they are done, loom-memory saves the credential to config.json.
//
// The worker runs that command and reads the link from what it prints. The link holds a secret
// key, so it is handed to the panel only to be opened, and is never stored, posted or logged.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The only link the panel is ever given: loom-memory's loopback login link. */
export const LOGIN_LINK = /^http:\/\/127\.0\.0\.1:\d{4,5}\/login\/[A-Za-z0-9_-]{32,64}$/

export type LoginAnswer = { kind: 'link'; url: string } | { kind: 'connected' } | { kind: 'error'; message: string }

export const NO_CLI = 'loom-memory was not found. Install the loom-memory plugin in Claude Code, then try again.'
export const OLD_CLI = 'This loom-memory cannot sign in from Orca. Update the loom-memory plugin to 0.4.6 or later.'
export const NO_LINK = 'loom-memory could not prepare a login link. Check the network connection and try again.'

const newer = (a: string, b: string): number => {
  const pa = a.split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0)
  const pb = b.split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0)
  return 0
}

/**
 * loom-memory's cli.js: LOOM_MEMORY_CLI when set, else the newest loom-memory Claude Code
 * installed (its `installed_plugins.json`, under CLAUDE_CONFIG_DIR or ~/.claude). null when there
 * is none on this machine.
 */
export function findLoomMemoryCli(env: Record<string, string | undefined> = process.env): string | null {
  if (env.LOOM_MEMORY_CLI) return existsSync(env.LOOM_MEMORY_CLI) ? env.LOOM_MEMORY_CLI : null
  let installed: unknown
  try {
    installed = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'plugins', 'installed_plugins.json'), 'utf8'))
  } catch {
    return null
  }
  const plugins = (installed as { plugins?: Record<string, unknown> } | null)?.plugins ?? {}
  const found: { cli: string; version: string }[] = []
  for (const [name, entries] of Object.entries(plugins)) {
    if (!name.startsWith('loom-memory@') || !Array.isArray(entries)) continue
    for (const entry of entries as { installPath?: unknown; version?: unknown }[]) {
      if (typeof entry?.installPath !== 'string') continue
      const cli = join(entry.installPath, 'dist', 'cli.js')
      if (existsSync(cli)) found.push({ cli, version: typeof entry.version === 'string' ? entry.version : '0' })
    }
  }
  found.sort((a, b) => newer(a.version, b.version))
  return found[0]?.cli ?? null
}

/**
 * Runs `cli.js login` for the data folder `home` and answers with the link it prints, or that
 * loom-memory is already signed in. Once the link is read the command is stopped: the listener
 * it started runs on by itself. Nothing it prints is kept or logged.
 */
export function runLogin(cli: string, home: string, timeoutMs = 20_000): Promise<LoginAnswer> {
  return new Promise((resolve) => {
    let out = ''
    let done = false
    const finish = (answer: LoginAnswer) => {
      if (done) return
      done = true
      clearTimeout(timer)
      out = ''
      if (child.exitCode === null) child.kill('SIGTERM')
      resolve(answer)
    }
    // Orca's worker may run inside Electron: ELECTRON_RUN_AS_NODE makes its binary plain Node.
    const child = spawn(process.execPath, [cli, 'login'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', LOOM_MEMORY_HOME: home },
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    })
    const timer = setTimeout(() => finish({ kind: 'error', message: NO_LINK }), timeoutMs)
    child.on('error', () => finish({ kind: 'error', message: NO_LINK }))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (done) return
      out = (out + chunk).slice(-65_536)
      read(false)
    })
    child.on('close', () => {
      read(true)
      finish({ kind: 'error', message: /Usage:/.test(out) ? OLD_CLI : NO_LINK })
    })
    /** Looks at whole lines only (the last one too once the command ended), so a link that has
     * only partly arrived is never taken for a shorter one. */
    function read(ended: boolean) {
      const lines = out.split('\n')
      if (!ended) lines.pop()
      for (const line of lines) {
        if (/already signed in/i.test(line)) return finish({ kind: 'connected' })
        const url = line.trim()
        if (LOGIN_LINK.test(url)) return finish({ kind: 'link', url })
      }
    }
  })
}
