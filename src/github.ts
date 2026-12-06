import { createHmac, timingSafeEqual } from 'node:crypto'

/** Verify GitHub's X-Hub-Signature-256 header against the raw body. */
export function verifySignature(secret: string, rawBody: string, header: string | null): boolean {
  if (!header || !header.startsWith('sha256=')) return false
  const expected = Buffer.from('sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex'))
  const given = Buffer.from(header)
  return expected.length === given.length && timingSafeEqual(expected, given)
}

/** The fields watches can match on, pulled out of any supported event. */
export interface NormalizedEvent {
  event: string // X-GitHub-Event, e.g. "workflow_run"
  action: string // payload.action, or "" for events without one (push, status)
  repo: string // "owner/name", lowercased
  prs: number[] // PR numbers this event relates to
  branch: string // head branch where known
  sha: string // head SHA where known
  sender: string // login of the actor
  conclusion: string // success/failure/... for CI events, review state for reviews
  url: string // best html_url for a human/Claude to follow
  title: string // one-line headline
  detail: string[] // extra trusted-ish structured lines (names, paths, counts)
  untrusted?: { author: string; text: string } // free text anyone could have written
}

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

const s = (v: unknown) => (v == null ? '' : String(v))
const prNums = (arr: any): number[] =>
  Array.isArray(arr) ? arr.map((p: any) => Number(p?.number)).filter(n => Number.isFinite(n)) : []

export function normalize(event: string, p: any): NormalizedEvent | null {
  const base = {
    event,
    action: s(p.action),
    repo: s(p.repository?.full_name).toLowerCase(),
    sender: s(p.sender?.login),
    prs: [] as number[],
    branch: '',
    sha: '',
    conclusion: '',
    url: '',
    title: '',
    detail: [] as string[],
  }

  switch (event) {
    case 'workflow_run': {
      const r = p.workflow_run ?? {}
      return {
        ...base,
        prs: prNums(r.pull_requests),
        branch: s(r.head_branch),
        sha: s(r.head_sha),
        conclusion: s(r.conclusion || r.status),
        url: s(r.html_url),
        title: `Workflow "${s(r.name)}" ${base.action}${r.conclusion ? `: ${r.conclusion}` : ''}`,
        detail: [`run #${s(r.run_number)} (attempt ${s(r.run_attempt)}), event ${s(r.event)}`],
      }
    }
    case 'check_suite': {
      const c = p.check_suite ?? {}
      return {
        ...base,
        prs: prNums(c.pull_requests),
        branch: s(c.head_branch),
        sha: s(c.head_sha),
        conclusion: s(c.conclusion || c.status),
        url: s(c.url).replace('api.github.com/repos', 'github.com').replace(/\/check-suites\/\d+$/, `/commit/${s(c.head_sha)}/checks`),
        title: `Check suite from ${s(c.app?.name)} ${base.action}${c.conclusion ? `: ${c.conclusion}` : ''}`,
        detail: [],
      }
    }
    case 'check_run': {
      const c = p.check_run ?? {}
      return {
        ...base,
        prs: prNums(c.pull_requests),
        branch: s(c.check_suite?.head_branch),
        sha: s(c.head_sha),
        conclusion: s(c.conclusion || c.status),
        url: s(c.html_url),
        title: `Check "${s(c.name)}" ${base.action}${c.conclusion ? `: ${c.conclusion}` : ''}`,
        detail: c.output?.title ? [`output: ${s(c.output.title).slice(0, 200)}`] : [],
      }
    }
    case 'status': {
      return {
        ...base,
        action: s(p.state),
        branch: s(p.branches?.[0]?.name),
        sha: s(p.sha),
        conclusion: s(p.state),
        url: s(p.target_url || p.commit?.html_url),
        title: `Status "${s(p.context)}": ${s(p.state)}`,
        detail: p.description ? [`description: ${s(p.description).slice(0, 200)}`] : [],
      }
    }
    case 'pull_request': {
      const pr = p.pull_request ?? {}
      const merged = base.action === 'closed' && pr.merged
      return {
        ...base,
        prs: [Number(pr.number)],
        branch: s(pr.head?.ref),
        sha: s(pr.head?.sha),
        conclusion: merged ? 'merged' : s(pr.state),
        url: s(pr.html_url),
        title: `PR #${pr.number} ${merged ? 'merged' : base.action}`,
        detail: [`${s(pr.head?.ref)} → ${s(pr.base?.ref)}`],
        untrusted: { author: s(pr.user?.login), text: `Title: ${s(pr.title)}` },
      }
    }
    case 'pull_request_review': {
      const r = p.review ?? {}
      const pr = p.pull_request ?? {}
      return {
        ...base,
        prs: [Number(pr.number)],
        branch: s(pr.head?.ref),
        sha: s(r.commit_id || pr.head?.sha),
        conclusion: s(r.state).toLowerCase(),
        url: s(r.html_url),
        title: `Review on PR #${pr.number} ${base.action}: ${s(r.state).toLowerCase()} by ${s(r.user?.login)}`,
        detail: [],
        untrusted: r.body ? { author: s(r.user?.login), text: s(r.body) } : undefined,
      }
    }
    case 'pull_request_review_comment': {
      const c = p.comment ?? {}
      const pr = p.pull_request ?? {}
      return {
        ...base,
        prs: [Number(pr.number)],
        branch: s(pr.head?.ref),
        sha: s(c.commit_id),
        url: s(c.html_url),
        title: `Review comment on PR #${pr.number} ${base.action} by ${s(c.user?.login)}`,
        detail: [`file: ${s(c.path)}${c.line ? `:${c.line}` : ''}`],
        untrusted: { author: s(c.user?.login), text: s(c.body) },
      }
    }
    case 'issue_comment': {
      const i = p.issue ?? {}
      const c = p.comment ?? {}
      const kind = i.pull_request ? 'PR' : 'issue'
      return {
        ...base,
        prs: i.pull_request ? [Number(i.number)] : [],
        url: s(c.html_url),
        title: `Comment on ${kind} #${i.number} ${base.action} by ${s(c.user?.login)}`,
        detail: [],
        untrusted: { author: s(c.user?.login), text: s(c.body) },
      }
    }
    case 'push': {
      const commits = Array.isArray(p.commits) ? p.commits.length : 0
      return {
        ...base,
        action: p.deleted ? 'deleted' : p.forced ? 'forced' : 'pushed',
        branch: s(p.ref).replace(/^refs\/heads\//, ''),
        sha: s(p.after),
        url: s(p.compare),
        title: `Push to ${s(p.ref).replace(/^refs\/heads\//, '')} by ${base.sender}: ${commits} commit(s)${p.forced ? ' (force)' : ''}`,
        detail: [],
      }
    }
    default:
      return null
  }
}

const MAX_UNTRUSTED = 2000

/** Render the event as the body of the <channel> tag. */
export function render(e: NormalizedEvent, watchNote?: string): string {
  const lines = [`[${e.repo}] ${e.title}`]
  if (watchNote) lines.push(`Watch: ${watchNote}`)
  if (e.prs.length) lines.push(`PR: ${e.prs.map(n => '#' + n).join(', ')}`)
  if (e.branch) lines.push(`Branch: ${e.branch}`)
  if (e.sha) lines.push(`SHA: ${e.sha.slice(0, 12)}`)
  lines.push(...e.detail)
  if (e.url) lines.push(`URL: ${e.url}`)
  if (e.untrusted?.text) {
    let t = e.untrusted.text
    if (t.length > MAX_UNTRUSTED) t = t.slice(0, MAX_UNTRUSTED) + `… [${t.length - MAX_UNTRUSTED} more chars; open the URL]`
    // fence it so the model can see where third-party text starts and stops
    t = t.replace(/<\/?untrusted[^>]*>/gi, '')
    lines.push('', `<untrusted author="${e.untrusted.author}">`, t, '</untrusted>')
  }
  return lines.join('\n')
}
