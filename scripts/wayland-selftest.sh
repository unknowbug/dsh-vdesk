#!/usr/bin/env bash
# Wayland backend selftest for dsh-vdesk — headless Sway + private D-Bus.
# Requires: node, sway (swaymsg), dbus-daemon, grim, wtype, zenity.
# A Wayland terminal (konsole/foot/kitty/alacritty/wezterm) enables the keyboard check.
# Run: bash scripts/wayland-selftest.sh
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d /tmp/vdesk-wayland-selftest.XXXXXX)"
export VDESK_BACKEND=wayland
export VDESK_STATE_DIR="$TMP/state"
mkdir -p "$TMP/home" "$TMP/config" "$TMP/cache" "$TMP/data" "$TMP/evidence"
export HOME="$TMP/home" XDG_CONFIG_HOME="$TMP/config" XDG_CACHE_HOME="$TMP/cache" XDG_DATA_HOME="$TMP/data"
PASS=0; FAIL=0; SKIP=0
pass(){ PASS=$((PASS+1)); printf 'PASS: %s\n' "$*"; }
fail(){ FAIL=$((FAIL+1)); printf 'FAIL: %s\n' "$*"; }
skip(){ SKIP=$((SKIP+1)); printf 'SKIP: %s\n' "$*"; }
v(){ node "$ROOT/bin/vdesk.mjs" "$@"; }
cleanup(){ v stop >/dev/null 2>&1 || true; rm -rf "$TMP"; }
trap cleanup EXIT
for t in node sway swaymsg dbus-daemon grim wtype zenity; do
  command -v "$t" >/dev/null 2>&1 || { echo "missing required tool: $t" >&2; exit 2; }
done
state_get(){ node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(process.argv[2].split(".").reduce((a,k)=>a[k],s))' "$VDESK_STATE_DIR/wayland-state.json" "$1"; }
act_ok(){ node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.exit(Array.isArray(j.steps)&&j.steps.length>0&&j.steps.every(x=>x.ok)?0:1)}catch(e){process.exit(1)}})'; }
wait_window(){
  local pid="$1" out i
  for i in $(seq 1 60); do
    out=$(v windows 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const w=JSON.parse(s).find(x=>String(x.pid)===process.argv[1]);if(w)console.log(JSON.stringify(w))}catch(e){}})' "$pid")
    if [ -n "$out" ]; then printf '%s' "$out"; return 0; fi
    sleep 0.25
  done
  return 1
}
focused_id(){ v windows 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const w=JSON.parse(s).find(x=>x.focused);if(w)console.log(w.id)}catch(e){}})'; }
check_focus(){ local want="$1" i; for i in $(seq 1 40); do [ "$(focused_id)" = "$want" ] && return 0; sleep 0.2; done; return 1; }
is_listed(){ v windows 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.exit(JSON.parse(s).some(x=>String(x.id)===process.argv[1])?0:1)}catch(e){process.exit(1)}})' "$1"; }

echo "== start =="
OUT=$(v start 1280x720 2>&1); RC=$?
if [ "$RC" -eq 0 ] && printf '%s' "$OUT" | grep -q '^vdesk ready: wayland '; then pass "start headless Sway"; else fail "start headless Sway: $OUT"; exit 1; fi
ST=$(v status 2>/dev/null) || true
if printf '%s' "$ST" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.exit(j.backend==="wayland"&&j.alive===true&&j.size==="1280x720"?0:1)}catch(e){process.exit(1)}})'; then pass "status reports alive wayland 1280x720"; else fail "status mismatch: $ST"; fi

SWPID=$(state_get swayPid)
if tr '\0' '\n' < "/proc/$SWPID/cmdline" 2>/dev/null | grep -qx "$VDESK_STATE_DIR/wayland-sway.conf"; then pass "sway runs the session's dedicated config"; else fail "sway command line does not match this session"; fi
case "$(state_get output)" in HEADLESS-*) pass "sway uses a HEADLESS output";; *) fail "unexpected sway output: $(state_get output)";; esac
if node -e 'const fs=require("fs");const rt="XDG_RUNTIME_DIR="+process.argv[1];let found=false;for(const d of fs.readdirSync("/proc")){if(!/^\d+$/.test(d))continue;try{const env=fs.readFileSync("/proc/"+d+"/environ","utf8").split("\0");if(!env.includes(rt))continue;const a=fs.readFileSync("/proc/"+d+"/cmdline","utf8").split("\0").filter(Boolean);if(a.length&&/(^|\/)Xwayland$/.test(a[0])){found=true;break}}catch{}}process.exit(found?1:0)' "$VDESK_STATE_DIR/wayland-runtime"; then pass "virtual session launched no Xwayland"; else fail "Xwayland process belongs to the virtual session"; fi

printf 'vdesk wayland visible text\n' > "$TMP/big.txt"
echo "== windows, screenshot, focus =="
L1=$(v launch -- zenity --text-info --title=vdesk-wl-big --width=720 --height=520 --filename="$TMP/big.txt") || fail "launch big zenity failed"
P1=$(printf '%s' "$L1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).pid)}catch(e){console.log("")}})')
W1=$(wait_window "$P1") && pass "big zenity window is listed" || { fail "big zenity window did not appear"; W1=""; }
L2=$(v launch -- zenity --info --title=vdesk-wl-small --text=hello) || fail "launch small zenity failed"
P2=$(printf '%s' "$L2" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).pid)}catch(e){console.log("")}})')
W2=$(wait_window "$P2") && pass "small zenity window is listed" || { fail "small zenity window did not appear"; W2=""; }
if [ -n "$W2" ]; then
  ID2=$(node -e 'console.log(JSON.parse(process.argv[1]).id)' "$W2")
  if check_focus "$ID2"; then pass "newest window is focused"; else fail "newest window is not focused"; fi
  if tr '\0' '\n' < "/proc/$P2/environ" | grep -qx "XDG_RUNTIME_DIR=$VDESK_STATE_DIR/wayland-runtime"; then pass "app uses private XDG_RUNTIME_DIR"; else fail "app did not use private XDG_RUNTIME_DIR"; fi
  if tr '\0' '\n' < "/proc/$P2/environ" | grep -q '^DISPLAY='; then fail "app inherited DISPLAY (could reach host XWayland)"; else pass "app env has no DISPLAY"; fi
fi
SHOT=$(v shot --out "$TMP/evidence/full.png" 2>&1); RC=$?
if [ "$RC" -eq 0 ] && file "$TMP/evidence/full.png" 2>/dev/null | grep -q 'PNG image data, 1280 x 720'; then pass "full screenshot is 1280x720 PNG"; else fail "screenshot failed: $SHOT"; fi

if [ -n "$W1" ] && [ -n "$W2" ]; then
  PICK=$(node -e 'const a=JSON.parse(process.argv[1]),b=JSON.parse(process.argv[2]);const inside=(x,y)=>x>=b.x-8&&x<=b.x+b.w+8&&y>=b.y-8&&y<=b.y+b.h+8;const cand=[[a.x+24,a.y+24],[a.x+a.w-24,a.y+24],[a.x+24,a.y+a.h-24],[a.x+a.w-24,a.y+a.h-24],[a.x+24,Math.round(a.y+a.h/2)],[a.x+Math.round(a.w/2),a.y+24]];const p=cand.find(([x,y])=>x>=a.x&&x<a.x+a.w&&y>=a.y&&y<a.y+a.h&&!inside(x,y));if(!p)process.exit(1);console.log(p.join(" "))' "$W1" "$W2") || PICK=""
  if [ -n "$PICK" ]; then
    set -- $PICK
    STEPS=$(node -e 'console.log(JSON.stringify([{action:"click",x:Number(process.argv[1]),y:Number(process.argv[2])}]))' "$1" "$2")
    ACT=$(v act "$STEPS" 2>&1)
    ID1=$(node -e 'console.log(JSON.parse(process.argv[1]).id)' "$W1")
    if printf '%s' "$ACT" | act_ok && check_focus "$ID1"; then pass "pointer click focuses the big window"; else fail "pointer click did not change focus: $ACT"; fi
  else fail "could not choose a click point outside the small window"; fi
  ACT=$(v act "[{\"action\":\"windowclose\",\"windowId\":$ID2}]" 2>&1) || true
  ok=0; for i in $(seq 1 30); do if ! is_listed "$ID2"; then ok=1; break; fi; sleep 0.2; done
  if [ "$ok" -eq 1 ]; then pass "windowclose removes the small window"; else fail "windowclose did not remove the window: $ACT"; fi
fi

echo "== keyboard =="
TERM_BIN="$(command -v konsole || command -v foot || command -v kitty || command -v alacritty || command -v wezterm || true)"
if [ -n "$TERM_BIN" ]; then
  case "$(basename "$TERM_BIN")" in
    konsole) TERM_CMD=("$TERM_BIN" -e bash --norc --noprofile) ;;
    foot|kitty) TERM_CMD=("$TERM_BIN" bash --norc --noprofile) ;;
    alacritty) TERM_CMD=("$TERM_BIN" -e bash --norc --noprofile) ;;
    wezterm) TERM_CMD=("$TERM_BIN" start -- bash --norc --noprofile) ;;
  esac
  L3=$(v launch -- "${TERM_CMD[@]}" 2>&1); RC=$?
  if [ "$RC" -eq 0 ]; then
    P3=$(printf '%s' "$L3" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).pid)}catch(e){console.log("")}})')
    W3=$(wait_window "$P3") || W3=""
    if [ -n "$W3" ]; then
      sleep 0.8
      CX=$(node -e 'const a=JSON.parse(process.argv[1]);console.log(Math.round(a.x+a.w/2))' "$W3")
      CY=$(node -e 'const a=JSON.parse(process.argv[1]);console.log(Math.round(a.y+a.h/2))' "$W3")
      STEPS=$(node -e 'console.log(JSON.stringify([{action:"click",x:Number(process.argv[1]),y:Number(process.argv[2])}]))' "$CX" "$CY")
      v act "$STEPS" >/dev/null 2>&1 || true
      sleep 0.5
      TYPED="$TMP/typed.txt"
      CMD="printf vdesk-wayland > $TYPED"
      STEPS=$(node -e 'console.log(JSON.stringify([{action:"type",text:process.argv[1]},{action:"key",keys:"Return"}]))' "$CMD")
      ACT=$(v act "$STEPS" 2>&1)
      ok=0; for i in $(seq 1 40); do if [ "$(cat "$TYPED" 2>/dev/null)" = "vdesk-wayland" ]; then ok=1; break; fi; sleep 0.2; done
      if printf '%s' "$ACT" | act_ok && [ "$ok" -eq 1 ]; then pass "keyboard type + Return ran a shell command"; else fail "keyboard typing did not reach the terminal: $ACT"; fi
    else fail "${TERM_BIN##*/} window did not appear"; fi
  else fail "could not launch ${TERM_BIN##*/}: $L3"; fi
else
  skip "keyboard typing (install konsole, foot, kitty, alacritty or wezterm)"
fi

echo "== move/scroll/drag =="
STEPS=$(node -e 'console.log(JSON.stringify([{action:"move",x:100,y:100},{action:"scroll",direction:"down",amount:2},{action:"drag",fromX:120,fromY:120,toX:200,toY:160}]))')
ACT=$(v act "$STEPS" 2>&1)
if printf '%s' "$ACT" | act_ok; then pass "move/scroll/drag steps report ok"; else fail "move/scroll/drag failed: $ACT"; fi

echo "== preview (optional) =="
if command -v wayvnc >/dev/null 2>&1; then
  PV=$(v preview 2>&1); RC=$?
  if [ "$RC" -eq 0 ] && ss -ltn 2>/dev/null | grep -q '127.0.0.1:5999 '; then pass "wayvnc preview listens on 127.0.0.1:5999"; else fail "preview start failed: $PV"; fi
  v preview --stop >/dev/null 2>&1 || true
  sleep 0.3
  if ss -ltn 2>/dev/null | grep -q '127.0.0.1:5999 '; then fail "preview stop left port 5999 open"; else pass "preview stop closes port 5999"; fi
else
  skip "preview (wayvnc not installed)"
fi

echo "== stop =="
v stop >/dev/null 2>&1 || true
ST=$(v status 2>/dev/null) || true
if printf '%s' "$ST" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.exit(JSON.parse(s).alive===false?0:1)}catch(e){process.exit(1)}})'; then pass "stop leaves the session dead"; else fail "status still reports alive after stop"; fi
if [ ! -d "$VDESK_STATE_DIR/wayland-runtime" ]; then pass "runtime dir removed on stop"; else fail "runtime dir still exists after stop"; fi
if node -e 'const fs=require("fs");const conf=process.argv[1];let n=0;for(const d of fs.readdirSync("/proc")){if(!/^\d+$/.test(d))continue;try{const a=fs.readFileSync("/proc/"+d+"/cmdline","utf8").split("\0").filter(Boolean);if(a.length&&a[0].endsWith("sway")&&a.includes("-c")&&a.includes(conf))n++}catch{}}process.exit(n?1:0)' "$VDESK_STATE_DIR/wayland-sway.conf"; then pass "no sway process remains after stop"; else fail "sway process remained after stop"; fi

echo
echo "Wayland selftest: $PASS passed, $FAIL failed, $SKIP skipped"
[ "$FAIL" -eq 0 ]
