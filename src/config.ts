// Settings arrive as environment variables: Claude Code substitutes the
// plugin's userConfig values into the MCP server's env (see plugin.json).
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

const csv = z
  .string()
  .default('')
  .transform(s => s.split(/[\s,]+/).map(x => x.trim().toLowerCase()).filter(Boolean))

export const BrokerConfig = z.object({
  secret: z.string(),
  port: z.number().int().min(1).max(65535),
  publicUrl: z.string(),
  allowedRepos: z.array(z.string()),
  trustedAuthors: z.array(z.string()),
  ignoreSenders: z.array(z.string()),
  idleMinutes: z.number().min(0),
})
export type BrokerConfig = z.infer<typeof BrokerConfig>

const Env = z.object({
  GH_EVENTS_SECRET: z.string().default(''),
  GH_EVENTS_PORT: z.coerce.number().int().min(1).max(65535).default(8788),
  GH_EVENTS_PUBLIC_URL: z.string().default('').transform(s => s.replace(/\/+$/, '')),
  GH_EVENTS_ALLOWED_REPOS: csv,
  GH_EVENTS_TRUSTED_AUTHORS: csv,
  GH_EVENTS_IGNORE_SENDERS: csv,
  GH_EVENTS_IDLE_MINUTES: z.coerce.number().min(0).default(240),
})

/** Unset userConfig values can arrive as an empty string; treat those as unset. */
const nonEmpty = (env: NodeJS.ProcessEnv) => Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ''))

export function configFromEnv(env = process.env): BrokerConfig {
  const e = Env.parse(nonEmpty(env))
  return {
    secret: e.GH_EVENTS_SECRET,
    port: e.GH_EVENTS_PORT,
    publicUrl: e.GH_EVENTS_PUBLIC_URL,
    allowedRepos: e.GH_EVENTS_ALLOWED_REPOS,
    trustedAuthors: e.GH_EVENTS_TRUSTED_AUTHORS,
    ignoreSenders: e.GH_EVENTS_IGNORE_SENDERS,
    idleMinutes: e.GH_EVENTS_IDLE_MINUTES,
  }
}

/** Persistent per-user directory: the plugin's data dir, or ~/.gh-events outside Claude Code. */
export function dataDir(env = process.env): string {
  return env.GH_EVENTS_DATA || env.CLAUDE_PLUGIN_DATA || join(homedir(), '.gh-events')
}

/** `owner/*` or exact `owner/repo`. */
export function repoAllowed(allowed: readonly string[], repo: string): boolean {
  const r = repo.toLowerCase()
  return allowed.some(p => (p.endsWith('/*') ? r.startsWith(p.slice(0, -1)) : r === p))
}
