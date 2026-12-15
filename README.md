<div align="center">
  <img src="https://raw.githubusercontent.com/SMPcosy/dsh-easy2restart/main/icon.png" width="104" height="104" alt="dsh-easy2restart icon" />
  <h1>dsh-easy2restart</h1>
  <p><strong>DeepSeek Harness 的重启与安全归档插件</strong><br />
  有活动就不打断；空闲时才重启。归档前先确认，备份由你决定。</p>
  <p>
    <img alt="Version 0.4.2" src="https://img.shields.io/badge/version-0.4.2-2F6F62?style=flat-square" />
    <img alt="DSH 0.3.0-rc.2" src="https://img.shields.io/badge/DSH-0.3.0--rc.2-4C6EF5?style=flat-square" />
    <img alt="Platform Windows / macOS" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-2F6F62?style=flat-square" />
    <img alt="Node.js 22 or later" src="https://img.shields.io/badge/node-%E2%89%A522-2F6F62?style=flat-square" />
    <img alt="License MIT" src="https://img.shields.io/badge/license-MIT-2F6F62?style=flat-square" />
  </p>
</div>

> [!IMPORTANT]
> **0.4.2 在 0.4.0 安全与交互改造的基础上，合并了 Windows 与 macOS 的真机重启修复。** 旧版“活动时倒计时后停止并归档”和“直接强杀重启”已移除。有活动、或无法确认是否空闲时，归档与重启都会被拒绝，绝不自动停止任务。本次修复：Windows 重启后的残留控制台不再牵连新 DSH；macOS 新进程校验不再被 `ps` 截断，helper 退出时自动卸载 launchctl job，消除重复弹窗。

## 这个插件做什么

| 场景 | 0.4.2 的做法 |
| --- | --- |
| **首次启用** | 询问一次是否开启“会话归档备份”：开启时用系统原生选择器选目录，验证可写后保存；暂不开启也会记住，之后可在右侧栏修改。 |
| **归档会话** | 先弹确认框，写明备份开关与目标；有活动或状态未知时拒绝归档；只有宿主真正归档成功才安排备份。 |
| **重启 DSH** | 只有全局空闲时按钮才可用；单击提示、双击提交。helper 先请求优雅退出，有界等待后才清理并核验旧进程，再启动并检查新进程；失败会弹窗。 |

## 安装

**要求**：DeepSeek Harness 桌面版 `0.3.0-rc.2`（其他 DSH 版本未验证）· Node.js ≥ 22（DSH 已内置）。平台与验收范围见[兼容性与验证](#兼容性与验证)。

### npm

> 已发布到 npm，可直接安装；离线环境或需要固定 tarball 时，可使用下方的 Release 附件。

```bash
dsh plugin --profile desktop add dsh-easy2restart@0.4.2
```

### GitHub Release 或本地 tgz（离线 / 手动安装）

从 [Releases](https://github.com/SMPcosy/dsh-easy2restart/releases) 下载 `dsh-easy2restart-0.4.2.tgz`，在 DSH「插件管理」中选择该文件安装；或执行：

```bash
dsh plugin --profile desktop add ./dsh-easy2restart-0.4.2.tgz
```

Release 附件 `dsh-easy2restart-0.4.2.tgz` 的 SHA-256 记录在该 [Release](https://github.com/SMPcosy/dsh-easy2restart/releases/tag/v0.4.2) 的发布说明中（避免 README 自引用导致 tarball 哈希漂移）。

> [!TIP]
> 请带版本号安装。pnpm 的 `minimumReleaseAge` 可能让裸包名暂时解析到旧版；安装后在插件管理里确认版本为 `0.4.2`。若管理器要求，按提示重启 DSH 使新插件生效。

安装并打开界面后，全新配置会看到一次「会话归档备份」询问；已有配置不会被覆盖，所以老用户不会再次被引导打断。

## 核心功能

### 首次启用：一次询问，选择权在你

- 全新配置首次打开界面时，出现「会话归档备份」询问框：
  - **开启并选择文件夹**：调用系统原生目录选择器；选中目录通过可写探测后才保存并开启。
  - **暂不开启**：记住选择，之后不再反复弹窗；归档照常可用，只是不自动创建备份副本。
- 已有配置保持不变；环境变量覆盖时，界面只读并显示配置来源。
- 随时可以到右侧栏 **已归档会话 → 自动备份** 修改开关与目录。

### 归档：先确认，活动时拒绝，不自动停任务

- 单会话、全部会话等归档入口都会先出现确认框，明确显示自动备份是否开启及目标目录；关闭备份时会醒目提醒本次不会生成副本。
- 客户端先检查活动，Host 调度前再通过 `workspace/session-activity` waterfall 检查一次；**有活动或检查异常就拒绝归档**，不提供“强制停止并归档”选项，并固定传入 `stopActivity: false`。
- 只有宿主实际归档成功才安排备份。备份包含会话文件、附件、标题缓存与元数据；启动后会补扫，也可手动扫描处理历史遗漏。
- 右侧栏「已归档会话」是只读浏览器，浏览的是 DSH 会话目录，不是备份副本；可调用系统文件管理器打开。路径越界、符号链接逃逸和非法归档名由后端拒绝。

### 重启：空闲时双击，全程回报真实状态

- 侧边栏按钮只在**所有已知会话与任务均空闲**时可用。正在执行、等待审批/回答、收尾、后台任务未结束，或无法取得可靠状态时都会置灰；悬停或键盘聚焦可以查看原因。
- 单击只提示“再次点击确认”，不会重启；有效双击才发送请求，重启进行中再次点击会被拒绝。Host 在调度前重新检查活动，活动或未知状态返回 `409`，不依赖前端置灰。
- helper 独立于当前 DSH 进程树运行，先请求优雅退出；只有有界等待超时后，才清理剩余进程，并再次核验旧目标全部消失后才重新启动：

| 平台 | 启动 helper | 优先退出方式 | 超时兜底与重启 |
| --- | --- | --- | --- |
| **Windows** | 临时计划任务启动 PowerShell helper | 向 DSH 窗口发送 `WM_QUERYENDSESSION` / `WM_ENDSESSION` 并等待 | 按进程树清理并核验，再启动 DSH，检查新进程 |
| **macOS** | `launchctl submit` 启动独立 shell helper | `osascript` 请求应用正常退出并等待 | 按父子关系清理并核验，再 `open -na` 重启并检查新进程 |

- helper 将阶段写入状态文件，失败时会尝试弹原生错误框。前端轮询真实状态：明确失败或 95 秒仍无结论时显示失败弹窗并允许重试；Host 的 90 秒 watchdog 也会把悬空状态落为失败并清理待办。
- “已提交重启”不等于“已成功”：只有 helper 回报的结果才算数。

## 安全设计

- **本机请求边界**：统一前缀 `/api/dsh-easy2restart` 下的所有插件路由要求请求来自回环 socket，校验 `Host`、`Origin` / `Fetch-Metadata`；有副作用的请求只允许 JSON `POST`，不开放任意跨域调用。
- **目录与文件边界**：备份目录只能由系统原生选择器选定，结果绑定到后端短时票据；保存前还要通过根目录可写探测，不能通过 JSON 任意写入路径。归档浏览、打开与备份扫描都限制在各自允许的根内。
- **保守的可用性判断**：活动检测综合会话回合、子代理、后台任务、Workspace 活动与 jobs；缺失、异常或未知状态按“不可归档 / 不可重启”处理（fail-closed）。
- **本地优先**：备份、状态与日志只保存在本机；不包含遥测，不上传会话内容。运行日志位于 `~/.dsh/storages/dsh-easy2restart/` 及配置的备份根目录。

## 兼容性与验证

| 项目 | 结果 |
| --- | --- |
| DSH Desktop | `0.3.0-rc.2` 是唯一验证目标；其他 DSH 版本未作兼容承诺 |
| 插件离线自检 | **15/15 通过**：路由与本机防护、活动 fail-closed、归档禁止 `stopActivity` 绕过、仅成功才备份、目录白名单、恶意归档名、重启拒绝/重放阻止、macOS launchd 调度、客户端引导与流程结构 |
| 平台单测 | **14 项**：macOS 可全跑（含 `/bin/sh -n`）；Windows 默认 11 通过、3 跳过（`/bin/sh` 相关），提供 Git `sh`/`awk` 时 13 通过、1 跳过。新增 macOS 快照解析 fixture、launchctl 清理成功/失败/no-op 行为测试与列序回归断言 |
| Windows helper 隔离自测 | **7/7 通过**（仅操作临时 dummy 进程）：优雅退出、超时整树清理、重父化/晚生孤儿、主进程先退但后代残留、启动即退出、清理后重开失败、受保护祖先拒绝 |
| macOS | 重启成功路径已在真机验证（Apple Silicon / macOS 27.0 / DSH Desktop 0.3.0-rc.2）：旧主进程优雅退出，新进程被识别，`state: success`、`forced: false`，`launchctl` 无残留 job；**超时强制清理分支与目录选择器未在 Mac 实机覆盖**，强制清理前请先保存工作 |
| 真实双击重启 | 0.4.1 在 macOS 真机完成过一次成功重启；Windows 当前由 helper 隔离自测覆盖，自动化没有触发会关闭正在运行的 DSH 的真实重启，端到端需在保存工作、全局空闲时人工验收 |
| 安全边界 | 面向本机桌面用户的工具，不是多用户权限隔离或恶意高权限本地进程的沙箱 |

> [!WARNING]
> **重启不是无损事务。** 插件首选优雅退出；只有超时才按进程树/父子关系清理，这可能结束尚未保存的工作或第三方组件的运行状态。请先保存工作、确认全局空闲后再重启。活动检查与操作系统实际关闭之间仍存在极短的竞态窗口。

## 配置

优先级：**环境变量 > `~/.dsh/storages/dsh-easy2restart/config.json` > 默认值**。

| 设置 | 取值 | 说明 |
| --- | --- | --- |
| `DSH_EASY2RESTART_BACKUP` | `off` / `0` / `false` / `no` / `disable` / `none` | 环境层关闭自动备份，界面只读；归档仍可用 |
| `DSH_EASY2RESTART_BACKUP_DIR` | 绝对目录路径 | 环境层指定备份目录并覆盖界面值，界面只读 |
| 配置文件 | `~/.dsh/storages/dsh-easy2restart/config.json` | 界面保存的开关、目标目录与首次引导完成状态 |

未开启自动备份时，插件不会自行开启。选择开启但没有自定义目录时使用平台默认目录：Windows 为 `%USERPROFILE%\DSH 归档备份`（若旧版 `F:\AI\会话归档备份\DSH` 仍存在则沿用），macOS 为 `~/DSH 归档备份`。修改备份目录只影响之后的归档，已有备份不会被搬动。

## 升级、迁移与卸载

- **从 0.3.0 / 0.4.0 / 0.4.1 升级**：安装 `0.4.2` 即可；已有配置、备份目录与历史备份格式兼容，已有备份不会移动。0.4.0 起不再有“活动时倒计时停止并归档”的行为，活动时一律拒绝归档与重启。0.4.1 未单独发布，其 macOS 修复已合并进 0.4.2。
- **旧包**：`dsh-plugin-easy2restart` 与 `dsh-plugin-safe-archive` 已停止更新并并入 `dsh-easy2restart`；状态文件、备份目录与配置沿用。详见 [RENAME.md](./RENAME.md)。
- **卸载**：

```bash
dsh plugin --profile desktop remove dsh-easy2restart
```

卸载后按管理器提示重启 DSH。备份目录、日志与 `config.json` 会保留在磁盘上，可自行决定是否删除。

## 相关文档

- [CHANGELOG.md](./CHANGELOG.md) — 版本变更与 0.4.2 修复说明
- [RENAME.md](./RENAME.md) — 旧包迁移与命名对照
- [LICENSE](./LICENSE) — MIT License

<details>
<summary><strong>开发与自测</strong></summary>

要求 Node.js ≥ 22。在插件目录运行：

```bash
# 插件离线自检 + 平台单测（npm test 执行的正是这两项）
node test/plugin.selftest.mjs
node --test test/platform.unit.test.mjs

# 仅 Windows：隔离 dummy 进程树的 helper 自测，不关闭当前 DSH
powershell -NoProfile -ExecutionPolicy Bypass -File restart/tests/restart-helper.selftest.ps1
```

也可以使用 `npm test`、`npm run test:helper:win`。`test/` 下另有旧版 macOS 端到端脚本，仅作历史参考，不是 0.4.2 的验收依据。
Windows 上若 Git Bash 不在默认路径，可把环境变量 `EASY2RESTART_SH` / `EASY2RESTART_AWK` 指向 `sh.exe` / `awk.exe` 以运行两项 macOS 行为测试。

| 文件 | 作用 |
| --- | --- |
| `lib/index.js` | 宿主插件：活动检测、归档与备份、安全路由、helper 调度、状态 watchdog |
| `lib/client.js` | Web 客户端：首次引导、重启按钮/悬浮提示/失败弹窗、归档确认与拦截、右侧栏 |
| `restart/restart.ps1`、`restart/restart-macos.sh` | Windows / macOS 独立重启 helper |
| `restart/tests/restart-helper.selftest.ps1` | Windows dummy 进程树隔离测试 |
| `test/plugin.selftest.mjs`、`test/platform.unit.test.mjs` | 插件离线自检、跨平台纯函数单测 |

</details>

---

<details>
<summary><strong>English</strong> — overview, install, and boundaries</summary>

**dsh-easy2restart 0.4.2** is a restart and safe-archive plugin for DeepSeek Harness Desktop, verified against DSH 0.3.0-rc.2. It keeps the 0.4.0 safety/interaction redesign and adds two real-device restart fixes: Windows relaunches DSH detached from the helper console, while macOS no longer truncates the process executable path in `ps` and removes its own launchctl job on helper exit so failed dialogs cannot loop.

### What it does

- **First-run backup onboarding** — new setups are asked once whether to enable session-archive backup. Enabling opens the native folder picker and saves only after a writable check; “Not now” is remembered. Existing settings are preserved and can be edited later in the right sidebar.
- **Archive guard** — every single/all archive entry asks for confirmation, showing whether auto-backup is on and where it goes. The client and host both check activity; an active or unknown state is refused, and tasks are never stopped automatically. Backup runs only after a successful host archive.
- **Idle-only restart** — the sidebar button is disabled with a tooltip whenever any known session or task is active or unknown. A single click asks for the second click; only an idle double-click submits, and the host re-checks. A detached helper requests graceful shutdown first, waits a bounded time, then cleans up and verifies the old process tree before relaunching and checking the new process. Failures reach the UI and a native error path.
- **Local-first safeguards** — loopback-only routes with Host / Origin / Fetch-Metadata checks, JSON POST for side effects, native-picker tickets for backup paths, writable probes, and root-confined file browsing, opening and scanning. No telemetry or uploads.

### Install

```bash
# npm
dsh plugin --profile desktop add dsh-easy2restart@0.4.2
```

Or install the `dsh-easy2restart-0.4.2.tgz` release asset from the DSH plugin manager or CLI. Pin the version: pnpm’s `minimumReleaseAge` can skip a fresh release. Restart DSH if the manager asks.

**Requirements and scope:** DSH Desktop 0.3.0-rc.2 (other versions unverified), Node.js 22 or later. Windows 11 is tested. The macOS happy-path restart was verified on Apple Silicon / macOS 27.0: the old main process exited gracefully, the new process was detected, `state: success`, `forced: false`, and no launchctl job remained. The forced-cleanup-after-timeout branch and the folder picker were not exercised on a real Mac.

> **A restart is not lossless.** The plugin tries graceful shutdown first; forced process-tree cleanup is a last-resort fallback after a timeout and can lose unsaved work. Save your work before restarting.

MIT licensed. See [CHANGELOG.md](./CHANGELOG.md), [RENAME.md](./RENAME.md), and [LICENSE](./LICENSE).

</details>
