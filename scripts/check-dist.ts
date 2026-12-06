// CI guard: plugin/dist is committed (plugins have no build step), so fail if it's stale.
import { readFileSync } from 'node:fs'
const before = ['shim', 'broker'].map(n => readFileSync(`plugin/dist/${n}.mjs`, 'utf8'))
await import('./build.ts')
const after = ['shim', 'broker'].map(n => readFileSync(`plugin/dist/${n}.mjs`, 'utf8'))
if (before.some((b, i) => b !== after[i])) {
  console.error('plugin/dist is out of date: run `bun run build` and commit the result')
  process.exit(1)
}
console.log('plugin/dist is up to date')
