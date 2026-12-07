// GH_EVENTS_SECRET=... GH_EVENTS_PUBLIC_URL=https://... node scripts/register-webhook.ts owner/repo [...]
import { configFromEnv } from '../src/config.ts'
import { ensureWebhook } from '../src/github-api.ts'

const repos = process.argv.slice(2)
if (!repos.length) {
  console.error('usage: node scripts/register-webhook.ts owner/repo [owner/repo ...]')
  process.exit(1)
}
const { publicUrl, secret } = configFromEnv()
for (const repo of repos) {
  try {
    console.log(await ensureWebhook({ repo, publicUrl, secret }))
  } catch (err) {
    console.error(`${repo}: ${(err as Error).message}`)
    process.exitCode = 1
  }
}
