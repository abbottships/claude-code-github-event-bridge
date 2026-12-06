#!/usr/bin/env node
/**
 * gh-events broker. One per user, started on demand by the first session's shim.
 * Owns the webhook port, verifies and filters deliveries, keeps a short event
 * buffer, and routes each event to the sessions whose watches match it.
 *
 * Cross-platform: node:http + node:net only (Unix socket or Windows named pipe).
 */
import { appendFileSync, existsSync, readFileSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import { connect, createServer as createNetServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { normalize, render, verifySignature, type NormalizedEvent } from './github.ts'
import { cmpVersion, dataDir, onLines, PROTOCOL, send, socketPath, VERSION, type BrokerConfig, type ClientMsg, type SessionInfo, type WatchSpec } from './protocol.ts'
import { ensureDir, readConfig } from './state.ts'
import { matches } from './watches.ts'

const DIR = dataDir()
ensureDir(DIR)
const SOCK = socketPath(DIR)
const LOG = join(DIR, 'broker.log')
const MAX_BODY = 5 * 1024 * 1024
const BUFFER_MAX = 1000
const BUFFER_MS = 24 * 60 * 60_000

function log(...a: unknown[]) {
  const line = `${new Date().toISOString()} [broker ${process.pid}] ${a.map(String).join(' ')}\n`
  try {
    if (existsSync(LOG) && statSync(LOG).size > 1_000_000) truncateSync(LOG, 0)
    appendFileSync(LOG, line)
  } catch {}
  if (process.env.GH_EVENTS_BROKER_STDERR) process.stderr.write(line)
}

// ------------------------------------------------------------------ config ----
let cfgStartedAt = 0
let cfg: BrokerConfig = { secret: '', port: 8788, publicUrl: '', allowedRepos: [], trustedAuthors: [], ignoreSenders: [], idleMinutes: 240 }
function loadConfig(): boolean {
  const f = readConfig(DIR)
  if (!f || f.started_at <= cfgStartedAt) return false
  const portChanged = cfgStartedAt !== 0 && f.config.port !== cfg.port
  cfg = f.config
  cfgStartedAt = f.started_at
  log('config loaded from session started', new Date(f.started_at).toISOString())
  return portChanged
}
loadConfig()

const repoAllowed = (repo: string) =>
  cfg.allowedRepos.some(p => (p.endsWith('/*') ? repo.startsWith(p.slice(0, -1)) : repo === p))

// ------------------------------------------------------------------- state ----
interface Conn {
  id: number
  sock: Socket
  session?: SessionInfo
  version?: string
  watches: Map<string, WatchSpec>
}
const conns = new Map<number, Conn>()
let nextConn = 1
const standing: WatchSpec[] = loadStanding()
const buffer: { at: number; e: NormalizedEvent; content: string }[] = []
const seenDeliveries: string[] = []
let lastDelivery: { at: string; event: string; repo: string; outcome: string } | null = null
let idleTimer: NodeJS.Timeout | null = null
let http: HttpServer
let httpError: string | undefined // set when we couldn't get the webhook port
let ipc: ReturnType<typeof createNetServer>

// ---------------------------------------------------------- start sequence ----
// The webhook port is the mutex: the kernel gives it to exactly one process and
// releases it if that process dies, on every OS. Only the winner touches the socket.
await start()

async function start() {
  http = createHttpServer(handleHttp)
  try {
    await listenHttp(cfg.port)
  } catch (e: any) {
    if (e.code === 'EADDRINUSE') {
      // Another broker may have won the port a moment ago and not opened its socket yet.
      for (let i = 0; i < 6; i++) {
        if (await brokerAlive()) {
          log('another broker already owns the port; exiting')
          process.exit(0)
        }
        await new Promise(r => setTimeout(r, 300))
      }
    }
    log(`cannot listen on ${cfg.port}: ${e.code ?? e.message}`)
    // Still serve the socket so sessions can see *why* nothing arrives.
    httpError = `port ${cfg.port} unavailable (${e.code ?? e.message})`
  }
  await listenIpc()
  writeFileSync(join(DIR, 'broker.pid'), String(process.pid))
  log(`broker ${VERSION} up; http ${httpError ? 'DOWN' : cfg.port}; ipc ${SOCK}`)
  armIdle()
}

function listenHttp(port: number) {
  return new Promise<void>((resolve, reject) => {
    const onErr = (e: Error) => reject(e)
    http.once('error', onErr)
    http.listen(port, '127.0.0.1', () => {
      http.off('error', onErr)
      resolve()
    })
  })
}

function brokerAlive(): Promise<boolean> {
  return new Promise(resolve => {
    const s = connect(SOCK)
    s.once('connect', () => (s.destroy(), resolve(true)))
    s.once('error', () => resolve(false))
    setTimeout(() => (s.destroy(), resolve(false)), 1000)
  })
}

async function listenIpc() {
  ipc = createNetServer(onConnection)
  const tryListen = () =>
    new Promise<void>((resolve, reject) => {
      ipc.once('error', reject)
      ipc.listen(SOCK, () => (ipc.off('error', reject), resolve()))
    })
  try {
    await tryListen()
  } catch (e: any) {
    if (e.code !== 'EADDRINUSE') throw e
    if (await brokerAlive()) {
      log('socket owned by a live broker on another port; exiting')
      process.exit(0)
    }
    // Stale Unix socket file from a crashed broker. Safe to remove: we hold the port.
    if (process.platform !== 'win32') unlinkSync(SOCK)
    await tryListen()
  }
}

function shutdown(reason: string, code = 0) {
  log('shutting down:', reason)
  for (const c of conns.values()) c.sock.destroy()
  ipc?.close()
  http?.close()
  if (process.platform !== 'win32') {
    try {
      unlinkSync(SOCK)
    } catch {}
  }
  try {
    if (readFileSync(join(DIR, 'broker.pid'), 'utf8') === String(process.pid)) unlinkSync(join(DIR, 'broker.pid'))
  } catch {}
  setTimeout(() => process.exit(code), 50)
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

function armIdle() {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = null
  if (conns.size === 0 && cfg.idleMinutes > 0)
    idleTimer = setTimeout(() => shutdown(`idle ${cfg.idleMinutes} min with no sessions`), cfg.idleMinutes * 60_000)
}

// -------------------------------------------------------------------- IPC ----
function onConnection(sock: Socket) {
  const c: Conn = { id: nextConn++, sock, watches: new Map() }
  conns.set(c.id, c)
  armIdle()
  sock.on('error', () => {})
  sock.on('close', () => {
    conns.delete(c.id)
    log(`session ${c.id} gone (${conns.size} left)`)
    armIdle()
  })
  onLines(sock, (m: ClientMsg) => handleMsg(c, m))
}

function handleMsg(c: Conn, m: ClientMsg) {
  const reply = (rid: number, result: unknown) => send(c.sock, { t: 'res', rid, ok: true, result })
  const fail = (rid: number, error: string) => send(c.sock, { t: 'res', rid, ok: false, error })

  switch (m.t) {
    case 'hello': {
      c.session = m.session
      c.version = m.version
      // A newer build is connecting: step aside so it can start its own broker.
      if (m.protocol !== PROTOCOL || cmpVersion(m.version, VERSION) > 0) {
        send(c.sock, { t: 'welcome', protocol: PROTOCOL, version: VERSION, broker_pid: process.pid, listening: false, port: cfg.port, error: 'replacing broker' })
        return shutdown(`newer client ${m.version} (protocol ${m.protocol}) > ${VERSION}`)
      }
      if (loadConfig()) return shutdown('webhook port changed in config')
      log(`session ${c.id} hello: pid ${m.session.pid} cwd ${m.session.cwd} repos ${m.session.repos.join(',')}`)
      send(c.sock, { t: 'welcome', protocol: PROTOCOL, version: VERSION, broker_pid: process.pid, listening: !httpError, port: cfg.port, error: httpError })
      return
    }
    case 'watch': {
      const spec = { ...m.spec, repo: m.spec.repo.toLowerCase() }
      if (!repoAllowed(spec.repo)) return fail(m.rid, `${spec.repo} is not in the allowed repos (${cfg.allowedRepos.join(', ') || 'none configured'})`)
      c.watches.set(spec.id, spec)
      return reply(m.rid, { id: spec.id })
    }
    case 'unwatch':
      return c.watches.delete(m.id) ? reply(m.rid, { removed: m.id }) : fail(m.rid, `no watch ${m.id}`)
    case 'status':
      return reply(m.rid, {
        broker: { pid: process.pid, version: VERSION, listening: !httpError, error: httpError ?? null, port: cfg.port, public_url: cfg.publicUrl || null },
        allowed_repos: cfg.allowedRepos,
        sessions: [...conns.values()].map(x => ({ cwd: x.session?.cwd, repos: x.session?.repos, watches: x.watches.size, you: x.id === c.id })),
        standing_watches: standing.map(w => ({ id: w.id, repo: w.repo, note: w.note })),
        buffered_events: buffer.length,
        last_delivery: lastDelivery,
      })
    case 'recent': {
      const since = Date.now() - (m.minutes ?? 60) * 60_000
      const repo = m.repo?.toLowerCase()
      const hits = buffer
        .filter(b => b.at >= since && (!repo || b.e.repo === repo) && (m.pr == null || b.e.prs.includes(m.pr)))
        .slice(-(m.limit ?? 20))
        .map(b => ({ at: new Date(b.at).toISOString(), content: b.content }))
      return reply(m.rid, hits)
    }
    case 'shutdown':
      reply(m.rid, { ok: true })
      return shutdown(`requested: ${m.reason}`)
  }
}

// ------------------------------------------------------------------- HTTP ----
function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise(resolve => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (b: Buffer) => {
      size += b.length
      if (size > MAX_BODY) {
        resolve(null)
        req.destroy()
      } else chunks.push(b)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(null))
  })
}

async function handleHttp(req: IncomingMessage, res: import('node:http').ServerResponse) {
  const end = (status: number, body: string) => (res.writeHead(status, { 'content-type': 'text/plain' }), res.end(body))
  const path = (req.url ?? '/').split('?')[0]
  // A browser on this machine could reach us too: refuse anything with an Origin.
  if (req.headers.origin) return end(403, 'forbidden')

  if (path === '/health' && req.method === 'GET') {
    const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(req.headers.host ?? '')
    if (!local) return end(404, 'not found')
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ ok: true, version: VERSION, sessions: conns.size }))
  }

  // /github arrives through the tunnel with a public Host header, so the HMAC
  // signature, not the Host, is what authenticates it.
  if (path !== '/github') return end(404, 'not found')
  if (req.method !== 'POST') return end(405, 'POST only')
  const raw = await readBody(req)
  if (raw == null) return end(413, 'too large')
  const sig = req.headers['x-hub-signature-256']
  if (!cfg.secret || !verifySignature(cfg.secret, raw, typeof sig === 'string' ? sig : null)) return end(401, 'bad signature')

  const event = String(req.headers['x-github-event'] ?? '')
  const delivery = String(req.headers['x-github-delivery'] ?? '')
  if (delivery && seenDeliveries.includes(delivery)) return end(200, 'duplicate')
  if (delivery) {
    seenDeliveries.push(delivery)
    if (seenDeliveries.length > 2000) seenDeliveries.shift()
  }
  if (event === 'ping') return end(200, 'pong')

  let payload: any
  try {
    payload = JSON.parse(raw)
  } catch {
    return end(400, 'expected application/json content type')
  }
  end(202, 'accepted') // GitHub times out at 10s; route after replying
  try {
    route(event, delivery, payload)
  } catch (e) {
    log('route error', e)
  }
}

function route(event: string, delivery: string, payload: any) {
  const e = normalize(event, payload)
  const note = (outcome: string) => {
    lastDelivery = { at: new Date().toISOString(), event, repo: e?.repo ?? '?', outcome }
    log(event, e?.repo, outcome)
  }
  if (!e) return note('unsupported event')
  if (!repoAllowed(e.repo)) return note('repo not allowed')
  if (cfg.ignoreSenders.includes(e.sender.toLowerCase())) return note('sender ignored')

  // Free text from anyone outside trustedAuthors never reaches a model. "*" = anyone.
  if (e.untrusted && !cfg.trustedAuthors.includes('*') && !cfg.trustedAuthors.includes(e.untrusted.author.toLowerCase()))
    e.untrusted = { author: e.untrusted.author, text: '[text withheld: author not in trusted authors; open the URL to read it]' }

  const now = Date.now()
  buffer.push({ at: now, e, content: render(e) })
  while (buffer.length > BUFFER_MAX || (buffer.length && buffer[0].at < now - BUFFER_MS)) buffer.shift()

  const delivered: string[] = []
  for (const c of conns.values()) {
    // The session's own watches
    for (const w of [...c.watches.values()]) {
      if (!matches(w, e, now)) continue
      if (w.once) c.watches.delete(w.id)
      deliver(c, w, e, delivery)
      delivered.push(`${c.id}:${w.id}`)
    }
    // Standing watches go to every session working in that repo
    for (const w of standing) {
      if (!c.session?.repos.includes(w.repo) || !matches(w, e, now)) continue
      deliver(c, w, e, delivery)
      delivered.push(`${c.id}:${w.id}`)
    }
  }
  note(delivered.length ? `delivered to ${delivered.join(',')}` : 'buffered (no matching watch)')
}

function deliver(c: Conn, w: WatchSpec, e: NormalizedEvent, delivery: string) {
  send(c.sock, {
    t: 'event',
    watch_id: w.id,
    done: w.once,
    content: render(e, w.note),
    // meta keys: letters, digits, underscores only, or Claude Code drops them
    meta: {
      event: e.event,
      action: e.action,
      repo: e.repo,
      ...(e.prs.length ? { pr: e.prs.join(',') } : {}),
      ...(e.conclusion ? { conclusion: e.conclusion } : {}),
      watch_id: w.id,
      ...(w.once ? { watch_done: 'true' } : {}),
      delivery_id: delivery,
    },
  })
}

function loadStanding(): WatchSpec[] {
  const p = join(DIR, 'watches.json')
  if (!existsSync(p)) return []
  try {
    const list = JSON.parse(readFileSync(p, 'utf8')) as any[]
    return list.map((w, i) => ({
      id: String(w.id ?? `standing-${i + 1}`),
      repo: String(w.repo).toLowerCase(),
      events: w.events ?? [],
      actions: w.actions ?? [],
      pr: w.pr,
      branch: w.branch,
      sha: w.sha,
      ignore_senders: w.ignore_senders ?? [],
      note: w.note ?? 'standing watch',
      once: false,
    }))
  } catch (e) {
    log('watches.json unreadable:', (e as Error).message)
    return []
  }
}
