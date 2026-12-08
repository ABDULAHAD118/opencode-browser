#!/usr/bin/env bash
# Installs the OpenCode Browser extension, its bridge and its native host.
#
#   ./setup.sh              install / update everything, leave the config alone
#   ./setup.sh --with-config  also register the MCP server in opencode.jsonc
#
# Safe to re-run: it overwrites only the files it owns.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WITH_CONFIG=0
[ "${1:-}" = "--with-config" ] && WITH_CONFIG=1

OC="$HOME/.config/opencode"
BROWSER="$OC/browser"
EXT="$OC/chrome-extension/opencode-browser"
HOST_DIR="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
HOST_NAME="com.opencode.browser"

say()  { printf '\n\033[1;34m==>\033[0m %s\n' "$1"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$1"; }
die()  { printf '\033[1;31mx\033[0m %s\n' "$1" >&2; exit 1; }

command -v node >/dev/null || die "Node.js 20+ is required."
command -v npm  >/dev/null || die "npm is required."
command -v python3 >/dev/null || die "python3 is required."

say "Installing the extension into $EXT"
mkdir -p "$EXT" "$BROWSER" "$HOST_DIR"
cp -R "$HERE/extension/." "$EXT/"

EXT_ID="$(python3 - "$EXT" <<'PY'
import hashlib, sys
digest = hashlib.sha256(sys.argv[1].encode()).hexdigest()[:32]
print("".join(chr(ord("a") + int(c, 16)) for c in digest))
PY
)"
printf '%s\n' "$EXT_ID" > "$EXT/.extension-id"

say "Installing the bridge into $BROWSER"
cp "$HERE/bridge/server.js" "$HERE/bridge/native-host.js" "$HERE/bridge/doctor.js" "$HERE/bridge/package.json" "$BROWSER/"
if [ ! -d "$BROWSER/node_modules/ws" ] || [ "$HERE/bridge/package.json" -nt "$BROWSER/node_modules" ]; then
  ( cd "$BROWSER" && npm install --omit=dev --silent >/dev/null 2>&1 ) || die "npm install failed in $BROWSER"
fi
chmod 755 "$BROWSER/server.js" "$BROWSER/native-host.js" "$BROWSER/doctor.js"

say "Registering the native messaging host"
NODE_BIN="$(command -v node)"
cat > "$BROWSER/native-host" <<EOF
#!/bin/sh
exec "$NODE_BIN" "$BROWSER/native-host.js" "\$@"
EOF
chmod 755 "$BROWSER/native-host"

cat > "$HOST_DIR/$HOST_NAME.json" <<EOF
{
  "name": "$HOST_NAME",
  "description": "OpenCode Browser bridge",
  "path": "$BROWSER/native-host",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXT_ID/"]
}
EOF
chmod 644 "$HOST_DIR/$HOST_NAME.json"

CLI="$(command -v opencode || true)"
[ -n "$CLI" ] || CLI="/Applications/OpenCode.app/Contents/Resources/opencode-cli"
python3 - "$BROWSER/config.json" "$CLI" <<'PY'
import json, sys
path, cli = sys.argv[1], sys.argv[2]
json.dump({"cli": cli}, open(path, "w"), indent=2)
PY

if [ "$WITH_CONFIG" = "1" ]; then
  say "Registering the MCP server in opencode.jsonc"
  python3 - "$OC/opencode.jsonc" "$BROWSER/server.js" <<'PY'
import json, os, shutil, sys, time

cfg_path, server_path = sys.argv[1], sys.argv[2]
backup = cfg_path + ".bak-" + time.strftime("%Y%m%d-%H%M%S")
if os.path.exists(cfg_path):
    shutil.copy(cfg_path, backup)
    try:
        cfg = json.load(open(cfg_path))
    except Exception:
        print("! opencode.jsonc has comments or is not plain JSON; add this by hand:")
        print(json.dumps({"mcp": {"servers": {"browser": {"type": "local", "command": ["node", server_path]}}}}, indent=2))
        sys.exit(0)
else:
    cfg = {}
cfg.setdefault("$schema", "https://opencode.ai/config.json")
cfg.setdefault("mcp", {}).setdefault("servers", {})["browser"] = {
    "type": "local",
    "command": ["node", server_path],
}
with open(cfg_path, "w") as fh:
    json.dump(cfg, fh, indent=2)
    fh.write("\n")
print("config ->", cfg_path)
PY
fi

cat <<EOF

$(printf '\033[1;32m✓\033[0m') Installed.

  extension id : $EXT_ID
  extension    : $EXT
  bridge       : $BROWSER/server.js
  native host  : $HOST_DIR/$HOST_NAME.json

EOF

node "$BROWSER/doctor.js" || true

cat <<EOF
Next:
  1. Restart Chrome. If the extension is not listed, open chrome://extensions,
     enable Developer mode, and load unpacked from $EXT.
  2. Click the extension icon -> Connect. The dot turns green.
  3. Restart OpenCode so the "browser" MCP server is picked up.
  4. Press Cmd+Shift+E for the side panel. First time: click Password, copy it,
     then choose "Use password" in the panel.

Re-run the checks any time with: node "$BROWSER/doctor.js"
EOF
