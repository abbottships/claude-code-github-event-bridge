// A session's connection to the shared broker. Starts the broker if nobody
// answers, reconnects with backoff when it goes away, and re-registers this
// session's watches after every reconnect. The session owns its watches; the
// broker only mirrors them.
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { existsSync, openSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { join } from 'node:path'
import pRetry from 'p-retry'
import type { MessageConnection } from 'vscode-jsonrpc/node'
import type { Logger } from 'pino'
import { connectionFor, PROTOCOL, rpc, socketPath, VERSION, type EventPush, type RecentQuery, type ReplayQuery, type SessionInfo, type Welcome, type WatchSpec } from '../protocol.ts'
import { readBroker } from '../state.ts'

/** The script this process was started from (dist/gh-events.mjs, or src/main.ts in development). The broker is the same file run with `broker`. */
export const ENTRY = process.argv[1]!

interface Events {
  event: [EventPush]
  /** After every successful hello and watch re-registration, including reconnects to a new broker. */
  connected: [Welcome]
}

export class BrokerClient extends EventEmitter<Events> {
  readonly watches = new Map<string, WatchSpec>()
  welcome: Welcome | null = null
  private conn: MessageConnection | null = null
  private closing = false
  private lastSpawn = 0
  private readonly sock: string
  private readonly dir: string
  private readonly session: SessionInfo
  private readonly log: Logger

  constructor(dir: string, session: SessionInfo, log: Logger) {
    super()
    this.dir = dir
    this.session = session
    this.log = log
    this.sock = socketPath(dir)
  }

  get connected() {
    return this.conn !== null && this.welcome !== null && !this.welcome.replacing
  }

  start() {
    void this.connectLoop()
  }

  close() {
    this.closing = true
    this.conn?.dispose()
  }

  async watch(spec: WatchSpec) {
    this.prune()
    if (this.connected) await this.conn!.sendRequest(rpc.watch, spec)
    this.watches.set(spec.id, spec) // registered on (re)connect if not connected now
  }

  async unwatch(id: string) {
    const had = this.watches.delete(id)
    if (this.connected) await this.conn!.sendRequest(rpc.unwatch, { id }).catch(() => undefined)
    return had
  }

  status() {
    return this.request(c => c.sendRequest(rpc.status))
  }

  replay(q: ReplayQuery) {
    return this.request(c => c.sendRequest(rpc.replay, q))
  }

  recent(q: RecentQuery) {
    return this.request(c => c.sendRequest(rpc.recent, q))
  }

  private request<T>(fn: (c: MessageConnection) => Promise<T>): Promise<T> {
    if (!this.connected) return Promise.reject(new Error('not connected to the broker yet'))
    return fn(this.conn!)
  }

  private prune() {
    for (const [id, w] of this.watches) if (w.expiresAt && w.expiresAt < Date.now()) this.watches.delete(id)
  }

  private async connectLoop() {
    if (this.closing) return
    try {
      const sock = await pRetry(() => this.connectOrSpawn(), {
        retries: Number.POSITIVE_INFINITY,
        minTimeout: 150,
        maxTimeout: 5000,
        factor: 1.6,
        randomize: true,
        shouldRetry: () => !this.closing,
      })
      await this.attach(sock)
    } catch (err) {
      if (!this.closing) this.log.error({ err }, 'giving up on the broker')
    }
  }

  private async connectOrSpawn(): Promise<Socket> {
    const sock = connect(this.sock)
    try {
      await once(sock, 'connect')
      return sock
    } catch (err) {
      sock.destroy()
      // Nobody home. Start a broker; if several sessions race, the port picks the winner.
      if (Date.now() - this.lastSpawn > 2000) this.spawnBroker()
      throw err
    }
  }

  private spawnBroker() {
    this.lastSpawn = Date.now()
    const recorded = readBroker(this.dir)
    const script = recorded && existsSync(recorded.path) ? recorded.path : ENTRY
    const out = openSync(join(this.dir, 'broker.stderr.log'), 'a')
    const child = spawn(process.execPath, [script, 'broker'], {
      detached: true, // outlives this session
      stdio: ['ignore', out, out],
      windowsHide: true,
      env: { ...process.env, GH_EVENTS_DATA: this.dir },
    })
    child.unref()
    this.log.info({ script, brokerPid: child.pid }, 'started broker')
  }

  private async attach(sock: Socket) {
    const conn = connectionFor(sock)
    this.conn = conn
    conn.onNotification(rpc.event, e => {
      if (e.done) this.watches.delete(e.watchId)
      this.emit('event', e)
    })
    // Drive reconnection from the socket, not the JSON-RPC connection: a reset
    // (e.g. the broker was killed) arrives as 'error', after which only the
    // socket's 'close' is guaranteed to fire.
    sock.on('error', err => this.log.debug({ err }, 'broker socket error'))
    sock.once('close', () => {
      conn.dispose()
      if (this.conn === conn) {
        this.conn = null
        this.welcome = null
      }
      if (!this.closing) {
        this.log.info('broker connection closed; reconnecting')
        void this.connectLoop()
      }
    })
    conn.listen()

    try {
      this.welcome = await conn.sendRequest(rpc.hello, { protocol: PROTOCOL, version: VERSION, session: this.session })
    } catch (err) {
      this.log.warn({ err }, 'hello failed')
      conn.dispose()
      return
    }
    const welcome = this.welcome
    if (welcome.replacing) {
      this.log.info({ old: welcome.version }, 'older broker is stepping aside')
      return // it exits; onClose reconnects and starts ours
    }
    if (welcome.error) this.log.warn(welcome.error)
    this.prune()
    await Promise.all([...this.watches.values()].map(w => conn.sendRequest(rpc.watch, w).catch((err: unknown) => this.log.warn({ err, id: w.id }, 're-register failed'))))
    this.emit('connected', welcome)
  }
}
