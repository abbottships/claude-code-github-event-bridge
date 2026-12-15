// The broker: one per user, started on demand by the first session. It owns
// the webhook port, verifies and filters deliveries, keeps a 24-hour buffer,
// and pushes each event to the sessions whose watches match it.
import { once } from 'node:events'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import type { Server as HttpServer } from 'node:http'
import { connect, createServer, type Server as NetServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createAdaptorServer } from '@hono/node-server'
import gt from 'semver/functions/gt.js'
import { z } from 'zod'
import type { BrokerConfig } from '../config.ts'
import { dataDir, repoAllowed, resolveSecret } from '../config.ts'
import { fileLogger } from '../log.ts'
import { connectionFor, PROTOCOL, rpc, socketPath, VERSION, WatchSpec, type BrokerStatus } from '../protocol.ts'
import { ensureDir, readConfig } from '../state.ts'
import { createApp } from './http.ts'
import { Router, type Session } from './router.ts'

const OWNER_CHECK_MS = 3000
const HTTP_RETRY_MS = 2000

/** Run the broker in this process. Nothing happens at import time, so the session and broker can share one bundle. */
export async function runBroker(): Promise<void> {
  const DIR = dataDir()
  ensureDir(DIR)
  const SOCK = socketPath(DIR)
  const PID_FILE = join(DIR, 'broker.pid')
  const log = fileLogger('broker', DIR)

  // ------------------------------------------------------------------ settings ----
  // The newest session's settings, recorded in config.json. Re-read whenever a session says hello.
  let config: BrokerConfig
  let configStartedAt = 0
  function reloadConfig(): { portChanged: boolean } {
    const f = readConfig(DIR)
    if (!f || f.startedAt <= configStartedAt) return { portChanged: false }
    const portChanged = configStartedAt !== 0 && f.config.port !== config.port
    config = f.config
    configStartedAt = f.startedAt
    log.info({ from: new Date(f.startedAt).toISOString() }, 'settings loaded')
    return { portChanged }
  }
  reloadConfig()

  // The setting may be a keychain:/file: reference; resolve it per use (cached briefly), and treat failure as "no secret".
  let secretError = ''
  function secretNow(): string {
    try {
      const s = resolveSecret(config.secret)
      secretError = ''
      return s
    } catch (err) {
      if (secretError !== (err as Error).message) log.error({ err }, 'webhook secret unavailable: every webhook will be rejected')
      secretError = (err as Error).message
      return ''
    }
  }
  if (!config!) {
    log.error('no config.json in the data dir; a session must start the broker')
    process.exit(1)
  }

  const router = new Router(() => config, loadStandingWatches(), (msg, extra) => log.info(extra, msg))
  let httpError: string | undefined
  let http: HttpServer
  let ipc: NetServer
  let idleTimer: NodeJS.Timeout | undefined
  let nextSessionId = 1

  // ------------------------------------------------------------------- startup ----
  // The webhook port is the lock: the OS hands it to exactly one process and
  // frees it when that process dies. Only the winner touches the socket.
  await startHttp()
  await startIpc()
  writeFileSync(PID_FILE, String(process.pid))
  log.info({ version: VERSION, port: config.port, http: httpError ?? 'up', ipc: SOCK }, 'broker started')
  armIdleTimer()
  // Whichever broker's pid is in broker.pid owns the data dir. If it's someone else's, or the file is gone (the
  // data dir was wiped by a reinstall), this broker is an orphan that nobody can reach: stand down and free the port.
  setInterval(() => {
    if (!ownsDataDir()) shutdown('another broker owns the data dir, or it was removed', true)
  }, OWNER_CHECK_MS).unref()
  // A broker that couldn't get the port keeps trying, so it recovers when the previous holder exits.
  if (httpError) retryHttp()
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))

  async function startHttp() {
    const app = createApp({
      secret: () => secretNow(),
      onEvent: e => router.handle(e),
      isDuplicate: id => router.isDuplicate(id),
      health: () => ({
        version: VERSION,
        sessions: router.sessions.size,
        watches: [...router.sessions.values()].reduce((n, s) => n + s.watches.size, 0),
      }),
    })
    http = createAdaptorServer({ fetch: app.fetch }) as HttpServer
    try {
      await listenHttp()
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EADDRINUSE') {
        // Another broker may have taken the port a moment ago and not opened its socket yet.
        for (let i = 0; i < 6; i++) {
          if (await brokerAlive()) {
            log.info('another broker owns the port; exiting')
            process.exit(0)
          }
          await sleep(300)
        }
      }
      // Keep serving the socket so sessions can see why nothing arrives.
      httpError = `port ${config.port} unavailable (${code ?? (err as Error).message})`
      log.error(httpError)
    }
  }

  async function listenHttp() {
    http.listen(config.port, '127.0.0.1')
    await once(http, 'listening')
    httpError = undefined
  }

  function retryHttp() {
    const timer = setInterval(() => {
      listenHttp().then(
        () => {
          clearInterval(timer)
          log.info({ port: config.port }, 'got the webhook port after retrying')
        },
        () => {}, // still taken; try again next time
      )
    }, HTTP_RETRY_MS)
  }

  function ownsDataDir(): boolean {
    try {
      return readFileSync(PID_FILE, 'utf8') === String(process.pid)
    } catch {
      return false
    }
  }

  async function startIpc() {
    ipc = createServer(sock => attachSession(sock))
    const listen = async () => {
      ipc.listen(SOCK)
      await once(ipc, 'listening')
    }
    try {
      await listen()
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err
      if (await brokerAlive()) {
        log.info('socket owned by a live broker; exiting')
        process.exit(0)
      }
      // A stale socket file left by a crashed broker. Safe to remove: we hold the port.
      if (process.platform !== 'win32') unlinkSync(SOCK)
      await listen()
    }
  }

  async function brokerAlive(): Promise<boolean> {
    const sock = connect(SOCK)
    try {
      await once(sock, 'connect', { signal: AbortSignal.timeout(1000) })
      return true
    } catch {
      return false
    } finally {
      sock.destroy()
    }
  }

  // ------------------------------------------------------------------ sessions ----
  function attachSession(sock: import('node:net').Socket) {
    const conn = connectionFor(sock)
    const session: Session = { id: nextSessionId++, watches: new Map(), push: e => void conn.sendNotification(rpc.event, e) }
    router.sessions.set(session.id, session)
    armIdleTimer()

    conn.onRequest(rpc.hello, hello => {
      session.info = hello.session
      // A newer plugin version is connecting: step aside so it can start its own broker.
      if (hello.protocol !== PROTOCOL || gt(hello.version, VERSION)) {
        setImmediate(() => shutdown(`newer client ${hello.version} (protocol ${hello.protocol})`))
        return { protocol: PROTOCOL, version: VERSION, brokerPid: process.pid, listening: false, port: config.port, replacing: true }
      }
      if (reloadConfig().portChanged) setImmediate(() => shutdown('webhook port changed in settings'))
      log.info({ session: session.id, ...hello.session }, 'session joined')
      return { protocol: PROTOCOL, version: VERSION, brokerPid: process.pid, listening: !httpError, port: config.port, error: httpError }
    })

    conn.onRequest(rpc.watch, raw => {
      const spec = WatchSpec.parse(raw)
      if (!repoAllowed(config.allowedRepos, spec.repo))
        throw new Error(`${spec.repo} is not in the allowed repos (${config.allowedRepos.join(', ') || 'none set'})`)
      session.watches.set(spec.id, spec)
      return { id: spec.id }
    })

    conn.onRequest(rpc.unwatch, ({ id }) => ({ removed: session.watches.delete(id) }))

    conn.onRequest(rpc.status, (): BrokerStatus => ({
      broker: { pid: process.pid, version: VERSION, listening: !httpError, error: httpError ?? null, port: config.port, publicUrl: config.publicUrl || null },
      configured: { webhookSecret: Boolean(secretNow()), trustedAuthors: config.trustedAuthors.length > 0 },
      allowedRepos: config.allowedRepos,
      sessions: [...router.sessions.values()].map(s => ({ cwd: s.info?.cwd, repos: s.info?.repos, watches: s.watches.size, you: s.id === session.id })),
      standingWatches: router.standing.map(w => ({ id: w.id, repo: w.repo, note: w.note })),
      bufferedEvents: router.bufferedCount,
      lastDelivery: router.lastDelivery,
    }))

    conn.onRequest(rpc.recent, q => router.recent(q))

    conn.onRequest(rpc.replay, q => {
      const spec = WatchSpec.parse(q.spec)
      if (!repoAllowed(config.allowedRepos, spec.repo)) throw new Error(`${spec.repo} is not in the allowed repos`)
      return router.replay({ ...q, spec })
    })

    // The socket's 'close' always fires, including after a reset; the connection's onClose may not.
    sock.on('error', err => log.debug({ err, session: session.id }, 'session socket error'))
    sock.once('close', () => {
      conn.dispose()
      router.sessions.delete(session.id)
      log.info({ session: session.id, left: router.sessions.size }, 'session left')
      armIdleTimer()
    })
    conn.listen()
  }

  // ------------------------------------------------------------------ lifetime ----
  function armIdleTimer() {
    clearTimeout(idleTimer)
    idleTimer = undefined
    if (router.sessions.size === 0 && config.idleMinutes > 0)
      idleTimer = setTimeout(() => shutdown(`idle for ${config.idleMinutes} min with no sessions`), config.idleMinutes * 60_000)
  }

  /**
   * `standDown`: this broker no longer owns the data dir. It must not touch the socket or pid file,
   * which now belong to another broker, and closing a Unix socket server would unlink the socket path.
   */
  function shutdown(reason: string, standDown = false) {
    log.info({ reason }, 'shutting down')
    // Each step runs on its own, so one failure (e.g. a file Windows has locked) can't skip the rest.
    const step = (what: string, fn: () => void) => {
      try {
        fn()
      } catch (err) {
        log.warn({ err }, `shutdown: ${what} failed`)
      }
    }
    if (!standDown) step('close ipc', () => ipc?.close())
    step('close http', () => http?.close())
    if (!standDown) step('remove socket', () => process.platform !== 'win32' && existsSync(SOCK) && unlinkSync(SOCK))
    if (!standDown) step('remove pid file', () => existsSync(PID_FILE) && readFileSync(PID_FILE, 'utf8') === String(process.pid) && unlinkSync(PID_FILE))
    step('flush log', () => log.flush())
    // Closing the server doesn't drop live connections; exiting does, and sessions then reconnect.
    setTimeout(() => process.exit(0), 50)
  }

  function loadStandingWatches(): WatchSpec[] {
    const path = join(DIR, 'watches.json')
    if (!existsSync(path)) return []
    try {
      const list = z.array(z.record(z.string(), z.unknown())).parse(JSON.parse(readFileSync(path, 'utf8')))
      return list.map((w, i) => WatchSpec.parse({ id: `standing-${i + 1}`, note: 'standing watch', ...w, once: false }))
    } catch (err) {
      log.error({ err }, 'watches.json is invalid; ignoring it')
      return []
    }
  }
}
