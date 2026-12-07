// Settings arrive as environment variables: Claude Code substitutes the
// plugin's userConfig values into the MCP server's env (see plugin.json).
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir, platform } from 'node:os'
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

// The webhook secret setting is either the secret itself or a reference, so it need not sit in
// settings.json or config.json: `keychain:<name>` (macOS Keychain, or libsecret on Linux) or `file:<path>`.
const REF = /^(keychain|file):(.+)$/s
const KEYCHAIN_NAME = /^[A-Za-z0-9][\w.@:-]*$/
const CACHE_MS = 60_000
const cache = new Map<string, { value: string; at: number }>()

type Run = (cmd: string, args: string[]) => string
const run: Run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 })

/** Turn the secret setting into the secret. Throws, without echoing any value, if a reference can't be read. */
export function resolveSecret(setting: string, exec: Run = run, os: string = platform()): string {
  const m = REF.exec(setting)
  if (!m) return setting
  const hit = cache.get(setting)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value
  const [, kind, target] = m as unknown as [string, string, string]
  let value: string
  try {
    if (kind === 'file') value = readFileSync(target.replace(/^~(?=\/|$)/, homedir()), 'utf8')
    else if (!KEYCHAIN_NAME.test(target)) throw new Error('bad keychain item name')
    else if (os === 'darwin') value = exec('security', ['find-generic-password', '-s', target, '-w'])
    else if (os === 'linux') value = exec('secret-tool', ['lookup', 'service', target])
    else throw new Error(`keychain: references aren't supported on ${os}; use file:<path>`)
  } catch (err) {
    throw new Error(`couldn't read the webhook secret from ${kind}:${kind === 'file' ? target : target.slice(0, 64)}: ${(err as Error).message.split('\n')[0]}`)
  }
  value = value.trim()
  if (!value) throw new Error(`the webhook secret at ${kind}:${target} is empty`)
  cache.set(setting, { value, at: Date.now() })
  return value
}
