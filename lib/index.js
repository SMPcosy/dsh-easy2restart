/**
 * dsh-easy2restart — 宿主半侧（Cordis 插件）
 * ==================================================================
 * 由两个插件合并而来（0.2.0）：
 *   - dsh-plugin-easy2restart（重启 DSH）
 *   - dsh-plugin-safe-archive（安全归档确认 + 归档即备份 + 右侧栏「已归档会话」）
 *
 * 职责：
 *  A. 重启（原 easy2restart）
 *     Windows：由临时计划任务拉起脱离 DSH 进程树的 PowerShell helper；
 *     强杀 DSH 进程树后重新启动 DeepSeek Harness.exe。
 *     macOS：由 launchctl 拉起独立 /bin/sh helper；先请求正常退出，
 *     等主进程退出后用 `open -a` 重新打开 .app 包。
 *     关键约束：宿主插件运行在 Electron 的 Node worker 进程里，process.ppid 是
 *     Electron 主进程；重启任务必须脱离 DSH 进程树，否则会被自己杀掉。
 *
 *  B. 安全归档（原 safe-archive）
 *     包装 ctx.workspaceRegistry.archiveSession()：任意来源的归档成功后延迟 3 秒
 *     （等 stopActivity 的后台收尾落盘）执行一次备份，并把「已归档但还没备份」的
 *     会话在插件启动时补扫一次。备份落点为：
 *       <备份根目录>/<会话名>-<归档日期-时间>/
 *     状态文件复用：_auto-backup-state.json（按 会话ID + SHA256 去重）。
 *
 *  C. 右侧栏「已归档会话」浏览（原 safe-archive）
 *     数据源固定为 <DSH_HOME>/sessions（归档会话文件真实位置），
 *     明确不连接备份目录（备份路径只作为界面提示，路径守卫会拒绝访问它）。
 *
 * HTTP 路由（统一前缀 /api/dsh-easy2restart）：
 *   GET  /health                探针
 *   GET  /state                 重启待办标记（客户端重启后读取）
 *   GET  /active                是否有 Agent 会话在运行
 *   POST /restart               { sessionId, text } 记录标记并触发重启
 *   POST /clear                 清除重启标记
 *   GET  /status                备份状态（已备份会话数）
 *   POST /scan                  手动补扫「已归档未备份」会话
 *   POST /diag                  客户端诊断回写
 *   GET  /archive/roots         归档会话清单 + 数据源路径
 *   GET  /archive/ls?path=      列举会话目录某一层
 *   POST /archive/open          { path } 在系统文件管理器中打开/定位
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFile, spawn } from "node:child_process";

export const name = "dsh-easy2restart";
export const inject = ["webServer"];

const NS = "dsh-easy2restart";
const API_PREFIX = "/api/dsh-easy2restart";

const DSH = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const STORAGE_DIR = path.join(DSH, "storages", NS);
const BOOT_FILE = path.join(STORAGE_DIR, "host-boot.log");
const DIAG_FILE = path.join(STORAGE_DIR, "diag.log");
const RESTART_STATUS_FILE = path.join(STORAGE_DIR, "restart-status.json");
const RESTART_LOG_FILE = path.join(STORAGE_DIR, "restart.log");
const PICKED_DIRS_FILE = path.join(STORAGE_DIR, "picked-backup-dirs.json");

/** 备份相关常量（与旧 watcher / safe-archive 兼容） */
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const SETTLE_MS = 3000;
const LOG_FILE = path.join(DSH, "archive-backup", "auto-backup.log");

/**
 * 备份根目录：默认值保持老机器行为不变；可在右侧栏「已归档会话」页里改，
 * 也可以用环境变量覆盖（优先级 env > config.json > 默认）。
 *   DSH_EASY2RESTART_BACKUP_DIR=/path/to/backup   指定目录
 *   DSH_EASY2RESTART_BACKUP=off              关闭自动备份
 */
const LEGACY_WIN_BACKUP_DIR = "F:\\AI\\会话归档备份\\DSH";

/**
 * 默认备份目录（跨平台）：
 *   - Windows 老机器如果原来的 F:\AI\会话归档备份\DSH 仍存在，就继续沿用；
 *   - 其它情况（包括所有 macOS / Linux）都放在用户主目录的「DSH 归档备份」。
 * 之前把 Windows 字面量直接交给非 Windows 的 path 处理，会把 "F:\..." 当成
 * 文件名在当前目录建出一个字面量目录，这里统一走平台感知的纯函数。
 */
function defaultBackupDirFor(
  platform = process.platform,
  homeDir = os.homedir(),
  legacyExists = () => fs.existsSync(LEGACY_WIN_BACKUP_DIR),
) {
  if (platform === "win32") {
    try {
      if (legacyExists()) return LEGACY_WIN_BACKUP_DIR;
    } catch {
      /* 老路径检查失败时退回主目录 */
    }
    return path.win32.join(homeDir, "DSH 归档备份");
  }
  return path.posix.join(homeDir, "DSH 归档备份");
}
const DEFAULT_BACKUP_DIR = defaultBackupDirFor();
const CONFIG_FILE = path.join(STORAGE_DIR, "config.json");
const ENV_BACKUP = process.env.DSH_EASY2RESTART_BACKUP;
const ENV_BACKUP_DIR = process.env.DSH_EASY2RESTART_BACKUP_DIR;
const BACKUP_OFF_WORDS = new Set(["off", "0", "false", "no", "disable", "disabled", "none"]);

// ---------------- 诊断 ----------------
/** 宿主加载诊断：每次启动模块加载/apply 都记一行，便于确认插件是否被 DSH 加载。 */
function bootMark(stage) {
  try {
    fs.mkdirSync(path.dirname(BOOT_FILE), { recursive: true });
    fs.appendFileSync(BOOT_FILE, `${new Date().toISOString()} pid=${process.pid} ${stage}\n`, "utf8");
  } catch {
    /* 诊断失败不阻塞插件 */
  }
}
bootMark("module-imported");

/** 客户端/调度诊断回写：写入 storages/<NS>/diag.log。 */
function diagWrite(msg) {
  try {
    fs.mkdirSync(path.dirname(DIAG_FILE), { recursive: true });
    fs.appendFileSync(DIAG_FILE, `${new Date().toISOString()} ${msg}\n`, "utf8");
  } catch {
    /* 忽略 */
  }
}

// ---------------- 基础工具 ----------------
const pad = (n) => String(n).padStart(2, "0");
const fmt = (d = new Date()) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const stamp = (d = new Date()) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");

function log(msg) {
  const line = `[${fmt()}] [${NS}] ${msg}`;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, line + "\n", "utf8");
  } catch {
    /* 忽略 */
  }
  try {
    const s = backupSetting();
    if (s.enabled) fs.appendFileSync(path.join(s.dir, "_auto-backup.log"), line + "\n", "utf8");
  } catch {
    /* 备份目录不可写时只留在本地日志 */
  }
}
function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}
/** 目标必须缺失或为普通文件；拒绝符号链接/目录等预置物。 */
function assertPlainFileOrMissing(file) {
  let st = null;
  try { st = fs.lstatSync(file); } catch (e) { if (e && e.code !== "ENOENT") throw e; }
  if (st && (st.isSymbolicLink() || !st.isFile())) {
    const err = new Error("拒绝写入符号链接或非普通文件: " + file);
    err.code = "UNSAFE_TARGET";
    throw err;
  }
}
function atomicWrite(file, data) {
  ensureDir(path.dirname(file));
  assertPlainFileOrMissing(file);
  // 随机且独占创建临时文件（wx / O_EXCL），不会跟随别人预置的同名链接或覆盖其内容。
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}-${crypto.randomBytes(10).toString("hex")}`);
  let fd;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, data);
    try { fs.fsyncSync(fd); } catch { /* 某些文件系统不支持 fsync 不影响写入 */ }
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** 规范化后判断 candidate 是否位于 root 内部（含 root 本身），不跨越盘符/父目录。 */
function isPathInside(root, candidate) {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

/** 已存在路径的真实位置守卫：符号链接/junction 指向根外时也拒绝。 */
function realPathInside(root, candidate) {
  const rootReal = fs.realpathSync.native(path.resolve(root));
  const candidateReal = fs.realpathSync.native(candidate);
  if (!isPathInside(rootReal, candidateReal)) {
    const err = new Error("路径经链接解析后越出允许目录");
    err.code = "OUT_OF_SCOPE";
    throw err;
  }
  return { rootReal, candidateReal };
}

/** 在已验证的真实根目录内创建/复用普通子目录；拒绝链接与其它文件类型。 */
function ensureBackupSubdir(rootReal, name) {
  const candidate = path.join(rootReal, name);
  let st = null;
  try { st = fs.lstatSync(candidate); } catch (e) { if (e && e.code !== "ENOENT") throw e; }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      const err = new Error("备份子目录不是普通目录: " + name);
      err.code = "UNSAFE_TARGET";
      throw err;
    }
  } else {
    fs.mkdirSync(candidate);
  }
  return realPathInside(rootReal, candidate).candidateReal;
}

function sameFsPath(a, b) {
  const norm = (v) => {
    let s = path.resolve(String(v || ""));
    if (process.platform === "win32") s = s.toLowerCase();
    return s;
  };
  return norm(a) === norm(b);
}

/** 原生目录选择器返回过的路径才允许写入备份配置；避免 HTTP 请求任意指定磁盘目录。 */
function readPickedBackupDirs() {
  const j = readJson(PICKED_DIRS_FILE);
  return j && Array.isArray(j.dirs) ? j.dirs.filter((x) => typeof x === "string" && path.isAbsolute(x)) : [];
}

function rememberPickedBackupDir(dir) {
  const resolved = path.resolve(String(dir || ""));
  if (!resolved) return;
  const dirs = readPickedBackupDirs().filter((x) => !sameFsPath(x, resolved));
  dirs.push(resolved);
  atomicWrite(PICKED_DIRS_FILE, JSON.stringify({ version: 1, dirs: dirs.slice(-20) }, null, 2));
}

function isBackupDirChangeAllowed(dir, setting = backupSetting()) {
  const resolved = path.resolve(String(dir || ""));
  if (sameFsPath(resolved, setting.defaultDir)) return true;
  if (setting.configDir && sameFsPath(resolved, setting.configDir)) return true;
  if (setting.source === "env" && sameFsPath(resolved, setting.dir)) return true;
  return readPickedBackupDirs().some((x) => sameFsPath(x, resolved));
}

// ================= 备份设置（env > config.json > 默认） =================
/**
 * 读取 config.json 里的 backup 段。
 *
 * 新安装或旧版未完成引导时，`onboardingDone` 为 false，自动备份默认关闭，
 * 直到用户在弹窗里明确选择「开启」或「关闭」。这样安装插件本身不会在后台
 * 偷偷开始拿用户磁盘写副本。
 */
function readBackupConfig() {
  const j = readJson(CONFIG_FILE);
  const b = j && typeof j === "object" ? j.backup : null;
  const present = Boolean(b && typeof b === "object");
  const dir = present && typeof b.dir === "string" ? b.dir.trim() : "";
  const enabled = present && b.enabled === true;
  const onboardingDone = present && b.onboardingDone === true;
  return { enabled, dir, present, onboardingDone, configPath: CONFIG_FILE };
}

/** 写回 config.json（保留其它字段，只改 backup 段） */
function writeBackupConfig(patch) {
  const current = readJson(CONFIG_FILE);
  const base = current && typeof current === "object" ? current : {};
  const prev = base.backup && typeof base.backup === "object" ? base.backup : {};
  const next = { ...prev };
  if (patch && typeof patch.enabled === "boolean") next.enabled = patch.enabled;
  if (patch && typeof patch.dir === "string") next.dir = patch.dir;
  if (patch && typeof patch.onboardingDone === "boolean") next.onboardingDone = patch.onboardingDone;
  next.updatedAt = new Date().toISOString();
  const merged = { ...base, version: base.version || 1, backup: next };
  atomicWrite(CONFIG_FILE, JSON.stringify(merged, null, 2));
  return merged;
}

/** 生效的备份设置：环境变量优先，其次配置文件，最后内置默认 */
function backupSetting() {
  const cfg = readBackupConfig();
  const envFlag = typeof ENV_BACKUP === "string" ? ENV_BACKUP.trim() : "";
  const envDir = typeof ENV_BACKUP_DIR === "string" ? ENV_BACKUP_DIR.trim() : "";
  if (envFlag) {
    return {
      enabled: !BACKUP_OFF_WORDS.has(envFlag.toLowerCase()),
      dir: cfg.dir || DEFAULT_BACKUP_DIR,
      source: "env",
      envKey: "DSH_EASY2RESTART_BACKUP",
      configPath: cfg.configPath,
      configDir: cfg.dir,
      configEnabled: cfg.enabled,
      configOnboardingDone: cfg.onboardingDone,
      onboardingDone: true,
      needsOnboarding: false,
      defaultDir: DEFAULT_BACKUP_DIR,
    };
  }
  if (envDir) {
    return {
      enabled: true,
      dir: path.resolve(envDir),
      source: "env",
      envKey: "DSH_EASY2RESTART_BACKUP_DIR",
      configPath: cfg.configPath,
      configDir: cfg.dir,
      configEnabled: cfg.enabled,
      configOnboardingDone: cfg.onboardingDone,
      onboardingDone: true,
      needsOnboarding: false,
      defaultDir: DEFAULT_BACKUP_DIR,
    };
  }
  return {
    enabled: cfg.onboardingDone && cfg.enabled,
    dir: cfg.dir || DEFAULT_BACKUP_DIR,
    source: cfg.present && cfg.dir ? "config" : cfg.present ? "config" : "default",
    envKey: null,
    configPath: cfg.configPath,
    configDir: cfg.dir,
    configEnabled: cfg.enabled,
    configOnboardingDone: cfg.onboardingDone,
    onboardingDone: cfg.onboardingDone,
    needsOnboarding: !cfg.onboardingDone,
    defaultDir: DEFAULT_BACKUP_DIR,
  };
}

/** 备份根目录下的各个派生文件（目录一变，这批路径跟着变） */
function backupPaths() {
  const s = backupSetting();
  return {
    ...s,
    flog: path.join(s.dir, "_auto-backup.log"),
    state: path.join(s.dir, "_auto-backup-state.json"),
    manualManifest: path.join(s.dir, "manifest.json"),
    autoManifest: path.join(s.dir, "_auto-backup-manifest.json"),
    md: path.join(s.dir, "归档清单.md"),
  };
}

/** 探测目录：不存在则建，建好后试写一个探针文件，判断真的能写 */
function probeBackupDir(dir) {
  const raw = typeof dir === "string" ? dir.trim() : "";
  if (!raw) return { ok: false, exists: false, writable: false, path: "", reason: "目录为空" };
  let resolved;
  try {
    resolved = path.resolve(raw);
  } catch (e) {
    return { ok: false, exists: false, writable: false, path: raw, reason: "路径无效：" + String(e && e.message) };
  }
  let exists = false;
  try {
    exists = fs.existsSync(resolved);
    if (!exists) {
      fs.mkdirSync(resolved, { recursive: true });
      exists = true;
    }
  } catch (e) {
    return {
      ok: false,
      exists: fs.existsSync(resolved),
      writable: false,
      path: resolved,
      reason: "无法创建目录：" + String((e && e.message) || e),
    };
  }
  try {
    // 随机独占创建，避免复用固定探针名时跟随预置符号链接写到目录外。
    const probe = path.join(resolved, `.dsh-easy2restart-write-probe-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const fd = fs.openSync(probe, "wx", 0o600);
    try {
      fs.writeFileSync(fd, "ok");
    } finally {
      fs.closeSync(fd);
    }
    fs.rmSync(probe, { force: true });
  } catch (e) {
    return {
      ok: false,
      exists: true,
      writable: false,
      path: resolved,
      reason: "目录不可写：" + String((e && e.message) || e),
    };
  }
  return { ok: true, exists: true, writable: true, path: resolved, reason: "" };
}

/** 当前备份状态快照（给右侧栏设置区用，不写盘、不做重活） */
function backupSnapshot() {
  const s = backupPaths();
  let exists = false;
  let writable = false;
  try {
    exists = fs.existsSync(s.dir);
    if (exists) fs.accessSync(s.dir, fs.constants.W_OK);
    writable = exists;
  } catch {
    writable = false;
  }
  let backedUp = 0;
  try {
    // 查看设置/首次引导绝不能在用户同意前创建备份目录或状态文件。
    const st = s.enabled ? loadState() : readJson(s.state);
    backedUp = Object.keys(st.sessions || {}).length;
  } catch {
    backedUp = 0;
  }
  return {
    enabled: s.enabled,
    dir: s.dir,
    source: s.source,
    envKey: s.envKey,
    defaultDir: s.defaultDir,
    configPath: s.configPath,
    configDir: s.configDir,
    configEnabled: s.configEnabled,
    onboardingDone: s.onboardingDone,
    needsOnboarding: s.needsOnboarding,
    exists,
    writable,
    backedUp,
    envOverride: s.source === "env",
  };
}

/**
 * macOS：用 AppleScript 的 choose folder 弹原生「选择文件夹」对话框。
 * 初始目录存在时作为默认位置传入；取消、出错或超时返回空串。
 */
function buildMacPickFolderScript() {
  return [
    "on run argv",
    "  try",
    '    set promptText to "选择 DSH 归档备份根目录"',
    "    if (count of argv) > 0 then",
    "      set startAlias to (POSIX file (item 1 of argv)) as alias",
    "      set chosen to choose folder with prompt promptText default location startAlias",
    "    else",
    "      set chosen to choose folder with prompt promptText",
    "    end if",
    "    return POSIX path of chosen",
    "  on error",
    '    return ""',
    "  end try",
    "end run",
  ].join("\n");
}

function pickBackupDirectoryDarwin(initial) {
  return new Promise((resolve) => {
    const start = typeof initial === "string" ? initial.trim() : "";
    const script = buildMacPickFolderScript();
    const args = ["-e", script, "--"];
    if (start && fs.existsSync(start)) args.push(start);
    execFile("osascript", args, { timeout: 5 * 60 * 1000, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) {
        diagWrite(
          "pickBackupDirectory(darwin) failed: " +
            String((err && err.message) || err) +
            " stderr=" +
            String(stderr || "").trim(),
        );
        resolve("");
        return;
      }
      resolve(String(stdout || "").trim());
    });
  });
}

/** 把字符串安全地嵌进 PowerShell 单引号字面量。 */
function escapePowerShellSingleQuoted(value) {
  return String(value == null ? "" : value).replace(/'/g, "''");
}

/** Windows 选目录脚本；抽成纯函数方便单测（含 UTF-8 输出与单引号转义）。 */
function buildWindowsPickFolderScript(start) {
  const safeStart = escapePowerShellSingleQuoted(start || DEFAULT_BACKUP_DIR);
  return [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$OutputEncoding = [Console]::OutputEncoding",
    "Add-Type -AssemblyName System.Windows.Forms | Out-Null",
    "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
    "$d.Description = '选择 DSH 归档备份根目录'",
    "$d.ShowNewFolderButton = $true",
    `if (Test-Path -LiteralPath '${safeStart}') { $d.SelectedPath = '${safeStart}' }`,
    "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }",
  ].join("; ");
}

/** 在 Windows / macOS 上弹一个「选择文件夹」对话框；取消或超时返回空串 */
function pickBackupDirectory(initial) {
  if (process.platform === "darwin") return pickBackupDirectoryDarwin(initial);
  return new Promise((resolve) => {
    if (process.platform !== "win32") {
      resolve("");
      return;
    }
    const start = initial && initial.trim() ? initial.trim() : DEFAULT_BACKUP_DIR;
    const script = buildWindowsPickFolderScript(start);
    execFile(
      "powershell.exe",
      ["-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command", script],
      { timeout: 5 * 60 * 1000, windowsHide: true, encoding: "utf8" },
      (err, stdout) => {
        if (err) {
          diagWrite("pickBackupDirectory failed: " + String((err && err.message) || err));
          resolve("");
          return;
        }
        resolve(String(stdout || "").trim());
      },
    );
  });
}

/** 解压 DSH 会话文件（多帧 zstd 串联）为 Buffer；坏帧跳过。 */
function decompressAll(buf) {
  const idx = [];
  let from = 0;
  while (true) {
    const i = buf.indexOf(MAGIC, from);
    if (i < 0) break;
    idx.push(i);
    from = i + 4;
  }
  const parts = [];
  for (let k = 0; k < idx.length; k++) {
    const start = idx[k];
    const end = k + 1 < idx.length ? idx[k + 1] : buf.length;
    try {
      parts.push(zlib.zstdDecompressSync(buf.subarray(start, end)));
    } catch {
      /* 坏帧跳过 */
    }
  }
  return Buffer.concat(parts);
}

/** 解压会话文件为 JSONL 文本；失败返回空串。 */
function decompressSessionFile(filePath) {
  try {
    return decompressAll(fs.readFileSync(filePath)).toString("utf8");
  } catch {
    return "";
  }
}

function sanitizeTitle(t) {
  if (!t) return "未命名会话";
  let s = String(t)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[<>:"/\\|?*]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  if (!s) s = "未命名会话";
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(s)) s = "_" + s;
  if ([...s].length > 60) s = [...s].slice(0, 60).join("").trim();
  return s;
}
/** 备份状态里的 folderName 只能是单层普通目录名，不能借状态文件操纵清理或写入位置。 */
function isSafeBackupFolderName(name) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 180 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0") &&
    path.basename(name) === name
  );
}
const normId = (id) => String(id).replace(/^session-/, "");

// ================= A. 重启：待办标记 + 计划任务调度 =================
function defaultDataDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  return path.join(home, "storages", NS);
}

function pendingFile() {
  return path.join(defaultDataDir(), "pending.json");
}

function readPending() {
  try {
    const raw = fs.readFileSync(pendingFile(), "utf8");
    const obj = JSON.parse(raw);
    // 重启是全局动作：前端在没有当前会话时提交 sessionId:null，不能因此把刚写入的待办标记读丢。
    if (obj && typeof obj === "object" && "sessionId" in obj) return obj;
    return null;
  } catch {
    return null;
  }
}

function writePending(entry) {
  try {
    atomicWrite(pendingFile(), JSON.stringify(entry, null, 2));
    return true;
  } catch {
    return false;
  }
}

function clearPending() {
  try {
    fs.rmSync(pendingFile(), { force: true });
  } catch {
    /* 清理失败不阻塞 */
  }
}

/** 本文件位于 <root>/lib/index.js，插件根目录为其上一级 */
function pluginRootDir() {
  let dir = path.dirname(fileURLToPath(new URL(import.meta.url)));
  if (path.basename(dir) === "lib") dir = path.dirname(dir);
  return dir;
}

/** 把任意字符串安全地嵌进 sh 单引号字面量。 */
function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

/** 从可执行文件路径向上找到所属的 .app 包（macOS）；找不到返回空串。 */
function macAppBundleFromExecutable(exePath) {
  let p = path.resolve(String(exePath || ""));
  for (;;) {
    if (p.endsWith(".app")) return p;
    const up = path.dirname(p);
    if (up === p) return "";
    p = up;
  }
}

/**
 * 生成调用随包 helper 的 macOS 启动壳。真正的重启逻辑在
 * restart/restart-macos.sh，便于独立审查和签名，不在后端代码里拼一长串 sh。
 */
function buildMacRestartScript(mainPid, appBundle, statusPath = RESTART_STATUS_FILE, logPath = RESTART_LOG_FILE) {
  const helper = path.join(pluginRootDir(), "restart", "restart-macos.sh");
  return [
    "#!/bin/sh",
    `exec /bin/sh ${shellQuote(helper)} ${Number(mainPid)} ${shellQuote(appBundle)} ${shellQuote(statusPath)} ${shellQuote(logPath)}`,
  ].join("\n");
}

function readRestartStatus() {
  const st = readJson(RESTART_STATUS_FILE);
  if (!st || typeof st !== "object" || typeof st.state !== "string") {
    return { state: "idle", phase: "idle", message: "no-restart-yet", updatedAt: null };
  }
  return st;
}

function writeRestartStatus(patch) {
  const previous = readRestartStatus();
  const next = {
    ...previous,
    ...(patch && typeof patch === "object" ? patch : {}),
    updatedAt: new Date().toISOString(),
  };
  // 新一次调度（尤其是上一轮失败后的重试）不得继承旧实例的成功 PID。
  if (next.state !== "success" && !(patch && Object.prototype.hasOwnProperty.call(patch, "newPid"))) {
    delete next.newPid;
  }
  try {
    atomicWrite(RESTART_STATUS_FILE, JSON.stringify(next, null, 2));
  } catch (e) {
    diagWrite("writeRestartStatus failed: " + String((e && e.message) || e));
  }
  return next;
}

let restartInFlight = false;
let restartAcceptedAt = 0;
let restartScheduler = scheduleRestart;
/** 读取状态并把超过最坏 helper 预算仍停在非终态的本次调度落盘为失败。 */
function restartStatusSnapshot() {
  let st = readRestartStatus();
  const state = String(st.state || "").toLowerCase();
  if (restartAcceptedAt > 0 && Date.now() - restartAcceptedAt > 90000 && !["success", "failed", "error", "cancelled"].includes(state)) {
    clearPending();
    st = writeRestartStatus({
      state: "failed",
      phase: "watchdog-timeout",
      message: "重启助手超过 90 秒未完成。请确认没有残留助手后重试",
      mainPid: process.ppid,
      forced: false,
    });
  }
  return st;
}
/** 仅离线自检使用：替换实际拉起 helper 的调度器并复位单飞状态，不暴露为 HTTP 能力。 */
function setRestartSchedulerForTest(fn) {
  restartScheduler = typeof fn === "function" ? fn : scheduleRestart;
  restartInFlight = false;
  restartAcceptedAt = 0;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHelperStart(mainId, timeoutMs = 9000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const st = readJson(RESTART_STATUS_FILE);
    if (st && st.mainPid === mainId && typeof st.state === "string" && !["scheduling", "idle"].includes(st.state)) {
      return { seen: true, status: st };
    }
    await sleep(140);
  }
  return { seen: false, status: readJson(RESTART_STATUS_FILE) };
}

function psSingle(value) {
  return "'" + String(value == null ? "" : value).replace(/'/g, "''") + "'";
}

function runHiddenPowerShell(script, timeout = 25000) {
  return new Promise((resolve) => {
    const encoded = Buffer.from(String(script), "utf16le").toString("base64");
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { windowsHide: true, timeout, encoding: "utf8" },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          error: err ? String(err.message || err.code || err) : "",
          stdout: String(stdout || "").trim(),
          stderr: String(stderr || "").trim(),
        });
      },
    );
  });
}

async function scheduleWindowsRestart(mainId, exe) {
  const ps = path.join(pluginRootDir(), "restart", "restart.ps1");
  if (!fs.existsSync(ps)) return { ok: false, detail: "restart.ps1 not found: " + ps };
  // Windows 文件名不允许双引号；其余字符都位于双引号字面量内，不参与 cmd/PowerShell 解析。
  const actionArgs = [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy Bypass",
    "-WindowStyle Hidden",
    `-File "${ps}"`,
    `-MainPid ${Number(mainId)}`,
    `-ExePath "${exe}"`,
    `-StatusPath "${RESTART_STATUS_FILE}"`,
    `-LogPath "${RESTART_LOG_FILE}"`,
  ].join(" ");
  const taskName = "DSHEasy2Restart_" + process.pid + "_" + Date.now();
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$a = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe') -Argument " + psSingle(actionArgs),
    "$p = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited",
    "$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 3) -MultipleInstances IgnoreNew",
    `Register-ScheduledTask -TaskName ${psSingle(taskName)} -Action $a -Principal $p -Settings $s -Force | Out-Null`,
    `Start-ScheduledTask -TaskName ${psSingle(taskName)}`,
    "Start-Sleep -Milliseconds 700",
    `Unregister-ScheduledTask -TaskName ${psSingle(taskName)} -Confirm:$false -ErrorAction SilentlyContinue`,
  ].join("\n");
  const r = await runHiddenPowerShell(script);
  if (!r.ok) {
    return { ok: false, detail: [r.error, r.stderr, r.stdout].filter(Boolean).join(" | ") };
  }
  return { ok: true };
}

/**
 * 拉起独立于 DSH 进程树的重启 helper，并等待它实际写出第一份状态。
 * 返回值为调度结果而不是“重启已经成功”；随后由 /restart-status 观察真实结果。
 */
async function scheduleRestart(mainPid, exePath) {
  try {
    const exe = exePath && exePath.length > 0 ? exePath : process.execPath;
    const mainId = typeof mainPid === "number" && mainPid > 0 ? mainPid : process.ppid;
    writeRestartStatus({ state: "scheduling", phase: "scheduling", message: "scheduling-helper", mainPid: mainId, forced: false });
    diagWrite("scheduleRestart: platform=" + process.platform + " mainId=" + mainId + " exe=" + exe);
    if (process.platform === "darwin") {
      const bundle = macAppBundleFromExecutable(exe);
      const helper = path.join(pluginRootDir(), "restart", "restart-macos.sh");
      if (mainId <= 1) return { ok: false, detail: "invalid main pid " + mainId };
      if (!bundle || !fs.existsSync(bundle)) return { ok: false, detail: "app bundle not found: " + bundle };
      if (!fs.existsSync(helper)) return { ok: false, detail: "restart-macos.sh not found: " + helper };
      // 不能直接 spawn helper：它会把本 worker 的父进程（即 Electron 主进程）视为祖先，
      // 而 helper 的安全保护会拒绝终止自己的祖先。交给 launchd 作为独立任务启动，
      // helper 的父进程即为 launchd，后续才能合法地优雅退出并清理 DSH 主进程树。
      const label = "com.deepseek.dsh-easy2restart." + mainId + "." + Date.now();
      const spawned = await new Promise((resolve) => {
        let settled = false;
        let stderr = "";
        const child = spawn(
          "/bin/launchctl",
          ["submit", "-l", label, "--", "/bin/sh", helper, String(mainId), bundle, RESTART_STATUS_FILE, RESTART_LOG_FILE],
          { detached: true, stdio: ["ignore", "ignore", "pipe"] },
        );
        if (child.stderr) child.stderr.on("data", (chunk) => { if (stderr.length < 2048) stderr += String(chunk); });
        child.once("error", (e) => {
          if (!settled) { settled = true; resolve({ ok: false, detail: String((e && e.message) || e) }); }
        });
        child.once("close", (code, signal) => {
          if (!settled) {
            settled = true;
            child.unref();
            if (code === 0) resolve({ ok: true, pid: child.pid, label });
            else resolve({ ok: false, detail: "launchctl submit failed code=" + code + " signal=" + signal + (stderr ? ": " + stderr.trim() : "") });
          }
        });
      });
      if (!spawned.ok) return spawned;
      diagWrite("scheduleRestart(darwin): helper pid=" + spawned.pid);
    } else if (process.platform === "win32") {
      const scheduled = await scheduleWindowsRestart(mainId, exe);
      if (!scheduled.ok) return scheduled;
    } else {
      return { ok: false, detail: "unsupported platform " + process.platform };
    }
    const started = await waitForHelperStart(mainId);
    if (!started.seen) {
      return { ok: false, detail: "restart helper did not publish its running state within 9 seconds" };
    }
    if (["failed", "error", "cancelled"].includes(String(started.status.state).toLowerCase())) {
      return {
        ok: false,
        detail: started.status.message || "restart helper reported failure",
        helperState: started.status.state,
      };
    }
    diagWrite("scheduleRestart: helper acknowledged state=" + started.status.state);
    return { ok: true, helperState: started.status.state };
  } catch (e) {
    const detail = String((e && e.message) || e);
    diagWrite("scheduleRestart threw: " + detail);
    return { ok: false, detail };
  }
}

/** 后台任务是否为未完成的运行态；未知状态也保守地计入。 */
const JOB_TERMINAL_STATES = new Set([
  // 宿主 dsh-jobs 的真实终态是 completed / killed / failed；其余别名仅用于兼容旧版本。
  "completed", "killed", "failed", "succeeded", "success", "error", "cancelled", "canceled", "stopped", "expired", "skipped",
]);

/**
 * 读取 DSH 0.3.0-rc.2 的全局运行时活动，供「重启」和「归档」共用。
 *
 * 权威来源（见宿主 sessionController / jobs / workspace waterfall 契约）：
 *   - sessionController.list()/state()：会话是否 running、队列或待输入；
 *   - agents.list()：运行中的 Agent（运行/等待工具审批均仍为 running）；
 *   - jobs.list()/list(owner)：后台任务的 running/stopping/pending 等非终态；
 *   - workspace/session-activity waterfall：归档、重启、子代理、定时任务统一汇总。
 * 任一可用于判定的服务异常或必要覆盖缺失，都返回 known:false；调用方必须按忙处理。
 */
async function collectRunningActivity(ctx) {
  const out = { known: false, active: false, unknown: true, kinds: [], items: [] };
  if (!ctx || typeof ctx.get !== "function") return out;
  const items = [];
  const seen = new Set();
  const sessionIds = new Set();
  const liveCandidates = new Set();
  let hardFailure = false;
  const getSvc = (id) => {
    try { return ctx.get(id); } catch { return undefined; }
  };
  const addItem = (kind, id, label, extra = {}) => {
    const key = kind + ":" + String(id || label || items.length);
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ kind, id: String(id || ""), label: String(label || ""), ...extra });
  };
  const addSession = (id) => {
    if (id == null) return;
    const s = String(id);
    if (s) sessionIds.add(s);
  };
  const readWithDeadline = async (fn, timeoutMs = 4000) => {
    const controller = new AbortController();
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        // abort 只通知支持取消的服务；Promise.race 确保即使服务忽略 signal 也会按时 fail-closed。
        try { controller.abort(); } catch { /* 忽略 */ }
        reject(new Error("activity query timed out"));
      }, timeoutMs);
    });
    try {
      return await Promise.race([
        Promise.resolve().then(() => fn(controller.signal)),
        expired,
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const mapBounded = async (list, limit, worker) => {
    const results = new Array(list.length);
    let cursor = 0;
    const runners = Array.from({ length: Math.min(limit, list.length) }, async () => {
      for (;;) {
        const index = cursor++;
        if (index >= list.length) return;
        results[index] = await worker(list[index], index);
      }
    });
    await Promise.all(runners);
    return results;
  };
  const agentTitle = (agent) => {
    const h = agent && agent.session && agent.session.header;
    return (h && (h.title || h.name)) || (h && h.origin === "subagent" ? "运行中的子代理" : "运行中的会话");
  };

  // 1) Agent 注册表：rc2 的活 Agent 只有 idle / running；running 包含等待审批与等待回答。
  const agentsSvc = getSvc("agents");
  let agentsListed = false;
  if (agentsSvc && typeof agentsSvc.list === "function") {
    try {
      const rows = await readWithDeadline(() => agentsSvc.list(), 2000);
      if (!Array.isArray(rows)) throw new Error("agents.list returned non-array");
      agentsListed = true;
      for (const agent of rows) {
        if (!agent || agent.id == null) continue;
        const id = String(agent.id);
        addSession(id);
        liveCandidates.add(id);
        if (agent.status === "running") {
          addItem("turn", id, agentTitle(agent));
        } else if (agent.status !== "idle") {
          // 未知状态不猜测为空闲。
          addItem("turn", id, agentTitle(agent) + "（状态未知）", { uncertain: true });
        }
      }
    } catch {
      hardFailure = true;
    }
  }

  // 2) 公开会话控制器：list 支持取消；state 只对确有活 Agent 的会话读取。
  const sc = getSvc("sessionController");
  let scListed = false;
  if (sc && typeof sc.list === "function") {
    try {
      const raw = await readWithDeadline((signal) => sc.list({}, signal));
      const rows = raw && Array.isArray(raw.items) ? raw.items : Array.isArray(raw) ? raw : null;
      if (!rows) throw new Error("sessionController.list returned unexpected shape");
      scListed = true;
      for (const s of rows) {
        if (!s || (s.sessionId == null && s.id == null)) continue;
        const sid = String(s.sessionId != null ? s.sessionId : s.id);
        addSession(sid);
        if (s.running === true) addItem("turn", sid, s.displayTitle || s.title || s.name || "运行中的会话");
        if (s.agentAvailable === true || s.running === true) liveCandidates.add(sid);
      }
    } catch {
      hardFailure = true;
    }
  }
  if (sc && typeof sc.state === "function") {
    await mapBounded([...liveCandidates], 8, async (sid) => {
      try {
        const st = await readWithDeadline((signal) => sc.state({ sessionId: sid }, signal), 1500);
        if (!st || typeof st !== "object" || typeof st.running !== "boolean") {
          throw new Error("sessionController.state returned unexpected shape");
        }
        const queueBusy = Array.isArray(st.queue) && st.queue.length > 0;
        const pendingBusy = Array.isArray(st.pendingInput) && st.pendingInput.length > 0;
        if (st.running || queueBusy || pendingBusy) addItem("turn", sid, "运行中的会话");
      } catch {
        hardFailure = true;
      }
    });
  }

  // 3) 工作区记录用于补齐所有会话 id（含归档成员），以便逐一询问宿主活动 waterfall。
  const reg = getSvc("workspaceRegistry");
  let registryListed = false;
  if (reg && typeof reg.list === "function") {
    try {
      const raw = await readWithDeadline(() => reg.list(), 2000);
      const rows = Array.isArray(raw) ? raw : raw && Array.isArray(raw.workspaces) ? raw.workspaces : raw && Array.isArray(raw.items) ? raw.items : null;
      if (!rows) throw new Error("workspaceRegistry.list returned unexpected shape");
      registryListed = true;
      for (const ws of rows) {
        if (!ws || !Array.isArray(ws.sessionIds)) continue;
        for (const sid of ws.sessionIds) addSession(sid);
      }
    } catch {
      hardFailure = true;
    }
  }

  // 4) 与宿主归档共用同一个 waterfall：覆盖 turn、job、subagent、schedule 等全部已注册提供者。
  let waterfallChecked = false;
  let waterfallFailed = false;
  if (typeof ctx.waterfall === "function") {
    waterfallChecked = true;
    await mapBounded([...sessionIds], 8, async (sid) => {
      try {
        const raw = await readWithDeadline(
          () => ctx.waterfall("workspace/session-activity", { sessionId: sid }, () => Promise.resolve([])),
          1800,
        );
        if (!Array.isArray(raw)) throw new Error("activity waterfall returned non-array");
        for (const row of raw) {
          if (!row || typeof row !== "object") { hardFailure = true; continue; }
          const kind = String(row.kind || "activity");
          if (Array.isArray(row.items) && row.items.length > 0) {
            for (const it of row.items) addItem(kind, it && it.id, (it && it.label) || "活动中的会话");
          } else {
            addItem(kind, sid, kind === "job" ? "后台任务" : "活动中的会话");
          }
        }
      } catch {
        waterfallFailed = true;
        hardFailure = true;
      }
    });
  }
  // 会话覆盖须有可靠来源；若控制器 list 整体不可用，则要求 agents+workspace 补齐且 waterfall 可用。
  const sessionCoverage = scListed || (agentsListed && registryListed && waterfallChecked && !waterfallFailed);
  if (!sessionCoverage) hardFailure = true;

  // 5) 后台任务：JobRegistry.list() 只返回无主任务，list(owner) 返回该会话所有任务（并重复带无主任务）。
  //    因此必须同时读取无主列表和全部候选 owner，不能只调用无参 list()。
  const jobsSvc = getSvc("jobs");
  let jobsCoverage = false;
  if (jobsSvc && typeof jobsSvc.list === "function") {
    let jobsFailed = false;
    try {
      const addJobs = (rows) => {
        if (!Array.isArray(rows)) throw new Error("jobs.list returned non-array");
        for (const job of rows) {
          if (!job) continue;
          const status = String(job.status || "").toLowerCase();
          if (status && JOB_TERMINAL_STATES.has(status)) continue;
          addItem("job", job.id != null ? String(job.id) : "", job.label || job.kind || "后台任务", status === "stopping" ? { stopping: true } : {});
        }
      };
      addJobs(await readWithDeadline(() => jobsSvc.list(), 1800));
      await mapBounded([...sessionIds], 8, async (owner) => {
        try { addJobs(await readWithDeadline(() => jobsSvc.list(owner), 1800)); }
        catch { jobsFailed = true; hardFailure = true; }
      });
      if (!jobsFailed) jobsCoverage = true;
    } catch {
      hardFailure = true;
    }
  }
  if (!jobsCoverage) hardFailure = true;

  const unknown = hardFailure || !sessionCoverage || !jobsCoverage;
  const kinds = [...new Set(items.map((item) => item.kind))];
  return { known: !unknown, active: items.length > 0, unknown, kinds, items };
}

async function hasActiveAgentSessions(ctx) {
  const runtime = await collectRunningActivity(ctx);
  // 查不清时按「有活动」保护，绝不把未知当成空闲。
  return !runtime.known || runtime.active;
}

/**
 * 对单个会话询问所有 `workspace/session-activity` 提供者（turn、jobs、subagent、schedule）。
 * 与归档调用共用宿主 waterfall；异常时 known:false，由归档入口再次兜底。
 */
async function querySessionActivity(ctx, sessionId) {
  try {
    if (!ctx || typeof ctx.waterfall !== "function" || !sessionId) return { known: false, active: false, items: [] };
    let timer;
    const timed = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("archive activity query timed out")), 2000);
    });
    let raw;
    try {
      raw = await Promise.race([
        Promise.resolve().then(() => ctx.waterfall("workspace/session-activity", { sessionId: String(sessionId) }, () => Promise.resolve([]))),
        timed,
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (!Array.isArray(raw)) return { known: false, active: false, items: [] };
    const items = [];
    for (const row of raw) {
      if (!row || typeof row !== "object") continue;
      const kind = String(row.kind || "activity");
      if (Array.isArray(row.items) && row.items.length > 0) {
        for (const item of row.items) items.push({ kind, id: String((item && item.id) || ""), label: String((item && item.label) || "") });
      } else items.push({ kind, id: String(row.id || ""), label: String(row.label || "") });
    }
    return { known: true, active: raw.length > 0, items };
  } catch {
    return { known: false, active: false, items: [] };
  }
}

// ================= B. 备份引擎（与旧 watcher 兼容） =================
function loadState() {
  const paths = backupPaths();
  let st = readJson(paths.state);
  if (!st || typeof st !== "object" || !st.sessions) {
    st = { version: 1, createdAt: fmt(), updatedAt: fmt(), sessions: {} };
    const m = readJson(paths.manualManifest);
    if (m && Array.isArray(m.sessions)) {
      for (const s of m.sessions) {
        if (!s.archivedSessionId) continue;
        st.sessions[s.archivedSessionId] = {
          sha: s.sha256,
          folderName: s.folderName,
          title: s.title,
          workspaceEscapedDir: s.workspaceEscapedDir,
          sessionDirName: s.sessionDirName,
          firstBackedUpAt: m.backupTime || fmt(),
          lastBackedUpAt: m.backupTime || fmt(),
          lastBackedUpAtMs: Date.now(),
          versions: [{ sha: s.sha256, at: m.backupTime || fmt(), kind: "manifest-seed" }],
        };
      }
      log(`状态文件不存在，已从 manifest.json 初始化 ${Object.keys(st.sessions).length} 个已备份会话`);
    }
    try {
      atomicWrite(paths.state, JSON.stringify(st, null, 2));
    } catch {
      /* 目录不可写时状态只存在于内存与日志 */
    }
  }
  return st;
}
function saveState(st) {
  st.updatedAt = fmt();
  atomicWrite(backupPaths().state, JSON.stringify(st, null, 2));
}
function buildSessionIndex() {
  const map = new Map();
  const root = path.join(DSH, "sessions");
  if (!fs.existsSync(root)) return map;
  for (const w of fs.readdirSync(root, { withFileTypes: true })) {
    if (!w.isDirectory()) continue;
    const wdir = path.join(root, w.name);
    for (const s of fs.readdirSync(wdir, { withFileTypes: true })) {
      if (!s.isDirectory()) continue;
      map.set(normId(s.name), { workspaceDir: w.name, dirName: s.name, folder: path.join(wdir, s.name) });
    }
  }
  return map;
}
function readTitle(dirName) {
  const p = path.join(DSH, "storages", "session_projcache", "sessions", dirName + ".json");
  try {
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    return {
      title: j.record?.rows?.title?.val ?? null,
      input: j.record?.rows?.titleInput?.val?.first?.text ?? null,
      projFile: p,
    };
  } catch {
    return { title: null, input: null, projFile: null };
  }
}
function buildObjectIndex() {
  const map = new Map();
  const root = path.join(DSH, "attachments", "v1", "objects");
  if (!fs.existsSync(root)) return map;
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const sub = path.join(root, d.name);
    for (const f of fs.readdirSync(sub, { withFileTypes: true })) if (f.isFile()) map.set(f.name, path.join(sub, f.name));
  }
  return map;
}
function collectAttachments(obj, map) {
  if (obj === null || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    for (const v of obj) collectAttachments(v, map);
    return;
  }
  const aid = obj.attachmentId;
  if (typeof aid === "string") {
    const m = /^sha256:([0-9a-f]{64})$/.exec(aid);
    if (m) {
      const prev = map.get(m[1]);
      map.set(m[1], {
        hash: m[1],
        bytes: typeof obj.bytes === "number" ? obj.bytes : prev?.bytes ?? null,
        mediaType: typeof obj.mediaType === "string" ? obj.mediaType : prev?.mediaType ?? null,
        width: typeof obj.width === "number" ? obj.width : prev?.width ?? null,
        height: typeof obj.height === "number" ? obj.height : prev?.height ?? null,
      });
    }
  }
  for (const k of Object.keys(obj)) collectAttachments(obj[k], map);
}
function pickFolderName(st, title, id) {
  const used = new Set();
  const backupDir = backupSetting().dir;
  try {
    for (const d of fs.readdirSync(backupDir, { withFileTypes: true })) if (d.isDirectory()) used.add(d.name);
  } catch {
    /* 备份根目录不存在时从空集合开始 */
  }
  for (const e of Object.values(st.sessions)) if (e.folderName) used.add(e.folderName);
  const s = stamp();
  let n = `${sanitizeTitle(title)}-${s}`;
  if (used.has(n)) n += `-${normId(id).slice(0, 8)}`;
  let i = 2;
  while (used.has(n)) n = `${sanitizeTitle(title)}-${s}-${normId(id).slice(0, 8)}-${i++}`;
  return n;
}
function appendMdRow(row) {
  const header =
    "## 自动备份追加记录（监听 workspace.json 归档标记）\n\n| 时间 | 类型 | 会话名 | 备份文件夹 | 会话文件 | 附件 |\n|---|---|---|---|---|---|\n";
  const mdFile = backupPaths().md;
  let txt = "";
  try {
    txt = fs.readFileSync(mdFile, "utf8");
  } catch {
    txt = "# DSH 归档会话备份清单\n";
  }
  if (!txt.includes("## 自动备份追加记录")) txt = txt.replace(/\s*$/, "\n\n") + header;
  atomicWrite(mdFile, txt.replace(/\s*$/, "\n") + row + "\n");
}
function appendAutoManifest(entry) {
  const autoManifest = backupPaths().autoManifest;
  const m = readJson(autoManifest) || { version: 1, createdAt: fmt(), entries: [] };
  m.updatedAt = fmt();
  m.entries.push(entry);
  if (m.entries.length > 500) m.entries = m.entries.slice(-500);
  atomicWrite(autoManifest, JSON.stringify(m, null, 2));
}

/** 备份一个已归档会话；返回 {action:'archive'|'refresh'|'skip'} 或抛错 */
function backupArchivedSession(sessionId, reason) {
  const setting = backupSetting();
  if (!setting.enabled) return { action: "skip", why: "disabled" };
  const ws = JSON.parse(fs.readFileSync(path.join(DSH, "storages", "workspace.json"), "utf8"));
  const archived = Array.isArray(ws?.global?.archivedSessionIds) ? ws.global.archivedSessionIds : [];
  if (!archived.includes(sessionId)) return { action: "skip", why: "not-archived" };
  const idx = buildSessionIndex().get(normId(sessionId));
  if (!idx) return { action: "skip", why: "folder-missing" };
  const file = path.join(idx.folder, "session.v4.jsonl.zstd");
  if (!fs.existsSync(file)) return { action: "skip", why: "file-missing" };
  const st = fs.statSync(file);
  if (Date.now() - st.mtimeMs < SETTLE_MS) {
    // 归档后台收尾还没写完：稍后再来
    return { action: "skip", why: "settling" };
  }
  const buf = fs.readFileSync(file);
  const srcSha = sha256(buf);
  const state = loadState();
  const entry = state.sessions[sessionId];
  if (entry && entry.sha === srcSha) return { action: "skip", why: "unchanged" };

  const text = decompressAll(buf).toString("utf8");
  const lines = text.split("\n").filter((l) => l.trim());
  let bad = 0;
  let lastTs = null;
  let header = null;
  const attMap = new Map();
  for (const line of lines) {
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      bad++;
      continue;
    }
    if (o.type === "session") header = o;
    const t = o.time ?? o.at;
    if (typeof t === "number" && (lastTs === null || t > lastTs)) lastTs = t;
    collectAttachments(o, attMap);
  }
  const t = readTitle(idx.dirName);
  const title = t.title ?? (t.input ? t.input.replace(/\s+/g, " ").slice(0, 40) : null) ?? idx.dirName;
  const mode = entry ? "refresh" : "archive";
  const reusableFolder = entry && isSafeBackupFolderName(entry.folderName);
  const folderName = mode === "refresh" && reusableFolder ? entry.folderName : pickFolderName(state, title, sessionId);
  if (!isSafeBackupFolderName(folderName)) throw new Error("备份目录名不合法");
  ensureDir(setting.dir);
  const backupRootReal = fs.realpathSync.native(setting.dir);
  const candidateOutDir = path.join(backupRootReal, folderName);
  if (!isPathInside(backupRootReal, candidateOutDir)) throw new Error("备份目录越出备份根目录");
  const outDir = ensureBackupSubdir(backupRootReal, folderName);

  const dstFile = path.join(outDir, "session.v4.jsonl.zstd");
  atomicWrite(dstFile, buf);
  assertPlainFileOrMissing(dstFile);
  if (!fs.lstatSync(dstFile).isFile()) throw new Error("会话备份目标不是普通文件");
  if (sha256(fs.readFileSync(dstFile)) !== srcSha) throw new Error("会话文件写入校验失败");

  // 附件（只允许普通目录，复用一个旧备份目录时也不能被预置链接引到根外）
  let attDir = null;
  try {
    if (fs.lstatSync(path.join(outDir, "attachments"))) attDir = ensureBackupSubdir(outDir, "attachments");
  } catch (e) {
    if (!e || e.code !== "ENOENT") throw e;
  }
  const objIndex = buildObjectIndex();
  const attInfo = [];
  for (const [hash, meta] of [...attMap.entries()].sort()) {
    const rec = { ...meta, id: "sha256:" + hash, available: false, copied: false };
    const srcObj = objIndex.get(hash);
    if (srcObj) {
      if (!attDir) attDir = ensureBackupSubdir(outDir, "attachments");
      const dst = path.join(attDir, hash);
      assertPlainFileOrMissing(dst);
      let need = true;
      try {
        const existing = fs.lstatSync(dst);
        if (!existing.isFile()) throw new Error("附件备份目标不是普通文件");
        need = sha256(fs.readFileSync(dst)) !== hash;
      } catch (e) {
        if (!e || e.code !== "ENOENT") throw e;
      }
      if (need) atomicWrite(dst, fs.readFileSync(srcObj));
      if (!fs.lstatSync(dst).isFile()) throw new Error("附件备份目标不是普通文件");
      if (sha256(fs.readFileSync(dst)) !== hash) throw new Error("附件校验失败: " + hash);
      rec.copied = true;
      rec.available = true;
      rec.bytes = fs.statSync(dst).size;
    }
    attInfo.push(rec);
  }
  try {
    if (attDir) {
      const refs = new Set([...attMap.keys()]);
      for (const f of fs.readdirSync(attDir)) if (!refs.has(f)) fs.rmSync(path.join(attDir, f));
      if (fs.readdirSync(attDir).length === 0) fs.rmdirSync(attDir);
    }
  } catch {
    /* 附件清理非关键 */
  }

  let projCopied = false;
  if (t.projFile) {
    try {
      const metaDir = ensureBackupSubdir(outDir, "metadata");
      atomicWrite(path.join(metaDir, "session-projection-cache.json"), fs.readFileSync(t.projFile));
      projCopied = true;
    } catch {
      /* 投影缓存复制失败不影响主体备份 */
    }
  }

  const now = fmt();
  const info = {
    backupFormat: "dsh-session-archive/v1",
    backupKind: mode,
    backupTime: now,
    trigger: reason,
    folderName,
    archivedSessionId: sessionId,
    sessionDirName: idx.dirName,
    sessionTitle: title,
    sessionTitleInputFirst: t.input,
    workspaceEscapedDir: idx.workspaceDir,
    workspaceCwd: header?.cwd ?? null,
    originalSessionFile: file,
    createdAt: header?.createdAt ? fmt(new Date(header.createdAt)) : null,
    lastActivityAt: lastTs ? fmt(new Date(lastTs)) : null,
    sessionFile: {
      name: "session.v4.jsonl.zstd",
      bytes: buf.length,
      sha256: srcSha,
      decompressedBytes: Buffer.byteLength(text),
      decompressedSha256: sha256(Buffer.from(text, "utf8")),
      lines: lines.length,
      jsonParseErrors: bad,
      partial: bad > 0,
    },
    attachments: attInfo,
    projectionCacheIncluded: projCopied,
    restoreHint:
      "把 session.v4.jsonl.zstd 放回 ~/.dsh/sessions/<workspaceEscapedDir>/<sessionDirName>/ 即可；附件放回 ~/.dsh/attachments/v1/objects/<sha前两位>/<sha>；若会话已从 workspace.json 的 sessionIds 删除，需把 archivedSessionId 加回。",
  };
  atomicWrite(path.join(outDir, "session-info.json"), JSON.stringify(info, null, 2));
  atomicWrite(
    path.join(outDir, "session.sha256.txt"),
    `${srcSha}  session.v4.jsonl.zstd\n${info.sessionFile.decompressedSha256}  decompressed-jsonl\n`,
  );

  const prevVersions = entry?.versions ?? [];
  state.sessions[sessionId] = {
    sha: srcSha,
    folderName,
    title,
    workspaceEscapedDir: idx.workspaceDir,
    sessionDirName: idx.dirName,
    firstBackedUpAt: entry?.firstBackedUpAt ?? now,
    lastBackedUpAt: now,
    lastBackedUpAtMs: Date.now(),
    versions: [...prevVersions, { sha: srcSha, at: now, kind: mode }].slice(-30),
  };
  saveState(state);

  appendMdRow(
    `| ${now} | ${mode === "archive" ? "归档备份" : "内容更新"} | ${title} | \`${folderName}\` | ${(buf.length / 1024).toFixed(0)} KB | ${attInfo.length}${
      attInfo.some((a) => !a.available) ? `（缺 ${attInfo.filter((a) => !a.available).length}）` : ""
    } |`,
  );
  appendAutoManifest({
    at: now,
    kind: mode,
    trigger: reason,
    folderName,
    archivedSessionId: sessionId,
    title,
    workspaceEscapedDir: idx.workspaceDir,
    bytes: buf.length,
    sha256: srcSha,
    lines: lines.length,
    jsonParseErrors: bad,
    attachments: attInfo.length,
    attachmentsMissing: attInfo.filter((a) => !a.available).map((a) => a.id),
  });
  log(
    `${mode === "archive" ? "已备份归档会话" : "已更新已备份会话"} [${title}] -> ${folderName} (${(buf.length / 1024).toFixed(0)} KB, 附件 ${attInfo.length}, trigger=${reason})`,
  );
  return { action: mode, folderName, title, bytes: buf.length, attachments: attInfo.length };
}

// ---------------- 事件驱动调度 ----------------
const pendingTimers = new Map();
const inFlight = new Set();

function scheduleBackup(sessionId, reason) {
  if (!sessionId) return;
  if (!backupSetting().enabled) return;
  if (pendingTimers.has(sessionId)) return;
  const timer = setTimeout(async () => {
    pendingTimers.delete(sessionId);
    if (inFlight.has(sessionId)) return;
    inFlight.add(sessionId);
    try {
      const r = await backupArchivedSession(sessionId, reason);
      if (r.action === "skip" && r.why === "settling") {
        // 再等 2 秒补一次
        setTimeout(() => {
          inFlight.delete(sessionId);
          scheduleBackup(sessionId, reason + "+retry");
        }, 2000);
        return;
      }
    } catch (e) {
      log(`备份失败 [${sessionId}]: ${e && e.message ? e.message : String(e)}`);
    } finally {
      inFlight.delete(sessionId);
    }
  }, SETTLE_MS + 200);
  pendingTimers.set(sessionId, timer);
}

async function catchUp(reason) {
  if (!backupSetting().enabled) {
    log("自动备份已关闭（DSH_EASY2RESTART_BACKUP / config.json），跳过补扫: " + reason);
    return 0;
  }
  const ws = JSON.parse(fs.readFileSync(path.join(DSH, "storages", "workspace.json"), "utf8"));
  const archived = Array.isArray(ws?.global?.archivedSessionIds) ? ws.global.archivedSessionIds : [];
  const state = loadState();
  const idx = buildSessionIndex();
  let count = 0;
  for (const id of archived) {
    const hit = idx.get(normId(id));
    if (!hit) continue;
    const file = path.join(hit.folder, "session.v4.jsonl.zstd");
    if (!fs.existsSync(file)) continue;
    const entry = state.sessions[id];
    let sha;
    try {
      sha = sha256(fs.readFileSync(file));
    } catch {
      continue;
    }
    if (entry && entry.sha === sha) continue;
    try {
      const r = await backupArchivedSession(id, reason);
      if (r.action !== "skip") count++;
    } catch (e) {
      log(`补备份失败 [${id}]: ${e.message}`);
    }
  }
  log(`补扫完成: 归档会话=${archived.length}, 本次处理=${count}`);
  return count;
}

// ================= C. 右侧栏「已归档会话」：归档会话文件夹浏览 =================
// 数据源固定为 DSH 会话目录 `<DSH_HOME>/sessions`（归档会话文件真实位置）；
// 明确不连接备份目录 TARGET（备份路径只作为界面提示，不参与浏览）。
const ARCHIVE_SESSIONS_ROOT = path.join(DSH, "sessions");
const ARCHIVE_WORKSPACE_FILE = path.join(DSH, "storages", "workspace.json");
const ARCHIVE_PROJCACHE_DIR = path.join(DSH, "storages", "session_projcache", "sessions");

/** 读取 workspace.json 里的已归档会话 ID（GUI「已归档」区的唯一数据源） */
function readArchivedSessionIds() {
  try {
    const data = JSON.parse(fs.readFileSync(ARCHIVE_WORKSPACE_FILE, "utf8"));
    const ids = data && data.global && data.global.archivedSessionIds;
    return Array.isArray(ids) ? ids.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

/** 从会话投影缓存里取会话标题（取不到的返回空串） */
function readCachedSessionTitle(id) {
  try {
    const bare = String(id).replace(/^session-/, "");
    const data = JSON.parse(fs.readFileSync(path.join(ARCHIVE_PROJCACHE_DIR, bare + ".json"), "utf8"));
    const title = data && data.record && data.record.rows && data.record.rows.title && data.record.rows.title.val;
    return typeof title === "string" ? title : "";
  } catch {
    return "";
  }
}

/**
 * 标题兜底：没有投影缓存的老会话直接从会话文件里读 `session/title` 事件；
 * 再取不到就用首条用户消息截断，避免列表里大半显示 UUID。
 */
function readTitleFromSessionFile(sessionDir) {
  const text = decompressSessionFile(path.join(sessionDir, "session.v4.jsonl.zstd"));
  if (!text) return "";
  let firstUser = "";
  for (const line of text.split("\n")) {
    if (!line) continue;
    if (line.includes('"type":"session/title"')) {
      try {
        const event = JSON.parse(line);
        const title = event && event.data && event.data.title;
        if (typeof title === "string" && title.trim()) return title.trim();
      } catch {
        /* 坏行跳过 */
      }
    } else if (!firstUser && line.includes('"type":"user/message"')) {
      try {
        const event = JSON.parse(line);
        const content = event && event.data && event.data.content;
        if (!Array.isArray(content)) continue;
        const textPart = content
          .filter((block) => block && block.type === "text" && typeof block.text === "string")
          .map((block) => block.text)
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();
        if (textPart) firstUser = textPart.slice(0, 40);
      } catch {
        /* 坏行跳过 */
      }
    }
  }
  return firstUser;
}

/** 会话标题：投影缓存优先，老会话回读会话文件 */
function sessionTitleOf(id, sessionDir) {
  const cached = readCachedSessionTitle(id);
  if (cached) return cached;
  if (sessionDir) {
    const fromFile = readTitleFromSessionFile(sessionDir);
    if (fromFile) return fromFile;
  }
  return "";
}

/** 在 <DSH_HOME>/sessions/<工作区目录>/ 下找会话目录（目录名可能带或不带 session- 前缀） */
function findSessionDirectory(id) {
  const bare = String(id).replace(/^session-/, "");
  const names = [String(id), bare, "session-" + bare];
  try {
    for (const workspaceDir of fs.readdirSync(ARCHIVE_SESSIONS_ROOT, { withFileTypes: true })) {
      if (!workspaceDir.isDirectory()) continue;
      for (const name of names) {
        const candidate = path.join(ARCHIVE_SESSIONS_ROOT, workspaceDir.name, name);
        try {
          if (fs.statSync(candidate).isDirectory()) return realPathInside(ARCHIVE_SESSIONS_ROOT, candidate).candidateReal;
        } catch {
          /* 不存在则试下一个名字 */
        }
      }
    }
  } catch {
    /* 会话根目录不可读 */
  }
  return "";
}

function statSummary(targetPath) {
  try {
    const stat = fs.statSync(targetPath);
    return { sizeBytes: stat.isDirectory() ? 0 : stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return { sizeBytes: 0, mtimeMs: 0 };
  }
}

/** 路径守卫：只放行 <DSH_HOME>/sessions 之下的路径（含根本身） */
function resolveArchivePath(targetPath) {
  const root = path.resolve(ARCHIVE_SESSIONS_ROOT);
  const raw = String(targetPath || "").trim();
  const resolved = raw ? path.resolve(raw) : root;
  const rel = path.relative(root, resolved);
  const escapes = rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel);
  if (escapes) {
    const err = new Error("只允许浏览 DSH 会话目录（归档会话数据源）：" + resolved);
    err.code = "OUT_OF_SCOPE";
    throw err;
  }
  return resolved;
}

/** 列出一层目录（前端「已归档会话」页懒加载用） */
function listArchiveDirectory(targetPath) {
  let dir = resolveArchivePath(targetPath);
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    const err = new Error("目录不存在：" + dir);
    err.code = "NOT_FOUND";
    throw err;
  }
  if (!stat.isDirectory()) throw new Error("不是目录：" + dir);
  dir = realPathInside(ARCHIVE_SESSIONS_ROOT, dir).candidateReal;
  const MAX_ENTRIES = 500;
  let dirents = [];
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    const err = new Error("读取目录失败：" + String((e && e.message) || e));
    err.code = "READ_FAILED";
    throw err;
  }
  const truncated = dirents.length > MAX_ENTRIES;
  if (truncated) dirents = dirents.slice(0, MAX_ENTRIES);
  const entries = dirents.map((dirent) => {
    const childPath = path.join(dir, dirent.name);
    const summary = statSummary(childPath);
    return {
      name: dirent.name,
      path: childPath,
      kind: dirent.isDirectory() ? "directory" : "file",
      sizeBytes: summary.sizeBytes,
      mtimeMs: summary.mtimeMs,
    };
  });
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    return a.name.localeCompare(b.name, "zh");
  });
  return { path: dir, root: path.resolve(ARCHIVE_SESSIONS_ROOT), entries, truncated };
}

/** 「已归档会话」页根数据：归档会话清单 + 数据源路径 + 未连接备份的说明 */
function archiveRootsSnapshot() {
  const ids = readArchivedSessionIds();
  const archived = [];
  for (const id of ids) {
    const dir = findSessionDirectory(id);
    if (!dir) continue;
    let sizeBytes = 0;
    try {
      for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!dirent.isFile()) continue;
        try {
          sizeBytes += fs.statSync(path.join(dir, dirent.name)).size;
        } catch {
          /* 单个文件读取失败不阻塞 */
        }
      }
    } catch {
      /* 目录不可读则大小计 0 */
    }
    const summary = statSummary(dir);
    archived.push({
      id,
      title: sessionTitleOf(id, dir) || id,
      dir,
      workspace: path.basename(path.dirname(dir)),
      sizeBytes,
      mtimeMs: summary.mtimeMs,
    });
  }
  archived.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  const backup = backupSnapshot();
  return {
    sessionsRoot: path.resolve(ARCHIVE_SESSIONS_ROOT),
    backupRoot: backup.dir,
    backupConnected: false,
    backupEnabled: backup.enabled,
    backupSource: backup.source,
    backupWritable: backup.writable,
    backupExists: backup.exists,
    backupDefaultDir: backup.defaultDir,
    backupEnvKey: backup.envKey,
    backupConfigPath: backup.configPath,
    backupConfiguredDir: backup.configDir,
    backedUpCount: backup.backedUp,
    archivedCount: archived.length,
    archivedSessionTotal: ids.length,
    archived,
  };
}

/**
 * 各平台「在文件管理器中打开」的命令（纯函数，方便跨平台单测）：
 *   - macOS：目录 `open`，文件 `open -R`（Finder 定位）；
 *   - Windows：explorer.exe，目录直接打开，文件 /select, 定位；
 *   - Linux：xdg-open，文件打开所在目录。
 */
function buildOpenPathCommand(resolved, isDir, platform = process.platform) {
  if (platform === "darwin") {
    return { command: "open", args: isDir ? [resolved] : ["-R", resolved] };
  }
  if (platform === "win32") {
    return { command: "explorer.exe", args: isDir ? [resolved] : ["/select,", resolved] };
  }
  return { command: "xdg-open", args: [isDir ? resolved : path.dirname(resolved)] };
}

/** 在系统文件管理器中打开归档会话目录（或定位文件）；路径守卫同浏览接口 */
function openPathInExplorer(targetPath) {
  let resolved = resolveArchivePath(targetPath);
  if (!fs.existsSync(resolved)) throw new Error("路径不存在：" + resolved);
  const isDir = fs.statSync(resolved).isDirectory();
  resolved = realPathInside(ARCHIVE_SESSIONS_ROOT, resolved).candidateReal;
  const { command, args } = buildOpenPathCommand(resolved, isDir);
  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  // spawn 失败（ENOENT 等）以异步 error 事件上报；不监听会变成未捕获异常，杀死宿主进程。
  child.on("error", (error) => {
    log("open in file manager failed (" + command + "): " + String((error && error.message) || error));
  });
  child.unref();
  log("file manager opened: " + resolved + (isDir ? " (dir)" : " (select file)"));
  return { ok: true, opened: resolved, kind: isDir ? "directory" : "file" };
}

// ================= HTTP 工具 =================
/** 本插件的接口只服务回环地址上的 DSH Web；拒绝被 DNS rebinding 或跨站页面借用。 */
function isLoopbackHost(hostHeader) {
  const raw = String(hostHeader || "").trim().toLowerCase();
  if (!raw) return false;
  try {
    const u = new URL("http://" + raw);
    if (u.username || u.password || u.pathname !== "/" || u.search || u.hash) return false;
    return u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  } catch {
    return false;
  }
}

function isLoopbackAddress(rawAddress) {
  let raw = String(rawAddress || "").trim().toLowerCase();
  if (!raw) return false;
  const zone = raw.indexOf("%");
  if (zone >= 0) raw = raw.slice(0, zone);
  if (raw === "::1" || raw === "0:0:0:0:0:0:0:1") return true;
  if (raw.startsWith("::ffff:")) raw = raw.slice(7);
  const parts = raw.split(".");
  if (parts.length !== 4 || parts[0] !== "127") return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

function isTrustedLocalRequest(req) {
  // Host/Origin 可由远程客户端伪造；真正的本机边界还必须检查 TCP 对端地址。
  // 仅回环 socket 可用；本机反向代理连接仍来自回环，同样不受影响。
  const remote = req && req.socket ? req.socket.remoteAddress : "";
  if (!isLoopbackAddress(remote)) return false;
  const host = String((req && req.headers && req.headers.host) || "").trim();
  if (!isLoopbackHost(host)) return false;
  const origin = req.headers && req.headers.origin;
  if (origin !== undefined) {
    try {
      const o = new URL(String(origin));
      if ((o.protocol !== "http:" && o.protocol !== "https:") || o.host.toLowerCase() !== host.toLowerCase()) return false;
    } catch {
      return false;
    }
  }
  const site = String((req.headers && req.headers["sec-fetch-site"]) || "").toLowerCase();
  if (site && site !== "same-origin" && site !== "none") return false;
  return true;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  try {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    res.end(body);
  } catch {
    /* 写响应失败忽略 */
  }
}

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    const fail = (e, destroy = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (destroy) { try { req.destroy(); } catch { /* ignore */ } }
      reject(e);
    };
    const timer = setTimeout(() => fail(new Error("request body timeout"), true), 5000);
    req.on("data", (c) => {
      if (settled) return;
      size += c.length;
      if (size > limit) {
        fail(new Error("request body too large"), true);
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (settled) return;
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        settled = true;
        clearTimeout(timer);
        resolve(value);
      } catch (e) {
        fail(e);
      }
    });
    req.on("error", (e) => fail(e));
    req.on("aborted", () => fail(new Error("request aborted")));
  });
}

// ================= 归档入口接管 =================
/** 包装宿主归档入口：任何来源的归档成功 → 立即安排备份 */
function wrapArchiveRegistry(ctx) {
  try {
    const wrap = (attempt = 0) => {
      const reg = typeof ctx.get === "function" ? ctx.get("workspaceRegistry") : undefined;
      if (reg && typeof reg.archiveSession === "function" && !reg.__easy2restartWrapped) {
        const original = reg.archiveSession.bind(reg);
        reg.archiveSession = async function easy2restartArchive(sessionId, options) {
          // 本插件不允许以「停止活动再归档」绕过活动保护。即使旧版原生确认框
          // 或其他调用方仍传 stopActivity:true，也只以普通归档请求交给宿主；
          // 宿主会在写入任何归档状态之前再次检查活动并拒绝。
          const safeOptions = { ...(options && typeof options === "object" ? options : {}), stopActivity: false };
          const result = await original(sessionId, safeOptions);
          bootMark("archive-event " + sessionId);
          scheduleBackup(sessionId, "archive-event");
          return result;
        };
        reg.__easy2restartWrapped = original;
        bootMark("workspaceRegistry wrapped");
        log("已接管 workspaceRegistry.archiveSession（归档成功即备份）");
      } else if (attempt < 30) {
        setTimeout(() => wrap(attempt + 1), 1000);
      } else {
        bootMark("workspaceRegistry service not found");
        log("警告: 未找到 workspaceRegistry 服务，归档事件驱动不可用");
      }
    };
    wrap();
  } catch (e) {
    bootMark("wrap failed: " + (e && e.message));
  }
}

// ================= 插件入口 =================
export function apply(ctx) {
  bootMark("apply-called");
  try {
    const cm = typeof ctx.get === "function" ? ctx.get("clientModules") : undefined;
    let pathRes = "(no clientModules)";
    if (cm && typeof cm.clientPath === "function") {
      pathRes = String(cm.clientPath(NS) ?? "(null)");
    }
    bootMark("clientPath=" + pathRes);
  } catch (e) {
    bootMark("clientModules check fail: " + (e && e.message ? e.message : String(e)));
  }

  // 归档事件驱动 + 启动补扫（插件加载前可能已有归档未备份）
  wrapArchiveRegistry(ctx);
  setTimeout(() => {
    catchUp("plugin-startup").catch((e) => log("启动补扫失败: " + e.message));
  }, 5000);

  ctx.effect(() => {
    if (!ctx.webServer || typeof ctx.webServer.register !== "function") return;
    const route = (p, handler) =>
      ctx.effect(
        () =>
          ctx.webServer.register({
            kind: "exact",
            path: `${API_PREFIX}${p}`,
            handler: async (req, res) => {
              // 最外层统一校验，避免单个路由遗漏 Origin/Host/CSRF 边界。
              if (!isTrustedLocalRequest(req)) {
                return sendJson(res, 403, {
                  ok: false,
                  code: "UNTRUSTED_LOCAL_REQUEST",
                  message: "仅接受本机回环地址上的同源请求",
                });
              }
              if (req.method === "POST") {
                const contentType = String((req.headers && req.headers["content-type"]) || "").split(";")[0].trim().toLowerCase();
                if (contentType !== "application/json") {
                  return sendJson(res, 415, {
                    ok: false,
                    code: "JSON_REQUIRED",
                    message: "POST 请求必须使用 application/json",
                  });
                }
              }
              try {
                return await handler(req, res);
              } catch (e) {
                diagWrite(`route ${p} error: ${String((e && e.stack) || e)}`);
                if (!res.headersSent) {
                  return sendJson(res, 500, {
                    ok: false,
                    code: (e && e.code) || "INTERNAL_ERROR",
                    message: String((e && e.message) || e),
                  });
                }
              }
            },
          }),
        `${NS}: route ${p}`,
      );

    // ---------------- 重启 ----------------
    route("/health", (req, res) => {
      if (req.method !== "GET") return sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" });
      return sendJson(res, 200, { ok: true, name: NS, wrapped: true });
    });

    route("/state", (req, res) => {
      if (req.method !== "GET") return sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" });
      return sendJson(res, 200, { ok: true, data: readPending() });
    });

    route("/active", async (req, res) => {
      if (req.method !== "GET") return sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" });
      const url = new URL(req.url || "", "http://localhost");
      const sid = url.searchParams.get("sessionId");
      if (sid) {
        // 归档前询问单个会话：与 DSH 宿主使用同一个活动 waterfall。
        const detail = await querySessionActivity(ctx, sid);
        return sendJson(res, 200, {
          ok: true,
          active: detail.known && detail.active,
          known: detail.known,
          items: detail.items,
        });
      }
      const workspaceId = url.searchParams.get("workspaceId");
      if (workspaceId) {
        // 「归档工作区全部会话」必须覆盖该工作区每个会话，而不是只查当前窗口。
        try {
          const registryService = ctx.workspaceRegistry || (typeof ctx.get === "function" ? ctx.get("workspaceRegistry") : null);
          if (!registryService || typeof registryService.list !== "function") {
            return sendJson(res, 200, { ok: true, active: true, known: false, unknown: true, kinds: [], items: [] });
          }
          let listTimer;
          const workspaces = await Promise.race([
            Promise.resolve().then(() => registryService.list()),
            new Promise((_, reject) => { listTimer = setTimeout(() => reject(new Error("workspace list timed out")), 2000); }),
          ]).finally(() => clearTimeout(listTimer));
          const workspace = Array.isArray(workspaces)
            ? workspaces.find((entry) => entry && String(entry.id) === workspaceId)
            : null;
          if (!workspace || !Array.isArray(workspace.sessionIds)) {
            return sendJson(res, 200, { ok: true, active: true, known: false, unknown: true, kinds: [], items: [] });
          }
          const ids = workspace.sessionIds.map(String);
          const details = new Array(ids.length);
          let cursor = 0;
          await Promise.all(Array.from({ length: Math.min(8, ids.length) }, async () => {
            for (;;) {
              const index = cursor++;
              if (index >= ids.length) return;
              details[index] = { sessionId: ids[index], detail: await querySessionActivity(ctx, ids[index]) };
            }
          }));
          const known = details.every((entry) => entry.detail && entry.detail.known === true);
          const items = [];
          for (const entry of details) {
            for (const item of (entry.detail && entry.detail.items) || []) {
              items.push(Object.assign({ sessionId: entry.sessionId }, item));
            }
          }
          return sendJson(res, 200, {
            ok: true,
            active: !known || items.length > 0,
            known,
            unknown: !known,
            kinds: [...new Set(items.map((item) => item.kind))],
            items,
          });
        } catch {
          return sendJson(res, 200, { ok: true, active: true, known: false, unknown: true, kinds: [], items: [] });
        }
      }
      const runtime = await collectRunningActivity(ctx);
      return sendJson(res, 200, {
        ok: true,
        // 未知也按不可重启处理；known:false 让界面给出准确的提示。
        active: !runtime.known || runtime.active,
        known: runtime.known,
        unknown: runtime.unknown,
        kinds: runtime.kinds,
        items: runtime.items,
      });
    });

    route("/restart", async (req, res) => {
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" });
      if (restartInFlight) {
        // 已交给 helper 后若它明确失败（或超过最坏运行预算仍无结果），解除本实例的单飞锁并允许重新检查、重试。
        // 正在检查活动的请求（acceptedAt=0）不适用，避免把并发请求误判成失败而重复调度。
        let helper = null;
        if (restartAcceptedAt > 0) helper = restartStatusSnapshot();
        const helperState = helper ? String(helper.state || "").toLowerCase() : "";
        const sameInstance = helper && helper.mainPid === process.ppid;
        const explicitlyFailed = sameInstance && ["failed", "error", "cancelled"].includes(helperState);
        const stale = restartAcceptedAt > 0 && Date.now() - restartAcceptedAt > 90000 && helperState !== "success";
        if (explicitlyFailed || stale) {
          restartInFlight = false;
          restartAcceptedAt = 0;
          clearPending();
        } else {
          return sendJson(res, 409, {
            ok: false,
            code: "RESTART_IN_FLIGHT",
            message: "重启已在安排中，请勿重复点击",
            helperState: helperState || undefined,
          });
        }
      }
      restartInFlight = true;
      let pendingWritten = false;
      let restartAccepted = false;
      const mainId = process.ppid;
      try {
      let payload;
      try {
        payload = await readBody(req);
      } catch {
        return sendJson(res, 400, { ok: false, code: "BAD_BODY" });
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return sendJson(res, 400, { ok: false, code: "BAD_BODY" });
      }
      const sessionId = typeof payload.sessionId === "string" && payload.sessionId.length > 0 ? payload.sessionId.slice(0, 200) : null;
      const text = typeof payload.text === "string" && payload.text.length > 0 ? payload.text.slice(0, 200) : "重启完成";
      // 服务端再次检查，不能依赖前端置灰或调用方自觉。
      const runtime = await collectRunningActivity(ctx);
      if (!runtime.known || runtime.active) {
        return sendJson(res, 409, {
          ok: false,
          code: runtime.known ? "DSH_ACTIVE" : "ACTIVITY_UNKNOWN",
          message: runtime.known ? "DSH 中还有活动内容，当前禁止重启" : "无法确认 DSH 是否空闲，为保护任务当前禁止重启",
          activity: runtime,
        });
      }
      if (!writePending({ sessionId, text, at: new Date().toISOString() })) {
        return sendJson(res, 500, { ok: false, code: "PENDING_WRITE_FAILED", message: "无法写入重启待办文件" });
      }
      pendingWritten = true;
      diagWrite("restart-request sessionId=" + sessionId);
      const scheduled = await restartScheduler(mainId, process.execPath);
      diagWrite("scheduleRestart returned " + JSON.stringify(scheduled));
      if (!scheduled.ok) {
        clearPending();
        pendingWritten = false;
        const detail = scheduled.detail || "重启助手未能启动";
        writeRestartStatus({ state: "failed", phase: "launch-failed", message: detail, mainPid: mainId, forced: false });
        return sendJson(res, 503, { ok: false, scheduled: false, code: "RESTART_SCHEDULE_FAILED", message: detail });
      }
      // 一旦交给 helper，本宿主实例直到退出都不再接受第二个重启请求，避免重复调度。
      restartAccepted = true;
      restartAcceptedAt = Date.now();
      return sendJson(res, 200, { ok: true, scheduled: true, mainPid: mainId, helperState: scheduled.helperState });
      } finally {
        if (!pendingWritten && !res.headersSent) clearPending();
        if (!restartAccepted) restartInFlight = false;
      }
    });

    route("/restart-status", (req, res) => {
      if (req.method !== "GET") return sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" });
      return sendJson(res, 200, { ok: true, data: restartStatusSnapshot(), currentMainPid: process.ppid });
    });

    route("/clear", async (req, res) => {
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" });
      try {
        await readBody(req);
      } catch {
        /* 忽略请求体 */
      }
      clearPending();
      return sendJson(res, 200, { ok: true });
    });

    // ---------------- 诊断 ----------------
    route("/diag", async (req, res) => {
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" });
      let payload;
      try {
        payload = await readBody(req);
      } catch {
        payload = {};
      }
      const rawMsg = typeof payload?.msg === "string" ? payload.msg : JSON.stringify(payload);
      const msg = String(rawMsg == null ? "" : rawMsg).replace(/[\r\n]+/g, " ").slice(0, 2000);
      bootMark("client: " + msg.slice(0, 500));
      diagWrite("client: " + msg);
      return sendJson(res, 200, { ok: true });
    });

    // ---------------- 备份 ----------------
    route("/status", (req, res) => {
      if (req.method !== "GET") return sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" });
      try {
        const st = loadState();
        return sendJson(res, 200, { ok: true, backedUp: Object.keys(st.sessions).length, updatedAt: st.updatedAt });
      } catch (e) {
        return sendJson(res, 500, { ok: false, code: "STATUS_FAILED", message: String((e && e.message) || e) });
      }
    });

    route("/scan", async (req, res) => {
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" });
      try {
        const count = await catchUp("manual-scan");
        return sendJson(res, 200, { ok: true, count });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e && e.message });
      }
    });

    // ---------------- 备份设置（右侧栏「已归档会话」页里可改） ----------------
    route("/backup", async (req, res) => {
      if (req.method === "GET") {
        try {
          return sendJson(res, 200, { ok: true, data: backupSnapshot() });
        } catch (e) {
          return sendJson(res, 500, { ok: false, code: "BACKUP_SNAPSHOT_FAILED", message: String((e && e.message) || e) });
        }
      }
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" });
      let payload;
      try {
        payload = await readBody(req);
      } catch {
        return sendJson(res, 400, { ok: false, code: "BAD_BODY" });
      }
      const hasEnabled = typeof payload?.enabled === "boolean";
      const hasDir = typeof payload?.dir === "string";
      if (!hasEnabled && !hasDir) {
        return sendJson(res, 400, { ok: false, code: "NOTHING_TO_SAVE", message: "需要 enabled 或 dir 字段" });
      }
      const patch = {};
      if (hasEnabled) patch.enabled = payload.enabled;
      if (hasDir) {
        const dir = payload.dir.trim();
        // 留空 = 回到内置默认；非空目录必须来自原生目录选择器（或当前已生效配置）。
        // 在探测/创建任何路径之前先做边界检查，禁止 HTTP 调用方把备份指向任意磁盘位置。
        if (dir) {
          if (dir.length > 4096 || dir.includes("\0") || !path.isAbsolute(dir) || !isBackupDirChangeAllowed(dir, backupSetting())) {
            return sendJson(res, 403, {
              ok: false,
              code: "BACKUP_DIR_NOT_APPROVED",
              message: "请通过本机目录选择器选择备份文件夹；不接受由请求直接指定的新路径",
            });
          }
          const probe = probeBackupDir(dir);
          if (!probe.ok) {
            return sendJson(res, 400, {
              ok: false,
              code: "BACKUP_DIR_UNWRITABLE",
              message: probe.reason || "目录不可写",
              data: probe,
            });
          }
          patch.dir = probe.path;
        } else {
          patch.dir = "";
        }
      }
      try {
        // 这是用户在引导弹窗或备份设置里做出的明确选择，本次操作即完成引导。
        patch.onboardingDone = true;
        writeBackupConfig(patch);
      } catch (e) {
        return sendJson(res, 500, { ok: false, code: "CONFIG_WRITE_FAILED", message: String((e && e.message) || e) });
      }
      const snap = backupSnapshot();
      log(
        "备份设置已更新: enabled=" +
          String(snap.enabled) +
          " dir=" +
          snap.dir +
          " source=" +
          snap.source +
          (hasDir ? " (目录已探测可写)" : ""),
      );
      return sendJson(res, 200, { ok: true, data: snap });
    });

    route("/backup/pick", async (req, res) => {
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" });
      let payload = {};
      try {
        payload = await readBody(req);
      } catch {
        payload = {};
      }
      const current = typeof payload?.current === "string" && payload.current ? payload.current : backupSetting().dir;
      const picked = await pickBackupDirectory(current);
      if (!picked) return sendJson(res, 200, { ok: true, data: { cancelled: true, dir: "" } });
      const probe = probeBackupDir(picked);
      if (probe.ok && probe.path) rememberPickedBackupDir(probe.path);
      return sendJson(res, 200, {
        ok: true,
        data: { cancelled: false, dir: probe.path || picked, probe },
      });
    });

    // ---------------- 右侧栏「已归档会话」 ----------------
    route("/archive/roots", (req, res) => {
      if (req.method !== "GET") return sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" });
      try {
        return sendJson(res, 200, { ok: true, data: archiveRootsSnapshot() });
      } catch (e) {
        return sendJson(res, 500, {
          ok: false,
          code: "ARCHIVE_ROOTS_FAILED",
          message: String((e && e.message) || e),
        });
      }
    });

    route("/archive/ls", (req, res) => {
      if (req.method !== "GET") return sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" });
      try {
        const url = new URL(req.url || "", "http://localhost");
        return sendJson(res, 200, { ok: true, data: listArchiveDirectory(url.searchParams.get("path") || "") });
      } catch (e) {
        const status = e && e.code === "OUT_OF_SCOPE" ? 403 : 500;
        return sendJson(res, status, {
          ok: false,
          code: (e && e.code) || "ARCHIVE_LIST_FAILED",
          message: String((e && e.message) || e),
        });
      }
    });

    route("/archive/open", async (req, res) => {
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED" });
      try {
        const payload = await readBody(req);
        return sendJson(res, 200, { ok: true, data: openPathInExplorer(payload && payload.path) });
      } catch (e) {
        const status = e && e.code === "OUT_OF_SCOPE" ? 403 : 500;
        return sendJson(res, status, {
          ok: false,
          code: (e && e.code) || "OPEN_FAILED",
          message: String((e && e.message) || e),
        });
      }
    });
  });
}

/**
 * 内部导出：供离线自检 / 诊断脚本直接验证宿主半侧，
 * 不参与插件运行（apply 才是入口）。
 */
export const __internals = {
  // 重启
  scheduleRestart,
  setRestartSchedulerForTest,
  collectRunningActivity,
  querySessionActivity,
  readRestartStatus,
  writeRestartStatus,
  isLoopbackHost,
  isTrustedLocalRequest,
  macAppBundleFromExecutable,
  buildMacRestartScript,
  readPending,
  writePending,
  clearPending,
  hasActiveAgentSessions,
  // 备份
  loadState,
  buildSessionIndex,
  backupArchivedSession,
  scheduleBackup,
  catchUp,
  // 备份设置
  DEFAULT_BACKUP_DIR,
  defaultBackupDirFor,
  backupSetting,
  backupPaths,
  backupSnapshot,
  readBackupConfig,
  writeBackupConfig,
  probeBackupDir,
  isBackupDirChangeAllowed,
  readPickedBackupDirs,
  rememberPickedBackupDir,
  isPathInside,
  realPathInside,
  isSafeBackupFolderName,
  pickBackupDirectory,
  buildMacPickFolderScript,
  buildWindowsPickFolderScript,
  // 已归档会话浏览
  archiveRootsSnapshot,
  listArchiveDirectory,
  resolveArchivePath,
  buildOpenPathCommand,
  openPathInExplorer,
};

/** 兼容旧名（safe-archive 的自检脚本按这个名字取） */
export const __archiveInternals = {
  archiveRootsSnapshot,
  listArchiveDirectory,
  resolveArchivePath,
  openPathInExplorer,
};
