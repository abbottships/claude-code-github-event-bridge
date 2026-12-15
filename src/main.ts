#!/usr/bin/env node
// Single entry point, bundled to plugin/dist/gh-events.mjs.
//   gh-events.mjs          the per-session Claude Code channel server (what plugin.json runs)
//   gh-events.mjs broker   the shared broker, started on demand by the first session
//   gh-events.mjs mcp      a standards MCP Events server (protocol 2026-07-28), for OpenCode and other clients
// These modules only define functions at import time, so bundling them together is safe.
import { runBroker } from './broker/main.ts'
import { runEventsServer } from './mcp-events/server.ts'
import { runShim } from './shim/main.ts'

const role = process.argv[2]
await (role === 'broker' ? runBroker() : role === 'mcp' ? runEventsServer() : runShim())
