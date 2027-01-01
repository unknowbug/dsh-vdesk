#!/usr/bin/env bash
# dsh-vdesk feature regression — window-scoped coords + selectors + wait, crop/diff/trace,
# DPI, clipboard paste, window management, AT-SPI tree/find/click-text, OCR fallback.
# Usage: features.sh
set -uo pipefail
export VDESK_BACKEND=x11  # X11-specific regression; force x11 even on a Wayland host
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI="$PROJECT_DIR/bin/vdesk.mjs"
VD="${VDESK_DISPLAY:-:99}"
STATE_DIR="${VDESK_STATE_DIR:-/tmp/dsh-vdesk}"
pass=0; fail=0
ok()  { echo "  [PASS] $*"; pass=$((pass+1)); }
bad() { echo "  [FAIL] $*"; fail=$((fail+1)); }
jqget() { jq -r "$1" 2>/dev/null; }

command -v jq >/dev/null || { echo "skip: jq not installed"; exit 0; }
command -v xterm >/dev/null || { echo "skip: xterm not installed"; exit 0; }

node "$CLI" start 1920x1080 >/dev/null 2>&1

TAG="feat-$$"
XWIN="$TAG-win"
PIDS=""
cleanup() {
  for p in $PIDS; do kill "$p" 2>/dev/null || true; done
  for w in "$TAG-win" "$TAG-ocr" "$TAG-paste" "$TAG-a11y" "$TAG-q"; do
    n=$(node "$CLI" windows 2>/dev/null | jq -r --arg t "$w" '.[]|select(.title==$t).pid' 2>/dev/null || true)
    [ -n "$n" ] && kill $n 2>/dev/null || true
  done
}
trap cleanup EXIT

echo "== 1. 窗口列表几何（客户区原点来自 xwininfo）"
node "$CLI" launch -- xterm -T "$XWIN" -geometry 80x24+100+80 -e sleep 600 >/dev/null 2>&1
sleep 1.2
W=$(node "$CLI" windows | jq -c --arg t "$XWIN" '.[]|select(.title==$t)' | head -1)
[ -n "$W" ] && ok "window listed: $W" || bad "window $XWIN not listed"
WX=$(echo "$W" | jq -r .x); WY=$(echo "$W" | jq -r .y); WW=$(echo "$W" | jq -r .w); WH=$(echo "$W" | jq -r .h)
has_or=$(echo "$W" | jq -r 'has("overrideRedirect")')
[ "$has_or" = "true" ] && ok "overrideRedirect field present" || bad "overrideRedirect missing"

echo "== 2. 窗口作用域坐标（wx/wy、cx/cy、coord=window）"
AT=$(node "$CLI" act --no-trace "{\"window\":\"$XWIN\",\"steps\":[{\"action\":\"move\",\"wx\":10,\"wy\":12}]}" | jq -r '.steps[0].at|@tsv' 2>/dev/null)
[ "$AT" = "$((WX+10))	$((WY+12))" ] && ok "wx/wy -> $AT" || bad "wx/wy -> [$AT], expected $((WX+10)) $((WY+12))"
AT=$(node "$CLI" act --no-trace "{\"window\":\"$XWIN\",\"steps\":[{\"action\":\"move\",\"cx\":0.5,\"cy\":0.5}]}" | jq -r '.steps[0].at|@tsv' 2>/dev/null)
EX=$(node -e "console.log(Math.round($WX+$WW*0.5)+'\t'+Math.round($WY+$WH*0.5))")
[ "$AT" = "$EX" ] && ok "cx/cy -> $AT" || bad "cx/cy -> [$AT], expected $EX"
AT=$(node "$CLI" act --no-trace "{\"window\":\"$XWIN\",\"coord\":\"window\",\"steps\":[{\"action\":\"move\",\"x\":5,\"y\":6}]}" | jq -r '.steps[0].at|@tsv' 2>/dev/null)
[ "$AT" = "$((WX+5))	$((WY+6))" ] && ok "coord=window -> $AT" || bad "coord=window -> [$AT]"
PTR=$(DISPLAY="$VD" xdotool getmouselocation | cut -d' ' -f1-2)
[ "$PTR" = "x:$((WX+5)) y:$((WY+6))" ] && ok "pointer really moved to $PTR" || bad "pointer is [$PTR]"
RES=$(node "$CLI" act --no-trace '{"steps":[{"action":"move","wx":1,"wy":1}]}' | jq -r '.steps[0].ok' 2>/dev/null)
[ "$RES" = "false" ] && ok "wx without window selector rejected" || bad "wx without selector ok=$RES"
RES=$(node "$CLI" act --no-trace "{\"window\":\"$XWIN\",\"steps\":[{\"action\":\"move\"}]}" | jq -r '.steps[0].ok' 2>/dev/null)
[ "$RES" = "true" ] && ok "move without coords stays backward compatible" || bad "move without coords ok=$RES"

echo "== 3. vdesk_wait"
R=$(node "$CLI" wait "{\"window\":\"$XWIN\",\"timeoutMs\":2000}")
[ "$(echo "$R"|jq -r .ok)" = "true" ] && ok "wait window present" || bad "wait window present failed: $R"
R=$(node "$CLI" wait "{\"windowGone\":\"$XWIN\",\"timeoutMs\":300}")
[ "$(echo "$R"|jq -r .ok)" = "false" ] && [ "$(echo "$R"|jq -r .timedOut)" = "true" ] && ok "wait windowGone times out" || bad "windowGone timeout wrong: $R"
( node "$CLI" wait "{\"titleChange\":\"$XWIN\",\"timeoutMs\":3000}" > /tmp/vdesk-feat-title-$$.json ) &
W1=$!
sleep 0.5
WID=$(node "$CLI" windows | jq -r --arg t "$XWIN" '.[]|select(.title==$t).id' | head -1)
DISPLAY="$VD" xdotool set_window --name "$TAG-renamed" "$WID" 2>/dev/null
wait $W1
R=$(cat /tmp/vdesk-feat-title-$$.json); rm -f /tmp/vdesk-feat-title-$$.json
[ "$(echo "$R"|jq -r .ok)" = "true" ] && [ "$(echo "$R"|jq -r .title.from)" = "$XWIN" ] && ok "titleChange detected" || bad "titleChange failed: $R"
DISPLAY="$VD" xdotool set_window --name "$XWIN" "$WID" 2>/dev/null; sleep 0.3
( node "$CLI" wait "{\"pixelChange\":{\"x\":$WX,\"y\":$WY,\"w\":$WW,\"h\":$WH},\"timeoutMs\":4000,\"intervalMs\":200}" > /tmp/vdesk-feat-pix-$$.json ) &
P1=$!
sleep 0.5
node "$CLI" act --no-trace "{\"window\":\"$XWIN\",\"steps\":[{\"action\":\"type\",\"text\":\"echo FEATS\"},{\"action\":\"key\",\"keys\":\"Return\"}]}" >/dev/null
wait $P1
R=$(cat /tmp/vdesk-feat-pix-$$.json); rm -f /tmp/vdesk-feat-pix-$$.json
[ "$(echo "$R"|jq -r .ok)" = "true" ] && ok "pixelChange detected" || bad "pixelChange failed: $R"
R=$(node "$CLI" act --no-trace "{\"window\":\"$XWIN\",\"steps\":[{\"action\":\"move\",\"wx\":1,\"wy\":1,\"waitFor\":{\"window\":\"no-such-window-xyz\",\"timeoutMs\":250}}]}")
[ "$(echo "$R"|jq -r '.steps[0].ok')" = "false" ] && echo "$R" | grep -q "waitFor timed out" && ok "per-step waitFor timeout" || bad "per-step waitFor timeout wrong: $R"

echo "== 4. 截图（root+裁剪）、diff、trace"
S=$(node "$CLI" shot --window "$XWIN" --out "/tmp/vdesk-feat-w-$$.png" --json)
[ "$(echo "$S"|jq -r .x)" = "$WX" ] && [ "$(echo "$S"|jq -r .w)" = "$WW" ] && [ "$(echo "$S"|jq -r .source)" = "root" ] && ok "shot --window meta" || bad "shot --window meta wrong: $S"
[ "$(identify -format '%w %h' "/tmp/vdesk-feat-w-$$.png")" = "$WW $WH" ] && ok "shot --window pixel size" || bad "shot --window size wrong"
S=$(node "$CLI" shot --crop 100,100,200,150 --out "/tmp/vdesk-feat-c-$$.png" --json)
[ "$(echo "$S"|jq -r .x)" = "100" ] && [ "$(echo "$S"|jq -r .h)" = "150" ] && ok "shot --crop meta" || bad "shot --crop meta wrong: $S"
[ "$(identify -format '%w %h' "/tmp/vdesk-feat-c-$$.png")" = "200 150" ] && ok "shot --crop pixel size" || bad "shot --crop size wrong"
node "$CLI" shot --out "/tmp/vdesk-feat-a-$$.png" >/dev/null
node "$CLI" act --no-trace "{\"window\":\"$XWIN\",\"steps\":[{\"action\":\"type\",\"text\":\"echo DIFF1\"},{\"action\":\"key\",\"keys\":\"Return\"}]}" >/dev/null
sleep 0.4
node "$CLI" shot --out "/tmp/vdesk-feat-b-$$.png" >/dev/null
D=$(node "$CLI" diff --before "/tmp/vdesk-feat-a-$$.png" --after "/tmp/vdesk-feat-b-$$.png")
[ "$(echo "$D"|jq -r .changed)" = "true" ] && [ "$(echo "$D"|jq -r .pixels)" -gt 0 ] && [ "$(echo "$D" | jq -r ".bbox.w")" -gt 0 ] && ok "diff changed pixels=$(echo "$D"|jq -r .pixels) bbox=$(echo "$D"|jq -c .bbox)" || bad "diff changed wrong: $D"
D=$(node "$CLI" diff --before "/tmp/vdesk-feat-a-$$.png" --after "/tmp/vdesk-feat-a-$$.png")
[ "$(echo "$D"|jq -r .changed)" = "false" ] && [ "$(echo "$D"|jq -r .pixels)" = "0" ] && [ "$(echo "$D"|jq -r '.bbox')" = "null" ] && ok "diff identical" || bad "diff identical wrong: $D"
T=$(node "$CLI" act "{\"window\":\"$XWIN\",\"steps\":[{\"action\":\"move\",\"wx\":3,\"wy\":3}]}" | jq -r .trace)
[ -n "$T" ] && [ -f "$T/before.png" ] && [ -f "$T/after.png" ] && [ -f "$T/steps.json" ] && ok "trace dir: $T" || bad "trace missing: [$T]"
[ "$(jq -r '.results[0].at[0]' "$T/steps.json" 2>/dev/null)" = "$((WX+3))" ] && ok "trace steps.json records resolved coord" || bad "trace steps.json coord wrong"

echo "== 5. DPI 事实与在线调整"
node "$CLI" start 1920x1080 --dpi 120 >/dev/null 2>&1
S=$(node "$CLI" status)
[ "$(echo "$S"|jq -r .dpi)" = "120" ] && ok "dpi -> 120" || bad "dpi 120 failed: $(echo "$S"|jq -c '{dpi,scale}')"
[ "$(echo "$S"|jq -r .scale)" = "1.25" ] && ok "scale 1.25" || bad "scale wrong"
node "$CLI" act --no-trace "{\"window\":\"$XWIN\",\"coord\":\"logical\",\"steps\":[{\"action\":\"move\",\"x\":100,\"y\":100}]}" >/dev/null
PTR=$(DISPLAY="$VD" xdotool getmouselocation | cut -d' ' -f1-2)
[ "$PTR" = "x:125 y:125" ] && ok "logical coord scaled by dpi/96" || bad "logical coord gave $PTR"
node "$CLI" start 1920x1080 --dpi 100 >/dev/null 2>&1
[ "$(node "$CLI" status | jq -r .dpi)" = "100" ] && ok "dpi back to 100" || bad "dpi restore failed"
[ "$(node "$CLI" status | jq -r '.wine.logPixels' 2>/dev/null)" != "" ] && ok "status reports wine section" || bad "wine section missing"

echo "== 6. window 管理"
node "$CLI" window --window "$XWIN" --move 200,150 >/dev/null 2>&1
G=$(node "$CLI" windows | jq -c --arg t "$XWIN" '.[]|select(.title==$t)|{x,y}' | head -1)
NEWX=$(echo "$G"|jq -r .x)
[ "$NEWX" -ge 190 ] && [ "$NEWX" -le 250 ] && ok "window moved to x=$NEWX" || bad "window move result: $G"
node "$CLI" window --window "$XWIN" --resize 520,320 >/dev/null 2>&1
GW=$(node "$CLI" windows | jq -r --arg t "$XWIN" '.[]|select(.title==$t).w' | head -1)
[ "$GW" -ne "$WW" ] && ok "window resized w=$GW (was $WW)" || bad "window resize no-op"

echo "== 7. paste（:99 剪贴板 + Ctrl+V）"
if command -v zenity >/dev/null; then
  rm -f "/tmp/vdesk-feat-paste-$$.txt"
  node "$CLI" launch -- sh -c "zenity --entry --title '$TAG-paste' --text 'paste here' > /tmp/vdesk-feat-paste-$$.txt" >/dev/null
  node "$CLI" wait "{\"window\":\"$TAG-paste\",\"timeoutMs\":5000}" >/dev/null
  node "$CLI" window --window "$TAG-paste" --activate >/dev/null 2>&1
  node "$CLI" paste --text '你好 vdesk paste' --enter >/dev/null 2>&1
  sleep 0.6
  [ "$(cat "/tmp/vdesk-feat-paste-$$.txt" 2>/dev/null)" = "你好 vdesk paste" ] && ok "paste delivered CJK text via :99 clipboard" || bad "paste content: [$(cat "/tmp/vdesk-feat-paste-$$.txt" 2>/dev/null)]"
  [ "$(timeout 3 env DISPLAY="$VD" xclip -o -selection clipboard 2>/dev/null)" = "你好 vdesk paste" ] && ok "clipboard on :99 holds text" || bad "clipboard on :99 wrong"
else
  echo "  (zenity missing, skip paste)"
fi

echo "== 8. AT-SPI tree / find / click-text"
if command -v zenity >/dev/null; then
  rm -f "/tmp/vdesk-feat-q-$$.txt"
  node "$CLI" launch -- sh -c "zenity --question --title '$TAG-q' --text 'Continue?' --ok-label Yes --cancel-label No; echo \$? > /tmp/vdesk-feat-q-$$.txt" >/dev/null
  node "$CLI" wait "{\"window\":\"$TAG-q\",\"timeoutMs\":5000}" >/dev/null
  TR=$(node "$CLI" tree --window "$TAG-q")
  [ "$(echo "$TR"|jq -r .ok)" = "true" ] && echo "$TR" | jq -e '.nodes[]|select(.role=="button" and .name=="Yes")' >/dev/null && ok "tree contains Yes button" || bad "tree missing Yes button: $(echo "$TR"|head -c 300)"
  FD=$(node "$CLI" find --window "$TAG-q" --text Yes --actions)
  echo "$FD" | jq -e '.matches[0].actions|length>0' >/dev/null && ok "find returns node with actions" || bad "find actions missing: $(echo "$FD"|head -c 300)"
  CT=$(node "$CLI" click-text --window "$TAG-q" --text Yes)
  sleep 0.6
  [ "$(echo "$CT"|jq -r .method)" = "atspi-action" ] && [ "$(cat "/tmp/vdesk-feat-q-$$.txt" 2>/dev/null)" = "0" ] && ok "click-text used AT-SPI action and dialog accepted (exit 0)" || bad "click-text: $CT result=[$(cat "/tmp/vdesk-feat-q-$$.txt" 2>/dev/null)]"
  # :0 的应用（kwin/dde-shell）不应出现在 :99 窗口的树里
  echo "$TR" | jq -e '[.nodes[].app]|unique|map(select(test("kwin|dde";"i")))|length==0' >/dev/null && ok "no :0 apps leaked into tree" || bad "foreign apps in tree: $(echo "$TR"|jq -c '[.nodes[].app]|unique')"
else
  echo "  (zenity missing, skip AT-SPI)"
fi

echo "== 9. OCR 与 click-text OCR 回退"
if command -v tesseract >/dev/null; then
  node "$CLI" launch -- xterm -T "$TAG-ocr" -geometry 80x24+420+220 -e sh -c "echo HELLO-VDESK-OCR; sleep 120" >/dev/null 2>&1
  node "$CLI" wait "{\"window\":\"$TAG-ocr\",\"timeoutMs\":5000}" >/dev/null
  sleep 0.4
  OC=$(node "$CLI" ocr --window "$TAG-ocr" --lang eng --text HELLO)
  echo "$OC" | jq -e '.words[0].text|contains("HELLO")' >/dev/null && ok "ocr found $(echo "$OC"|jq -r '.words[0].text')" || bad "ocr failed: $(echo "$OC"|head -c 400)"
  CT=$(node "$CLI" click-text --window "$TAG-ocr" --text HELLO)
  [ "$(echo "$CT"|jq -r .method)" = "ocr" ] && ok "click-text OCR fallback at $(echo "$CT"|jq -c .at)" || bad "click-text OCR wrong: $(echo "$CT"|head -c 300)"
  WX2=$(echo "$CT"|jq -r '.at[0] // empty')
  PTR=$(DISPLAY="$VD" xdotool getmouselocation | cut -d' ' -f1)
  [ -n "$WX2" ] && [ "$PTR" = "x:$WX2" ] && ok "pointer moved to OCR word center" || bad "pointer [$PTR] vs ox [$WX2]"
else
  echo "  (tesseract missing, skip OCR)"
fi

echo "== 10. launch 的 env 透传"
node "$CLI" launch --env VDESK_TEST_ENV=hello-env -- sh -c "echo \"\$VDESK_TEST_ENV \$DISPLAY\" > /tmp/vdesk-feat-env-$$.txt" >/dev/null
sleep 0.5
[ "$(cat "/tmp/vdesk-feat-env-$$.txt" 2>/dev/null)" = "hello-env $VD" ] && ok "launch --env passed and DISPLAY kept" || bad "env out: [$(cat "/tmp/vdesk-feat-env-$$.txt" 2>/dev/null)]"

rm -f "/tmp/vdesk-feat-"*.png "/tmp/vdesk-feat-"*.txt 2>/dev/null
echo "== RESULT: PASS=$pass FAIL=$fail"
[ $fail -eq 0 ]
