#!/usr/bin/env node
// vdesk — 管理一个独立的虚拟 X 桌面（默认 :99），供 AI 做 GUI 操作，不干扰人类 :0。
// 纯 Node 标准库，无第三方依赖（AT-SPI 走同仓库的 python3-dbus 辅助脚本；OCR 需要 tesseract）。
// 坐标约定：窗口的客户区原点以 xwininfo 的 Absolute upper-left 为准（wmctrl/xdotool 对
// reparent 的窗口会差一个装饰边框，不能拿来当客户区原点）。
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const pexec = promisify(execFile)
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ATSPI_HELPER = path.join(SCRIPT_DIR, 'vdesk_atspi.py')
const STATE_DIR = process.env.VDESK_STATE_DIR || '/tmp/dsh-vdesk'
const STATE_FILE = path.join(STATE_DIR, 'state.json')
const SHOT_DIR = path.join(STATE_DIR, 'shots')
const TRACE_DIR = path.join(STATE_DIR, 'trace')
const DISPLAY = process.env.VDESK_DISPLAY || ':99'
const VNC_PORT = Number(process.env.VDESK_VNC_PORT || 5999)

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) } catch { return {} }
}
function saveState(s) {
  fs.mkdirSync(STATE_DIR, { recursive: true })
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2))
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

function envWithDisplay(extra = {}) {
  return { ...process.env, DISPLAY, ...extra }
}

async function xrun(cmd, args, opts = {}) {
  try {
    const { stdout, stderr } = await pexec(cmd, args, {
      env: envWithDisplay(opts.env),
      timeout: opts.timeout ?? 20000,
      maxBuffer: 16 * 1024 * 1024,
      cwd: opts.cwd,
    })
    return { ok: true, code: 0, stdout, stderr }
  } catch (e) {
    return { ok: false, code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? String(e.message) }
  }
}

async function displayAlive() {
  const r = await xrun('xrandr', ['-d', DISPLAY], { timeout: 4000 })
  return r.ok
}

function procList() {
  const out = []
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')
      const argv = raw.split('\0').filter(Boolean)
      const environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8')
      out.push({ pid: Number(pid), argv, cmdline: argv.join(' '), environ })
    } catch { /* process vanished */ }
  }
  return out
}

function findProcesses(match) {
  return procList().filter(p => match(p)).map(p => p.pid)
}

// —— 进程身份判定：按 argv[0] 的 basename + argv 里的 display 精确匹配 ——
// 绝不按整条命令行的子串匹配：那会把 shell / 编辑器 / 带 "Xvfb :99" 字样的任何进程一起杀掉。
function procName(p) { return path.basename(p.argv[0] || '') }
function argOf(argv, flag) { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined }
function isXvfbProc(p) { return procName(p) === 'Xvfb' && p.argv.includes(DISPLAY) }
function isVncProc(p) {
  return procName(p) === 'x11vnc' && (argOf(p.argv, '-display') === DISPLAY || p.argv.includes(`-display=${DISPLAY}`))
}
function isOpenboxProc(p) { return procName(p) === 'openbox' && p.environ.split('\0').includes(`DISPLAY=${DISPLAY}`) }

// —— 专用 session D-Bus（DDE 单实例/会话耦合应用）——
// dde-file-manager 这类应用按 session D-Bus 名称（不看 DISPLAY）判断“已有实例”，共享人类会话总线时
// 会把窗口转发到 :0 的已有实例上。给它一条只属于本虚拟桌面的 session bus + runtime 目录。
const SESSION_DBUS_DIR = path.join(STATE_DIR, 'dbus')
const SESSION_BUS_SOCKET = path.join(SESSION_DBUS_DIR, 'session.sock')
const SESSION_RUNTIME_DIR = path.join(STATE_DIR, 'runtime')

function isSessionBusProc(p) { return procName(p) === 'dbus-daemon' && p.argv.some(a => a.includes(SESSION_BUS_SOCKET)) }

async function ensureSessionBus() {
  const st = loadState()
  const alive = st.sessionBusPid ? findProcesses(isSessionBusProc).includes(st.sessionBusPid) : false
  if (alive && st.sessionBusAddress) {
    if (!fs.existsSync(SESSION_RUNTIME_DIR)) { fs.mkdirSync(SESSION_RUNTIME_DIR, { recursive: true }); try { fs.chmodSync(SESSION_RUNTIME_DIR, 0o700) } catch {} }
    return { address: st.sessionBusAddress, pid: st.sessionBusPid, runtimeDir: SESSION_RUNTIME_DIR }
  }
  fs.mkdirSync(SESSION_DBUS_DIR, { recursive: true }); try { fs.chmodSync(SESSION_DBUS_DIR, 0o700) } catch {}
  fs.mkdirSync(SESSION_RUNTIME_DIR, { recursive: true }); try { fs.chmodSync(SESSION_RUNTIME_DIR, 0o700) } catch {}
  try { fs.rmSync(SESSION_BUS_SOCKET, { force: true }) } catch {}
  const r = await xrun('dbus-daemon', ['--session', `--address=unix:path=${SESSION_BUS_SOCKET}`, '--fork', '--print-address=1', '--print-pid=1'], { timeout: 8000 })
  if (!r.ok) throw new Error('dbus-daemon failed: ' + (r.stderr || r.stdout))
  const lines = r.stdout.trim().split('\n').map(s => s.trim()).filter(Boolean)
  const address = lines.find(l => /^(unix|tcp|nonce-tcp):/.test(l)) || lines[0]
  const pid = Number(lines.find(l => /^\d+$/.test(l)))
  if (!address || !pid) throw new Error('dbus-daemon output unexpected: ' + r.stdout)
  const s2 = loadState(); s2.sessionBusAddress = address; s2.sessionBusPid = pid; s2.sessionRuntimeDir = SESSION_RUNTIME_DIR; saveState(s2)
  return { address, pid, runtimeDir: SESSION_RUNTIME_DIR }
}

async function currentSize() {
  const r = await xrun('xrandr', ['--current'], { timeout: 4000 })
  if (!r.ok) return null
  const m = r.stdout.match(/current (\d+) x (\d+)/)
  return m ? { w: Number(m[1]), h: Number(m[2]) } : null
}

async function displayBounds() {
  const cur = await currentSize()
  if (cur) return cur
  const r = await xrun('xdpyinfo', [], { timeout: 4000 })
  const m = r.ok ? r.stdout.match(/dimensions:\s*(\d+)x(\d+)\s*pixels/) : null
  if (m) return { w: Number(m[1]), h: Number(m[2]) }
  throw new Error('display ' + DISPLAY + ' is not available')
}

function spawnDetached(cmd, args, env = {}) {
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', env: envWithDisplay(env) })
  child.unref()
  return child.pid
}

async function waitFor(fn, timeoutMs = 8000, step = 150) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true
    await sleep(step)
  }
  return false
}

async function ensureOpenbox() {
  const found = findProcesses(isOpenboxProc)
  if (found.length > 0) return found[0]
  const pid = spawnDetached('openbox', [])
  await sleep(500)
  return pid
}

async function vncPid() {
  const found = findProcesses(p => isVncProc(p) && argOf(p.argv, '-rfbport') === String(VNC_PORT))
  return found[0] ?? null
}

async function startPreview() {
  let pid = await vncPid()
  if (pid) return pid
  pid = spawnDetached('x11vnc', ['-display', DISPLAY, '-viewonly', '-localhost', '-rfbport', String(VNC_PORT), '-forever', '-shared', '-quiet'])
  const up = await waitFor(async () => {
    const r = await xrun('ss', ['-ltn'], { timeout: 3000 })
    return r.ok && r.stdout.includes(`:${VNC_PORT} `)
  }, 6000)
  if (!up) throw new Error('x11vnc did not open port ' + VNC_PORT)
  const st = loadState(); st.vncPid = pid; st.vncPort = VNC_PORT; saveState(st)
  return pid
}

async function stopPreview() {
  const pid = await vncPid()
  if (pid) { try { process.kill(pid, 'SIGTERM') } catch {} }
  return pid
}

// ───────────────────────── 小工具 ─────────────────────────
function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d }
function flagValue(args, name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
function hasFlag(args, name) { return args.includes(name) }
function fd(s, names) { for (const n of names) if (s[n] !== undefined) return s[n]; return undefined }
function toInt(v) { return typeof v === 'string' ? parseInt(v, 0) : v }
function round(v) { return Math.round(v) }

// ───────────────────────── DPI ─────────────────────────
async function getDpi() {
  const r = await xrun('xdpyinfo', [], { timeout: 4000 })
  if (!r.ok) return null
  const m = r.stdout.match(/resolution:\s*(\d+)x(\d+)\s*dots per inch/)
  if (!m) return null
  const x = Number(m[1]), y = Number(m[2])
  return { x, y, value: x === y ? x : undefined }
}

async function getXftDpi() {
  const r = await xrun('xrdb', ['-query'], { timeout: 4000 })
  if (!r.ok) return null
  const m = r.stdout.match(/^Xft\.dpi:\s*([\d.]+)/m)
  return m ? Number(m[1]) : null
}

function readWineLogPixels() {
  const prefix = process.env.WINEPREFIX || path.join(process.env.HOME || '', '.wine')
  const reg = path.join(prefix, 'user.reg')
  try {
    const text = fs.readFileSync(reg, 'utf8')
    const i = text.indexOf('[Control Panel\\\\Desktop]')
    if (i < 0) return null
    const sec = text.slice(i).split(/\n\[/)[0]
    const m = sec.match(/"LogPixels"=dword:([0-9a-fA-F]+)/)
    if (!m) return null
    return parseInt(m[1], 16)
  } catch { return null }
}

// ───────────────────────── 窗口 ─────────────────────────
async function wmctrlWindows() {
  const r = await xrun('wmctrl', ['-lGp'])
  if (!r.ok) throw new Error('wmctrl failed: ' + r.stderr)
  const list = []
  for (const line of r.stdout.split('\n')) {
    const s = line.trim(); if (!s) continue
    const m = s.match(/^(0x[0-9a-fA-F]+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/)
    if (!m) continue
    list.push({ id: m[1], desktop: Number(m[2]), pid: Number(m[3]), x: Number(m[4]), y: Number(m[5]), w: Number(m[6]), h: Number(m[7]), title: m[9] || '' })
  }
  return list
}

async function xwininfoWindow(id) {
  const r = await xrun('xwininfo', ['-id', String(id)], { timeout: 5000 })
  if (!r.ok) return null
  const out = r.stdout
  const gx = out.match(/Absolute upper-left X:\s*(-?\d+)/)
  const gy = out.match(/Absolute upper-left Y:\s*(-?\d+)/)
  const gw = out.match(/Width:\s*(\d+)/)
  const gh = out.match(/Height:\s*(\d+)/)
  if (!gx || !gy || !gw || !gh) return null
  return {
    x: Number(gx[1]), y: Number(gy[1]), w: Number(gw[1]), h: Number(gh[1]),
    overrideRedirect: /Override Redirect State:\s*yes/.test(out),
    mapState: (out.match(/Map State:\s*(\S+)/) || [])[1] || null,
  }
}

// 窗口几何：id/pid/title 来自 wmctrl，客户区原点/尺寸来自 xwininfo（已实测：xwininfo 的
// Absolute upper-left 才是客户区起点；wmctrl -lG 与 xdotool getwindowgeometry 会偏一个边框）。
async function listWindows() {
  const base = await wmctrlWindows()
  const out = []
  for (const w of base) {
    const gi = await xwininfoWindow(w.id)
    if (gi) out.push({ id: w.id, desktop: w.desktop, pid: w.pid, x: gi.x, y: gi.y, w: gi.w, h: gi.h, title: w.title, overrideRedirect: gi.overrideRedirect })
    else out.push({ ...w, overrideRedirect: false })
  }
  return out
}

function selectorFromInput(sel) {
  if (sel === undefined || sel === null) return null
  if (typeof sel === 'object') return sel
  const s = String(sel).trim()
  if (!s) return null
  if (s === 'focused' || s === 'active') return { focused: true }
  if (/^0x[0-9a-fA-F]+$/.test(s)) return { id: s }
  const pid = s.match(/^pid:(\d+)$/)
  if (pid) return { pid: Number(pid[1]) }
  const title = s.match(/^title:(.*)$/s)
  if (title) return { title: title[1] }
  if (s.startsWith('{')) return JSON.parse(s)
  return { title: s }
}

function sameWindow(idA, idB) { return Number(idA) === Number(idB) }

async function findWindow(sel, wins) {
  const q = selectorFromInput(sel)
  if (!q) throw new Error('no window selector (use an id, a title regex, pid:N, or focused)')
  const list = wins || await listWindows()
  let w
  if (q.focused) {
    const r = await xrun('xdotool', ['getactivewindow'], { timeout: 4000 })
    if (r.ok) {
      const n = Number(r.stdout.trim())
      w = list.find(x => Number(x.id) === n)
      if (!w) {
        const gi = await xwininfoWindow(n)
        if (gi) w = { id: '0x' + n.toString(16), desktop: -1, pid: 0, x: gi.x, y: gi.y, w: gi.w, h: gi.h, title: '', overrideRedirect: gi.overrideRedirect }
      }
    }
  } else if (q.id !== undefined) {
    w = list.find(x => sameWindow(x.id, q.id))
  } else if (q.pid !== undefined) {
    w = list.find(x => x.pid === Number(q.pid))
  } else if (q.title !== undefined || q.regex !== undefined) {
    const src = q.title !== undefined ? q.title : q.regex
    let re
    try { re = new RegExp(src, 'i') } catch (e) { throw new Error('invalid window title regex: ' + src) }
    w = list.find(x => re.test(x.title))
  } else {
    throw new Error('unsupported window selector: ' + JSON.stringify(q))
  }
  if (!w) throw new Error('window not found: ' + (typeof sel === 'string' ? sel : JSON.stringify(sel)))
  return w
}

// ───────────────────────── 坐标换算 ─────────────────────────
function pickNumber(s, names) { return fd(s, names) }

function resolvePointFrom(s, keys, win, coord, scale) {
  // keys: { wx: [..], wy: [..], cx: [..], cy: [..], x: [..], y: [..] }
  const wx = pickNumber(s, keys.wx), wy = pickNumber(s, keys.wy)
  const cx = pickNumber(s, keys.cx), cy = pickNumber(s, keys.cy)
  const x = pickNumber(s, keys.x), y = pickNumber(s, keys.y)
  if (wx !== undefined || wy !== undefined) {
    if (!win) throw new Error('window-relative coords (wx/wy) need a window selector')
    if (wx === undefined || wy === undefined) throw new Error('wx and wy must both be given')
    return { x: round(win.x + num(wx, 0)), y: round(win.y + num(wy, 0)), space: 'window' }
  }
  if (cx !== undefined || cy !== undefined) {
    if (!win) throw new Error('window fraction coords (cx/cy) need a window selector')
    if (cx === undefined || cy === undefined) throw new Error('cx and cy must both be given')
    return { x: round(win.x + win.w * num(cx, 0)), y: round(win.y + win.h * num(cy, 0)), space: 'fraction' }
  }
  if (x === undefined && y === undefined) return null
  if (x === undefined || y === undefined) throw new Error('x and y must both be given')
  if (coord === 'window') {
    if (!win) throw new Error('coord=window needs a window selector')
    return { x: round(win.x + num(x, 0)), y: round(win.y + num(y, 0)), space: 'window' }
  }
  if (coord === 'logical') return { x: round(num(x, 0) * scale), y: round(num(y, 0) * scale), space: 'logical' }
  return { x: round(num(x, 0)), y: round(num(y, 0)), space: 'root' }
}

const POINT_KEYS = { wx: ['wx'], wy: ['wy'], cx: ['cx'], cy: ['cy'], x: ['x'], y: ['y'] }
const FROM_KEYS = { wx: ['fromWx'], wy: ['fromWy'], cx: ['fromCx'], cy: ['fromCy'], x: ['fromX', 'x1'], y: ['fromY', 'y1'] }
const TO_KEYS = { wx: ['toWx'], wy: ['toWy'], cx: ['toCx'], cy: ['toCy'], x: ['toX', 'x2'], y: ['toY', 'y2'] }

// ───────────────────────── 截图 / 差异 ─────────────────────────
function parseCrop(v) {
  let parts
  if (Array.isArray(v)) parts = v.map(Number)
  else if (typeof v === 'string' && v.trim().startsWith('[')) parts = JSON.parse(v).map(Number)
  else if (typeof v === 'string') parts = v.split(',').map(Number)
  else if (v && typeof v === 'object') return { x: num(v.x, 0), y: num(v.y, 0), w: num(v.w, 0), h: num(v.h, 0) }
  if (!parts || parts.length !== 4 || parts.some(n => !Number.isFinite(n))) throw new Error('crop must be x,y,w,h')
  return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] }
}

function intersectRect(r, b) {
  const x = Math.max(r.x, b.x), y = Math.max(r.y, b.y)
  const x2 = Math.min(r.x + r.w, b.x + b.w), y2 = Math.min(r.y + r.h, b.y + b.h)
  if (x2 <= x || y2 <= y) throw new Error('rect is outside the display: ' + JSON.stringify(r))
  return { x, y, w: x2 - x, h: y2 - y }
}

async function rootScreenshot(out) {
  fs.mkdirSync(path.dirname(out), { recursive: true })
  const r = await xrun('import', ['-window', 'root', out], { timeout: 30000 })
  if (!r.ok) throw new Error('import failed: ' + (r.stderr || r.stdout))
  return out
}

async function captureShot({ windowSel, crop, out }) {
  const bounds = await displayBounds()
  let win = null, rect = null
  if (windowSel !== undefined && windowSel !== null) {
    win = await findWindow(windowSel)
    rect = { x: win.x, y: win.y, w: win.w, h: win.h }
  }
  if (crop !== undefined && crop !== null) {
    if (win) throw new Error('use either window or crop, not both')
    rect = crop
  }
  let meta
  if (!rect) {
    // 全屏：root 直接截图
    await rootScreenshot(out)
    meta = { x: 0, y: 0, w: bounds.w, h: bounds.h }
  } else {
    const r = intersectRect(rect, { x: 0, y: 0, w: bounds.w, h: bounds.h })
    fs.mkdirSync(path.dirname(out), { recursive: true })
    const tmp = path.join(os.tmpdir(), `vdesk-shot-${process.pid}-${Date.now()}.png`)
    await rootScreenshot(tmp)
    const cr = await xrun('convert', [tmp, '-crop', `${r.w}x${r.h}+${r.x}+${r.y}`, '+repage', out], { timeout: 30000 })
    try { fs.rmSync(tmp, { force: true }) } catch {}
    if (!cr.ok) throw new Error('crop failed: ' + (cr.stderr || cr.stdout))
    meta = r
  }
  const dpi = await getDpi()
  const scale = dpi && dpi.x ? Number((dpi.x / 96).toFixed(4)) : null
  return {
    path: path.resolve(out),
    x: meta.x, y: meta.y, w: meta.w, h: meta.h,
    display: DISPLAY,
    dpi: dpi ? (dpi.x === dpi.y ? dpi.x : [dpi.x, dpi.y]) : null,
    scale,
    window: win ? { id: win.id, title: win.title } : null,
    source: 'root',
  }
}

async function normalizePng(src, dst) {
  const r = await xrun('convert', [src, '-alpha', 'off', '-type', 'TrueColor', '-depth', '8', 'PNG24:' + dst], { timeout: 30000 })
  if (!r.ok) throw new Error('convert failed: ' + (r.stderr || r.stdout))
}

async function identifySize(file) {
  const r = await xrun('identify', ['-format', '%w %h', file], { timeout: 20000 })
  if (!r.ok) throw new Error('identify failed: ' + (r.stderr || r.stdout))
  const [w, h] = r.stdout.trim().split(/\s+/).map(Number)
  return { w, h }
}

async function imageDiff(before, after, threshold = 0) {
  for (const f of [before, after]) if (!fs.existsSync(f)) throw new Error('image not found: ' + f)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vdesk-diff-'))
  try {
    const a = path.join(dir, 'a.png'), b = path.join(dir, 'b.png')
    await normalizePng(before, a)
    await normalizePng(after, b)
    const s1 = await identifySize(a), s2 = await identifySize(b)
    if (s1.w !== s2.w || s1.h !== s2.h) throw new Error(`image sizes differ: ${s1.w}x${s1.h} vs ${s2.w}x${s2.h}`)
    const T = String(num(threshold, 0))
    const cnt = await xrun('convert', [a, b, '-compose', 'difference', '-composite', '-colorspace', 'gray', '-threshold', T, '-format', '%[fx:round(mean*w*h)]', 'info:'], { timeout: 30000 })
    if (!cnt.ok) throw new Error('convert failed: ' + (cnt.stderr || cnt.stdout))
    const pixels = Number(cnt.stdout.trim())
    let bbox = null
    if (pixels > 0) {
      const bb = await xrun('convert', [a, b, '-compose', 'difference', '-composite', '-colorspace', 'gray', '-threshold', T, '-trim', '-format', '%wx%h%O', 'info:'], { timeout: 30000 })
      const m = bb.ok ? bb.stdout.trim().match(/^(\d+)x(\d+)([+-]\d+)([+-]\d+)$/) : null
      if (m) bbox = { x: Number(m[3]), y: Number(m[4]), w: Number(m[1]), h: Number(m[2]) }
    }
    const total = s1.w * s1.h
    return { changed: pixels > 0, pixels, total, ratio: total ? pixels / total : 0, bbox, threshold: num(threshold, 0) }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// ───────────────────────── 等待条件 ─────────────────────────
function regexOf(v) {
  try { return new RegExp(String(v), 'i') } catch { throw new Error('invalid regex: ' + v) }
}

async function waitCondition(cond) {
  if (!cond || typeof cond !== 'object' || Array.isArray(cond)) throw new Error('wait condition must be a JSON object')
  const timeoutMs = num(cond.timeoutMs, 8000)
  const intervalMs = num(cond.intervalMs, 150)
  const start = Date.now()
  const deadline = start + timeoutMs
  let titleWatch = null, pixelWatch = null
  const cleanup = () => { if (pixelWatch) { try { fs.rmSync(pixelWatch.dir, { recursive: true, force: true }) } catch {} pixelWatch = null } }

  if (cond.titleChange !== undefined) {
    const tc = cond.titleChange
    const sel = (tc && typeof tc === 'object' && tc.window !== undefined) ? tc.window : tc
    if (!sel) throw new Error('titleChange needs a window selector')
    const w = await findWindow(sel)
    // watch the resolved window id, not the selector: a title regex stops matching once
    // the title changes, which would turn the wait into a timeout.
    titleWatch = { id: w.id, baseline: w.title, last: w.title }
  }

  if (cond.pixelChange !== undefined) {
    const pc = cond.pixelChange === true ? {} : cond.pixelChange
    const bounds = await displayBounds()
    let rect = null
    if (pc && (pc.x !== undefined || pc.y !== undefined || pc.w !== undefined || pc.h !== undefined)) {
      rect = intersectRect({ x: num(pc.x, 0), y: num(pc.y, 0), w: num(pc.w, bounds.w), h: num(pc.h, bounds.h) }, { x: 0, y: 0, w: bounds.w, h: bounds.h })
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vdesk-wait-'))
    const base = path.join(dir, 'base.png')
    await captureShot({ crop: rect, out: base })
    pixelWatch = { dir, base, rect, threshold: num(pc && pc.threshold, 0), last: null }
  }

  const check = async () => {
    if (cond.window !== undefined) {
      const re = regexOf(cond.window)
      const wins = await wmctrlWindows()
      if (!wins.some(w => re.test(w.title))) return false
    }
    if (cond.windowGone !== undefined) {
      const re = regexOf(cond.windowGone)
      const wins = await wmctrlWindows()
      if (wins.some(w => re.test(w.title))) return false
    }
    if (cond.windowId !== undefined) {
      const wins = await wmctrlWindows()
      if (!wins.some(w => sameWindow(w.id, cond.windowId))) return false
    }
    if (cond.windowIdGone !== undefined) {
      const wins = await wmctrlWindows()
      if (wins.some(w => sameWindow(w.id, cond.windowIdGone))) return false
    }
    if (titleWatch) {
      let w = null
      try { w = (await listWindows()).find(x => sameWindow(x.id, titleWatch.id)) || null } catch {}
      if (!w) return false
      titleWatch.last = w.title
      if (w.title === titleWatch.baseline) return false
    }
    if (pixelWatch) {
      const cur = path.join(pixelWatch.dir, 'cur.png')
      await captureShot({ crop: pixelWatch.rect, out: cur })
      const d = await imageDiff(pixelWatch.base, cur, 0)
      pixelWatch.last = d
      if (!d.changed) return false
      if (pixelWatch.threshold > 0 && d.ratio < pixelWatch.threshold) return false
    }
    return true
  }

  try {
    while (true) {
      if (await check()) {
        const detail = {}
        if (titleWatch) detail.title = { from: titleWatch.baseline, to: titleWatch.last }
        if (pixelWatch) detail.diff = pixelWatch.last
        return { ok: true, waitedMs: Date.now() - start, condition: cond, ...detail }
      }
      if (Date.now() >= deadline) {
        const detail = {}
        if (titleWatch) detail.title = { from: titleWatch.baseline, to: titleWatch.last }
        if (pixelWatch) detail.diff = pixelWatch.last
        return { ok: false, timedOut: true, waitedMs: Date.now() - start, condition: cond, ...detail }
      }
      await sleep(Math.min(intervalMs, Math.max(10, deadline - Date.now())))
    }
  } finally {
    cleanup()
  }
}

// ───────────────────────── 命令：start / status / stop ─────────────────────────
async function cmdStart(args) {
  const st0 = loadState()
  const dpiIdx = args.indexOf('--dpi')
  const dpiWanted = dpiIdx >= 0 ? Number(args[dpiIdx + 1]) : null
  const sizeArg = args.find(a => /^\d+x\d+$/.test(a)) || `${st0.width ?? 1920}x${st0.height ?? 1080}`
  const [w, h] = sizeArg.split('x').map(Number)
  let st = st0
  if (!(await displayAlive())) {
    const xargs = ['-screen', '0', `${w}x${h}x24`, '-nolisten', 'tcp']
    if (dpiWanted) xargs.push('-dpi', String(dpiWanted))
    const xvfbPid = spawnDetached('Xvfb', [DISPLAY, ...xargs])
    const up = await waitFor(displayAlive, 8000)
    if (!up) throw new Error('Xvfb failed to start on ' + DISPLAY)
    st = { display: DISPLAY, width: w, height: h, xvfbPid }
  } else {
    // 已存活：不改屏幕尺寸（需要先 stop 再 start 才会变），state 里记录实测尺寸。
    const actual = await currentSize()
    if (actual && (actual.w !== w || actual.h !== h)) {
      console.log(`vdesk note: ${DISPLAY} already running at ${actual.w}x${actual.h}; size ${w}x${h} ignored (stop then start to resize)`)
    }
    st = { ...st, display: DISPLAY, width: actual?.w ?? w, height: actual?.h ?? h }
    const xvfb = findProcesses(isXvfbProc)[0]
    if (xvfb) st.xvfbPid = xvfb
    if (dpiWanted) {
      const r = await xrun('xrandr', ['--dpi', String(dpiWanted)])
      if (!r.ok) throw new Error('xrandr --dpi failed: ' + r.stderr)
    }
  }
  const dpi = await getDpi()
  st.dpi = dpi ? (dpi.x === dpi.y ? dpi.x : [dpi.x, dpi.y]) : null
  st.openboxPid = await ensureOpenbox()
  saveState(st)
  let session = null
  try { session = await ensureSessionBus() } catch (e) { console.log('vdesk note: session bus not started: ' + (e.message || e)) }
  st = loadState() // ensureSessionBus 会写 state；重读以免覆盖
  if (args.includes('--vnc')) st.vncPid = await startPreview()
  saveState(st)
  console.log(`vdesk ready: display ${DISPLAY} ${st.width}x${st.height} dpi ${st.dpi ?? 'unknown'} (xvfb pid ${st.xvfbPid ?? 'external'}, openbox ${st.openboxPid}${session ? `, session bus pid ${session.pid}` : ''})`)
}

async function cmdStatus() {
  const alive = await displayAlive()
  const st = loadState()
  const info = {
    display: DISPLAY, alive,
    size: st.width && st.height ? `${st.width}x${st.height}` : null,
    dpi: null, xftDpi: null, scale: null,
    xvfb: null, openbox: null, vnc: null, wine: null, sessionBus: null,
  }
  if (alive) {
    const cur = await currentSize()
    if (cur) info.size = `${cur.w}x${cur.h}`
    const dpi = await getDpi()
    if (dpi) {
      info.dpi = dpi.x === dpi.y ? dpi.x : [dpi.x, dpi.y]
      info.scale = Number((dpi.x / 96).toFixed(4))
    }
    info.xftDpi = await getXftDpi()
    info.xvfb = findProcesses(isXvfbProc)[0] ?? null
    info.openbox = findProcesses(isOpenboxProc)[0] ?? null
  }
  const vp = await vncPid(); if (vp) info.vnc = `127.0.0.1:${VNC_PORT}`
  const winePrefix = process.env.WINEPREFIX || path.join(process.env.HOME || '', '.wine')
  if (fs.existsSync(path.join(winePrefix, 'user.reg'))) info.wine = { prefix: winePrefix, logPixels: readWineLogPixels() }
  if (st.sessionBusPid && findProcesses(isSessionBusProc).includes(st.sessionBusPid)) {
    info.sessionBus = { pid: st.sessionBusPid, address: st.sessionBusAddress, runtimeDir: SESSION_RUNTIME_DIR }
  }
  console.log(JSON.stringify(info, null, 2))
}

async function cmdStop() {
  // 只清理「身份匹配」的进程（argv[0] basename + argv 里的 display 精确相等）。
  const targets = findProcesses(p => isXvfbProc(p) || isVncProc(p) || isOpenboxProc(p))
  for (const pid of targets) { try { process.kill(pid, 'SIGTERM') } catch {} }
  await sleep(400)
  // 仍存活的残留再按同样身份校验后强杀（不信任 state.json 里的旧 pid）。
  for (const p of procList()) {
    if (isXvfbProc(p) || isVncProc(p) || isOpenboxProc(p)) { try { process.kill(p.pid, 'SIGKILL') } catch {} }
  }
  // 专用 session D-Bus：按 socket 路径识别（不会碰到人类或系统总线）。
  const busTargets = findProcesses(isSessionBusProc)
  for (const pid of busTargets) { try { process.kill(pid, 'SIGTERM') } catch {} }
  await sleep(200)
  for (const p of procList()) { if (isSessionBusProc(p)) { try { process.kill(p.pid, 'SIGKILL') } catch {} } }
  await sleep(100)
  try { fs.rmSync(SESSION_RUNTIME_DIR, { recursive: true, force: true }) } catch {}
  try { fs.rmSync(SESSION_DBUS_DIR, { recursive: true, force: true }) } catch {}
  try { fs.rmSync(STATE_FILE, { force: true }) } catch {}
  console.log(`vdesk stopped (${targets.length} display process${targets.length === 1 ? '' : 'es'}, ${busTargets.length} session bus)`)
}

// ───────────────────────── 命令：launch ─────────────────────────
// —— Chromium 系浏览器：默认注入独立 --user-data-dir ——
// 不注入的话，同一 user-data-dir 的已有实例（可能开在人类 :0 上）会通过 SingletonLock 接管这次启动：
// 新进程退出、窗口直接开在对方屏幕上（实测：在 :99 用 :98 上的 profile 启动，窗口出现在 :98）。
const CHROMIUM_BROWSER_PREFIXES = ['google-chrome', 'chromium', 'microsoft-edge', 'msedge', 'brave', 'vivaldi', 'opera', 'yandex-browser']

function chromiumBrowserKind(program) {
  const names = new Set([path.basename(program).toLowerCase()])
  try { names.add(path.basename(fs.realpathSync(program)).toLowerCase()) } catch {}
  for (const n of names) {
    for (const pre of CHROMIUM_BROWSER_PREFIXES) {
      if (n === pre || n.startsWith(pre + '-')) return pre
    }
  }
  return null
}

function hasUserDataDir(v) {
  return v.some(a => a === '--user-data-dir' || a.startsWith('--user-data-dir='))
}

function browserProfileDir(kind) {
  const dispTag = DISPLAY.replace(/[^A-Za-z0-9_-]/g, '_')
  return path.join(STATE_DIR, 'browser-profiles', dispTag, kind)
}

// 同 profile 的残留实例若在本 display 没有任何窗口（windowclose 只销毁窗口、不结束进程），
// 新的启动会被 Singleton 转发到这个“看不见”的实例上，永远等不到窗口 → 启动前先回收它。
// 注意：Chromium 会 setproctitle，把 /proc/<pid>/cmdline 改写成「空格拼接的单字符串」，
// 所以这里不能用 argv 数组精确匹配，只能在 cmdline 文本里找精确的 --user-data-dir=<profile>，
// 再确认第一段可执行文件名仍然是 Chromium 系浏览器。
function processUsesProfile(p, profile) {
  if (!p.cmdline.includes(`--user-data-dir=${profile}`)) return false
  const exe = (p.argv[0] || '').split(/\s+/)[0]
  const base = path.basename(exe).toLowerCase()
  return CHROMIUM_BROWSER_PREFIXES.some(pre => base === pre || base.startsWith(pre + '-'))
}

async function recycleWindowlessInstance(profile) {
  let users = procList().filter(p => processUsesProfile(p, profile))
  if (users.length === 0) return
  const w = await xrun('wmctrl', ['-lp'], { timeout: 4000 })
  const winPids = new Set()
  if (w.ok) for (const line of w.stdout.split('\n')) {
    const f = line.trim().split(/\s+/)
    if (f.length >= 3 && /^\d+$/.test(f[2])) winPids.add(Number(f[2]))
  }
  if (users.some(p => winPids.has(p.pid))) return // 有窗口 → 让 Singleton 正常复用
  for (const p of users) { try { process.kill(p.pid, 'SIGTERM') } catch {} }
  await sleep(500)
  users = procList().filter(p => processUsesProfile(p, profile))
  for (const p of users) { try { process.kill(p.pid, 'SIGKILL') } catch {} }
}

function parentPidOf(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const i = s.lastIndexOf(')')
    const f = s.slice(i + 2).split(' ')
    return Number(f[1]) || 0
  } catch { return 0 }
}

// 窗口的 _NET_WM_PID 可能是被启动进程的子孙（例如 shell → app），按 /proc 的 ppid 链判断归属。
function pidInTree(pid, root) {
  let p = Number(pid), n = 0
  while (p && p > 1 && n++ < 40) {
    if (p === root) return true
    p = parentPidOf(p)
  }
  return false
}

// 人类桌面窗口快照：只读，用 VDESK_HUMAN_DISPLAY（默认 :0），用来发现「窗口逃逸到 :0」。
async function listHumanWindows(humanDisplay) {
  const r = await xrun('wmctrl', ['-lp'], { timeout: 4000, env: { DISPLAY: humanDisplay } })
  if (!r.ok) return null
  const out = []
  for (const line of r.stdout.split('\n')) {
    const s = line.trim(); if (!s) continue
    const m = s.match(/^(0x[0-9a-fA-F]+)\s+(-?\d+)\s+(\d+)\s+(\S+)\s*(.*)$/)
    if (m) out.push({ id: m[1], desktop: Number(m[2]), pid: Number(m[3]), title: m[5] || '' })
  }
  return out
}

async function cmdLaunch(args) {
  const sep = args.indexOf('--')
  const optPart = sep >= 0 ? args.slice(0, sep) : []
  const argv = args.slice(sep >= 0 ? sep + 1 : 0)
  if (argv.length === 0) throw new Error('usage: vdesk launch [--cwd DIR] [--env K=V]... [--isolate-session] [--no-verify] [--verify-ms N] -- <program> [args...]')
  const cwdIdx = optPart.indexOf('--cwd')
  const cwd = cwdIdx >= 0 ? optPart[cwdIdx + 1] : undefined
  const userEnv = {}
  for (let i = 0; i < optPart.length; i++) {
    if (optPart[i] === '--env' && optPart[i + 1]) {
      const kv = optPart[i + 1]
      const eq = kv.indexOf('=')
      if (eq > 0) userEnv[kv.slice(0, eq)] = kv.slice(eq + 1)
    }
  }
  // Chromium 系浏览器默认注入按 display+浏览器 隔离的 user-data-dir；显式给了就尊重用户的。
  const outArgv = argv.slice()
  let injectedProfile = null
  const kind = chromiumBrowserKind(argv[0])
  if (kind && !hasUserDataDir(outArgv)) {
    injectedProfile = browserProfileDir(kind)
    fs.mkdirSync(injectedProfile, { recursive: true })
    await recycleWindowlessInstance(injectedProfile)
    outArgv.push(`--user-data-dir=${injectedProfile}`)
  }
  // —— dde-file-manager：/usr/bin 是包装脚本（dbus-send 到共享 session bus → :0 已有实例开窗；
  // 失败还会回退 file-manager.sh = 共享会话）。自动改为 libexec 真二进制 + 专用 session bus + 专用 runtime。
  let isolate = hasFlag(optPart, '--isolate-session')
  if (path.basename(argv[0]).toLowerCase() === 'dde-file-manager') {
    isolate = true
    if (outArgv[0] !== '/usr/libexec/dde-file-manager' && fs.existsSync('/usr/libexec/dde-file-manager')) outArgv[0] = '/usr/libexec/dde-file-manager'
  }

  const childEnv = { ...process.env, DISPLAY }
  let session = null
  if (isolate) {
    session = await ensureSessionBus()
    childEnv.DBUS_SESSION_BUS_ADDRESS = session.address
    childEnv.XDG_RUNTIME_DIR = session.runtimeDir
  }
  Object.assign(childEnv, userEnv)
  childEnv.DISPLAY = DISPLAY // vdesk 的工具永远只指向虚拟 display（env 覆盖不能改 DISPLAY）

  const verify = !hasFlag(optPart, '--no-verify')
  const verifyMs = num(flagValue(optPart, '--verify-ms'), 1500)
  const humanDisplay = process.env.VDESK_HUMAN_DISPLAY || ':0'
  let humanBefore = null
  if (verify) humanBefore = await listHumanWindows(humanDisplay)

  const child = spawn(outArgv[0], outArgv.slice(1), { detached: true, stdio: 'ignore', env: childEnv, cwd })
  // spawn 的失败是异步事件（ENOENT/EACCES）：必须等它，否则会以未处理 error 事件崩掉，
  // 还会先打印一行没有 pid 的 JSON。
  await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('spawn', resolve)
  })
  child.unref()

  const result = { pid: child.pid, argv: outArgv, display: DISPLAY, profile: injectedProfile }
  if (isolate) { result.isolated = true; result.session = session }
  if (Object.keys(userEnv).length) result.env = userEnv

  let leaked = false
  if (verify) {
    // 看 :99 是否出现属于本次启动进程树的窗口；同时对比 :0 前后的窗口 id 集合（只看新增 id）。
    // 不能只按 pid 判断逃逸：被转发到 :0 已有实例的窗口 pid 是那个旧实例的，不是我们的子进程。
    const deadline = Date.now() + verifyMs
    let onVirtual = null
    while (Date.now() < deadline) {
      let vw = []
      try { vw = await wmctrlWindows() } catch {}
      const hit = vw.find(w => pidInTree(w.pid, child.pid))
      if (hit) { onVirtual = hit; break }
      await sleep(120)
    }
    const humanAfter = await listHumanWindows(humanDisplay)
    let newHuman = []
    if (humanAfter && humanBefore) {
      const beforeIds = new Set(humanBefore.map(w => String(w.id).toLowerCase()))
      newHuman = humanAfter.filter(w => !beforeIds.has(String(w.id).toLowerCase()))
    }
    result.verify = {
      windowOnVirtual: onVirtual ? onVirtual.id : null,
      escaped: !onVirtual && newHuman.length > 0,
      newHumanWindows: newHuman.slice(0, 8),
    }
    if (!onVirtual && newHuman.length === 0) result.verify.note = 'no window observed within verifyMs (app may still be starting or has no window)'
    leaked = result.verify.escaped
  }

  console.log(JSON.stringify(result))
  if (leaked) {
    console.error(`vdesk error: window escaped to human display ${humanDisplay}: launched pid ${child.pid} has no window on ${DISPLAY} but new ${humanDisplay} window(s) appeared (${result.verify.newHumanWindows.map(w => `${w.id} pid ${w.pid}`).join(', ')}); likely a single-instance app routed through the shared session D-Bus — retry with isolateSession (--isolate-session)`)
    process.exitCode = 1
  }
}

async function cmdWindows() {
  const list = await listWindows()
  console.log(JSON.stringify(list, null, 2))
}

// ───────────────────────── 命令：shot ─────────────────────────
async function cmdShot(args) {
  const windowSel = flagValue(args, '--window')
  const cropArg = flagValue(args, '--crop')
  const json = hasFlag(args, '--json')
  const oi = args.indexOf('--out')
  const out = oi >= 0 ? args[oi + 1] : path.join(SHOT_DIR, `shot-${Date.now()}.png`)
  const meta = await captureShot({ windowSel, crop: cropArg !== undefined ? parseCrop(cropArg) : null, out })
  console.log(json ? JSON.stringify(meta, null, 2) : meta.path)
}

// ───────────────────────── 命令：diff ─────────────────────────
async function cmdDiff(args) {
  const before = flagValue(args, '--before')
  const after = flagValue(args, '--after')
  const threshold = flagValue(args, '--threshold')
  if (!before || !after) throw new Error('usage: vdesk diff --before A.png --after B.png [--threshold 0.02]')
  const d = await imageDiff(before, after, threshold === undefined ? 0 : Number(threshold))
  console.log(JSON.stringify({ ok: true, before, after, ...d }, null, 2))
}

// ───────────────────────── 命令：wait ─────────────────────────
async function cmdWait(args) {
  const payload = JSON.parse(args.join(' '))
  const r = await waitCondition(payload)
  console.log(JSON.stringify(r, null, 2))
}

// ───────────────────────── 命令：act ─────────────────────────
async function cmdAct(args) {
  let traceFlag = null
  const rest = []
  for (const a of args) {
    if (a === '--trace') traceFlag = true
    else if (a === '--no-trace') traceFlag = false
    else rest.push(a)
  }
  let payload
  if (rest[0] === '--json') payload = JSON.parse(rest[1])
  else payload = JSON.parse(rest.join(' '))
  if (payload === null || typeof payload !== 'object') throw new Error('act payload must be a JSON array or object')
  const payloadObj = Array.isArray(payload) ? {} : payload
  const steps = Array.isArray(payload) ? payload : payload.steps
  if (!Array.isArray(steps)) throw new Error('steps must be a JSON array')
  const trace = traceFlag !== null ? traceFlag : payloadObj.trace !== false
  const coord = payloadObj.coord || 'root'
  if (!['root', 'window', 'logical'].includes(coord)) throw new Error('coord must be root, window or logical')
  const baseWin = payloadObj.window !== undefined && payloadObj.window !== null ? await findWindow(payloadObj.window) : null
  const dpi = await getDpi()
  const scale = dpi && dpi.x ? dpi.x / 96 : 1
  const done = []
  const startedAt = new Date().toISOString()
  let traceDir = null
  if (trace) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    traceDir = path.join(TRACE_DIR, stamp)
    fs.mkdirSync(traceDir, { recursive: true })
    try { await rootScreenshot(path.join(traceDir, 'before.png')) } catch { /* display may be down */ }
  }

  for (const s of steps) {
    const a = s.action
    let r, extra = {}
    try {
      const ctx = { win: baseWin, coord, scale }
      if (s.window !== undefined && s.window !== null) ctx.win = await findWindow(s.window)

      if (a === 'move') {
        const p = resolvePointFrom(s, POINT_KEYS, ctx.win, coord, scale) || { x: 0, y: 0 }
        r = await xrun('xdotool', ['mousemove', String(p.x), String(p.y)])
        extra.at = [p.x, p.y]
      } else if (a === 'click' || a === 'dblclick' || a === 'rightclick') {
        const button = a === 'rightclick' ? 3 : num(s.button, 1)
        const count = a === 'dblclick' ? 2 : num(s.count, 1)
        const p = resolvePointFrom(s, POINT_KEYS, ctx.win, coord, scale)
        if (p) {
          r = await xrun('xdotool', ['mousemove', String(p.x), String(p.y)])
          extra.at = [p.x, p.y]
        } else r = { ok: true }
        if (r.ok) r = await xrun('xdotool', ['click', '--repeat', String(count), '--delay', String(num(s.delay, 80)), String(button)])
      } else if (a === 'type') {
        r = await xrun('xdotool', ['type', '--delay', String(num(s.delay, 12)), '--', String(s.text ?? '')])
      } else if (a === 'key') {
        const keys = Array.isArray(s.keys) ? s.keys : String(s.keys ?? s.key ?? '').split(/\s+/).filter(Boolean)
        r = await xrun('xdotool', ['key', '--clearmodifiers', ...keys])
      } else if (a === 'drag') {
        const button = num(s.button, 1)
        const from = resolvePointFrom(s, FROM_KEYS, ctx.win, coord, scale) || { x: 0, y: 0 }
        const to = resolvePointFrom(s, TO_KEYS, ctx.win, coord, scale) || { x: 0, y: 0 }
        r = await xrun('xdotool', ['mousemove', String(from.x), String(from.y), 'mousedown', String(button), 'mousemove', String(to.x), String(to.y), 'mouseup', String(button)])
        extra.at = [from.x, from.y]; extra.to = [to.x, to.y]
      } else if (a === 'scroll') {
        const dir = s.direction === 'up' ? 4 : 5
        const n = num(s.amount, 3)
        const p = resolvePointFrom(s, POINT_KEYS, ctx.win, coord, scale)
        if (p) { r = await xrun('xdotool', ['mousemove', String(p.x), String(p.y)]); extra.at = [p.x, p.y] } else r = { ok: true }
        if (r.ok) r = await xrun('xdotool', ['click', '--repeat', String(n), '--delay', String(num(s.delay, 40)), String(dir)])
      } else if (a === 'sleep') {
        await sleep(num(s.ms, 300)); r = { ok: true, stdout: '', stderr: '' }
      } else if (a === 'focus' || a === 'windowclose') {
        let wid = s.windowId ?? s.id
        if (wid === undefined && ctx.win) wid = ctx.win.id
        if (wid === undefined && s.window !== undefined) wid = (await findWindow(s.window)).id
        if (wid === undefined) throw new Error(a + ' needs windowId/window')
        const widStr = String(wid)
        r = a === 'focus'
          ? await xrun('xdotool', ['windowactivate', '--sync', widStr])
          : await xrun('xdotool', ['windowclose', widStr])
      } else if (a === 'paste') {
        r = await pasteText(String(s.text ?? ''), { enter: !!s.enter, delay: num(s.delay, 50) })
      } else {
        throw new Error('unknown action: ' + a)
      }
    } catch (e) {
      r = { ok: false, stderr: String(e && e.message ? e.message : e) }
    }

    if (!r.ok) {
      done.push({ action: a, ok: false, ...extra, error: String(r.stderr || '').trim().slice(0, 300) })
      break
    }
    if (s.waitFor) {
      const wr = await waitCondition(s.waitFor)
      if (!wr.ok) {
        done.push({ action: a, ok: false, ...extra, error: 'waitFor timed out' })
        break
      }
      extra.wait = { waitedMs: wr.waitedMs }
    }
    done.push({ action: a, ok: true, ...extra })
    await sleep(num(s.afterMs, 60))
  }

  if (traceDir) {
    try { await rootScreenshot(path.join(traceDir, 'after.png')) } catch { /* display may be down */ }
    fs.writeFileSync(path.join(traceDir, 'steps.json'), JSON.stringify({
      startedAt, finishedAt: new Date().toISOString(),
      display: DISPLAY, coord, window: baseWin ? { id: baseWin.id, title: baseWin.title } : null,
      steps, results: done,
    }, null, 2))
  }
  console.log(JSON.stringify({ display: DISPLAY, steps: done, ...(traceDir ? { trace: traceDir } : {}) }, null, 2))
}

// ───────────────────────── 命令：paste ─────────────────────────
function xclipSet(text) {
  return new Promise((resolve, reject) => {
    const p = spawn('xclip', ['-selection', 'clipboard'], { env: envWithDisplay(), stdio: ['pipe', 'ignore', 'ignore'], detached: true })
    let settled = false
    const finish = (fn, v) => { if (!settled) { settled = true; fn(v) } }
    p.on('error', reject)
    // xclip forks a daemon that keeps owning the X selection after reading stdin;
    // it never exits on its own, so waiting for "close" would hang. A non-zero exit
    // (e.g. no DISPLAY) is still reported; otherwise consider it set after a short wait.
    // stderr must be ignored: a piped stderr stream keeps the event loop alive after unref().
    p.on('exit', code => { if (code) finish(reject, new Error('xclip failed: exit ' + code)) })
    p.stdin.end(text)
    p.unref()
    setTimeout(() => finish(resolve), 250)
  })
}

async function pasteText(text, opts = {}) {
  await xclipSet(text)
  await sleep(num(opts.delay, 80))
  let r = await xrun('xdotool', ['key', '--clearmodifiers', 'ctrl+v'])
  if (r.ok && opts.enter) r = await xrun('xdotool', ['key', '--clearmodifiers', 'Return'])
  return r
}

async function cmdPaste(args) {
  const windowSel = flagValue(args, '--window')
  const delay = flagValue(args, '--delay')
  const textOpt = flagValue(args, '--text')
  const enter = hasFlag(args, '--enter')
  let text = textOpt
  if (text === undefined) {
    const skip = new Set(['--window', '--delay', '--text'])
    const rest = []
    for (let i = 0; i < args.length; i++) {
      if (skip.has(args[i])) { i++; continue }
      if (args[i] === '--enter') continue
      rest.push(args[i])
    }
    text = rest.join(' ')
  }
  if (windowSel) {
    const w = await findWindow(windowSel)
    await xrun('xdotool', ['windowactivate', '--sync', String(w.id)])
    await sleep(120)
  }
  const r = await pasteText(text, { enter, delay: num(delay, 80) })
  if (!r.ok) throw new Error('paste failed: ' + (r.stderr || ''))
  console.log(JSON.stringify({ ok: true, chars: [...text].length, display: DISPLAY, enter }))
}

// ───────────────────────── 命令：window 管理 ─────────────────────────
async function cmdWindow(args) {
  const sel = flagValue(args, '--window')
  if (!sel) throw new Error('usage: vdesk window --window <sel> [--move x,y] [--resize w,h] [--maximize] [--activate]')
  const w = await findWindow(sel)
  const id = w.id
  if (hasFlag(args, '--activate')) {
    const r = await xrun('xdotool', ['windowactivate', '--sync', id])
    if (!r.ok) throw new Error('activate failed: ' + r.stderr)
  }
  const mv = flagValue(args, '--move')
  if (mv) {
    const [x, y] = String(mv).split(',').map(Number)
    if (![x, y].every(Number.isFinite)) throw new Error('--move must be x,y')
    const r = await xrun('xdotool', ['windowmove', id, String(x), String(y)])
    if (!r.ok) throw new Error('move failed: ' + r.stderr)
  }
  const rs = flagValue(args, '--resize')
  if (rs) {
    const [ww, hh] = String(rs).split(',').map(Number)
    if (![ww, hh].every(Number.isFinite)) throw new Error('--resize must be w,h')
    const r = await xrun('xdotool', ['windowsize', id, String(ww), String(hh)])
    if (!r.ok) throw new Error('resize failed: ' + r.stderr)
  }
  if (hasFlag(args, '--maximize')) {
    const r = await xrun('wmctrl', ['-i', '-r', id, '-b', 'add,maximized_vert,maximized_horz'])
    if (!r.ok) throw new Error('maximize failed: ' + r.stderr)
  }
  await sleep(200)
  const list = await listWindows()
  const after = list.find(x => sameWindow(x.id, id))
  console.log(JSON.stringify({ ok: true, id, geometry: after ? { x: after.x, y: after.y, w: after.w, h: after.h } : null }, null, 2))
}

// ───────────────────────── 命令：AT-SPI / OCR 语义层 ─────────────────────────
async function runAtspi(helperArgs) {
  const r = await xrun('python3', [ATSPI_HELPER, ...helperArgs], { timeout: 60000 })
  if (!r.ok) {
    const msg = (r.stderr || r.stdout || '').trim()
    throw new Error('atspi helper failed: ' + msg.slice(0, 500))
  }
  try { return JSON.parse(r.stdout) } catch { throw new Error('atspi helper returned invalid JSON: ' + r.stdout.slice(0, 300)) }
}

async function atspiRectFor(windowSel) {
  if (windowSel !== undefined && windowSel !== null) {
    const w = await findWindow(windowSel)
    return { rect: { x: w.x, y: w.y, w: w.w, h: w.h }, title: w.title, window: w }
  }
  const bounds = await displayBounds()
  return { rect: { x: 0, y: 0, w: bounds.w, h: bounds.h }, title: null, window: null }
}

async function cmdTree(args) {
  const windowSel = flagValue(args, '--window')
  const maxDepth = flagValue(args, '--max-depth')
  const maxNodes = flagValue(args, '--max-nodes')
  const { rect, title } = await atspiRectFor(windowSel)
  const titleFilter = (windowSel !== undefined && windowSel !== null) ? ['--title', title ?? ''] : ['--titles-from-wmctrl']
  const out = await runAtspi(['tree', '--rect', `${rect.x},${rect.y},${rect.w},${rect.h}`,
    ...titleFilter,
    ...(maxDepth ? ['--max-depth', String(maxDepth)] : []),
    ...(maxNodes ? ['--max-nodes', String(maxNodes)] : []),
    ...(hasFlag(args, '--actions') ? ['--actions'] : []),
  ])
  console.log(JSON.stringify(out, null, 2))
}

async function cmdFind(args) {
  const windowSel = flagValue(args, '--window')
  const text = flagValue(args, '--text')
  const role = flagValue(args, '--role')
  const limit = flagValue(args, '--limit')
  const { rect, title } = await atspiRectFor(windowSel)
  const titleFilter = (windowSel !== undefined && windowSel !== null) ? ['--title', title ?? ''] : ['--titles-from-wmctrl']
  const out = await runAtspi(['find', '--rect', `${rect.x},${rect.y},${rect.w},${rect.h}`,
    ...titleFilter,
    ...(text ? ['--text', text] : []),
    ...(role ? ['--role', role] : []),
    ...(limit ? ['--limit', String(limit)] : []),
    ...(hasFlag(args, '--actions') ? ['--actions'] : []),
  ])
  console.log(JSON.stringify(out, null, 2))
}

async function atspiClickNode(node) {
  // prefer an accessibility action; fall back to pointer click at node center
  if (node.actions && node.actions.length > 0) {
    // action names are localized (e.g. GTK zh_CN reports "点击"): match by keyword, else
    // take the first action — for a button/leaf that is its primary action.
    let idx = node.actions.findIndex(x => /click|press|activate|toggle|点击|按下|激活|切换|选择/i.test(x))
    if (idx < 0) idx = 0
    const r = await runAtspi(['doaction', '--bus', node.bus, '--path', node.path, '--index', String(idx)])
    if (r.ok) return { method: 'atspi-action', action: node.actions[idx] }
  }
  const cx = round(node.extents[0] + node.extents[2] / 2), cy = round(node.extents[1] + node.extents[3] / 2)
  await xrun('xdotool', ['mousemove', String(cx), String(cy)])
  await xrun('xdotool', ['click', '1'])
  return { method: 'pointer', at: [cx, cy] }
}

async function ocrShot(opts) {
  const res = await xrun('tesseract', ['--version'], { timeout: 5000 })
  if (!res.ok) throw new Error('tesseract is not installed (OCR unavailable)')
  const out = path.join(os.tmpdir(), `vdesk-ocr-${process.pid}-${Date.now()}.png`)
  const meta = await captureShot({ windowSel: opts.windowSel, crop: opts.crop, out })
  // UI text is usually small and sparse: upscale 2x and use psm 11 (sparse text) —
  // measured to make a 6px xterm line readable where psm 6 produced nothing.
  const big = out + '.2x.png'
  const conv = await xrun('convert', [out, '-resize', '200%', big], { timeout: 30000 })
  if (!conv.ok) { fs.rmSync(out, { force: true }); throw new Error('ocr resize failed: ' + (conv.stderr || conv.stdout).slice(0, 200)) }
  const r = await xrun('tesseract', [big, 'stdout', '-l', opts.lang || 'chi_sim+eng', '--psm', String(opts.psm || 11), 'tsv'], { timeout: 120000 })
  fs.rmSync(out, { force: true }); fs.rmSync(big, { force: true })
  if (!r.ok) throw new Error('tesseract failed: ' + (r.stderr || r.stdout).slice(0, 300))
  const words = []
  const SCALE = 2
  for (const line of r.stdout.split('\n').slice(1)) {
    const cols = line.split('\t')
    if (cols.length < 12) continue
    const level = Number(cols[0])
    if (level !== 5) continue
    const text = cols[11]
    if (!text || !text.trim()) continue
    const left = Number(cols[6]) / SCALE, top = Number(cols[7]) / SCALE, width = Number(cols[8]) / SCALE, height = Number(cols[9]) / SCALE
    words.push({
      text: text.trim(), conf: Number(cols[10]),
      x: round(meta.x + left), y: round(meta.y + top), w: round(width), h: round(height),
      center: [round(meta.x + left + width / 2), round(meta.y + top + height / 2)],
    })
  }
  return { meta, words }
}

async function cmdOcr(args) {
  const windowSel = flagValue(args, '--window')
  const text = flagValue(args, '--text')
  const cropArg = flagValue(args, '--crop')
  const lang = flagValue(args, '--lang')
  const { meta, words } = await ocrShot({ windowSel, crop: cropArg ? parseCrop(cropArg) : null, lang })
  const matches = text ? words.filter(w => w.text.includes(text)) : words
  console.log(JSON.stringify({ ok: true, meta, text: words.map(w => w.text).join(' '), words: matches }, null, 2))
}

async function cmdClickText(args) {
  const windowSel = flagValue(args, '--window')
  const text = flagValue(args, '--text')
  const role = flagValue(args, '--role')
  const noOcr = hasFlag(args, '--no-ocr')
  const enter = hasFlag(args, '--enter')
  if (!text) throw new Error('usage: vdesk click-text --text <text> [--window sel] [--role role] [--no-ocr] [--enter]')
  // 1) AT-SPI
  let match = null
  try {
    const { rect, title } = await atspiRectFor(windowSel)
    const out = await runAtspi(['find', '--rect', `${rect.x},${rect.y},${rect.w},${rect.h}`,
      ...(title ? ['--title', title] : ['--titles-from-wmctrl']),
      '--text', text, ...(role ? ['--role', role] : []), '--limit', '5', '--actions'])
    if (out.ok && out.matches && out.matches.length > 0) match = out.matches[0]
  } catch { /* keep going to OCR */ }
  if (match) {
    const click = await atspiClickNode(match)
    if (enter) await xrun('xdotool', ['key', '--clearmodifiers', 'Return'])
    console.log(JSON.stringify({ ok: true, method: click.method, ...click, node: { role: match.role, name: match.name, extents: match.extents }, text: match.name }, null, 2))
    return
  }
  // 2) OCR fallback
  if (!noOcr) {
    try {
      const { meta, words } = await ocrShot({ windowSel, lang: undefined })
      const hit = words.find(w => w.text.includes(text))
      if (hit) {
        await xrun('xdotool', ['mousemove', String(hit.center[0]), String(hit.center[1])])
        await xrun('xdotool', ['click', '1'])
        if (enter) await xrun('xdotool', ['key', '--clearmodifiers', 'Return'])
        console.log(JSON.stringify({ ok: true, method: 'ocr', at: hit.center, word: hit.text, meta }, null, 2))
        return
      }
    } catch (e) {
      console.log(JSON.stringify({ ok: false, error: 'no AT-SPI match; OCR fallback failed: ' + (e.message || e) }, null, 2))
      return
    }
  }
  console.log(JSON.stringify({ ok: false, error: 'text not found: ' + text }, null, 2))
}

// ───────────────────────── 命令：preview / view ─────────────────────────
async function cmdPreview(args) {
  if (args.includes('--stop')) { const pid = await stopPreview(); console.log('preview stopped' + (pid ? ` (pid ${pid})` : '')); return }
  const pid = await startPreview()
  console.log(`preview: vncviewer localhost:${VNC_PORT}  (pid ${pid}, view-only, localhost)`)
}

async function cmdView() {
  const child = spawn('vncviewer', [`localhost:${VNC_PORT}`], { detached: true, stdio: 'ignore', env: { ...process.env, DISPLAY: process.env.VDESK_HUMAN_DISPLAY || ':0' } })
  child.unref()
  console.log(`opened vncviewer on ${process.env.VDESK_HUMAN_DISPLAY || ':0'} -> localhost:${VNC_PORT}`)
}

function usage() {
  console.log(`vdesk — virtual X desktop for AI GUI work (display ${DISPLAY})

  vdesk start [WxH] [--dpi N] [--vnc]      start Xvfb + openbox (idempotent)
  vdesk status                   JSON status (size, dpi, xftDpi, scale, wine LogPixels)
  vdesk stop                     stop Xvfb/openbox/x11vnc
  vdesk launch [--cwd DIR] [--env K=V]... [--isolate-session] [--no-verify] [--verify-ms N] -- <argv...>   launch a GUI app (private session bus for DDE single-instance apps)
  vdesk windows                  list windows (JSON: id/pid/title/x/y/w/h/overrideRedirect)
  vdesk shot [--window sel] [--crop x,y,w,h] [--out file] [--json]    screenshot -> path or JSON meta
  vdesk act [--trace|--no-trace] '<json steps or {steps,window,coord,trace}>'
  vdesk wait '<json condition>'  wait for window/windowGone/titleChange/pixelChange
  vdesk diff --before A.png --after B.png [--threshold 0.02]
  vdesk paste --text <text> [--window sel] [--enter] [--delay ms]
  vdesk window --window sel [--move x,y] [--resize w,h] [--maximize] [--activate]
  vdesk tree [--window sel] [--max-depth N] [--max-nodes N] [--actions]
  vdesk find --text <text|role> [--window sel] [--role role] [--limit N]
  vdesk click-text --text <text> [--window sel] [--role role] [--enter] [--no-ocr]
  vdesk ocr [--window sel] [--crop x,y,w,h] [--text filter] [--lang chi_sim+eng]
  vdesk preview [--stop]         start/stop view-only x11vnc on 127.0.0.1:${VNC_PORT}
  vdesk view                     open vncviewer on the human display (:0)

  window selector: 0x... id | title regex | pid:1234 | focused | {"title":"...","pid":N,"id":"0x.."}
  act step coords: x,y (root / coord mode) | wx,wy (window client px) | cx,cy (0..1 of window) | drag from*/to*
  act coord mode : root | window | logical (÷96dpi scale)
`)
}

function selectBackend() {
  const explicit = String(process.env.VDESK_BACKEND || '').trim().toLowerCase()
  if (explicit === 'x11' || explicit === 'wayland') return explicit
  const hostWayland = (process.env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland' || !!process.env.WAYLAND_DISPLAY
  return hostWayland ? 'wayland' : 'x11'
}

const [cmd, ...rest] = process.argv.slice(2)
if (selectBackend() === 'wayland') {
  // Keep the X11 implementation untouched; the Wayland backend is a separate module.
  const { runWaylandCli } = await import('./vdesk-wayland.mjs')
  await runWaylandCli(process.argv.slice(2))
} else {
  try {
    if (!cmd || cmd === '--help' || cmd === '-h') usage()
    else if (cmd === 'start') await cmdStart(rest)
    else if (cmd === 'status') await cmdStatus()
    else if (cmd === 'stop') await cmdStop()
    else if (cmd === 'launch') await cmdLaunch(rest)
    else if (cmd === 'windows') await cmdWindows()
    else if (cmd === 'shot') await cmdShot(rest)
    else if (cmd === 'act') await cmdAct(rest)
    else if (cmd === 'wait') await cmdWait(rest)
    else if (cmd === 'diff') await cmdDiff(rest)
    else if (cmd === 'paste') await cmdPaste(rest)
    else if (cmd === 'window') await cmdWindow(rest)
    else if (cmd === 'tree') await cmdTree(rest)
    else if (cmd === 'find') await cmdFind(rest)
    else if (cmd === 'click-text') await cmdClickText(rest)
    else if (cmd === 'ocr') await cmdOcr(rest)
    else if (cmd === 'preview') await cmdPreview(rest)
    else if (cmd === 'view') await cmdView()
    else { usage(); process.exitCode = 2 }
  } catch (e) {
    console.error('vdesk error: ' + (e && e.message ? e.message : String(e)))
    process.exitCode = 1
  }
}
