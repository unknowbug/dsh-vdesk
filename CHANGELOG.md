# 变更记录

版本号沿用 `bundle/package.json`（当前 `0.3.0`）。

## [0.3.0] — 2027-01-02

Wayland 后端（PR #1 by @XuanZhiYouXuan2025），并并入 v0.2.1 的会话隔离/泄漏校验语义。

### 新增

- 通用 headless wlroots（Sway）Wayland 后端 `bin/vdesk-wayland.mjs`：独立 `XDG_RUNTIME_DIR` 与私有 `dbus-daemon`，`WLR_BACKENDS=headless` + `WLR_RENDERER=pixman`，`xwayland disable`；清掉子进程的宿主 `WAYLAND_DISPLAY`/`WAYLAND_SOCKET`/`DISPLAY`
- `bin/vdesk.mjs` 按宿主自动分派：Wayland 宿主走 Wayland 后端，X11 宿主保持原 Xvfb 路径；`VDESK_BACKEND=x11|wayland|auto` 可覆盖（默认 auto）
- Wayland 后端适配 v0.2.0 的 16 个 `vdesk_*` 工具：窗口选择器与窗口作用域坐标、`wait`/`waitFor`、root 截图 + 裁剪与 JSON 元数据、`diff`、`trace`、DPI/输出 scale（`--dpi N`）、`window` 管理（floating move/resize/fill）、`env` 透传、`paste`（`wl-copy` + `wtype`）、私有 AT-SPI（`at-spi-bus-launcher` + `at-spi2-registryd` + `AT_SPI_BUS_ADDRESS`，窗口相对 extents 换算）、OCR 与 OCR 回退
- 浏览器隔离：Wayland 后端 Chromium 系注入独立 `--user-data-dir` 与 `--ozone-platform=wayland`；Firefox 系注入独立 `--profile`、`--new-instance`、`--no-remote`
- 测试：`scripts/wayland-selftest.sh`（20 项）与 `scripts/wayland-features.sh`（43 项，缺可选依赖时跳过对应节）；`bundle/index.js` 的描述与提示词改为双后端中立
- `bundle/package.json` 的 `engines.dsh` 由 `>=0.3.0 <0.6.0` 调整为 `>=0.3.0-rc.4 <0.6.0`（覆盖 `0.3.0-rc.4`；DSH 校验用 `semver.satisfies(..., { includePrerelease: true })`，原范围本来已覆盖 `0.4.1-alpha.*` 等 0.4/0.5 预发布）

### 修复

- Fedora 的 `/usr/bin/sway` 带 `cap_sys_nice=ep` 文件能力，进程的 `/proc/PID/environ` 连同一用户也不可读；Wayland `stop` 改为按唯一 Sway 配置路径、私有 bus 路径、wayvnc pid/参数及可读时的环境标记识别进程，避免漏杀 `sway`
- X11 相关回归脚本（`selftest.sh` / `regression.sh` / `browser-isolation.sh` / `features.sh`）显式设置 `VDESK_BACKEND=x11`，保证在 Wayland 宿主上手动运行 X11 回归时不会被自动分派到 Wayland 后端
- Wayland 状态下 `vdesk_atspi.py` 优先使用显式 `AT_SPI_BUS_ADDRESS`，并支持 `--rect-relative` 将窗口相对 extents 偏移到屏幕坐标；私有会话的 AT-SPI 守护进程由 CLI 直接启动，避开受限 D-Bus 激活环境
- Wayland 状态目录过深时 `dbus-daemon` 会触发 AF_UNIX socket 路径长度上限，README 记录并建议使用默认短路径

### 变更

- README 记录双后端架构、Wayland 依赖/工具映射/测试/已知限制，以及 v0.2.0 新能力在 Wayland 后端的实现差异（`window --maximize` 填满输出、Wayland 不做无窗口 Chromium 回收等）

### 并入 v0.2.1 语义（维护者合并时补充）

- Wayland `cmdLaunch`：接受 `--isolate-session`（后端恒为私有会话）、`--no-verify`、`--verify-ms`；返回 JSON 增加 `isolated: true` 与 `session {address, runtimeDir}`
- Wayland `verify` 字段：在 `verifyMs`（默认 1500）内观察 Wayland 会话里是否出现属于启动进程树（`_NET_WM_PID` 沿 ppid 链）的窗口 → `windowOnVirtual` / `note`；`escaped` 恒为 false（后端已隔离宿主显示，无 `:0` 窗口可比对）
- `dde-file-manager` 在 Wayland 后端同样改写为 `/usr/libexec/dde-file-manager`（绕开 `/usr/bin` 包装脚本）
- `scripts/dde-isolation.sh` 补 `VDESK_BACKEND=x11`（与其它 X11 回归脚本一致）
- `bundle/index.js` 的 GUIDANCE/工具描述合并双后端与 v0.2.1 会话隔离说明

## [0.2.1] — 2027-01-02

修复会话耦合应用（DDE 单实例）把窗口泄漏到人类 `:0` 的问题（BUG-REPORT-2027-01-02-dde-filemanager-session-escape）。

### 修复

- `vdesk start` 起一条专用 session D-Bus（`dbus-daemon --session --address=unix:path=<state>/dbus/session.sock --fork --print-address=1 --print-pid=1`）与专用 `XDG_RUNTIME_DIR`（`<state>/runtime`，0700），地址/pid/runtime 记入 `state.json`（`sessionBusAddress/sessionBusPid/sessionRuntimeDir`）；`vdesk_status` 增加 `sessionBus`
- `vdesk_launch` 新增 `--isolate-session`（插件 `isolateSession:true`）：子进程得到 `DBUS_SESSION_BUS_ADDRESS=<专用总线>`、`XDG_RUNTIME_DIR=<专用 runtime>`；`DISPLAY` 永远强制 `:99`（`env` 不能覆盖它）
- `dde-file-manager` 自动隔离：识别到 basename 后把 argv[0] 改写为 `/usr/libexec/dde-file-manager`（绕开 `/usr/bin` 包装脚本的 `dbus-send --dest=org.freedesktop.FileManager1` 转发，以及 dbus 失败时回退 `file-manager.sh` 的二次泄漏路径），并自动开 session 隔离；返回 JSON 增加 `isolated:true` 与 `session`
- 启动后泄漏校验（默认开启，`--no-verify`/`verify:false` 关闭，`--verify-ms`/`verifyMs` 默认 1500）：在 verifyMs 内看 `:99` 是否出现属于本次启动进程树（窗口 `_NET_WM_PID` 沿 `/proc/<pid>/stat` ppid 链）的窗口；同时对比 `:0`（`VDESK_HUMAN_DISPLAY`）窗口 id 集合。`:99` 无窗口而 `:0` 有新增 → `verify.escaped=true`、stderr `vdesk error: window escaped to human display :0 ...`、退出码 1
- `vdesk stop` 按 socket 路径识别并结束专用 `dbus-daemon`（不会碰人类/系统总线），删除 `<state>/runtime` 与 `<state>/dbus`
- 新回归脚本 `scripts/dde-isolation.sh`（21 项）：自动隔离启动 → `:99` 窗口归属新 pid、`:0` 窗口集合不变；强制人机会话环境 → fail-loud 并关闭泄漏窗口；stop 清理；恢复运行
- 文档：README 已知限制补充「会话耦合应用」与泄漏校验说明

### 已知边界

- `:0` 的窗口集合对比是启发式：verifyMs 内恰有别人新开的窗口会误报；窗口晚于 verifyMs 出现则可能漏报（`verify.note` 提示未观察到窗口）
- DDE 隔离开启后，该实例不在会话共享的 AT-SPI 总线上 → `vdesk_tree/find/click_text` 看不到它，要走 OCR/像素路径
- `dde-file-manager -e '{"action":"cleantrash"}'` 这类事件 CLI 在隔离总线上会被自动激活的 daemon 接走，不会到窗口实例；测 DDE 文件管理器要用 UI 操作（vdesk_act/OCR）

## [0.2.0] — 2027-01-01

复杂 UI / GDI 缩放调试能力包。

### 新增

- 窗口作用域坐标：`vdesk_act` 支持 `wx,wy`（窗口客户区像素）、`cx,cy`（0..1 比例）、顶层 `coord: root|window|logical`（logical = 像素 ÷ dpi/96）；`drag` 支持 `fromWx/fromWy/toWx/toWy`、`fromCx/fromCy/toCx/toCy`；每步可带 `waitFor`
- 窗口选择器：`0x…` id / 标题正则 / `pid:N` / `focused`，可用于 `vdesk_act` 的 `window`、`focus`/`windowclose`、截图、wait、tree/find/click-text、window 管理
- 窗口几何改用 `xwininfo` 的 Absolute upper-left（客户区原点；`wmctrl -lG`/`xdotool getwindowgeometry` 会偏一个窗口装饰边框），`vdesk_windows` 增加 `overrideRedirect`
- 截图 `vdesk_screenshot`：root 截图 + 按窗口/`crop:[x,y,w,h]` 裁剪（捕获 override-redirect 弹层/菜单），返回 JSON `{path,x,y,w,h,dpi,scale,window}`
- `vdesk_diff`：两张 PNG 的变化像素数、比例、变化包围盒（PNG24 归一化后 difference+threshold，规避灰阶/调色板图合成 bug）
- `vdesk_act` trace：默认保存 `<state>/trace/<时间戳>/` 的 before.png / after.png / steps.json（含解析后的坐标），`trace:false` 关闭
- `vdesk_wait`：window / windowGone / windowId / windowIdGone / titleChange / pixelChange（带 timeoutMs、intervalMs）；titleChange 记住窗口 id 而不是重解析选择器
- DPI：`vdesk_start --dpi N`（冷启动 `Xvfb -dpi`，已存活 `xrandr --dpi`）；`vdesk_status` 增加 `dpi`、`xftDpi`、`scale`、`xvfb`、`wine {prefix, logPixels}`
- `vdesk_launch` 增加 `env` 透传（`--env K=V`）
- `vdesk_paste`：写入 `:99` 剪贴板（xclip）后 Ctrl+V，`enter` 再按 Return；`vdesk_act` 也有 `paste` step；保留 `:0` 剪贴板隔离
- `vdesk_window`：移动 / 缩放 / 最大化 / 激活
- 语义层：`vdesk_tree` / `vdesk_find`（AT-SPI，经 `bin/vdesk_atspi.py` + python3-dbus，按窗口标题过滤共享会话总线里的 `:0` 应用，工具包窗口相对 extents 自动加偏移）、`vdesk_click_text`（AT-SPI action → 节点中心 → OCR 词框）、`vdesk_ocr`（tesseract，2x 放大 + psm 11）
- 新测试 `scripts/features.sh`（38 项）；插件工具从 8 个增至 16 个

### 兼容性

- 旧参数继续可用：`shot --window <id>` 仍是窗口裁剪（现在从 root 裁剪，包含弹层）、`act` 仍是步骤数组、`vdesk_screenshot` 返回改为 JSON（含 `path` 字段）；CLI `shot` 不加 `--json` 时仍只打印路径
- `vdesk_windows` 的 `x,y` 现在是 `xwininfo` 客户区原点（比旧 `wmctrl -lG` 更准，值可能相差一个装饰边框）

## [0.1.0] — 2027-01-01

首个公开发布（GitHub tag `v0.1.0`）。

### 新增

- 核心 CLI `bin/vdesk.mjs`：Xvfb `:99` + openbox + 可选只读 VNC（x11vnc）；子命令 `start/status/stop/launch/windows/shot/act/preview/view`
- DSH 插件 `bundle/`：8 个 `vdesk_*` 工具 + 系统提示段 `tool:vdesk`
- 注册脚本 `scripts/apply.sh` / `uninstall.sh`（幂等，自动备份 profile 的 package.json）
- 测试：`scripts/selftest.sh`（14 项）、`scripts/regression.sh`（11 项）、`scripts/browser-isolation.sh`（10 项）
- `LICENSE`：MITNC-1.1（MIT + No Capture License）

### 修复

- `vdesk stop` 按命令行子串匹配（`Xvfb` + display）会误杀无关进程（实测把执行 stop 的 shell 一起 SIGTERM）→ 改按进程身份清理：`argv[0]` basename + argv/environ 里 display 精确相等；不再直杀 state.json 里的旧 pid
- `vdesk launch` 目标不存在时抛未处理 `error` 事件、先打印无 pid 的 JSON → 等待 `spawn`/`error` 竞态，返回 `vdesk error: ...`、exit 1
- `scripts/selftest.sh` 的「人类 `:0` 指针前后相等」断言会随人类操作假失败（`:0` 不存在时又假通过）→ 改为 `:99` 指针位置的两点确证
- `scripts/selftest.sh` 每次泄漏一个无窗口 xterm → `windowclose` 后按 pid 清理并断言进程消失
- selftest 把 `compare -metric AE`（IM7 Q16 为量化误差和）当成像素计数 → 改用 `convert difference -threshold 0` 统计真实变化像素
- `start WxH` 在 display 已存活时静默记录未生效尺寸 → 写回 `xrandr --current` 实测尺寸并提示
- 插件硬编码 CLI 绝对路径 → `VDESK_CLI` 环境变量优先，否则 `import.meta.url` 相对解析 `../bin/vdesk.mjs`
- `vncPid` 只按 display 匹配 → 同时校验 `-rfbport <VDESK_VNC_PORT>`

### 浏览器隔离

- `vdesk_launch` 识别 Chromium 系浏览器（Edge/Chrome/Chromium/Brave/Vivaldi/Opera/Yandex），未显式给 `--user-data-dir` 时自动注入 `<VDESK_STATE_DIR>/browser-profiles/<display>/<browser>`
- 启动返回 JSON 增加 `profile` 字段（未注入为 `null`）
- `windowclose` 后无窗口残留的同 profile 实例在下次启动前回收（Chromium 会 setproctitle 改写 `/proc/<pid>/cmdline`，匹配按 cmdline 文本 + 可执行文件名）
- 人工验证 `vdesk stop` 不会波及人类 `:0` 上的主窗口浏览器（主窗口 Edge 等进程在 stop 后存活）
