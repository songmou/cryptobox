#!/usr/bin/env bash
set -euo pipefail

# 平台守卫：此脚本仅适用于 macOS / Linux
OS="$(uname -s)"
case "$OS" in
  Darwin|Linux) ;;
  *)
    echo "错误：run-dev.sh 仅适用于 macOS / Linux。" >&2
    echo "在 Windows 上请使用 scripts/run-dev.ps1。" >&2
    exit 1 ;;
esac

project_dir="$(cd "$(dirname "$0")/.." && pwd)"
cd "$project_dir"

# 保险库目录：第一个参数为 --root，否则使用默认
VAULT="${1:-$HOME/cryptofile}"
if [ "$#" -gt 0 ]; then shift; fi
EXTRA_ARGS=("$@")

# 从当前源码启动，避免误用旧版打包文件或迁移前的虚拟环境入口。
export PYTHONPATH="$project_dir/src${PYTHONPATH:+:$PYTHONPATH}"
if [ -x ".venv/bin/python" ]; then
  CMD=(.venv/bin/python -m cryptobox.main)
elif command -v python3 >/dev/null 2>&1; then
  CMD=(python3 -m cryptobox.main)
else
  echo "错误：未找到 Python 且未构建 cryptobox，请先运行 scripts/build.sh。" >&2
  exit 1
fi

echo "启动 Cryptobox"
echo "  平台   : $OS"
echo "  入口   : ${CMD[*]}"
echo "  保险库 : $VAULT"
echo ""
exec "${CMD[@]}" --root "$VAULT" "${EXTRA_ARGS[@]}"
