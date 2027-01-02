#!/usr/bin/env bash
# dsh-vdesk selftest — launch-failure path → start → launch xterm → windows → shot → act → verify → cleanup → (optionally) stop.
# Usage: selftest.sh [--stop]
set -uo pipefail
export VDESK_BACKEND=x11  # X11-specific regression; force x11 even on a Wayland host
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI="$PROJECT_DIR/bin/vdesk.mjs"
VD="${VDESK_DISPLAY:-:99}"
OUT_DIR="${VDESK_STATE_DIR:-/tmp/dsh-vdesk}/selftest"
STOP_AFTER=0; [ "${1:-}" = "--stop" ] && STOP_AFTER=1
mkdir -p "$OUT_DIR"
pass=0; fail=0
ok()   { echo "  [PASS] $*"; pass=$((pass+1)); }
bad()  { echo "  [FAIL] $*"; fail=$((fail+1)); }
check(){ if eval "$1"; then ok "$2"; else bad "$2"; fi; }

echo "== 0. 失败路径：launch 不存在的程序"
ERR=$(node "$CLI" launch -- /nonexistent/vdesk-no-such-prog 2>&1); rc=$?
[ $rc -ne 0 ] && ok "launch nonexistent exits non-zero (rc=$rc)" || bad "launch nonexistent returned rc=0"
echo "$ERR" | grep -q 'vdesk error' && ok "clean 'vdesk error' message" || bad "no clean error message: $ERR"
echo "$ERR" | grep -qi 'Unhandled' && bad "unhandled error event leaked to stderr" || ok "no unhandled error stack"

echo "== 1. start"
node "$CLI" start 1920x1080 >/dev/null 2>&1; st=$?
[ $st -eq 0 ] && ok "vdesk start exit 0" || bad "vdesk start exit $st"
node "$CLI" status | grep -q '"alive": true' && ok "alive=true" || bad "status not alive"

echo "== 2. launch xterm on $VD"
L=$(node "$CLI" launch -- xterm -T dsh-vdesk-selftest -geometry 80x24+40+40 2>/dev/null)
LPID=$(node -e 'try{console.log(JSON.parse(process.argv[1]).pid)}catch(e){}' "$L")
[ -n "$LPID" ] && ok "launched pid=$LPID" || bad "launch returned no pid: $L"
sleep 1.5
WINS=$(node "$CLI" windows 2>/dev/null)
INFO=$(node -e 'const l=JSON.parse(process.argv[1]);const w=l.find(x=>x.pid===Number(process.argv[2]));if(!w)process.exit(1);console.log(`${w.id} ${w.x+Math.floor(w.w/2)} ${w.y+Math.floor(w.h/2)}`)' "$WINS" "$LPID" 2>/dev/null)
WIN_ID=${INFO%% *}; REST=${INFO#* }; CX=${REST%% *}; CY=${REST##* }
[ -n "${WIN_ID:-}" ] && ok "window id=$WIN_ID center=($CX,$CY)" || { bad "window for pid $LPID not found"; echo "$WINS" | head -20; }

echo "== 3. screenshot before"
S1="$OUT_DIR/shot-before.png"; node "$CLI" shot --out "$S1" >/dev/null 2>&1
[ -s "$S1" ] && ok "screenshot $S1 ($(stat -c%s "$S1") bytes)" || bad "screenshot before missing"

echo "== 4. act: click + type + Return"
node "$CLI" act "[{\"action\":\"click\",\"x\":$CX,\"y\":$CY},{\"action\":\"type\",\"text\":\"echo VDESK-SELFTEST\"},{\"action\":\"key\",\"keys\":\"Return\"},{\"action\":\"sleep\",\"ms\":600}]" >/dev/null 2>&1
act_rc=$?; [ $act_rc -eq 0 ] && ok "vdesk act exit 0" || bad "vdesk act exit $act_rc"
sleep 0.5
S2="$OUT_DIR/shot-after.png"; node "$CLI" shot --out "$S2" >/dev/null 2>&1
[ -s "$S2" ] && ok "screenshot after ($(stat -c%s "$S2") bytes)" || bad "screenshot after missing"
# 真实“变了几像素”：difference→threshold→统计非零像素（compare -metric AE 在 IM7 Q16 给的是量化误差和，不是像素数）
DIFF=$(convert "$S1" "$S2" -compose difference -composite -threshold 0 -format '%[fx:round(mean*w*h)]' info: 2>/dev/null)
if [ -n "$DIFF" ] && [ "$DIFF" -gt 0 ] 2>/dev/null; then ok "screenshot changed after input ($DIFF px)"; else bad "screenshot unchanged or diff failed: [$DIFF]"; fi

echo "== 5. 合成输入确实落在虚拟屏 $VD（指针位置断言）"
node "$CLI" act '[{"action":"move","x":800,"y":600}]' >/dev/null 2>&1
P1=$(DISPLAY="$VD" xdotool getmouselocation 2>/dev/null | cut -d' ' -f1-2)
[ "$P1" = "x:800 y:600" ] && ok "$VD pointer at (800,600) after move" || bad "$VD pointer = [$P1], expected x:800 y:600"
node "$CLI" act '[{"action":"move","x":321,"y":123}]' >/dev/null 2>&1
P2=$(DISPLAY="$VD" xdotool getmouselocation 2>/dev/null | cut -d' ' -f1-2)
[ "$P2" = "x:321 y:123" ] && ok "$VD pointer at (321,123) after move" || bad "$VD pointer = [$P2], expected x:321 y:123"
# 人类 :0 的指针不在这里断言：人类自己动鼠标就会让“前后相等”检查假失败，
# 而 :0 不存在时两个空串又相等 → 假通过。隔离性由上面的 :99 断言 + CLI 的 DISPLAY 常量保证。

echo "== 6. cleanup selftest window + process"
if [ -n "${WIN_ID:-}" ]; then node "$CLI" act "[{\"action\":\"windowclose\",\"windowId\":\"$WIN_ID\"}]" >/dev/null 2>&1 || true; fi
sleep 0.4
# windowclose 只销毁窗口：xterm 可能变成无窗口的孤儿进程继续活着，这里按 pid 清干净。
if [ -n "${LPID:-}" ] && ps -p "$LPID" >/dev/null 2>&1; then
  kill "$LPID" 2>/dev/null || true; sleep 0.3
  ps -p "$LPID" >/dev/null 2>&1 && kill -9 "$LPID" 2>/dev/null || true
  sleep 0.2
fi
if [ -n "${LPID:-}" ] && ps -p "$LPID" >/dev/null 2>&1; then bad "selftest xterm pid $LPID still alive"; else ok "selftest xterm cleaned up"; fi

if [ $STOP_AFTER -eq 1 ]; then node "$CLI" stop >/dev/null 2>&1; echo "  (vdesk stopped)"; fi

echo "== RESULT: PASS=$pass FAIL=$fail"
[ $fail -eq 0 ]
