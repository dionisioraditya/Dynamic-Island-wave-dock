#!/usr/bin/env bash
set -euo pipefail

UUID="liquid-island@wave-dock.github.io"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

mkdir -p "$HOME/.local/share/gnome-shell/extensions"
rm -rf "$DEST"
mkdir -p "$DEST"

cp "$SRC_DIR/metadata.json" \
   "$SRC_DIR/extension.js" \
   "$SRC_DIR/theme.js" \
   "$SRC_DIR/services.js" \
   "$SRC_DIR/island.js" \
   "$SRC_DIR/dock.js" \
   "$SRC_DIR/stylesheet.css" \
   "$DEST/"

if [ -d "$SRC_DIR/sounds" ]; then
    cp -r "$SRC_DIR/sounds" "$DEST/"
fi

gnome-extensions enable "$UUID" 2>/dev/null || true

echo "Installed to $DEST"
echo "Reload GNOME Shell (X11: Alt+F2 -> r -> Enter, Wayland: log out and back in)."
