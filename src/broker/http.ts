// The webhook endpoint. Hono does routing and responses; @octokit/webhooks
// verifies signatures and parses typed events.
import { Webhooks } from '@octokit/webhooks'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { isSupported, SUPPORTED_EVENTS, type SupportedEvent } from '../events.ts'
import type { EmitterWebhookEvent } from '@octokit/webhooks'

export type OnEvent = (e: EmitterWebhookEvent<SupportedEvent>) => void

export interface HttpDeps {
  secret: () => string
  onEvent: OnEvent
  isDuplicate: (deliveryId: string) => boolean
  health: () => Record<string, unknown>
}

const MAX_BODY = 5 * 1024 * 1024
const LOCAL_HOST = /^(localhost|127\.0\.0\.1)(:\d+)?$/i

export function createApp(deps: HttpDeps) {
  // One Webhooks instance per secret, so a settings change takes effect without a restart.
  let current: { secret: string; webhooks: Webhooks } | undefined
  const webhooks = () => {
    const secret = deps.secret()
    if (current?.secret !== secret) {
      const w = new Webhooks({ secret })
      w.on([...SUPPORTED_EVENTS], e => deps.onEvent(e as EmitterWebhookEvent<SupportedEvent>))
      current = { secret, webhooks: w }
    }
    return current.webhooks
  }

  const app = new Hono()

  // A web page open on this machine could reach the broker too; browsers send Origin, GitHub doesn't.
  app.use('*', async (c, next) => (c.req.header('origin') ? c.text('forbidden', 403) : next()))

  app.get('/health', c => (LOCAL_HOST.test(c.req.header('host') ?? '') ? c.json({ ok: true, ...deps.health() }) : c.notFound()))

  // /github arrives through the tunnel with the public Host header, so the
  // signature, not the Host, is what authenticates it.
  app.post('/github', bodyLimit({ maxSize: MAX_BODY, onError: c => c.text('payload too large', 413) }), async c => {
    const raw = await c.req.text()
    const signature = c.req.header('x-hub-signature-256')
    const id = c.req.header('x-github-delivery') ?? ''
    const name = c.req.header('x-github-event') ?? ''

    const secret = deps.secret()
    if (!secret || !signature || !(await webhooks().verify(raw, signature))) return c.text('bad signature', 401)
    if (name === 'ping') return c.text('pong')
    if (!isSupported(name)) return c.text('event not subscribed', 202)
    if (id && deps.isDuplicate(id)) return c.text('duplicate delivery')

    let payload: unknown
    try {
      payload = JSON.parse(raw)
    } catch {
      return c.text('expected content type application/json', 400)
    }
    await webhooks().receive({ id, name, payload } as EmitterWebhookEvent<SupportedEvent>)
    return c.text('accepted', 202)
  })

  return app
}
