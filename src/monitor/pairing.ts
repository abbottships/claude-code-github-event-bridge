// Which session does a monitor belong to? Both processes descend from the same Claude Code
// process, which is the parent of the session's MCP server.

export interface Identity {
  /** Explicit pairing key (GH_EVENTS_SESSION_KEY). When both sides set one, only it counts. */
  key?: string
  /** Ancestor pids, nearest first. */
  ancestors: number[]
}

/**
 * How far up the session's chain the shared ancestor may sit. 0 = only the session's direct
 * parent (Claude Code itself). Allowing 1 would tolerate a wrapper process, but the session's
 * grandparent is usually the terminal's shell, which other sessions' monitors share too.
 */
export const MAX_SESSION_DEPTH = 0

/**
 * Rank how well a session matches a monitor: the position, in the session's chain, of the
 * nearest ancestor they share. Lower is better; undefined means they don't belong together.
 */
export function pairingRank(session: Identity, monitor: Identity): number | undefined {
  if (session.key || monitor.key) return session.key && session.key === monitor.key ? 0 : undefined
  for (let i = 0; i <= MAX_SESSION_DEPTH && i < session.ancestors.length; i++) {
    if (monitor.ancestors.includes(session.ancestors[i]!)) return i
  }
  return undefined
}

/** The best-ranked candidate, or undefined if none matches or the best is tied (ambiguous). */
export function bestMatch<T>(target: Identity, candidates: Iterable<[T, Identity]>, rank: (c: Identity, t: Identity) => number | undefined): T | undefined {
  let best: { item: T; rank: number } | undefined
  let tied = false
  for (const [item, identity] of candidates) {
    const r = rank(identity, target)
    if (r === undefined) continue
    if (!best || r < best.rank) {
      best = { item, rank: r }
      tied = false
    } else if (r === best.rank) tied = true
  }
  return tied ? undefined : best?.item
}
