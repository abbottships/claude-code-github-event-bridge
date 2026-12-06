// Bundle shim + broker (with the MCP SDK inlined) into plugin/dist as plain
// Node-compatible ESM, so the plugin needs no install step: node >= 20 or bun.
import pkg from '../package.json'

const res = await Bun.build({
  entrypoints: ['src/shim.ts', 'src/broker.ts'],
  outdir: 'plugin/dist',
  target: 'node',
  format: 'esm',
  naming: '[name].mjs',
  minify: false,
  define: { 'globalThis.__GH_EVENTS_VERSION__': JSON.stringify(pkg.version) },
})
if (!res.success) {
  for (const l of res.logs) console.error(l)
  process.exit(1)
}
for (const o of res.outputs) console.log(`${o.path.replace(process.cwd() + '/', '')}  ${(o.size / 1024).toFixed(0)} KB`)
