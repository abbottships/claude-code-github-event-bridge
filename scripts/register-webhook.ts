// GH_EVENTS_SECRET=... GH_EVENTS_PUBLIC_URL=https://... bun scripts/register-webhook.ts owner/repo [...]
import { ensureWebhook } from '../src/register.ts'

const repos = process.argv.slice(2)
if (!repos.length) {
  console.error('usage: bun scripts/register-webhook.ts owner/repo [owner/repo ...]')
  process.exit(1)
}
for (const repo of repos) {
  try {
    console.log(await ensureWebhook({ repo, publicUrl: process.env.GH_EVENTS_PUBLIC_URL ?? '', secret: process.env.GH_EVENTS_SECRET ?? '' }))
  } catch (e) {
    console.error(`${repo}: ${(e as Error).message}`)
    process.exitCode = 1
  }
}
