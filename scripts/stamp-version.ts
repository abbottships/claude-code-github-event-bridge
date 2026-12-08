// Stamp a release version into package.json (which the bundle reads as VERSION) and plugin.json.
// CI runs this before building, so nobody bumps versions by hand. Usage: node scripts/stamp-version.ts 0.4.17
import { readFileSync, writeFileSync } from 'node:fs'

const version = process.argv[2]
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('usage: node scripts/stamp-version.ts <major.minor.patch>')

const edit = (path: string, change: (json: Record<string, unknown>) => Record<string, unknown>) => {
  const json = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  writeFileSync(path, `${JSON.stringify(change(json), null, 2)}\n`)
}

edit('package.json', json => ({ ...json, version }))
// plugin.json carries no version in source; the release adds it, right after displayName.
edit('plugin/.claude-plugin/plugin.json', ({ version: _old, ...rest }) => {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(rest)) {
    out[k] = v
    if (k === 'displayName') out.version = version
  }
  if (!('version' in out)) out.version = version
  return out
})
console.log(`stamped ${version}`)
