#!/usr/bin/env node
// Single entry point, bundled to plugin/dist/gh-events.mjs.
//   gh-events.mjs          the per-session Claude Code channel server (what plugin.json runs)
//   gh-events.mjs broker   the shared broker, started on demand by the first session
//   gh-events.mjs monitor  the plugin monitor: prints this session's events for Claude Code (no channels flag)
// Both modules only define functions at import time, so bundling them together is safe.
import { runBroker } from './broker/main.ts'
import { runMonitor } from './monitor/main.ts'
import { runShim } from './shim/main.ts'

const role = process.argv[2]
await (role === 'broker' ? runBroker() : role === 'monitor' ? runMonitor() : runShim())
