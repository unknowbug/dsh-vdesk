#!/usr/bin/env bash
# dsh-vdesk DDE 会话耦合应用（dde-file-manager）隔离回归：
#   A. 自动隔离：vdesk launch dde-file-manager → 改写 /usr/libexec + 专用 session bus/runtime
#      → :99 出现该 pid 的窗口，:0 窗口集合无新增
#   B. 泄漏检测：强制人机会话环境（共享 session bus）→ fail-loud（rc!=0，escaped:true），
#      随后关掉这次弹到 :0 的窗口
#   C. vdesk stop → 专用 dbus-daemon 被清、runtime 目录被清
# 没有 dde-file-manager 的机器自动跳过。
set -uo pipefail
export VDESK_BACKEND=x11  # X11-specific regression; force x11 even on a Wayland host
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI="$PROJECT_DIR/bin/vdesk.mjs"
VD="${VDESK_DISPLAY:-:99}"
HUMAN="${VDESK_HUMAN_DISPLAY:-:0}"
STATE_DIR="${VDESK_STATE_DIR:-/tmp/dsh-vdesk}"
pass=0; fail=0
ok()  { echo "  [PASS] $*"; pass=$((pass+1)); }
bad() { echo "  [FAIL] $*"; fail=$((fail+1)); }

command -v jq >/dev/null || { echo "skip: jq not installed"; exit 0; }
command -v dde-file-manager >/dev/null || { echo "skip: dde-file-manager not installed"; exit 0; }
[ -x /usr/libexec/dde-file-manager ] || { echo "skip: /usr/libexec/dde-file-manager missing"; exit 0; }
command -v wmctrl >/dev/null || { echo "skip: wmctrl missing"; exit 0; }

human_ids() { DISPLAY="$HUMAN" wmctrl -l 2>/dev/null | awk '{print $1}' | sort | tr '\n' ' '; }
close_human() { DISPLAY="$HUMAN" wmctrl -i -c "$1" 2>/dev/null || true; }

WAS_ALIVE=$(node "$CLI" status 2>/dev/null | jq -r .alive)
node "$CLI" start 1920x1080 >/dev/null 2>&1

ISOLATED_PIDS=""
cleanup() {
  for p in $ISOLATED_PIDS; do kill "$p" 2>/dev/null || true; done
}
trap cleanup EXIT

echo "== A. 自动隔离启动 dde-file-manager"
BEFORE0=$(human_ids)
echo "  :0 window ids before: [$BEFORE0]"
OUT=$(node "$CLI" launch -- dde-file-manager "$HOME/Downloads" 2>/tmp/vdesk-dde-launch-$$.err); rc=$?
echo "  launch rc=$rc: $(echo "$OUT" | head -c 400)"
[ $rc -eq 0 ] && ok "launch exit 0" || bad "launch exit $rc: $(cat /tmp/vdesk-dde-launch-$$.err 2>/dev/null)"
PID=$(echo "$OUT" | jq -r .pid)
ISOLATED_PIDS="$PID"
[ "$(echo "$OUT" | jq -r .isolated)" = "true" ] && ok "isolated=true" || bad "isolated != true"
[ "$(echo "$OUT" | jq -r '.argv[0]')" = "/usr/libexec/dde-file-manager" ] && ok "argv[0] rewritten to libexec" || bad "argv[0] = $(echo "$OUT" | jq -r '.argv[0]')"
BUS_ADDR=$(echo "$OUT" | jq -r '.session.address')
[ -n "$BUS_ADDR" ] && [ "$BUS_ADDR" != "null" ] && ok "private session bus: $BUS_ADDR" || bad "no session bus address in result"
[ "$(echo "$OUT" | jq -r '.verify.windowOnVirtual // empty')" != "" ] && ok "window observed on :99 ($(echo "$OUT" | jq -r '.verify.windowOnVirtual'))" || bad "no window on :99 within verify window"
[ "$(echo "$OUT" | jq -r '.verify.escaped')" = "false" ] && ok "verify.escaped=false" || bad "verify.escaped reported: $(echo "$OUT" | jq -c .verify)"
if [ "$(echo "$OUT" | jq -r '.verify.windowOnVirtual // empty')" != "" ]; then
  ok "window observed on :99 during verify ($(echo "$OUT" | jq -r '.verify.windowOnVirtual'))"
else
  # verify 超时不代表失败（冷启动可能慢于 verifyMs）：继续等一小会
  FOUND=0
  for i in $(seq 1 75); do
    if node "$CLI" windows | jq -e --argjson p "$PID" '.[]|select(.pid==$p)' >/dev/null 2>&1; then FOUND=1; break; fi
    sleep 0.2
  done
  [ $FOUND -eq 1 ] && ok "window appeared on :99 after the verify window (pid $PID)" || bad "no window for pid $PID on :99 within 15s"
fi
[ "$(echo "$OUT" | jq -r .pid)" = "$PID" ] && node "$CLI" windows | jq -e --argjson p "$PID" '.[]|select(.pid==$p)' >/dev/null && ok "window belongs to launched pid $PID" || bad "window pid mismatch"
AFTER0=$(human_ids)
[ "$AFTER0" = "$BEFORE0" ] && ok ":0 window set unchanged" || bad ":0 changed: before=[$BEFORE0] after=[$AFTER0]"
# 确认隔离实例的进程环境里确实是专用 bus / runtime
if [ -r "/proc/$PID/environ" ]; then
  ENVSTR=$(tr '\0' '\n' < "/proc/$PID/environ")
  echo "$ENVSTR" | grep -qx "DBUS_SESSION_BUS_ADDRESS=$BUS_ADDR" && ok "process env DBUS_SESSION_BUS_ADDRESS is the private bus" || bad "process env DBUS address mismatch"
  echo "$ENVSTR" | grep -qx "XDG_RUNTIME_DIR=$STATE_DIR/runtime" && ok "process env XDG_RUNTIME_DIR is private" || bad "process env XDG_RUNTIME_DIR: $(echo "$ENVSTR" | grep '^XDG_RUNTIME_DIR=')"
  echo "$ENVSTR" | grep -qx "DISPLAY=$VD" && ok "process env DISPLAY=$VD" || bad "process env DISPLAY mismatch"
fi

echo "== B. 泄漏检测 fail-loud（强制人机会话环境）"
HUMAN_DBUS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$(id -u)/bus}"
HUMAN_XDG="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
B0=$(human_ids)
# 用一个新建的空目录当参数：若 :0 上已有该实例，转发会为新目录新开一个窗口（同路径已开窗口时只会 raise 旧窗，测不出泄漏）
LEAK_DIR=$(mktemp -d /tmp/vdesk-dde-leak-probe.XXXXXX) || true
OUT2=$(node "$CLI" launch --env "DBUS_SESSION_BUS_ADDRESS=$HUMAN_DBUS" --env "XDG_RUNTIME_DIR=$HUMAN_XDG" -- dde-file-manager "$LEAK_DIR" 2>/tmp/vdesk-dde-leak-$$.err); rc2=$?
echo "  rc=$rc2: $(echo "$OUT2" | head -c 300)"
LEAK_ERR=$(cat /tmp/vdesk-dde-leak-$$.err 2>/dev/null)
if [ $rc2 -ne 0 ] && echo "$OUT2" | jq -e '.verify.escaped == true' >/dev/null 2>&1; then
  ok "shared-session launch fails loud (rc=$rc2, escaped=true)"
  echo "$LEAK_ERR" | grep -q 'window escaped' && ok "stderr explains the escape" || bad "no escape explanation: $LEAK_ERR"
  for id in $(echo "$OUT2" | jq -r '.verify.newHumanWindows[].id' 2>/dev/null); do close_human "$id"; done
  sleep 0.8
  [ "$(human_ids)" = "$B0" ] && ok ":0 restored after closing leaked window" || bad ":0 not restored: [$(human_ids)] vs [$B0]"
elif [ $rc2 -eq 0 ] && echo "$OUT2" | jq -e '.verify.windowOnVirtual != null' >/dev/null 2>&1; then
  echo "  (skip: this session has no :0 single-instance to forward to — launch stayed on :99)"
elif [ $rc2 -eq 0 ]; then
  # verify 窗口内没看到 :0 新增窗口 → 再等一会儿看是不是「泄漏晚于 verifyMs、被漏报」
  sleep 1.5
  B1=$(human_ids)
  if [ "$B1" != "$B0" ]; then
    NEW0=$(node -e 'const before=new Set(process.argv[1].split(/\s+/).filter(Boolean)); const after=process.argv[2].split(/\s+/).filter(Boolean); console.log(after.filter(x=>!before.has(x)).join(" "))' "$B0" "$B1")
    for id in $NEW0; do close_human "$id"; done
    sleep 0.6
    bad "leak happened but detection missed it (rc=0, escaped=false); new :0 windows: $NEW0 (closed)"
  else
    echo "  (skip: no leak observed — no :0 single-instance to forward to, or app still starting)"
  fi
else
  bad "unexpected shared-session result: rc=$rc2 out=$(echo "$OUT2" | head -c 300) err=$LEAK_ERR"
fi
[ -n "${LEAK_DIR:-}" ] && rmdir "$LEAK_DIR" 2>/dev/null || true

echo "== C. 清理与 vdesk stop"
for p in $ISOLATED_PIDS; do kill "$p" 2>/dev/null || true; done
for i in $(seq 1 30); do [ -e "/proc/$PID" ] || break; sleep 0.2; done
if [ -e "/proc/$PID" ]; then kill -9 "$PID" 2>/dev/null || true; sleep 0.5; fi
sleep 0.3
node "$CLI" windows | jq -e --argjson p "$PID" '.[]|select(.pid==$p)' >/dev/null 2>&1 && bad "isolated instance still has a window" || ok "isolated instance window cleaned up"
BUSPID=$(node "$CLI" status 2>/dev/null | jq -r '.sessionBus.pid // empty')
[ -n "$BUSPID" ] && ok "status reports sessionBus pid $BUSPID" || bad "status missing sessionBus"
node "$CLI" stop >/dev/null 2>&1
sleep 0.4
if [ -n "$BUSPID" ] && ps -p "$BUSPID" >/dev/null 2>&1; then bad "private dbus-daemon $BUSPID survived stop"; else ok "private dbus-daemon gone after stop"; fi
[ -d "$STATE_DIR/runtime" ] && bad "runtime dir not removed: $STATE_DIR/runtime" || ok "runtime dir removed"
[ -e "$STATE_DIR/dbus/session.sock" ] && bad "session bus socket left: $STATE_DIR/dbus/session.sock" || ok "session bus socket removed"

echo "== D. 恢复运行状态"
node "$CLI" start 1920x1080 --vnc >/dev/null 2>&1
node "$CLI" status | jq -e '.alive and (.sessionBus != null)' >/dev/null && ok "restarted with session bus" || bad "restart failed"

rm -f /tmp/vdesk-dde-launch-$$.err /tmp/vdesk-dde-leak-$$.err 2>/dev/null
echo "== RESULT: PASS=$pass FAIL=$fail"
[ $fail -eq 0 ]
