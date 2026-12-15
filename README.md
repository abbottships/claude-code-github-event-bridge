# GitHub Event Bridge for Claude Code

A Claude Code plugin (`github-event-bridge`) that pushes GitHub webhook events (CI results, reviews, comments, pushes) into your running Claude Code sessions through a tunnel on your own machine. No hosted relay sits in between. Claude asks to be told about something, ends its turn, and is woken when it happens. It doesn't poll.

It works with any number of sessions at once, on macOS, Linux and Windows.

## How it works

```
GitHub ──HTTPS──▶ your tunnel (e.g. cloudflared) ──▶ 127.0.0.1:8788/github
                                                         │
                                              ┌──────────┴───────────┐
                                              │  broker (one per user)│  verifies signatures, filters,
                                              │  node:http + node:net │  buffers 24h, routes by watch
                                              └──┬────────┬────────┬──┘
                         Unix socket / Windows named pipe (NDJSON)
                                                 │        │        │
                                              shim A   shim B   shim C    one per Claude Code session
                                                 │        │        │      (the channel MCP server)
                                       <channel source="gh-events" ...> in each session
```

- **Shim (one per session).** Claude Code starts one per session: the plugin's MCP server, declared as a channel. It provides the tools (`watch_github`, `unwatch_github`, `list_github_watches`, `recent_github_events`, `ensure_repo_webhook`). It keeps this session's watches and turns broker events into channel notifications.
- **Broker (one per user).** It starts on demand: the first shim that finds no broker launches one as a detached process. No service install or daemon setup is needed.
  - **Single broker:** the webhook port acts as the lock, because the OS gives it to exactly one process and frees it when that process dies. Shims that start at the same moment therefore always end up sharing a single broker.
  - **Lifetime:** the broker outlives the session that started it, and exits after 4 idle hours with no sessions (`GH_EVENTS_IDLE_MINUTES`).
- **Routing.**
  - **Watches** created with `watch_github` belong to the session that made them. If the broker restarts, each shim re-registers its watches.
  - **Standing watches** (`watches.json` in the plugin data dir) go to every session whose project's git remote matches the repo.
  - **The buffer** keeps everything that passes the filters for 24 hours, whether or not anyone was watching. `recent_github_events` reads it.
- **Upgrades.** When a session running a newer plugin version connects, the old broker steps aside. The newest session's settings and the newest broker build are recorded in the data dir, so restarts settle on the new version instead of flipping back and forth with older sessions. The broker whose pid is in `broker.pid` owns the data dir; any other broker, or one whose data dir was wiped by a reinstall, stands down within a few seconds and frees the webhook port. A broker that can't get the port keeps retrying, so it recovers once the old holder exits.

## Install

You need Claude Code with channels (v2.1.80 or later) and Node 22.18 or later on your PATH.

This repo is its own plugin marketplace (`abbottships`). Install from the **`release`** branch, which CI builds and versions on every change to `main`. `main` itself holds only source, so adding the marketplace without `#release` gives you a plugin with no code in it.

1. **Add the marketplace and install the plugin:**
   ```
   /plugin marketplace add abbottships/claude-code-github-event-bridge#release
   /plugin install github-event-bridge@abbottships
   ```
2. **Fill in the settings Claude Code asks for when you enable the plugin** (change them later via `/plugin` → the plugin → **Configure options**, or `claude plugin configure github-event-bridge@abbottships`; these are not in `/config`):

   | Setting | What to enter |
   |---|---|
   | Webhook secret | Output of `openssl rand -hex 32`, or better a reference such as `keychain:gh-events-secret` (see below). |
   | Allowed repos | e.g. `you/*,your-org/api` |
   | Tunnel URL | e.g. `https://gh-hooks.example.com` |
   | Trusted authors | Your login and your teammates' |
   | Ignored senders | Your agent's bot login, if it has one |
   | Port | Default 8788 |

   **Where the values live.** If Claude Code stores them in `~/.claude/settings.json`, they are under `pluginConfigs["github-event-bridge@abbottships"].mcpServers["gh-events"]`, keyed by `public_url`, `allowed_repos`, `trusted_authors`, `ignore_senders`, `port` and `webhook_secret`. A literal `webhook_secret` kept there is plaintext, readable by anything that can read that file.

   **Keep the secret out of plaintext.** Set the Webhook secret to a reference instead of the value, and the plugin resolves it at runtime (and writes only the reference to its own `config.json`):

   | Reference | Where the secret lives | Store it with |
   |---|---|---|
   | `keychain:gh-events-secret` | macOS Keychain | `security add-generic-password -a "$USER" -s gh-events-secret -w "$(openssl rand -hex 32)"` |
   | `keychain:gh-events-secret` | Linux libsecret | `openssl rand -hex 32 \| secret-tool store --label=gh-events service gh-events-secret` |
   | `file:~/.gh-events-secret` | a file (any OS) | `openssl rand -hex 32 > ~/.gh-events-secret && chmod 600 ~/.gh-events-secret` |

   On macOS, choose **Always Allow** at the first Keychain prompt. There's no `keychain:` support on Windows; use `file:`. Rotating the stored secret is picked up within about a minute.

3. **Start Claude Code with the channel enabled.** During the research preview, custom channels need the development flag:
   ```
   claude --dangerously-load-development-channels plugin:github-event-bridge@abbottships
   ```
   Put that in an alias (bash/zsh) or a function (PowerShell).

4. **Set up the tunnel and repo webhooks.** Run `/github-event-bridge:setup` and Claude walks you through it. `examples/cloudflared-config.yml` has a tunnel config that exposes only `/github`.

**Organisation accounts:** on a Team or Enterprise account, an admin must enable channels. An admin can also add the plugin to `allowedChannelPlugins`, which removes the need for the dev flag in that org.

## Using it

Ask Claude to do something like "push this and fix CI if it fails". The bundled `watching-github` skill teaches it to call `watch_github` (`workflow_run`, `completed`, the PR number, `once`) and end its turn. When CI finishes, this arrives:

```
<channel source="gh-events" event="workflow_run" action="completed" repo="acme/widgets"
         pr="42" conclusion="failure" watch_id="w1" watch_done="true" delivery_id="...">
[acme/widgets] Workflow "CI" completed: failure
Watch: if it fails, find the failing job, fix it, push, and watch again
PR: #42
Branch: feat/x
SHA: abc123def456
run #7 (attempt 1), event pull_request
URL: https://github.com/acme/widgets/actions/runs/1
</channel>
```

## OpenCode (and other MCP Events clients)

The same bundle also runs as a standards MCP server: `gh-events.mjs mcp`. It implements push delivery from the MCP Events extension (`io.modelcontextprotocol/events`, SEP-3415) on protocol revision 2026-07-28, so any client that supports it can subscribe. OpenCode 2.4 and later does.

It shares the broker, webhooks, filters, trust rules and 24-hour buffer with Claude Code sessions, so one tunnel and one webhook serve both.

**Set it up in OpenCode:**
1. Download `gh-events.mjs` from the latest release: `gh release download --repo abbottships/claude-code-github-event-bridge --pattern gh-events.mjs`. It needs Node 22.18 or later.
2. Add it to `opencode.json` under `mcp.servers` (see `examples/opencode.json`). The settings are the same as the Claude Code plugin's, as environment variables: `GH_EVENTS_SECRET` (a `keychain:` or `file:` reference works here too), `GH_EVENTS_ALLOWED_REPOS`, `GH_EVENTS_TRUSTED_AUTHORS`, `GH_EVENTS_PUBLIC_URL`, and optionally `GH_EVENTS_IGNORE_SENDERS` and `GH_EVENTS_PORT`. Setting `"protocol": "2026-07-28"` makes a misconfiguration fail loudly instead of silently connecting without events.
3. Ask OpenCode something like "watch CI on PR 5 in your-user/your-repo and fix it if it fails". It creates an automation with an event trigger: server `github-events`, event `github.event`, and arguments such as `{"repo": "your-user/your-repo", "events": ["workflow_run"], "actions": ["completed"], "pr": 5}`. OpenCode asks you to approve watching the event. Each matching event then arrives in that session as a prompt, marked by OpenCode as untrusted data.

**What the server offers:** one event type, `github.event`, for push delivery.
- **Arguments** use the same filter as `watch_github`: `repo` (required), `events`, `actions`, `pr`, `branch`, `sha` and `ignore_senders`.
- **Each event's `data`** carries the repo, event, action, PRs, branch, SHA, sender, conclusion, URL, a title, and the same summary a Claude Code session gets. Third-party text in the summary is fenced in `<untrusted>`, or withheld.
- **Heartbeats** keep the stream alive: OpenCode treats three silent intervals as a dead stream and reopens it. They never reach the model, which only sees real events. The default interval is 30s; a client can ask for 5–60s, and `GH_EVENTS_HEARTBEAT_MS` changes the default.
- **Cursors** point into the broker's buffer, so a client that reconnects with its last cursor gets what it missed. If the broker restarted in between, the client gets the spec's `truncated` signal and delivery carries on.

## Security

- **Network exposure.** The broker binds to `127.0.0.1` only. Webhooks are authenticated with HMAC-SHA256 checked in constant time. Requests carrying an `Origin` header are refused, which blocks web pages on your machine. Expose only `/github` through the tunnel.
- **Local connections.** The IPC socket lives in the plugin data dir (`0700` on Unix) or in the per-user named-pipe namespace (Windows).
- **What Claude sees.** Events from repos outside the allowlist are dropped. Free text (PR titles, reviews, comments) reaches Claude only from trusted authors, fenced in `<untrusted>`, and is treated as data. From anyone else, Claude gets the structured fields and a URL.
- **Data on disk.** The newest session's settings are written to `config.json` (mode `0600`) in the plugin data dir so the broker can read them. If the webhook secret is a literal value, it is written there too; with a `keychain:` or `file:` reference only the reference is.

## Developing

The source is TypeScript in `src/`. Rollup bundles it, with only the parts of each dependency it actually uses, into one file: `plugin/dist/gh-events.mjs`. That file is a build output and is not committed; CI builds it and publishes it (see Releasing). Node's type stripping also runs the source directly, so development and tests need no build.

You need Node 22.18 or later.

```bash
npm ci
npm run typecheck
npm test                         # integration tests against src/, run directly by Node
npm run build                    # bundle to plugin/dist/gh-events.mjs
GH_EVENTS_TEST_DIST=1 npm test   # the same tests against the bundle
claude plugin validate ./plugin && claude plugin validate .
```

**Code map.**

| File | What it does |
|---|---|
| `src/main.ts` | Entry point: the Claude Code session server by default, the broker with `broker`, the MCP Events server with `mcp` |
| `src/shim/main.ts` | The channel MCP server (`McpServer`, zod tool schemas) |
| `src/shim/broker-client.ts` | Connects to the broker or starts it, reconnects with `p-retry`, re-registers watches |
| `src/mcp-events/server.ts` | `gh-events.mjs mcp`: the MCP Events server (SDK 2, protocol 2026-07-28): `events/list`, `events/stream`, cursors into the broker's buffer |
| `src/broker/main.ts` | Broker lifecycle: the port as lock, IPC server, idle exit, version handover |
| `src/broker/http.ts` | Webhook endpoint: Hono, with `@octokit/webhooks` for signatures and typed events |
| `src/broker/router.ts` | Which sessions get each event; dedupe and 24-hour buffer (`lru-cache`) |
| `src/protocol.ts` | Typed JSON-RPC between sessions and broker (`vscode-jsonrpc`) |
| `src/events.ts` | Typed payloads to the summary Claude reads |
| `src/config.ts`, `src/state.ts`, `src/watches.ts`, `src/github-api.ts`, `src/log.ts` | Settings (zod), shared state files (`write-file-atomic`, `semver`), watch matching and git remotes (`hosted-git-info`), webhook registration (`@octokit/core`), logging (`pino`) |

**Tests.**
- `test/events.test.ts` runs the event parsing against GitHub's own example payloads (`@octokit/webhooks-examples`) for every supported event.
- `test/broker.test.ts` starts real sessions as fake Claude Code clients and covers:
  - each session getting only its own events, and four sessions racing to start one broker;
  - recovery after the broker is killed with SIGKILL, including the stale socket it leaves;
  - idle exit, and reporting a foreign process holding the port;
  - standing watches by repo, the catch-up buffer, untrusted-text gating, tool input validation;
  - an older broker handing over to a newer plugin version.
- `test/mcp-events.test.ts` checks the MCP Events server with the official MCP SDK 2 client, used the way OpenCode uses it:
  - the 2026-07-28 handshake, and `events/list` schemas that pass a strict validator;
  - `active` first, then matching events only, each valid against `payloadSchema` with no extra properties;
  - heartbeats, cancellation, and the spec's error codes;
  - resuming from a cursor, a cursor from another broker, and a broker restart mid-stream;
  - a Claude Code session and an MCP Events client sharing one broker.
- `test/opencode.e2e.test.ts` runs a real OpenCode against a scripted fake model (no API key): the model creates an event automation, a signed webhook wakes the idle session with the event, a non-matching event doesn't, and the stream survives several heartbeat intervals without the model being called. It is skipped unless `OPENCODE_BIN` points at an `opencode` binary (`npm i --prefix /tmp/oc @opencode/cli-linux-x64@2.4.4`).
- **CI** builds the bundle once on Linux, then runs all of it on Ubuntu, macOS and Windows against both the source and that exact bundle, and runs the OpenCode test against the bundle on Linux.

**Trying it in Claude Code locally.**
1. Run `npm run build`, then `/plugin marketplace add /path/to/claude-code-github-event-bridge`. A local-path marketplace loads in place, so rebuild and restart the session to pick up changes.
2. Start `claude --dangerously-load-development-channels plugin:github-event-bridge@abbottships`.
3. Ask Claude to watch something, then send a fake event:
   ```bash
   GH_EVENTS_SECRET=... node scripts/send-test-event.ts you/repo 1 failure
   ```

**Debugging.** In a session, `list_github_watches` shows everything the broker knows. The broker's logs are `broker.log` (JSON, rotated at 1 MB) and `broker.stderr.log` in `~/.claude/plugins/data/<plugin id>/`. Start Claude Code with `claude --debug` for the session side.

## Releasing

Releases are automatic. Nobody bumps a version or commits a build.

- **Every push to `main`** that changes something users run (`src/`, `plugin/`, `.claude-plugin/`, `package*.json`, the build config) is built once, stamped with a version, tested on all three OSes, validated with `claude plugin validate`, and published.
- **The version** is `<major>.<minor>.<run number>`: major and minor come from `package.json` (the release line; change them by hand only for a deliberate new line), and CI supplies the patch, which only ever rises. The broker compares versions as semver when a newer plugin takes over from an older one, so it must rise.
- **Publishing** (`scripts/publish-release.sh`) commits `main`'s marketplace and plugin plus the built `plugin/dist` to the **`release`** branch, tags it `vX.Y.Z`, and attaches the bundle to a GitHub Release. It never moves the branch backwards if runs finish out of order.
- **Users** get a release through `/plugin marketplace update abbottships`, or automatically with auto-update on. To pin a version, add the marketplace as `...#vX.Y.Z`.

The same published artifact serves other hosts: the GitHub Release's `gh-events.mjs` is a plain stdio MCP server (`node gh-events.mjs`) with no Claude Code dependency in how it is built or versioned. Event delivery into a session is still Claude Code's `claude/channel` notification today; other delivery mechanisms are future work.

## Repo layout

| Path | What it is |
|---|---|
| `.claude-plugin/marketplace.json` | The `abbottships` marketplace, listing the plugin at `./plugin` |
| `plugin/` | The plugin as installed: manifest, skills, and the bundled `dist/gh-events.mjs` |
| `src/` | TypeScript source |
| `test/`, `scripts/`, `examples/` | Tests, helper scripts, tunnel and standing-watch examples |
| `rollup.config.ts` | The bundle build |

## Limits

- **Dev flag.** Custom channels need `--dangerously-load-development-channels` during the research preview, and only work in interactive sessions (not `-p` or the Agent SDK).
- **Events nobody is watching** are buffered for 24 hours, not delivered. If no broker is running at all (no session for over 4 hours), GitHub records failed deliveries, which you can resend from the repo's webhook settings. An always-on service mode (launchd, systemd, Windows service) would close that gap; it's not built yet.
- **Watches end with their session.** Watches created by Claude disappear when the session ends; use standing watches for anything permanent.
