import { spawnSync } from 'node:child_process'
import { Octokit as Core } from '@octokit/core'
import { paginateRest } from '@octokit/plugin-paginate-rest'
import { SUPPORTED_EVENTS } from './events.ts'

/** Octokit core plus pagination: typed routes without bundling every REST endpoint. */
const Octokit = Core.plugin(paginateRest)

/** Create or update a repo webhook that points at `${publicUrl}/github`. Idempotent. */
export async function ensureWebhook(o: { repo: string; publicUrl: string; secret: string; token?: string }): Promise<string> {
  if (!o.publicUrl) throw new Error('the tunnel URL setting is empty')
  if (!o.secret) throw new Error('the webhook secret setting is empty')
  const [owner, repo] = o.repo.split('/')
  if (!owner || !repo) throw new Error(`expected owner/name, got "${o.repo}"`)

  const octokit = new Octokit({ auth: o.token ?? githubToken() })
  const params = { owner, repo }
  const url = `${o.publicUrl}/github`
  const config = { url, content_type: 'json', secret: o.secret, insecure_ssl: '0' } as const
  const events = [...SUPPORTED_EVENTS]

  const hooks = await octokit.paginate('GET /repos/{owner}/{repo}/hooks', { ...params, per_page: 100 })
  const existing = hooks.find(h => h.config.url === url)
  if (existing) {
    await octokit.request('PATCH /repos/{owner}/{repo}/hooks/{hook_id}', { ...params, hook_id: existing.id, active: true, events, config })
    return `updated hook ${existing.id} on ${o.repo} → ${url}`
  }
  const { data } = await octokit.request('POST /repos/{owner}/{repo}/hooks', { ...params, name: 'web', active: true, events, config })
  return `created hook ${data.id} on ${o.repo} → ${url}`
}

/** GITHUB_TOKEN, or whatever the GitHub CLI is logged in with. */
export function githubToken(): string {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN
  const r = spawnSync('gh', ['auth', 'token'], { encoding: 'utf8', windowsHide: true })
  const token = r.stdout?.trim()
  if (r.status !== 0 || !token) throw new Error('no GITHUB_TOKEN set and `gh auth token` failed')
  return token
}
