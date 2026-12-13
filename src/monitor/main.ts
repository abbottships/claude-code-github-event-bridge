// The plugin monitor: `gh-events.mjs monitor --data <dir>`. Claude Code starts it in the
// background for each session and delivers what it prints to Claude as notifications, which
// needs no channels flag. It never starts the broker (the session's MCP server does, with the
// settings); it just keeps a connection open and prints its session's events.
import { once } from 'node:events'
import { connect, type Socket } from 'node:net'
import { parseArgs } from 'node:util'
import pRetry from 'p-retry'
import { dataDir } from '../config.ts'
import { fileLogger } from '../log.ts'
import { ancestors } from '../process-tree.ts'
import { ensureDir } from '../state.ts'
import { connectionFor, PROTOCOL, rpc, socketPath, VERSION, type EventPush, type MonitorHello } from '../protocol.ts'

type Format = 'text' | 'json'

/** One event as printed for Claude. Written in a single write so it can't interleave with another. */
export function formatEvent(e: EventPush, format: Format): string {
  if (format === 'json') return `${JSON.stringify({ source: 'gh-events', ...e.meta, content: e.content })}\n`
  return `[gh-events ${e.meta.event ?? 'event'}${e.meta.action ? `.${e.meta.action}` : ''} · watch ${e.watchId}${e.done ? ' (done)' : ''}]\n${e.content}\n`
}

export async function runMonitor(argv = process.argv.slice(3)): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { data: { type: 'string' }, format: { type: 'string' } } })
  const dir = values.data || dataDir()
  const format: Format = (values.format ?? process.env.GH_EVENTS_MONITOR_FORMAT) === 'json' ? 'json' : 'text'
  // Everything a monitor prints may reach Claude, so it logs to a file and prints only events.
  ensureDir(dir)
  const log = fileLogger('monitor', dir, 'monitor.log')
  const hello: MonitorHello = {
    protocol: PROTOCOL,
    version: VERSION,
    pid: process.pid,
    cwd: process.cwd(),
    ancestors: ancestors(),
    key: process.env.GH_EVENTS_SESSION_KEY || undefined,
  }
  log.info({ dir, format, ancestors: hello.ancestors, key: hello.key }, 'monitor starting')

  // Claude Code stops monitors when the session ends; if our stdout goes away first, so do we.
  process.stdout.on('error', () => process.exit(0))

  const connectOnce = async (): Promise<Socket> => {
    const sock = connect(socketPath(dir))
    try {
      await once(sock, 'connect')
      return sock
    } catch (err) {
      sock.destroy()
      throw err
    }
  }

  const run = async () => {
    const sock = await pRetry(connectOnce, { retries: Number.POSITIVE_INFINITY, minTimeout: 200, maxTimeout: 5000, factor: 1.6, randomize: true })
    const conn = connectionFor(sock)
    conn.onNotification(rpc.monitorEvent, e => void process.stdout.write(formatEvent(e, format)))
    sock.on('error', err => log.debug({ err }, 'broker socket error'))
    sock.once('close', () => {
      conn.dispose()
      log.info('broker connection closed; reconnecting')
      void run()
    })
    conn.listen()
    try {
      const welcome = await conn.sendRequest(rpc.attachMonitor, hello)
      log.info({ pairedWith: welcome.pairedWith ?? 'not yet' }, 'attached to broker')
    } catch (err) {
      log.warn({ err }, 'attach failed')
      sock.destroy()
    }
  }
  await run()
}
