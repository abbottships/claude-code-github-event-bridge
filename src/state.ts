// Small files in the data dir that let sessions agree on the newest settings
// and the newest broker build, so restarts converge instead of ping-ponging
// between an older session and a newer one.
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import gte from 'semver/functions/gte.js'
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

const write = (path: string, value: unknown) => writeFileAtomic.sync(path, JSON.stringify(value, null, 2), { mode: 0o600 })

export const readConfig = (dir: string) => readJson<ConfigFile>(join(dir, 'config.json'))
export const readBroker = (dir: string) => readJson<BrokerFile>(join(dir, 'broker.json'))

/** Record this session's settings if they're newer than what's on disk. Settings only move forward. */
export function publishConfig(dir: string, cf: ConfigFile) {
  ensureDir(dir)
  const cur = readConfig(dir)
  if (!cur || cur.startedAt <= cf.startedAt) write(join(dir, 'config.json'), cf)
}

/** Record this build's broker if it's at least as new as the recorded one, or that one is gone. */
export function publishBroker(dir: string, bf: BrokerFile) {
  ensureDir(dir)
  const cur = readBroker(dir)
  if (!cur || !existsSync(cur.path) || gte(bf.version, cur.version)) write(join(dir, 'broker.json'), bf)
}
