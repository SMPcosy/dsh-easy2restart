// Easy2Restart 0.4.2 offline self-test. No running DSH instance is touched:
// DSH_HOME points to a fresh temp directory and the real OS scheduler is replaced.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "e2r-selftest-"));
process.env.DSH_HOME = TMP;
delete process.env.DSH_EASY2RESTART_BACKUP;
delete process.env.DSH_EASY2RESTART_BACKUP_DIR;
delete process.env.DSH_EASY2RESTART_DISABLE_RESTART;

let passed = 0;
let failed = 0;
const pendingTests = [];
function test(name, fn) { pendingTests.push({ name, fn }); }

const host = await import(pathToFileURL(path.join(ROOT, "lib", "index.js")).href);
const I = host.__internals;
const API = "/api/dsh-easy2restart";
const routes = new Map();
const disposers = [];
const world = {
  agents: [],
  sessionRows: [],
  sessionStates: {},
  workspaces: [],
  waterfalls: {},
  waterfallError: false,
  jobs: [],
  jobsByOwner: {},
  jobsError: false,
  capturedArchive: null,
};
function resetWorld() {
  Object.assign(world, {
    agents: [], sessionRows: [], sessionStates: {}, workspaces: [], waterfalls: {} ,
    waterfallError: false, jobs: [], jobsByOwner: {}, jobsError: false, capturedArchive: null,
  });
}
const registry = {
  async list() { return world.workspaces; },
  async archiveSession(sessionId, options) {
    world.capturedArchive = { sessionId, options };
    return { ok: true, sessionId };
  },
};
const services = {
  clientModules: { clientPath: () => path.join(ROOT, "lib", "client.js") },
  workspaceRegistry: registry,
  agents: { list: () => world.agents },
  sessionController: {
    list: async () => ({ items: world.sessionRows }),
    state: async (req) => {
      const value = world.sessionStates[req.sessionId];
      if (value instanceof Error) throw value;
      return value === undefined ? { running: false, queue: [], pendingInput: [] } : value;
    },
  },
  jobs: {
    list: (owner) => {
      if (world.jobsError) throw new Error("jobs unavailable");
      return owner === undefined ? world.jobs : (world.jobsByOwner[owner] || []);
    },
  },
};
const fakeCtx = {
  get(name) { return services[name]; },
  effect(fn) {
    const dispose = fn();
    if (typeof dispose === "function") disposers.push(dispose);
    return dispose;
  },
  webServer: {
    register(entry) { routes.set(entry.path, entry.handler); return () => routes.delete(entry.path); },
  },
  waterfall(name, input, next) {
    if (world.waterfallError) throw new Error("waterfall unavailable");
    if (name !== "workspace/session-activity") return next();
    const rows = world.waterfalls[input.sessionId];
    return rows === undefined ? next() : rows;
  },
};
host.apply(fakeCtx);

function request(method, routePath, { body, headers = {}, rawBody, omitHost = false, remoteAddress = "127.0.0.1" } = {}) {
  const h = { ...headers };
  if (!omitHost && !("host" in h)) h.host = "127.0.0.1:59399";
  let payload;
  if (body !== undefined) payload = JSON.stringify(body);
  else if (rawBody !== undefined) payload = rawBody;
  if (payload !== undefined) {
    if (!("content-type" in h)) h["content-type"] = "application/json";
    h["content-length"] = Buffer.byteLength(payload);
  }
  const req = Readable.from(payload === undefined ? [] : [Buffer.from(payload)]);
  req.method = method;
  req.url = routePath;
  req.headers = h;
  req.socket = { remoteAddress };
  let status = 0;
  let text = "";
  let responseHeaders = {};
  const res = {
    headersSent: false,
    writeHead(code, hs) { status = code; responseHeaders = hs || {}; this.headersSent = true; },
    end(chunk) { if (chunk !== undefined) text += String(chunk); },
  };
  return Promise.resolve(routes.get(API + routePath.split("?")[0])(req, res)).then(() => {
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON */ }
    return { status, headers: responseHeaders, text, json };
  });
}
const get = (p, opts) => request("GET", p, opts);
const post = (p, body, opts = {}) => request("POST", p, { ...opts, body });

test("routes registered with exact API paths", () => {
  for (const p of ["/health", "/state", "/active", "/restart", "/restart-status", "/clear", "/diag", "/status", "/scan", "/backup", "/backup/pick", "/archive/roots", "/archive/ls", "/archive/open"]) {
    assert.ok(routes.has(API + p), "missing route " + p);
  }
});

test("loopback Host / Origin / Fetch-Metadata checks", async () => {
  for (const hostValue of ["127.0.0.1:59399", "localhost:59399", "[::1]:59399", "LOCALHOST"]) {
    assert.equal(I.isLoopbackHost(hostValue), true, hostValue);
  }
  for (const hostValue of ["", "evil.test", "127.0.0.1.evil.test:59399", "evil.test@localhost", "localhost/path", "127.0.0.2:59399"]) {
    assert.equal(I.isLoopbackHost(hostValue), false, hostValue);
  }
  assert.equal((await get("/health", { headers: { host: "evil.test" } })).status, 403);
  assert.equal((await get("/health", { omitHost: true })).status, 403);
  assert.equal((await get("/health", { headers: { origin: "https://evil.test" } })).status, 403);
  assert.equal((await get("/health", { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await get("/health", { headers: { origin: "http://127.0.0.1:59399", "sec-fetch-site": "same-origin" } })).status, 200);
  assert.equal((await get("/health", { headers: { host: "localhost:59399", origin: "http://localhost:59399" } })).status, 200);
  for (const remoteAddress of ["127.0.0.1", "127.8.9.10", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1"]) {
    assert.equal((await get("/health", { remoteAddress })).status, 200, "loopback socket " + remoteAddress);
  }
  for (const remoteAddress of ["", "192.168.1.20", "10.0.0.2", "::ffff:192.168.1.20", "127.0.0.999", "localhost"]) {
    assert.equal((await get("/health", { remoteAddress })).status, 403, "non-loopback socket " + remoteAddress);
  }
});

test("POST requires application/json and wrong methods are rejected", async () => {
  const plain = await request("POST", "/clear", { rawBody: "{}", headers: { "content-type": "text/plain" } });
  assert.equal(plain.status, 415);
  assert.equal(plain.json.code, "JSON_REQUIRED");
  const form = await request("POST", "/clear", { rawBody: "{}", headers: { "content-type": "application/x-www-form-urlencoded" } });
  assert.equal(form.status, 415);
  assert.equal((await get("/restart")).status, 405);
  assert.equal((await get("/backup/pick")).status, 405);
  assert.equal((await post("/backup", { enabled: true, dir: path.join(TMP, "arbitrary") })).status, 403);
  assert.equal(fs.existsSync(path.join(TMP, "arbitrary")), false, "rejected directory must not be created");
  const health = await get("/health");
  assert.equal(health.headers["x-content-type-options"], "nosniff");
  assert.equal(health.headers["cache-control"], "no-store");
});

test("activity baseline is idle and known, and each dynamic source blocks restart", async () => {
  resetWorld();
  let r = await get("/active");
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.active, false);
  assert.equal(r.json.known, true);

  world.agents = [{ id: "a1", status: "running" }];
  r = await get("/active");
  assert.equal(r.json.active, true, "running agent");
  assert.ok(r.json.kinds.includes("turn"));

  resetWorld();
  world.sessionRows = [{ sessionId: "s1", running: true, agentAvailable: true }];
  r = await get("/active");
  assert.equal(r.json.active, true, "running session summary");

  resetWorld();
  world.sessionRows = [{ sessionId: "s1", running: false, agentAvailable: true }];
  world.sessionStates.s1 = { running: false, queue: [], pendingInput: [{ id: "q" }] };
  assert.equal((await get("/active")).json.active, true, "pending input is active");

  resetWorld();
  world.sessionRows = [{ sessionId: "s1", running: true, agentAvailable: true }];
  world.sessionStates.s1 = { running: false, queue: [], pendingInput: [] };
  assert.equal((await get("/active?sessionId=s1")).json.active, false, "per-session waterfall idle");

  resetWorld();
  world.sessionRows = [{ sessionId: "s1", running: true, agentAvailable: true }];
  world.workspaces = [{ sessionIds: ["s1"] }];
  world.waterfalls.s1 = [{ kind: "schedule", items: [{ id: "t1", label: "定时任务" }] }];
  r = await get("/active?sessionId=s1");
  assert.equal(r.json.active, true, "waterfall activity");
  assert.equal(r.json.items[0].kind, "schedule");

  resetWorld();
  world.workspaces = [{ id: "ws1", sessionIds: ["s1", "s2"] }];
  world.waterfalls.s1 = [];
  world.waterfalls.s2 = [{ kind: "turn", items: [{ id: "t-run", label: "运行中的回合" }] }];
  r = await get("/active?workspaceId=ws1");
  assert.equal(r.json.known, true);
  assert.equal(r.json.active, true, "archive-all checks every workspace session");
  assert.equal(r.json.items[0].sessionId, "s2");
  assert.equal((await get("/active?workspaceId=missing")).json.known, false, "missing workspace is fail-closed");

  resetWorld();
  world.workspaces = [{ sessionIds: ["root-session"] }];
  world.jobs = [{ id: "j1", status: "running", label: "长任务" }];
  r = await get("/active");
  assert.equal(r.json.active, true, "unowned running job");

  resetWorld();
  world.workspaces = [{ sessionIds: ["root-session"] }];
  world.jobsByOwner["root-session"] = [{ id: "j2", status: "stopping" }];
  assert.equal((await get("/active")).json.active, true, "owned stopping job");
});

test("terminal jobs, including killed, do not permanently block restart", async () => {
  resetWorld();
  world.workspaces = [{ sessionIds: ["root-session"] }];
  for (const status of ["completed", "killed", "failed"]) {
    world.jobsByOwner["root-session"] = [{ id: "j-" + status, status }];
    world.jobs = [{ id: "u-" + status, status }];
    const r = await get("/active");
    assert.equal(r.json.known, true);
    assert.equal(r.json.active, false, status + " must be terminal");
  }
});

test("missing or throwing services fail closed (active + known=false)", async () => {
  resetWorld();
  world.jobsError = true;
  let r = await get("/active");
  assert.equal(r.json.known, false);
  assert.equal(r.json.active, true);
  assert.equal((await post("/restart", {})).status, 409);
  assert.equal((await post("/restart", {})).json.code, "ACTIVITY_UNKNOWN");

  resetWorld();
  world.waterfallError = true;
  world.sessionRows = [{ sessionId: "s1", running: true, agentAvailable: true }];
  r = await get("/active");
  assert.equal(r.json.known, false);
  assert.equal(r.json.active, true);

  resetWorld();
  world.sessionRows = [{ sessionId: "s1", running: false, agentAvailable: true }];
  world.sessionStates.s1 = { bad: true };
  r = await get("/active");
  assert.equal(r.json.known, false);
  assert.equal(r.json.active, true);
});

test("archive wrapper forbids stopActivity bypass and only schedules backup on success", async () => {
  resetWorld();
  await registry.archiveSession("session-demo", { stopActivity: true, extra: 1 });
  assert.equal(world.capturedArchive.sessionId, "session-demo");
  assert.equal(world.capturedArchive.options.stopActivity, false);
  assert.equal(world.capturedArchive.options.extra, 1);
  assert.equal(typeof registry.__easy2restartWrapped, "function");
});

test("backup onboarding defaults disabled and directory allow-list blocks arbitrary paths", async () => {
  resetWorld();
  let r = await get("/backup");
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.data.enabled, false);
  assert.equal(r.json.data.needsOnboarding, true);
  const snap = await I.backupSnapshot();
  assert.equal(snap.needsOnboarding, true);
  assert.equal((await post("/backup", { enabled: true, dir: "C:\\Windows\\System32" })).status, 403);
  const picked = path.join(TMP, "picked-backup");
  fs.mkdirSync(picked, { recursive: true });
  I.rememberPickedBackupDir(picked);
  r = await post("/backup", { enabled: true, dir: picked });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.data.enabled, true);
  assert.equal(r.json.data.needsOnboarding, false);
  const cfg = I.readBackupConfig();
  assert.equal(cfg.onboardingDone, true);
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.dir, picked);
  assert.equal((await post("/backup", { enabled: false })).json.data.enabled, false);
  assert.equal((await get("/backup")).json.data.needsOnboarding, false);
});

test("backup engine writes a complete verified copy and ignores traversal folderName", async () => {
  const picked = path.join(TMP, "picked-backup");
  fs.mkdirSync(picked, { recursive: true });
  I.rememberPickedBackupDir(picked);
  assert.equal((await post("/backup", { enabled: true, dir: picked })).status, 200);

  const sessionDir = path.join(TMP, "sessions", "ws-test", "session-s1");
  fs.mkdirSync(sessionDir, { recursive: true });
  const events = [
    { type: "session", id: "s1", title: "测试会话" },
    { type: "message", time: 1700000000000, content: "备份内容" },
  ];
  const compressed = zlib.zstdCompressSync(Buffer.from(events.map((x) => JSON.stringify(x)).join("\n") + "\n"));
  assert.equal(compressed.subarray(0, 4).toString("hex"), "28b52ffd");
  const sessionFile = path.join(sessionDir, "session.v4.jsonl.zstd");
  fs.writeFileSync(sessionFile, compressed);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(sessionFile, old, old);
  fs.mkdirSync(path.join(TMP, "storages"), { recursive: true });
  fs.writeFileSync(path.join(TMP, "storages", "workspace.json"), JSON.stringify({ global: { archivedSessionIds: ["s1"] } }));

  const backupRoot = picked;
  fs.mkdirSync(backupRoot, { recursive: true });
  const outside = path.join(TMP, "outside");
  fs.mkdirSync(path.join(outside, "attachments"), { recursive: true });
  const victim = path.join(outside, "attachments", "victim.txt");
  fs.writeFileSync(victim, "must survive");
  fs.writeFileSync(path.join(backupRoot, "_auto-backup-state.json"), JSON.stringify({
    version: 1, sessions: { s1: { sha: "different", folderName: "../../outside", title: "x", attachments: [] } },
  }));

  const saved = I.backupArchivedSession("s1", "selftest");
  assert.equal(saved.action, "refresh", JSON.stringify(saved));
  assert.ok(I.isSafeBackupFolderName(saved.folderName));
  assert.ok(!saved.folderName.includes(".."));
  assert.equal(fs.readFileSync(victim, "utf8"), "must survive");
  const copied = path.join(backupRoot, saved.folderName, "session.v4.jsonl.zstd");
  assert.deepEqual(fs.readFileSync(copied), compressed, "copied archive must be byte-identical");
  const info = JSON.parse(fs.readFileSync(path.join(backupRoot, saved.folderName, "session-info.json"), "utf8"));
  assert.equal(info.archivedSessionId, "s1");
  assert.equal(I.backupArchivedSession("s1", "selftest").action, "skip", "unchanged archive is skipped");
});

test("path and backup filename guards", () => {
  for (const good of ["normal", "a b", "会话-2026"]) assert.equal(I.isSafeBackupFolderName(good), true, good);
  for (const bad of ["", ".", "..", "../outside", "a/b", "a\\b", "x\0y"]) assert.equal(I.isSafeBackupFolderName(bad), false, JSON.stringify(bad));
  const root = path.resolve(TMP, "root");
  assert.equal(I.isPathInside(root, path.join(root, "child")), true);
  assert.equal(I.isPathInside(root, path.join(root, "..", "escape")), false);
  const outside = path.join(TMP, "outside");
  assert.equal(I.isPathInside(root, outside), false);
});

test("restart endpoint refuses active DSH before scheduling", async () => {
  resetWorld();
  I.clearPending();
  let calls = 0;
  I.setRestartSchedulerForTest(async () => { calls++; return { ok: true, helperState: "running" }; });
  world.agents = [{ id: "a1", status: "running" }];
  const active = await post("/restart", {});
  assert.equal(active.status, 409);
  assert.equal(active.json.code, "DSH_ACTIVE");
  assert.equal(active.json.activity.active, true);
  assert.equal(calls, 0);
  assert.equal(I.readPending(), null);

  resetWorld();
  world.jobsError = true;
  const unknown = await post("/restart", {});
  assert.equal(unknown.status, 409);
  assert.equal(unknown.json.code, "ACTIVITY_UNKNOWN");
  assert.equal(calls, 0);
  assert.equal(I.readPending(), null);
});

test("restart scheduler failure is reported, clears pending and resets single-flight", async () => {
  resetWorld();
  I.clearPending();
  let calls = 0;
  I.setRestartSchedulerForTest(async (mainPid) => {
    calls++;
    I.writeRestartStatus({ state: "failed", phase: "launching", message: "simulated helper failure", mainPid, forced: false });
    return { ok: false, detail: "simulated helper failure" };
  });
  const r = await post("/restart", {});
  assert.equal(r.status, 503);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.code, "RESTART_SCHEDULE_FAILED");
  assert.equal(calls, 1);
  assert.equal(I.readPending(), null, "failed schedule must clear pending");
  const st = await get("/restart-status");
  assert.equal(st.status, 200);
  assert.equal(st.json.currentMainPid, process.ppid);
  assert.equal(st.json.data.state, "failed");
  assert.equal(st.json.data.mainPid, process.ppid);
});

test("restart accepts once while idle, blocks replay in-flight, and exposes helper status", async () => {
  resetWorld();
  I.clearPending();
  let calls = 0;
  I.setRestartSchedulerForTest(async (mainPid) => {
    calls++;
    I.writeRestartStatus({ state: "running", phase: "graceful", message: "simulated-helper", mainPid, forced: false });
    return { ok: true, helperState: "running" };
  });
  const accepted = await post("/restart", {});
  assert.equal(accepted.status, 200);
  assert.equal(accepted.json.ok, true);
  assert.equal(accepted.json.scheduled, true);
  assert.equal(accepted.json.mainPid, process.ppid);
  assert.equal(calls, 1);
  assert.ok(I.readPending(), "accepted restart keeps its pending marker");

  const again = await post("/restart", {});
  assert.equal(again.status, 409);
  assert.equal(again.json.code, "RESTART_IN_FLIGHT");
  assert.equal(calls, 1, "duplicate request must not start a second helper");

  I.writeRestartStatus({ state: "running", phase: "graceful", message: "exit-requested", mainPid: process.ppid, forced: false });
  const st = await get("/restart-status");
  assert.equal(st.json.data.state, "running");
  assert.equal(st.json.data.phase, "graceful");
  I.setRestartSchedulerForTest();
  I.clearPending();
});

test("macOS scheduling uses launchd rather than becoming a descendant of DSH", () => {
  const source = fs.readFileSync(path.join(ROOT, "lib", "index.js"), "utf8");
  const schedule = source.slice(source.indexOf("async function scheduleRestart"), source.indexOf("/** 后台任务是否"));
  assert.match(schedule, /\/bin\/launchctl/);
  assert.match(schedule, /"submit"/);
  assert.doesNotMatch(schedule, /spawn\("\/bin\/sh"/);
  assert.match(source, /"killed"/);
});

test("client bundle registers compatible slots, onboarding, archive interception and double-click flow", () => {
  const src = fs.readFileSync(path.join(ROOT, "lib", "client.js"), "utf8");
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.match(src, /exports\.inject = \["slots", "locale", "uiWorkspace"\]/);
  assert.match(src, /ctx\.inject\(\["sidebarRightTabs"\]/);
  assert.match(src, /sidebar\.footer\.action/);
  assert.match(src, /shell\.overlay/);
  assert.match(src, /sidebar\.right\.pane\.tab/);
  assert.match(src, /restart-status/);
  assert.match(src, /RESTART_HELPER_FAILED/);
  assert.match(src, /needsOnboarding/);
  assert.doesNotMatch(codeOnly, /stopActivity\s*:\s*true/);
  assert.match(src, /onDoubleClick/);
  assert.match(src, /setRestarting/);
  assert.match(src, /function easy2restartArchive\(/);
  assert.match(src, /function easy2restartArchiveAll\(/);
  assert.match(src, /archive guards/);

  let registered = null;
  const oldWindow = globalThis.window;
  globalThis.window = {
    __ModuleLoader__: { load(def) { registered = def; } },
    setTimeout: () => 0,
    clearTimeout: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
  };
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true }) });
  try {
    const code = fs.readFileSync(path.join(ROOT, "lib", "client.js"), "utf8");
    new Function("window", code)(globalThis.window);
    assert.ok(registered && registered.id === "dsh-easy2restart");
    const reactStub = {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useState: (v) => [v, () => {}], useEffect: () => {}, useRef: (v) => ({ current: v }),
      useCallback: (f) => f, useMemo: (f) => f(),
    };
    const exp = registered.factory((name) => { assert.equal(name, "react"); return reactStub; });
    assert.equal(exp.name, "dsh-easy2restart");
    assert.deepEqual(exp.inject, ["slots", "locale", "uiWorkspace"]);
    const injected = {};
    const uiWorkspace = { archiveSession: async () => ({ ok: true }), archiveAllSessions: async () => [] };
    const ctx = {
      slots: {
        inject(name, cb) { injected[name] = cb(); },
        register(meta) { return { meta }; },
      },
      locale: { register() { return () => {}; }, bind() { return (k) => k; } },
      effect(fn) { return fn(); },
      inject(names, cb) {
        const sc = { effect(fn) { return fn(); }, sidebarRightTabs: { register(meta) { (injected.sidebarTypes ||= []).push(meta); return () => {}; } } };
        return cb(sc);
      },
      uiWorkspace,
    };
    exp.apply(ctx);
    assert.equal(typeof uiWorkspace.archiveSession, "function");
    assert.equal(typeof uiWorkspace.__safeArchiveWrapped, "object");
    assert.equal(typeof uiWorkspace.archiveAllSessions, "function");
    assert.notEqual(uiWorkspace.archiveSession, uiWorkspace.__safeArchiveWrapped.originalSingle);
    assert.ok(Array.isArray(injected.sidebarTypes) && injected.sidebarTypes.length === 2);
    assert.ok(injected["sidebar.footer.action"]);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldWindow === undefined) delete globalThis.window; else globalThis.window = oldWindow;
  }
});

// Run serially because the HTTP routes and config are process-global.
for (const t of pendingTests) {
  try {
    await t.fn();
    passed++;
    console.log("  ok   " + t.name);
  } catch (e) {
    failed++;
    console.error("  FAIL " + t.name);
    console.error(e && e.stack ? e.stack : e);
  }
}
for (const dispose of disposers.reverse()) { try { dispose(); } catch {} }
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
console.log(`\nSUMMARY passed=${passed} failed=${failed} total=${passed + failed}`);
process.exit(failed ? 1 : 0);
