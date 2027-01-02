# dsh-vdesk — DSH 的独立虚拟 X 桌面

[![dsh-plugin topic](https://img.shields.io/badge/topic-dsh--plugin-4D6BFE?style=flat-square)](https://github.com/topics/dsh-plugin)
[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red?style=flat-square)](LICENSE)

给 DeepSeek Harness（DSH）里的 AI 一个**独立的 GUI 工作台**：Xvfb `:99` + openbox + 可选只读 VNC。
AI 在其中启动窗口、截图、点按、打字、验证；人类自己的 `:0`（鼠标、焦点、剪贴板、窗口）完全不受影响。

独立项目：不依赖 DSH 源码、不依赖 CUA 插件；CLI 纯 Node 标准库，无第三方依赖。

## 目录

```
dsh-vdesk/
├── bin/
│   ├── vdesk.mjs            # 唯一核心：CLI，纯 Node 标准库，无第三方依赖
│   └── vdesk_atspi.py       # AT-SPI 辅助脚本（python3-dbus，供 vdesk_tree / find / click-text）
├── bundle/
│   ├── index.js             # DSH Cordis 插件：注册 16 个 vdesk_* 工具 + 注入系统提示词 tool:vdesk
│   ├── package.json         # DSH bundle 清单（name: dsh-vdesk, dsh.bundle.patch）
│   └── cordis.patch.yml     # 插入插件行：id dsh-vdesk / name dsh-vdesk
├── scripts/
│   ├── apply.sh             # 把 bundle 注册进 ~/.dsh/profiles/web（幂等，备份 package.json）
│   ├── uninstall.sh         # 反向注销 bundle（不动 /tmp 里的运行状态）
│   ├── selftest.sh          # 端到端自测（14 项）
│   ├── regression.sh        # stop 安全性回归（11 项）
│   ├── browser-isolation.sh # Chromium 浏览器隔离回归（10 项）
│   ├── features.sh          # 新能力回归（38 项：窗口坐标/wait/裁剪/diff/trace/DPI/paste/AT-SPI/OCR）
│   └── dde-isolation.sh     # DDE 会话耦合应用隔离回归（21 项：dde-file-manager 自动隔离/泄漏检测/stop 清理）
├── CHANGELOG.md             # 变更记录
├── LICENSE                  # MITNC-1.1
└── README.md
```

本地运行时产物（不进版本控制）：`backups/`（apply/uninstall 前的 profile 快照）、`logs/`。

运行时文件（不属于项目，可随时删）：

| 路径 | 内容 |
|---|---|
| `/tmp/dsh-vdesk/state.json` | 当前 display、尺寸、xvfb/openbox/x11vnc 的 pid |
| `/tmp/dsh-vdesk/shots/*.png` | 默认截图输出 |
| `/tmp/dsh-vdesk/trace/<stamp>/` | `vdesk_act` 的 before/after.png + steps.json（默认开启，`trace:false` 关闭） |
| `/tmp/dsh-vdesk/browser-profiles/<display>/<browser>/` | Chromium 系浏览器自动注入的独立 profile |
| `/tmp/dsh-vdesk/dbus/session.sock` | 专用 session D-Bus（`vdesk start` 起，`vdesk stop` 清） |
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
                                                     │  └─(python3-dbus)──▶ bin/vdesk_atspi.py ──▶ AT-SPI 总线（会话共享）
                                                     │  Xvfb :99 -screen 0 WxHx24
                                                     │  DISPLAY=:99 openbox
                                                     │  DISPLAY=:99 <apps>
                                                     │  x11vnc -display :99 -viewonly -localhost -rfbport 5999
                                                     ▼
                                              /tmp/dsh-vdesk/state.json
人类桌面 :0（未触碰）      ◀── vdesk view 只在人类主动要求时在 :0 打开只读 vncviewer
```

设计要点：

* **`bin/vdesk.mjs` 是唯一真相**：插件只是薄封装（把工具参数转成 CLI 调用并返回文本）。手工 `node bin/vdesk.mjs …` 与插件行为逐字一致，调试/排障先走 CLI。
* **完全隔离的另一个 X server**：`:99` 与 `:0` 各有自己的指针、焦点、窗口树和剪贴板 → 天然“不抢操作、剪贴板互不影响”。
* **显式 display**：所有子进程都带 `DISPLAY=:99`（CLI 自己的常量，不继承 DSH 的 `DISPLAY=:0`），杜绝误伤人类桌面。
* **状态记忆**：pid 存 `/tmp/dsh-vdesk/state.json`；即使状态文件丢了，`start` 会检测 `:99` 是否已有 X（`xrandr -d :99`）并补齐 openbox。
* **错误处理**：CLI 的失败以非零退出 + `vdesk error: …` 文本返回给模型；工具 `vdesk_act` 逐步返回 `ok/error`。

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
| `vdesk_start` | `size?: "1920x1080"`、`dpi?: number`、`vnc?: bool` | 启 Xvfb+openbox（幂等）；冷启动用 `Xvfb -dpi`，已存活用 `xrandr --dpi` 在线改；`vnc` 同时起只读 VNC。返回 `vdesk ready: …` |
| `vdesk_status` | — | JSON：display、alive、size、dpi、xftDpi、scale（dpi/96）、xvfb/openbox pid、vnc 地址、wine {prefix, logPixels}、sessionBus {pid, address, runtimeDir} |
| `vdesk_stop` | — | 杀该 display 的 Xvfb / openbox / x11vnc（以及连在 Xvfb 上的应用）与专用 session D-Bus，清 runtime 目录与 state.json |
| `vdesk_launch` | `argv: string[]`（必填）、`cwd?`、`env?: {K:V}`、`isolateSession?`、`verify?`、`verifyMs?`、`waitMs?`（默认 300） | `spawn` 到 `:99`，返回 `{pid, argv, display, profile, isolated?, session?, verify}`；`env` 透传；Chromium 系浏览器自动注入独立 profile；`dde-file-manager` 自动改走 `/usr/libexec` + 专用 session bus + 专用 runtime；`isolateSession:true` 对任意单实例/会话耦合应用启用同一隔离。启动后校验窗口落点（见「已知限制」） |
| `vdesk_windows` | — | JSON 数组：`{id, desktop, pid, x, y, w, h, title, overrideRedirect}`；x,y,w,h 是客户区（`xwininfo` 的 Absolute upper-left），不是窗口边框 |
| `vdesk_screenshot` | `windowId?`、`window?`、`crop?: [x,y,w,h]`、`out?` | root 全屏截图后按窗口/裁剪区域裁剪（弹层/菜单也能入画）；返回 JSON `{path, x, y, w, h, dpi, scale, window}`，模型随后 `read_image` path |
| `vdesk_act` | `steps: Step[]`（必填）、`window?`、`coord?: "root"\|"window"\|"logical"`、`trace?: bool` | 逐条执行 `xdotool`，返回每步 `{action, ok, at?, wait?, error?}`；默认保存 trace（before/after PNG + steps.json） |
| `vdesk_wait` | `window?`、`windowGone?`、`windowId?`、`windowIdGone?`、`titleChange?`、`pixelChange?`、`timeoutMs?`、`intervalMs?` | 轮询等待条件成立，返回 `{ok, timedOut?, waitedMs, condition, …}` |
| `vdesk_diff` | `before`、`after`、`threshold?` | 比较两张 PNG：`{changed, pixels, ratio, bbox}`（bbox 是变化包围盒，root 坐标）；阈值为单像素差阈值，默认 0 = 任意变化 |
| `vdesk_paste` | `text`（必填）、`window?`、`enter?`、`delay?` | 在 `:99` 自己的剪贴板写入文本再 Ctrl+V（保留与 `:0` 的剪贴板隔离，支持中文）；`enter` 再按 Return |
| `vdesk_window` | `window`（必填）、`move?: [x,y]`、`resize?: [w,h]`、`maximize?`、`activate?` | 窗口移动/缩放/最大化/激活；返回操作后客户区几何 |
| `vdesk_tree` | `window?`、`maxDepth?`、`maxNodes?`、`actions?` | AT-SPI 可访问性树：`{role, name, extents, childCount, depth, actions?}`（extents 统一换算成屏幕坐标） |
| `vdesk_find` | `text?`、`role?`、`window?`、`limit?`、`actions?` | 按名字子串 / role 过滤 AT-SPI 节点，返回匹配项及 actions |
| `vdesk_click_text` | `text`（必填）、`window?`、`role?`、`enter?`、`noOcr?` | 点击显示该文本的控件：优先 AT-SPI action，否则节点中心指针点击，再否则 OCR 词框中心；返回 `{ok, method, at, node?}` |
| `vdesk_ocr` | `window?`、`crop?`、`text?`、`lang?` | tesseract OCR（2x 放大 + psm 11）：返回文本与词框（屏幕坐标），`text` 过滤 |
| `vdesk_preview` | `action?: "start"\|"stop"\|"view"` | 起/停 view-only VNC（`127.0.0.1:5999`）；`view` 在 `:0` 执行 `vncviewer localhost:5999` |

### `vdesk_act` 的 Step 对象

| action | 字段 | 说明 |
|---|---|---|
| `move` | `x, y` / `wx, wy` / `cx, cy` | `xdotool mousemove <x> <y>`（不带 `--sync`） |
| `click` | `x?, y?` / `wx?, wy?` / `cx?, cy?`, `button?=1, count?=1, delay?=80` | 给了坐标先移动再点 |
| `dblclick` | 同上 | `count=2` |
| `rightclick` | 同上 | `button=3` |
| `type` | `text` | `xdotool type --delay 12 -- <text>`（ASCII/常见 Unicode 可用；中文输入法请用 `paste` 或 `vdesk_paste`） |
| `key` | `keys: "ctrl+l"` 或字符串数组 | `xdotool key --clearmodifiers …`（xdotool 键名/组合键） |
| `drag` | `fromX/fromY` 或 `fromWx/fromWy` 或 `fromCx/fromCy`；`toX/toY` 或 `toWx/toWy` 或 `toCx/toCy`；`button?=1` | mousedown → mousemove → mouseup |
| `scroll` | `direction: "up"\|"down"`, `amount?=3`, 可选坐标 | 给了坐标先移动，再点击滚轮按钮 4/5 |
| `sleep` | `ms` | 等待（仅 CLI 本地 sleep，不是 xdotool） |
| `focus` | `windowId?` / `window?` | `xdotool windowactivate --sync <id>`（selector 也行） |
| `windowclose` | `windowId?` / `window?` | `xdotool windowclose <id>` |
| `paste` | `text`, `enter?` | 走 `:99` 剪贴板 + Ctrl+V（等价于 `vdesk_paste`） |

任何一步失败就停，后续步骤不执行（结果里 `ok:false` 的那步带 `error`）。

**坐标系**：
* `x, y` 是 root 屏幕像素（或按顶层 `coord` 解释：`window` = 窗口客户区像素，`logical` = 像素 ÷ (dpi/96)）。
* `wx, wy` 是窗口客户区相对像素；`cx, cy` 是 0..1 比例（窗口内 `(cx*w, cy*h)`）。
* 窗口相对坐标需要窗口选择器：顶层 `window` 或 step 里的 `window`。选择器写法：`0x00e0000c`（id）、标题正则、`pid:1234`、`focused`。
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
node bin/vdesk.mjs view        # 在 :0 上开只读 vncviewer（人类主动看时用）
node bin/vdesk.mjs stop
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `VDESK_DISPLAY` | `:99` | 虚拟 display 号（改这里需重新 `start`；插件侧无需改） |
| `VDESK_VNC_PORT` | `5999` | VNC 端口（仅监听 127.0.0.1） |
| `VDESK_STATE_DIR` | `/tmp/dsh-vdesk` | 状态文件、截图与浏览器 profile 目录 |
| `VDESK_HUMAN_DISPLAY` | `:0` | `vdesk view` 开预览窗的 display；`vdesk_launch` 的泄漏校验用它做 `:0` 窗口快照对比 |
| `VDESK_CLI` | — | 插件查找 CLI 的覆盖路径；未设置时按 `bundle/index.js` 相对位置解析 |

## 测试

```bash
bash scripts/selftest.sh            # 14 项：失败路径 → start → launch xterm → windows → shot → act → 指针断言 → 清理
bash scripts/regression.sh          # 11 项：stop 不误杀无关进程；会 stop → start --vnc 一次
bash scripts/browser-isolation.sh   # 10 项：Chromium 默认独立 profile / 回收无窗口实例 / stop 不波及主窗口浏览器（无浏览器时跳过）
bash scripts/features.sh            # 38 项：窗口坐标/wait/裁剪/diff/trace/DPI/paste/AT-SPI/OCR（缺 zenity/tesseract/jq 时自动跳过对应节）
bash scripts/dde-isolation.sh       # 21 项：DDE 会话耦合应用隔离 / 泄漏检测 fail-loud / stop 清 session bus（无 dde-file-manager 时跳过）
```

依赖：`xterm`、ImageMagick（`convert`）、`wmctrl`、`xdotool`、`xrandr`、`xwininfo`、`xdpyinfo`、`python3`（`regression.sh` 的诱饵进程）、`xclip`（paste）、`dbus-daemon`（session 隔离，DDE 应用需要）、`python3-dbus` + `libatspi`（tree/find/click-text）、`tesseract` + `chi_sim`（ocr，可选）；`browser-isolation.sh` 需要本机有 Chromium 系浏览器，`features.sh` 的 AT-SPI 节需要 `zenity`，`dde-isolation.sh` 需要 `dde-file-manager`，没有则跳过。

## 已知限制

* **X11-only**：依赖 `DISPLAY=:99` 与 `xdotool/import/wmctrl/x11vnc`。宿主切到 Wayland（Deepin treeland）后需换成 headless wlroots 合成器 + 相应输入/截图后端；插件工具接口可保持不变。
* **软件渲染**：Xvfb 走 llvmpipe。普通 GUI（对话框、安装器、文本工具）正常；GPU 重负载（游戏/视频剪辑/3D）会慢。要 GPU 得换 headless wlroots + EGL（`WLR_RENDERER=gles2`，走真实 render node）。
* **单显示、单会话共享**：所有会话共用一个 `:99`（默认）。多 session 并行要按 display 隔离（`VDESK_DISPLAY` + 每实例 state dir）；目前未做多实例调度。
* **输入文本**：`xdotool type` 对 ASCII 与多数 Unicode 字符有效，但依赖 X 键位映射；CJK 输入法合成（组合输入）不在此支持范围——要么在应用内粘贴（`xclip` 属另一 display 的剪贴板，需应用内实现），要么把文件/参数传给 CLI。
* **剪贴板**：`:99` 与 `:0` 隔离（这就是目的）。要在两边传文本得显式桥接（x11vnc 的剪贴板同步目前是 view-only，未启用）。
* **VNC 只读**：`x11vnc -viewonly`，只绑定 127.0.0.1——仅供本地观察，不能反向操作。
* **无安全沙箱**：`:99` 里的程序仍以当前用户身份运行，能访问你的文件系统。这是“防打扰”，不是“防恶意”；安全隔离请另用容器/沙盒。
* **不接管已有窗口**：`:99` 上只看到虚拟屏里启动的应用；人类 `:0` 上已经开着的应用不会搬过来（需要在其 `:99` 重新启动）。
* **AT-SPI 树是会话级共享的**：accessibility bus 同时挂载 `:0` 与 `:99` 的应用，`vdesk_tree` / `vdesk_find` 按「窗口标题匹配顶层 frame」过滤（无窗口选择器时用 `:99` 的窗口标题列表），不会把 `:0` 的应用拉进来。部分工具包的 extents 是窗口相对坐标（如 zenity 从 0,0 开始），CLI 会按窗口原点自动加偏移；个别应用（Wine/无 a11y 的 X 应用）看不到树，走 OCR 回退。
* **OCR 需要 tesseract**（含 `chi_sim` 语言包）；`vdesk_ocr` 先把截图放大 2 倍并用 psm 11（稀疏文本），坐标再除回原始比例。识别质量取决于字号与缩放。
* **DPI**：`vdesk_status` 报的是 X server 的 DPI（`xdpyinfo`）与 `Xft.dpi`（`xrdb`）；`GDK_SCALE` 是进程环境变量、Wine `LogPixels` 是注册表项（`vdesk_status` 只读 `WINEPREFIX` 的 `user.reg`），它们不是 display 属性。`vdesk_start --dpi` 冷启动走 `Xvfb -dpi`，已存活走 `xrandr --dpi`（在线生效，不改尺寸）。
* **`window` 选择器取第一个匹配**：标题正则是按 `wmctrl` 列表顺序取首个匹配；多个同类窗口请用 id 或 pid 选择器。
* **`vdesk_act` 的 trace 默认开启**：每次调用（未传 `trace:false`）会在 `<VDESK_STATE_DIR>/trace/<时间戳>/` 落 `before.png`、`after.png`、`steps.json`，长期运行会累积，按需清理。
* **`windowclose` 不保证终止进程**：`xdotool windowclose` 只销毁窗口，xterm 等进程可能变成无窗口的孤儿继续活着。要连带杀进程用 `vdesk_stop`（随 Xvfb 一起退出），或按 pid 清理。
* **`vdesk stop` 按进程身份清理**：按 `argv[0]` basename（Xvfb/x11vnc/openbox）+ argv/environ 里 display 精确相等来匹配，不按命令行子串。
* **Chromium 系浏览器默认注入独立 profile**：`vdesk_launch` 识别 `microsoft-edge` / `msedge` / `google-chrome*` / `chromium*` / `brave*` / `vivaldi*` / `opera*` / `yandex-browser*`，未显式给 `--user-data-dir` 时自动注入 `<VDESK_STATE_DIR>/browser-profiles/<display>/<browser>`；显式给了就尊重用户。原因：Chromium 的 SingletonLock 会把同 profile 的新启动转发给已有实例——那个实例若在 `:0`，窗口就开在人类屏幕上。规则：**永远不要给 `vdesk_launch` 传人类正在用的 profile**（例如 `~/.local/share/pwa-dsh` 或 `~/.config/microsoft-edge`）。
* **无窗口浏览器实例会被回收**：`windowclose` 后 Chromium 进程可能继续无窗口存活，同 profile 再启动会被原实例接管、永远等不到窗口；CLI 在启动前发现同 profile 实例在本 display 无窗口时会先结束它再启动。有窗口的实例则正常复用（新标签开在已有窗口里）。
* **会话耦合应用（DDE 单实例）会绕过 `DISPLAY` 把窗口开到 `:0`**：`dde-file-manager` 等按 session D-Bus 名称判断已有实例的应用，不看 `DISPLAY`；共享人类会话总线时，启动会转发到 `:0` 的实例，窗口弹在人类桌面。`vdesk start` 会给本 display 起一条专用 `dbus-daemon`（`/tmp/dsh-vdesk/dbus/session.sock`，state 里记 `sessionBus*`）；`vdesk_launch` 对 `dde-file-manager` 自动改为 `/usr/libexec/dde-file-manager`（绕开 `/usr/bin` 包装脚本的 dbus-send 转发与 `file-manager.sh` 回退）+ 专用 session bus + 专用 `XDG_RUNTIME_DIR`；其他会话耦合应用用 `isolateSession:true`（`--isolate-session`）。**不要把人类正在用的 `DBUS_SESSION_BUS_ADDRESS` / `XDG_RUNTIME_DIR` 通过 `env` 传给 `vdesk_launch`**——那会把窗口又送回 `:0`。
* **启动后的泄漏校验（默认开启）**：`vdesk_launch` 在 `verifyMs`（默认 1500ms）内观察 `:99` 是否出现属于本次启动进程树（`_NET_WM_PID` 沿 ppid 链归属）的窗口，并对比 `:0` 前后窗口 id 集合。若 `:99` 无窗口而 `:0` 有新窗口 → 输出 `verify.escaped=true` 并在 stderr 写 `vdesk error: window escaped to human display :0 ...`，退出码 1（fail-loud，并提示用 `isolateSession` 重试）。何时会漏报/误报：窗口晚于 `verifyMs` 才出现会漏（`verify.note` 会说明「未观察到窗口」）；`:0` 上恰好有别人新开的窗口会误报。非 GUI 程序建议 `verify:false`。

## 许可证

[MITNC-1.1（MIT + No Capture License）](LICENSE) —— 非 OSI 开源，详见 LICENSE。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
