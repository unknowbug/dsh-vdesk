#!/usr/bin/env bash
# Wayland backend v0.2 feature regression — selectors/coords, wait, crop/diff/trace,
# DPI, window management, clipboard paste, AT-SPI and OCR fallback.
# Usage: bash scripts/wayland-features.sh
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI="$ROOT/bin/vdesk.mjs"
TMP="$(mktemp -d /tmp/vdesk-wayland-features.XXXXXX)"
export VDESK_BACKEND=wayland
export VDESK_STATE_DIR="$TMP/state"
PASS=0; FAIL=0; SKIP=0
ok(){ PASS=$((PASS+1)); printf '  [PASS] %s\n' "$*"; }
bad(){ FAIL=$((FAIL+1)); printf '  [FAIL] %s\n' "$*"; }
skip(){ SKIP=$((SKIP+1)); printf '  [SKIP] %s\n' "$*"; }
v(){ node "$CLI" "$@"; }
cleanup(){ v stop >/dev/null 2>&1 || true; rm -rf "$TMP"; }
trap cleanup EXIT
command -v jq >/dev/null || { echo 'skip: jq not installed'; exit 0; }
for t in node sway swaymsg dbus-daemon grim wtype zenity; do
  command -v "$t" >/dev/null || { echo "missing required tool: $t" >&2; exit 2; }
done
STATE="$VDESK_STATE_DIR/wayland-state.json"
get_win(){ v windows 2>/dev/null | jq -c --arg t "$1" '.[] | select(.title == $t)' | head -1; }
wait_win(){ local i; for i in $(seq 1 80); do W=$(get_win "$1"); [ -n "$W" ] && return 0; sleep 0.2; done; W=""; return 1; }
wait_title(){ local i; for i in $(seq 1 80); do v windows 2>/dev/null | jq -e --arg t "$1" 'any(.[]; .title == $t)' >/dev/null && return 0; sleep 0.2; done; return 1; }

echo '== 1. start / windows / selectors'
v start 1280x720 >/dev/null 2>&1 || { echo 'start failed'; exit 2; }
ok 'start Wayland session'
TAG="wf-$$"
WIN="$TAG-win"
v launch -- zenity --info --title "$WIN" --text 'vdesk feature test' --width=520 --height=260 >/dev/null 2>&1
if wait_win "$WIN"; then ok "window listed: $W"; else bad "window $WIN not listed"; exit 1; fi
WX=$(echo "$W" | jq -r .x); WY=$(echo "$W" | jq -r .y); WW=$(echo "$W" | jq -r .w); WH=$(echo "$W" | jq -r .h)
[ "$(echo "$W" | jq -r 'has("overrideRedirect")')" = true ] && ok 'overrideRedirect field present' || bad 'overrideRedirect missing'

echo '== 2. window-scoped coordinates (wx/wy, cx/cy, coord=window)'
AT=$(v act --no-trace "{\"window\":\"$WIN\",\"steps\":[{\"action\":\"move\",\"wx\":10,\"wy\":12}]}" | jq -r '.steps[0].at | map(tostring) | join(",")' 2>/dev/null)
[ "$AT" = "$((WX+10)),$((WY+12))" ] && ok "wx/wy -> $AT" || bad "wx/wy -> [$AT], expected $((WX+10)),$((WY+12))"
EX=$(node -e "console.log(Math.round($WX+$WW*0.5)+','+Math.round($WY+$WH*0.5))")
AT=$(v act --no-trace "{\"window\":\"$WIN\",\"steps\":[{\"action\":\"move\",\"cx\":0.5,\"cy\":0.5}]}" | jq -r '.steps[0].at | map(tostring) | join(",")' 2>/dev/null)
[ "$AT" = "$EX" ] && ok "cx/cy -> $AT" || bad "cx/cy -> [$AT], expected $EX"
AT=$(v act --no-trace "{\"window\":\"$WIN\",\"coord\":\"window\",\"steps\":[{\"action\":\"move\",\"x\":5,\"y\":6}]}" | jq -r '.steps[0].at | map(tostring) | join(",")' 2>/dev/null)
[ "$AT" = "$((WX+5)),$((WY+6))" ] && ok "coord=window -> $AT" || bad "coord=window -> [$AT], expected $((WX+5)),$((WY+6))"
R=$(v act --no-trace '{"steps":[{"action":"move","wx":1,"wy":1}]}' | jq -r '.steps[0].ok' 2>/dev/null)
[ "$R" = false ] && ok 'wx without window selector rejected' || bad "wx without selector ok=$R"
R=$(v act --no-trace "{\"window\":\"$WIN\",\"steps\":[{\"action\":\"move\"}]}" | jq -r '.steps[0].ok' 2>/dev/null)
[ "$R" = true ] && ok 'move without coords stays backward compatible' || bad "move without coords ok=$R"

echo '== 3. wait'
R=$(v wait "{\"window\":\"$WIN\",\"timeoutMs\":2000}")
[ "$(echo "$R" | jq -r .ok)" = true ] && ok 'wait window present' || bad "wait window present failed: $R"
R=$(v wait "{\"windowGone\":\"$WIN\",\"timeoutMs\":300}")
[ "$(echo "$R" | jq -r .ok)" = false ] && [ "$(echo "$R" | jq -r .timedOut)" = true ] && ok 'wait windowGone times out' || bad "windowGone timeout wrong: $R"
R=$(v act --no-trace "{\"window\":\"$WIN\",\"steps\":[{\"action\":\"move\",\"wx\":1,\"wy\":1,\"waitFor\":{\"window\":\"no-such-window-xyz\",\"timeoutMs\":250}}]}" | jq -r '.steps[0].ok' 2>/dev/null)
[ "$R" = false ] && ok 'per-step waitFor timeout' || bad "per-step waitFor timeout wrong: $R"
TERM_BIN="$(command -v foot || true)"
if [ -n "$TERM_BIN" ]; then
  v launch -- "$TERM_BIN" -T "$TAG-term" bash -c 'sleep 1.2; printf "\033]2;%s\007" "$1"; sleep 30' _ "$TAG-renamed" >/dev/null 2>&1
  if wait_title "$TAG-term"; then
    ( v wait "{\"titleChange\":\"$TAG-term\",\"timeoutMs\":4000}" > "$TMP/title.json" ) & WP=$!
    sleep 0.3
    wait $WP 2>/dev/null || true
    T=$(cat "$TMP/title.json")
    [ "$(echo "$T" | jq -r .ok)" = true ] && [ "$(echo "$T" | jq -r .title.from)" = "$TAG-term" ] && [ "$(echo "$T" | jq -r .title.to)" = "$TAG-renamed" ] && ok 'titleChange detected' || bad "titleChange failed: $T"
  else skip 'foot title window did not appear'; fi
else skip 'terminal title test (foot not installed)'; fi
( v wait '{"pixelChange":{"x":0,"y":0,"w":1280,"h":720},"timeoutMs":5000,"intervalMs":200}' > "$TMP/pix.json" ) & WP=$!
sleep 0.5
PIXW="$TAG-pix"
v launch -- zenity --info --title "$PIXW" --text 'pixel change' --width=360 --height=180 >/dev/null 2>&1
wait $WP 2>/dev/null || true
R=$(cat "$TMP/pix.json")
[ "$(echo "$R" | jq -r .ok)" = true ] && [ "$(echo "$R" | jq -r .diff.changed)" = true ] && ok 'pixelChange detected' || bad "pixelChange failed: $R"
wait_win "$PIXW" || true
PIXID=$(get_win "$PIXW" | jq -r .id)
( v wait "{\"windowIdGone\":\"$PIXID\",\"timeoutMs\":3000}" > "$TMP/gone.json" ) & WP=$!
sleep 0.3
v act --no-trace "[{\"action\":\"windowclose\",\"windowId\":$PIXID}]" >/dev/null 2>&1 || true
wait $WP 2>/dev/null || true
R=$(cat "$TMP/gone.json")
[ "$(echo "$R" | jq -r .ok)" = true ] && ok 'windowIdGone detected' || bad "windowIdGone failed: $R"

echo '== 4. screenshot / diff / trace'
if command -v convert >/dev/null && command -v identify >/dev/null; then
  S=$(v shot --window "$WIN" --out "$TMP/w.png" --json)
  [ "$(echo "$S" | jq -r .x)" = "$WX" ] && [ "$(echo "$S" | jq -r .w)" = "$WW" ] && [ "$(echo "$S" | jq -r .source)" = root ] && ok 'shot --window meta' || bad "shot --window meta wrong: $S"
  [ "$(identify -format '%w %h' "$TMP/w.png" 2>/dev/null)" = "$WW $WH" ] && ok 'shot --window pixel size' || bad 'shot --window size wrong'
  S=$(v shot --crop 100,100,200,150 --out "$TMP/c.png" --json)
  [ "$(echo "$S" | jq -r .x)" = 100 ] && [ "$(echo "$S" | jq -r .h)" = 150 ] && ok 'shot --crop meta' || bad "shot --crop meta wrong: $S"
  [ "$(identify -format '%w %h' "$TMP/c.png" 2>/dev/null)" = '200 150' ] && ok 'shot --crop pixel size' || bad 'shot --crop size wrong'
  v shot --out "$TMP/a.png" >/dev/null
  v launch -- zenity --info --title "$TAG-diff" --text 'diff change' --width=420 --height=220 >/dev/null 2>&1
  wait_win "$TAG-diff" || true; sleep 0.3
  v shot --out "$TMP/b.png" >/dev/null
  D=$(v diff --before "$TMP/a.png" --after "$TMP/b.png")
  [ "$(echo "$D" | jq -r .changed)" = true ] && [ "$(echo "$D" | jq -r .pixels)" -gt 0 ] && [ "$(echo "$D" | jq -r .bbox.w)" -gt 0 ] && ok "diff changed pixels=$(echo "$D" | jq -r .pixels)" || bad "diff changed wrong: $D"
  D=$(v diff --before "$TMP/a.png" --after "$TMP/a.png")
  [ "$(echo "$D" | jq -r .changed)" = false ] && [ "$(echo "$D" | jq -r .pixels)" = 0 ] && [ "$(echo "$D" | jq -r .bbox)" = null ] && ok 'diff identical' || bad "diff identical wrong: $D"
  DID=$(get_win "$TAG-diff" | jq -r .id); [ -n "$DID" ] && v act --no-trace "[{\"action\":\"windowclose\",\"windowId\":$DID}]" >/dev/null 2>&1 || true
else skip 'crop/diff checks (ImageMagick not installed)'; fi
T=$(v act "{\"window\":\"$WIN\",\"steps\":[{\"action\":\"move\",\"wx\":3,\"wy\":3}]}")
TD=$(echo "$T" | jq -r '.trace // empty')
[ -n "$TD" ] && [ -f "$TD/before.png" ] && [ -f "$TD/after.png" ] && [ -f "$TD/steps.json" ] && ok "trace dir: $TD" || bad "trace missing: [$TD]"
[ "$(jq -r '.results[0].at[0]' "$TD/steps.json" 2>/dev/null)" = "$((WX+3))" ] && ok 'trace steps.json records resolved coord' || bad 'trace steps.json coord wrong'

echo '== 5. DPI and logical coordinates'
v start 1280x720 --dpi 120 >/dev/null 2>&1 || true
S=$(v status)
[ "$(echo "$S" | jq -r .dpi)" = 120 ] && ok 'dpi -> 120' || bad "dpi 120 failed: $(echo "$S" | jq -c '{dpi,scale}')"
[ "$(echo "$S" | jq -r .scale)" = 1.25 ] && ok 'scale 1.25' || bad "scale wrong: $(echo "$S" | jq -r .scale)"
AT=$(v act --no-trace "{\"window\":\"$WIN\",\"coord\":\"logical\",\"steps\":[{\"action\":\"move\",\"x\":100,\"y\":100}]}" | jq -r '.steps[0].at | map(tostring) | join(",")' 2>/dev/null)
[ "$AT" = '125,125' ] && ok 'logical coord scaled by dpi/96' || bad "logical coord gave $AT"
if command -v convert >/dev/null && command -v identify >/dev/null; then
  W=$(get_win "$WIN")
  if [ -n "$W" ]; then
    DX=$(echo "$W" | jq -r .x); DW=$(echo "$W" | jq -r .w); DH=$(echo "$W" | jq -r .h)
    S=$(v shot --window "$WIN" --out "$TMP/dpi.png" --json 2>/dev/null || true)
    [ "$(echo "$S" | jq -r .x 2>/dev/null)" = "$DX" ] && [ "$(echo "$S" | jq -r .w 2>/dev/null)" = "$DW" ] && [ "$(echo "$S" | jq -r .scale 2>/dev/null)" = 1.25 ] && ok 'DPI shot meta uses physical window geometry' || bad "DPI shot meta wrong: $S"
    [ "$(identify -format '%w %h' "$TMP/dpi.png" 2>/dev/null)" = "$DW $DH" ] && ok 'DPI shot pixel size' || bad 'DPI shot pixel size wrong'
  fi
fi
v start 1280x720 --dpi 96 >/dev/null 2>&1 || true
[ "$(v status | jq -r .dpi)" = 96 ] && ok 'dpi restore to 96' || bad 'dpi restore failed'
wait_win "$WIN" || true
W=$(get_win "$WIN")
if [ -n "$W" ]; then WX=$(echo "$W" | jq -r .x); WY=$(echo "$W" | jq -r .y); WW=$(echo "$W" | jq -r .w); WH=$(echo "$W" | jq -r .h); fi

echo '== 6. window management'
v window --window "$WIN" --move 200,150 >/dev/null 2>&1 || true
G=$(v windows | jq -c --arg t "$WIN" '.[] | select(.title == $t) | {x,y}')
NX=$(echo "$G" | jq -r .x); [ "$NX" -ge 185 ] && [ "$NX" -le 215 ] && ok "window moved to x=$NX" || bad "window move result: $G"
v window --window "$WIN" --resize 520,320 >/dev/null 2>&1 || true
GW=$(v windows | jq -r --arg t "$WIN" '.[] | select(.title == $t) | .w')
[ "$GW" -ge 480 ] && [ "$GW" -le 560 ] && ok "window resized w=$GW" || bad "window resize failed w=$GW"
G=$(v window --window "$WIN" --maximize 2>/dev/null)
[ "$(echo "$G" | jq -r .geometry.w)" = 1280 ] && [ "$(echo "$G" | jq -r .geometry.h)" = 720 ] && ok 'window maximize fills output' || bad "window maximize geometry: $G"
v window --window "$WIN" --activate >/dev/null 2>&1 && ok 'window activate' || bad 'window activate failed'

echo '== 7. clipboard paste'
if command -v wl-copy >/dev/null && command -v zenity >/dev/null; then
  rm -f "$TMP/paste.txt" "$TMP/paste2.txt"
  v launch -- sh -c "zenity --entry --title '$TAG-paste' --text 'paste here' > '$TMP/paste.txt'" >/dev/null 2>&1
  wait_win "$TAG-paste" || true; sleep 0.4
  v window --window "$TAG-paste" --activate >/dev/null 2>&1 || true
  v paste --text '你好 vdesk paste' --enter >/dev/null 2>&1 || true
  sleep 0.8
  [ "$(cat "$TMP/paste.txt" 2>/dev/null)" = '你好 vdesk paste' ] && ok 'paste delivered CJK text' || bad "paste content: [$(cat "$TMP/paste.txt" 2>/dev/null)]"
  RT=$(jq -r .runtimeDir "$STATE" 2>/dev/null); BUS=$(jq -r .busAddress "$STATE" 2>/dev/null); WD=$(jq -r .waylandDisplay "$STATE" 2>/dev/null)
  CLIP=$(env XDG_RUNTIME_DIR="$RT" WAYLAND_DISPLAY="$WD" DBUS_SESSION_BUS_ADDRESS="$BUS" timeout 3s wl-paste --no-newline 2>/dev/null || true)
  [ "$CLIP" = '你好 vdesk paste' ] && ok 'Wayland clipboard holds text' || bad "Wayland clipboard wrong: [$CLIP]"
  v launch -- sh -c "zenity --entry --title '$TAG-paste2' --text 'paste2' > '$TMP/paste2.txt'" >/dev/null 2>&1
  wait_win "$TAG-paste2" || true; sleep 0.4
  v window --window "$TAG-paste2" --activate >/dev/null 2>&1 || true
  sleep 0.2
  v act --no-trace "{\"window\":\"$TAG-paste2\",\"steps\":[{\"action\":\"paste\",\"text\":\"act paste\",\"enter\":true}]}" >/dev/null 2>&1 || true
  sleep 0.8
  [ "$(cat "$TMP/paste2.txt" 2>/dev/null)" = 'act paste' ] && ok 'act paste step works' || bad "act paste content: [$(cat "$TMP/paste2.txt" 2>/dev/null)]"
else skip 'paste checks (wl-clipboard not installed)'; fi

echo '== 8. AT-SPI tree / find / click-text'
if [ "$(v status | jq -r .atspi 2>/dev/null)" = true ]; then
  rm -f "$TMP/q.txt"
  v launch -- sh -c "zenity --question --title '$TAG-q' --text 'Continue?' --ok-label Yes --cancel-label No; echo \$? > '$TMP/q.txt'" >/dev/null 2>&1
  wait_win "$TAG-q" || true; sleep 0.4
  TR=$(v tree --window "$TAG-q" 2>/dev/null || true)
  echo "$TR" | jq -e 'any(.nodes[]?; .name == "Yes" and (.role | test("button"; "i")))' >/dev/null && ok 'tree contains Yes button' || bad "tree missing Yes button: $(echo "$TR" | head -c 300)"
  TRALL=$(v tree --max-nodes 300 2>/dev/null || true)
  echo "$TRALL" | jq -e 'any(.nodes[]?; .name == "Yes" and (.role | test("button"; "i")))' >/dev/null && ok 'tree without window selector merges windows' || bad "global tree missing Yes button: $(echo "$TRALL" | head -c 300)"
  FD=$(v find --window "$TAG-q" --text Yes --actions 2>/dev/null || true)
  echo "$FD" | jq -e '.matches[0].actions | length > 0' >/dev/null && ok 'find returns node with actions' || bad "find actions missing: $(echo "$FD" | head -c 300)"
  CT=$(v click-text --window "$TAG-q" --text Yes 2>/dev/null || true)
  sleep 0.6
  [ "$(echo "$CT" | jq -r .method 2>/dev/null)" = atspi-action ] && [ "$(cat "$TMP/q.txt" 2>/dev/null)" = 0 ] && ok 'click-text used AT-SPI action and dialog accepted' || bad "click-text: $CT result=[$(cat "$TMP/q.txt" 2>/dev/null)]"
else skip 'AT-SPI checks (atspi session bus not available)'; fi

echo '== 9. OCR and click-text OCR fallback'
if command -v tesseract >/dev/null && command -v convert >/dev/null && command -v foot >/dev/null; then
  v launch -- foot -f 'monospace:size=18' -T "$TAG-ocr" bash -c 'echo HELLO-VDESK-OCR; sleep 120' >/dev/null 2>&1
  if wait_win "$TAG-ocr"; then
    sleep 0.7
    OC=$(v ocr --window "$TAG-ocr" --lang eng --text HELLO 2>/dev/null || true)
    echo "$OC" | jq -e '.words[0].text | contains("HELLO")' >/dev/null && ok 'ocr found HELLO' || bad "ocr failed: $(echo "$OC" | head -c 400)"
    CT=$(v click-text --window "$TAG-ocr" --text HELLO 2>/dev/null || true)
    [ "$(echo "$CT" | jq -r .method 2>/dev/null)" = ocr ] && ok 'click-text OCR fallback' || bad "click-text OCR wrong: $(echo "$CT" | head -c 300)"
  else skip 'foot OCR window did not appear'; fi
else skip 'OCR checks (tesseract/convert/foot not installed)'; fi

echo '== 10. launch --env'
OUT=$(v launch --env VDESK_TEST_ENV=hello-env -- sh -c 'printf "%s" "$VDESK_TEST_ENV" > "$1"; printf "|" >> "$1"; printf "%s" "${DISPLAY-unset}" >> "$1"' _ "$TMP/env.txt" 2>/dev/null || true)
ENV=$(printf '%s' "$OUT" | jq -r '.env.VDESK_TEST_ENV // empty' 2>/dev/null || true)
sleep 0.5
[ "$ENV" = hello-env ] && ok 'launch --env returned requested value' || bad "launch --env response wrong: $OUT"
[ "$(cat "$TMP/env.txt" 2>/dev/null)" = 'hello-env|unset' ] && ok 'launch --env passed and DISPLAY absent' || bad "env file: [$(cat "$TMP/env.txt" 2>/dev/null)]"

echo
echo "== RESULT: PASS=$PASS FAIL=$FAIL SKIP=$SKIP"
[ $FAIL -eq 0 ]
