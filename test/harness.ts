// Fake Claude Code sessions (MCP clients over stdio) sharing a broker in a
// throwaway data dir, plus a signed-webhook sender.
import { execSync, spawn, type ChildProcess } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { z } from 'zod'

export const ROOT = resolve(import.meta.dirname, '..')
export const DIST = join(ROOT, 'plugin/dist/gh-events.mjs')
export const SECRET = 'test-secret'
export { sleep }

/** GH_EVENTS_TEST_DIST=1 runs the bundled plugin; otherwise the TypeScript source, directly under Node. */
export const defaultEntry = () => (process.env.GH_EVENTS_TEST_DIST === '1' ? DIST : join(ROOT, 'src/main.ts'))

let nextPort = 19000 + Math.floor(Math.random() * 500) * 2

export class Env {
  readonly dir = mkdtempSync(join(tmpdir(), 'ghe-'))
  readonly port = nextPort++
  readonly sessions: Session[] = []

  readonly monitors: Monitor[] = []

  /** A plugin monitor process, as Claude Code would start it for a session. */
  async monitor(opts: { key?: string; entry?: string; format?: 'text' | 'json' } = {}) {
    const m = new Monitor(this, opts)
    this.monitors.push(m)
    return m
  }

  async session(opts: SessionOpts = {}) {
    const s = new Session(this, opts)
    await s.start()
    this.sessions.push(s)
    return s
  }

  brokerPid(): number | null {
    const p = join(this.dir, 'broker.pid')
    return existsSync(p) ? Number(readFileSync(p, 'utf8')) : null
  }

  async health(): Promise<{ sessions: number; version: string } | null> {
    try {
      // No keep-alive: a reused socket the server already dropped would read as "down".
      const r = await fetch(`http://127.0.0.1:${this.port}/health`, { headers: { connection: 'close' } })
      return r.ok ? ((await r.json()) as { sessions: number; version: string }) : null
    } catch {
      return null
    }
  }

  async hook(event: string, payload: unknown, opts: { secret?: string; delivery?: string } = {}) {
    const body = JSON.stringify(payload)
    const res = await fetch(`http://127.0.0.1:${this.port}/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        host: 'gh-hooks.example.com', // what the tunnel forwards
        'x-github-event': event,
        'x-github-delivery': opts.delivery ?? randomUUID(),
        'x-hub-signature-256': `sha256=${createHmac('sha256', opts.secret ?? SECRET).update(body).digest('hex')}`,
      },
      body,
    })
    return res.status
  }

  /** A git repo whose origin is github.com/<repo>, to act as a session's project dir. */
  gitRepo(repo: string) {
    const d = join(this.dir, `proj-${repo.replace('/', '-')}`)
    mkdirSync(d, { recursive: true })
    execSync(`git init -q && git remote add origin https://github.com/${repo}.git`, { cwd: d })
    return d
  }

  async close() {
    for (const m of this.monitors) m.close()
    await Promise.all(this.sessions.map(s => s.close()))
    const pid = this.brokerPid()
    if (pid) {
      try {
        process.kill(pid)
      } catch {}
    }
    await sleep(150)
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 5 })
  }
}

interface SessionOpts {
  cwd?: string
  env?: Record<string, string>
  entry?: string
}

const ChannelNotification = z.object({
  method: z.literal('notifications/claude/channel'),
  params: z.object({ content: z.string(), meta: z.record(z.string(), z.string()) }),
})

export class Session {
  readonly client = new Client({ name: 'fake-claude-code', version: '0' })
  readonly received: { content: string; meta: Record<string, string> }[] = []
  stderr = ''
  private readonly env: Env
  private readonly opts: SessionOpts

  constructor(env: Env, opts: SessionOpts) {
    this.env = env
    this.opts = opts
  }

  async start() {
    this.client.setNotificationHandler(ChannelNotification, n => void this.received.push(n.params))
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [this.opts.entry ?? defaultEntry()],
        cwd: this.opts.cwd,
        env: {
          ...(process.env as Record<string, string>),
          GH_EVENTS_DATA: this.env.dir,
          GH_EVENTS_PORT: String(this.env.port),
          GH_EVENTS_SECRET: SECRET,
          GH_EVENTS_ALLOWED_REPOS: 'acme/*',
          GH_EVENTS_TRUSTED_AUTHORS: 'alice',
          GH_EVENTS_IGNORE_SENDERS: 'my-agent[bot]',
          ...(this.opts.cwd ? { CLAUDE_PROJECT_DIR: this.opts.cwd } : {}),
          ...this.opts.env,
        },
        stderr: 'pipe',
      })
    transport.stderr?.on('data', (b: Buffer) => {
      this.stderr += b.toString()
      if (process.env.DEBUG) process.stderr.write(b)
    })
    try {
      await this.client.connect(transport)
    } catch (err) {
      throw new Error(`session failed to start: ${(err as Error).message}\n--- session stderr ---\n${this.stderr}`, { cause: err })
    }
    try {
      await this.waitConnected()
    } catch (err) {
      throw new Error(`${(err as Error).message}\n--- session stderr ---\n${this.stderr}`, { cause: err })
    }
  }

  async call(name: string, args: Record<string, unknown> = {}) {
    const r = await this.client.callTool({ name, arguments: args })
    const content = r.content as { type: string; text: string }[]
    return { text: content[0]!.text, isError: Boolean(r.isError) }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async status(): Promise<any> {
    return JSON.parse((await this.call('list_github_watches')).text)
  }

  async waitConnected(ms = 10_000) {
    await until(async () => !(await this.status()).error, ms, 'session to connect to a broker')
  }

  async close() {
    await this.client.close().catch(() => undefined)
  }
}

/** Whether a process is still running. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export class Monitor {
  readonly proc: ChildProcess
  stdout = ''
  stderr = ''

  private readonly dir: string

  constructor(env: Env, opts: { key?: string; entry?: string; format?: 'text' | 'json' }) {
    this.dir = env.dir
    this.proc = spawn(process.execPath, [opts.entry ?? defaultEntry(), 'monitor', '--data', env.dir, ...(opts.format ? ['--format', opts.format] : [])], {
      env: { ...process.env, ...(opts.key ? { GH_EVENTS_SESSION_KEY: opts.key } : {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    this.proc.stdout!.on('data', (b: Buffer) => void (this.stdout += b.toString()))
    this.proc.stderr!.on('data', (b: Buffer) => {
      this.stderr += b.toString()
      if (process.env.DEBUG) process.stderr.write(b)
    })
  }

  /** Whether this monitor has attached to the broker, from its log in the data dir. */
  get attached() {
    try {
      return readFileSync(join(this.dir, 'monitor.log'), 'utf8')
        .split('\n')
        .some(l => l.includes('attached to broker') && l.includes(`"pid":${this.proc.pid}`))
    } catch {
      return false
    }
  }

  close() {
    this.proc.kill()
  }
}

export async function until(fn: () => boolean | Promise<boolean>, ms = 4000, what = 'condition') {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await sleep(50)
  }
  throw new Error(`timed out waiting for ${what}`)
}

export const runDone = (conclusion: string, pr: number, repo = 'acme/widgets') => ({
  action: 'completed',
  repository: { full_name: repo, html_url: `https://github.com/${repo}` },
  sender: { login: 'alice' },
  workflow_run: {
    name: 'CI', conclusion, status: 'completed', head_branch: `pr-${pr}`, head_sha: 'abc123def4567890',
    html_url: `https://github.com/${repo}/actions/runs/1`, run_number: 7, run_attempt: 1, event: 'pull_request',
    pull_requests: [{ number: pr }],
  },
})

export const comment = (login: string, body: string, pr = 7, repo = 'acme/widgets') => ({
  action: 'created',
  repository: { full_name: repo, html_url: `https://github.com/${repo}` },
  sender: { login },
  issue: { number: pr, pull_request: {} },
  comment: { body, user: { login }, html_url: `https://github.com/${repo}/pull/${pr}#c` },
})
