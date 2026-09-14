#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="${T3CODE_INSTALL_DIR:-${HOME}/.local/opt/t3code-dev}"
BIN_DIR="${HOME}/.local/bin"
APPLICATIONS_DIR="${HOME}/.local/share/applications"

cd "$ROOT_DIR"

echo "Installing/updating dependencies..."
corepack pnpm install --frozen-lockfile

echo "Building the Linux desktop AppImage..."
corepack pnpm run dist:desktop:linux

APPIMAGE="$(find "$ROOT_DIR/release" -maxdepth 1 -type f -name '*.AppImage' -printf '%T@ %p\n' 2>/dev/null \
  | sort -nr | head -n 1 | cut -d' ' -f2-)"
if [[ -z "$APPIMAGE" || ! -f "$APPIMAGE" ]]; then
  echo "No Linux AppImage was produced in $ROOT_DIR/release." >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR" "$BIN_DIR" "$APPLICATIONS_DIR"
cp -- "$APPIMAGE" "$INSTALL_DIR/t3code-dev.AppImage"
chmod +x "$INSTALL_DIR/t3code-dev.AppImage"

# Extract AppImage so FUSE (libfuse2) is not required on modern Ubuntu/Debian
rm -rf "$INSTALL_DIR/squashfs-root"
(cd "$INSTALL_DIR" && ./t3code-dev.AppImage --appimage-extract >/dev/null)

cat > "$BIN_DIR/t3code-dev" <<'EOF'
#!/usr/bin/env bash
INSTALL_DIR="${T3CODE_INSTALL_DIR:-${HOME}/.local/opt/t3code-dev}"
if [[ -x "$INSTALL_DIR/squashfs-root/AppRun" ]]; then
  exec "$INSTALL_DIR/squashfs-root/AppRun" "$@"
else
  exec "$INSTALL_DIR/t3code-dev.AppImage" --appimage-extract-and-run "$@"
fi
EOF
chmod +x "$BIN_DIR/t3code-dev"
ln -sfn t3code-dev "$BIN_DIR/t3code"

# Keep the launcher icon independent of the worktree so it remains usable after
# rebuilding or switching branches. Install standard sizes for GTK/GNOME compatibility.
ICON_SOURCE="$ROOT_DIR/assets/dev/blueprint-universal-1024.png"
PIXMAPS_DIR="${HOME}/.local/share/pixmaps"
mkdir -p "$PIXMAPS_DIR"
for size in 16 22 24 32 48 64 128 256 512; do
  size_dir="${HOME}/.local/share/icons/hicolor/${size}x${size}/apps"
  mkdir -p "$size_dir"
  if command -v convert >/dev/null 2>&1; then
    convert "$ICON_SOURCE" -resize "${size}x${size}" "$size_dir/t3code-dev.png"
  else
    cp -- "$ICON_SOURCE" "$size_dir/t3code-dev.png"
  fi
  ln -sfn t3code-dev.png "$size_dir/t3code.png"
done

if command -v convert >/dev/null 2>&1; then
  convert "$ICON_SOURCE" -resize 128x128 "$PIXMAPS_DIR/t3code-dev.png"
else
  cp -- "$ICON_SOURCE" "$PIXMAPS_DIR/t3code-dev.png"
fi
ln -sfn t3code-dev.png "$PIXMAPS_DIR/t3code.png"

command -v gtk-update-icon-cache >/dev/null 2>&1 \
  && gtk-update-icon-cache -f -t "${HOME}/.local/share/icons/hicolor" >/dev/null 2>&1 || true

cat > "$APPLICATIONS_DIR/t3code-dev.desktop" <<EOF
[Desktop Entry]
Name=T3 Code (Dev)
Comment=T3 Code development build from the ${ROOT_DIR##*/} branch
Exec=$BIN_DIR/t3code-dev %U
Icon=t3code-dev
Terminal=false
Type=Application
Categories=Development;Utility;
StartupWMClass=t3code
StartupNotify=true
EOF

chmod 644 "$APPLICATIONS_DIR/t3code-dev.desktop"
ln -sfn t3code-dev.desktop "$APPLICATIONS_DIR/t3code.desktop"
command -v update-desktop-database >/dev/null 2>&1 \
  && update-desktop-database "$APPLICATIONS_DIR" >/dev/null 2>&1 || true

echo
echo "Installed:"
echo "  command: $BIN_DIR/t3code-dev (and $BIN_DIR/t3code)"
echo "  launcher: $APPLICATIONS_DIR/t3code-dev.desktop"
echo
echo "The desktop launcher is available in the application overview."
