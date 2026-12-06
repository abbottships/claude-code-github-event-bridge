import { spawnSync } from 'node:child_process'
import { SUPPORTED_EVENTS } from './github.ts'

/** Create or update a repo webhook pointing at `${publicUrl}/github`. Idempotent. */
export async function ensureWebhook(o: { repo: string; publicUrl: string; secret: string; token?: string }): Promise<string> {
  if (!o.publicUrl) throw new Error('public URL is not configured (your cloudflared hostname)')
  if (!o.secret) throw new Error('webhook secret is not configured')
  const token = o.token ?? githubToken()
  const hookUrl = `${o.publicUrl.replace(/\/$/, '')}/github`
  const api = (path: string, init: RequestInit = {}) =>
    fetch(`https://api.github.com/repos/${o.repo}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    })

  const list = await api('/hooks?per_page=100')
  if (!list.ok) throw new Error(`listing hooks on ${o.repo} failed: ${list.status} ${await list.text()}`)
  const existing = ((await list.json()) as any[]).find(h => h.config?.url === hookUrl)
  const spec = {
    active: true,
    events: [...SUPPORTED_EVENTS],
    config: { url: hookUrl, content_type: 'json', secret: o.secret, insecure_ssl: '0' },
  }
  const res = existing
    ? await api(`/hooks/${existing.id}`, { method: 'PATCH', body: JSON.stringify(spec) })
    : await api('/hooks', { method: 'POST', body: JSON.stringify({ name: 'web', ...spec }) })
  if (!res.ok) throw new Error(`${existing ? 'updating' : 'creating'} hook failed: ${res.status} ${await res.text()}`)
  const hook = (await res.json()) as any
  return `${existing ? 'updated' : 'created'} hook ${hook.id} on ${o.repo} → ${hookUrl}`
}

export function githubToken(): string {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN
  const r = spawnSync('gh', ['auth', 'token'], { encoding: 'utf8', windowsHide: true })
  const t = (r.stdout ?? '').trim()
  if (r.status !== 0 || !t) throw new Error('no GITHUB_TOKEN and `gh auth token` failed')
  return t
}
