// Small files in the data dir that let sessions agree on the newest settings
// and the newest broker build, so restarts converge instead of ping-ponging
// between an older session and a newer one.
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import gte from 'semver/functions/gte.js'
import pRetry from 'p-retry'
import writeFileAtomic from 'write-file-atomic'
import type { BrokerConfig } from './config.ts'

export interface ConfigFile {
  startedAt: number // when the session that wrote it started
  config: BrokerConfig
}
export interface BrokerFile {
  version: string
  path: string // entry script of that plugin version; the broker is `<path> broker`
}

export function ensureDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return null
  }
}

// On Windows, replacing a file fails with EPERM/EBUSY/EACCES while another
// process has it open, which happens when several sessions start at once.
const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES'])
const write = (path: string, value: unknown) =>
  pRetry(() => writeFileAtomic(path, JSON.stringify(value, null, 2), { mode: 0o600 }), {
    retries: 6,
    minTimeout: 20,
    maxTimeout: 250,
    randomize: true,
    shouldRetry: ({ error }) => TRANSIENT.has((error as NodeJS.ErrnoException).code ?? ''),
  })

export const readConfig = (dir: string) => readJson<ConfigFile>(join(dir, 'config.json'))
export const readBroker = (dir: string) => readJson<BrokerFile>(join(dir, 'broker.json'))

/**
 * Record this session's settings if they're newer than what's on disk. Settings only move forward.
 * Resolves false if the file couldn't be written; the caller carries on, since a session that
 * started at the same moment has just written equivalent settings.
 */
export async function publishConfig(dir: string, cf: ConfigFile): Promise<boolean> {
  ensureDir(dir)
  const cur = readConfig(dir)
  if (cur && cur.startedAt > cf.startedAt) return true
  return write(join(dir, 'config.json'), cf).then(
    () => true,
    () => false,
  )
}

/** Record this build's broker if it's at least as new as the recorded one, or that one is gone. Resolves false on failure. */
export async function publishBroker(dir: string, bf: BrokerFile): Promise<boolean> {
  ensureDir(dir)
  const cur = readBroker(dir)
  if (cur && existsSync(cur.path) && !gte(bf.version, cur.version)) return true
  return write(join(dir, 'broker.json'), bf).then(
    () => true,
    () => false,
  )
}
