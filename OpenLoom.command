#!/bin/bash
# OpenLoom 双击启动（macOS：.command 文件在 Finder 双击即跑）
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "$DIR/start.sh" "$@"
