# 更新日志｜Changelog

本文件记录面向用户的变更。版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## 0.4.2 — 2026-12-16

**重启稳定性修复版（Windows + macOS，合并未发布的 0.4.1 macOS 修复）**

### 修复

- **Windows：残留终端窗口连带关闭 DSH**：重启 helper 启动新实例时改用 `DETACHED_PROCESS`，并注入 `ELECTRON_NO_ATTACH_CONSOLE=1`，避免新 DSH 附着 helper 的控制台。helper 退出后终端窗口自动关闭，关闭残留窗口不再影响新实例。
- **macOS：新 DSH 已启动却被判失败**：macOS `ps` 会截断非最后一列，原先把 `comm` 放在中间只读回 `/Applications/De`。快照列序改为 `pid,ppid,lstart,stat,comm`，让可执行路径位于最后一列并按新列序解析，新进程校验恢复正常。
- **macOS：重启后弹窗循环、helper 反复拉起**：`launchctl submit` 提交的 job 在 helper 退出后仍留在 launchd，会被反复启动。退出 trap 现在按自身 PID 匹配 label，只卸载 `com.deepseek.dsh-easy2restart.*` 前缀的 job；成功、失败与错误退出路径都会执行。直接调用（无 job）时为无操作。

### 验证与边界

- macOS 真机（Apple Silicon / macOS 27.0 / DSH Desktop 0.3.0-rc.2）验证成功重启：旧主进程优雅退出，新进程 3 秒内被识别，`forced=false`，`launchctl list` 无残留 job；超时强制清理分支与目录选择器未在 Mac 实机覆盖。
- 平台单测增加 macOS 快照解析 fixture、launchctl 清理（成功/失败/no-op）行为测试与 trap 断言；Windows helper 隔离自测 7/7 通过。配置、备份与状态文件格式不变。

## 0.4.0 — 2026-12-16

**安全与交互改造版（Windows + macOS，以 DSH 0.3.0-rc.2 为验证目标）**

### 新增与变更

- **首次启用引导**：首次打开即询问是否开启“会话归档备份”；选择开启时进入原生目录选择，确认可写后保存；选择暂不开启会记录 onboarding 状态，不再反复弹窗。右侧栏仍可随时更改。
- **活动会话禁止归档**：按钮、菜单与“归档全部”入口均先经过确认；客户端与 Host 双重检查活动，异常亦拒绝，不自动停止任务、不传 `stopActivity: true`。归档成功才调度备份。
- **安全重启流程**：按钮按全局活动（会话回合、子代理、后台任务及未知状态）置灰并可悬停看原因；单击握手、空闲时双击才提交。Windows helper 先发优雅关闭窗口消息，macOS 先用 AppleScript 请求正常退出；有界等待后才清理并核验整个进程树，再重启与检查新进程。失败有原生弹窗与前端失败弹窗；调度、watchdog 与状态检查不再把“已提交”当作“已成功”。
- **路由与文件边界**：插件 HTTP 路由校验回环 socket、Host、Origin/Fetch Metadata 与请求方法；备份目录只接受原生选择器绑定的短时票据；备份扫描、归档浏览与打开添加根目录、路径穿越及符号链接防护。

### 兼容性与验收边界

- 保留配置、备份目录与历史备份格式；旧版保存的启用状态与目录按新校验规则读取。移除界面上的旧“倒计时停止并归档”语义。
- 当前工作机为 Windows：插件离线自检、平台单测与 Windows helper 隔离自测已执行；真实 DSH 重启需在空闲时由用户验收，macOS 仅静态与语法审查，未在 Mac 实机运行。

## 0.3.0 — 2026-12-15

**Windows + macOS 通用版**：同一份包按 `process.platform` 自动选择重启、选目录、文件管理器与默认备份目录实现。

### 新增

- **macOS 重启**：detached `/bin/sh` helper 用 `ps -axo pid=,ppid=` 逐层收集 DSH 主进程的后代并 `SIGKILL` 整棵树（跳过 helper 自己），主进程退出后 `open -a` 重新打开 `DeepSeek Harness.app`；过程写 `diag.log`，并监听 helper 的 `error` 事件。
- **macOS 文件夹选择器**：AppleScript `choose folder` 原生对话框；初始目录存在时作为 default location 传入。
- **跨平台默认备份目录**：macOS/Linux 为 `~/DSH 归档备份`；Windows 若原默认 `F:\AI\会话归档备份\DSH` 仍存在则沿用，否则为 `%USERPROFILE%\DSH 归档备份`。
- **文件管理器命令按平台生成**：macOS 目录用 `open`、文件用 `open -R`；Windows 保持 `explorer.exe` 与 `/select,`；Linux 保留 `xdg-open`。
- 新增 `test/platform.unit.test.mjs`（12 条跨平台纯函数单测）与 `test/macos-restart.e2e.mjs`（临时假进程树上的重启端到端验证，手动运行）。

### 修复

- **macOS 上打开归档目录会让宿主崩溃**：0.2.3 无条件 `spawn("explorer.exe")`，`ENOENT` 的 `error` 事件无人监听变成未捕获异常。现在按平台选命令并监听 `error`，失败只写日志。
- **macOS 上传目录树展开失败**：客户端原来用 `\` 拼接子目录路径；宿主列目录响应新增跨平台 `path` 字段，客户端优先使用它，fallback 也按路径分隔符判断。
- **非 Windows 平台误走 schtasks**：现在只有 `win32` 执行计划任务分支，其它平台返回未调度；客户端在 `scheduled === false` 时不会卡在「重启中」。
- **Windows 选目录中文路径可能乱码**：PowerShell 选目录脚本显式把 Console 输出编码设为 UTF-8，且保留路径单引号转义。

### 兼容性

- HTTP 路由、归档/备份数据格式、`config.json`、`_auto-backup-state.json` 均不变；已有 macOS 手工补丁升级后无需迁移数据。
- Windows 重启仍用 `restart/restart.ps1` + Task Scheduler；macOS 不再需要单独改 `node_modules`。
- 仍要求 Node.js ≥ 22；macOS 重启需要 `/bin/sh`、`ps`、`awk`、`open`（系统自带），选目录需要 `osascript`（系统自带）。

## 0.2.3 — 2026-10-31

0.2.2 发布后 10 分钟内实测到的安装口径问题，只改文档与安装命令，代码零改动。

### 修复

- **安装命令装不到最新版**：pnpm 的 `minimumReleaseAge`（默认 24 小时）会让裸包名跳过刚发布的版本——0.2.2 发布后立刻 `pnpm add dsh-easy2restart` 拿到的是 0.2.1（仍带那 5 个 bug）。README 中英安装命令改为钉住版本号，并说明原因与核对方法。
- 新增 `screenshots/`（6 张真实界面截图）与仓库根 `screenshots.json`，供插件市场详情页加载；README 中英各加截图墙。

### 兼容性

- 代码、接口、配置、状态文件与 0.2.2 完全一致。

## 0.2.2 — 2026-10-31

修 0.2.1 上线后从真实界面上发现的 5 处问题，无新功能、无接口变化。

### 修复

- **备份设置显示假状态（严重）**：右侧栏拉取归档清单时把 `/archive/roots` 的返回误当成 `/backup` 快照，导致「备份根目录」占位符里没有默认路径、状态行误报「目录还不存在」——即使备份盘正常可写。归档确认框同样受此影响，会写出「自动备份到：（未设置）」。现在两者各自读自己的接口，弹窗路径回退到默认目录。
- **「自动备份」卡片重复表达状态**：摘要行不再拼接「· 开启」，状态只由右侧徽章表达。
- **展开设置时出现双层边框**：收起态与展开态各自只保留一层卡片边界。
- **分段控件贴死卡片右边缘**：卡片行右侧内边距由 13px 提到 15px。
- **重启按钮禁用态像坏掉的方块**：禁用时保留 1px 淡色描边，只降对比不丢形状。

### 变更

- 展开态的「收起」按钮移到卡片底部的操作行（右对齐），不再作为独立整行按钮。

### 兼容性

- 配置、状态文件、接口全部不变；`GET /backup`、`POST /backup`、`POST /backup/pick` 行为与 0.2.1 一致。

---

## 0.2.1 — 2026-10-31

界面重做 + 自动备份可配置化。

### 新增

- **自动备份设置（右侧栏内可编辑）**：「已归档会话」页新增「自动备份」卡片，可开关自动备份、可改备份根目录（输入或系统文件夹对话框），保存前会建目录并写探针文件验证可写，不可写则红字报错且不落盘。
- **备份配置的优先级**：环境变量 `DSH_EASY2RESTART_BACKUP`（关）/ `DSH_EASY2RESTART_BACKUP_DIR`（目录）> `~/.dsh/storages/dsh-easy2restart/config.json` > 内置默认 `F:\AI\会话归档备份\DSH`。环境变量生效时界面只读并给出说明。
- **三条新接口**：`GET /backup`、`POST /backup`、`POST /backup/pick`。
- 右侧栏头部新增状态徽章：自动备份 / 备份关闭 / 备份不可写。
- `scripts/make-icon.py`：图标生成脚本（Pillow），输出 `icon.png` 与多尺寸预览。

### 变更

- **界面整体重做**：统一淡暖纸本配色与令牌层（纸 `#FBF6EC`、卡 `#FFFDF8`、墨 `#2A2119`、线 `#E5D8C4`、圆角 16/10），语义色只表达危险/警告/成功/信息。
- **图标全部改为内联 SVG**：重启按钮从位图 `⟳` 换成手绘缺口环 + 箭头；新增归档托盘、文件夹、警示图标。
- **插件图标重绘**：缺口环 + 箭头 + 青色归档托盘，16px 起可辨识。
- 归档确认框按备份开关换文案：开启时写出备份目录，关闭时红字提示不生成副本。
- 禁用态由透明度改为灰底 + 去阴影；报错位置从提示条改为字段下方；动效统一 120–300ms 并响应 `prefers-reduced-motion`。
- 精选列表行、树行改为可键盘聚焦并有可见焦点环。

### 修复

- 无 `F:` 盘的新机器上，备份失败只写日志、界面看不出问题：现在右侧栏会直接显示「备份不可写 / 目录不存在」，并给出一处可改的地方。

### 兼容性

- 旧版写下的 `_auto-backup-state.json`、`manifest.json`、`归档清单.md` 继续可用；备份去重记录不变。
- 未配置过备份的用户行为与 0.2.0 完全一致（默认目录仍是 `F:\AI\会话归档备份\DSH`）。

---

## 0.2.0 — 2026-10-30

改名 + 合并。

### 变更

- 包名与仓库名从 `dsh-plugin-easy2restart` 改为 **`dsh-easy2restart`**。
- 合并 `dsh-plugin-safe-archive` 的全部能力：安全归档确认框（会话活动时 10 秒倒计时）、归档即备份、右侧栏「已归档会话」页。
- 宿主接口前缀统一为 `/api/dsh-easy2restart`，状态目录统一为 `~/.dsh/storages/dsh-easy2restart`。
- 客户端注入扩展为 `@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-locale`、`@deepseek-ai/dsh-client-ui-sidebar-right`。

### 迁移

- 卸载旧包、安装新包即可；状态文件与备份目录完全兼容，无需迁数据。详见 [RENAME.md](./RENAME.md)。
