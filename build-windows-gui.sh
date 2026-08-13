#!/usr/bin/env bash
# =============================================================================
# Build the DeepSeek Harness Windows GUI (portable exe + zip) from source.
#
# Prereqs on the build machine (any OS): Node.js >= 24, pnpm (corepack), curl,
# unzip, ~15 GB free disk. Linux is recommended; the repo's own CI also builds
# on macOS. Windows hosts work too (paths below use POSIX; run via Git Bash).
#
# Output: dist/DeepSeek-Harness-portable-<ver>-x64.exe (single-file portable)
#         dist/DeepSeek Harness-<ver>-x64.zip            (unpacked folder)
#
# NOTE: building the NSIS *installer* additionally requires wine on Linux/macOS
# (electron-builder uses it to extract the uninstaller). The portable exe and
# zip are produced without wine and need no installation.
# =============================================================================
set -euo pipefail

# Where this script lives → repo root two levels up (script is in dsh-gui/).
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GUI_DIR="$HERE"
REPO_ROOT="$(cd "$HERE/.." && pwd)/deepseek-harness"
[ -d "$REPO_ROOT" ] || REPO_ROOT="$(cd "$HERE/../.." && pwd)/deepseek-harness"
[ -f "$REPO_ROOT/package.json" ] || { echo "repo root not found at $REPO_ROOT"; exit 1; }

# pnpm through corepack with a writable cache (fixes sandbox/root-owned caches).
export COREPACK_HOME="${COREPACK_HOME:-$GUI_DIR/.corepack-cache}"
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-$GUI_DIR/.cache}"
export ELECTRON_BUILDER_CACHE="${ELECTRON_BUILDER_CACHE:-$GUI_DIR/.cache/electron-builder}"
export electron_config_cache="${electron_config_cache:-$GUI_DIR/.electron-cache}"
# Faster Electron downloads in CN networks:
# export ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
# export ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/"

NODE_MAJOR="24"
NODE_VERSION="${NODE_VERSION:-}"   # e.g. 24.19.0; auto-detected when empty

log() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }

cd "$REPO_ROOT"

log "1/6 install workspace dependencies"
pnpm install --frozen-lockfile

log "2/6 build lib + web frontend"
pnpm run build

log "3/6 stage Windows runtime closure (win32 natives + web dist)"
# Temporary win32 override, mirroring scripts/wine-windows-gates.sh (reverted after).
# NOTE: the shared-workspace-lockfile deploy (NOT --legacy) is mandatory here:
# legacy deploy re-resolves semver ranges from the registry and drifted koffi to
# 3.1.4 (win32 binary cross-compiled with Clang, untested by CI), crashing the
# folder-dialog worker on Windows. The shared-lockfile path pins every package
# to the frozen lockfile (koffi 3.1.1 etc.). injectWorkspacePackages + the
# override keeps it non-legacy; auto-install-peers=true matches the lockfile's
# recorded setting.
cp pnpm-workspace.yaml "$GUI_DIR/.pnpm-workspace.yaml.bak"
cat >> pnpm-workspace.yaml << 'EOF'

nodeLinker: hoisted
supportedArchitectures:
  os: [current, win32]
  cpu: [current, x64]
injectWorkspacePackages: true
forceLegacyDeploy: false
EOF
rm -rf "$GUI_DIR/runtime"
pnpm --filter @deepseek-ai/dsh deploy --prod \
  --config.node-linker=hoisted \
  --config.auto-install-peers=true \
  --config.link-workspace-packages=true \
  "$GUI_DIR/runtime"
cp "$GUI_DIR/.pnpm-workspace.yaml.bak" pnpm-workspace.yaml
rm -f "$GUI_DIR/.pnpm-workspace.yaml.bak"

log "4/6 complete the runtime closure (vendored peers + native artifacts)"
RUNTIME="$GUI_DIR/runtime"
# Vendored packages that pnpm deploy leaves out (link: overrides); the frozen
# deploy injects cosmokit/schemastery already, so copy defensively (idempotent).
for pair in \
  "vendor/cosmokit@cosmokit" \
  "vendor/schemastery@schemastery" \
  "vendor/group@cordis-plugin-group" \
  "vendor/logger-console@cordis-plugin-logger-console" ; do
  src="${pair%@*}"; name="${pair#*@}"
  [ -d "$REPO_ROOT/$src/lib" ] || { echo "vendor $name missing (built?)"; exit 1; }
  rm -rf "$RUNTIME/node_modules/@deepseek-ai/$name"
  mkdir -p "$RUNTIME/node_modules/@deepseek-ai/$name"
  (cd "$REPO_ROOT/$src" && tar --exclude=node_modules --exclude=src --exclude=tests \
     --exclude='*.tsbuildinfo' --exclude=tsconfig.json -cf - lib package.json \
     | tar -C "$RUNTIME/node_modules/@deepseek-ai/$name" -xf -)
done
# Workspace peerDependencies the prod deploy drops; copy from built workspace.
RUNTIME_NM="$RUNTIME/node_modules/@deepseek-ai"
grep -rhoE "from ['\"]@deepseek-ai/[a-z0-9-]+" "$RUNTIME_NM"/*/lib/*.js 2>/dev/null \
  | sed "s/from ['\"]//" | sort -u > "$GUI_DIR/.missing-imports.txt"
for pkg in $(comm -23 "$GUI_DIR/.missing-imports.txt" \
    <(ls "$RUNTIME_NM" | sed 's/^/@deepseek-ai\//' | sort)); do
  name="${pkg#@deepseek-ai/}"
  src=$(grep -rl "\"name\": \"$pkg\"" "$REPO_ROOT"/packages/*/*/package.json 2>/dev/null | head -1 || true)
  [ -n "$src" ] || { echo "warning: no source for $pkg"; continue; }
  sdir="$(dirname "$src")"
  rm -rf "$RUNTIME_NM/$name"; mkdir -p "$RUNTIME_NM/$name"
  (cd "$sdir" && tar --exclude=node_modules --exclude=src --exclude=tests \
     --exclude='*.tsbuildinfo' --exclude=tsconfig.json -cf - lib package.json cordis.patch.yml \
     | tar -C "$RUNTIME_NM/$name" -xf -) || true
done
rm -f "$GUI_DIR/.missing-imports.txt"
# Remove any remaining symlinks (electron-builder/NSIS choke on dangling links).
find "$RUNTIME" -type l -delete 2>/dev/null || true

log "4a/6 apply the CJK directory-picker fix to the built worker"
# The built worker bundle inlines readUtf16; ensure it scans UTF-16 code units
# (byte-wise scan truncates Chinese paths whose low byte is 0).
node "$GUI_DIR/scripts/patch-worker-cjk.js" \
  "$RUNTIME/node_modules/@deepseek-ai/dsh-host-directory-picker-native/lib/worker.cjs"

log "4b/6 slim the runtime for fast Windows cold start"
# Windows Defender scans every file on first access and Node parses every
# module: halving the file count and dropping cross-platform binaries cuts the
# dominant cold-start costs. Only x64-relevant artifacts and runtime files stay.
rm -rf "$RUNTIME/node_modules/node-pty/prebuilds/win32-arm64" 2>/dev/null || true
find "$RUNTIME" -type f \( -name '*.d.ts' -o -name '*.map' -o -name 'README*' \
  -o -name 'CHANGELOG*' -o -name 'LICENSE*' -o -name '*NOTICE*' \) -delete 2>/dev/null || true

log "5/6 bundle Windows node.exe"
mkdir -p "$GUI_DIR/node"
if [ -z "$NODE_VERSION" ]; then
  NODE_VERSION=$(curl -s https://nodejs.org/dist/index.json \
    | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).find(r=>r.version.startsWith('v$NODE_MAJOR.')).version))")
fi
ZIP="/tmp/node-$NODE_VERSION-win-x64.zip"
if [ ! -f "$ZIP" ]; then
  curl -fsSL --retry 3 -o "$ZIP" "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-win-x64.zip"
fi
rm -rf /tmp/node-win-x64 && unzip -q -o "$ZIP" -d /tmp/node-win-x64
cp /tmp/node-win-x64/node-$NODE_VERSION-win-x64/node.exe "$GUI_DIR/node/node.exe"

log "6/6 package for Windows (portable exe + zip)"
cd "$GUI_DIR"
if [ ! -d node_modules/electron ]; then
  pnpm add -D electron electron-builder
  electron_config_cache="$GUI_DIR/.electron-cache" node node_modules/electron/install.js
fi
XDG_CACHE_HOME="$GUI_DIR/.cache" \
ELECTRON_BUILDER_CACHE="$GUI_DIR/.cache/electron-builder" \
electron_config_cache="$GUI_DIR/.electron-cache" \
node_modules/.bin/electron-builder --win --x64 \
  --config.win.signAndEditExecutable=false \
  --config.win.target=portable \
  --config.portable.artifactName='DeepSeek-Harness-portable-${version}-${arch}.exe'
node_modules/.bin/electron-builder --win --x64 \
  --config.win.signAndEditExecutable=false \
  --config.win.target=zip

log "done. Artifacts in $GUI_DIR/dist/:"
ls -la "$GUI_DIR/dist/"*.exe "$GUI_DIR/dist/"*.zip 2>/dev/null || true
