#!/usr/bin/env bash
# Remove dsh-vdesk from a DSH profile. Idempotent. Keeps runtime state in /tmp.
set -euo pipefail
PROFILE_DIR="${1:-$HOME/.dsh/profiles/web}"
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -f "$PROFILE_DIR/package.json" ] || { echo "missing profile manifest: $PROFILE_DIR/package.json" >&2; exit 1; }

stamp="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$PROJECT_DIR/backups"
cp "$PROFILE_DIR/package.json" "$PROJECT_DIR/backups/$(basename "$PROFILE_DIR")-package.json.$stamp.bak"

python3 - "$PROFILE_DIR/package.json" <<'PY'
import json, sys, pathlib
p = pathlib.Path(sys.argv[1])
d = json.loads(p.read_text())
d.get('dependencies', {}).pop('dsh-vdesk', None)
prof = d.get('dsh', {}).get('profile', {})
bundles = prof.get('bundles', [])
if 'dsh-vdesk' in bundles:
    prof['bundles'] = [b for b in bundles if b != 'dsh-vdesk']
p.write_text(json.dumps(d, ensure_ascii=False, indent=2) + '\n')
PY
rm -f "$PROFILE_DIR/node_modules/dsh-vdesk"
echo "removed dsh-vdesk from $PROFILE_DIR (restart dsh web or touch cordis.patch.yml to apply)"
