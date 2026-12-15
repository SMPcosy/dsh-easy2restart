/**
 * 跨平台纯函数单测：默认备份目录、文件管理器命令、Windows 选目录脚本、macOS 重启脚本。
 * 不启动 DSH、不弹对话框、不执行真实重启。用临时 DSH_HOME 隔离模块加载副作用。
 *
 * 用法：node --test test/platform.unit.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-easy2restart-unit-"));
process.env.DSH_HOME = TMP;
process.on("exit", () => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

const host = await import(pathToFileURL(path.join(PLUGIN, "lib/index.js")).href);
const I = host.__internals;

test("默认备份目录：macOS 使用 ~/DSH 归档备份", () => {
  assert.equal(I.defaultBackupDirFor("darwin", "/Users/Alice"), "/Users/Alice/DSH 归档备份");
});

test("默认备份目录：Windows 没有旧 F: 目录时使用主目录", () => {
  assert.equal(
    I.defaultBackupDirFor("win32", "C:\\Users\\Alice", () => false),
    "C:\\Users\\Alice\\DSH 归档备份",
  );
});

test("默认备份目录：Windows 存在旧 F: 目录时继续沿用", () => {
  assert.equal(
    I.defaultBackupDirFor("win32", "C:\\Users\\Alice", () => true),
    "F:\\AI\\会话归档备份\\DSH",
  );
});

test("默认备份目录：旧路径检查抛错时安全回退", () => {
  assert.equal(
    I.defaultBackupDirFor("win32", "C:\\Users\\Alice", () => {
      throw new Error("boom");
    }),
    "C:\\Users\\Alice\\DSH 归档备份",
  );
});

test("buildOpenPathCommand：macOS 目录用 open，文件用 open -R", () => {
  assert.deepEqual(I.buildOpenPathCommand("/Users/a/My Dir", true, "darwin"), {
    command: "open",
    args: ["/Users/a/My Dir"],
  });
  assert.deepEqual(I.buildOpenPathCommand("/Users/a/My Dir/a b.txt", false, "darwin"), {
    command: "open",
    args: ["-R", "/Users/a/My Dir/a b.txt"],
  });
});

test("buildOpenPathCommand：Windows 保持 explorer.exe 与 /select,", () => {
  assert.deepEqual(I.buildOpenPathCommand("C:\\备份\\会话", true, "win32"), {
    command: "explorer.exe",
    args: ["C:\\备份\\会话"],
  });
  assert.deepEqual(I.buildOpenPathCommand("C:\\备份\\会话\\a b.jsonl", false, "win32"), {
    command: "explorer.exe",
    args: ["/select,", "C:\\备份\\会话\\a b.jsonl"],
  });
});

test("buildOpenPathCommand：Linux 文件退回到所在目录的 xdg-open", () => {
  assert.deepEqual(I.buildOpenPathCommand("/tmp/a/file.txt", false, "linux"), {
    command: "xdg-open",
    args: ["/tmp/a"],
  });
});

test("buildWindowsPickFolderScript：单引号转义 + UTF-8 输出 + 初始目录", () => {
  const script = I.buildWindowsPickFolderScript("C:\\Users\\O'Brien\\备份");
  assert.match(script, /Console\]::OutputEncoding/);
  assert.match(script, /FolderBrowserDialog/);
  assert.match(script, /C:\\Users\\O''Brien\\备份/g);
  assert.doesNotMatch(script, /O'Brien/);
});

test("buildMacPickFolderScript：choose folder 原生对话框", () => {
  const script = I.buildMacPickFolderScript();
  assert.match(script, /choose folder with prompt/);
  assert.match(script, /POSIX path of chosen/);
});

test("buildMacRestartScript：分离式重启助手、mainPid 与单引号路径", () => {
  const app = "/Applications/Bob's DSH.app";
  const script = I.buildMacRestartScript(12345, app);
  assert.match(script, /^#!\/bin\/sh/);
  assert.match(script, /exec \/bin\/sh '/);
  assert.ok(script.includes("restart-macos.sh"));
  assert.ok(script.includes("'/Applications/Bob'\\''s DSH.app'"));
  assert.ok(script.includes(" 12345 "));
  const helper = fs.readFileSync(path.join(PLUGIN, "restart", "restart-macos.sh"), "utf8");
  assert.match(helper, /osascript/);
  assert.match(helper, /display alert/);
  assert.match(helper, /kill -KILL/);
  assert.match(helper, /open -na/);
  assert.doesNotMatch(helper, /pgrep/);
});

test("buildMacRestartScript：/bin/sh -n 语法检查", { skip: process.platform === "win32" }, () => {
  const file = path.join(TMP, "restart helper.sh");
  fs.writeFileSync(file, I.buildMacRestartScript(12345, "/Applications/DeepSeek Harness.app"));
  execFileSync("/bin/sh", ["-n", file]);
});

test("macAppBundleFromExecutable：从可执行文件向上找到 .app 包", () => {
  const app = path.join(TMP, "DeepSeek Harness.app");
  const exe = path.join(app, "Contents", "MacOS", "DeepSeek Harness");
  assert.equal(I.macAppBundleFromExecutable(exe), app);
  assert.equal(I.macAppBundleFromExecutable(path.join(TMP, "not-an-app", "bin")), "");
});
