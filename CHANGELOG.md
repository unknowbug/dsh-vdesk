# 变更记录

版本号沿用 `bundle/package.json`（当前 `0.1.0`）。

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
