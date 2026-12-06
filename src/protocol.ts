// Wire protocol between the broker and the per-session shims: newline-delimited
// JSON over a Unix domain socket (macOS/Linux) or a named pipe (Windows).
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Socket } from 'node:net'

/** Bump when a message shape changes incompatibly. */
export const PROTOCOL = 1

/** Injected at build time from package.json; "dev" when running from source. */
export const VERSION: string = (globalThis as any).__GH_EVENTS_VERSION__ ?? 'dev'

export interface BrokerConfig {
  secret: string
  port: number
  publicUrl: string
  allowedRepos: string[]
  trustedAuthors: string[]
  ignoreSenders: string[]
  idleMinutes: number // exit after this long with no sessions connected; 0 = never
}

export interface WatchSpec {
  id: string
  repo: string
  events: string[]
  actions: string[]
  pr?: number
  branch?: string
  sha?: string
  ignore_senders: string[]
  note: string
  once: boolean
  expires_at?: number
}

export interface SessionInfo {
  pid: number
  cwd: string
  repos: string[] // owner/name of the session's git remotes, lowercased
  started_at: number
}

// shim → broker
export type ClientMsg =
  | { t: 'hello'; protocol: number; version: string; session: SessionInfo; config: BrokerConfig }
  | { t: 'watch'; rid: number; spec: WatchSpec }
  | { t: 'unwatch'; rid: number; id: string }
  | { t: 'status'; rid: number }
  | { t: 'recent'; rid: number; repo?: string; pr?: number; minutes?: number; limit?: number }
  | { t: 'shutdown'; rid: number; reason: string }

// broker → shim
export type ServerMsg =
  | { t: 'welcome'; protocol: number; version: string; broker_pid: number; listening: boolean; port: number; error?: string }
  | { t: 'res'; rid: number; ok: true; result: unknown }
  | { t: 'res'; rid: number; ok: false; error: string }
  | { t: 'event'; watch_id: string; done: boolean; content: string; meta: Record<string, string> }

export function dataDir(): string {
  return process.env.GH_EVENTS_DATA || process.env.CLAUDE_PLUGIN_DATA || join(homedir(), '.gh-events')
}

/**
 * Where the broker listens. Windows uses a named pipe in the pipe namespace.
 * Unix socket paths are limited to ~104 bytes on macOS, so fall back to tmpdir.
 */
export function socketPath(dir = dataDir()): string {
  const tag = createHash('sha256').update(dir).digest('hex').slice(0, 12)
  if (process.platform === 'win32') return `\\\\.\\pipe\\gh-events-${tag}`
  const p = join(dir, 'broker.sock')
  return Buffer.byteLength(p) < 100 ? p : join(tmpdir(), `gh-events-${tag}.sock`)
}

/** Attach an NDJSON reader to a socket. */
export function onLines(sock: Socket, fn: (msg: any) => void) {
  let buf = ''
  sock.setEncoding('utf8')
  sock.on('data', (chunk: string) => {
    buf += chunk
    let i: number
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      try {
        fn(JSON.parse(line))
      } catch {
        /* ignore malformed line */
      }
    }
    if (buf.length > 10 * 1024 * 1024) sock.destroy() // runaway peer
  })
}

export function send(sock: Socket, msg: ClientMsg | ServerMsg) {
  if (!sock.destroyed) sock.write(JSON.stringify(msg) + '\n')
}

/** Compare "1.2.3" style versions; "dev" sorts highest so local builds win. */
export function cmpVersion(a: string, b: string): number {
  if (a === b) return 0
  if (a === 'dev') return 1
  if (b === 'dev') return -1
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d) return Math.sign(d)
  }
  return 0
}
