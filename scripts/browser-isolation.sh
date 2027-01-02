#!/usr/bin/env bash
# dsh-vdesk 浏览器隔离回归：
#  - Chromium 系浏览器经 vdesk_launch 启动时，自动注入按 display+浏览器 隔离的 --user-data-dir
#  - 该窗口落在虚拟显示上，stop 只清 :99 的进程，不波及人类 :0 上已有的浏览器
#  - windowclose 后同 profile 重启：会回收无窗口残留实例并重新出窗口
# Usage: browser-isolation.sh
set -uo pipefail
export VDESK_BACKEND=x11  # X11-specific regression; force x11 even on a Wayland host
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI="$PROJECT_DIR/bin/vdesk.mjs"
VD="${VDESK_DISPLAY:-:99}"
STATE_DIR="${VDESK_STATE_DIR:-/tmp/dsh-vdesk}"
pass=0; fail=0
ok()  { echo "  [PASS] $*"; pass=$((pass+1)); }
bad() { echo "  [FAIL] $*"; fail=$((fail+1)); }

BROWSER=""
for b in microsoft-edge google-chrome google-chrome-stable chromium chromium-browser brave-browser vivaldi-stable opera; do
  command -v "$b" >/dev/null 2>&1 && { BROWSER="$b"; break; }
done
if [ -z "$BROWSER" ]; then echo "skip: 机器上没有 Chromium 系浏览器"; exit 0; fi
echo "browser under test: $BROWSER"

node "$CLI" start 1920x1080 >/dev/null 2>&1

# 测试前已在运行的浏览器「主进程」（人类主窗口等），测试全程必须存活。
# 只取主进程：排除 Chromium 子进程（--type=...）与 crashpad —— 它们是短命的，会自行退出，不能当断言对象。
MAIN_PIDS=$(ps -eo pid,args | awk -v prof="$STATE_DIR/browser-profiles/" '
  index($0, prof) { next }
  /--type=/ || /crashpad_handler/ { next }
  { cmd=$0; sub(/^ *[0-9]+ +/,"",cmd); split(cmd,a," "); b=a[1]; sub(/^.*\//,"",b);
    if (b ~ /^(microsoft-edge|msedge|google-chrome|chromium|brave|vivaldi|opera|yandex-browser)(-|$)/) print $1 }' | tr '\n' ' ')
echo "pre-existing browser pids: [$MAIN_PIDS]"
[ -n "$MAIN_PIDS" ] && ok "found pre-existing browser processes to protect" || echo "  (none running — protection check will be vacuous)"

win_for_pid() { node "$CLI" windows 2>/dev/null | grep -q "\"pid\": $1"; }
wait_window() { # pid timeout_s
  local pid=$1 t=${2:-25} i=0
  while [ $i -lt $((t * 2)) ]; do win_for_pid "$pid" && return 0; sleep 0.5; i=$((i+1)); done
  return 1
}

echo "== 1. 默认启动（不给 --user-data-dir）"
L=$(node "$CLI" launch -- "$BROWSER" --no-first-run --no-default-browser-check --disable-gpu --window-size=900,700 about:blank 2>&1)
echo "  $L"
P1=$(echo "$L" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).pid)}catch(e){console.log("")}})')
PROF1=$(echo "$L" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).profile||"")}catch(e){console.log("")}})')
[ -n "$PROF1" ] && ok "profile injected: $PROF1" || bad "no profile injected"
case "$PROF1" in "$STATE_DIR/browser-profiles/"*) ok "profile under state dir" ;; *) bad "profile not under state dir: $PROF1" ;; esac
[ -n "$P1" ] && wait_window "$P1" 25 && ok "browser window on $VD (pid $P1)" || bad "no window on $VD for pid [$P1]"
echo "  SingletonLock -> $(readlink "$PROF1/SingletonLock" 2>/dev/null)"
alive=1; for p in $MAIN_PIDS; do ps -p "$p" >/dev/null 2>&1 || { alive=0; echo "  lost pid $p"; }; done
[ $alive -eq 1 ] && ok "pre-existing browsers alive after launch" || bad "pre-existing browser died on launch"

echo "== 2. windowclose 后同 profile 重启"
WID=$(node "$CLI" windows 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const l=JSON.parse(s);const w=l.find(x=>x.pid==Number(process.argv[1]));console.log(w?w.id:"")}catch(e){console.log("")}})' "$P1")
if [ -n "$WID" ]; then
  node "$CLI" act "[{\"action\":\"windowclose\",\"windowId\":\"$WID\"}]" >/dev/null 2>&1 || true
  sleep 1.5
  [ "$(node "$CLI" windows 2>/dev/null | grep -c "\"pid\": $P1")" = "0" ] && ok "window closed" || bad "window still listed"
fi
L2=$(node "$CLI" launch -- "$BROWSER" --no-first-run --no-default-browser-check --disable-gpu about:blank 2>&1)
P2=$(echo "$L2" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).pid)}catch(e){console.log("")}})')
[ -n "$P2" ] && wait_window "$P2" 25 && ok "relaunch produced a window again (pid $P2)" || bad "relaunch produced no window (pid $P2) — windowless instance not recycled?"

echo "== 3. stop 不波及人类浏览器（并清掉 :99 的浏览器）"
node "$CLI" stop >/dev/null 2>&1
sleep 1.5
alive=1; for p in $MAIN_PIDS; do ps -p "$p" >/dev/null 2>&1 || { alive=0; echo "  lost pid $p"; }; done
[ $alive -eq 1 ] && ok "pre-existing browsers alive after stop" || bad "pre-existing browser died on stop"
LEFTOVER=$(ps -eo args | grep -F "$STATE_DIR/browser-profiles/" | grep -c -v grep || true)
[ "${LEFTOVER:-0}" -eq 0 ] && ok "no test-profile browser processes left after stop" || bad "$LEFTOVER test-profile browser processes still alive"

node "$CLI" start 1920x1080 --vnc >/dev/null 2>&1
node "$CLI" status | grep -q '"alive": true' && ok "vdesk restarted" || bad "vdesk restart failed"

echo "== RESULT: PASS=$pass FAIL=$fail"
[ $fail -eq 0 ]
