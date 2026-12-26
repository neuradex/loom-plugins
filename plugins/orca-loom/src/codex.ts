// Only this worker reads the local observation. No profile or raw record crosses into the panel.
import { lstatSync } from 'node:fs'
import { join } from 'node:path'

const events = new Set(['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd', 'PreToolUse', 'PostToolUse', 'PreCompact', 'SubagentStop'])
const week = 7 * 86_400_000

export type CodexNotice = { kind: 'approved' | 'all' | 'recall'; modified: boolean; checked: number }

export function summarize(rows: Record<string, unknown>[], now: number): CodexNotice | null {
  let count = 0
  let approved = false
  let all = true
  let modified = true
  let latest = 0
  const seen = new Set<string>()
  for (const row of rows) {
    const { profile, attempt, checked, version, state, blocked } = row
    if (
      Object.keys(row).length !== 6 ||
      typeof profile !== 'string' || !/^[a-f0-9]{64}$/.test(profile) || seen.has(profile) ||
      typeof attempt !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(attempt) ||
      typeof checked !== 'number' || !Number.isSafeInteger(checked) || checked <= 0 || checked > now ||
      typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) ||
      typeof blocked !== 'string' || blocked.length > 256
    ) return null
    seen.add(profile)
    let list: unknown
    try { list = JSON.parse(blocked) } catch { return null }
    if (!Array.isArray(list) || list.some(x => !events.has(x)) || new Set(list).size !== list.length) return null
    if (state !== 'unknown' && state !== 'approved' && state !== 'modified' && state !== 'untrusted') return null
    if ((state === 'unknown' || state === 'approved') !== (list.length === 0)) return null
    if (now - checked >= week) continue
    if (state === 'unknown') return null
    if (state === 'approved') approved = true
    else if (!list.includes('UserPromptSubmit')) return null
    count++
    latest = Math.max(latest, checked)
    all &&= list.length === events.size
    modified &&= state === 'modified'
  }
  if (!count || (approved && count > 1)) return null
  return { kind: approved ? 'approved' : all ? 'all' : 'recall', modified, checked: latest }
}

export async function readCodex(home: string): Promise<CodexNotice | null> {
  try {
    const file = join(home, 'codex-approval-v1.sqlite')
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) return null
    for (const suffix of ['-journal', '-wal', '-shm']) {
      if (lstatSync(file + suffix, { throwIfNoEntry: false })) return null
    }
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF')
      if (db.prepare('PRAGMA user_version').get()?.user_version !== 0) return null
      const objects = db.prepare('SELECT type, name FROM sqlite_schema LIMIT 2').all()
      if (objects.length !== 1 || objects[0]?.type !== 'table' || objects[0].name !== 'observations') return null
      return summarize(db.prepare('SELECT * FROM observations').all(), Date.now())
    } finally { db.close() }
  } catch {
    return null
  }
}
