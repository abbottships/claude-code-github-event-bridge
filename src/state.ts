// Small files in the data dir that let sessions agree on the newest config and
// the newest broker build, so restarts converge instead of ping-ponging between
// an old session and a new one.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cmpVersion, type BrokerConfig } from './protocol.ts'

export interface ConfigFile {
  started_at: number // when the session that wrote it started
  config: BrokerConfig
}
export interface BrokerFile {
  version: string
  path: string // absolute path to broker.js in that plugin version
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

function writeJsonAtomic(path: string, value: unknown) {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
  try {
    renameSync(tmp, path)
  } catch {
    // Windows can refuse to replace a file another process has open; fall back to a plain write.
    writeFileSync(path, JSON.stringify(value, null, 2), { mode: 0o600 })
    try {
      unlinkSync(tmp)
    } catch {}
  }
  try {
    chmodSync(path, 0o600)
  } catch {
    /* windows */
  }
}

export const readConfig = (dir: string) => readJson<ConfigFile>(join(dir, 'config.json'))
export const readBroker = (dir: string) => readJson<BrokerFile>(join(dir, 'broker.json'))

/** Record this session's config if it is newer than what's on disk. Config only moves forward. */
export function publishConfig(dir: string, cf: ConfigFile) {
  ensureDir(dir)
  const cur = readConfig(dir)
  if (!cur || cur.started_at <= cf.started_at) writeJsonAtomic(join(dir, 'config.json'), cf)
}

/** Record this build's broker if it is at least as new as the recorded one (or that one is gone). */
export function publishBroker(dir: string, bf: BrokerFile) {
  ensureDir(dir)
  const cur = readBroker(dir)
  if (!cur || !existsSync(cur.path) || cmpVersion(bf.version, cur.version) >= 0) writeJsonAtomic(join(dir, 'broker.json'), bf)
}
