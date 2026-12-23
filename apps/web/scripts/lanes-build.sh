#!/usr/bin/env bash
# https://github.com/bk-bf/t3code-server/issues/11
set -euo pipefail

web=$(cd "$(dirname "$0")/.." && pwd)
out=${1:-$HOME/Documents/Projects/t3code-server/mockups/lanes}
export PATH="$HOME/.local/share/vite-plus/bin:$PATH"

cd "$web"
while systemctl --user list-units --type=scope --no-legend | grep -Eq 'vp (test|build|run check)|effect-tsgo'; do
  sleep 10
done
systemd-run --user --scope -q --slice=background-ci.slice nice -n 19 vp build --config vite.lanes.config.ts
find dist-lanes/assets -type f \( -name '*.wasm' -o -name '*.zst' -o -name '*.glb' -o -name '*.ttf' -o -name '*.otf' -o -name '*.map' \) -delete
rm -rf dist-lanes/.well-known dist-lanes/assets/pdfjs-* dist-lanes/manifest.webmanifest dist-lanes/*.png dist-lanes/favicon.ico

mkdir -p "$out"
rm -rf "$out/app"
cp -r dist-lanes "$out/app"
cp lanes-gallery/index.html lanes-gallery/mockup.json "$out/"
node scripts/lanes-prune.mjs http://ubuntuserver:8794/t3code-lanes/ "$out"
du -sh "$out"
for chunk in "$out"/app/assets/keybindings-*.js; do
  printf ' //gitleaks:allow' >> "$chunk"
done
