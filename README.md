# dsh-vdesk — DSH 的独立虚拟桌面（X11 / headless Wayland）

[![dsh-plugin topic](https://img.shields.io/badge/topic-dsh--plugin-4D6BFE?style=flat-square)](https://github.com/topics/dsh-plugin)
[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red?style=flat-square)](LICENSE)

给 DeepSeek Harness（DSH）里的 AI 一个**独立的 GUI 工作台**。X11 宿主用 Xvfb `:99` + openbox；Wayland 宿主用 headless Sway（wlroots 的 headless 后端）+ 私有 D-Bus；可选只读 VNC。
AI 在其中启动窗口、截图、点按、打字、验证；人类自己的桌面（鼠标、焦点、剪贴板、窗口）完全不受影响。

独立项目：不依赖 DSH 源码、不依赖 CUA 插件；CLI 纯 Node 标准库，无第三方依赖。后端按宿主自动选择（`VDESK_BACKEND=x11|wayland|auto` 可覆盖）。

## 目录

```
dsh-vdesk/
├── bin/
│   ├── vdesk.mjs            # CLI 入口 + X11（Xvfb）后端；按宿主分派到 Wayland 后端
│   ├── vdesk-wayland.mjs    # Wayland 后端：headless Sway + swaymsg/wtype/grim + 私有 D-Bus/AT-SPI
│   └── vdesk_atspi.py       # AT-SPI 辅助脚本（python3-dbus；供 vdesk_tree / find / click-text）
├── bundle/
│   ├── index.js             # DSH Cordis 插件：注册 16 个 vdesk_* 工具 + 注入系统提示词 tool:vdesk
│   ├── package.json         # DSH bundle 清单（name: dsh-vdesk, dsh.bundle.patch）
│   └── cordis.patch.yml     # 插入插件行：id dsh-vdesk / name dsh-vdesk
├── scripts/
│   ├── apply.sh             # 把 bundle 注册进 ~/.dsh/profiles/web（幂等，备份 package.json）
│   ├── uninstall.sh         # 反向注销 bundle（不动 /tmp 里的运行状态）
│   ├── selftest.sh          # X11 端到端自测（14 项）
│   ├── regression.sh        # stop 安全性回归（11 项）
│   ├── browser-isolation.sh # Chromium 浏览器隔离回归（10 项）
│   ├── features.sh          # X11 新能力回归（38 项：窗口坐标/wait/裁剪/diff/trace/DPI/paste/AT-SPI/OCR）
│   ├── dde-isolation.sh     # X11 DDE 会话耦合应用隔离回归（21 项）
│   ├── wayland-selftest.sh  # Wayland 端到端自测（20 项）
│   └── wayland-features.sh  # Wayland 新能力回归（43 项，缺可选依赖时跳过对应节）
├── CHANGELOG.md             # 变更记录
├── LICENSE                  # MITNC-1.1
└── README.md
```

本地运行时产物（不进版本控制）：`backups/`（apply/uninstall 前的 profile 快照）、`logs/`。

运行时文件（不属于项目，可随时删）：

| 路径 | 内容 |
|---|---|
| `/tmp/dsh-vdesk/state.json` | X11 会话：当前 display、尺寸、xvfb/openbox/x11vnc 的 pid |
| `/tmp/dsh-vdesk/wayland-state.json` | Wayland 会话：sway/dbus/wayvnc/AT-SPI pid、socket、尺寸、dpi/scale |
| `/tmp/dsh-vdesk/wayland-runtime/` | Wayland 会话私有 `XDG_RUNTIME_DIR`（`bus`、`wayland-1`、`sway-ipc.sock`、`at-spi/bus`） |
| `/tmp/dsh-vdesk/shots/*.png` | 默认截图输出 |
| `/tmp/dsh-vdesk/trace/<stamp>/` | `vdesk_act` 的 before/after.png + steps.json（默认开启，`trace:false` 关闭） |
| `/tmp/dsh-vdesk/browser-profiles/<display>/<browser>/` | X11 Chromium 系浏览器自动注入的独立 profile |
| `/tmp/dsh-vdesk/browser-profiles/wayland/<browser>/` | Wayland 后端的 Chromium/Firefox 独立 profile |
| `/tmp/dsh-vdesk/dbus/session.sock` | X11 专用 session D-Bus（`vdesk start` 起，`vdesk stop` 清） |
| `/tmp/dsh-vdesk/runtime/` | 给 `:99` 应用用的专用 `XDG_RUNTIME_DIR`（0700） |
| `~/.dsh/profiles/web/package.json` | `dependencies["dsh-vdesk"] = "link:<repo>/bundle"`，`dsh.profile.bundles` 追加 `dsh-vdesk` |
| `~/.dsh/profiles/web/node_modules/dsh-vdesk` | 指向 `bundle/` 的软链（apply.sh 建立） |

## 架构

```
模型/会话
  │  vdesk_start / vdesk_status / vdesk_stop / vdesk_launch / vdesk_windows / vdesk_screenshot / vdesk_act / vdesk_preview
  │  vdesk_wait / vdesk_diff / vdesk_paste / vdesk_window / vdesk_tree / vdesk_find / vdesk_click_text / vdesk_ocr
  ▼
bundle/index.js  ──(execFile node bin/vdesk.mjs …)──▶  bin/vdesk.mjs
                                                     ├─ X11：Xvfb :99 + openbox + x11vnc
                                                     └─ Wayland：bin/vdesk-wayland.mjs
                                                          ├─ 私有 dbus-daemon + headless Sway（pixman）
                                                          ├─ swaymsg / wtype / grim / wayvnc
                                                          └─ 私有 AT-SPI（at-spi-bus-launcher + registryd）
                                                     ▼
                                              /tmp/dsh-vdesk/{state,wayland-state}.json
人类桌面（未触碰）      ◀── vdesk view 只在人类主动要求时打开只读 vncviewer
```

Wayland 宿主上，`bin/vdesk.mjs` 在入口把命令分派给 `bin/vdesk-wayland.mjs`：它另起一个 headless Sway（独立 `XDG_RUNTIME_DIR` 和私有 `dbus-daemon`），窗口/指针走 `swaymsg`，键盘走 `wtype`，截图走 `grim`，VNC 走 `wayvnc -d`；宿主的 `WAYLAND_DISPLAY`/`WAYLAND_SOCKET`/`DISPLAY` 会从子进程环境移除，应用只连接虚拟 Wayland socket。旧 X11 代码路径保持不变（`VDESK_BACKEND=x11` 可强制）。

设计要点：

* **CLI 是唯一真相**：插件只是薄封装（把工具参数转成 CLI 调用并返回文本）。手工 `node bin/vdesk.mjs …` 与插件行为逐字一致，调试/排障先走 CLI。
* **X11 后端**：完全隔离的另一个 X server `:99` 与 `:0` 各有自己的指针、焦点、窗口树和剪贴板；所有子进程显式带 `DISPLAY=:99`。
* **Wayland 后端**：不连接宿主合成器、不依赖宿主 XWayland；在私有 Wayland/D-Bus 会话中运行 Wayland 原生应用，宿主合成器（KDE、GNOME Shell、Weston、labwc 等）只提供启动时的宿主环境。
* **状态记忆**：X11 用 `/tmp/dsh-vdesk/state.json`；Wayland 用 `wayland-state.json` + 私有 runtime 目录。即使状态文件丢了，X11 `start` 会检测 `:99` 并补齐 openbox。
* **错误处理**：CLI 的失败以非零退出 + `vdesk error: …` 文本返回给模型；工具 `vdesk_act` 逐步返回 `ok/error`。

## Wayland 后端（headless Sway）

在 KDE Plasma 等 Wayland 宿主上，`vdesk` 默认选择 `bin/vdesk-wayland.mjs`（X11 会话仍走 Xvfb；`VDESK_BACKEND=x11` 或 `wayland` 可强制）。它不依赖宿主合成器或 XWayland：另起一个 headless Sway，运行在独立 `XDG_RUNTIME_DIR` 和私有 `dbus-daemon` 中；`WLR_BACKENDS=headless` + `WLR_RENDERER=pixman` 软件渲染，专用配置里关闭 Xwayland（`xwayland disable`）。启动的应用环境会去掉宿主的 `WAYLAND_DISPLAY`/`WAYLAND_SOCKET`/`DISPLAY`，指向虚拟 Wayland socket，因此窗口不会开到人类桌面。

工具映射：窗口列表/选择器来自 `swaymsg -t get_tree`；鼠标用 `swaymsg seat <seat> cursor set|press|release`；键盘用 `wtype`（虚拟键盘协议，`-s 300` 预热避免首字丢失）；截图用 `grim` 抓 root 画面，按窗口/裁剪时再用 ImageMagick 裁剪；VNC 用 `wayvnc -d`；粘贴用 `wl-copy` + `wtype` Ctrl+V。

新增的 v0.2 能力在 Wayland 后端的实现：

- **DPI/scale**：`vdesk_start --dpi N` 设置 Sway 输出 `scale = N/96`（已存活时在线调整）；`vdesk_status` 返回 `dpi`/`scale`，窗口与截图几何按物理像素输出，`coord:"logical"` 按比例换算，指针坐标内部再换回 Sway 逻辑坐标。
- **窗口选择器与作用域坐标**：支持 numeric/`0x` id、标题正则、`pid:N`、`focused`；`wx/wy`、`cx/cy`、`coord=window|logical`、`drag from*/to*` 与 X11 语义一致。
- **wait**：支持 `window`/`windowGone`/`windowId`/`windowIdGone`/`titleChange`/`pixelChange`，以及 `act` 每步的 `waitFor`；`titleChange` 固定监视已解析的窗口 id。
- **截图/diff/trace**：`vdesk_screenshot` 返回 JSON `{path,x,y,w,h,dpi,scale,window,...}`（`source=root`）；`vdesk_diff`、`vdesk_act` 默认 trace（before/after + steps.json）使用 ImageMagick。
- **window 管理**：移动/缩放会先 `floating enable`，`--maximize` 将浮动窗口填满输出（不是 Sway fullscreen）；`--activate` 用 `focus`。
- **paste**：`wl-copy` 写入虚拟会话剪贴板，`wtype` 发送 Ctrl+V / Return；`act` 的 `paste` step 同样可用。
- **AT-SPI**：会话启动时预先启动私有的 `at-spi-bus-launcher` 和 `at-spi2-registryd`，应用环境带 `AT_SPI_BUS_ADDRESS`；`vdesk_tree`/`vdesk_find`/`vdesk_click_text` 使用该私有总线，按 Sway 窗口标题过滤，并把窗口相对 extents 加上窗口原点（再按 scale 换算到物理像素）。
- **OCR**：`vdesk_ocr` 与 `click-text` 的 OCR 回退使用 `grim` 截图 + ImageMagick 2x 放大 + tesseract TSV（psm 11）。
- **launch env**：`--env K=V` 透传到虚拟会话应用；Chromium 系自动注入独立 `--user-data-dir` 与 `--ozone-platform=wayland`（已指定则不覆盖）；Firefox 系自动注入独立 `--profile`、`--new-instance`、`--no-remote`。

依赖：

- 运行时必需：`sway`（含 `swaymsg`；指针控制依赖较新的 `swaymsg seat cursor`，在 Sway 1.12 验证）、`dbus-daemon`、`grim`、`wtype`。
- 运行时可选：`wayvnc`（预览）、`vncviewer`（`vdesk_view`；Wayland 宿主上需要 XWayland 或 X11 会话）、ImageMagick（`convert`/`identify`：窗口/裁剪截图、diff、ocr）、`wl-clipboard`（paste）、`tesseract` + 语言包（ocr / OCR 回退）、`python3-dbus` + `at-spi2-core`（AT-SPI tree/find/click-text；缺失时 tree/find 报不可用，click-text 仍可走 OCR 回退）。
- 自测额外依赖：`node`、`zenity`、`file`、`iproute2`（`ss`）、一个 Wayland 终端（`konsole`/`foot`/`kitty`/`alacritty`/`wezterm`，缺省时跳过键盘检查）、`jq`；`wayland-features.sh` 的 OCR 节需要 `tesseract`、`convert`、`foot`，AT-SPI 节需要 `python3-dbus` + `at-spi2-core`，paste 节需要 `wl-clipboard`，缺失时跳过对应节。

```bash
sudo dnf install -y sway grim wtype dbus-daemon   # Fedora 运行时核心
# 可选/测试：wayvnc tigervnc ImageMagick wl-clipboard tesseract python3-dbus at-spi2-core zenity jq
# Debian/Ubuntu 包名通常为 sway grim wtype dbus-daemon（其余对应同名包）
```

## 安装 / 启用 / 卸载

> 以下命令以仓库根目录为工作目录。

```bash
# 注册 bundle 到 web profile（幂等；会先备份 profile 的 package.json 到 backups/）
bash scripts/apply.sh ~/.dsh/profiles/web

# 离线校验组合（不启动服务；应 exit 0 且输出里有 dsh-vdesk 行）
cd /path/to/dsh-src
node --import tsx/esm apps/cli/src/bin.ts --profile web --dump-config | grep -n dsh-vdesk

# 热加载：web profile 的 patchReload=live —— 改完 bundle 后 touch 一下用户补丁层即可
touch ~/.dsh/profiles/web/cordis.patch.yml

# 卸载 bundle（保留 /tmp 运行状态；如需一并停止先跑 vdesk stop）
bash scripts/uninstall.sh ~/.dsh/profiles/web
```

插件在 Plugins 页以独立 bundle 卡片 `dsh-vdesk` 出现（和 `dsh-cua-linux` 是并列的两张卡片，互不依赖）。

## 工具参考（模型看到的就是这些）

| 工具 | 参数 | 返回 / 说明 |
|---|---|---|
| `vdesk_start` | `size?: "1920x1080"`、`dpi?: number`、`vnc?: bool` | 启虚拟桌面（X11：Xvfb+openbox；Wayland：headless Sway，幂等）；`dpi` 在 X11 用 `Xvfb -dpi`/`xrandr --dpi`，在 Wayland 设置 Sway 输出 scale；`vnc` 同时起只读 VNC。返回 `vdesk ready: …` |
| `vdesk_status` | — | JSON：backend、display、alive、size、dpi、scale、VNC；X11 另有 xftDpi/xvfb/openbox/wine/sessionBus，Wayland 另有 waylandDisplay/sway/atspi |
| `vdesk_stop` | — | 停掉虚拟会话的合成器、私有 dbus/AT-SPI（X11 另有专用 session bus）、x11vnc/wayvnc 与所有应用，清状态 |
| `vdesk_launch` | `argv: string[]`（必填）、`cwd?`、`env?: {K:V}`、`isolateSession?`、`verify?`、`verifyMs?`、`waitMs?`（默认 300） | `spawn` 到虚拟桌面，返回 `{pid, argv, display, profile, isolated?, session?, verify?, env?}`（Wayland 另有 backend）；`env` 透传；Chromium 系未显式给 `--user-data-dir` 时注入独立 profile（Wayland 另强制 `--ozone-platform=wayland`），Wayland 的 Firefox 系注入独立 `--profile/--new-instance/--no-remote`；X11 下 `dde-file-manager` 自动改走 `/usr/libexec/dde-file-manager` + 专用 session bus + 专用 runtime（Wayland 的 dde-file-manager 同样走 libexec，且后端恒为私有会话）；`isolateSession:true` 对任意会话耦合应用启用（Wayland 后端恒为隔离）。X11 启动后校验窗口落点（见「已知限制」） |
| `vdesk_windows` | — | JSON 数组：`{id, desktop, pid, x, y, w, h, title, overrideRedirect}`；X11 客户区来自 `xwininfo`（Absolute upper-left）；Wayland 来自 `swaymsg`（额外含 app_id/focused/type，id 为数字，overrideRedirect 为 false） |
| `vdesk_screenshot` | `windowId?`、`window?`、`crop?: [x,y,w,h]`、`out?` | root 截屏后按窗口/裁剪区域裁剪；返回 JSON `{path, x, y, w, h, dpi, scale, window, ...}`，模型随后 `read_image` path；X11 用 import+convert（弹层/菜单也能入画），Wayland 用 grim+convert（裁剪需要 ImageMagick） |
| `vdesk_act` | `steps: Step[]`（必填）、`window?`、`coord?: "root"\|"window"\|"logical"`、`trace?: bool` | 逐条执行；X11 用 xdotool，Wayland 用 swaymsg/wtype/wl-copy；返回每步 `{action, ok, at?, wait?, error?}`；默认保存 trace（before/after PNG + steps.json） |
| `vdesk_wait` | `window?`、`windowGone?`、`windowId?`、`windowIdGone?`、`titleChange?`、`pixelChange?`、`timeoutMs?`、`intervalMs?` | 轮询等待条件成立，返回 `{ok, timedOut?, waitedMs, condition, …}` |
| `vdesk_diff` | `before`、`after`、`threshold?` | 比较两张 PNG（ImageMagick）：`{changed, pixels, ratio, bbox}`；阈值为单像素差阈值，默认 0 = 任意变化 |
| `vdesk_paste` | `text`（必填）、`window?`、`enter?`、`delay?` | 写入虚拟会话剪贴板再 Ctrl+V（X11 用 xclip；Wayland 用 wl-copy），X11 保留与 `:0` 的剪贴板隔离，Wayland 保留与宿主的隔离；支持中文；`enter` 再按 Return |
| `vdesk_window` | `window`（必填）、`move?: [x,y]`、`resize?: [w,h]`、`maximize?`、`activate?` | 窗口移动/缩放/最大化/激活；Wayland 移动/缩放会启用 floating，maximize 填满输出（不是 fullscreen）；返回操作后几何 |
| `vdesk_tree` | `window?`、`maxDepth?`、`maxNodes?`、`actions?` | AT-SPI 可访问性树：`{role, name, extents, childCount, depth, actions?}`（extents 为屏幕坐标）；X11 用共享会话总线按窗口标题过滤，Wayland 用私有 AT-SPI 总线 |
| `vdesk_find` | `text?`、`role?`、`window?`、`limit?`、`actions?` | 按名字子串 / role 过滤 AT-SPI 节点，返回匹配项及 actions |
| `vdesk_click_text` | `text`（必填）、`window?`、`role?`、`enter?`、`noOcr?` | 点击显示该文本的控件：优先 AT-SPI action，否则节点中心指针点击，再否则 OCR 词框中心；返回 `{ok, method, at, node?}` |
| `vdesk_ocr` | `window?`、`crop?`、`text?`、`lang?` | tesseract OCR（2x 放大 + psm 11）：返回文本与词框（屏幕坐标），`text` 过滤 |
| `vdesk_preview` | `action?: "start"\|"stop"\|"view"` | 起/停 view-only VNC（`127.0.0.1:5999`）；X11 用 x11vnc，Wayland 用 wayvnc -d；`view` 在人类显示上执行 `vncviewer localhost:5999` |

### `vdesk_act` 的 Step 对象

| action | 字段 | 说明 |
|---|---|---|
| `move` | `x, y` / `wx, wy` / `cx, cy` | X11：`xdotool mousemove`；Wayland：`swaymsg seat cursor set` |
| `click` | `x?, y?` / `wx?, wy?` / `cx?, cy?`, `button?=1, count?=1, delay?=80` | 给了坐标先移动再点 |
| `dblclick` | 同上 | `count=2` |
| `rightclick` | 同上 | `button=3` |
| `type` | `text` | X11：`xdotool type`；Wayland：`wtype`（ASCII 及多数 Unicode；中文输入法请用 `paste` 或 `vdesk_paste`） |
| `key` | `keys: "ctrl+l"` 或字符串数组 | X11：`xdotool key --clearmodifiers`；Wayland：`wtype` 按键序列（常见 xdotool 键名已映射） |
| `drag` | `fromX/fromY` 或 `fromWx/fromWy` 或 `fromCx/fromCy`；`toX/toY` 或 `toWx/toWy` 或 `toCx/toCy`；`button?=1` | 按下 → 移动 → 释放 |
| `scroll` | `direction: "up"\|"down"`, `amount?=3`, 可选坐标 | 给了坐标先移动，再点滚轮按钮 4/5 |
| `sleep` | `ms` | 本地等待 |
| `focus` | `windowId?` / `window?` | X11：`xdotool windowactivate --sync`；Wayland：Sway `focus` |
| `windowclose` | `windowId?` / `window?` | X11：`xdotool windowclose`；Wayland：Sway `kill`（只请求关闭） |
| `paste` | `text`, `enter?` | 走虚拟会话剪贴板 + Ctrl+V（等价于 `vdesk_paste`；Wayland 依赖 wl-clipboard） |

任何一步失败就停，后续步骤不执行（结果里 `ok:false` 的那步带 `error`）。

**坐标系**：
* `x, y` 是 root 屏幕物理像素（或按顶层 `coord` 解释：`window` = 窗口客户区像素，`logical` = 像素 × (dpi/96)，用于逻辑像素输入）。
* 窗口几何 `x,y,w,h` 由 `vdesk_windows` 返回；X11 来自 `xwininfo` 客户区，Wayland 来自 Sway 窗口 rect 并乘以输出 scale（物理像素）。
* `wx, wy` 是窗口客户区相对像素；`cx, cy` 是 0..1 比例（窗口内 `(cx*w, cy*h)`）。
* 窗口相对坐标需要窗口选择器：顶层 `window` 或 step 里的 `window`。选择器写法：X11 id `0x00e0000c`，Wayland 数字 id，标题正则、`pid:1234`、`focused`。
* 每步可带 `waitFor`（同 `vdesk_wait` 的条件对象）；等待超时则该步 `ok:false, error:"waitFor timed out"` 并停止。

## CLI 参考（人工/排障用）

```bash
node bin/vdesk.mjs status
node bin/vdesk.mjs start 1920x1080 --dpi 120 --vnc
node bin/vdesk.mjs launch -- xterm
node bin/vdesk.mjs launch --env GDK_SCALE=2 -- gedit
node bin/vdesk.mjs launch -- dde-file-manager ~/Downloads        # 自动：libexec + 专用 session bus/runtime + 泄漏校验
node bin/vdesk.mjs launch --isolate-session -- some-single-instance-app
node bin/vdesk.mjs launch --no-verify -- sh -c 'echo hi'         # 非 GUI 程序可以跳过落点校验
node bin/vdesk.mjs windows
node bin/vdesk.mjs shot [--window <sel>] [--crop x,y,w,h] [--out /path/shot.png] [--json]
node bin/vdesk.mjs act '[{"action":"click","x":300,"y":250},{"action":"type","text":"echo hi"},{"action":"key","keys":"Return"}]'
node bin/vdesk.mjs act --json '{"window":"geomtest","steps":[{"action":"click","wx":40,"wy":12}]}'
node bin/vdesk.mjs wait '{"window":"zenity","timeoutMs":5000}'
node bin/vdesk.mjs diff --before a.png --after b.png [--threshold 0.02]
node bin/vdesk.mjs paste --text '你好' --enter
node bin/vdesk.mjs window --window <sel> --move 300,200 --resize 800,600
node bin/vdesk.mjs tree --window <sel>
node bin/vdesk.mjs find --window <sel> --text Yes --actions
node bin/vdesk.mjs click-text --window <sel> --text Yes
node bin/vdesk.mjs ocr --window <sel> --text HELLO
node bin/vdesk.mjs preview [--stop]
node bin/vdesk.mjs view        # 在人类显示上开只读 vncviewer（人类主动看时用）
node bin/vdesk.mjs stop

# Wayland 宿主（或强制 Wayland 后端）
VDESK_BACKEND=wayland node bin/vdesk.mjs start 1280x720 --dpi 120
VDESK_BACKEND=wayland node bin/vdesk.mjs status
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `VDESK_BACKEND` | `auto` | `auto`（Wayland 宿主选 wayland，否则 x11）/ `x11` / `wayland` |
| `VDESK_DISPLAY` | `:99` | X11 后端的虚拟 display 号（改这里需重新 `start`；插件侧无需改） |
| `VDESK_VNC_PORT` | `5999` | VNC 端口（仅监听 127.0.0.1） |
| `VDESK_STATE_DIR` | `/tmp/dsh-vdesk` | 状态文件、截图、trace 与浏览器 profile 目录（Wayland 下请使用较短路径） |
| `VDESK_HUMAN_DISPLAY` | `:0` | `vdesk view` 开预览窗的 display；X11 `vdesk_launch` 的泄漏校验用它做 `:0` 窗口快照对比 |
| `VDESK_CLI` | — | 插件查找 CLI 的覆盖路径；未设置时按 `bundle/index.js` 相对位置解析 |

## 测试

```bash
bash scripts/selftest.sh             # X11：14 项：失败路径 → start → launch xterm → windows → shot → act → 指针断言 → 清理
bash scripts/regression.sh           # X11：11 项：stop 不误杀无关进程；会 stop → start --vnc 一次
bash scripts/browser-isolation.sh    # X11：10 项：Chromium 默认独立 profile / 回收无窗口实例 / stop 不波及主窗口浏览器（无浏览器时跳过）
bash scripts/features.sh             # X11：38 项：窗口坐标/wait/裁剪/diff/trace/DPI/paste/AT-SPI/OCR（缺 zenity/tesseract/jq 时跳过对应节）
bash scripts/dde-isolation.sh        # X11：21 项：DDE 会话耦合应用隔离 / 泄漏检测 fail-loud / stop 清 session bus（无 dde-file-manager 时跳过）
bash scripts/wayland-selftest.sh     # Wayland：20 项：headless Sway start/status 隔离、无 Xwayland 进程、zenity 窗口、截图、指针焦点、windowclose、终端键入、move/scroll/drag、wayvnc 预览、stop 清理（无 wayvnc 时跳过）
bash scripts/wayland-features.sh     # Wayland：43 项：选择器/坐标、wait/waitFor、截图裁剪/diff/trace、DPI/scale、window 管理、粘贴、AT-SPI、OCR/OCR 回退、launch env
```

X11 依赖：`xterm`、ImageMagick（`convert`）、`wmctrl`、`xdotool`、`xrandr`、`xwininfo`、`xdpyinfo`、`python3`（`regression.sh` 的诱饵进程）、`xclip`（paste）、`dbus-daemon`（session 隔离，DDE 应用需要）、`python3-dbus` + `libatspi`（tree/find/click-text）、`tesseract` + `chi_sim`（ocr，可选）；`browser-isolation.sh` 需要本机有 Chromium 系浏览器，`features.sh` 的 AT-SPI 节需要 `zenity`，`dde-isolation.sh` 需要 `dde-file-manager`，没有则跳过。

X11 回归脚本（含 `dde-isolation.sh`）会显式设置 `VDESK_BACKEND=x11`（在 Wayland 宿主上也可直接运行）；Wayland 的两个测试脚本显式设置 `VDESK_BACKEND=wayland`。

Wayland 自测依赖：`sway`/`swaymsg`、`dbus-daemon`、`grim`、`wtype`、`zenity`、`node`、`file`、`iproute2`（`ss`），以及一个 Wayland 终端（`konsole`/`foot`/`kitty`/`alacritty`/`wezterm`，缺省时跳过键盘检查的那 1 项）；`wayvnc` 可选（缺省时跳过 2 项预览检查）。`wayland-features.sh` 另外需要 `jq`，其可选节依赖 ImageMagick、`wl-clipboard`、`python3-dbus` + `at-spi2-core`、`tesseract` + `foot`；缺失时自动跳过对应节。

## 已知限制

* **双后端**：X11 宿主走 Xvfb/openbox（`xdotool/import/wmctrl/x11vnc`）；Wayland 宿主走 headless Sway（`swaymsg/grim/wtype/wayvnc`）。Wayland 后端依赖 `sway` 与 wlroots 工具；Deepin treeland 等不支持 Sway 的环境需要自己的后端；当前不包含 KWin 专用后端。
* **Wayland 虚拟桌面没有 Xwayland**：纯 X11 应用不能在其中启动；需要 Xwayland 时请用 X11 宿主或另行扩展。
* **Wayland 的 D-Bus 是会话私有的**：应用看不到宿主 portal、钥匙环、剪贴板与输入法服务；GTK 的 portal 查询可能打印无害警告。
* **Wayland 的 Unix socket 路径有长度上限**：`XDG_RUNTIME_DIR` 下的 Wayland/D-Bus socket 受 AF_UNIX 路径长度限制（约 108 字节）；默认 `VDESK_STATE_DIR=/tmp/dsh-vdesk` 足够，若自定义状态目录过深，`dbus-daemon` 会报 `Socket name too long`，请把状态目录设在较短的路径或使用默认值。
* **Wayland 截图是 root 画面 + 矩形裁剪**：不按 surface 单独抓帧；窗口/裁剪包含 root 上的重叠窗口与弹层（需要 ImageMagick 做裁剪）。
* **软件渲染**：Xvfb 走 llvmpipe，Wayland 后端用 pixman。普通 GUI（对话框、安装器、文本工具）正常；GPU 重负载（游戏/视频剪辑/3D）会慢。要 GPU 得换带 GPU 的合成器后端（`WLR_RENDERER=gles2`，走真实 render node）。
* **单显示、单会话共享**：X11 后端所有会话共用一个 `:99`（默认）；Wayland 后端同样只有单个输出与单个会话（`wayland-state.json` + `wayland-runtime/`）。多 session 并行要按 display/state dir 隔离；目前未做多实例调度。
* **输入文本**：X11 用 `xdotool type`（依赖 X 键位映射）；Wayland 用 `wtype`（XKB 键位，`-s 300` 预热；常见 xdotool 键名已映射）。两者都不支持 CJK 输入法合成——要么在应用内粘贴，要么把文件/参数传给 CLI。
* **剪贴板**：X11 的 `:99` 与 `:0` 隔离；Wayland 虚拟会话有自己的 Wayland 剪贴板与私有 D-Bus，与宿主隔离。Wayland paste 需要 `wl-clipboard`；VNC 的剪贴板同步未启用。
* **VNC 只读**：X11 用 `x11vnc -viewonly`，Wayland 用 `wayvnc -d`（禁用远程输入）；均只绑定 127.0.0.1——仅供本地观察，不能反向操作。`vdesk_view` 在纯 Wayland 宿主需要 XWayland。
* **无安全沙箱**：虚拟会话（X11 的 `:99` 或 Wayland 的 headless Sway）里的程序仍以当前用户身份运行，能访问你的文件系统。这是“防打扰”，不是“防恶意”；安全隔离请另用容器/沙盒。
* **不接管已有窗口**：虚拟桌面上只看到在其中启动的应用；人类桌面上已经开着的应用不会搬过来；窗口关闭不保证进程退出，要连带杀进程用 `vdesk_stop` 或按 pid 清理。
* **`vdesk stop` 按进程身份清理**：X11 按 `argv[0]` basename（Xvfb/x11vnc/openbox）+ argv/environ 里 display 精确相等来匹配；Wayland 按私有 runtime 环境/`VDESK_WAYLAND_SESSION` 标记、唯一配置路径、私有 bus 路径、wayvnc 参数匹配；都不按命令行子串。
* **Chromium/Firefox profile 隔离**：X11 与 Wayland 都会给 Chromium 系注入独立 `--user-data-dir`；Wayland 额外给 Firefox 系注入独立 `--profile/--new-instance/--no-remote`，X11 目前仍只隔离 Chromium 系。Wayland 后端暂不做 Chromium 无窗口实例回收（X11 后端会回收）；Wayland 清理用 `vdesk_stop`。
* **AT-SPI**：X11 的 accessibility bus 是会话级共享的，`vdesk_tree`/`vdesk_find` 按窗口标题过滤 `:0` 应用；Wayland 使用会话私有的 AT-SPI 总线，按 Sway 窗口标题过滤，并给窗口相对 extents 加偏移。Wayland 需要 `python3-dbus` + `at-spi2-core`；部分工具包没有可访问性树时走 OCR 回退（`click-text`）；`vdesk_tree/find` 在 AT-SPI 不可用时报告错误。
* **OCR 需要 tesseract**（含 `chi_sim` 语言包）与 ImageMagick；`vdesk_ocr` 先放大 2 倍并用 psm 11，坐标再除回原始比例。识别质量取决于字号与缩放。
* **DPI**：X11 的 `vdesk_status` 报 X server DPI（`xdpyinfo`）、`Xft.dpi`（`xrdb`）与 Wine `LogPixels`；`vdesk_start --dpi` 冷启动走 `Xvfb -dpi`，已存活走 `xrandr --dpi`。Wayland 的 `dpi`/`scale` 来自 Sway 输出 `scale = dpi/96`，窗口/截图几何是物理像素，AT-SPI extents 也会换算；`xftDpi`/`wine` 为 null。
* **Wayland window 管理**：`--move`/`--resize` 会把窗口设为 floating（Sway 可能重新居中/调整位置），`--maximize` 是填满输出的浮动窗口而不是 Sway fullscreen；原 X11 的窗口装饰/最大化语义不完全相同。
* **`window` 选择器取第一个匹配**：标题正则是按窗口列表顺序取首个匹配；多个同类窗口请用 id 或 pid 选择器。
* **`vdesk_act` 的 trace 默认开启**：每次调用（未传 `trace:false`）会在 `<VDESK_STATE_DIR>/trace/<时间戳>/` 落 `before.png`、`after.png`、`steps.json`，长期运行会累积，按需清理。
* **会话耦合应用（DDE 单实例，X11 后端）会绕过 `DISPLAY` 把窗口开到 `:0`**：`dde-file-manager` 等按 session D-Bus 名称判断已有实例的应用，不看 `DISPLAY`；共享人类会话总线时，启动会转发到 `:0` 的实例，窗口弹在人类桌面。X11 的 `vdesk start` 会给本 display 起一条专用 `dbus-daemon`（`/tmp/dsh-vdesk/dbus/session.sock`，state 里记 `sessionBus*`）；`vdesk_launch` 对 `dde-file-manager` 自动改为 `/usr/libexec/dde-file-manager`（绕开 `/usr/bin` 包装脚本的 dbus-send 转发与 `file-manager.sh` 回退）+ 专用 session bus + 专用 `XDG_RUNTIME_DIR`；其他会话耦合应用用 `isolateSession:true`（`--isolate-session`）。**不要把人类正在用的 `DBUS_SESSION_BUS_ADDRESS` / `XDG_RUNTIME_DIR` 通过 `env` 传给 `vdesk_launch`**——那会把窗口又送回 `:0`。Wayland 后端的每个应用都跑在自己的私有会话里（私有 `XDG_RUNTIME_DIR` + 私有 `dbus-daemon`），不存在共享会话转发问题。
* **启动后的泄漏校验（X11，默认开启）**：`vdesk_launch` 在 `verifyMs`（默认 1500ms）内观察 `:99` 是否出现属于本次启动进程树（`_NET_WM_PID` 沿 ppid 链归属）的窗口，并对比 `:0` 前后窗口 id 集合。若 `:99` 无窗口而 `:0` 有新窗口 → 输出 `verify.escaped=true` 并在 stderr 写 `vdesk error: window escaped to human display :0 ...`，退出码 1（fail-loud，并提示用 `isolateSession` 重试）。何时会漏报/误报：窗口晚于 `verifyMs` 才出现会漏（`verify.note` 会说明「未观察到窗口」）；`:0` 上恰好有别人新开的窗口会误报。非 GUI 程序建议 `verify:false`。Wayland 后端同样接受 `verify`/`verifyMs`/`--no-verify`，只观察 Wayland 会话里有没有属于本次启动进程树的窗口（`windowOnVirtual` / `note`），`escaped` 恒为 false（后端把应用与宿主显示隔离，没有 `:0` 窗口可用来比对）。

## 许可证

[MITNC-1.1（MIT + No Capture License）](LICENSE) —— 非 OSI 开源，详见 LICENSE。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
