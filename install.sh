#!/usr/bin/env bash
# 把 LTFG-VK 装进 Decky 插件目录并重启 plugin_loader（需 root）
# 注意：sudo 会把 $HOME 重置成 /root，直接拼 $HOME 会装到 /root/homebrew/plugins，
# 所以目标用户按 SUDO_USER 反查家目录。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"

if [ "$(id -u)" -ne 0 ]; then
  echo "[!] 需要 root 权限，请用：sudo ./install.sh"
  exit 1
fi

TARGET_USER="${SUDO_USER:-$(id -un)}"
TARGET_HOME="$(getent passwd "$TARGET_USER" 2>/dev/null | cut -d: -f6 || true)"
if [ -z "${TARGET_HOME:-}" ] || [ ! -d "$TARGET_HOME" ]; then
  echo "[!] 查不到用户 $TARGET_USER 的家目录，请显式指定：sudo DEST=/home/<user>/homebrew/plugins/LTFG-VK ./install.sh"
  exit 1
fi

DEST="${DEST:-$TARGET_HOME/homebrew/plugins/LTFG-VK}"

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
echo "[*] 已安装到 $DEST（目标用户 $TARGET_USER）"

systemctl restart plugin_loader && echo "[*] plugin_loader 已重启"
