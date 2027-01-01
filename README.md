# dsh-vdesk — DSH 的独立虚拟 X 桌面

[![dsh-plugin topic](https://img.shields.io/badge/topic-dsh--plugin-4D6BFE?style=flat-square)](https://github.com/topics/dsh-plugin)
[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red?style=flat-square)](LICENSE)

给 DeepSeek Harness（DSH）里的 AI 一个**独立的 GUI 工作台**：Xvfb `:99` + openbox + 可选只读 VNC。
AI 在其中启动窗口、截图、点按、打字、验证；人类自己的 `:0`（鼠标、焦点、剪贴板、窗口）完全不受影响。

> 项目位置：`<repo>`（独立项目，不依赖 DSH 源码、不依赖 CUA 插件）。
> 当前状态（2027-01-01 接手时）：已注册进 `~/.dsh/profiles/web` 并**热加载生效**；`:99` 上跑着 Xvfb 1920x1080 + openbox，x11vnc 监听 `127.0.0.1:5999`（view-only）。接手记录与缺陷台账见 `docs/HANDOVER.md`。

## 目录

```
dsh-vdesk/
├── bin/vdesk.mjs            # 唯一核心：CLI，纯 Node 标准库，无第三方依赖
├── bundle/
│   ├── index.js             # DSH Cordis 插件：注册 8 个 vdesk_* 工具 + 注入系统提示词 tool:vdesk
│   ├── package.json         # DSH bundle 清单（name: dsh-vdesk, dsh.bundle.patch）
│   └── cordis.patch.yml     # 插入插件行：id dsh-vdesk / name dsh-vdesk
├── scripts/
│   ├── apply.sh             # 把 bundle 注册进 ~/.dsh/profiles/web（幂等，备份 package.json）
│   ├── uninstall.sh         # 反向注销 bundle（不动 /tmp 里的运行状态）
│   ├── selftest.sh          # 一键自测：失败路径 → start → launch xterm → windows → shot → act → 指针断言 → 清理
│   ├── regression.sh        # 安全回归：stop 不误杀诱饵进程 + stop→start 恢复
│   └── browser-isolation.sh # 浏览器隔离回归：默认注入独立 profile / windowclose 后回收 / stop 不波及主窗口浏览器
├── docs/
│   └── HANDOVER.md          # 接手文档：现状快照、缺陷台账、待办、维护流程
├── backups/                 # apply.sh 每次改动 profile 前留下的 package.json 备份
├── logs/                    # 预留日志目录
└── README.md                # 本文件（架构、工具参考、维护手册）
```

运行时文件（不属于项目，可随时删）：

| 路径 | 内容 |
|---|---|
| `/tmp/dsh-vdesk/state.json` | 当前 display、尺寸、xvfb/openbox/x11vnc 的 pid |
| `/tmp/dsh-vdesk/shots/*.png` | 默认截图输出 |
| `~/.dsh/profiles/web/package.json` | `dependencies["dsh-vdesk"] = "link:<repo>/bundle"`，`dsh.profile.bundles` 追加 `dsh-vdesk` |
| `~/.dsh/profiles/web/node_modules/dsh-vdesk` | 指向 `bundle/` 的软链（apply.sh 建立） |

## 架构

```
模型/会话
  │  vdesk_start / vdesk_launch / vdesk_windows / vdesk_screenshot / vdesk_act / vdesk_preview / vdesk_status / vdesk_stop
  ▼
bundle/index.js  ──(execFile node bin/vdesk.mjs …)──▶  bin/vdesk.mjs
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

> 以下命令以仓库根目录为工作目录（`cd <repo>`）。

```bash
# 注册 bundle 到 web profile（幂等；会先备份 profile 的 package.json 到 backups/）
bash scripts/apply.sh ~/.dsh/profiles/web

# 离线校验组合（不启动服务；应 exit 0 且输出里有 dsh-vdesk 行）
cd /path/to/dsh-src
node --import tsx/esm apps/cli/src/bin.ts --profile web --dump-config | grep -n dsh-vdesk

# 热加载：web profile 的 patchReload=live —— 改完 bundle 后 touch 一下用户补丁层即可（见“维护手册”）
touch ~/.dsh/profiles/web/cordis.patch.yml

# 卸载 bundle（保留 /tmp 运行状态；如需一并停止先跑 vdesk stop）
bash scripts/uninstall.sh ~/.dsh/profiles/web
```

插件在 Plugins 页以独立 bundle 卡片 `dsh-vdesk` 出现（和 `dsh-cua-linux` 是并列的两张卡片，互不依赖）。

## 工具参考（模型看到的就是这些）

| 工具 | 参数 | 返回 / 说明 |
|---|---|---|
| `vdesk_start` | `size?: "1920x1080"`、`vnc?: bool` | 启 Xvfb+openbox（幂等）；`vnc` 同时起只读 VNC。返回 `vdesk ready: …` |
| `vdesk_status` | — | JSON：display、alive、size、openbox pid、vnc 地址 |
| `vdesk_stop` | — | 杀 openbox / x11vnc / Xvfb（及它们的子进程），清 state.json |
| `vdesk_launch` | `argv: string[]`（必填）、`cwd?`、`waitMs?`（默认 300） | `spawn` 到 `:99`，返回 `{pid, argv, display, profile}`；Chromium 系浏览器未显式给 `--user-data-dir` 时自动注入独立 profile（见下） |
| `vdesk_windows` | — | JSON 数组：`{id, desktop, pid, x, y, w, h, title}`（来自 `wmctrl -lGp`） |
| `vdesk_screenshot` | `windowId?`、`out?` | `import -window root|<id> <out>`；返回 PNG 绝对路径。模型随后 `read_image` 看 |
| `vdesk_act` | `steps: Step[]`（必填） | 逐条执行 `xdotool`，返回每步 `{action, ok, error?}` |
| `vdesk_preview` | `action?: "start"\|"stop"\|"view"` | 起/停 view-only VNC（`127.0.0.1:5999`）；`view` 在 `:0` 执行 `vncviewer localhost:5999` |

### `vdesk_act` 的 Step 对象

| action | 字段 | 说明 |
|---|---|---|
| `move` | `x, y` | `xdotool mousemove --sync` |
| `click` | `x?, y?, button?=1, count?=1, delay?=80` | 给了 x/y 先移动再点 |
| `dblclick` | `x?, y?` | 同上，`count=2` |
| `rightclick` | `x?, y?` | `button=3` |
| `type` | `text` | `xdotool type --delay 12 -- <text>`（ASCII/常见 Unicode 可用；输入法合成需应用自己处理） |
| `key` | `keys: "ctrl+l"` 或字符串数组 | `xdotool key --clearmodifiers …`（xdotool 键名/组合键） |
| `drag` | `fromX, fromY, toX, toY, button?=1` | mousedown → mousemove → mouseup |
| `scroll` | `direction: "up"\|"down"`, `amount?=3` | 点击滚轮按钮 4/5 |
| `sleep` | `ms` | 等待（仅 CLI 本地 sleep，不是 xdotool） |
| `focus` | `windowId` | `xdotool windowactivate --sync <id>` |
| `windowclose` | `windowId` | `xdotool windowclose <id>` |

任何一步失败就停，后续步骤不执行（结果里 `ok:false` 的那步带 `error`）。

## CLI 参考（人工/排障用）

```bash
node bin/vdesk.mjs status
node bin/vdesk.mjs start 1920x1080 --vnc
node bin/vdesk.mjs launch -- xterm
node bin/vdesk.mjs windows
node bin/vdesk.mjs shot [--window 0x…] [--out /path/shot.png]
node bin/vdesk.mjs act '[{"action":"click","x":300,"y":250},{"action":"type","text":"echo hi"},{"action":"key","keys":"Return"}]'
node bin/vdesk.mjs preview [--stop]
node bin/vdesk.mjs view        # 在 :0 上开只读 vncviewer（人类主动看时用）
node bin/vdesk.mjs stop
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `VDESK_DISPLAY` | `:99` | 虚拟 display 号（改这里需重新 `start`；插件侧无需改） |
| `VDESK_VNC_PORT` | `5999` | VNC 端口（仅监听 127.0.0.1） |
| `VDESK_STATE_DIR` | `/tmp/dsh-vdesk` | 状态文件与截图目录 |
| `VDESK_HUMAN_DISPLAY` | `:0` | 仅 `vdesk view` 使用——它要在人类桌面开预览窗 |

## 验证清单（改完必须跑）

```bash
bash scripts/selftest.sh            # 14 项：失败路径 → start → launch → windows → shot → act → 指针断言 → 清理
bash scripts/selftest.sh --stop     # 跑完顺手关停虚拟桌面
bash scripts/regression.sh          # 11 项：stop 不误杀无关进程；会 stop → start --vnc 一次
bash scripts/browser-isolation.sh   # 10 项：Chromium 浏览器默认独立 profile / 回收无窗口实例 / stop 不波及主窗口浏览器
```

`selftest.sh` 会：
1. `launch -- /nonexistent/...` 必须非零退出、只输出 `vdesk error: ...`、没有未处理异常的堆栈；
2. `start 1920x1080` 并确认 `alive=true`；
3. 在 `:99` 上启动 `xterm -T dsh-vdesk-selftest`，`windows` 按 pid 找到窗口与中心点；
4. `shot` 落盘到 `/tmp/dsh-vdesk/selftest/shot-*.png` 并检查非空；
5. `act`：点击窗口中央、输入 `echo VDESK-SELFTEST` + Return、等待；再 `shot`，用 `convert difference -threshold 0` 统计**真实变化像素数**（`compare -metric AE` 在 IM7 Q16 给的是量化误差和，不是像素计数）；
6. 断言 `:99` 指针确实到过 (800,600) 与 (321,123)（合成输入落在虚拟屏上的确证）；
7. 清理：`windowclose` 后按 pid 确保 xterm 进程已退出（`windowclose` 只销毁窗口，进程可能变孤儿）；
8. 打印 PASS/FAIL 汇总，退出码 0/1。

> 不再断言「人类 `:0` 指针前后相等」：人类自己动鼠标就会让它假失败，`:0` 不存在时两个空串相等又会假通过。隔离性由第 6 步的 `:99` 断言 + CLI 的 `DISPLAY` 常量保证。

`browser-isolation.sh`（机器上有 Chromium 系浏览器时才跑，没有则跳过）：
1. 不给 `--user-data-dir` 直接 `vdesk_launch` 一个浏览器 → 返回的 `argv` 里应带 `--user-data-dir=<VDESK_STATE_DIR>/browser-profiles/<display>/<browser>`，`profile` 字段非空，窗口落在 `:99`；
2. `windowclose` 后同 profile 再启动 → 无窗口残留实例被回收，重新出窗口；
3. `vdesk stop` → 测试前已在运行的浏览器进程（人类主窗口）全部存活，`:99` 的测试浏览器消失。

插件加载的额外验证（改了个 bundle 后）：

```bash
cd /path/to/dsh-src
node --import tsx/esm apps/cli/src/bin.ts --profile web --dump-config | grep -n dsh-vdesk   # exit 0 + 出现 dsh-vdesk 行
```

## 已知限制

* **X11-only**：依赖 `DISPLAY=:99` 与 `xdotool/import/wmctrl/x11vnc`。宿主切到 Wayland（Deepin treeland）后需换成 headless wlroots 合成器 + 相应输入/截图后端；插件工具接口可保持不变。
* **软件渲染**：Xvfb 走 llvmpipe。普通 GUI（对话框、安装器、文本工具）正常；GPU 重负载（游戏/视频剪辑/3D）会慢。要 GPU 得换 headless wlroots + EGL（`WLR_RENDERER=gles2`，走真实 render node）。
* **单显示、单会话共享**：所有会话共用一个 `:99`（默认）。多 session 并行要按 display 隔离（`VDESK_DISPLAY` + 每实例 state dir）；目前未做多实例调度。
* **输入文本**：`xdotool type` 对 ASCII 与多数 Unicode 字符有效，但依赖 X 键位映射；CJK 输入法合成（组合输入）不在此支持范围——要么在应用内粘贴（`xclip` 属另一 display 的剪贴板，需应用内实现），要么把文件/参数传给 CLI。
* **剪贴板**：`:99` 与 `:0` 隔离（这就是目的）。要在两边传文本得显式桥接（x11vnc 的剪贴板同步目前是 view-only，未启用）。
* **VNC 只读**：`x11vnc -viewonly`，只绑定 127.0.0.1——仅供本地观察，不能反向操作。
* **无安全沙箱**：`:99` 里的程序仍以当前用户身份运行，能访问你的文件系统。这是“防打扰”，不是“防恶意”；安全隔离请另用容器/沙盒。
* **不接管已有窗口**：`:99` 上只看到虚拟屏里启动的应用；人类 `:0` 上已经开着的应用不会搬过来（需要在其 `:99` 重新启动）。
* **`windowclose` 不保证终止进程**：`xdotool windowclose` 只销毁窗口，xterm 等进程可能变成无窗口的孤儿继续活着。要连带杀进程用 `vdesk_stop`（随 Xvfb 一起退出），或在自测里按 pid 清理。
* **`vdesk stop` 只清身份匹配的进程**：按 `argv[0]` basename（Xvfb/x11vnc/openbox）+ argv/environ 里 display 精确相等来匹配，**不按命令行子串**——否则任何 shell/编辑器只要命令行里带 `Xvfb :99` 字样就会被误杀（已修复并加了 `regression.sh`）。
* **Chromium 系浏览器默认注入独立 profile**：`vdesk_launch` 识别 `microsoft-edge` / `msedge` / `google-chrome*` / `chromium*` / `brave*` / `vivaldi*` / `opera*` / `yandex-browser*`，未显式给 `--user-data-dir` 时自动注入 `<VDESK_STATE_DIR>/browser-profiles/<display>/<browser>`；显式给了就尊重用户。原因：Chromium 的 SingletonLock 会把同 profile 的新启动转发给已有实例——那个实例若在 `:0`，窗口就开在人类屏幕上（实测：在 `:99` 用 `:98` 的 profile 启动，新进程退出、窗口出现在 `:98`）。规则：**永远不要给 `vdesk_launch` 传人类正在用的 profile**（例如 `~/.local/share/pwa-dsh` 或 `~/.config/microsoft-edge`）。
* **无窗口浏览器实例会被回收**：`windowclose` 后 Chromium 进程可能继续无窗口存活，同 profile 再启动会被原实例接管、永远等不到窗口；CLI 在启动前发现同 profile 实例在本 display 无窗口时会先结束它再启动。有窗口的实例则正常复用（新标签开在已有窗口里）。

## 维护手册（给未来的维护 session）

1. **先读本 README 和 `bin/vdesk.mjs` 头部注释**，再用 `node bin/vdesk.mjs status` 确认真实状态。不要凭记忆改。
2. **改 CLI 后**：`node --check bin/vdesk.mjs` → `bash scripts/selftest.sh`。CLI 改动即时生效（插件每次调用都 `execFile node …`）。
3. **改 `bundle/index.js` 后**：`node --check bundle/index.js` → `touch ~/.dsh/profiles/web/cordis.patch.yml` 触发热重载（web profile `patchReload: live`）→ 新会话的系统提示里应出现 `/tool:vdesk/` 的指引。改工具 schema 时保持 `parameters` 为 JSON Schema 对象根（`{type:'object',properties:{…}}`）——`ctx.tools.register` 原样投影给模型，扁平写法会得到 `type: null` 报错。
4. **改 `bin/vdesk.mjs` 的命令行参数/输出格式**：同步更新 `bundle/index.js` 里 `run([...])` 的调用；工具返回的字符串不要依赖人类可读格式以外的隐藏状态。
5. **迁移 profile 注册**：`scripts/apply.sh <profile-dir>` 可重放；它只改目标 profile 的 `package.json`（备份在 `backups/`）并建 `node_modules/dsh-vdesk` 软链。`uninstall.sh` 是它的逆操作。
6. **不要手改 DSH 源码来让本插件工作**；整个方案走 DSH 公开插件 API（`ctx.tools.register` / `ctx.systemPrompt.section` / `ctx.effect`）。
7. **状态文件与运行时目录可删**：`/tmp/dsh-vdesk` 丢失只会丢 pid 记录；`vdesk start` 会重新探测 `:99` 并补 openbox。`vdesk stop` 才是清理进程。
8. **回归检查清单**（每次改动至少跑）：
   - `node bin/vdesk.mjs status`（alive=true，vnc 可空）
   - `selftest.sh` 全 PASS（14 项）
   - 动过 stop / 进程判定 → `regression.sh` 全 PASS（11 项）
   - 动过 launch / 浏览器识别 → `browser-isolation.sh` 全 PASS（10 项）
   - `xdotool`/`import` 命令全部带 `DISPLAY=:99`（grep 一遍脚本，确认没有漏掉 `envWithDisplay` 的调用）
   - 插件热加载后系统提示出现 `tool:vdesk`
   - `:0` 的指针/剪贴板未被测试触碰：`selftest.sh` 里只看 `:99` 指针；剪贴板可手工 `xclip -o -selection clipboard` 在跑 act 前后对比
9. **踩过的坑（别踩回去）**：
   - `xdotool mousemove --sync X Y` 在指针已经位于目标坐标时不会产生 MotionNotify，`--sync` 会一直等——实测在连续两次移动到同一点时直接挂住（单步 20s 超时）。`bin/vdesk.mjs` 里所有 move/drag 已去掉 `--sync`（只有 `focus` 的 `windowactivate --sync` 保留）。加新动作时注意这一点。
   - **进程清理禁用命令行子串匹配**：旧版 `cmdStop` 用 `cmdline.includes('Xvfb') && cmdline.includes(':99')` 兜底，把执行 stop 的 shell 一起 SIGTERM 了（实测）。现在用 `isXvfbProc/isVncProc/isOpenboxProc`（argv[0] basename + argv/environ 精确匹配）。
   - **spawn 失败是异步事件**：`launch` 必须 `await` 一次 `spawn`/`error` 竞态再 `unref()`，否则 ENOENT 会以未处理 error 事件崩掉，还会先打印一行没有 pid 的 JSON。
   - **`windowclose` 不等于杀进程**：自测收尾要按 pid 补刀。
   - **`compare -metric AE` 不是变化像素数**：IM7 Q16 返回量化误差和；要像素计数用 `convert a b -compose difference -composite -threshold 0 -format '%[fx:round(mean*w*h)]' info:`。
   - **Chromium 会改写 `/proc/<pid>/cmdline`**（setproctitle）：启动后 argv 变成「空格拼接的单字符串」，按 argv 数组精确匹配找不到 `--user-data-dir=...`。判断某浏览器进程是否用某个 profile，要在 cmdline 文本里找精确的 `--user-data-dir=<profile>` 并校验可执行文件名仍是浏览器。
   - **不要用 `pkill chrome` / `pkill msedge` 清理**：那会连人类主窗口的浏览器一起杀。用 `vdesk stop`（只清 :99 的显示进程，浏览器随 Xvfb 退出）或按具体 pid。
10. **备份约定**：`apply.sh` 自动把 profile `package.json` 备份到 `backups/web-package.json.<时间戳>.bak`；改前可再手工 `cp` 一份到 `backups/`。临时备份不要放 `~/` 根目录。
11. **已知 TODO**：多 session 独立 display（每会话状态目录 + `VDESK_DISPLAY`）；Wayland 后端（headless wlroots/EGL）；`vdesk_act` 加 `paste`（剪贴板桥接）；把整条链路接进 DSH 的“该用虚拟屏”自动路由（目前靠系统提示词约束模型）。
12. **接手文档**：`docs/HANDOVER.md` 记录了 2027-01-01 接手时的现状快照、D1–D8 缺陷台账（现象/根因/修复/回归）、未修复待办和命令清单。接手先读它。

## 变更记录

| 日期 | 变更 |
|---|---|
| 2027-01-01 | 初始化：`bin/vdesk.mjs`、`bundle/`（8 个工具 + 系统提示 `tool:vdesk`）、`scripts/apply.sh`、`uninstall.sh`、`selftest.sh`；注册进 `~/.dsh/profiles/web` 并热加载生效；`selftest.sh` PASS=9 FAIL=0（start → launch xterm → windows → shot → act → 像素变化 → 人类指针未动） |
| 2027-01-01 | **接手维护**：修 D1 `stop` 按命令行子串误杀无关进程（实测杀掉执行 stop 的 shell）→ 改 argv 身份判定；修 D2 `launch` 不存在程序抛未处理 error 事件；重写 `selftest.sh`（14 项：失败路径、`:99` 指针断言取代不可靠的 `:0` 前后对比、按 pid 清理 xterm、真实像素差计数）；新增 `scripts/regression.sh`（11 项安全回归）；修 D6 `start` 存活时记录实测尺寸、D7 插件 CLI 路径改为 `VDESK_CLI`/`import.meta.url` 相对解析、D8 `vncPid` 按 display+端口匹配；新增 `docs/HANDOVER.md`；`git init` 接手基线。收尾验证：`selftest.sh` PASS=14 FAIL=0，`regression.sh` PASS=11 FAIL=0，`:99` 恢复运行（Xvfb+openbox+x11vnc） |
| 2027-01-01 | **浏览器隔离**：实测 `vdesk stop` 不误杀人类主窗口 Edge（8658/9807/14316 均存活，`:99` 的测试浏览器随 Xvfb 退出）；实测 Chromium SingletonLock 跨屏：`:98` 上的 profile 被 `:99` 启动复用、窗口出现在 `:98`；`vdesk_launch` 对 Chromium 系浏览器默认注入 `<state>/browser-profiles/<display>/<browser>` 的独立 `--user-data-dir`（显式给了则尊重），返回 JSON 增 `profile` 字段；`windowclose` 后无窗口残留实例在下次同 profile 启动前回收（注意 Chromium setproctitle 改写 cmdline）；新增 `scripts/browser-isolation.sh`（PASS=10）；`selftest.sh` PASS=14、`regression.sh` PASS=11 复核通过 |

## 许可证

[MITNC-1.1（MIT + No Capture License）](LICENSE) —— 非 OSI 开源，详见 LICENSE。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
