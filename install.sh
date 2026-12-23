#!/usr/bin/env bash
# 把 LTFG-VK 装进 Decky 插件目录并重启 plugin_loader（需 root）
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
DEST="${DEST:-$HOME/homebrew/plugins/LTFG-VK}"

if [ ! -f "$HERE/dist/index.js" ]; then
  echo "[!] 缺少构建产物 dist/index.js，先跑：pnpm install && pnpm run build"
  exit 1
fi

rm -rf "$DEST"
mkdir -p "$DEST"
cp -a "$HERE/plugin.json" "$HERE/package.json" "$HERE/main.py" "$DEST/"
cp -a "$HERE/dist" "$DEST/dist"
chown -R root:root "$DEST" 2>/dev/null || true
chmod -R a+rX "$DEST"
echo "[*] 已安装到 $DEST"

systemctl restart plugin_loader && echo "[*] plugin_loader 已重启"
