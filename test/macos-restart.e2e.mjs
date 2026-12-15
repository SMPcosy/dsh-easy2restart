// macOS 重启 helper 的端到端验证（只在 macOS 手动运行）：
// 假的 main → 假的 host（import 本仓库的 lib/index.js 后调 scheduleRestart）
// → detached /bin/sh helper。helper 应杀掉整棵假树（除自己），并 open -a 假 .app。
//
// 用法：node test/macos-restart.e2e.mjs
// 不会碰真实 DSH 进程：pid 都来自本脚本创建的临时假树。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") {
  console.log("SKIP: macOS-only E2E");
  process.exit(0);
}

const PLUGIN_INDEX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "lib", "index.js");
const NODE = process.execPath;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-easy2restart-mac-restart-"));
const mockApp = path.join(root, "Mock DSH.app");
const mockMacOS = path.join(mockApp, "Contents", "MacOS");
const mockExe = path.join(mockMacOS, "MockHarness");
const marker = path.join(root, "mock-app-launched.txt");
const hostScript = path.join(root, "fake-host.mjs");
const mainScript = path.join(root, "fake-main.sh");
const hostStart = path.join(root, "host-start.json");
const hostCalled = path.join(root, "host-called.json");

fs.mkdirSync(mockMacOS, { recursive: true });
fs.writeFileSync(
  path.join(mockApp, "Contents", "Info.plist"),
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    "  <key>CFBundleExecutable</key><string>MockHarness</string>",
    "  <key>CFBundleIdentifier</key><string>local.dsh-easy2restart.mock</string>",
    "  <key>CFBundleName</key><string>Mock DSH</string>",
    "  <key>CFBundlePackageType</key><string>APPL</string>",
    "  <key>CFBundleVersion</key><string>1</string>",
    "  <key>CFBundleShortVersionString</key><string>1.0</string>",
    "  <key>LSUIElement</key><true/>",
    "</dict></plist>",
  ].join("\n"),
);
fs.writeFileSync(
  mockExe,
  ["#!/bin/sh", `printf '%s\\n' launched >> ${JSON.stringify(marker)}`, "exit 0", ""].join("\n"),
);
fs.chmodSync(mockExe, 0o755);

fs.writeFileSync(
  hostScript,
  [
    'import fs from "node:fs"',
    'import path from "node:path"',
    'import { pathToFileURL } from "node:url"',
    "const out = process.env.TEST_OUT",
    'process.env.DSH_HOME = out',
    'fs.writeFileSync(path.join(out, "host-start.json"), JSON.stringify({ hostPid: process.pid, hostPpid: process.ppid }))',
    `const plugin = await import(pathToFileURL(${JSON.stringify(PLUGIN_INDEX)}).href)`,
    "setTimeout(() => {",
    "  const ok = plugin.__internals.scheduleRestart(process.ppid, process.env.MOCK_EXE)",
    '  fs.writeFileSync(path.join(out, "host-called.json"), JSON.stringify({ hostPid: process.pid, scheduled: ok }))',
    "}, 800)",
    "setInterval(() => {}, 1000)",
    "",
  ].join("\n"),
);

fs.writeFileSync(
  mainScript,
  [
    "#!/bin/sh",
    `${JSON.stringify(NODE)} ${JSON.stringify(hostScript)} &`,
    `echo $! > ${JSON.stringify(path.join(root, "host.pid"))}`,
    "sleep 600 &",
    `echo $! > ${JSON.stringify(path.join(root, "sleep.pid"))}`,
    "wait",
    "",
  ].join("\n"),
);

const pids = [];
let fakeMain = null;

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function waitFor(file, timeoutMs) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (fs.existsSync(file)) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - t0 > timeoutMs) {
        clearInterval(timer);
        reject(new Error("timeout waiting for " + file));
      }
    }, 100);
  });
}

try {
  fakeMain = spawn("/bin/sh", [mainScript], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, TEST_OUT: root, MOCK_EXE: mockExe },
  });
  fakeMain.unref();
  console.log("fake main pid:", fakeMain.pid);

  await waitFor(hostStart, 10000);
  await waitFor(hostCalled, 10000);
  const hostPid = Number(fs.readFileSync(path.join(root, "host.pid"), "utf8").trim());
  const sleepPid = Number(fs.readFileSync(path.join(root, "sleep.pid"), "utf8").trim());
  pids.push(fakeMain.pid, hostPid, sleepPid);
  console.log("fake tree pids:", pids.join(", "));
  console.log("host called:", fs.readFileSync(hostCalled, "utf8"));
  try {
    console.log(
      "ps at hostCalled:",
      execFileSync("/bin/ps", ["-p", `${fakeMain.pid},${hostPid},${sleepPid}`, "-o", "pid=,ppid=,comm="], {
        encoding: "utf8",
      }),
    );
  } catch (e) {
    console.log("debug inspection failed:", e.status, e.stderr);
  }

  await waitFor(marker, 20000);
  console.log("marker written by relaunched mock app:", fs.readFileSync(marker, "utf8").trim());
  await new Promise((resolve) => setTimeout(resolve, 500));

  let bad = false;
  for (const pid of pids) {
    const a = alive(pid);
    let state = "";
    try {
      state = execFileSync("/bin/ps", ["-p", String(pid), "-o", "state="], { encoding: "utf8" }).trim();
    } catch {
      /* already gone */
    }
    console.log("pid", pid, "alive?", a, "state=", state);
    if (a) bad = true;
  }
  const markerCount = fs.readFileSync(marker, "utf8").trim().split("\n").length;
  console.log("marker count:", markerCount);
  if (bad) throw new Error("one or more fake-tree processes survived");
  if (markerCount < 1) throw new Error("mock app was not relaunched");
  console.log("MAC RESTART E2E PASS");
} finally {
  for (const pid of pids) {
    if (alive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* ignore */
      }
    }
  }
  if (fakeMain && alive(fakeMain.pid)) {
    try {
      process.kill(-fakeMain.pid, "SIGKILL");
    } catch {
      /* ignore */
    }
  }
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
