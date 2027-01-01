#!/usr/bin/env node
// vdesk — 管理一个独立的虚拟 X 桌面（默认 :99），供 AI 做 GUI 操作，不干扰人类 :0。
// 纯 Node 标准库，无第三方依赖。
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'

const pexec = promisify(execFile)
const STATE_DIR = process.env.VDESK_STATE_DIR || '/tmp/dsh-vdesk'
const STATE_FILE = path.join(STATE_DIR, 'state.json')
const SHOT_DIR = path.join(STATE_DIR, 'shots')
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

async function currentSize() {
  const r = await xrun('xrandr', ['--current'], { timeout: 4000 })
  if (!r.ok) return null
  const m = r.stdout.match(/current (\d+) x (\d+)/)
  return m ? { w: Number(m[1]), h: Number(m[2]) } : null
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

async function cmdStart(args) {
  const st0 = loadState()
  const sizeArg = args.find(a => /^\d+x\d+$/.test(a)) || `${st0.width ?? 1920}x${st0.height ?? 1080}`
  const [w, h] = sizeArg.split('x').map(Number)
  let st = st0
  if (!(await displayAlive())) {
    const xvfbPid = spawnDetached('Xvfb', [DISPLAY, '-screen', '0', `${w}x${h}x24`, '-nolisten', 'tcp'])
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
  }
  st.openboxPid = await ensureOpenbox()
  saveState(st)
  if (args.includes('--vnc')) st.vncPid = await startPreview()
  saveState(st)
  console.log(`vdesk ready: display ${DISPLAY} ${st.width}x${st.height} (xvfb pid ${st.xvfbPid ?? 'external'}, openbox ${st.openboxPid})`)
}

async function cmdStatus() {
  const alive = await displayAlive()
  const st = loadState()
  const info = { display: DISPLAY, alive, size: st.width && st.height ? `${st.width}x${st.height}` : null, openbox: null, vnc: null }
  if (alive) {
    const cur = await currentSize()
    if (cur) info.size = `${cur.w}x${cur.h}`
    info.openbox = findProcesses(isOpenboxProc)[0] ?? null
  }
  const vp = await vncPid(); if (vp) info.vnc = `127.0.0.1:${VNC_PORT}`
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
  await sleep(100)
  try { fs.rmSync(STATE_FILE, { force: true }) } catch {}
  console.log(`vdesk stopped (${targets.length} process${targets.length === 1 ? '' : 'es'})`)
}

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

async function cmdLaunch(args) {
  const sep = args.indexOf('--')
  const argv = args.slice(sep >= 0 ? sep + 1 : 0)
  if (argv.length === 0) throw new Error('usage: vdesk launch -- <program> [args...]')
  const cwdIdx = args.indexOf('--cwd')
  const cwd = cwdIdx >= 0 ? args[cwdIdx + 1] : undefined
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
  const child = spawn(outArgv[0], outArgv.slice(1), { detached: true, stdio: 'ignore', env: envWithDisplay(), cwd })
  // spawn 的失败是异步事件（ENOENT/EACCES）：必须等它，否则会以未处理 error 事件崩掉，
  // 还会先打印一行没有 pid 的 JSON。
  await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('spawn', resolve)
  })
  child.unref()
  console.log(JSON.stringify({ pid: child.pid, argv: outArgv, display: DISPLAY, profile: injectedProfile }))
}

async function cmdWindows() {
  const r = await xrun('wmctrl', ['-lGp'])
  if (!r.ok) throw new Error('wmctrl failed: ' + r.stderr)
  const list = []
  for (const line of r.stdout.split('\n')) {
    const s = line.trim(); if (!s) continue
    const m = s.match(/^(0x[0-9a-fA-F]+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/)
    if (!m) continue
    list.push({ id: m[1], desktop: Number(m[2]), pid: Number(m[3]), x: Number(m[4]), y: Number(m[5]), w: Number(m[6]), h: Number(m[7]), title: m[9] || '' })
  }
  console.log(JSON.stringify(list, null, 2))
}

async function cmdShot(args) {
  const wi = args.indexOf('--window'); const windowId = wi >= 0 ? args[wi + 1] : null
  const oi = args.indexOf('--out'); const out = oi >= 0 ? args[oi + 1] : path.join(SHOT_DIR, `shot-${Date.now()}.png`)
  fs.mkdirSync(path.dirname(out), { recursive: true })
  const r = await xrun('import', ['-window', windowId || 'root', out], { timeout: 30000 })
  if (!r.ok) throw new Error('import failed: ' + (r.stderr || r.stdout))
  console.log(out)
}

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d }

async function cmdAct(args) {
  let steps
  if (args[0] === '--json') steps = JSON.parse(args[1])
  else steps = JSON.parse(args.join(' '))
  if (!Array.isArray(steps)) throw new Error('steps must be a JSON array')
  const done = []
  for (const s of steps) {
    const a = s.action
    let r
    if (a === 'move') {
      r = await xrun('xdotool', ['mousemove', String(num(s.x, 0)), String(num(s.y, 0))])
    } else if (a === 'click' || a === 'dblclick' || a === 'rightclick') {
      const button = a === 'rightclick' ? 3 : num(s.button, 1)
      if (s.x !== undefined && s.y !== undefined) {
        r = await xrun('xdotool', ['mousemove', String(num(s.x, 0)), String(num(s.y, 0))])
        if (!r.ok) { done.push({ action: a, ok: false, out: r.stderr }); break }
      }
      const count = a === 'dblclick' ? 2 : num(s.count, 1)
      r = await xrun('xdotool', ['click', '--repeat', String(count), '--delay', String(num(s.delay, 80)), String(button)])
    } else if (a === 'type') {
      r = await xrun('xdotool', ['type', '--delay', String(num(s.delay, 12)), '--', String(s.text ?? '')])
    } else if (a === 'key') {
      const keys = Array.isArray(s.keys) ? s.keys : String(s.keys ?? s.key ?? '').split(/\s+/).filter(Boolean)
      r = await xrun('xdotool', ['key', '--clearmodifiers', ...keys])
    } else if (a === 'drag') {
      r = await xrun('xdotool', ['mousemove', String(num(s.fromX ?? s.x1, 0)), String(num(s.fromY ?? s.y1, 0)), 'mousedown', String(num(s.button, 1)), 'mousemove', String(num(s.toX ?? s.x2, 0)), String(num(s.toY ?? s.y2, 0)), 'mouseup', String(num(s.button, 1))])
    } else if (a === 'scroll') {
      const dir = s.direction === 'up' ? 4 : 5
      const n = num(s.amount, 3)
      const cmd = ['click', '--repeat', String(n), '--delay', String(num(s.delay, 40)), String(dir)]
      r = await xrun('xdotool', cmd)
    } else if (a === 'sleep') {
      await sleep(num(s.ms, 300)); r = { ok: true, stdout: '' }
    } else if (a === 'focus') {
      r = await xrun('xdotool', ['windowactivate', '--sync', String(s.windowId ?? s.id)])
    } else if (a === 'windowclose') {
      r = await xrun('xdotool', ['windowclose', String(s.windowId ?? s.id)])
    } else {
      throw new Error('unknown action: ' + a)
    }
    done.push({ action: a, ok: r.ok, ...(r.ok ? {} : { error: r.stderr.trim().slice(0, 300) }) })
    if (!r.ok) break
    await sleep(num(s.afterMs, 60))
  }
  console.log(JSON.stringify({ display: DISPLAY, steps: done }, null, 2))
}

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

  vdesk start [WxH] [--vnc]      start Xvfb + openbox (idempotent)
  vdesk status                   JSON status
  vdesk stop                     stop Xvfb/openbox/x11vnc
  vdesk launch -- <argv...>      launch a GUI app on the virtual display
  vdesk windows                  list windows (JSON)
  vdesk shot [--window id] [--out file]   screenshot -> prints PNG path
  vdesk act '<json steps>'       mouse/keyboard actions (move/click/type/key/drag/scroll/sleep/focus)
  vdesk preview [--stop]         start/stop view-only x11vnc on 127.0.0.1:${VNC_PORT}
  vdesk view                     open vncviewer on the human display (:0)
`)
}

const [cmd, ...rest] = process.argv.slice(2)
try {
  if (!cmd || cmd === '--help' || cmd === '-h') usage()
  else if (cmd === 'start') await cmdStart(rest)
  else if (cmd === 'status') await cmdStatus()
  else if (cmd === 'stop') await cmdStop()
  else if (cmd === 'launch') await cmdLaunch(rest)
  else if (cmd === 'windows') await cmdWindows()
  else if (cmd === 'shot') await cmdShot(rest)
  else if (cmd === 'act') await cmdAct(rest)
  else if (cmd === 'preview') await cmdPreview(rest)
  else if (cmd === 'view') await cmdView()
  else { usage(); process.exitCode = 2 }
} catch (e) {
  console.error('vdesk error: ' + (e && e.message ? e.message : String(e)))
  process.exitCode = 1
}
