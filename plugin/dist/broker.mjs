#!/usr/bin/env node

// src/broker.ts
import { appendFileSync, existsSync as existsSync2, readFileSync as readFileSync2, statSync, truncateSync, unlinkSync as unlinkSync2, writeFileSync as writeFileSync2 } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import { join as join3 } from "node:path";

// src/github.ts
import { createHmac, timingSafeEqual } from "node:crypto";
function verifySignature(secret, rawBody, header) {
  if (!header || !header.startsWith("sha256="))
    return false;
  const expected = Buffer.from("sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"));
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
var SUPPORTED_EVENTS = [
  "workflow_run",
  "check_suite",
  "check_run",
  "status",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "issue_comment",
  "push"
];
var s = (v) => v == null ? "" : String(v);
var prNums = (arr) => Array.isArray(arr) ? arr.map((p) => Number(p?.number)).filter((n) => Number.isFinite(n)) : [];
function normalize(event, p) {
  const base = {
    event,
    action: s(p.action),
    repo: s(p.repository?.full_name).toLowerCase(),
    sender: s(p.sender?.login),
    prs: [],
    branch: "",
    sha: "",
    conclusion: "",
    url: "",
    title: "",
    detail: []
  };
  switch (event) {
    case "workflow_run": {
      const r = p.workflow_run ?? {};
      return {
        ...base,
        prs: prNums(r.pull_requests),
        branch: s(r.head_branch),
        sha: s(r.head_sha),
        conclusion: s(r.conclusion || r.status),
        url: s(r.html_url),
        title: `Workflow "${s(r.name)}" ${base.action}${r.conclusion ? `: ${r.conclusion}` : ""}`,
        detail: [`run #${s(r.run_number)} (attempt ${s(r.run_attempt)}), event ${s(r.event)}`]
      };
    }
    case "check_suite": {
      const c = p.check_suite ?? {};
      return {
        ...base,
        prs: prNums(c.pull_requests),
        branch: s(c.head_branch),
        sha: s(c.head_sha),
        conclusion: s(c.conclusion || c.status),
        url: s(c.url).replace("api.github.com/repos", "github.com").replace(/\/check-suites\/\d+$/, `/commit/${s(c.head_sha)}/checks`),
        title: `Check suite from ${s(c.app?.name)} ${base.action}${c.conclusion ? `: ${c.conclusion}` : ""}`,
        detail: []
      };
    }
    case "check_run": {
      const c = p.check_run ?? {};
      return {
        ...base,
        prs: prNums(c.pull_requests),
        branch: s(c.check_suite?.head_branch),
        sha: s(c.head_sha),
        conclusion: s(c.conclusion || c.status),
        url: s(c.html_url),
        title: `Check "${s(c.name)}" ${base.action}${c.conclusion ? `: ${c.conclusion}` : ""}`,
        detail: c.output?.title ? [`output: ${s(c.output.title).slice(0, 200)}`] : []
      };
    }
    case "status": {
      return {
        ...base,
        action: s(p.state),
        branch: s(p.branches?.[0]?.name),
        sha: s(p.sha),
        conclusion: s(p.state),
        url: s(p.target_url || p.commit?.html_url),
        title: `Status "${s(p.context)}": ${s(p.state)}`,
        detail: p.description ? [`description: ${s(p.description).slice(0, 200)}`] : []
      };
    }
    case "pull_request": {
      const pr = p.pull_request ?? {};
      const merged = base.action === "closed" && pr.merged;
      return {
        ...base,
        prs: [Number(pr.number)],
        branch: s(pr.head?.ref),
        sha: s(pr.head?.sha),
        conclusion: merged ? "merged" : s(pr.state),
        url: s(pr.html_url),
        title: `PR #${pr.number} ${merged ? "merged" : base.action}`,
        detail: [`${s(pr.head?.ref)} → ${s(pr.base?.ref)}`],
        untrusted: { author: s(pr.user?.login), text: `Title: ${s(pr.title)}` }
      };
    }
    case "pull_request_review": {
      const r = p.review ?? {};
      const pr = p.pull_request ?? {};
      return {
        ...base,
        prs: [Number(pr.number)],
        branch: s(pr.head?.ref),
        sha: s(r.commit_id || pr.head?.sha),
        conclusion: s(r.state).toLowerCase(),
        url: s(r.html_url),
        title: `Review on PR #${pr.number} ${base.action}: ${s(r.state).toLowerCase()} by ${s(r.user?.login)}`,
        detail: [],
        untrusted: r.body ? { author: s(r.user?.login), text: s(r.body) } : undefined
      };
    }
    case "pull_request_review_comment": {
      const c = p.comment ?? {};
      const pr = p.pull_request ?? {};
      return {
        ...base,
        prs: [Number(pr.number)],
        branch: s(pr.head?.ref),
        sha: s(c.commit_id),
        url: s(c.html_url),
        title: `Review comment on PR #${pr.number} ${base.action} by ${s(c.user?.login)}`,
        detail: [`file: ${s(c.path)}${c.line ? `:${c.line}` : ""}`],
        untrusted: { author: s(c.user?.login), text: s(c.body) }
      };
    }
    case "issue_comment": {
      const i = p.issue ?? {};
      const c = p.comment ?? {};
      const kind = i.pull_request ? "PR" : "issue";
      return {
        ...base,
        prs: i.pull_request ? [Number(i.number)] : [],
        url: s(c.html_url),
        title: `Comment on ${kind} #${i.number} ${base.action} by ${s(c.user?.login)}`,
        detail: [],
        untrusted: { author: s(c.user?.login), text: s(c.body) }
      };
    }
    case "push": {
      const commits = Array.isArray(p.commits) ? p.commits.length : 0;
      return {
        ...base,
        action: p.deleted ? "deleted" : p.forced ? "forced" : "pushed",
        branch: s(p.ref).replace(/^refs\/heads\//, ""),
        sha: s(p.after),
        url: s(p.compare),
        title: `Push to ${s(p.ref).replace(/^refs\/heads\//, "")} by ${base.sender}: ${commits} commit(s)${p.forced ? " (force)" : ""}`,
        detail: []
      };
    }
    default:
      return null;
  }
}
var MAX_UNTRUSTED = 2000;
function render(e, watchNote) {
  const lines = [`[${e.repo}] ${e.title}`];
  if (watchNote)
    lines.push(`Watch: ${watchNote}`);
  if (e.prs.length)
    lines.push(`PR: ${e.prs.map((n) => "#" + n).join(", ")}`);
  if (e.branch)
    lines.push(`Branch: ${e.branch}`);
  if (e.sha)
    lines.push(`SHA: ${e.sha.slice(0, 12)}`);
  lines.push(...e.detail);
  if (e.url)
    lines.push(`URL: ${e.url}`);
  if (e.untrusted?.text) {
    let t = e.untrusted.text;
    if (t.length > MAX_UNTRUSTED)
      t = t.slice(0, MAX_UNTRUSTED) + `… [${t.length - MAX_UNTRUSTED} more chars; open the URL]`;
    t = t.replace(/<\/?untrusted[^>]*>/gi, "");
    lines.push("", `<untrusted author="${e.untrusted.author}">`, t, "</untrusted>");
  }
  return lines.join(`
`);
}

// src/protocol.ts
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
var PROTOCOL = 1;
var VERSION = "0.2.0";
function dataDir() {
  return process.env.GH_EVENTS_DATA || process.env.CLAUDE_PLUGIN_DATA || join(homedir(), ".gh-events");
}
function socketPath(dir = dataDir()) {
  const tag = createHash("sha256").update(dir).digest("hex").slice(0, 12);
  if (process.platform === "win32")
    return `\\\\.\\pipe\\gh-events-${tag}`;
  const p = join(dir, "broker.sock");
  return Buffer.byteLength(p) < 100 ? p : join(tmpdir(), `gh-events-${tag}.sock`);
}
function onLines(sock, fn) {
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf(`
`)) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim())
        continue;
      try {
        fn(JSON.parse(line));
      } catch {}
    }
    if (buf.length > 10 * 1024 * 1024)
      sock.destroy();
  });
}
function send(sock, msg) {
  if (!sock.destroyed)
    sock.write(JSON.stringify(msg) + `
`);
}
function cmpVersion(a, b) {
  if (a === b)
    return 0;
  if (a === "dev")
    return 1;
  if (b === "dev")
    return -1;
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0;i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d)
      return Math.sign(d);
  }
  return 0;
}

// src/state.ts
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join as join2 } from "node:path";
function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 448 });
}
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}
function writeJsonAtomic(path, value) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 384 });
  try {
    renameSync(tmp, path);
  } catch {
    writeFileSync(path, JSON.stringify(value, null, 2), { mode: 384 });
    try {
      unlinkSync(tmp);
    } catch {}
  }
  try {
    chmodSync(path, 384);
  } catch {}
}
var readConfig = (dir) => readJson(join2(dir, "config.json"));
var readBroker = (dir) => readJson(join2(dir, "broker.json"));
function publishConfig(dir, cf) {
  ensureDir(dir);
  const cur = readConfig(dir);
  if (!cur || cur.started_at <= cf.started_at)
    writeJsonAtomic(join2(dir, "config.json"), cf);
}
function publishBroker(dir, bf) {
  ensureDir(dir);
  const cur = readBroker(dir);
  if (!cur || !existsSync(cur.path) || cmpVersion(bf.version, cur.version) >= 0)
    writeJsonAtomic(join2(dir, "broker.json"), bf);
}

// src/watches.ts
function matches(w, e, now = Date.now()) {
  if (w.expires_at && w.expires_at < now)
    return false;
  if (w.repo !== e.repo)
    return false;
  if (w.events.length && !w.events.includes(e.event))
    return false;
  if (w.actions.length && !w.actions.includes(e.action))
    return false;
  if (w.pr != null && !e.prs.includes(w.pr))
    return false;
  if (w.branch && w.branch !== e.branch)
    return false;
  if (w.sha && !e.sha.startsWith(w.sha))
    return false;
  if (w.ignore_senders.some((x) => x.toLowerCase() === e.sender.toLowerCase()))
    return false;
  return true;
}
function reposFromRemotes(out) {
  const found = new Set;
  for (const m of out.matchAll(/github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\s|$)/g)) {
    found.add(`${m[1]}/${m[2]}`.toLowerCase());
  }
  return [...found];
}

// src/broker.ts
var DIR = dataDir();
ensureDir(DIR);
var SOCK = socketPath(DIR);
var LOG = join3(DIR, "broker.log");
var MAX_BODY = 5 * 1024 * 1024;
var BUFFER_MAX = 1000;
var BUFFER_MS = 24 * 60 * 60000;
function log(...a) {
  const line = `${new Date().toISOString()} [broker ${process.pid}] ${a.map(String).join(" ")}
`;
  try {
    if (existsSync2(LOG) && statSync(LOG).size > 1e6)
      truncateSync(LOG, 0);
    appendFileSync(LOG, line);
  } catch {}
  if (process.env.GH_EVENTS_BROKER_STDERR)
    process.stderr.write(line);
}
var cfgStartedAt = 0;
var cfg = { secret: "", port: 8788, publicUrl: "", allowedRepos: [], trustedAuthors: [], ignoreSenders: [], idleMinutes: 240 };
function loadConfig() {
  const f = readConfig(DIR);
  if (!f || f.started_at <= cfgStartedAt)
    return false;
  const portChanged = cfgStartedAt !== 0 && f.config.port !== cfg.port;
  cfg = f.config;
  cfgStartedAt = f.started_at;
  log("config loaded from session started", new Date(f.started_at).toISOString());
  return portChanged;
}
loadConfig();
var repoAllowed = (repo) => cfg.allowedRepos.some((p) => p.endsWith("/*") ? repo.startsWith(p.slice(0, -1)) : repo === p);
var conns = new Map;
var nextConn = 1;
var standing = loadStanding();
var buffer = [];
var seenDeliveries = [];
var lastDelivery = null;
var idleTimer = null;
var http;
var httpError;
var ipc;
await start();
async function start() {
  http = createHttpServer(handleHttp);
  try {
    await listenHttp(cfg.port);
  } catch (e) {
    if (e.code === "EADDRINUSE") {
      for (let i = 0;i < 6; i++) {
        if (await brokerAlive()) {
          log("another broker already owns the port; exiting");
          process.exit(0);
        }
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    log(`cannot listen on ${cfg.port}: ${e.code ?? e.message}`);
    httpError = `port ${cfg.port} unavailable (${e.code ?? e.message})`;
  }
  await listenIpc();
  writeFileSync2(join3(DIR, "broker.pid"), String(process.pid));
  log(`broker ${VERSION} up; http ${httpError ? "DOWN" : cfg.port}; ipc ${SOCK}`);
  armIdle();
}
function listenHttp(port) {
  return new Promise((resolve, reject) => {
    const onErr = (e) => reject(e);
    http.once("error", onErr);
    http.listen(port, "127.0.0.1", () => {
      http.off("error", onErr);
      resolve();
    });
  });
}
function brokerAlive() {
  return new Promise((resolve) => {
    const s = connect(SOCK);
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
    setTimeout(() => (s.destroy(), resolve(false)), 1000);
  });
}
async function listenIpc() {
  ipc = createNetServer(onConnection);
  const tryListen = () => new Promise((resolve, reject) => {
    ipc.once("error", reject);
    ipc.listen(SOCK, () => (ipc.off("error", reject), resolve()));
  });
  try {
    await tryListen();
  } catch (e) {
    if (e.code !== "EADDRINUSE")
      throw e;
    if (await brokerAlive()) {
      log("socket owned by a live broker on another port; exiting");
      process.exit(0);
    }
    if (process.platform !== "win32")
      unlinkSync2(SOCK);
    await tryListen();
  }
}
function shutdown(reason, code = 0) {
  log("shutting down:", reason);
  for (const c of conns.values())
    c.sock.destroy();
  ipc?.close();
  http?.close();
  if (process.platform !== "win32") {
    try {
      unlinkSync2(SOCK);
    } catch {}
  }
  try {
    if (readFileSync2(join3(DIR, "broker.pid"), "utf8") === String(process.pid))
      unlinkSync2(join3(DIR, "broker.pid"));
  } catch {}
  setTimeout(() => process.exit(code), 50);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
function armIdle() {
  if (idleTimer)
    clearTimeout(idleTimer);
  idleTimer = null;
  if (conns.size === 0 && cfg.idleMinutes > 0)
    idleTimer = setTimeout(() => shutdown(`idle ${cfg.idleMinutes} min with no sessions`), cfg.idleMinutes * 60000);
}
function onConnection(sock) {
  const c = { id: nextConn++, sock, watches: new Map };
  conns.set(c.id, c);
  armIdle();
  sock.on("error", () => {});
  sock.on("close", () => {
    conns.delete(c.id);
    log(`session ${c.id} gone (${conns.size} left)`);
    armIdle();
  });
  onLines(sock, (m) => handleMsg(c, m));
}
function handleMsg(c, m) {
  const reply = (rid, result) => send(c.sock, { t: "res", rid, ok: true, result });
  const fail = (rid, error) => send(c.sock, { t: "res", rid, ok: false, error });
  switch (m.t) {
    case "hello": {
      c.session = m.session;
      c.version = m.version;
      if (m.protocol !== PROTOCOL || cmpVersion(m.version, VERSION) > 0) {
        send(c.sock, { t: "welcome", protocol: PROTOCOL, version: VERSION, broker_pid: process.pid, listening: false, port: cfg.port, error: "replacing broker" });
        return shutdown(`newer client ${m.version} (protocol ${m.protocol}) > ${VERSION}`);
      }
      if (loadConfig())
        return shutdown("webhook port changed in config");
      log(`session ${c.id} hello: pid ${m.session.pid} cwd ${m.session.cwd} repos ${m.session.repos.join(",")}`);
      send(c.sock, { t: "welcome", protocol: PROTOCOL, version: VERSION, broker_pid: process.pid, listening: !httpError, port: cfg.port, error: httpError });
      return;
    }
    case "watch": {
      const spec = { ...m.spec, repo: m.spec.repo.toLowerCase() };
      if (!repoAllowed(spec.repo))
        return fail(m.rid, `${spec.repo} is not in the allowed repos (${cfg.allowedRepos.join(", ") || "none configured"})`);
      c.watches.set(spec.id, spec);
      return reply(m.rid, { id: spec.id });
    }
    case "unwatch":
      return c.watches.delete(m.id) ? reply(m.rid, { removed: m.id }) : fail(m.rid, `no watch ${m.id}`);
    case "status":
      return reply(m.rid, {
        broker: { pid: process.pid, version: VERSION, listening: !httpError, error: httpError ?? null, port: cfg.port, public_url: cfg.publicUrl || null },
        allowed_repos: cfg.allowedRepos,
        sessions: [...conns.values()].map((x) => ({ cwd: x.session?.cwd, repos: x.session?.repos, watches: x.watches.size, you: x.id === c.id })),
        standing_watches: standing.map((w) => ({ id: w.id, repo: w.repo, note: w.note })),
        buffered_events: buffer.length,
        last_delivery: lastDelivery
      });
    case "recent": {
      const since = Date.now() - (m.minutes ?? 60) * 60000;
      const repo = m.repo?.toLowerCase();
      const hits = buffer.filter((b) => b.at >= since && (!repo || b.e.repo === repo) && (m.pr == null || b.e.prs.includes(m.pr))).slice(-(m.limit ?? 20)).map((b) => ({ at: new Date(b.at).toISOString(), content: b.content }));
      return reply(m.rid, hits);
    }
    case "shutdown":
      reply(m.rid, { ok: true });
      return shutdown(`requested: ${m.reason}`);
  }
}
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on("data", (b) => {
      size += b.length;
      if (size > MAX_BODY) {
        resolve(null);
        req.destroy();
      } else
        chunks.push(b);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(null));
  });
}
async function handleHttp(req, res) {
  const end = (status, body) => (res.writeHead(status, { "content-type": "text/plain" }), res.end(body));
  const path = (req.url ?? "/").split("?")[0];
  if (req.headers.origin)
    return end(403, "forbidden");
  if (path === "/health" && req.method === "GET") {
    const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(req.headers.host ?? "");
    if (!local)
      return end(404, "not found");
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true, version: VERSION, sessions: conns.size }));
  }
  if (path !== "/github")
    return end(404, "not found");
  if (req.method !== "POST")
    return end(405, "POST only");
  const raw = await readBody(req);
  if (raw == null)
    return end(413, "too large");
  const sig = req.headers["x-hub-signature-256"];
  if (!cfg.secret || !verifySignature(cfg.secret, raw, typeof sig === "string" ? sig : null))
    return end(401, "bad signature");
  const event = String(req.headers["x-github-event"] ?? "");
  const delivery = String(req.headers["x-github-delivery"] ?? "");
  if (delivery && seenDeliveries.includes(delivery))
    return end(200, "duplicate");
  if (delivery) {
    seenDeliveries.push(delivery);
    if (seenDeliveries.length > 2000)
      seenDeliveries.shift();
  }
  if (event === "ping")
    return end(200, "pong");
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return end(400, "expected application/json content type");
  }
  end(202, "accepted");
  try {
    route(event, delivery, payload);
  } catch (e) {
    log("route error", e);
  }
}
function route(event, delivery, payload) {
  const e = normalize(event, payload);
  const note = (outcome) => {
    lastDelivery = { at: new Date().toISOString(), event, repo: e?.repo ?? "?", outcome };
    log(event, e?.repo, outcome);
  };
  if (!e)
    return note("unsupported event");
  if (!repoAllowed(e.repo))
    return note("repo not allowed");
  if (cfg.ignoreSenders.includes(e.sender.toLowerCase()))
    return note("sender ignored");
  if (e.untrusted && !cfg.trustedAuthors.includes("*") && !cfg.trustedAuthors.includes(e.untrusted.author.toLowerCase()))
    e.untrusted = { author: e.untrusted.author, text: "[text withheld: author not in trusted authors; open the URL to read it]" };
  const now = Date.now();
  buffer.push({ at: now, e, content: render(e) });
  while (buffer.length > BUFFER_MAX || buffer.length && buffer[0].at < now - BUFFER_MS)
    buffer.shift();
  const delivered = [];
  for (const c of conns.values()) {
    for (const w of [...c.watches.values()]) {
      if (!matches(w, e, now))
        continue;
      if (w.once)
        c.watches.delete(w.id);
      deliver(c, w, e, delivery);
      delivered.push(`${c.id}:${w.id}`);
    }
    for (const w of standing) {
      if (!c.session?.repos.includes(w.repo) || !matches(w, e, now))
        continue;
      deliver(c, w, e, delivery);
      delivered.push(`${c.id}:${w.id}`);
    }
  }
  note(delivered.length ? `delivered to ${delivered.join(",")}` : "buffered (no matching watch)");
}
function deliver(c, w, e, delivery) {
  send(c.sock, {
    t: "event",
    watch_id: w.id,
    done: w.once,
    content: render(e, w.note),
    meta: {
      event: e.event,
      action: e.action,
      repo: e.repo,
      ...e.prs.length ? { pr: e.prs.join(",") } : {},
      ...e.conclusion ? { conclusion: e.conclusion } : {},
      watch_id: w.id,
      ...w.once ? { watch_done: "true" } : {},
      delivery_id: delivery
    }
  });
}
function loadStanding() {
  const p = join3(DIR, "watches.json");
  if (!existsSync2(p))
    return [];
  try {
    const list = JSON.parse(readFileSync2(p, "utf8"));
    return list.map((w, i) => ({
      id: String(w.id ?? `standing-${i + 1}`),
      repo: String(w.repo).toLowerCase(),
      events: w.events ?? [],
      actions: w.actions ?? [],
      pr: w.pr,
      branch: w.branch,
      sha: w.sha,
      ignore_senders: w.ignore_senders ?? [],
      note: w.note ?? "standing watch",
      once: false
    }));
  } catch (e) {
    log("watches.json unreadable:", e.message);
    return [];
  }
}
