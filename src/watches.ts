import type { NormalizedEvent } from './github.ts'
import type { WatchSpec } from './protocol.ts'

export function matches(w: WatchSpec, e: NormalizedEvent, now = Date.now()): boolean {
  if (w.expires_at && w.expires_at < now) return false
  if (w.repo !== e.repo) return false
  if (w.events.length && !w.events.includes(e.event)) return false
  if (w.actions.length && !w.actions.includes(e.action)) return false
  if (w.pr != null && !e.prs.includes(w.pr)) return false
  if (w.branch && w.branch !== e.branch) return false
  if (w.sha && !e.sha.startsWith(w.sha)) return false
  if (w.ignore_senders.some(x => x.toLowerCase() === e.sender.toLowerCase())) return false
  return true
}

/** Parse GitHub owner/repo out of `git remote -v` output. */
export function reposFromRemotes(out: string): string[] {
  const found = new Set<string>()
  for (const m of out.matchAll(/github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\s|$)/g)) {
    found.add(`${m[1]}/${m[2]}`.toLowerCase())
  }
  return [...found]
}
