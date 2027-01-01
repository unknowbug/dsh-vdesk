// dsh-vdesk — 给 DSH 一个独立的虚拟 X 桌面（Xvfb :99 + openbox），供 AI 做 GUI 操作/测试，
// 不抢人类的鼠标、焦点与剪贴板。所有工具都通过 bin/vdesk.mjs 执行（纯 Node 标准库）。
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const pexec = promisify(execFile)
// CLI 定位：显式 VDESK_CLI 优先；否则按 bundle 相对位置解析（换目录/换机器都能用）；
// 最后退回本机默认路径。这样项目搬走后插件不会静默指向旧地址。
const CLI = process.env.VDESK_CLI || (() => {
  const local = fileURLToPath(new URL('../bin/vdesk.mjs', import.meta.url))
  return fs.existsSync(local) ? local : '/home/Black/work/dsh-vdesk/bin/vdesk.mjs'
})()

export const name = 'dsh-vdesk'
export const inject = ['tools', 'systemPrompt']

const GUIDANCE = `You have an isolated virtual X desktop for GUI work (display :99, 1920x1080).

Use the vdesk_* tools whenever a task involves GUI: launching GUI apps, clicking, typing,
screenshots, UI tests, or verifying a GUI's behaviour. Do NOT drive DISPLAY :0 with
xdotool/import; do NOT open GUI apps on the human's desktop. The vdesk tools always target
the virtual display, so the human can keep using the computer undisturbed.

Typical loop:
  1. vdesk_start  (idempotent; starts Xvfb + openbox if needed)
  2. vdesk_launch {argv:["xterm"]}   (any GUI program; argv array, no shell)
  3. vdesk_windows  (find window ids / titles / geometry)
  4. vdesk_screenshot  -> returns a PNG path; call read_image on that path to look
  5. vdesk_act {steps:[...]}  (click / move / type / key / drag / scroll / sleep / focus)
  6. vdesk_screenshot again to verify the outcome from fresh state
  7. vdesk_stop when finished (optional)

The cua_driver_native__* / cua_* tools operate the human's physical desktop (:0) — do not
use them for GUI tests; use vdesk_* instead. Shell build/test commands that need no GUI can
run normally on the host.

The virtual display uses software rendering (llvmpipe), so GPU-heavy GUIs may be slow there;
plain apps, dialogs, installers and text tools work normally. vdesk_preview starts a
view-only VNC on 127.0.0.1:5999 so the human can watch via vncviewer.

Chromium-based browsers (Edge/Chrome/Chromium/Brave/Vivaldi/Opera/Yandex) launched through
vdesk_launch automatically get an isolated --user-data-dir under the vdesk state dir; if you
pass --user-data-dir yourself it is respected. Never point them at the human's own profile
(~/.config/microsoft-edge, ~/.local/share/pwa-dsh, ...): the existing instance on DISPLAY :0
takes over the launch and the window opens on the human's screen. To clean up browsers on the
virtual display use vdesk_stop or the specific pid, never pkill by browser name.`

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

  register({
    name: 'vdesk_start',
    description: 'Start the isolated virtual X desktop (Xvfb :99 + openbox). Idempotent. Optionally start a view-only VNC preview.',
    parameters: {
      type: 'object',
      properties: {
        size: { type: 'string', description: 'Screen size WxH, default 1920x1080' },
        vnc: { type: 'boolean', description: 'Also start view-only VNC on 127.0.0.1:5999' },
      },
    },
    output: textOutput,
    async execute(args) {
      const argv = ['start']
      if (args.size) argv.push(args.size)
      if (args.vnc) argv.push('--vnc')
      return run(argv)
    },
  })

  register({
    name: 'vdesk_status',
    description: 'Report the virtual desktop status: running?, size, openbox pid, VNC address.',
    parameters: { type: 'object', properties: {} },
    output: textOutput,
    async execute() { return run(['status']) },
  })

  register({
    name: 'vdesk_stop',
    description: 'Stop the virtual desktop (kills Xvfb, openbox, x11vnc and all apps on :99).',
    parameters: { type: 'object', properties: {} },
    output: textOutput,
    async execute() { return run(['stop']) },
  })

  register({
    name: 'vdesk_launch',
    description: 'Launch a GUI program on the virtual display (argv array; no shell). Returns its PID. Chromium-based browsers automatically get an isolated --user-data-dir unless argv already sets one.',
    parameters: {
      type: 'object',
      properties: {
        argv: { type: 'array', items: { type: 'string' }, description: 'Program and arguments, e.g. ["xterm"] or ["/usr/bin/gedit", "file.txt"]' },
        cwd: { type: 'string', description: 'Working directory for the program' },
        waitMs: { type: 'number', description: 'Wait this many ms after spawn before returning (default 300)' },
      },
      required: ['argv'],
    },
    output: textOutput,
    async execute(args) {
      const argv = ['launch']
      if (args.cwd) argv.push('--cwd', args.cwd)
      argv.push('--', ...args.argv.map(String))
      const r = await run(argv)
      const wait = Number.isFinite(args.waitMs) ? args.waitMs : 300
      await new Promise(res => setTimeout(res, wait))
      return r
    },
  })

  register({
    name: 'vdesk_windows',
    description: 'List windows on the virtual display as JSON: id, pid, title, x, y, width, height.',
    parameters: { type: 'object', properties: {} },
    output: textOutput,
    async execute() { return run(['windows']) },
  })

  register({
    name: 'vdesk_screenshot',
    description: 'Capture the virtual display (or one window) to a PNG and return the path. Call read_image on that path to view it.',
    parameters: {
      type: 'object',
      properties: {
        windowId: { type: 'string', description: 'Optional window id from vdesk_windows (e.g. 0x0040000c); omitted = full screen' },
        out: { type: 'string', description: 'Optional output path; default /tmp/dsh-vdesk/shots/shot-<timestamp>.png' },
      },
    },
    output: textOutput,
    async execute(args) {
      const argv = ['shot']
      if (args.windowId) argv.push('--window', String(args.windowId))
      if (args.out) argv.push('--out', String(args.out))
      return run(argv, 40000)
    },
  })

  register({
    name: 'vdesk_act',
    description: 'Send mouse/keyboard steps to the virtual display, in order. Each step is an object: move{x,y}, click{x?,y?,button?,count?}, dblclick{x?,y?}, rightclick{x?,y?}, type{text}, key{keys}, drag{fromX,fromY,toX,toY}, scroll{direction,amount}, sleep{ms}, focus{windowId}, windowclose{windowId}. Returns per-step ok.',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: 'Ordered action objects, e.g. [{"action":"click","x":120,"y":80},{"action":"type","text":"hello"},{"action":"key","keys":"Return"}]',
          items: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] },
        },
      },
      required: ['steps'],
    },
    output: textOutput,
    async execute(args) {
      return run(['act', '--json', JSON.stringify(args.steps)], 90000)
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
