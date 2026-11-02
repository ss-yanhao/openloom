#!/bin/bash
# OpenLoom 一键启动（清洗 shell 环境污染，如 NODE_OPTIONS / ELECTRON_RUN_AS_NODE）
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 参数防呆（2026-10-23）：--disable-gpu 会让整个窗口退回软件合成，
# 表现就是「浏览网页卡顿」——排查时极易误判成渲染有 bug。
# 除非显式 OL_ALLOW_SOFTWARE_GPU=1（截图/排障），否则一律剔除并提示。
ARGS=()
for a in "$@"; do
  case "$a" in
    --disable-gpu|--disable-gpu-compositing|--disable-software-rasterizer|--use-gl=swiftshader)
      if [ "${OL_ALLOW_SOFTWARE_GPU:-0}" = "1" ]; then
        ARGS+=("$a")
      else
        echo "[start] 已忽略 $a —— 它会让页面退回软件渲染（卡顿）。确实需要请用 OL_ALLOW_SOFTWARE_GPU=1 ./start.sh ..." >&2
      fi ;;
    *) ARGS+=("$a") ;;
  esac
done

exec env -u NODE_OPTIONS -u NODE_PATH -u ELECTRON_RUN_AS_NODE \
  "$DIR/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" "$DIR" "${ARGS[@]}"
