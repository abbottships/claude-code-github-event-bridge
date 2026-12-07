#!/usr/bin/env node
// Single entry point, bundled to plugin/dist/gh-events.mjs.
//   gh-events.mjs          the per-session Claude Code channel server (what plugin.json runs)
//   gh-events.mjs broker   the shared broker, started on demand by the first session
// Both modules only define functions at import time, so bundling them together is safe.
import { runBroker } from './broker/main.ts'
import { runShim } from './shim/main.ts'

await (process.argv[2] === 'broker' ? runBroker() : runShim())
