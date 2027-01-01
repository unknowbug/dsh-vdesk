#!/usr/bin/env bash
# Register the local DSH bundle `dsh-vdesk` in a DSH profile. Idempotent.
set -euo pipefail
PROFILE_DIR="${1:-$HOME/.dsh/profiles/web}"
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUNDLE_DIR="$PROJECT_DIR/bundle"
[ -f "$PROFILE_DIR/package.json" ] || { echo "missing profile manifest: $PROFILE_DIR/package.json" >&2; exit 1; }
[ -f "$BUNDLE_DIR/package.json" ] || { echo "missing bundle manifest" >&2; exit 1; }

stamp="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$PROJECT_DIR/backups"
cp "$PROFILE_DIR/package.json" "$PROJECT_DIR/backups/$(basename "$PROFILE_DIR")-package.json.$stamp.bak"

python3 - "$PROFILE_DIR/package.json" "$BUNDLE_DIR" <<'PY'
import json, sys, pathlib
p = pathlib.Path(sys.argv[1]); bundle = sys.argv[2]
d = json.loads(p.read_text())
d.setdefault('dependencies', {})['dsh-vdesk'] = f'link:{bundle}'
bundles = d.setdefault('dsh', {}).setdefault('profile', {}).setdefault('bundles', [])
if 'dsh-vdesk' not in bundles:
    bundles.append('dsh-vdesk')
p.write_text(json.dumps(d, ensure_ascii=False, indent=2) + '\n')
PY
ln -sfn "$BUNDLE_DIR" "$PROFILE_DIR/node_modules/dsh-vdesk"
echo "registered dsh-vdesk in $PROFILE_DIR"
echo " （若插件未热生效，重启 dsh web 后生效）"
