---
name: setup
description: Set up or troubleshoot GitHub Event Bridge (gh-events), the GitHub-webhooks-to-Claude-Code channel. Covers the tunnel, the webhook secret, registering repo webhooks, and checking events arrive. Use when the user asks to set up, test or fix it.
---

# Set up GitHub Event Bridge

Work through these steps with the user. Check each step before moving on, and adapt commands to their OS (macOS, Linux or Windows).

## 1. Check events can reach this session

Call `list_github_watches`.

- **Tool missing:** the plugin isn't enabled. Have the user run `/plugin` to enable it.
- **`delivery` for this session** (the entry in `sessions` with `you: true`):
  - **`monitor`:** good. The plugin's `github-events` monitor delivers events, and no flag is needed.
  - **`channel`:** the monitor isn't running or wasn't paired with this session. Ask the user to check `/tasks` for the `github-events` monitor; if it's missing, restart the session. If it's running but still unpaired, events only reach Claude when the session was started with `claude --dangerously-load-development-channels plugin:github-event-bridge@abbottships`. Ask them to share the broker log (`broker.log` in the plugin data directory) lines that mention "monitor", which record why pairing failed.
- **`broker.listening: false`:** another program holds the port. Show the error, and suggest changing the plugin's **Local port** setting (see "Changing the plugin's settings" below) or stopping the other program.
- **`broker.publicUrl: null`:** the Tunnel URL isn't set (or the broker hasn't seen it yet). Set it (step 2), restart the session, and call `list_github_watches` again. The broker only picks up new settings when the next session connects, so the old broker, with the same `pid`, keeps reporting the old values until then.
- **`configured.webhookSecret: false` or `configured.trustedAuthors: false`:** these are booleans only; the values are never shown. Fix what's missing in step 3.

### Changing the plugin's settings

The Tunnel URL, webhook secret, allowed repos, trusted authors, ignored senders and port are this plugin's own settings. They are **not** in Claude Code's `/config`.

- **Prompt:** Claude Code asks for them when the plugin is enabled.
- **Later changes:** open `/plugin`, pick the plugin and choose **Configure options**. Alternatively run `/plugin configure github-event-bridge@abbottships`, or `claude plugin configure github-event-bridge@abbottships` in a terminal. The docs don't say whether channel-only options appear in every one of these routes, so if none works use the fallback below.
- **Fallback:** edit `~/.claude/settings.json` directly. On the macOS setup this was written against, the values live under `pluginConfigs["github-event-bridge@abbottships"].mcpServers["gh-events"]`, with keys matching the `userConfig` names in `plugin.json`: `public_url`, `allowed_repos`, `trusted_authors`, `ignore_senders`, `port` and `webhook_secret`. Check what's actually there before editing. Don't print the secret into the chat.
- **Warning:** a literal `webhook_secret` in `settings.json` is plaintext, readable by anything that can read that file (other tools, backups, dotfile repos). Avoid it by storing the secret in the OS keychain and putting a reference in the setting; see "Keeping the secret out of settings" in step 3.
- **Either way:** restart the session afterwards.

## 2. Tunnel

The broker listens on `127.0.0.1:<port>/github`, port 8788 by default. GitHub needs a stable public HTTPS URL that forwards to it.

**Cloudflare Tunnel** (`cloudflared`) works on macOS, Linux and Windows:

```
cloudflared tunnel login
cloudflared tunnel create gh-hooks
cloudflared tunnel route dns gh-hooks gh-hooks.<their-domain>
```

The config file is `~/.cloudflared/config.yml`, or `%USERPROFILE%\.cloudflared\config.yml` on Windows:

```yaml
tunnel: gh-hooks
credentials-file: <path printed by `tunnel create`>
ingress:
  - hostname: gh-hooks.<their-domain>
    path: ^/github$
    service: http://127.0.0.1:8788
  - service: http_status:404
```

- **Expose only `/github`.**
- **Run it** with `cloudflared tunnel run gh-hooks`. To keep it up across reboots, use `cloudflared service install` (Linux, Windows), or the macOS steps below.
- **No domain on Cloudflare?** Any tunnel that gives a stable HTTPS URL works.

**macOS: keeping the tunnel up.** Neither `brew services start cloudflared` nor `cloudflared service install` (seen with cloudflared 2026.12.0) passes the tunnel name. The launch agent runs bare `cloudflared`, which prints "use `cloudflared tunnel run` to start tunnel gh-hooks" and exits, so Cloudflare answers 530. Prefer `cloudflared service install`, then add the arguments to the plist it wrote:

```
PLIST=~/Library/LaunchAgents/com.cloudflare.cloudflared.plist
plutil -p "$PLIST" | grep -A5 ProgramArguments     # check it lists only the cloudflared binary
/usr/libexec/PlistBuddy \
  -c "Add :ProgramArguments:1 string tunnel" \
  -c "Add :ProgramArguments:2 string run" \
  -c "Add :ProgramArguments:3 string gh-hooks" "$PLIST"
launchctl bootout gui/$(id -u) "$PLIST" 2>/dev/null
launchctl bootstrap gui/$(id -u) "$PLIST"
```

Skip the `Add` lines if `ProgramArguments` already has `tunnel run gh-hooks`; running them twice duplicates the arguments. If you used `brew services` instead, the same fix applies to its plist (`~/Library/LaunchAgents/homebrew.mxcl.cloudflared.plist`).

**Verify the tunnel** without GitHub: `curl -s -o /dev/null -w '%{http_code}\n' -X POST https://gh-hooks.<their-domain>/github`. Expect **401** (the broker rejecting an unsigned request). **530** means the tunnel isn't running; **404** means the ingress rules don't match `/github`. On macOS the service log is `~/Library/Logs/com.cloudflare.cloudflared.err.log`.

Then make sure the plugin's **Tunnel URL** setting is the public hostname (see "Changing the plugin's settings" above).

## 3. Secret and repos

- **Webhook secret:** if it isn't set, have them generate one. Never ask them to paste the secret into the chat.
  - **Keeping the secret out of settings (macOS, Linux):** store it in the OS keychain and set the **Webhook secret** setting to `keychain:gh-events-secret`. The plugin looks it up at runtime, so neither `settings.json` nor the plugin's `config.json` holds the value. Have them run these themselves with `!`; they never need to see the secret, because `ensure_repo_webhook` reads it from the keychain too.
    - macOS: `! security add-generic-password -a "$USER" -s gh-events-secret -w "$(openssl rand -hex 32)"` (the value is briefly visible to your own user's `ps`). The first lookup may show a Keychain access prompt for `security`: choose **Always Allow**.
    - Linux (needs `secret-tool`, from libsecret): `! openssl rand -hex 32 | secret-tool store --label=gh-events service gh-events-secret`
  - **Any OS, including Windows:** put the secret in a file only they can read (`openssl rand -hex 32 > ~/.gh-events-secret && chmod 600 ~/.gh-events-secret`) and set the setting to `file:~/.gh-events-secret`.
  - **Plaintext fallback:** a literal value in the setting still works, but see the warning above. Generate one with `openssl rand -hex 32`, or in PowerShell `-join ((1..32) | % { '{0:x2}' -f (Get-Random -Max 256) })`.
  - References are re-read about once a minute, so rotating the keychain item takes effect without a restart. If the lookup fails, the broker logs it and rejects every webhook (401), and `configured.webhookSecret` is `false`.
  - If they are moving off a plaintext value, they should replace it in the settings and treat the old value as exposed: rotate it, then re-run `ensure_repo_webhook` for each repo.
- **Allowed repos:** this must cover the repos they want, e.g. `their-user/*`.
- **Trusted authors:** set this to their own login and their teammates'.
- **After changing settings:** restart the session. The broker picks up the newest settings when the next session connects.

## 4. Register webhooks

For each repo, call `ensure_repo_webhook` with `repo: "owner/name"`. This needs a token with `admin:repo_hook`, taken from `GITHUB_TOKEN` or `gh auth token`; `gh auth refresh -s admin:repo_hook` adds the scope.

An alternative for many repos: if they have a GitHub App, set the App's webhook URL to `<tunnel>/github` with the same secret. That covers every repo the App is installed on.

## 5. Prove it end to end

1. Call `watch_github` with `repo` set to one of their repos, `events: ["push"]`, `once: true`, and the note "setup test".
2. Ask them to push an empty commit (`git commit --allow-empty -m "github-event-bridge test" && git push`).
3. You should be woken by a `<channel source="gh-events" event="push">` event.

If nothing arrives within a minute, work through these in order:

- **GitHub side:** check the repo's **Settings → Webhooks → Recent Deliveries**. A 401 response means the secret doesn't match. A 502 or 530 means the tunnel isn't reaching the broker.
- **Broker side:** run `list_github_watches` and look at `last_delivery`. `repo not allowed` means the repo is outside Allowed repos.
- **Sandbox:** inside Claude Code's Bash sandbox, `gh` can fail (network blocked, then TLS verification errors), and `cloudflared tunnel create` needs to write `~/.cloudflared`. Have the user run those commands themselves with the `!` prefix in the session (`! cloudflared tunnel create gh-hooks`) or in a terminal outside the sandbox. For inspecting CI and PRs, prefer the GitHub MCP tools over `gh`.
- **Logs:** the broker log is `broker.log` in the plugin data directory (`~/.claude/plugins/data/<plugin id>/`).
