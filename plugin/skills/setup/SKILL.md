---
name: setup
description: Set up or troubleshoot GitHub Event Bridge (gh-events), the GitHub-webhooks-to-Claude-Code channel. Covers the tunnel, the webhook secret, registering repo webhooks, and checking events arrive. Use when the user asks to set up, test or fix it.
---

# Set up GitHub Event Bridge

Work through these steps with the user. Check each step before moving on, and adapt commands to their OS (macOS, Linux or Windows).

## 1. Check the plugin is running as a channel

Call `list_github_watches`.

- **Tool missing:** the plugin isn't enabled. Have the user run `/plugin` to enable it.
- **Session not started as a channel:** events are only delivered when Claude Code was started with `claude --dangerously-load-development-channels plugin:github-event-bridge@abbottships`. Tell them to restart that way. Suggest an alias or a PowerShell function so they don't have to type it each time.
- **`broker.listening: false`:** another program holds the port. Show the error, and suggest changing the port in `/config` or stopping the other program.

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
- **Run it** with `cloudflared tunnel run gh-hooks`. To keep it up across reboots, use `cloudflared service install`.
- **No domain on Cloudflare?** Any tunnel that gives a stable HTTPS URL works.

Then make sure the plugin's **Tunnel URL** setting (`/config`) is the public hostname.

## 3. Secret and repos

- **Webhook secret:** if it isn't set, have them generate one (`openssl rand -hex 32`, or in PowerShell `-join ((1..32) | % { '{0:x2}' -f (Get-Random -Max 256) })`) and enter it in `/config`. Never ask them to paste the secret into the chat.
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
- **Logs:** the broker log is `broker.log` in the plugin data directory (`~/.claude/plugins/data/<plugin id>/`).
