// Delivery through the plugin monitor: the path that needs no channels flag.
import { afterEach, describe, expect, test } from 'vitest'
import { comment, Env, runDone, sleep, until } from './harness.ts'

let env: Env
afterEach(async () => {
  await env?.close()
})

const watchPr = (pr: number, extra: Record<string, unknown> = {}) => ({
  repo: 'acme/widgets', events: ['workflow_run'], actions: ['completed'], pr, note: `CI for PR ${pr}`, ...extra,
})

/** The delivery path the broker reports for the calling session. */
const deliveryOf = async (s: Awaited<ReturnType<Env['session']>>) =>
  (await s.status()).sessions.find((x: { you: boolean }) => x.you)?.delivery as string | undefined

describe('monitor delivery', () => {
  test('a paired monitor gets the event and the channel stays quiet; an unpaired session still uses the channel', async () => {
    env = new Env()
    const a = await env.session({ env: { GH_EVENTS_SESSION_KEY: 'A' } })
    const b = await env.session({ env: { GH_EVENTS_SESSION_KEY: 'B' } })
    const monA = await env.monitor({ key: 'A' })
    await until(async () => (await deliveryOf(a)) === 'monitor', 8000, 'monitor A paired')
    expect(await deliveryOf(b)).toBe('channel')

    await a.call('watch_github', watchPr(1))
    await b.call('watch_github', watchPr(2))
    await env.hook('workflow_run', runDone('failure', 1))
    await env.hook('workflow_run', runDone('success', 2))

    await until(() => monA.stdout.includes('PR: #1'), 4000, 'event on monitor A stdout')
    await until(() => b.received.length === 1, 4000, 'channel delivery to B')
    await sleep(200)
    expect(a.received).toHaveLength(0) // no duplicate on A's channel
    expect(monA.stdout).not.toContain('PR: #2')
    expect(monA.stdout).toMatch(/^\[gh-events workflow_run\.completed · watch w1\]\n\[acme\/widgets\] Workflow "CI" completed: failure/m)
  })

  test('a monitor that starts before its session waits, then pairs when the session connects', async () => {
    env = new Env()
    const first = await env.session() // starts the broker
    const mon = await env.monitor({ key: 'late' })
    await until(() => mon.attached, 8000, 'monitor attached')
    const late = await env.session({ env: { GH_EVENTS_SESSION_KEY: 'late' } })
    await until(async () => (await deliveryOf(late)) === 'monitor', 6000, 'late pairing')
    expect(await deliveryOf(first)).toBe('channel')
  })

  test('once-watches delivered by the monitor are still removed from the session', async () => {
    env = new Env()
    const a = await env.session({ env: { GH_EVENTS_SESSION_KEY: 'A' } })
    const mon = await env.monitor({ key: 'A' })
    await until(async () => (await deliveryOf(a)) === 'monitor', 8000, 'paired')
    await a.call('watch_github', watchPr(42, { once: true }))
    await env.hook('workflow_run', runDone('failure', 42))
    await until(() => mon.stdout.includes('(done)'), 4000, 'once event on monitor')
    await until(async () => (await a.status()).thisSession.watches.length === 0, 4000, 'local watch removed')
  })

  test('when the monitor exits, the session falls back to the channel', async () => {
    env = new Env()
    const a = await env.session({ env: { GH_EVENTS_SESSION_KEY: 'A' } })
    const mon = await env.monitor({ key: 'A' })
    await until(async () => (await deliveryOf(a)) === 'monitor', 8000, 'paired')
    mon.close()
    await until(async () => (await deliveryOf(a)) === 'channel', 6000, 'fallback to channel')
    await a.call('watch_github', watchPr(7))
    await env.hook('workflow_run', runDone('failure', 7))
    await until(() => a.received.length === 1, 4000, 'channel delivery after fallback')
  })

  test('after the broker is killed, the monitor reconnects and re-pairs', async () => {
    env = new Env()
    const a = await env.session({ env: { GH_EVENTS_SESSION_KEY: 'A' } })
    const mon = await env.monitor({ key: 'A' })
    await until(async () => (await deliveryOf(a)) === 'monitor', 8000, 'paired')
    await a.call('watch_github', watchPr(9))
    const old = env.brokerPid()!
    process.kill(old, 'SIGKILL')
    await until(() => ![null, old].includes(env.brokerPid()), 15_000, 'a new broker')
    await a.waitConnected()
    await until(async () => (await deliveryOf(a)) === 'monitor', 10_000, 're-paired after restart')
    await until(async () => (await a.status()).sessions.some((s: { you: boolean; watches: number }) => s.you && s.watches === 1), 6000, 'watch re-registered')
    await env.hook('workflow_run', runDone('failure', 9))
    await until(() => mon.stdout.includes('PR: #9'), 4000, 'delivery after restart')
    expect(a.received).toHaveLength(0)
  })

  test('JSON format prints one object per line', async () => {
    env = new Env()
    const a = await env.session({ env: { GH_EVENTS_SESSION_KEY: 'A' } })
    const mon = await env.monitor({ key: 'A', format: 'json' })
    await until(async () => (await deliveryOf(a)) === 'monitor', 8000, 'paired')
    await a.call('watch_github', { repo: 'acme/widgets', events: ['issue_comment'], pr: 7, note: 'chatter' })
    await env.hook('issue_comment', comment('alice', 'line one\nline two'))
    await until(() => mon.stdout.includes('\n'), 4000, 'json line')
    const lines = mon.stdout.trim().split('\n')
    expect(lines).toHaveLength(1)
    const obj = JSON.parse(lines[0]!)
    expect(obj).toMatchObject({ source: 'gh-events', event: 'issue_comment', repo: 'acme/widgets', watch_id: 'w1' })
    expect(obj.content).toContain('line one\nline two')
  })
})

describe('pairing by process tree (no key)', () => {
  // Here the test process plays Claude Code: it is the parent of both the session and the monitor.
  test('one session and its monitor sharing a parent pair up', async () => {
    env = new Env()
    const a = await env.session()
    await env.monitor()
    await until(async () => (await deliveryOf(a)) === 'monitor', 8000, 'paired by ancestry')
  })

  test('two sessions under the same parent are ambiguous, so nothing pairs and both keep the channel', async () => {
    env = new Env()
    const a = await env.session()
    const b = await env.session()
    const mon = await env.monitor()
    await until(() => mon.attached, 8000, 'monitor attached')
    await sleep(300)
    expect(await deliveryOf(a)).toBe('channel')
    expect(await deliveryOf(b)).toBe('channel')
  })
})

test('the monitor prints nothing but events: no startup or connection noise for Claude', async () => {
  env = new Env()
  const a = await env.session({ env: { GH_EVENTS_SESSION_KEY: 'A' } })
  const mon = await env.monitor({ key: 'A' })
  await until(async () => (await deliveryOf(a)) === 'monitor', 8000, 'paired')
  await sleep(300)
  expect(mon.stdout).toBe('')
  expect(mon.stderr).toBe('')
})
