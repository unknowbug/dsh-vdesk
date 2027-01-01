#!/usr/bin/env bash
# dsh-vdesk 安全回归：stop 只能清理「身份匹配」的进程，不能误杀命令行里碰巧带关键字的无关进程。
# 会执行一次 stop → 再 start --vnc 恢复运行状态；有其他会话正在用 :99 时请慎跑。
# Usage: regression.sh
set -uo pipefail
export VDESK_BACKEND=x11  # X11-specific regression; force x11 even on a Wayland host
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI="$PROJECT_DIR/bin/vdesk.mjs"
VD="${VDESK_DISPLAY:-:99}"
STATE_DIR="${VDESK_STATE_DIR:-/tmp/dsh-vdesk}"
pass=0; fail=0
ok()  { echo "  [PASS] $*"; pass=$((pass+1)); }
bad() { echo "  [FAIL] $*"; fail=$((fail+1)); }

echo "== 1. 起两个诱饵进程（argv 里带 'Xvfb :99' / 'x11vnc -display :99'，但进程名不是它们）"
python3 -c 'import time;time.sleep(60)' Xvfb "$VD" >/dev/null 2>&1 & D1=$!
python3 -c 'import time;time.sleep(60)' x11vnc -display "$VD" >/dev/null 2>&1 & D2=$!
sleep 0.3
ps -p "$D1" >/dev/null 2>&1 && ok "decoy1 alive ($D1)" || bad "decoy1 failed to start"
ps -p "$D2" >/dev/null 2>&1 && ok "decoy2 alive ($D2)" || bad "decoy2 failed to start"

echo "== 2. vdesk stop"
node "$CLI" stop >/dev/null 2>&1; rc=$?
[ $rc -eq 0 ] && ok "stop exit 0" || bad "stop exit $rc"
sleep 0.5
ps -p "$D1" >/dev/null 2>&1 && ok "decoy1 survived stop" || bad "decoy1 was killed by stop (false-kill regression)"
ps -p "$D2" >/dev/null 2>&1 && ok "decoy2 survived stop" || bad "decoy2 was killed by stop (false-kill regression)"

echo "== 3. 真目标已清干净"
LEFT=$(node -e '
const fs = require("fs");
const VD = process.argv[1];
let n = 0;
for (const pid of fs.readdirSync("/proc")) {
  if (!/^\d+$/.test(pid)) continue;
  try {
    const argv = fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\0").filter(Boolean);
    const name = argv[0] ? argv[0].split("/").pop() : "";
    if (name === "Xvfb" && argv.includes(VD)) n++;
    else if (name === "x11vnc" && argv.includes(VD)) n++;
    else if (name === "openbox" && fs.readFileSync("/proc/" + pid + "/environ", "utf8").split("\0").includes("DISPLAY=" + VD)) n++;
  } catch {}
}
console.log(n);
' "$VD")
[ "${LEFT:-1}" -eq 0 ] && ok "no Xvfb/openbox/x11vnc left for $VD" || bad "$LEFT leftover display processes"
[ -f "$STATE_DIR/state.json" ] && bad "state.json not removed" || ok "state.json removed"
node "$CLI" status | grep -q '"alive": false' && ok "status alive=false" || bad "status still reports alive"

echo "== 4. 恢复运行状态（start --vnc）"
node "$CLI" start 1920x1080 --vnc >/dev/null 2>&1; rc=$?
[ $rc -eq 0 ] && ok "restart exit 0" || bad "restart exit $rc"
node "$CLI" status | grep -q '"alive": true' && ok "alive=true after restart" || bad "not alive after restart"
node "$CLI" status | grep -q '"vnc": "127.0.0.1:' && ok "vnc back up" || bad "vnc not back"

kill "$D1" "$D2" 2>/dev/null || true
echo "== RESULT: PASS=$pass FAIL=$fail"
[ $fail -eq 0 ]
