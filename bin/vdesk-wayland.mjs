#!/usr/bin/env node
// vdesk-wayland — headless wlroots (Sway) virtual desktop backend for dsh-vdesk.
// Node standard library only. External tools: sway/swaymsg, grim, wtype,
// dbus-daemon; wayvnc and vncviewer are optional (preview).
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pexec = promisify(execFile)
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ATSPI_HELPER = path.join(SCRIPT_DIR, 'vdesk_atspi.py')
const STATE_DIR = process.env.VDESK_STATE_DIR || '/tmp/dsh-vdesk'
const STATE_FILE = path.join(STATE_DIR, 'wayland-state.json')
const SHOT_DIR = path.join(STATE_DIR, 'shots')
const TRACE_DIR = path.join(STATE_DIR, 'trace')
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
  delete env.AT_SPI_BUS_ADDRESS
  delete env.NO_AT_BRIDGE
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
  if (st.atspiBusAddress) env.AT_SPI_BUS_ADDRESS = st.atspiBusAddress
  else delete env.AT_SPI_BUS_ADDRESS
  delete env.NO_AT_BRIDGE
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

// The private session bus runs as unconfined_dbusd_t under SELinux, which cannot
// execute gnome_atspi_exec_t service binaries. Start the two AT-SPI daemons from
// this process instead (same unconfined_t domain); they still live inside the
// private session and are cleaned up by the session marker.
function serviceExec(file) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    const m = text.match(/^Exec\s*=\s*(\S+)/m)
    if (!m) return null
    const p = m[1]
    try { fs.accessSync(p, fs.constants.X_OK); return p } catch { return null }
  } catch { return null }
}

function atspiTools() {
  const launcher = serviceExec('/usr/share/dbus-1/services/org.a11y.Bus.service') ||
    ['/usr/libexec/at-spi-bus-launcher', '/usr/lib/at-spi2-core/at-spi-bus-launcher'].find(p => {
      try { fs.accessSync(p, fs.constants.X_OK); return true } catch { return false }
    })
  const registry = serviceExec('/usr/share/dbus-1/accessibility-services/org.a11y.atspi.Registry.service') ||
    ['/usr/libexec/at-spi2-registryd', '/usr/lib/at-spi2-core/at-spi2-registryd'].find(p => {
      try { fs.accessSync(p, fs.constants.X_OK); return true } catch { return false }
    })
  return launcher && registry ? { launcher, registry } : null
}

async function startAtspi(st) {
  const tools = atspiTools()
  if (!tools) return
  const atspiDir = path.join(st.runtimeDir, 'at-spi')
  const findAtspiSocket = () => {
    for (const name of ['bus_0', 'bus']) { const p = path.join(atspiDir, name); if (isSocket(p)) return p }
    try { for (const name of fs.readdirSync(atspiDir)) { const p = path.join(atspiDir, name); if (isSocket(p)) return p } } catch { /* not created */ }
    return null
  }
  try {
    fs.rmSync(atspiDir, { recursive: true, force: true })
  } catch { /* ignore */ }
  const spawnDaemon = async (exe, args, env, logName) => {
    const logFd = fs.openSync(path.join(STATE_DIR, logName), 'w')
    let child
    try {
      child = spawn(exe, args, { detached: true, stdio: ['ignore', logFd, logFd], env })
      await new Promise((resolve, reject) => { child.once('error', reject); child.once('spawn', resolve) })
      child.unref()
    } finally {
      try { fs.closeSync(logFd) } catch { /* ignore */ }
    }
    return child.pid
  }
  try {
    const launcherPid = await spawnDaemon(tools.launcher, ['--launch-immediately'], sessionEnv(st), 'wayland-atspi-launcher.log')
    st.atspiLauncherPid = launcherPid
    const up = await waitFor(() => !!findAtspiSocket(), 4000, 100)
    if (!up) return
    st.atspiBusAddress = 'unix:path=' + findAtspiSocket()
    saveState(st)
    try {
      await spawnDaemon(tools.registry, [], sessionEnv(st), 'wayland-atspi-registry.log')
    } catch { /* best effort */ }
    saveState(st)
  } catch { /* AT-SPI is optional; OCR fallback remains available */ }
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

async function setOutputScale(st, scale) {
  const outs = await swayJson(st, 'get_outputs')
  const out = pickOutput(outs, st)
  if (!out) throw new Error('sway reported no outputs')
  const value = String(Number(scale.toFixed(4)))
  try {
    await swayCmd(st, 'output ' + out.name + ' scale ' + value)
  } catch (e) {
    throw new Error('could not set output scale ' + value + ': ' + e.message)
  }
  st.output = out.name
  st.scale = Number(value)
  saveState(st)
}

function getDpi(st) { const n = Number(st && st.dpi); return Number.isFinite(n) && n > 0 ? n : 96 }
function getScale(st) { const n = Number(st && st.scale); return Number.isFinite(n) && n > 0 ? n : 1 }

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
  const dpiIdx = args.indexOf('--dpi')
  const dpiWanted = dpiIdx >= 0 ? Number(args[dpiIdx + 1]) : null
  if (dpiIdx >= 0 && (!Number.isFinite(dpiWanted) || dpiWanted <= 0)) throw new Error('--dpi must be a positive number')

  let st = loadState()
  if (st && await sessionAlive(st)) {
    const cur = await currentSize(st)
    const req = args.find(a => /^\d+x\d+$/.test(a))
    if (req && cur && req !== cur.w + 'x' + cur.h) {
      console.log('vdesk note: wayland output already running at ' + cur.w + 'x' + cur.h + '; size ' + req + ' ignored (stop then start to resize)')
    }
    if (cur) { st.width = cur.w; st.height = cur.h }
    if (dpiWanted) {
      st.dpi = dpiWanted
      st.scale = Number((dpiWanted / 96).toFixed(4))
      await setOutputScale(st, st.scale)
    } else if (!st.dpi) {
      st.dpi = 96
      st.scale = 1
    }
    saveState(st)
    if (args.includes('--vnc')) await startPreview(st)
    console.log('vdesk ready: wayland ' + st.waylandDisplay + ' ' + st.width + 'x' + st.height + ' dpi ' + getDpi(st) + ' (sway pid ' + st.swayPid + ', headless wlroots)')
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
    dpi: dpiWanted || 96,
    scale: Number(((dpiWanted || 96) / 96).toFixed(4)),
    startedAt: new Date().toISOString(),
  }
  fs.mkdirSync(st.swayConfigHome, { recursive: true })
  fs.mkdirSync(RUNTIME_DIR, { recursive: true })
  fs.chmodSync(RUNTIME_DIR, 0o700)
  saveState(st)
  try {
    await startBus(st)
    await startSway(st)
    await startAtspi(st)
    await setOutputSize(st, w, h)
    if (dpiWanted) await setOutputScale(st, st.scale)
    const seats = await swayJson(st, 'get_seats')
    if (Array.isArray(seats) && seats[0] && seats[0].name) st.seatName = seats[0].name
    saveState(st)
    if (args.includes('--vnc')) await startPreview(st)
  } catch (e) {
    await stopSession(st)
    throw e
  }
  console.log('vdesk ready: wayland ' + st.waylandDisplay + ' ' + st.width + 'x' + st.height + ' dpi ' + getDpi(st) + ' (sway pid ' + st.swayPid + ', headless wlroots)')
}

async function cmdStatus() {
  const st = loadState()
  const alive = st ? await sessionAlive(st) : false
  const info = {
    backend: 'wayland', display: st ? st.waylandDisplay : null, waylandDisplay: st ? st.waylandDisplay : null,
    alive, size: null, dpi: getDpi(st), xftDpi: null, scale: getScale(st),
    xvfb: null, openbox: null, sway: null, vnc: null, wine: null,
    atspi: !!(st && st.atspiBusAddress), runtimeDir: st ? st.runtimeDir : RUNTIME_DIR,
  }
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

function parentPidOf(pid) {
  try {
    const s = fs.readFileSync('/proc/' + pid + '/stat', 'utf8')
    const i = s.lastIndexOf(')')
    const f = s.slice(i + 2).split(' ')
    return Number(f[1]) || 0
  } catch { return 0 }
}
// Window _NET_WM_PID may be a descendant of the launched process (shell -> app): walk ppid.
function pidInTree(pid, root) {
  let p = Number(pid), n = 0
  while (p && p > 1 && n++ < 40) {
    if (p === root) return true
    p = parentPidOf(p)
  }
  return false
}

async function cmdLaunch(args) {
  const st = await requireLiveSession()
  const sep = args.indexOf('--')
  const argv = args.slice(sep >= 0 ? sep + 1 : 0)
  const optPart = sep >= 0 ? args.slice(0, sep) : []
  if (argv.length === 0) throw new Error('usage: vdesk launch [--cwd DIR] [--env K=V]... [--isolate-session] [--no-verify] [--verify-ms N] -- <program> [args...]')
  const cwdIdx = optPart.indexOf('--cwd')
  const cwd = cwdIdx >= 0 ? optPart[cwdIdx + 1] : undefined
  const envExtra = {}
  for (let i = 0; i < optPart.length; i++) {
    if (optPart[i] === '--env' && optPart[i + 1]) {
      const kv = optPart[i + 1]
      const eq = kv.indexOf('=')
      if (eq > 0) envExtra[kv.slice(0, eq)] = kv.slice(eq + 1)
    }
  }
  const outArgv = argv.slice()
  let injectedProfile = null

  // dde-file-manager: /usr/bin is a wrapper that forwards over the session D-Bus (FileManager1)
  // and falls back to file-manager.sh when that fails. Run the real binary directly instead;
  // the virtual session already gives it a private bus and runtime (its own single instance).
  if (path.basename(argv[0]).toLowerCase() === 'dde-file-manager' && outArgv[0] !== '/usr/libexec/dde-file-manager' && fs.existsSync('/usr/libexec/dde-file-manager')) {
    outArgv[0] = '/usr/libexec/dde-file-manager'
  }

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

  const env = sessionEnv(st, envExtra)
  const child = spawn(outArgv[0], outArgv.slice(1), { detached: true, stdio: 'ignore', env, cwd })
  await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('spawn', resolve)
  })
  child.unref()

  const result = {
    pid: child.pid, argv: outArgv, display: st.waylandDisplay, backend: 'wayland', profile: injectedProfile,
    isolated: true, session: { address: st.busAddress, runtimeDir: st.runtimeDir },
  }
  if (Object.keys(envExtra).length) result.env = envExtra

  // v0.2.1 leak check, adapted to Wayland: the backend isolates every app (host WAYLAND_DISPLAY/
  // DISPLAY removed, private bus + runtime), so there is no generic way to enumerate the human
  // compositor's windows; verification only observes the virtual session for a window belonging
  // to the launched process tree. escaped is always false (the app cannot reach the host display).
  const verify = !hasFlag(optPart, '--no-verify')
  const verifyMs = num(flagValue(optPart, '--verify-ms'), 1500)
  if (verify) {
    const deadline = Date.now() + verifyMs
    let onVirtual = null
    while (Date.now() < deadline) {
      let vw = []
      try { vw = await listWindows(st) } catch { /* session may be going away */ }
      const hit = vw.find(w => pidInTree(w.pid, child.pid))
      if (hit) { onVirtual = hit; break }
      await sleep(120)
    }
    result.verify = { windowOnVirtual: onVirtual ? onVirtual.id : null, escaped: false, newHumanWindows: [] }
    if (!onVirtual) result.verify.note = 'no window observed within verifyMs (app may still be starting or has no window)'
  }
  console.log(JSON.stringify(result))
}

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d }
function flagValue(args, name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
function hasFlag(args, name) { return args.includes(name) }
function fd(s, names) { for (const n of names) if (s[n] !== undefined) return s[n]; return undefined }
function toInt(v) { return typeof v === 'string' ? parseInt(v, 0) : v }
function round(v) { return Math.round(v) }
function parseIdNumber(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  const s = String(v).trim()
  if (/^0x[0-9a-f]+$/i.test(s)) return parseInt(s, 16)
  if (/^\d+$/.test(s)) return Number(s)
  return null
}
function sameWindow(idA, idB) {
  const a = parseIdNumber(idA), b = parseIdNumber(idB)
  if (a !== null && b !== null) return a === b
  return String(idA) === String(idB)
}
function selectorFromInput(sel) {
  if (sel === undefined || sel === null) return null
  if (typeof sel === 'object') return sel
  const s = String(sel).trim()
  if (!s) return null
  if (s === 'focused' || s === 'active') return { focused: true }
  if (/^0x[0-9a-f]+$/i.test(s) || /^\d+$/.test(s)) return { id: s }
  const pid = s.match(/^pid:(\d+)$/)
  if (pid) return { pid: Number(pid[1]) }
  const title = s.match(/^title:(.*)$/s)
  if (title) return { title: title[1] }
  if (s.startsWith('{')) return JSON.parse(s)
  return { title: s }
}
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
function regexOf(v) { try { return new RegExp(String(v), 'i') } catch { throw new Error('invalid regex: ' + v) } }
function pickNumber(s, names) { return fd(s, names) }
function resolvePointFrom(s, keys, win, coord, scale) {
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

function walkWindows(tree, scale = 1) {
  const sx = Number(scale) > 0 ? Number(scale) : 1
  const out = []
  function visit(node, desktop) {
    if (!node) return
    let d = desktop
    if (node.type === 'workspace') {
      const n = Number(node.name)
      d = Number.isFinite(n) ? n : desktop
    }
    if ((node.type === 'con' || node.type === 'floating_con') && (node.app_id !== undefined || node.pid)) {
      const r = node.rect || {}
      out.push({
        id: node.id,
        desktop: d,
        pid: node.pid ?? null,
        x: round((r.x ?? 0) * sx), y: round((r.y ?? 0) * sx),
        w: round((r.width ?? 0) * sx), h: round((r.height ?? 0) * sx),
        title: node.name || '',
        app_id: node.app_id || '',
        focused: !!node.focused,
        type: node.type,
        overrideRedirect: false,
      })
    }
    for (const c of node.nodes || []) visit(c, d)
    for (const c of node.floating_nodes || []) visit(c, d)
  }
  visit(tree, 0)
  return out
}

async function listWindows(st) {
  const tree = await swayJson(st, 'get_tree')
  return walkWindows(tree, getScale(st))
}

async function findWindow(st, sel, wins) {
  const q = selectorFromInput(sel)
  if (!q) throw new Error('no window selector (use an id, a title regex, pid:N, or focused)')
  const list = wins || await listWindows(st)
  let w
  if (q.focused) {
    w = list.find(x => x.focused)
  } else if (q.id !== undefined) {
    w = list.find(x => sameWindow(x.id, q.id))
  } else if (q.pid !== undefined) {
    w = list.find(x => Number(x.pid) === Number(q.pid))
  } else if (q.title !== undefined || q.regex !== undefined) {
    const src = q.title !== undefined ? q.title : q.regex
    let re
    try { re = new RegExp(src, 'i') } catch { throw new Error('invalid window title regex: ' + src) }
    w = list.find(x => re.test(x.title))
  } else {
    throw new Error('unsupported window selector: ' + JSON.stringify(q))
  }
  if (!w) throw new Error('window not found: ' + (typeof sel === 'string' ? sel : JSON.stringify(sel)))
  return w
}

async function cmdWindows() {
  const st = await requireLiveSession()
  console.log(JSON.stringify(await listWindows(st), null, 2))
}

function runHost(cmd, args, opts = {}) {
  return run(cmd, args, process.env, opts)
}

async function rootScreenshot(st, out) {
  requireTool('grim', 'e.g. sudo dnf install grim')
  fs.mkdirSync(path.dirname(out), { recursive: true })
  const args = []
  if (st.output) args.push('-o', st.output)
  args.push(out)
  const r = await run('grim', args, sessionEnv(st), { timeout: 30000 })
  if (!r.ok) throw new Error('grim failed: ' + r.error)
  return out
}

async function captureShot(st, { windowSel, crop, out }) {
  const bounds = await currentSize(st)
  if (!bounds) throw new Error('Wayland output is not available')
  let win = null, rect = null
  if (windowSel !== undefined && windowSel !== null) {
    win = await findWindow(st, windowSel)
    rect = { x: win.x, y: win.y, w: win.w, h: win.h }
  }
  if (crop !== undefined && crop !== null) {
    if (win) throw new Error('use either window or crop, not both')
    rect = crop
  }
  let meta
  if (!rect) {
    await rootScreenshot(st, out)
    meta = { x: 0, y: 0, w: bounds.w, h: bounds.h }
  } else {
    const r = intersectRect(rect, { x: 0, y: 0, w: bounds.w, h: bounds.h })
    fs.mkdirSync(path.dirname(out), { recursive: true })
    const tmp = path.join(os.tmpdir(), 'vdesk-shot-' + process.pid + '-' + Date.now() + '.png')
    await rootScreenshot(st, tmp)
    const cr = await runHost('convert', [tmp, '-crop', r.w + 'x' + r.h + '+' + r.x + '+' + r.y, '+repage', out], { timeout: 30000 })
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    if (!cr.ok) throw new Error('crop failed: ' + (cr.stderr || cr.error || 'convert failed'))
    meta = r
  }
  const dpi = getDpi(st)
  const scale = getScale(st)
  return {
    path: path.resolve(out), x: meta.x, y: meta.y, w: meta.w, h: meta.h,
    display: st.waylandDisplay, waylandDisplay: st.waylandDisplay, backend: 'wayland',
    dpi, scale: Number(scale.toFixed(4)),
    window: win ? { id: win.id, title: win.title } : null,
    source: 'root',
  }
}

async function cmdShot(args) {
  const st = await requireLiveSession()
  const windowSel = flagValue(args, '--window')
  const cropArg = flagValue(args, '--crop')
  const json = hasFlag(args, '--json')
  const oi = args.indexOf('--out')
  const out = oi >= 0 ? args[oi + 1] : path.join(SHOT_DIR, 'shot-' + Date.now() + '.png')
  const meta = await captureShot(st, { windowSel, crop: cropArg !== undefined ? parseCrop(cropArg) : null, out })
  console.log(json ? JSON.stringify(meta, null, 2) : meta.path)
}

async function normalizePng(src, dst) {
  const r = await runHost('convert', [src, '-alpha', 'off', '-type', 'TrueColor', '-depth', '8', 'PNG24:' + dst], { timeout: 30000 })
  if (!r.ok) throw new Error('convert failed: ' + (r.stderr || r.error))
}

async function identifySize(file) {
  const r = await runHost('identify', ['-format', '%w %h', file], { timeout: 20000 })
  if (!r.ok) throw new Error('identify failed: ' + (r.stderr || r.error))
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
    if (s1.w !== s2.w || s1.h !== s2.h) throw new Error('image sizes differ: ' + s1.w + 'x' + s1.h + ' vs ' + s2.w + 'x' + s2.h)
    const T = String(num(threshold, 0))
    const cnt = await runHost('convert', [a, b, '-compose', 'difference', '-composite', '-colorspace', 'gray', '-threshold', T, '-format', '%[fx:round(mean*w*h)]', 'info:'], { timeout: 30000 })
    if (!cnt.ok) throw new Error('convert failed: ' + (cnt.stderr || cnt.error))
    const pixels = Number(cnt.stdout.trim())
    let bbox = null
    if (pixels > 0) {
      const bb = await runHost('convert', [a, b, '-compose', 'difference', '-composite', '-colorspace', 'gray', '-threshold', T, '-trim', '-format', '%wx%h%O', 'info:'], { timeout: 30000 })
      const m = bb.ok ? bb.stdout.trim().match(/^(\d+)x(\d+)([+-]\d+)([+-]\d+)$/) : null
      if (m) bbox = { x: Number(m[3]), y: Number(m[4]), w: Number(m[1]), h: Number(m[2]) }
    }
    const total = s1.w * s1.h
    return { changed: pixels > 0, pixels, total, ratio: total ? pixels / total : 0, bbox, threshold: num(threshold, 0) }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

async function cmdDiff(args) {
  const before = flagValue(args, '--before')
  const after = flagValue(args, '--after')
  const threshold = flagValue(args, '--threshold')
  if (!before || !after) throw new Error('usage: vdesk diff --before A.png --after B.png [--threshold 0.02]')
  const d = await imageDiff(before, after, threshold === undefined ? 0 : Number(threshold))
  console.log(JSON.stringify({ ok: true, before, after, ...d }, null, 2))
}

async function waitCondition(st, cond) {
  if (!cond || typeof cond !== 'object' || Array.isArray(cond)) throw new Error('wait condition must be a JSON object')
  const timeoutMs = num(cond.timeoutMs, 8000)
  const intervalMs = num(cond.intervalMs, 150)
  const start = Date.now()
  const deadline = start + timeoutMs
  let titleWatch = null, pixelWatch = null
  const cleanup = () => { if (pixelWatch) { try { fs.rmSync(pixelWatch.dir, { recursive: true, force: true }) } catch { /* ignore */ } pixelWatch = null } }

  if (cond.titleChange !== undefined) {
    const tc = cond.titleChange
    const sel = (tc && typeof tc === 'object' && tc.window !== undefined) ? tc.window : tc
    if (!sel) throw new Error('titleChange needs a window selector')
    const w = await findWindow(st, sel)
    titleWatch = { id: w.id, baseline: w.title, last: w.title }
  }

  if (cond.pixelChange !== undefined) {
    const pc = cond.pixelChange === true ? {} : cond.pixelChange
    const bounds = await currentSize(st)
    if (!bounds) throw new Error('Wayland output is not available')
    let rect = null
    if (pc && (pc.x !== undefined || pc.y !== undefined || pc.w !== undefined || pc.h !== undefined)) {
      rect = intersectRect({ x: num(pc.x, 0), y: num(pc.y, 0), w: num(pc.w, bounds.w), h: num(pc.h, bounds.h) }, { x: 0, y: 0, w: bounds.w, h: bounds.h })
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vdesk-wait-'))
    const base = path.join(dir, 'base.png')
    await captureShot(st, { crop: rect, out: base })
    pixelWatch = { dir, base, rect, threshold: num(pc && pc.threshold, 0), last: null }
  }

  const check = async () => {
    if (cond.window !== undefined) {
      const re = regexOf(cond.window)
      const wins = await listWindows(st)
      if (!wins.some(w => re.test(w.title))) return false
    }
    if (cond.windowGone !== undefined) {
      const re = regexOf(cond.windowGone)
      const wins = await listWindows(st)
      if (wins.some(w => re.test(w.title))) return false
    }
    if (cond.windowId !== undefined) {
      const wins = await listWindows(st)
      if (!wins.some(w => sameWindow(w.id, cond.windowId))) return false
    }
    if (cond.windowIdGone !== undefined) {
      const wins = await listWindows(st)
      if (wins.some(w => sameWindow(w.id, cond.windowIdGone))) return false
    }
    if (titleWatch) {
      let w = null
      try { w = (await listWindows(st)).find(x => sameWindow(x.id, titleWatch.id)) || null } catch { /* ignore */ }
      if (!w) return false
      titleWatch.last = w.title
      if (w.title === titleWatch.baseline) return false
    }
    if (pixelWatch) {
      const cur = path.join(pixelWatch.dir, 'cur.png')
      await captureShot(st, { crop: pixelWatch.rect, out: cur })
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

async function cmdWait(args) {
  const payload = JSON.parse(args.join(' '))
  const st = await requireLiveSession()
  const r = await waitCondition(st, payload)
  console.log(JSON.stringify(r, null, 2))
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

function logicalPoint(st, p) {
  const s = getScale(st)
  return { x: Math.round(p.x / s), y: Math.round(p.y / s) }
}
async function cursorMovePhysical(st, p) {
  const q = logicalPoint(st, p)
  await cursorCmd(st, ['set', String(q.x), String(q.y)])
}
async function wtypeKeys(st, keys, timeout = 30000) {
  requireTool('wtype', 'e.g. sudo dnf install wtype')
  const r = await run('wtype', wtypeKeyArgs(keys), sessionEnv(st), { timeout })
  if (!r.ok) throw new Error('wtype failed: ' + r.error)
}
async function swayFocusId(st, id) {
  return swayCmd(st, '[con_id=' + String(id) + '] focus')
}
async function swayKillId(st, id) {
  return swayCmd(st, '[con_id=' + String(id) + '] kill')
}

async function cmdAct(args) {
  const st = await requireLiveSession()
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
  const baseWin = payloadObj.window !== undefined && payloadObj.window !== null ? await findWindow(st, payloadObj.window) : null
  const scale = getScale(st)
  const done = []
  const startedAt = new Date().toISOString()
  let traceDir = null
  if (trace) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    traceDir = path.join(TRACE_DIR, stamp)
    fs.mkdirSync(traceDir, { recursive: true })
    try { await rootScreenshot(st, path.join(traceDir, 'before.png')) } catch { /* display may be down */ }
  }

  for (const s of steps) {
    const a = s.action
    let r, extra = {}
    try {
      const ctx = { win: baseWin, coord, scale }
      if (s.window !== undefined && s.window !== null) ctx.win = await findWindow(st, s.window)

      if (a === 'move') {
        const p = resolvePointFrom(s, POINT_KEYS, ctx.win, coord, scale) || { x: 0, y: 0 }
        await cursorMovePhysical(st, p)
        r = { ok: true }
        extra.at = [p.x, p.y]
      } else if (a === 'click' || a === 'dblclick' || a === 'rightclick') {
        const button = a === 'rightclick' ? 3 : num(s.button, 1)
        const count = a === 'dblclick' ? 2 : num(s.count, 1)
        const p = resolvePointFrom(s, POINT_KEYS, ctx.win, coord, scale)
        if (p) {
          await cursorMovePhysical(st, p)
          extra.at = [p.x, p.y]
        }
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
        const keys = Array.isArray(s.keys) ? s.keys : String(s.keys ?? s.key ?? '').split(/\s+/).filter(Boolean)
        await wtypeKeys(st, keys)
        r = { ok: true }
      } else if (a === 'drag') {
        const button = num(s.button, 1)
        const from = resolvePointFrom(s, FROM_KEYS, ctx.win, coord, scale) || { x: 0, y: 0 }
        const to = resolvePointFrom(s, TO_KEYS, ctx.win, coord, scale) || { x: 0, y: 0 }
        await cursorMovePhysical(st, from)
        await buttonDown(st, button)
        try {
          const N = 5
          for (let i = 1; i <= N; i++) {
            await sleep(25)
            const p = { x: Math.round(from.x + (to.x - from.x) * i / N), y: Math.round(from.y + (to.y - from.y) * i / N) }
            await cursorMovePhysical(st, p)
          }
        } finally {
          await sleep(30)
          await buttonUp(st, button)
        }
        r = { ok: true }
        extra.at = [from.x, from.y]; extra.to = [to.x, to.y]
      } else if (a === 'scroll') {
        const b = s.direction === 'up' ? 4 : 5
        const n = num(s.amount, 3)
        const p = resolvePointFrom(s, POINT_KEYS, ctx.win, coord, scale)
        if (p) { await cursorMovePhysical(st, p); extra.at = [p.x, p.y] }
        for (let i = 0; i < n; i++) {
          await buttonDown(st, b)
          await buttonUp(st, b)
          if (i + 1 < n) await sleep(num(s.delay, 40))
        }
        r = { ok: true }
      } else if (a === 'sleep') {
        await sleep(num(s.ms, 300)); r = { ok: true }
      } else if (a === 'focus' || a === 'windowclose') {
        let wid = s.windowId ?? s.id
        if (wid === undefined && ctx.win) wid = ctx.win.id
        if (wid === undefined && s.window !== undefined) wid = (await findWindow(st, s.window)).id
        if (wid === undefined) throw new Error(a + ' needs windowId/window')
        const target = await findWindow(st, { id: wid })
        if (a === 'focus') await swayFocusId(st, target.id)
        else await swayKillId(st, target.id)
        r = { ok: true }
      } else if (a === 'paste') {
        const pr = await pasteText(st, String(s.text ?? ''), { enter: !!s.enter, delay: num(s.delay, 50) })
        if (!pr.ok) throw new Error('paste failed: ' + (pr.error || pr.stderr || ''))
        r = { ok: true }
      } else {
        throw new Error('unknown action: ' + a)
      }
    } catch (e) {
      r = { ok: false, error: String(e && e.message ? e.message : e).slice(0, 300) }
    }

    if (!r.ok) {
      done.push({ action: a, ok: false, ...extra, error: String(r.error || '').trim().slice(0, 300) })
      break
    }
    if (s.waitFor) {
      const wr = await waitCondition(st, s.waitFor)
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
    try { await rootScreenshot(st, path.join(traceDir, 'after.png')) } catch { /* display may be down */ }
    fs.writeFileSync(path.join(traceDir, 'steps.json'), JSON.stringify({
      startedAt, finishedAt: new Date().toISOString(),
      backend: 'wayland', display: st.waylandDisplay, coord,
      window: baseWin ? { id: baseWin.id, title: baseWin.title } : null,
      steps, results: done,
    }, null, 2))
  }
  console.log(JSON.stringify({ backend: 'wayland', display: st.waylandDisplay, steps: done, ...(traceDir ? { trace: traceDir } : {}) }, null, 2))
}

async function wlCopySet(st, text) {
  requireTool('wl-copy', 'e.g. sudo dnf install wl-clipboard')
  return new Promise((resolve, reject) => {
    const p = spawn('wl-copy', [], { env: sessionEnv(st), stdio: ['pipe', 'ignore', 'ignore'], detached: true })
    let settled = false
    const finish = (fn, v) => { if (!settled) { settled = true; fn(v) } }
    p.on('error', reject)
    p.on('exit', code => { if (code) finish(reject, new Error('wl-copy failed: exit ' + code)) })
    p.stdin.end(text)
    p.unref()
    setTimeout(() => finish(resolve), 250)
  })
}
async function pasteText(st, text, opts = {}) {
  await wlCopySet(st, text)
  await sleep(num(opts.delay, 80))
  let r = await run('wtype', wtypeKeyArgs(['ctrl+v']), sessionEnv(st), { timeout: 20000 })
  if (r.ok && opts.enter) r = await run('wtype', wtypeKeyArgs(['Return']), sessionEnv(st), { timeout: 20000 })
  return r
}
async function cmdPaste(args) {
  const st = await requireLiveSession()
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
    const w = await findWindow(st, windowSel)
    await swayFocusId(st, w.id)
    await sleep(120)
  }
  const r = await pasteText(st, text, { enter, delay: num(delay, 80) })
  if (!r.ok) throw new Error('paste failed: ' + (r.error || r.stderr || ''))
  console.log(JSON.stringify({ ok: true, chars: [...text].length, display: st.waylandDisplay, backend: 'wayland', enter }))
}

async function cmdWindow(args) {
  const st = await requireLiveSession()
  const sel = flagValue(args, '--window')
  if (!sel) throw new Error('usage: vdesk window --window <sel> [--move x,y] [--resize w,h] [--maximize] [--activate]')
  const w = await findWindow(st, sel)
  const scale = getScale(st)
  const id = w.id
  if (hasFlag(args, '--activate')) await swayFocusId(st, id)
  const mv = flagValue(args, '--move')
  if (mv) {
    const [x, y] = String(mv).split(',').map(Number)
    if (![x, y].every(Number.isFinite)) throw new Error('--move must be x,y')
    await swayCmd(st, '[con_id=' + id + '] floating enable')
    const lx = round(x / scale), ly = round(y / scale)
    try {
      await swayCmd(st, '[con_id=' + id + '] move position ' + lx + ' ' + ly)
    } catch (e) {
      await swayCmd(st, '[con_id=' + id + '] move absolute position ' + lx + ' ' + ly)
    }
  }
  const rs = flagValue(args, '--resize')
  if (rs) {
    const [ww, hh] = String(rs).split(',').map(Number)
    if (![ww, hh].every(Number.isFinite)) throw new Error('--resize must be w,h')
    await swayCmd(st, '[con_id=' + id + '] floating enable')
    await swayCmd(st, '[con_id=' + id + '] resize set ' + round(ww / scale) + ' ' + round(hh / scale))
  }
  if (hasFlag(args, '--maximize')) {
    try { await swayCmd(st, '[con_id=' + id + '] fullscreen disable') } catch { /* not fullscreen */ }
    await swayCmd(st, '[con_id=' + id + '] floating enable')
    const out = await currentSize(st)
    if (!out) throw new Error('Wayland output is not available')
    await swayCmd(st, '[con_id=' + id + '] resize set ' + round(out.w / scale) + ' ' + round(out.h / scale))
    await swayCmd(st, '[con_id=' + id + '] move position 0 0')
  }
  await sleep(250)
  const list = await listWindows(st)
  const after = list.find(x => sameWindow(x.id, id))
  console.log(JSON.stringify({ ok: true, id, backend: 'wayland', geometry: after ? { x: after.x, y: after.y, w: after.w, h: after.h } : null }, null, 2))
}

function logicalRectOf(rect, scale) {
  const s = Number(scale) > 0 ? Number(scale) : 1
  return { x: Math.round(rect.x / s), y: Math.round(rect.y / s), w: Math.max(1, Math.round(rect.w / s)), h: Math.max(1, Math.round(rect.h / s)) }
}
function scaledNode(node, scale) {
  const s = Number(scale) > 0 ? Number(scale) : 1
  if (!node || !Array.isArray(node.extents)) return node
  return { ...node, extents: node.extents.map(v => Math.round(v * s)) }
}
async function atspiContexts(st, windowSel) {
  const scale = getScale(st)
  if (windowSel !== undefined && windowSel !== null) {
    const w = await findWindow(st, windowSel)
    return [{ rect: logicalRectOf(w, scale), title: w.title, window: w }]
  }
  const wins = await listWindows(st)
  return wins.filter(w => w.title).map(w => ({ rect: logicalRectOf(w, scale), title: w.title, window: w }))
}
async function runAtspi(st, helperArgs) {
  const r = await run('python3', [ATSPI_HELPER, ...helperArgs], sessionEnv(st), { timeout: 60000 })
  if (!r.ok) {
    const msg = (r.stderr || r.error || r.stdout || '').trim()
    throw new Error('atspi helper failed: ' + msg.slice(0, 500))
  }
  try { return JSON.parse(r.stdout) } catch { throw new Error('atspi helper returned invalid JSON: ' + r.stdout.slice(0, 300)) }
}
async function atspiClickNode(st, node) {
  if (node.actions && node.actions.length > 0) {
    let idx = node.actions.findIndex(x => /click|press|activate|toggle|点击|按下|激活|切换|选择/i.test(x))
    if (idx < 0) idx = 0
    const r = await runAtspi(st, ['doaction', '--bus', node.bus, '--path', node.path, '--index', String(idx)])
    if (r.ok) return { method: 'atspi-action', action: node.actions[idx] }
  }
  const cx = round(node.extents[0] + node.extents[2] / 2), cy = round(node.extents[1] + node.extents[3] / 2)
  await cursorMovePhysical(st, { x: cx, y: cy })
  await buttonClick(st, 1)
  return { method: 'pointer', at: [cx, cy] }
}
async function cmdTree(args) {
  const st = await requireLiveSession()
  const windowSel = flagValue(args, '--window')
  const maxDepth = flagValue(args, '--max-depth')
  const maxNodes = flagValue(args, '--max-nodes')
  const contexts = await atspiContexts(st, windowSel)
  if (contexts.length === 0) {
    console.log(JSON.stringify({ ok: true, nodes: [], visited: 0, truncated: false, limitReached: false, reason: 'no windows on display' }, null, 2))
    return
  }
  const scale = getScale(st)
  const nodes = []
  let visited = 0, truncated = false, limitReached = false, firstError = null, okCount = 0
  for (const ctx of contexts) {
    try {
      const out = await runAtspi(st, ['tree', '--rect', ctx.rect.x + ',' + ctx.rect.y + ',' + ctx.rect.w + ',' + ctx.rect.h,
        '--title', ctx.title, '--rect-relative',
        ...(maxDepth ? ['--max-depth', String(maxDepth)] : []),
        ...(maxNodes ? ['--max-nodes', String(maxNodes)] : []),
        ...(hasFlag(args, '--actions') ? ['--actions'] : []),
      ])
      if (out.ok) {
        okCount++
        for (const n of out.nodes || []) nodes.push(scaledNode(n, scale))
        visited += out.visited || 0
        truncated = truncated || !!out.truncated
        limitReached = limitReached || !!out.limitReached
      } else if (!firstError) firstError = out.error || 'atspi helper failed'
    } catch (e) { if (!firstError) firstError = String(e.message || e) }
  }
  if (okCount === 0 && firstError) {
    console.log(JSON.stringify({ ok: false, error: firstError }, null, 2))
    return
  }
  console.log(JSON.stringify({ ok: true, nodes, visited, truncated, limitReached, ...(firstError ? { errors: [firstError] } : {}) }, null, 2))
}
async function cmdFind(args) {
  const st = await requireLiveSession()
  const windowSel = flagValue(args, '--window')
  const text = flagValue(args, '--text')
  const role = flagValue(args, '--role')
  const limit = flagValue(args, '--limit')
  const contexts = await atspiContexts(st, windowSel)
  if (contexts.length === 0) {
    console.log(JSON.stringify({ ok: true, matches: [], visited: 0, truncated: false, limitReached: false, reason: 'no windows on display' }, null, 2))
    return
  }
  const scale = getScale(st)
  const matches = []
  let visited = 0, truncated = false, limitReached = false, firstError = null, okCount = 0
  for (const ctx of contexts) {
    try {
      const out = await runAtspi(st, ['find', '--rect', ctx.rect.x + ',' + ctx.rect.y + ',' + ctx.rect.w + ',' + ctx.rect.h,
        '--title', ctx.title, '--rect-relative',
        ...(text ? ['--text', text] : []),
        ...(role ? ['--role', role] : []),
        ...(limit ? ['--limit', String(limit)] : []),
        ...(hasFlag(args, '--actions') ? ['--actions'] : []),
      ])
      if (out.ok) {
        okCount++
        for (const n of out.matches || []) matches.push(scaledNode(n, scale))
        visited += out.visited || 0
        truncated = truncated || !!out.truncated
        limitReached = limitReached || !!out.limitReached
      } else if (!firstError) firstError = out.error || 'atspi helper failed'
    } catch (e) { if (!firstError) firstError = String(e.message || e) }
  }
  if (okCount === 0 && firstError) {
    console.log(JSON.stringify({ ok: false, error: firstError }, null, 2))
    return
  }
  console.log(JSON.stringify({ ok: true, matches, visited, truncated, limitReached, ...(firstError ? { errors: [firstError] } : {}) }, null, 2))
}
async function ocrShot(st, opts) {
  const res = await runHost('tesseract', ['--version'], { timeout: 5000 })
  if (!res.ok) throw new Error('tesseract is not installed (OCR unavailable)')
  const out = path.join(os.tmpdir(), 'vdesk-ocr-' + process.pid + '-' + Date.now() + '.png')
  const meta = await captureShot(st, { windowSel: opts.windowSel, crop: opts.crop, out })
  const big = out + '.2x.png'
  const conv = await runHost('convert', [out, '-resize', '200%', big], { timeout: 30000 })
  if (!conv.ok) { fs.rmSync(out, { force: true }); throw new Error('ocr resize failed: ' + (conv.stderr || conv.error).slice(0, 200)) }
  const r = await runHost('tesseract', [big, 'stdout', '-l', opts.lang || 'chi_sim+eng', '--psm', String(opts.psm || 11), 'tsv'], { timeout: 120000 })
  fs.rmSync(out, { force: true }); fs.rmSync(big, { force: true })
  if (!r.ok) throw new Error('tesseract failed: ' + (r.stderr || r.error).slice(0, 300))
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
  const st = await requireLiveSession()
  const windowSel = flagValue(args, '--window')
  const text = flagValue(args, '--text')
  const cropArg = flagValue(args, '--crop')
  const lang = flagValue(args, '--lang')
  const { meta, words } = await ocrShot(st, { windowSel, crop: cropArg ? parseCrop(cropArg) : null, lang })
  const matches = text ? words.filter(w => w.text.includes(text)) : words
  console.log(JSON.stringify({ ok: true, meta, text: words.map(w => w.text).join(' '), words: matches }, null, 2))
}
async function cmdClickText(args) {
  const st = await requireLiveSession()
  const windowSel = flagValue(args, '--window')
  const text = flagValue(args, '--text')
  const role = flagValue(args, '--role')
  const noOcr = hasFlag(args, '--no-ocr')
  const enter = hasFlag(args, '--enter')
  if (!text) throw new Error('usage: vdesk click-text --text <text> [--window sel] [--role role] [--no-ocr] [--enter]')
  let match = null
  try {
    const contexts = await atspiContexts(st, windowSel)
    const scale = getScale(st)
    for (const ctx of contexts) {
      const out = await runAtspi(st, ['find', '--rect', ctx.rect.x + ',' + ctx.rect.y + ',' + ctx.rect.w + ',' + ctx.rect.h,
        '--title', ctx.title, '--rect-relative', '--text', text, ...(role ? ['--role', role] : []), '--limit', '5', '--actions'])
      if (out.ok && out.matches && out.matches.length > 0) { match = scaledNode(out.matches[0], scale); break }
    }
  } catch { /* keep going to OCR */ }
  if (match) {
    const click = await atspiClickNode(st, match)
    if (enter) await wtypeKeys(st, 'Return')
    console.log(JSON.stringify({ ok: true, method: click.method, ...click, node: { role: match.role, name: match.name, extents: match.extents }, text: match.name }, null, 2))
    return
  }
  if (!noOcr) {
    try {
      const { meta, words } = await ocrShot(st, { windowSel, lang: undefined })
      const hit = words.find(w => w.text.includes(text))
      if (hit) {
        await cursorMovePhysical(st, { x: hit.center[0], y: hit.center[1] })
        await buttonClick(st, 1)
        if (enter) await wtypeKeys(st, 'Return')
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
  console.log([
    'vdesk (wayland backend) — headless wlroots virtual desktop via Sway',
    '',
    '  vdesk start [WxH] [--dpi N] [--vnc]   start headless Sway + private D-Bus (idempotent)',
    '  vdesk status                         JSON status (size, dpi, scale, sway/vnc, atspi)',
    '  vdesk stop                           stop the virtual session and its apps',
    '  vdesk launch [--cwd DIR] [--env K=V]... [--isolate-session] [--no-verify] [--verify-ms N] -- <argv...>  launch an app (always session-isolated)',
    '  vdesk windows                        list windows (JSON: id/pid/title/x/y/w/h/overrideRedirect)',
    '  vdesk shot [--window sel] [--crop x,y,w,h] [--out file] [--json]',
    '  vdesk act [--trace|--no-trace] <json steps or {steps,window,coord,trace}>',
    '  vdesk wait <json condition>          wait for window/windowGone/titleChange/pixelChange',
    '  vdesk diff --before A.png --after B.png [--threshold 0.02]',
    '  vdesk paste --text <text> [--window sel] [--enter] [--delay ms]',
    '  vdesk window --window sel [--move x,y] [--resize w,h] [--maximize] [--activate]',
    '  vdesk tree [--window sel] [--max-depth N] [--max-nodes N] [--actions]',
    '  vdesk find [--text text] [--role role] [--window sel] [--limit N] [--actions]',
    '  vdesk click-text --text <text> [--window sel] [--role role] [--enter] [--no-ocr]',
    '  vdesk ocr [--window sel] [--crop x,y,w,h] [--text filter] [--lang chi_sim+eng]',
    '  vdesk preview [--stop]               start/stop view-only wayvnc on 127.0.0.1:' + VNC_PORT,
    '  vdesk view                           open vncviewer on the human display',
    '',
    '  window selector: id (numeric or 0x...) | title regex | pid:1234 | focused | {"title":"...","pid":N,"id":"..."}',
    '  act step coords: x,y (root / coord mode) | wx,wy (window client px) | cx,cy (0..1 of window) | drag from*/to*',
    '  act coord mode : root | window | logical (x dpi/96 scale)',
    '',
    '  Environment: VDESK_BACKEND=wayland|x11|auto, VDESK_STATE_DIR, VDESK_VNC_PORT,',
    '  VDESK_HUMAN_DISPLAY, VDESK_CLI.',
    '  Requires: sway, swaymsg, dbus-daemon; grim for shots; wtype for type/key;',
    '  ImageMagick for crop/diff/ocr; wl-clipboard for paste; tesseract for ocr;',
    '  python3-dbus + at-spi2-core for tree/find (optional, OCR fallback for click-text);',
    '  wayvnc for preview; vncviewer (and XWayland) for view.',
  ].join('\n'))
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

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) await runWaylandCli(process.argv.slice(2))
