#!/usr/bin/env node
// vdesk-wayland — headless wlroots (Sway) virtual desktop backend for dsh-vdesk.
// Node standard library only. External tools: sway/swaymsg, grim, wtype,
// dbus-daemon; wayvnc and vncviewer are optional (preview).
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pexec = promisify(execFile)
const STATE_DIR = process.env.VDESK_STATE_DIR || '/tmp/dsh-vdesk'
const STATE_FILE = path.join(STATE_DIR, 'wayland-state.json')
const SHOT_DIR = path.join(STATE_DIR, 'shots')
const RUNTIME_DIR = path.join(STATE_DIR, 'wayland-runtime')
const SWAY_CONF = path.join(STATE_DIR, 'wayland-sway.conf')
const SWAY_LOG = path.join(STATE_DIR, 'wayland-sway.log')
const VNC_PORT = Number(process.env.VDESK_VNC_PORT || 5999)
const SESSION_MARKER = 'VDESK_WAYLAND_SESSION'
const CHROMIUM_BROWSER_PREFIXES = ['google-chrome', 'chromium', 'microsoft-edge', 'msedge', 'brave', 'vivaldi', 'opera', 'yandex-browser']

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    return s && s.backend === 'wayland' ? s : null
  } catch { return null }
}
function clearState() { try { fs.rmSync(STATE_FILE, { force: true }) } catch {} }
function saveState(s) {
  fs.mkdirSync(STATE_DIR, { recursive: true })
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2))
}
function isSocket(p) { try { return fs.statSync(p).isSocket() } catch { return false } }
function procAlive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch { return false }
}
function findExecutable(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    const p = path.join(dir, name)
    try {
      const st = fs.statSync(p)
      if (st.isFile() && (st.mode & 0o111)) return p
    } catch { /* next */ }
  }
  return null
}
function requireTool(name, hint) {
  if (!findExecutable(name)) {
    throw new Error(name + ' not found. Install ' + name + (hint ? ' (' + hint + ')' : '') + '.')
  }
}

// Remove every host Wayland/X11 pointer before the virtual session starts.
// Without this, Wayland clients inherit WAYLAND_DISPLAY and open on the human desktop.
function cleanHostEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  delete env.WAYLAND_DISPLAY
  delete env.WAYLAND_SOCKET
  delete env.DISPLAY
  return env
}

function swayEnv(st) {
  const env = cleanHostEnv()
  env.XDG_RUNTIME_DIR = st.runtimeDir
  env.XDG_CONFIG_HOME = st.swayConfigHome
  env.XDG_SESSION_TYPE = 'wayland'
  env.XDG_CURRENT_DESKTOP = 'sway'
  env.XDG_SESSION_DESKTOP = 'sway'
  env.WLR_BACKENDS = 'headless'
  env.WLR_RENDERER = 'pixman'
  env.WLR_LIBINPUT_NO_DEVICES = '1'
  env.WLR_HEADLESS_OUTPUTS = '1'
  env.SWAYSOCK = st.ipcSocket
  env.I3SOCK = st.ipcSocket
  env[SESSION_MARKER] = st.sessionId
  if (st.busAddress) env.DBUS_SESSION_BUS_ADDRESS = st.busAddress
  else delete env.DBUS_SESSION_BUS_ADDRESS
  return env
}

function sessionEnv(st, extra = {}) {
  const env = cleanHostEnv(extra)
  if (!st) return env
  env.XDG_RUNTIME_DIR = st.runtimeDir
  env.WAYLAND_DISPLAY = st.waylandDisplay
  env.SWAYSOCK = st.ipcSocket
  env.I3SOCK = st.ipcSocket
  env[SESSION_MARKER] = st.sessionId
  if (st.busAddress) env.DBUS_SESSION_BUS_ADDRESS = st.busAddress
  else delete env.DBUS_SESSION_BUS_ADDRESS
  env.XDG_SESSION_TYPE = 'wayland'
  // Pin every major toolkit to Wayland; the virtual display has no Xwayland.
  env.GDK_BACKEND = 'wayland'
  env.QT_QPA_PLATFORM = 'wayland'
  env.SDL_VIDEODRIVER = 'wayland'
  env.ELECTRON_OZONE_PLATFORM_HINT = 'wayland'
  env.MOZ_ENABLE_WAYLAND = '1'
  return env
}

function busEnv(st) {
  const env = cleanHostEnv()
  env.XDG_RUNTIME_DIR = st.runtimeDir
  env.XDG_SESSION_TYPE = 'wayland'
  env[SESSION_MARKER] = st.sessionId
  delete env.DBUS_SESSION_BUS_ADDRESS
  return env
}

async function run(cmd, args, env, opts = {}) {
  try {
    const { stdout, stderr } = await pexec(cmd, args, {
      env,
      timeout: opts.timeout ?? 20000,
      maxBuffer: 16 * 1024 * 1024,
      cwd: opts.cwd,
    })
    return { ok: true, stdout, stderr }
  } catch (e) {
    const msg = e.code === 'ENOENT'
      ? cmd + ' not found'
      : (e.stderr ? String(e.stderr) : (e.message || String(e)))
    return { ok: false, code: e.code ?? 1, error: msg.trim() }
  }
}

function parseSwayCommand(out) {
  let parsed
  try { parsed = JSON.parse(out) } catch { return { ok: true, parsed: null } }
  const list = Array.isArray(parsed) ? parsed : [parsed]
  const bad = list.find(x => x && x.success === false)
  if (bad) return { ok: false, error: bad.error || 'sway command failed' }
  return { ok: true, parsed }
}

async function swayCmd(st, command, timeout = 8000) {
  const r = await run('swaymsg', [command], sessionEnv(st), { timeout })
  if (!r.ok) throw new Error('swaymsg failed: ' + r.error)
  const p = parseSwayCommand(r.stdout.trim())
  if (!p.ok) throw new Error('swaymsg failed: ' + p.error)
  return r.stdout
}

async function swayJson(st, type) {
  const r = await run('swaymsg', ['-t', type], sessionEnv(st), { timeout: 8000 })
  if (!r.ok) throw new Error('swaymsg -t ' + type + ' failed: ' + r.error)
  try { return JSON.parse(r.stdout) } catch (e) { throw new Error('swaymsg -t ' + type + ' returned invalid JSON: ' + e.message) }
}

function detectWaylandSocket(runtimeDir) {
  try {
    for (const name of fs.readdirSync(runtimeDir)) {
      if (!name.startsWith('wayland-') || name.endsWith('.lock')) continue
      if (isSocket(path.join(runtimeDir, name))) return name
    }
  } catch { /* not created yet */ }
  return null
}

async function waitFor(fn, timeoutMs = 8000, step = 150) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true
    await sleep(step)
  }
  return false
}

async function sessionAlive(st) {
  if (!st || !st.swayPid || !st.ipcSocket || !st.waylandDisplay) return false
  if (!procAlive(st.swayPid)) return false
  if (!isSocket(st.ipcSocket) || !isSocket(path.join(st.runtimeDir, st.waylandDisplay))) return false
  const r = await run('swaymsg', ['-t', 'get_version'], sessionEnv(st), { timeout: 4000 })
  return r.ok
}

function procList() {
  const out = []
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (pid === process.pid) continue
    let argv
    try {
      argv = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').filter(Boolean)
    } catch { continue /* process vanished */ }
    if (argv.length === 0) continue
    let environ = []
    try {
      environ = fs.readFileSync('/proc/' + pid + '/environ', 'utf8').split('\0').filter(Boolean)
    } catch { /* not dumpable (e.g. /usr/bin/sway has file capabilities): match by cmdline */ }
    out.push({ pid, argv, environ })
  }
  return out
}

// Processes belonging to this virtual session carry the per-session marker or the
// private XDG_RUNTIME_DIR in their environment. /usr/bin/sway on Fedora carries the
// cap_sys_nice file capability, which makes /proc/PID/environ unreadable even for the
// same user, so also match the unique config path, bus socket and wayvnc command line.
function sessionPids(st) {
  const marker = st && st.sessionId ? SESSION_MARKER + '=' + st.sessionId : null
  const runtime = 'XDG_RUNTIME_DIR=' + RUNTIME_DIR
  const busArg = 'unix:path=' + path.join(RUNTIME_DIR, 'bus')
  const vncPort = String(st && st.vncPort ? st.vncPort : VNC_PORT)
  return procList().filter(p => {
    const base = path.basename(p.argv[0] || '')
    if (marker && p.environ.includes(marker)) return true
    if (p.environ.includes(runtime)) return true
    if (base === 'sway' && p.argv.includes('-c') && p.argv.includes(SWAY_CONF)) return true
    if (base === 'dbus-daemon' && p.argv.some(a => a.includes(busArg))) return true
    if (st && st.vncPid === p.pid && base === 'wayvnc' && p.argv.includes('127.0.0.1') && p.argv.includes(vncPort)) return true
    return false
  }).map(p => p.pid)
}

async function killSessionProcesses(st) {
  // Only kill processes that prove session membership through their environment.
  // Stored pids alone are not trusted: they may belong to an unrelated process after reuse.
  const pids = new Set(sessionPids(st))
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM') } catch { /* gone */ } }
  await sleep(350)
  for (const pid of pids) {
    if (procAlive(pid)) { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } }
  }
}

async function stopSession(st) {
  const hadState = !!st
  await killSessionProcesses(st)
  try { fs.rmSync(RUNTIME_DIR, { recursive: true, force: true }) } catch { /* best effort */ }
  clearState()
  return hadState
}

function writeSwayConfig() {
  fs.mkdirSync(STATE_DIR, { recursive: true })
  fs.writeFileSync(SWAY_CONF, [
    '# generated by dsh-vdesk (Wayland backend); do not edit while a session is running',
    'xwayland disable',
    'focus_follows_mouse no',
    'mouse_warping none',
    '',
  ].join('\n'))
}

async function startBus(st) {
  const busPath = path.join(st.runtimeDir, 'bus')
  const result = await new Promise(resolve => {
    const child = spawn('dbus-daemon', [
      '--session', '--address=unix:path=' + busPath,
      '--fork', '--print-address=1', '--print-pid=1',
    ], { env: busEnv(st), stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    child.once('error', e => resolve({ code: null, out, err: e.message }))
    child.once('close', code => resolve({ code, out, err }))
  })
  const lines = result.out.split('\n').map(s => s.trim()).filter(Boolean)
  const address = lines[0]
  const pid = Number(lines[1])
  if (result.code !== 0 || !address || !pid) {
    throw new Error('dbus-daemon failed: ' + (result.err || result.out || 'exit ' + result.code).trim())
  }
  const up = await waitFor(() => isSocket(busPath), 3000, 100)
  if (!up) throw new Error('dbus-daemon did not create ' + busPath)
  st.busPid = pid
  st.busAddress = address
  saveState(st)
}

async function startSway(st) {
  writeSwayConfig()
  const logFd = fs.openSync(SWAY_LOG, 'w')
  let child
  try {
    child = spawn('sway', ['-c', SWAY_CONF], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: swayEnv(st),
    })
    await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('spawn', resolve)
    })
    child.unref()
  } finally {
    try { fs.closeSync(logFd) } catch { /* ignore */ }
  }
  st.swayPid = child.pid
  saveState(st)
  const up = await waitFor(async () => {
    if (!procAlive(st.swayPid)) return true
    return isSocket(st.ipcSocket) && !!detectWaylandSocket(st.runtimeDir)
  }, 10000, 150)
  if (!up || !procAlive(st.swayPid)) {
    let tail = ''
    try { tail = fs.readFileSync(SWAY_LOG, 'utf8').slice(-2000) } catch { /* ignore */ }
    throw new Error('sway failed to start on headless backend' + (tail ? ':\n' + tail : ''))
  }
  const disp = detectWaylandSocket(st.runtimeDir)
  if (!disp) throw new Error('sway started but no Wayland socket appeared in ' + st.runtimeDir)
  st.waylandDisplay = disp
  saveState(st)
}

function pickOutput(outs, st) {
  if (!Array.isArray(outs) || outs.length === 0) return null
  if (st && st.output) { const hit = outs.find(o => o.name === st.output); if (hit) return hit }
  return outs.find(o => /^HEADLESS/i.test(o.name || '')) || outs.find(o => o.focused) || outs[0]
}

async function currentSize(st) {
  const outs = await swayJson(st, 'get_outputs')
  const out = pickOutput(outs, st)
  const m = out && out.current_mode
  return m ? { w: m.width, h: m.height, out: out.name } : null
}

async function setOutputSize(st, w, h) {
  const outs = await swayJson(st, 'get_outputs')
  const out = pickOutput(outs, st)
  if (!out) throw new Error('sway reported no outputs')
  const cmd = 'output ' + out.name + ' resolution ' + w + 'x' + h
  const r = await swayCmd(st, cmd).then(() => ({ ok: true }), e => ({ ok: false, error: e.message }))
  if (!r.ok) {
    const r2 = await swayCmd(st, 'output ' + out.name + ' resolution --custom ' + w + 'x' + h)
      .then(() => ({ ok: true }), e => ({ ok: false, error: e.message }))
    if (!r2.ok) throw new Error('could not set output size ' + w + 'x' + h + ': ' + r.error + ' / ' + r2.error)
  }
  st.output = out.name
  const cur = await currentSize(st)
  if (cur) { st.width = cur.w; st.height = cur.h }
  if (cur && (cur.w !== w || cur.h !== h)) {
    console.log('vdesk note: output is ' + cur.w + 'x' + cur.h + '; requested ' + w + 'x' + h)
  }
  saveState(st)
}

async function requireLiveSession() {
  const st = loadState()
  if (!st || !(await sessionAlive(st))) {
    throw new Error('No Wayland vdesk session is running. Run `vdesk start` first.')
  }
  return st
}

async function cmdStart(args) {
  requireTool('sway', 'e.g. sudo dnf install sway')
  requireTool('swaymsg', 'e.g. sudo dnf install sway')
  requireTool('dbus-daemon', 'e.g. sudo dnf install dbus-daemon')
  if (args.includes('--vnc')) requireTool('wayvnc', 'optional preview; e.g. sudo dnf install wayvnc')

  let st = loadState()
  if (st && await sessionAlive(st)) {
    const cur = await currentSize(st)
    const req = args.find(a => /^\d+x\d+$/.test(a))
    if (req && cur && req !== cur.w + 'x' + cur.h) {
      console.log('vdesk note: wayland output already running at ' + cur.w + 'x' + cur.h + '; size ' + req + ' ignored (stop then start to resize)')
    }
    if (cur) { st.width = cur.w; st.height = cur.h }
    saveState(st)
    if (args.includes('--vnc')) await startPreview(st)
    console.log('vdesk ready: wayland ' + st.waylandDisplay + ' ' + st.width + 'x' + st.height + ' (sway pid ' + st.swayPid + ', headless wlroots)')
    return
  }

  if (st) await stopSession(st)
  else await stopSession(null) // clear a stale, state-less session if one survived

  const sizeArg = args.find(a => /^\d+x\d+$/.test(a)) || '1920x1080'
  const [w, h] = sizeArg.split('x').map(Number)
  const sessionId = crypto.randomBytes(8).toString('hex')
  st = {
    backend: 'wayland',
    sessionId,
    runtimeDir: RUNTIME_DIR,
    swayConfigHome: path.join(STATE_DIR, 'wayland-config'),
    ipcSocket: path.join(RUNTIME_DIR, 'sway-ipc.sock'),
    swayPid: null,
    busPid: null,
    busAddress: null,
    waylandDisplay: null,
    output: null,
    seatName: 'seat0',
    width: w,
    height: h,
    startedAt: new Date().toISOString(),
  }
  fs.mkdirSync(st.swayConfigHome, { recursive: true })
  fs.mkdirSync(RUNTIME_DIR, { recursive: true })
  fs.chmodSync(RUNTIME_DIR, 0o700)
  saveState(st)
  try {
    await startBus(st)
    await startSway(st)
    await setOutputSize(st, w, h)
    const seats = await swayJson(st, 'get_seats')
    if (Array.isArray(seats) && seats[0] && seats[0].name) st.seatName = seats[0].name
    saveState(st)
    if (args.includes('--vnc')) await startPreview(st)
  } catch (e) {
    await stopSession(st)
    throw e
  }
  console.log('vdesk ready: wayland ' + st.waylandDisplay + ' ' + st.width + 'x' + st.height + ' (sway pid ' + st.swayPid + ', headless wlroots)')
}

async function cmdStatus() {
  const st = loadState()
  const alive = st ? await sessionAlive(st) : false
  const info = { backend: 'wayland', display: st ? st.waylandDisplay : null, waylandDisplay: st ? st.waylandDisplay : null, alive, size: null, sway: null, vnc: null, runtimeDir: st ? st.runtimeDir : RUNTIME_DIR }
  if (alive) {
    info.sway = st.swayPid
    try { const cur = await currentSize(st); if (cur) info.size = cur.w + 'x' + cur.h } catch { /* logout of a dying sway */ }
    if (st.vncPid && procAlive(st.vncPid)) info.vnc = '127.0.0.1:' + (st.vncPort || VNC_PORT)
  }
  console.log(JSON.stringify(info, null, 2))
}

async function cmdStop() {
  const st = loadState()
  const n = sessionPids(st).length
  await stopSession(st)
  console.log('vdesk stopped (' + n + ' process' + (n === 1 ? '' : 'es') + ')')
}

function chromiumBrowserKind(program) {
  const names = new Set([path.basename(program).toLowerCase()])
  try { names.add(path.basename(fs.realpathSync(program)).toLowerCase()) } catch { /* not on PATH yet */ }
  for (const n of names) {
    for (const pre of CHROMIUM_BROWSER_PREFIXES) {
      if (n === pre || n.startsWith(pre + '-')) return pre
    }
  }
  return null
}
function firefoxBrowserKind(program) {
  const names = new Set([path.basename(program).toLowerCase()])
  try { names.add(path.basename(fs.realpathSync(program)).toLowerCase()) } catch { /* not on PATH yet */ }
  for (const n of names) {
    for (const pre of ['firefox', 'librewolf', 'waterfox']) {
      if (n === pre || n.startsWith(pre + '-')) return pre
    }
  }
  return null
}
function hasUserDataDir(v) {
  return v.some(a => a === '--user-data-dir' || a.startsWith('--user-data-dir='))
}
function hasOzonePlatform(v) {
  return v.some(a => a === '--ozone-platform' || a.startsWith('--ozone-platform='))
}
function hasFirefoxProfile(v) {
  return v.some(a => a === '-profile' || a === '--profile' || a.startsWith('--profile=') || a === '-P' || a.startsWith('-P') || a === '--ProfileManager')
}

async function cmdLaunch(args) {
  const st = await requireLiveSession()
  const sep = args.indexOf('--')
  const argv = args.slice(sep >= 0 ? sep + 1 : 0)
  if (argv.length === 0) throw new Error('usage: vdesk launch -- <program> [args...]')
  const cwdIdx = args.indexOf('--cwd')
  const cwd = cwdIdx >= 0 ? args[cwdIdx + 1] : undefined
  const outArgv = argv.slice()
  let injectedProfile = null

  const chromium = chromiumBrowserKind(argv[0])
  if (chromium) {
    if (!hasUserDataDir(outArgv)) {
      injectedProfile = path.join(STATE_DIR, 'browser-profiles', 'wayland', chromium)
      fs.mkdirSync(injectedProfile, { recursive: true })
      outArgv.push('--user-data-dir=' + injectedProfile)
    }
    if (!hasOzonePlatform(outArgv)) outArgv.push('--ozone-platform=wayland')
  } else if (firefoxBrowserKind(argv[0])) {
    if (!hasFirefoxProfile(outArgv)) {
      injectedProfile = path.join(STATE_DIR, 'browser-profiles', 'wayland', 'firefox')
      fs.mkdirSync(injectedProfile, { recursive: true })
      outArgv.push('--profile', injectedProfile, '--new-instance', '--no-remote')
    }
  }

  const env = sessionEnv(st)
  const child = spawn(outArgv[0], outArgv.slice(1), { detached: true, stdio: 'ignore', env, cwd })
  await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('spawn', resolve)
  })
  child.unref()
  console.log(JSON.stringify({ pid: child.pid, argv: outArgv, display: st.waylandDisplay, backend: 'wayland', profile: injectedProfile }))
}

function walkWindows(tree, fallbackDesktop = 0) {
  const out = []
  function visit(node, desktop) {
    if (!node) return
    let d = desktop
    if (node.type === 'workspace') {
      const n = Number(node.name)
      d = Number.isFinite(n) ? n : fallbackDesktop
    }
    if ((node.type === 'con' || node.type === 'floating_con') && (node.app_id !== undefined || node.pid)) {
      const r = node.rect || {}
      out.push({
        id: node.id,
        desktop: d,
        pid: node.pid ?? null,
        x: r.x ?? 0, y: r.y ?? 0, w: r.width ?? 0, h: r.height ?? 0,
        title: node.name || '',
        app_id: node.app_id || '',
        focused: !!node.focused,
        type: node.type,
      })
    }
    for (const c of node.nodes || []) visit(c, d)
    for (const c of node.floating_nodes || []) visit(c, d)
  }
  visit(tree, fallbackDesktop)
  return out
}

async function cmdWindows() {
  const st = await requireLiveSession()
  const tree = await swayJson(st, 'get_tree')
  console.log(JSON.stringify(walkWindows(tree), null, 2))
}

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d }

async function cmdShot(args) {
  const st = await requireLiveSession()
  requireTool('grim', 'e.g. sudo dnf install grim')
  const wi = args.indexOf('--window'); const windowId = wi >= 0 ? args[wi + 1] : null
  const oi = args.indexOf('--out'); const out = oi >= 0 ? args[oi + 1] : path.join(SHOT_DIR, 'shot-' + Date.now() + '.png')
  fs.mkdirSync(path.dirname(out), { recursive: true })
  const grimArgs = []
  if (windowId !== null) {
    const tree = await swayJson(st, 'get_tree')
    const win = walkWindows(tree).find(w => String(w.id) === String(windowId))
    if (!win) throw new Error('window not found: ' + windowId)
    // Wayland has no per-window capture here: crop the workspace at the window's rectangle.
    grimArgs.push('-g', win.x + ',' + win.y + ' ' + win.w + 'x' + win.h)
  } else if (st.output) {
    grimArgs.push('-o', st.output)
  }
  grimArgs.push(out)
  const r = await run('grim', grimArgs, sessionEnv(st), { timeout: 30000 })
  if (!r.ok) throw new Error('grim failed: ' + r.error)
  console.log(out)
}

function normalizeMod(m) {
  const x = String(m).toLowerCase()
  if (x === 'control') return 'ctrl'
  if (x === 'super' || x === 'meta' || x === 'win' || x === 'cmd') return 'logo'
  return x
}
const KEY_ALIASES = {
  enter: 'Return', return: 'Return', esc: 'Escape', escape: 'Escape',
  backspace: 'BackSpace', del: 'Delete', delete: 'Delete', space: 'space',
  tab: 'Tab', up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  home: 'Home', end: 'End', pageup: 'Page_Up', pagedown: 'Page_Down',
  insert: 'Insert', menu: 'Menu', print: 'Print', pause: 'Pause',
}
function wtypeKeyArgs(keys) {
  const seq = Array.isArray(keys) ? keys : String(keys ?? '').trim().split(/\s+/)
  const tokens = seq.flatMap(k => String(k).split(/\s+/)).filter(Boolean)
  const args = ['-s', '300'] // slow start: Sway needs a beat to focus a freshly created virtual keyboard
  let n = 0
  for (const tok of tokens) {
    const parts = tok.split('+').map(s => s.trim()).filter(Boolean)
    if (parts.length === 0) continue
    const mods = parts.slice(0, -1).map(normalizeMod)
    const rawKey = parts[parts.length - 1]
    const key = KEY_ALIASES[rawKey.toLowerCase()] || rawKey
    for (const m of mods) args.push('-M', m)
    args.push('-k', key)
    for (const m of mods.slice().reverse()) args.push('-m', m)
    n++
  }
  if (n === 0) throw new Error('key step has no keys')
  return args
}

async function cursorCmd(st, parts) {
  await swayCmd(st, 'seat ' + st.seatName + ' cursor ' + parts.join(' '))
}
async function buttonDown(st, b) { await cursorCmd(st, ['press', 'button' + b]) }
async function buttonUp(st, b) { await cursorCmd(st, ['release', 'button' + b]) }
async function buttonClick(st, b, count = 1, delay = 80) {
  for (let i = 0; i < count; i++) {
    await buttonDown(st, b)
    await sleep(20)
    await buttonUp(st, b)
    if (i + 1 < count) await sleep(delay)
  }
}

async function cmdAct(args) {
  const st = await requireLiveSession()
  let steps
  if (args[0] === '--json') steps = JSON.parse(args[1])
  else steps = JSON.parse(args.join(' '))
  if (!Array.isArray(steps)) throw new Error('steps must be a JSON array')
  const done = []
  for (const s of steps) {
    const a = s.action
    let r
    try {
      if (a === 'move') {
        await cursorCmd(st, ['set', String(num(s.x, 0)), String(num(s.y, 0))])
        r = { ok: true }
      } else if (a === 'click' || a === 'dblclick' || a === 'rightclick') {
        if (s.x !== undefined && s.y !== undefined) await cursorCmd(st, ['set', String(num(s.x, 0)), String(num(s.y, 0))])
        const button = a === 'rightclick' ? 3 : num(s.button, 1)
        const count = a === 'dblclick' ? 2 : num(s.count, 1)
        await buttonClick(st, button, count, num(s.delay, 80))
        r = { ok: true }
      } else if (a === 'type') {
        const text = String(s.text ?? '')
        if (text !== '') {
          requireTool('wtype', 'e.g. sudo dnf install wtype')
          const wr = await run('wtype', ['-s', '300', '-d', String(num(s.delay, 12)), '--', text], sessionEnv(st), { timeout: 60000 })
          if (!wr.ok) throw new Error('wtype failed: ' + wr.error)
        }
        r = { ok: true }
      } else if (a === 'key') {
        requireTool('wtype', 'e.g. sudo dnf install wtype')
        const wr = await run('wtype', wtypeKeyArgs(s.keys ?? s.key), sessionEnv(st), { timeout: 30000 })
        if (!wr.ok) throw new Error('wtype failed: ' + wr.error)
        r = { ok: true }
      } else if (a === 'drag') {
        const button = num(s.button, 1)
        const fx = num(s.fromX ?? s.x1, 0), fy = num(s.fromY ?? s.y1, 0)
        const tx = num(s.toX ?? s.x2, 0), ty = num(s.toY ?? s.y2, 0)
        await cursorCmd(st, ['set', String(Math.round(fx)), String(Math.round(fy))])
        await buttonDown(st, button)
        try {
          const N = 5
          for (let i = 1; i <= N; i++) {
            await sleep(25)
            const x = Math.round(fx + (tx - fx) * i / N)
            const y = Math.round(fy + (ty - fy) * i / N)
            await cursorCmd(st, ['set', String(x), String(y)])
          }
        } finally {
          await sleep(30)
          await buttonUp(st, button)
        }
        r = { ok: true }
      } else if (a === 'scroll') {
        const b = s.direction === 'up' ? 4 : 5
        const n = num(s.amount, 3)
        for (let i = 0; i < n; i++) {
          await buttonDown(st, b)
          await buttonUp(st, b)
          if (i + 1 < n) await sleep(num(s.delay, 40))
        }
        r = { ok: true }
      } else if (a === 'sleep') {
        await sleep(num(s.ms, 300))
        r = { ok: true }
      } else if (a === 'focus') {
        await swayCmd(st, '[con_id=' + String(s.windowId ?? s.id) + '] focus')
        r = { ok: true }
      } else if (a === 'windowclose') {
        await swayCmd(st, '[con_id=' + String(s.windowId ?? s.id) + '] kill')
        r = { ok: true }
      } else {
        throw new Error('unknown action: ' + a)
      }
    } catch (e) {
      r = { ok: false, error: String(e.message || e).slice(0, 300) }
    }
    done.push({ action: a, ok: r.ok, ...(r.ok ? {} : { error: r.error }) })
    if (!r.ok) break
    await sleep(num(s.afterMs, 60))
  }
  console.log(JSON.stringify({ display: st.waylandDisplay, backend: 'wayland', steps: done }, null, 2))
}

async function startPreview(st) {
  requireTool('wayvnc', 'optional preview; e.g. sudo dnf install wayvnc')
  if (st.vncPid && procAlive(st.vncPid)) return st.vncPid
  const logFd = fs.openSync(path.join(STATE_DIR, 'wayland-wayvnc.log'), 'w')
  let child
  try {
    child = spawn('wayvnc', ['-d', '-o', st.output, '127.0.0.1', String(VNC_PORT)], {
      detached: true, stdio: ['ignore', logFd, logFd], env: sessionEnv(st),
    })
    await new Promise((resolve, reject) => { child.once('error', reject); child.once('spawn', resolve) })
    child.unref()
  } finally {
    try { fs.closeSync(logFd) } catch { /* ignore */ }
  }
  st.vncPid = child.pid
  st.vncPort = VNC_PORT
  saveState(st)
  const up = await waitFor(async () => {
    const r = await run('ss', ['-ltn'], process.env, { timeout: 3000 })
    return r.ok && r.stdout.includes(':' + VNC_PORT + ' ')
  }, 6000, 200)
  if (!up) throw new Error('wayvnc did not open port ' + VNC_PORT)
  return child.pid
}


async function cmdPreview(args) {
  const st = await requireLiveSession()
  if (args.includes('--stop')) {
    let stopped = 0
    for (const pid of sessionPids(st)) {
      try {
        const cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0')[0]
        if (path.basename(cmd) === 'wayvnc') { process.kill(pid, 'SIGTERM'); stopped++ }
      } catch { /* gone */ }
    }
    st.vncPid = null
    saveState(st)
    console.log('preview stopped' + (stopped ? ' (' + stopped + ' wayvnc)' : ''))
    return
  }
  const pid = await startPreview(st)
  console.log('preview: vncviewer localhost:' + VNC_PORT + '  (pid ' + pid + ', view-only, localhost)')
}

async function cmdView() {
  const st = loadState()
  if (!st || !(await sessionAlive(st))) throw new Error('No Wayland vdesk session is running. Run `vdesk preview` first.')
  const hostEnv = { ...process.env, DISPLAY: process.env.VDESK_HUMAN_DISPLAY || process.env.DISPLAY || ':0' }
  const child = spawn('vncviewer', ['localhost:' + VNC_PORT], { detached: true, stdio: 'ignore', env: hostEnv })
  await new Promise((resolve, reject) => { child.once('error', reject); child.once('spawn', resolve) })
  child.unref()
  console.log('opened vncviewer on ' + hostEnv.DISPLAY + ' -> localhost:' + VNC_PORT)
}

function usage() {
  console.log(`vdesk (wayland backend) — headless wlroots virtual desktop via Sway

  vdesk start [WxH] [--vnc]      start headless Sway + private D-Bus (idempotent)
  vdesk status                   JSON status
  vdesk stop                     stop the virtual session and its apps
  vdesk launch -- <argv...>      launch an app on the virtual Wayland display
  vdesk windows                  list windows (JSON)
  vdesk shot [--window id] [--out file]   screenshot via grim
  vdesk act '<json steps>'       mouse/keyboard actions (move/click/type/key/drag/scroll/sleep/focus)
  vdesk preview [--stop]         start/stop view-only wayvnc on 127.0.0.1:${VNC_PORT}
  vdesk view                     open vncviewer on the human display (${process.env.VDESK_HUMAN_DISPLAY || process.env.DISPLAY || ':0'})

  Environment: VDESK_BACKEND=wayland|x11|auto, VDESK_STATE_DIR, VDESK_VNC_PORT,
  VDESK_HUMAN_DISPLAY, VDESK_CLI.
  Requires: sway, swaymsg, dbus-daemon; grim for shots; wtype for type/key;
  wayvnc for preview; vncviewer (and XWayland) for view.`)
}

export async function runWaylandCli(argv) {
  const [cmd, ...rest] = argv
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
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) await runWaylandCli(process.argv.slice(2))
