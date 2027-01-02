// dsh-vdesk — 给 DSH 一个独立的虚拟桌面（X11: Xvfb :99 + openbox；Wayland: headless Sway），供 AI 做 GUI 操作/测试，
// 不抢人类的鼠标、焦点与剪贴板。所有工具都通过 bin/vdesk.mjs 执行（纯 Node 标准库）。
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const pexec = promisify(execFile)
// CLI 定位：显式 VDESK_CLI 优先；否则按 bundle 的相对位置解析 ../bin/vdesk.mjs
// （Node 默认解析 symlink 到真实路径，所以 node_modules/dsh-vdesk -> bundle 的链接也能定位到仓库内）。
const CLI = process.env.VDESK_CLI || fileURLToPath(new URL('../bin/vdesk.mjs', import.meta.url))

export const name = 'dsh-vdesk'
export const inject = ['tools', 'systemPrompt']

const GUIDANCE = `You have an isolated virtual desktop for GUI work: Xvfb :99 + openbox on an X11 host, or a private headless Sway session on a Wayland host.

Use the vdesk_* tools whenever a task involves GUI: launching GUI apps, clicking, typing,
screenshots, UI tests, or verifying a GUI's behaviour. Do NOT drive the human's real desktop
with xdotool/import; do NOT open GUI apps on the human's desktop. The vdesk tools always target
the virtual desktop, so the human can keep using the computer undisturbed.

Typical loop:
  1. vdesk_start  (idempotent; starts Xvfb + openbox on X11, headless Sway on Wayland; optional dpi)
  2. vdesk_launch {argv:["xterm"]}   (any GUI program; argv array, no shell; optional env)
  3. vdesk_windows  (find window ids / titles / geometry; x,y,w,h are the client area)
  4. vdesk_screenshot  -> JSON with path (call read_image on the path) plus x,y,w,h,dpi,scale
  5. vdesk_act {steps:[...], window:"title regex"}  (click / move / type / key / drag / scroll / sleep / focus / paste)
  6. vdesk_wait {...} or per-step waitFor to wait for a window / title change / pixel change
  7. vdesk_screenshot again (or vdesk_diff) to verify the outcome from fresh state
  8. vdesk_stop when finished (optional)

Coordinates: window x,y,w,h are the client area origin/size reported by vdesk_windows
  (xwininfo on X11, Sway window rect on Wayland). In vdesk_act you can give
  x,y    root/screen pixels (or interpreted per coord: 'root' | 'window' | 'logical' where logical = pixels / (dpi/96))
  wx,wy  pixels relative to the window client area (needs a window selector; top-level or per-step "window")
  cx,cy  fraction 0..1 of the window client area
  drag  fromX/fromY/toX/toY or fromWx/fromWy/toWx/toWy or fromCx/fromCy/toCx/toCy
  Every step can carry waitFor: {window:"regex"|windowGone|titleChange|pixelChange, timeoutMs}.

For complex UIs prefer semantic targeting over guessed pixels:
  vdesk_tree {window?} -> AT-SPI nodes (role, name, extents, actions)
  vdesk_find {text?, role?, window?} -> matching nodes with extents and actions
  vdesk_click_text {text, window?} -> clicks via AT-SPI action, else pointer, else OCR (tesseract)
  vdesk_ocr {window?} -> tesseract text boxes in screen coordinates (fallback for apps without AT-SPI, e.g. Wine)
Text entry: vdesk_paste {text} writes to the virtual desktop's own clipboard and sends Ctrl+V
(xclip on X11, wl-copy on Wayland); it keeps clipboard isolation from the human desktop and works
with CJK/IME text. Use type{} only for ASCII into simple fields.

DPI facts: on X11 vdesk_status reports dpi, xftDpi, scale (dpi/96) and the wine prefix LogPixels;
vdesk_start {dpi:N} sets the X server DPI (Xvfb -dpi / xrandr --dpi). On Wayland dpi/scale come
from the Sway output scale (no xftDpi/wine fields); vdesk_start {dpi:N} changes that scale.
vdesk_act is logged to a trace dir (before/after PNG + steps JSON) by default; set trace:false to skip.

The cua_driver_native__* / cua_* tools operate the human's physical desktop — do not
use them for GUI tests; use vdesk_* instead. Shell build/test commands that need no GUI can
run normally on the host.

The virtual desktop uses software rendering (llvmpipe on X11, pixman on Wayland), so GPU-heavy
GUIs may be slow there; plain apps, dialogs, installers and text tools work normally.
vdesk_preview starts a view-only VNC on 127.0.0.1:5999 so the human can watch via vncviewer.

Chromium-based browsers (Edge/Chrome/Chromium/Brave/Vivaldi/Opera/Yandex) launched through
vdesk_launch automatically get an isolated --user-data-dir under the vdesk state dir; if you
pass --user-data-dir yourself it is respected. On Wayland hosts, Firefox-based browsers also
get an isolated --profile plus --new-instance --no-remote. Never point them at the human's own
profile (~/.config/microsoft-edge, ~/.local/share/pwa-dsh, ...): the existing instance on the
human's desktop takes over the launch and the window opens there. To clean up browsers on the
virtual desktop use vdesk_stop or the specific pid, never pkill by browser name.

Session-coupled apps (DDE single-instance programs such as dde-file-manager route through the
user's session D-Bus, not DISPLAY) leak their window to :0 unless they get a private session bus:
on X11 vdesk_launch does that automatically for dde-file-manager (and rewrites it to
/usr/libexec/dde-file-manager, bypassing the /usr/bin wrapper) or when isolateSession:true is
passed; the Wayland backend already runs every app on its own private session bus. After an X11
launch the CLI verifies the window lands on :99 and returns an error ("window escaped to human
display :0") if a new :0 window appeared instead; do not ignore that error — retry with
isolateSession:true (or pick a different program). vdesk_status reports the private session bus
(sessionBus) on X11 when it is running.`

const textOutput = {
  schema: { type: 'string' },
  render(_args, value) { return [{ type: 'text', text: String(value) }] },
}

export function apply(ctx) {
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'tool:vdesk',
    order: 3100,
    text: GUIDANCE,
    retirement: 'The virtual desktop tools are no longer available; their guidance no longer applies.',
  }))

  async function run(args, timeout = 60000) {
    try {
      const { stdout, stderr } = await pexec(process.execPath, [CLI, ...args], {
        timeout,
        maxBuffer: 8 * 1024 * 1024,
        env: process.env,
      })
      return [stdout.trim(), stderr.trim() ? `[stderr]\n${stderr.trim()}` : ''].filter(Boolean).join('\n')
    } catch (e) {
      const out = [e.stdout?.trim(), e.stderr?.trim()].filter(Boolean).join('\n')
      return `vdesk error: ${e.message}${out ? '\n' + out : ''}`
    }
  }

  function register(definition) {
    ctx.effect(() => ctx.tools.register(definition))
  }

  const windowSelector = { type: 'string', description: 'Window selector: 0x... id, title regex, pid:1234, or focused' }

  register({
    name: 'vdesk_start',
    description: 'Start the isolated virtual desktop (Xvfb :99 + openbox on X11, headless Sway on Wayland). Idempotent. Optionally set DPI (X server DPI on X11, Sway output scale on Wayland) and start a view-only VNC preview.',
    parameters: {
      type: 'object',
      properties: {
        size: { type: 'string', description: 'Screen size WxH, default 1920x1080' },
        dpi: { type: 'number', description: 'DPI (Xvfb -dpi / xrandr --dpi on X11; Sway output scale on Wayland)' },
        vnc: { type: 'boolean', description: 'Also start view-only VNC on 127.0.0.1:5999' },
      },
    },
    output: textOutput,
    async execute(args) {
      const argv = ['start']
      if (args.size) argv.push(args.size)
      if (args.dpi !== undefined) argv.push('--dpi', String(args.dpi))
      if (args.vnc) argv.push('--vnc')
      return run(argv)
    },
  })

  register({
    name: 'vdesk_status',
    description: 'Report the virtual desktop status as JSON: backend, alive, size, dpi, scale, VNC address; X11 adds xftDpi/xvfb/openbox/wine, Wayland adds waylandDisplay/sway/atspi.',
    parameters: { type: 'object', properties: {} },
    output: textOutput,
    async execute() { return run(['status']) },
  })

  register({
    name: 'vdesk_stop',
    description: 'Stop the virtual desktop (X11: kills Xvfb, openbox, x11vnc and all apps on :99; Wayland: kills headless Sway, private D-Bus, AT-SPI, wayvnc and all apps).',
    parameters: { type: 'object', properties: {} },
    output: textOutput,
    async execute() { return run(['stop']) },
  })

  register({
    name: 'vdesk_launch',
    description: 'Launch a GUI program on the virtual display (argv array; no shell). Returns JSON {pid, argv, display, profile, isolated?, session?, verify?, env?} (+ backend on Wayland). Chromium-based browsers get an isolated --user-data-dir unless argv already sets one (on Wayland also --ozone-platform=wayland); on Wayland Firefox-based browsers also get an isolated profile. dde-file-manager is rewritten to /usr/libexec/dde-file-manager and gets a private session D-Bus/XDG_RUNTIME_DIR on X11; the Wayland backend is always session-isolated. On X11, after spawn it verifies the window lands on :99 and fails loud (exit 1, "window escaped to human display") if a new :0 window appeared instead. env passes extra environment variables.',
    parameters: {
      type: 'object',
      properties: {
        argv: { type: 'array', items: { type: 'string' }, description: 'Program and arguments, e.g. ["xterm"] or ["/usr/bin/gedit", "file.txt"]' },
        cwd: { type: 'string', description: 'Working directory for the program' },
        env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra environment variables for the program (e.g. {"GDK_SCALE":"2"})' },
        isolateSession: { type: 'boolean', description: 'Give the program a private session D-Bus and XDG_RUNTIME_DIR (needed for DDE/single-instance apps that route through the session bus). Auto-enabled for dde-file-manager.' },
        verify: { type: 'boolean', description: 'After spawn, watch for the window on :99 and compare the :0 window set (default true). Set false for non-GUI programs you launch many times.' },
        verifyMs: { type: 'number', description: 'How long to watch for the window before checking :0 for new windows (default 1500)' },
        waitMs: { type: 'number', description: 'Wait this many ms after spawn before returning (default 300)' },
      },
      required: ['argv'],
    },
    output: textOutput,
    async execute(args) {
      const argv = ['launch']
      if (args.cwd) argv.push('--cwd', args.cwd)
      for (const [k, v] of Object.entries(args.env || {})) argv.push('--env', `${k}=${String(v)}`)
      if (args.isolateSession) argv.push('--isolate-session')
      if (args.verify === false) argv.push('--no-verify')
      if (args.verifyMs !== undefined) argv.push('--verify-ms', String(args.verifyMs))
      argv.push('--', ...args.argv.map(String))
      const r = await run(argv)
      const wait = Number.isFinite(args.waitMs) ? args.waitMs : 300
      await new Promise(res => setTimeout(res, wait))
      return r
    },
  })

  register({
    name: 'vdesk_windows',
    description: 'List windows on the virtual display as JSON: id, pid, title, geometry x, y, w, h (client area; xwininfo on X11, Sway window rect on Wayland), plus overrideRedirect.',
    parameters: { type: 'object', properties: {} },
    output: textOutput,
    async execute() { return run(['windows']) },
  })

  register({
    name: 'vdesk_screenshot',
    description: 'Capture the virtual display (or a window/crop region) from a root screenshot and crop. Returns JSON {path, x, y, w, h, dpi, scale, window}. Call read_image on the path. Cropping captures overlays; Wayland captures the composited screen so overlapping windows may be included.',
    parameters: {
      type: 'object',
      properties: {
        windowId: { type: 'string', description: 'Optional window id from vdesk_windows (X11 e.g. 0x0040000c; Wayland numeric e.g. 5); crops to the window client area' },
        window: windowSelector,
        crop: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4, description: 'Optional root-space crop [x, y, w, h]' },
        out: { type: 'string', description: 'Optional output path; default under the vdesk state dir' },
      },
    },
    output: textOutput,
    async execute(args) {
      const argv = ['shot', '--json']
      if (args.windowId) argv.push('--window', String(args.windowId))
      else if (args.window) argv.push('--window', String(args.window))
      if (Array.isArray(args.crop)) argv.push('--crop', args.crop.join(','))
      if (args.out) argv.push('--out', String(args.out))
      return run(argv, 60000)
    },
  })

  register({
    name: 'vdesk_act',
    description: 'Send mouse/keyboard steps to the virtual display, in order. Step actions: move{x,y|wx,wy|cx,cy}, click{x?,y?,button?,count?}, dblclick, rightclick, type{text}, key{keys}, drag{from*,to*}, scroll{direction,amount}, sleep{ms}, focus{windowId}, windowclose{windowId}, paste{text,enter?}. Steps may carry waitFor{} (same keys as vdesk_wait). Top level: window (selector used for wx/wy/cx/cy), coord ("root"|"window"|"logical"), trace (default true: saves before/after PNG + steps JSON). Wayland uses swaymsg/wtype and wl-copy for paste. Returns per-step ok/at/wait.',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: 'Ordered action objects, e.g. [{"action":"click","wx":20,"wy":30},{"action":"type","text":"hello"},{"action":"key","keys":"Return"}]',
          items: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] },
        },
        window: windowSelector,
        coord: { type: 'string', enum: ['root', 'window', 'logical'], description: 'How bare x/y in a step are interpreted (default root). "logical" divides by dpi/96.' },
        trace: { type: 'boolean', description: 'Save before/after screenshots and steps JSON under <state>/trace (default true)' },
      },
      required: ['steps'],
    },
    output: textOutput,
    async execute(args) {
      const payload = { steps: args.steps }
      if (args.window !== undefined) payload.window = args.window
      if (args.coord) payload.coord = args.coord
      if (args.trace !== undefined) payload.trace = args.trace
      return run(['act', '--json', JSON.stringify(payload)], 120000)
    },
  })

  register({
    name: 'vdesk_wait',
    description: 'Wait until a condition holds (polls every intervalMs): window (title regex appears), windowGone (no window title matches), windowId / windowIdGone, titleChange (title of the selected window differs from now), pixelChange {x?,y?,w?,h?,threshold?: fraction}. JSON {ok, timedOut?, waitedMs, ...}.',
    parameters: {
      type: 'object',
      properties: {
        window: { type: 'string', description: 'Title regex to wait for' },
        windowGone: { type: 'string', description: 'Title regex that must disappear' },
        windowId: { type: 'string', description: 'Window id to wait for' },
        windowIdGone: { type: 'string', description: 'Window id to wait for disappearance' },
        titleChange: { description: 'Window selector (string) whose title must change from now' },
        pixelChange: {
          type: 'object',
          description: 'Wait until pixels change vs a snapshot of the region {x,y,w,h,threshold} (threshold = changed-pixel fraction, default any change)',
          properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' }, threshold: { type: 'number' } },
        },
        timeoutMs: { type: 'number', description: 'Default 8000' },
        intervalMs: { type: 'number', description: 'Default 150' },
      },
    },
    output: textOutput,
    async execute(args) {
      const r = await run(['wait', JSON.stringify(args)], 120000)
      return r
    },
  })

  register({
    name: 'vdesk_diff',
    description: 'Compare two PNG screenshots: JSON with changed, pixels, ratio, and bbox [x,y,w,h] of the changed region (threshold = per-pixel difference threshold, default 0 = any change).',
    parameters: {
      type: 'object',
      properties: {
        before: { type: 'string', description: 'Path of the earlier PNG' },
        after: { type: 'string', description: 'Path of the later PNG' },
        threshold: { type: 'number', description: 'Per-pixel difference threshold (0..1), default 0' },
      },
      required: ['before', 'after'],
    },
    output: textOutput,
    async execute(args) {
      const argv = ['diff', '--before', String(args.before), '--after', String(args.after)]
      if (args.threshold !== undefined) argv.push('--threshold', String(args.threshold))
      return run(argv, 60000)
    },
  })

  register({
    name: 'vdesk_paste',
    description: 'Set the virtual desktop clipboard to text (xclip on X11, wl-copy on Wayland) and send Ctrl+V; optional enter presses Return, optional window activates the window first. Keeps clipboard isolation from the human desktop and works with CJK/IME text.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to paste' },
        window: windowSelector,
        enter: { type: 'boolean', description: 'Press Return after pasting' },
        delay: { type: 'number', description: 'Milliseconds between setting clipboard and Ctrl+V (default 80)' },
      },
      required: ['text'],
    },
    output: textOutput,
    async execute(args) {
      const argv = ['paste', '--text', String(args.text)]
      if (args.window) argv.push('--window', String(args.window))
      if (args.enter) argv.push('--enter')
      if (args.delay !== undefined) argv.push('--delay', String(args.delay))
      return run(argv, 30000)
    },
  })

  register({
    name: 'vdesk_window',
    description: 'Manage a window: move to x,y, resize to w,h, maximize, or activate. Returns the resulting geometry. On Wayland, move/resize enables floating and maximize fills the output (not Sway fullscreen).',
    parameters: {
      type: 'object',
      properties: {
        window: windowSelector,
        move: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: '[x, y] root coordinates' },
        resize: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: '[w, h]' },
        maximize: { type: 'boolean' },
        activate: { type: 'boolean' },
      },
      required: ['window'],
    },
    output: textOutput,
    async execute(args) {
      const argv = ['window', '--window', String(args.window)]
      if (Array.isArray(args.move)) argv.push('--move', args.move.join(','))
      if (Array.isArray(args.resize)) argv.push('--resize', args.resize.join(','))
      if (args.maximize) argv.push('--maximize')
      if (args.activate) argv.push('--activate')
      return run(argv, 30000)
    },
  })

  register({
    name: 'vdesk_tree',
    description: 'AT-SPI accessibility tree of a window (or all windows on the display) as JSON nodes: role, name, extents [x,y,w,h] in screen coords, childCount, depth, optional actions. Apps without AT-SPI return empty. X11 uses the shared session bus filtered by window titles; Wayland starts a private accessibility bus for the session.',
    parameters: {
      type: 'object',
      properties: {
        window: windowSelector,
        maxDepth: { type: 'number', description: 'Default 6' },
        maxNodes: { type: 'number', description: 'Default 400' },
        actions: { type: 'boolean', description: 'Include node actions' },
      },
    },
    output: textOutput,
    async execute(args) {
      const argv = ['tree']
      if (args.window) argv.push('--window', String(args.window))
      if (args.maxDepth !== undefined) argv.push('--max-depth', String(args.maxDepth))
      if (args.maxNodes !== undefined) argv.push('--max-nodes', String(args.maxNodes))
      if (args.actions) argv.push('--actions')
      return run(argv, 60000)
    },
  })

  register({
    name: 'vdesk_find',
    description: 'Find AT-SPI nodes by text (name substring) and/or role, optionally within one window. Returns matches with role, name, extents, actions.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        role: { type: 'string', description: 'AT-SPI role name, e.g. "button", "label"' },
        window: windowSelector,
        limit: { type: 'number', description: 'Max matches (default 20)' },
        actions: { type: 'boolean', description: 'Include node actions' },
      },
    },
    output: textOutput,
    async execute(args) {
      const argv = ['find']
      if (args.text) argv.push('--text', String(args.text))
      if (args.role) argv.push('--role', String(args.role))
      if (args.window) argv.push('--window', String(args.window))
      if (args.limit !== undefined) argv.push('--limit', String(args.limit))
      if (args.actions) argv.push('--actions')
      return run(argv, 60000)
    },
  })

  register({
    name: 'vdesk_click_text',
    description: 'Click the UI element showing the given text: tries AT-SPI action (or pointer at the node), falls back to OCR (tesseract) word center for apps without AT-SPI (e.g. Wine). Returns the method used and coordinates.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        window: windowSelector,
        role: { type: 'string', description: 'Optional AT-SPI role filter' },
        enter: { type: 'boolean', description: 'Press Return after clicking' },
        noOcr: { type: 'boolean', description: 'Skip the OCR fallback' },
      },
      required: ['text'],
    },
    output: textOutput,
    async execute(args) {
      const argv = ['click-text', '--text', String(args.text)]
      if (args.window) argv.push('--window', String(args.window))
      if (args.role) argv.push('--role', String(args.role))
      if (args.enter) argv.push('--enter')
      if (args.noOcr) argv.push('--no-ocr')
      return run(argv, 150000)
    },
  })

  register({
    name: 'vdesk_ocr',
    description: 'OCR the virtual display (or a window/crop) with tesseract and return text boxes in screen coordinates. Filter with text. Requires tesseract.',
    parameters: {
      type: 'object',
      properties: {
        window: windowSelector,
        crop: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4, description: '[x,y,w,h]' },
        text: { type: 'string', description: 'Filter words containing this text' },
        lang: { type: 'string', description: 'tesseract language list, default chi_sim+eng' },
      },
    },
    output: textOutput,
    async execute(args) {
      const argv = ['ocr']
      if (args.window) argv.push('--window', String(args.window))
      if (Array.isArray(args.crop)) argv.push('--crop', args.crop.join(','))
      if (args.text) argv.push('--text', String(args.text))
      if (args.lang) argv.push('--lang', String(args.lang))
      return run(argv, 150000)
    },
  })

  register({
    name: 'vdesk_preview',
    description: 'Control the view-only VNC preview of the virtual display: start (default), stop, or view (opens vncviewer on the human display).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'stop', 'view'], description: 'default: start' },
      },
    },
    output: textOutput,
    async execute(args) {
      const action = args.action || 'start'
      if (action === 'stop') return run(['preview', '--stop'])
      if (action === 'view') return run(['view'])
      return run(['preview'])
    },
  })
}
