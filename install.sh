#!/usr/bin/env bash
# Light Space installer — no sudo, no npm dependencies.
#
#   curl -fsSL https://raw.githubusercontent.com/ninvfeng/lightspace/main/install.sh | bash
#
# or from a local checkout:  ./install.sh
#
# Environment overrides:
#   LIGHTSPACE_INSTALL_DIR  where the code lives          (default: ~/.lightspace/app)
#   LIGHTSPACE_BIN_DIR      where the `lightspace` link goes (default: ~/.local/bin)
#   LIGHTSPACE_REPO         git URL to clone               (default: https://github.com/ninvfeng/lightspace.git)
#   LIGHTSPACE_REF          branch / tag to check out      (default: main)
#   LIGHTSPACE_NO_SETUP=1   skip launching `lightspace setup` at the end
set -euo pipefail

REPO_URL="${LIGHTSPACE_REPO:-https://github.com/ninvfeng/lightspace.git}"
REF="${LIGHTSPACE_REF:-main}"
INSTALL_DIR="${LIGHTSPACE_INSTALL_DIR:-$HOME/.lightspace/app}"
BIN_DIR="${LIGHTSPACE_BIN_DIR:-$HOME/.local/bin}"
MIN_NODE=24

say()  { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die()  { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

os="$(uname -s)"
pkg_hint() {
  if [ "$os" = "Darwin" ]; then echo "brew install $1"; else echo "sudo apt install -y $1   # 或 dnf / pacman / apk"; fi
}

say "检查运行依赖"
if ! command -v node >/dev/null 2>&1; then
  die "未安装 Node.js（需要 >= ${MIN_NODE}）。推荐：curl -fsSL https://fnm.vercel.app/install | bash && fnm install ${MIN_NODE}"
fi
node_major="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$node_major" -lt "$MIN_NODE" ]; then
  die "Node.js 版本过低（当前 $(node -v)，需要 >= ${MIN_NODE}）。可用 fnm / nvm 安装：fnm install ${MIN_NODE} && fnm use ${MIN_NODE}"
fi
ok "Node.js $(node -v)"
if command -v tmux >/dev/null 2>&1; then
  ok "$(tmux -V)"
else
  warn "未安装 tmux（启动前需要）：$(pkg_hint tmux)"
fi

# Use the checkout this script lives in, if any; otherwise clone / update INSTALL_DIR.
SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi
if [ -n "$SCRIPT_DIR" ] && [ -x "$SCRIPT_DIR/bin/lightspace" ] && [ -f "$SCRIPT_DIR/src/cli.mjs" ]; then
  APP_DIR="$SCRIPT_DIR"
  say "使用当前目录的代码：$APP_DIR"
else
  command -v git >/dev/null 2>&1 || die "需要 git：$(pkg_hint git)"
  APP_DIR="$INSTALL_DIR"
  if [ -d "$APP_DIR/.git" ]; then
    say "更新 $APP_DIR"
    git -C "$APP_DIR" fetch --depth 1 origin "$REF"
    git -C "$APP_DIR" checkout -q FETCH_HEAD
  else
    say "下载 Light Space 到 $APP_DIR"
    mkdir -p "$(dirname "$APP_DIR")"
    git clone --depth 1 --branch "$REF" "$REPO_URL" "$APP_DIR"
  fi
fi

say "安装命令 lightspace → $BIN_DIR"
mkdir -p "$BIN_DIR"
chmod +x "$APP_DIR/bin/lightspace" "$APP_DIR/bin/lightspace-boot" 2>/dev/null || true
ln -sf "$APP_DIR/bin/lightspace" "$BIN_DIR/lightspace"
ok "$BIN_DIR/lightspace"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    warn "$BIN_DIR 不在 PATH 中，请把下面这行加入 ~/.bashrc 或 ~/.zshrc："
    printf '      export PATH="%s:$PATH"\n' "$BIN_DIR"
    export PATH="$BIN_DIR:$PATH"
    ;;
esac

echo
if [ "${LIGHTSPACE_NO_SETUP:-}" = "1" ]; then
  say "安装完成。运行 lightspace setup 开始初始化。"
  exit 0
fi
if [ -r /dev/tty ] && [ -w /dev/tty ]; then
  say "安装完成，开始初始化（检查 CLI → 选主 Agent → 扫码绑微信 → 启动）"
  exec "$BIN_DIR/lightspace" setup < /dev/tty > /dev/tty
fi
say "安装完成。在终端中运行：lightspace setup"
