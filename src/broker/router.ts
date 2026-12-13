// Who gets what: each session's own watches, plus standing watches for
// sessions working in the matching repo. Everything allowed is buffered.
import { LRUCache } from 'lru-cache'
import type { EmitterWebhookEvent } from '@octokit/webhooks'
import { repoAllowed, type BrokerConfig } from '../config.ts'
import { channelMeta, normalize, render, type NormalizedEvent, type SupportedEvent } from '../events.ts'
import type { Delivery, EventPush, RecentQuery, SessionInfo, WatchSpec } from '../protocol.ts'
import { matches } from '../watches.ts'

export interface Session {
  id: number
  info?: SessionInfo
  watches: Map<string, WatchSpec>
  /** Deliver an event to the session; returns the path used (its monitor if paired, else the channel). */
  push: (e: Omit<EventPush, 'via'>) => Delivery
  delivery: () => Delivery
}

interface Buffered {
  at: number
  event: NormalizedEvent
}

export class Router {
  readonly sessions = new Map<number, Session>()
  lastDelivery: { at: string; event: string; repo: string; outcome: string } | null = null
  private readonly buffer = new LRUCache<string, Buffered>({ max: 1000, ttl: 24 * 60 * 60_000 })
  private readonly deliveries = new LRUCache<string, true>({ max: 5000 })

  readonly standing: readonly WatchSpec[]
  private readonly config: () => BrokerConfig
  private readonly log: (msg: string, extra?: object) => void

  constructor(config: () => BrokerConfig, standing: readonly WatchSpec[], log: (msg: string, extra?: object) => void) {
    this.config = config
    this.standing = standing
    this.log = log
  }

  /** True if this delivery id was already seen (GitHub redeliveries). */
  isDuplicate(id: string): boolean {
    if (this.deliveries.has(id)) return true
    this.deliveries.set(id, true)
    return false
  }

  handle({ id, name, payload }: EmitterWebhookEvent<SupportedEvent>) {
    const cfg = this.config()
    const e = normalize(name, payload)
    const outcome = this.route(e, id, cfg)
    this.lastDelivery = { at: new Date().toISOString(), event: name, repo: e.repo, outcome }
    this.log('webhook', { event: name, repo: e.repo, delivery: id, outcome })
  }

  private route(e: NormalizedEvent, delivery: string, cfg: BrokerConfig): string {
    if (!repoAllowed(cfg.allowedRepos, e.repo)) return 'repo not allowed'
    if (cfg.ignoreSenders.includes(e.sender.toLowerCase())) return 'sender ignored'

    // Free text from anyone outside trusted authors never reaches a model. "*" = anyone.
    const trusted = (author: string) => cfg.trustedAuthors.includes('*') || cfg.trustedAuthors.includes(author.toLowerCase())
    if (e.untrusted && !trusted(e.untrusted.author))
      e.untrusted = { author: e.untrusted.author, text: '[text withheld: author not in trusted authors; open the URL to read it]' }

    const now = Date.now()
    this.buffer.set(delivery || `${now}-${Math.random()}`, { at: now, event: e })

    const delivered: string[] = []
    for (const s of this.sessions.values()) {
      const candidates = [...s.watches.values(), ...this.standing.filter(w => s.info?.repos.includes(w.repo))]
      for (const w of candidates) {
        if (!matches(w, e, now)) continue
        if (w.once) s.watches.delete(w.id)
        const via = s.push({ watchId: w.id, done: w.once, content: render(e, w.note), meta: channelMeta(e, w, delivery) })
        delivered.push(`${s.id}:${w.id} via ${via}`)
      }
    }
    return delivered.length ? `delivered to ${delivered.join(', ')}` : 'buffered (no matching watch)'
  }

  recent(q: RecentQuery) {
    const since = Date.now() - (q.minutes ?? 60) * 60_000
    const repo = q.repo?.toLowerCase()
    return [...this.buffer.values()]
      .filter(b => b.at >= since && (!repo || b.event.repo === repo) && (q.pr == null || b.event.prs.includes(q.pr)))
      .sort((a, b) => a.at - b.at)
      .slice(-(q.limit ?? 20))
      .map(b => ({ at: new Date(b.at).toISOString(), content: render(b.event) }))
  }

  get bufferedCount() {
    return this.buffer.size
  }
}
