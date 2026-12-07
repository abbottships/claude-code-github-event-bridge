import { spawnSync } from 'node:child_process'
import hostedGitInfo from 'hosted-git-info'
import type { NormalizedEvent } from './events.ts'
import type { WatchSpec } from './protocol.ts'

export function matches(w: WatchSpec, e: NormalizedEvent, now = Date.now()): boolean {
  return (
    !(w.expiresAt && w.expiresAt < now) &&
    w.repo === e.repo &&
    (!w.events.length || w.events.includes(e.event)) &&
    (!w.actions.length || w.actions.includes(e.action)) &&
    (w.pr == null || e.prs.includes(w.pr)) &&
    (!w.branch || w.branch === e.branch) &&
    (!w.sha || e.sha.startsWith(w.sha)) &&
    !w.ignoreSenders.some(s => s.toLowerCase() === e.sender.toLowerCase())
  )
}

/** owner/name of every github.com remote in `git remote -v` output. */
export function reposFromRemotes(remotes: string): string[] {
  const repos = new Set<string>()
  for (const line of remotes.split('\n')) {
    const url = line.split(/\s+/)[1]
    const info = url ? hostedGitInfo.fromUrl(url) : undefined
    if (info?.type === 'github' && info.user && info.project) repos.add(`${info.user}/${info.project}`.toLowerCase())
  }
  return [...repos]
}

export function gitRepos(dir: string): string[] {
  const r = spawnSync('git', ['-C', dir, 'remote', '-v'], { encoding: 'utf8', windowsHide: true, timeout: 3000 })
  return r.status === 0 ? reposFromRemotes(r.stdout) : []
}
