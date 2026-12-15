// Turn GitHub webhook payloads (typed by @octokit/webhooks) into the small,
// uniform shape that watches match on and that Claude reads.
import type { EmitterWebhookEvent } from '@octokit/webhooks'

export const SUPPORTED_EVENTS = [
  'workflow_run',
  'check_suite',
  'check_run',
  'status',
  'pull_request',
  'pull_request_review',
  'pull_request_review_comment',
  'issue_comment',
  'push',
] as const
export type SupportedEvent = (typeof SUPPORTED_EVENTS)[number]
type Payload<E extends SupportedEvent> = EmitterWebhookEvent<E>['payload']

export interface NormalizedEvent {
  event: SupportedEvent
  action: string // payload.action; status state for `status`; pushed/forced/deleted for `push`
  repo: string // owner/name, lowercased
  prs: number[]
  branch: string
  sha: string
  sender: string
  conclusion: string // CI conclusion, review state, merged/open/closed
  url: string
  title: string
  detail: string[]
  untrusted?: { author: string; text: string } // free text anyone could have written
}

type Fields = Omit<NormalizedEvent, 'event' | 'repo' | 'sender' | 'action'> & { action?: string }

const verb = (action: string, conclusion?: string | null) => `${action}${conclusion ? `: ${conclusion}` : ''}`

/** "run #12 (attempt 2), event pull_request", leaving out whatever the payload lacks. */
function runDetail(r: { run_number?: number | null; run_attempt?: number | null; event?: string | null }): string[] {
  const parts = [
    r.run_number != null ? `run #${r.run_number}${r.run_attempt != null ? ` (attempt ${r.run_attempt})` : ''}` : '',
    r.event ? `event ${r.event}` : '',
  ].filter(Boolean)
  return parts.length ? [parts.join(', ')] : []
}

const normalizers: { [E in SupportedEvent]: (p: Payload<E>) => Fields } = {
  workflow_run: ({ action, workflow_run: r }) => ({
    prs: r.pull_requests.flatMap(pr => (pr ? [pr.number] : [])),
    branch: r.head_branch ?? '',
    sha: r.head_sha,
    conclusion: r.conclusion ?? r.status ?? '',
    url: r.html_url,
    title: `Workflow "${r.name ?? 'unnamed'}" ${verb(action, r.conclusion)}`,
    detail: runDetail(r),
  }),
  check_suite: ({ action, check_suite: c, repository }) => ({
    prs: c.pull_requests.map(pr => pr.number),
    branch: c.head_branch ?? '',
    sha: c.head_sha,
    conclusion: c.conclusion ?? c.status ?? '',
    url: `${repository.html_url}/commit/${c.head_sha}/checks`,
    title: `Check suite from ${c.app?.name ?? 'unknown app'} ${verb(action, c.conclusion)}`,
    detail: [],
  }),
  check_run: ({ action, check_run: c }) => ({
    prs: c.pull_requests.map(pr => pr.number),
    branch: c.check_suite?.head_branch ?? '',
    sha: c.head_sha,
    conclusion: c.conclusion ?? c.status,
    url: c.html_url ?? '',
    title: `Check "${c.name}" ${verb(action, c.conclusion)}`,
    detail: c.output?.title ? [`output: ${c.output.title.slice(0, 200)}`] : [],
  }),
  status: p => ({
    action: p.state,
    prs: [],
    branch: p.branches[0]?.name ?? '',
    sha: p.sha,
    conclusion: p.state,
    url: p.target_url ?? p.commit.html_url,
    title: `Status "${p.context}": ${p.state}`,
    detail: p.description ? [`description: ${p.description.slice(0, 200)}`] : [],
  }),
  pull_request: ({ action, pull_request: pr }) => {
    const merged = action === 'closed' && Boolean(pr.merged)
    return {
      prs: [pr.number],
      branch: pr.head.ref,
      sha: pr.head.sha,
      conclusion: merged ? 'merged' : pr.state,
      url: pr.html_url,
      title: `PR #${pr.number} ${merged ? 'merged' : action}`,
      detail: [`${pr.head.ref} → ${pr.base.ref}`],
      untrusted: { author: pr.user?.login ?? 'unknown', text: `Title: ${pr.title}` },
    }
  },
  pull_request_review: ({ action, review: r, pull_request: pr }) => ({
    prs: [pr.number],
    branch: pr.head.ref,
    sha: r.commit_id ?? pr.head.sha,
    conclusion: r.state.toLowerCase(),
    url: r.html_url,
    title: `Review on PR #${pr.number} ${action}: ${r.state.toLowerCase()} by ${r.user?.login ?? 'unknown'}`,
    detail: [],
    untrusted: r.body ? { author: r.user?.login ?? 'unknown', text: r.body } : undefined,
  }),
  pull_request_review_comment: ({ action, comment: c, pull_request: pr }) => ({
    prs: [pr.number],
    branch: pr.head.ref,
    sha: c.commit_id,
    conclusion: '',
    url: c.html_url,
    title: `Review comment on PR #${pr.number} ${action} by ${c.user?.login ?? 'unknown'}`,
    detail: [`file: ${c.path}${c.line ? `:${c.line}` : ''}`],
    untrusted: { author: c.user?.login ?? 'unknown', text: c.body },
  }),
  issue_comment: ({ action, issue, comment: c }) => ({
    prs: issue.pull_request ? [issue.number] : [],
    branch: '',
    sha: '',
    conclusion: '',
    url: c.html_url,
    title: `Comment on ${issue.pull_request ? 'PR' : 'issue'} #${issue.number} ${action} by ${c.user?.login ?? 'unknown'}`,
    detail: [],
    untrusted: { author: c.user?.login ?? 'unknown', text: c.body },
  }),
  push: p => {
    const branch = p.ref.replace(/^refs\/heads\//, '')
    return {
      action: p.deleted ? 'deleted' : p.forced ? 'forced' : 'pushed',
      prs: [],
      branch,
      sha: p.after,
      conclusion: '',
      url: p.compare,
      title: `Push to ${branch} by ${p.sender?.login ?? 'unknown'}: ${p.commits.length} commit(s)${p.forced ? ' (force)' : ''}`,
      detail: [],
    }
  },
}

export function isSupported(name: string): name is SupportedEvent {
  return (SUPPORTED_EVENTS as readonly string[]).includes(name)
}

export function normalize<E extends SupportedEvent>(event: E, payload: Payload<E>): NormalizedEvent {
  const fields = normalizers[event](payload)
  const p = payload as { action?: string; repository?: { full_name: string }; sender?: { login: string } }
  return {
    ...fields,
    event,
    action: fields.action ?? p.action ?? '',
    repo: (p.repository?.full_name ?? '').toLowerCase(),
    sender: p.sender?.login ?? '',
  }
}

const MAX_UNTRUSTED = 2000

/** The body of the <channel> tag Claude sees. */
export function render(e: NormalizedEvent, watchNote?: string): string {
  const lines = [`[${e.repo}] ${e.title}`]
  if (watchNote) lines.push(`Watch: ${watchNote}`)
  if (e.prs.length) lines.push(`PR: ${e.prs.map(n => `#${n}`).join(', ')}`)
  if (e.branch) lines.push(`Branch: ${e.branch}`)
  if (e.sha) lines.push(`SHA: ${e.sha.slice(0, 12)}`)
  lines.push(...e.detail)
  if (e.url) lines.push(`URL: ${e.url}`)
  if (e.untrusted?.text) {
    let t = e.untrusted.text
    if (t.length > MAX_UNTRUSTED) t = `${t.slice(0, MAX_UNTRUSTED)}… [${t.length - MAX_UNTRUSTED} more chars; open the URL]`
    // Third-party text must not be able to close its own fence.
    t = t.replace(/<\/?untrusted[^>]*>/gi, '')
    lines.push('', `<untrusted author="${e.untrusted.author}">`, t, '</untrusted>')
  }
  return lines.join('\n')
}

export function channelMeta(e: NormalizedEvent, watch: { id: string; once: boolean }, delivery: string): Record<string, string> {
  // meta keys may only use letters, digits and underscores, or Claude Code drops them
  return {
    event: e.event,
    action: e.action,
    repo: e.repo,
    ...(e.prs.length ? { pr: e.prs.join(',') } : {}),
    ...(e.conclusion ? { conclusion: e.conclusion } : {}),
    watch_id: watch.id,
    ...(watch.once ? { watch_done: 'true' } : {}),
    delivery_id: delivery,
  }
}

/**
 * The structured form of an event, as MCP Events delivers it in `data`. Every field is always
 * present (strict clients such as OpenCode reject missing or extra properties), so its JSON
 * Schema below can list them all as required.
 */
export interface EventData {
  repo: string
  event: SupportedEvent
  action: string
  prs: number[]
  branch: string
  sha: string
  sender: string
  conclusion: string
  url: string
  title: string
  /** The same text Claude Code sessions see; third-party text is inside <untrusted> or withheld. */
  summary: string
  deliveryId: string
}

export function eventData(e: NormalizedEvent, deliveryId: string): EventData {
  return {
    repo: e.repo,
    event: e.event,
    action: e.action,
    prs: e.prs,
    branch: e.branch,
    sha: e.sha,
    sender: e.sender,
    conclusion: e.conclusion,
    url: e.url,
    title: e.title,
    summary: render(e),
    deliveryId,
  }
}

const str = (description: string) => ({ type: 'string', description })

/** JSON Schema for EventData. */
export const EVENT_DATA_SCHEMA = {
  type: 'object',
  properties: {
    repo: str('owner/name, lowercased'),
    event: { type: 'string', enum: [...SUPPORTED_EVENTS], description: 'GitHub webhook event name' },
    action: str('payload action; the state for status events; pushed/forced/deleted for push'),
    prs: { type: 'array', items: { type: 'integer' }, description: 'pull request numbers the event relates to' },
    branch: str('head branch, or empty'),
    sha: str('head commit SHA, or empty'),
    sender: str('login of the GitHub user or app that caused the event'),
    conclusion: str('CI conclusion, review state, or merged/open/closed; empty when not applicable'),
    url: str('where to look on GitHub'),
    title: str('one-line summary'),
    summary: str('multi-line summary; text written by third parties is fenced in <untrusted> or withheld'),
    deliveryId: str('X-GitHub-Delivery id'),
  },
  required: ['repo', 'event', 'action', 'prs', 'branch', 'sha', 'sender', 'conclusion', 'url', 'title', 'summary', 'deliveryId'],
  additionalProperties: false,
} as const
