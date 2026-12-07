// CI guard: plugin/dist is committed (plugins have no build step), so fail if it's stale.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const FILE = 'plugin/dist/gh-events.mjs'
const before = readFileSync(FILE, 'utf8')
execFileSync('npm', ['run', '--silent', 'build'], { stdio: 'inherit', shell: process.platform === 'win32' })
if (readFileSync(FILE, 'utf8') !== before) {
  console.error(`${FILE} is out of date: run \`npm run build\` and commit the result`)
  process.exit(1)
}
console.log(`${FILE} is up to date`)
