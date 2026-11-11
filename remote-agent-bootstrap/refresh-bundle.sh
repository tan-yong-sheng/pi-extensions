#!/usr/bin/env bash
# Rebuild ~/magpie-library-bundle.tar.gz from the live magpie library.
# Run this whenever the Library changes here, then ./main.sh --deploy to push.
set -euo pipefail

SRC="$HOME/.config/magpie"
OUT="$HOME/magpie-library-bundle.tar.gz"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "==> Copying library.json + library/ (dereferencing skill symlinks)"
cp "$SRC/library.json" "$TMP/library.json"
mkdir -p "$TMP/library"
cp -rL "$SRC/library/." "$TMP/library/"

echo "==> Stripping machine-local 'projects' entries (paths don't exist on targets)"
python3 - "$TMP/library.json" <<'PY'
import json,sys
p=sys.argv[1]
d=json.load(open(p))
n=len(d.get('projects') or [])
if n:
    d['projects']=[]
    json.dump(d,open(p,'w'),indent=2,ensure_ascii=False)
    print(f"    cleared {n} project entries")
PY

echo "==> Writing $OUT"
tar -czf "$OUT" -C "$TMP" library.json library
ls -lh "$OUT"
echo "==> Done. Next: ./main.sh --deploy (or ./main.sh --emit-plan for a reviewable plan file)"
