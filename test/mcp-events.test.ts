// Conformance tests for the MCP Events server role (`gh-events.mjs mcp`): protocol revision
// 2026-07-28, push delivery (SEP-3415). The client is the official MCP SDK 2 client, used the way
// OpenCode 2.4 uses it: auto version negotiation, notification handlers, cancel by abort.
import { join } from 'node:path'
import { Client, ProtocolError } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { Ajv } from 'ajv'
import { afterEach, describe, expect, test } from 'vitest'
import { z } from 'zod'
import { DIST, Env, ROOT, SECRET, runDone, sleep, until } from './harness.ts'

const entry = () => (process.env.GH_EVENTS_TEST_DIST === '1' ? DIST : join(ROOT, 'src/main.ts'))
const SUB = 'io.modelcontextprotocol/subscriptionId'

type Note = { method: string; params: Record<string, unknown> }

class EventsClient {
  readonly client = new Client({ name: 'events-test', version: '0' }, { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 5000 } } })
  readonly notes: Note[] = []
  stderr = ''
  private readonly env: Env

  constructor(env: Env) {
    this.env = env
  }

  async start(extraEnv: Record<string, string> = {}) {
    for (const kind of ['active', 'heartbeat', 'event', 'error', 'terminated'])
      this.client.setNotificationHandler(`notifications/events/${kind}`, { params: z.record(z.string(), z.unknown()) }, params =>
        void this.notes.push({ method: kind, params }),
      )
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry(), 'mcp'],
      env: {
        ...(process.env as Record<string, string>),
        GH_EVENTS_DATA: this.env.dir,
        GH_EVENTS_PORT: String(this.env.port),
        GH_EVENTS_SECRET: SECRET,
        GH_EVENTS_ALLOWED_REPOS: 'acme/*',
        GH_EVENTS_TRUSTED_AUTHORS: 'alice',
        ...extraEnv,
      },
      stderr: 'pipe',
    })
    transport.stderr?.on('data', (b: Buffer) => void (this.stderr += b.toString()))
    await this.client.connect(transport)
    return this
  }

  list() {
    return this.client.request({ method: 'events/list', params: {} }, z.object({ events: z.array(z.record(z.string(), z.unknown())) }).passthrough())
  }

  /** Opens a stream; resolves when the server answers `active` (or rejects if it refuses). */
  async stream(args: Record<string, unknown>, opts: { name?: string; cursor?: string | null; maxAgeMs?: number; heartbeatMs?: number } = {}) {
    const abort = new AbortController()
    const before = this.notes.length
    let failed: unknown
    const done = this.client
      .request(
        { method: 'events/stream', params: { name: opts.name ?? 'github.event', arguments: args, cursor: opts.cursor ?? null, maxAgeMs: opts.maxAgeMs, heartbeatMs: opts.heartbeatMs } },
        z.record(z.string(), z.unknown()),
        { signal: abort.signal, timeout: 10 * 60_000 },
      )
      .catch(err => void (failed = err))
    await until(() => failed !== undefined || this.notes.slice(before).some(n => n.method === 'active'), 10_000, 'active or rejection')
    if (failed) throw failed
    const active = this.notes.slice(before).find(n => n.method === 'active')!
    const id = (active.params._meta as Record<string, unknown>)[SUB]
    return {
      id,
      active: active.params,
      notes: (kind: string) => this.notes.filter(n => n.method === kind && (n.params._meta as Record<string, unknown>)?.[SUB] === id).map(n => n.params),
      cancel: async () => {
        abort.abort()
        await done
      },
    }
  }

  async close() {
    await this.client.close().catch(() => undefined)
  }
}

let env: Env
const clients: EventsClient[] = []
afterEach(async () => {
  await Promise.all(clients.splice(0).map(c => c.close()))
  await env?.close()
})
const open = async (extraEnv?: Record<string, string>) => {
  const c = await new EventsClient(env).start(extraEnv)
  clients.push(c)
  return c
}

const ci = (pr: number) => ({ repo: 'acme/widgets', events: ['workflow_run'], actions: ['completed'], pr })

describe('handshake and discovery', () => {
  test('negotiates 2026-07-28 and advertises the events extension', async () => {
    env = new Env()
    const c = await open()
    expect(c.client.getProtocolEra()).toBe('modern')
    expect(c.client.getNegotiatedProtocolVersion()).toBe('2026-07-28')
    expect(c.client.getServerCapabilities()?.extensions?.['io.modelcontextprotocol/events']).toEqual({})
    // Clients start watches from their own tooling, so the instructions carry a concrete example.
    expect(c.client.getInstructions()).toContain('"events":["workflow_run"]')
  })

  test('events/list offers github.event for push, with schemas a strict validator accepts', async () => {
    env = new Env()
    const c = await open()
    const { events } = await c.list()
    expect(events).toHaveLength(1)
    const t = events[0]!
    expect(t).toMatchObject({ name: 'github.event', delivery: ['push'] })
    const ajv = new Ajv({ strict: true })
    expect(ajv.validateSchema(t.inputSchema as object)).toBe(true)
    expect(ajv.validateSchema(t.payloadSchema as object)).toBe(true)
  })
})

describe('push delivery', () => {
  test('active first, then matching events only, each valid against payloadSchema with no extra properties', async () => {
    env = new Env()
    const c = await open()
    const s = await c.stream(ci(1))
    expect(s.active).toMatchObject({ truncated: false, heartbeatMs: 30_000 })
    expect(typeof s.active.cursor).toBe('string')

    await env.hook('workflow_run', runDone('success', 2), { delivery: 'other-pr' })
    await env.hook('workflow_run', runDone('failure', 1), { delivery: 'del-1' })
    await until(() => s.notes('event').length === 1, 5000, 'one event')
    await sleep(200)
    const [ev] = s.notes('event')
    expect(s.notes('event')).toHaveLength(1)
    expect(ev).toMatchObject({ eventId: 'del-1', name: 'github.event' })
    expect(new Date(ev!.timestamp as string).toISOString()).toBe(ev!.timestamp)
    expect(ev!.cursor).not.toBe(s.active.cursor)

    const { events } = await c.list()
    const validate = new Ajv({ strict: true }).compile(events[0]!.payloadSchema as object)
    expect(validate(ev!.data), JSON.stringify(validate.errors)).toBe(true)
    expect(ev!.data).toMatchObject({ repo: 'acme/widgets', event: 'workflow_run', action: 'completed', prs: [1], conclusion: 'failure', deliveryId: 'del-1' })
  })

  test('two streams on one connection each get their own events', async () => {
    env = new Env()
    const c = await open()
    const a = await c.stream(ci(1))
    const b = await c.stream(ci(2))
    expect(a.id).not.toEqual(b.id)
    await env.hook('workflow_run', runDone('failure', 1))
    await env.hook('workflow_run', runDone('success', 2))
    await until(() => a.notes('event').length === 1 && b.notes('event').length === 1, 5000, 'both streams')
    expect((a.notes('event')[0]!.data as { prs: number[] }).prs).toEqual([1])
    expect((b.notes('event')[0]!.data as { prs: number[] }).prs).toEqual([2])
  })

  test('a Claude Code session and an MCP Events client share one broker and both get the event', async () => {
    env = new Env()
    const session = await env.session()
    await session.call('watch_github', { ...ci(5), note: 'CI' })
    const c = await open()
    const s = await c.stream(ci(5))
    expect((await env.health())?.sessions).toBe(2)
    await env.hook('workflow_run', runDone('failure', 5))
    await until(() => session.received.length === 1 && s.notes('event').length === 1, 5000, 'both deliveries')
  })

  test('heartbeats keep a quiet stream alive at the granted interval, carrying the cursor', async () => {
    env = new Env()
    const c = await open()
    const s = await c.stream(ci(1), { heartbeatMs: 1000 }) // below the minimum: clamped up to 5s
    expect(s.active.heartbeatMs).toBe(5000)
    await until(() => s.notes('heartbeat').length >= 1, 8000, 'a heartbeat')
    expect(s.notes('heartbeat')[0]!.cursor).toBe(s.active.cursor)
  })

  test('cancelling a stream stops delivery and removes its watch', async () => {
    env = new Env()
    const c = await open()
    const s = await c.stream(ci(1))
    await s.cancel()
    await until(() => c.stderr.includes('event stream closed'), 4000, 'stream closed')
    await env.hook('workflow_run', runDone('failure', 1))
    await sleep(300)
    expect(s.notes('event')).toHaveLength(0)
  })
})

describe('errors', () => {
  const code = (err: unknown) => (err instanceof ProtocolError ? err.code : (err as { code?: number }).code)

  test('unknown event type → NotFound (-32023)', async () => {
    env = new Env()
    const c = await open()
    await expect(c.stream(ci(1), { name: 'github.nope' })).rejects.toSatisfy(e => code(e) === -32023)
  })

  test('arguments not matching inputSchema → InvalidParams (-32602)', async () => {
    env = new Env()
    const c = await open()
    await expect(c.stream({ repo: 'acme/widgets', surprise: true })).rejects.toSatisfy(e => code(e) === -32602)
    await expect(c.stream({ events: ['push'] })).rejects.toSatisfy(e => code(e) === -32602)
  })

  test('a repo outside the allowlist → Forbidden (-32024)', async () => {
    env = new Env()
    const c = await open()
    await expect(c.stream({ repo: 'other/repo' })).rejects.toSatisfy(e => code(e) === -32024)
  })
})

describe('cursors and replay', () => {
  test('resuming from a cursor replays what was missed, then continues live', async () => {
    env = new Env()
    const c = await open()
    const first = await c.stream(ci(1))
    await env.hook('workflow_run', runDone('failure', 1), { delivery: 'e1' })
    await until(() => first.notes('event').length === 1, 5000, 'e1')
    const cursor = first.notes('event')[0]!.cursor as string
    await first.cancel()

    await env.hook('workflow_run', runDone('success', 1), { delivery: 'e2' }) // missed while disconnected
    await env.hook('workflow_run', runDone('success', 9), { delivery: 'other' }) // doesn't match
    const resumed = await c.stream(ci(1), { cursor, maxAgeMs: 3_600_000 })
    expect(resumed.active).toMatchObject({ truncated: false, cursor })
    await until(() => resumed.notes('event').length === 1, 5000, 'replayed e2')
    expect(resumed.notes('event')[0]!.eventId).toBe('e2')

    await env.hook('workflow_run', runDone('failure', 1), { delivery: 'e3' })
    await until(() => resumed.notes('event').length === 2, 5000, 'live e3')
    expect(resumed.notes('event').map(e => e.eventId)).toEqual(['e2', 'e3'])
  })

  test('a cursor from another broker is a gap: truncated, fresh cursor, delivery continues', async () => {
    env = new Env()
    const c = await open()
    const s = await c.stream(ci(1), { cursor: 'deadbeef.42', maxAgeMs: 60_000 })
    expect(s.active.truncated).toBe(true)
    expect(s.active.cursor).not.toBe('deadbeef.42')
    await env.hook('workflow_run', runDone('failure', 1))
    await until(() => s.notes('event').length === 1, 5000, 'live after gap')
  })

  test('if the broker dies, the stream survives: a new broker, a truncated active, then live events', async () => {
    env = new Env()
    const c = await open()
    const s = await c.stream(ci(1))
    const old = env.brokerPid()!
    process.kill(old, 'SIGKILL')
    await until(() => ![null, old].includes(env.brokerPid()), 15_000, 'a new broker')
    await until(() => s.notes('active').length === 2, 10_000, 'second active')
    expect(s.notes('active')[1]).toMatchObject({ truncated: true })
    await env.hook('workflow_run', runDone('failure', 1))
    await until(() => s.notes('event').length === 1, 5000, 'live after broker restart')
  })
})
