// Broker <-> session protocol: JSON-RPC (vscode-jsonrpc) over a Unix domain
// socket on macOS/Linux or a named pipe on Windows.
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Socket } from 'node:net'
import { z } from 'zod'
import { createMessageConnection, NotificationType, RequestType, RequestType0, SocketMessageReader, SocketMessageWriter } from 'vscode-jsonrpc/node'
import pkg from '../package.json' with { type: 'json' }
import { BrokerConfig } from './config.ts'
import { SUPPORTED_EVENTS } from './events.ts'

/** Bump when a method or message shape changes incompatibly. */
export const PROTOCOL = 2
export const VERSION: string = pkg.version

export const WatchSpec = z.object({
  id: z.string(),
  repo: z.string().toLowerCase(),
  events: z.array(z.enum(SUPPORTED_EVENTS)).default([]),
  actions: z.array(z.string()).default([]),
  pr: z.number().int().optional(),
  branch: z.string().optional(),
  sha: z.string().optional(),
  ignoreSenders: z.array(z.string()).default([]),
  note: z.string().default(''),
  once: z.boolean().default(false),
  expiresAt: z.number().optional(),
})
export type WatchSpec = z.infer<typeof WatchSpec>

export interface SessionInfo {
  pid: number
  cwd: string
  repos: string[] // owner/name of the session's GitHub remotes, lowercased
  startedAt: number
}

export interface Hello {
  protocol: number
  version: string
  session: SessionInfo
}
export interface Welcome {
  protocol: number
  version: string
  brokerPid: number
  listening: boolean
  port: number
  error?: string
  replacing?: boolean // broker is stepping aside for a newer client
}
export interface BrokerStatus {
  broker: { pid: number; version: string; listening: boolean; error: string | null; port: number; publicUrl: string | null }
  /** Whether these are set, never their values, so setup can tell what is missing. */
  configured: { webhookSecret: boolean; trustedAuthors: boolean }
  allowedRepos: string[]
  sessions: { cwd?: string; repos?: string[]; watches: number; you: boolean }[]
  standingWatches: { id: string; repo: string; note: string }[]
  bufferedEvents: number
  lastDelivery: { at: string; event: string; repo: string; outcome: string } | null
}
export interface RecentQuery {
  repo?: string
  pr?: number
  minutes?: number
  limit?: number
}
export interface EventPush {
  watchId: string
  done: boolean
  content: string
  meta: Record<string, string>
}

export const rpc = {
  hello: new RequestType<Hello, Welcome, void>('hello'),
  watch: new RequestType<WatchSpec, { id: string }, void>('watch'),
  unwatch: new RequestType<{ id: string }, { removed: boolean }, void>('unwatch'),
  status: new RequestType0<BrokerStatus, void>('status'),
  recent: new RequestType<RecentQuery, { at: string; content: string }[], void>('recent'),
  event: new NotificationType<EventPush>('event'),
}

export function connectionFor(sock: Socket) {
  return createMessageConnection(new SocketMessageReader(sock), new SocketMessageWriter(sock))
}

/**
 * Where the broker listens. Windows uses the named-pipe namespace. Unix socket
 * paths are limited to about 104 bytes on macOS, so long data dirs fall back to tmpdir.
 */
export function socketPath(dir: string): string {
  const tag = createHash('sha256').update(dir).digest('hex').slice(0, 12)
  if (process.platform === 'win32') return `\\\\.\\pipe\\gh-events-${tag}`
  const p = join(dir, 'broker.sock')
  return Buffer.byteLength(p) < 100 ? p : join(tmpdir(), `gh-events-${tag}.sock`)
}

export { BrokerConfig }
