// End to end with a real OpenCode (2.4.x): a model creates an event automation on our MCP Events
// server, a signed webhook arrives, and the idle session gets a new turn carrying the event.
// The model is a scripted fake (test/opencode/fake-model.ts), so no API key or network is needed.
//
// Skipped unless OPENCODE_BIN points at an opencode binary, e.g.
//   npm i --prefix /tmp/oc @opencode/cli-linux-x64@2.4.4
//   OPENCODE_BIN=/tmp/oc/node_modules/@opencode/cli-linux-x64/bin/opencode npx vitest run test/opencode.e2e.test.ts
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { defaultEntry, Env, runDone, SECRET, sleep, until } from './harness.ts'
import { FakeModel, textOf, type ChatRequest, type Reply } from './opencode/fake-model.ts'

const BIN = process.env.OPENCODE_BIN
const WATCH_PROMPT = 'watch CI on PR 5 in acme/widgets'
const AUTOMATION_PROMPT = 'CI finished on acme/widgets PR 5. Summarise the result.'

// OpenCode exposes tools to the model through Code Mode: one `execute` tool that runs JavaScript.
const CREATE_AUTOMATION = `
const listed = await tools.opencode.list_mcp_events({ server: "github-events" });
const a = await tools.automation.create({
  name: "CI on acme/widgets#5",
  trigger: { type: "event", server: "github-events", event: "github.event",
             args: { repo: "acme/widgets", events: ["workflow_run"], actions: ["completed"], pr: 5 } },
  action: { type: "prompt", prompt: ${JSON.stringify(AUTOMATION_PROMPT)} }
});
return { events: listed.events.map(e => e.event), id: a.id, status: a.status };`

function script(req: ChatRequest): Reply {
  const last = req.messages.at(-1)
  if (last?.role === 'user' && textOf(last).includes(WATCH_PROMPT)) return { toolCall: { name: 'execute', arguments: { code: CREATE_AUTOMATION } } }
  return { text: 'ok' }
}

async function freePort(): Promise<number> {
  const s = createServer()
  await new Promise<void>(ok => s.listen(0, '127.0.0.1', ok))
  const { port } = s.address() as { port: number }
  await new Promise<void>(ok => s.close(() => ok()))
  return port
}

describe.skipIf(!BIN)('OpenCode end to end', () => {
  const env = new Env()
  const model = new FakeModel(script)
  const root = mkdtempSync(join(tmpdir(), 'ghe-oc-'))
  let oc: ChildProcess | undefined
  let base = ''
  let auth = ''
  let log = ''

  const api = async (path: string, body?: unknown) => {
    const r = await fetch(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status} ${await r.text()}`)
    return (await r.json()) as { data?: { id?: string } }
  }

  /** The last message of every request whose final message is the automation's event prompt. */
  const eventPrompts = () => model.requests.map(r => textOf(r.messages.at(-1))).filter(t => t.includes(AUTOMATION_PROMPT))

  beforeAll(async () => {
    const modelPort = await model.start()
    const home = join(root, 'home')
    const project = join(root, 'project')
    for (const d of [home, project]) mkdirSync(d, { recursive: true })
    writeFileSync(
      join(project, 'opencode.json'),
      JSON.stringify({
        $schema: 'https://opencode.ai/config.json',
        model: 'fake/fake-model',
        providers: {
          fake: {
            name: 'Fake',
            package: '@ai-sdk/openai-compatible',
            settings: { baseURL: `http://127.0.0.1:${modelPort}/v1`, apiKey: 'fake' },
            models: { 'fake-model': { name: 'Fake model' } },
          },
        },
        mcp: {
          servers: {
            'github-events': {
              type: 'local',
              command: [process.execPath, defaultEntry(), 'mcp'],
              protocol: '2026-07-28',
              environment: {
                GH_EVENTS_DATA: env.dir,
                GH_EVENTS_PORT: String(env.port),
                GH_EVENTS_SECRET: SECRET,
                GH_EVENTS_ALLOWED_REPOS: 'acme/*',
                GH_EVENTS_TRUSTED_AUTHORS: 'alice',
                GH_EVENTS_HEARTBEAT_MS: '5000', // OpenCode drops a stream after 3 silent intervals
              },
            },
          },
        },
      }),
    )
    const port = await freePort()
    base = `http://127.0.0.1:${port}`
    // A clean environment: no provider credentials, config or state from the machine running the test.
    oc = spawn(BIN!, ['serve', '--hostname', '127.0.0.1', '--port', String(port), '--print-logs', '--log-level', 'info'], {
      cwd: project,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        XDG_DATA_HOME: join(home, '.local/share'),
        XDG_STATE_HOME: join(home, '.local/state'),
        XDG_CACHE_HOME: join(home, '.cache'),
        OPENCODE_DISABLE_AUTOUPDATE: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    for (const s of [oc.stdout!, oc.stderr!]) s.on('data', (d: Buffer) => (log += d.toString()))
    await until(() => /server password \S+/.test(log), 30_000, 'opencode serve to start')
    const password = /server password (\S+)/.exec(log)![1]!
    auth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`
  }, 60_000)

  afterAll(async () => {
    oc?.kill()
    await model.close()
    await env.close()
    await sleep(200)
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  test('an automation on github.event wakes the idle session, and heartbeats never reach the model', async () => {
    try {
      const session = await api('/api/session', {
        title: 'e2e',
        model: { id: 'fake-model', providerID: 'fake' },
        permissions: [{ action: '*', resource: '*', effect: 'allow' }],
      })
      const sid = session.data?.id
      expect(sid).toMatch(/^ses/)
      await api(`/api/session/${sid}/prompt`, { text: WATCH_PROMPT })

      // The model's execute call ran: OpenCode listed our event and created an active automation.
      await until(() => model.requests.some(r => textOf(r.messages.at(-1)).includes('aut_')), 30_000, 'the automation to be created')
      const result = textOf(model.requests.find(r => textOf(r.messages.at(-1)).includes('aut_'))!.messages.at(-1))
      expect(result).toContain('github.event')
      expect(result).toContain('active')

      // OpenCode opened events/stream, and the broker holds the watch, before we send anything.
      await until(async () => ((await env.health())?.watches ?? 0) > 0, 15_000, 'the stream to subscribe')
      await sleep(1000) // let the session finish its turn, so the event lands on an idle session

      // A non-matching event (another PR) must not prompt; the matching one must.
      expect(await env.hook('workflow_run', runDone('success', 6))).toBe(202)
      expect(await env.hook('workflow_run', runDone('failure', 5))).toBe(202)
      await until(() => eventPrompts().length > 0, 20_000, 'the event to prompt the session')
      const prompt = eventPrompts()[0]!
      expect(prompt).toContain('External MCP event')
      expect(prompt).toContain('"conclusion":"failure"')
      expect(prompt).toContain('"prs":[5]')
      expect(prompt).not.toContain('undefined')

      // More than three 5s heartbeat intervals (OpenCode's dead-stream limit) pass with no model
      // calls, and the stream is still live afterwards.
      const before = model.requests.length
      await sleep(17_000)
      expect(model.requests.length).toBe(before)
      expect(await env.hook('workflow_run', runDone('success', 5))).toBe(202)
      await until(() => eventPrompts().length > 1, 20_000, 'a second event after the quiet spell')
      expect(eventPrompts()[1]).toContain('"conclusion":"success"')
      expect(eventPrompts().some(p => p.includes('"prs":[6]'))).toBe(false)
    } catch (err) {
      console.error(`opencode log (tail):\n${log.split('\n').slice(-40).join('\n')}`)
      throw err
    }
  }, 120_000)
})
