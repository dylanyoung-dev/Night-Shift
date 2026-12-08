import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'

// Claude Code deletes session logs older than `cleanupPeriodDays` (30 by default) when it starts.
// The Cost tab, Analyze and Usage read those logs, so Night Shift keeps them at least as long as
// its own run history: it raises the setting in the user's Claude settings, and never lowers it.

export const claudeSettingsPath = (): string => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json')

export type ClaudeRetention = { days: number; changed: boolean } | { error: string }

export function keepClaudeLogs(days: number, path = claudeSettingsPath()): ClaudeRetention {
  let settings: Record<string, unknown> = {}
  if (existsSync(path)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: `${path} isn't a JSON object; left it alone.` }
      settings = parsed as Record<string, unknown>
    } catch (err) {
      return { error: `Couldn't read ${path} (${(err as Error).message}); left it alone.` }
    }
  }
  const current = Number(settings.cleanupPeriodDays)
  if (Number.isFinite(current) && current >= days) return { days: current, changed: false }
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify({ ...settings, cleanupPeriodDays: days }, null, 2)}\n`)
  } catch (err) {
    return { error: `Couldn't write ${path}: ${(err as Error).message}` }
  }
  return { days, changed: true }
}
