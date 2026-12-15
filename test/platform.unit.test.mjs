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
import { execFileSync, spawnSync } from "node:child_process";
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
const SH = [
  process.env.EASY2RESTART_SH,
  ...(process.platform === "win32"
    ? ["C:\\Program Files\\Git\\usr\\bin\\sh.exe", "C:\\Program Files\\Git\\bin\\bash.exe"]
    : ["/bin/sh"]),
].filter(Boolean).find((file) => fs.existsSync(file));
const AWK = [
  process.env.EASY2RESTART_AWK,
  ...(process.platform === "win32"
    ? SH
      ? [path.join(path.dirname(SH), "awk.exe")]
      : []
    : ["awk"]),
].filter(Boolean).find((file) => file === "awk" || fs.existsSync(file));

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
  assert.match(helper, /ps -axww -o pid=,ppid=,lstart=,stat=,comm=/);
  assert.doesNotMatch(helper, /lstart=,comm=,stat=/);
  assert.match(helper, /trap 'cleanup_temp; cleanup_launchctl_job' 0/);
  assert.match(helper, /com\.deepseek\.dsh-easy2restart\.\*/);
});

test("buildMacRestartScript：/bin/sh -n 语法检查", { skip: process.platform === "win32" }, () => {
  const file = path.join(TMP, "restart helper.sh");
  fs.writeFileSync(file, I.buildMacRestartScript(12345, "/Applications/DeepSeek Harness.app"));
  execFileSync("/bin/sh", ["-n", file]);
});

test("macOS helper：快照 awk 按 stat-before-comm 解析并保留含空格路径", { skip: !AWK }, () => {
  const helper = fs.readFileSync(path.join(PLUGIN, "restart", "restart-macos.sh"), "utf8");
  const match = helper.match(/LC_ALL=C awk '\r?\n([\s\S]*?)\r?\n    ' "\$ts_raw" > "\$ts_out"/);
  assert.ok(match, "take_snapshot awk block found");
  const prog = path.join(TMP, "snapshot.awk");
  const raw = path.join(TMP, "ps.raw");
  fs.writeFileSync(prog, match[1]);
  fs.writeFileSync(
    raw,
    [
      "33517     1 Wed Dec 16 06:04:31 2026     S    /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness",
      "  101     1 Mon Dec 15 10:11:12 2025 R+ /sbin/launchd",
      "not-a-pid ignored",
      "",
    ].join("\n"),
  );
  const out = spawnSync(AWK, ["-f", prog, raw], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(out.stdout.split(/\r?\n/).filter(Boolean), [
    "33517\t1\tWed Dec 16 06:04:31 2026\t/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness\tS",
    "101\t1\tMon Dec 15 10:11:12 2025\t/sbin/launchd\tR+",
  ]);
});

test("macOS helper：退出 trap 只卸载自身 launchctl 作业，成功与失败路径均生效", { skip: !SH }, () => {
  const helper = fs.readFileSync(path.join(PLUGIN, "restart", "restart-macos.sh"), "utf8");
  const cleanupTemp = helper.match(/cleanup_temp\(\) \{[\s\S]*?\n\}/)?.[0];
  const cleanupJob = helper.match(/cleanup_launchctl_job\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(cleanupTemp && cleanupJob, "cleanup functions found");
  const script = [
    "#!/bin/sh",
    "fake_launchctl() {",
    "  if [ \"$1\" = \"list\" ]; then",
    "    printf '%s\\n' '111 0 com.deepseek.dsh-easy2restart.other.1' '123 0 com.deepseek.dsh-easy2restart.999.1' '333 0 com.apple.foreign' '444 0 com.deepseek.dsh-easy2restart.444.1'",
    "    return 0",
    "  fi",
    "  if [ \"$1\" = \"remove\" ]; then printf '%s\\n' \"$2\" >> \"$CALLS_LOG\"; return 0; fi",
    "  return 0",
    "}",
    cleanupTemp.replaceAll("/bin/launchctl", "fake_launchctl"),
    cleanupJob.replaceAll("/bin/launchctl", "fake_launchctl"),
    "trap 'cleanup_temp; cleanup_launchctl_job' 0",
    "exit \"${EXIT_CODE:-0}\"",
    "",
  ].join("\n");
  const driver = path.join(TMP, "cleanup-driver.sh");
  fs.writeFileSync(driver, script);
  const cases = [
    ["成功退出，删除自身前缀作业", 123, 0, ["com.deepseek.dsh-easy2restart.999.1"]],
    ["失败退出，仍删除自身前缀作业", 444, 1, ["com.deepseek.dsh-easy2restart.444.1"]],
    ["不删除非同前缀作业", 333, 0, []],
    ["直接调用无匹配 PID 时为 no-op", 555, 0, []],
  ];
  for (const [index, [label, pid, code, expected]] of cases.entries()) {
    const tmpDir = path.join(TMP, `cleanup-${index}`).replaceAll("\\", "/");
    const log = path.join(TMP, `cleanup-${index}.log`).replaceAll("\\", "/");
    fs.mkdirSync(tmpDir, { recursive: true });
    const env = {
      ...process.env,
      PATH: `${path.dirname(SH)}${path.delimiter}${process.env.PATH ?? ""}`,
      HELPER_PID: String(pid),
      CALLS_LOG: log,
      TMP_DIR: tmpDir,
      EXIT_CODE: String(code),
    };
    const out = spawnSync(SH, [driver], { encoding: "utf8", env });
    assert.equal(out.status, code, `${label}: ${out.stderr}`);
    assert.equal(fs.existsSync(tmpDir), false, `${label}: temp cleaned`);
    const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean) : [];
    assert.deepEqual(calls, expected, label);
  }
});

test("macAppBundleFromExecutable：从可执行文件向上找到 .app 包", () => {
  const app = path.join(TMP, "DeepSeek Harness.app");
  const exe = path.join(app, "Contents", "MacOS", "DeepSeek Harness");
  assert.equal(I.macAppBundleFromExecutable(exe), app);
  assert.equal(I.macAppBundleFromExecutable(path.join(TMP, "not-an-app", "bin")), "");
});
