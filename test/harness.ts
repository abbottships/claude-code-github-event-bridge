// Test harness: fake Claude Code sessions (MCP clients over stdio) sharing a
// broker in a throwaway data dir, plus a signed-webhook sender.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { execSync } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'

const ROOT = resolve(import.meta.dir, '..')
export const SECRET = 'test-secret'

/** GH_EVENTS_TEST_DIST=1 runs the bundled plugin/dist/shim.mjs under node instead of src under bun. */
export function shimCommand(dist = process.env.GH_EVENTS_TEST_DIST === '1', root = ROOT): { command: string; args: string[] } {
  return dist ? { command: 'node', args: [join(root, 'plugin/dist/shim.mjs')] } : { command: 'bun', args: [join(root, 'src/shim.ts')] }
}

let nextPort = 19000 + Math.floor(Math.random() * 500) * 2

export class Env {
  dir = mkdtempSync(join(tmpdir(), 'ghe-'))
  port = nextPort++
  sessions: Session[] = []

  async session(opts: { cwd?: string; env?: Record<string, string>; cmd?: { command: string; args: string[] } } = {}) {
    const s = new Session(this, opts)
    await s.start()
    this.sessions.push(s)
    return s
  }

  brokerPid(): number | null {
    const p = join(this.dir, 'broker.pid')
    return existsSync(p) ? Number(readFileSync(p, 'utf8')) : null
  }

  async health(): Promise<any | null> {
    try {
      const r = await fetch(`http://127.0.0.1:${this.port}/health`)
      return r.ok ? await r.json() : null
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
        host: 'gh-hooks.example.com',
        'x-github-event': event,
        'x-github-delivery': opts.delivery ?? randomUUID(),
        'x-hub-signature-256': 'sha256=' + createHmac('sha256', opts.secret ?? SECRET).update(body).digest('hex'),
      },
      body,
    })
    return res.status
  }

  /** A git repo whose origin is github.com/<repo>, to act as a session's project dir. */
  gitRepo(repo: string) {
    const d = join(this.dir, 'proj-' + repo.replace('/', '-'))
    mkdirSync(d, { recursive: true })
    execSync(`git init -q && git remote add origin https://github.com/${repo}.git`, { cwd: d })
    return d
  }

  async close() {
    await Promise.all(this.sessions.map(s => s.close()))
    const pid = this.brokerPid()
    if (pid) {
      try {
        process.kill(pid)
      } catch {}
    }
    await Bun.sleep(100)
    rmSync(this.dir, { recursive: true, force: true })
  }
}

const ChannelNote = z.object({
  method: z.literal('notifications/claude/channel'),
  params: z.object({ content: z.string(), meta: z.record(z.string(), z.string()).optional() }),
})

export class Session {
  client = new Client({ name: 'fake-claude-code', version: '0' })
  received: { content: string; meta: Record<string, string> }[] = []
  constructor(
    private env: Env,
    private opts: { cwd?: string; env?: Record<string, string>; cmd?: { command: string; args: string[] } },
  ) {}

  async start() {
    this.client.setNotificationHandler(ChannelNote, n => {
      this.received.push({ content: n.params.content, meta: n.params.meta ?? {} })
    })
    const cmd = this.opts.cmd ?? shimCommand()
    await this.client.connect(
      new StdioClientTransport({
        ...cmd,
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
        stderr: process.env.DEBUG ? 'inherit' : 'ignore',
      }),
    )
    await this.waitConnected()
  }

  async call(name: string, args: Record<string, unknown> = {}) {
    const r: any = await this.client.callTool({ name, arguments: args })
    return { text: r.content[0].text as string, isError: Boolean(r.isError) }
  }

  async status() {
    const r = await this.call('list_github_watches')
    return JSON.parse(r.text)
  }

  async waitConnected(ms = 8000) {
    await until(async () => !(await this.status()).error, ms, 'session never connected to a broker')
  }

  async close() {
    await this.client.close().catch(() => {})
  }
}

export async function until(fn: () => boolean | Promise<boolean>, ms = 3000, what = 'condition') {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await Bun.sleep(50)
  }
  throw new Error(`timed out waiting for ${what}`)
}

export const runDone = (conclusion: string, pr: number, repo = 'acme/widgets', sender = 'alice') => ({
  action: 'completed',
  repository: { full_name: repo },
  sender: { login: sender },
  workflow_run: {
    name: 'CI', conclusion, status: 'completed', head_branch: `pr-${pr}`, head_sha: 'abc123def4567890',
    html_url: `https://github.com/${repo}/actions/runs/1`, run_number: 7, run_attempt: 1, event: 'pull_request',
    pull_requests: [{ number: pr }],
  },
})

export const comment = (login: string, body: string, pr = 7, repo = 'acme/widgets') => ({
  action: 'created', repository: { full_name: repo }, sender: { login },
  issue: { number: pr, pull_request: {} }, comment: { body, user: { login }, html_url: `https://github.com/${repo}/pull/${pr}#c` },
})
