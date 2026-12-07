// Fire a signed, fake GitHub webhook at the broker, to test without GitHub.
//   GH_EVENTS_SECRET=... node scripts/send-test-event.ts owner/repo [pr] [conclusion] [url]
// url defaults to http://127.0.0.1:8788/github; pass <tunnel>/github to test through the tunnel.
// Ask Claude to watch first ("watch CI on PR 1 in owner/repo"), or it will only be buffered.
import { createHmac, randomUUID } from 'node:crypto'

const [repo = 'your-user/your-repo', pr = '1', conclusion = 'failure', target] = process.argv.slice(2)
const url = target ?? `http://127.0.0.1:${process.env.GH_EVENTS_PORT ?? 8788}/github`
const secret = process.env.GH_EVENTS_SECRET
if (!secret) throw new Error('set GH_EVENTS_SECRET to the same secret you configured in the plugin')

const body = JSON.stringify({
  action: 'completed',
  repository: { full_name: repo },
  sender: { login: 'test-sender' },
  workflow_run: {
    name: 'CI (test event)', status: 'completed', conclusion,
    head_branch: 'test-branch', head_sha: '0000000000000000000000000000000000000000',
    html_url: `https://github.com/${repo}/actions`, run_number: 1, run_attempt: 1, event: 'pull_request',
    pull_requests: [{ number: Number(pr) }],
  },
})
const res = await fetch(url, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-github-event': 'workflow_run',
    'x-github-delivery': randomUUID(),
    'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex'),
  },
  body,
})
console.log(res.status, await res.text())
