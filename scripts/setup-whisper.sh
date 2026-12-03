#!/usr/bin/env bash
# 安装歌词 AI 对齐所需的本地 whisper.cpp 可执行文件与模型。
# 按项目约定：二进制和模型都放在 ~/.zdmusic/，不进 DMG，按需下载。
set -euo pipefail

DEST_BIN_DIR="$HOME/.zdmusic/bin/whisper"
DEST_MODEL_DIR="$HOME/.zdmusic/models"
MODEL="${ZD_WHISPER_MODEL_NAME:-ggml-base.bin}"
MODEL_URL="https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/${MODEL}"
SRC_URL="https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/refs/heads/master"

mkdir -p "$DEST_BIN_DIR" "$DEST_MODEL_DIR"

# 1. 可执行文件：优先复用系统里已有的 whisper-cli / whisper
find_existing() {
  for name in whisper-cli whisper; do
    if command -v "$name" >/dev/null 2>&1; then
      command -v "$name"
      return 0
    fi
  done
  for path in /opt/homebrew/bin/whisper-cli /usr/local/bin/whisper-cli; do
    if [[ -x "$path" ]]; then printf '%s\n' "$path"; return 0; fi
  done
  return 1
}

if [[ -x "$DEST_BIN_DIR/whisper-cli" ]]; then
  echo "whisper-cli 已存在：$DEST_BIN_DIR/whisper-cli"
elif existing=$(find_existing); then
  # 动态链接版本要连 dylib 一起带上，所以整目录复制
  cp -a "$(dirname "$existing")/." "$DEST_BIN_DIR/"
  chmod +x "$DEST_BIN_DIR/whisper-cli"
  echo "已复制系统 whisper 运行环境：$existing"
else
  echo "未找到 whisper-cli，从源码构建（需要 Xcode Command Line Tools）…"
  if ! command -v cmake >/dev/null 2>&1; then
    echo "cmake 缺失，尝试通过 pip 安装…"
    python3 -m pip install --quiet cmake
    cmake_bin=$(python3 -c "import cmake,os;print(os.path.join(os.path.dirname(cmake.__file__),'data','bin'))")
    export PATH="$cmake_bin:$PATH"
  fi
  build_dir=$(mktemp -d /tmp/zd-whisper-XXXXXX)
  trap 'rm -rf "$build_dir"' EXIT
  curl -L --retry 3 -o "$build_dir/src.tar.gz" "$SRC_URL"
  tar -xzf "$build_dir/src.tar.gz" -C "$build_dir" --strip-components=1
  make -C "$build_dir" -j"$(sysctl -n hw.ncpu 2>/dev/null || echo 4)"
  cp -a "$build_dir/build/bin/." "$DEST_BIN_DIR/"
  chmod +x "$DEST_BIN_DIR/whisper-cli"
fi

# 2. 模型
if [[ -s "$DEST_MODEL_DIR/$MODEL" ]]; then
  echo "模型已存在：$DEST_MODEL_DIR/$MODEL"
else
  echo "下载模型 $MODEL（约 148MB）…"
  curl -L --retry 3 -o "$DEST_MODEL_DIR/$MODEL.part" "$MODEL_URL"
  mv "$DEST_MODEL_DIR/$MODEL.part" "$DEST_MODEL_DIR/$MODEL"
fi

echo "完成。可执行文件：$DEST_BIN_DIR/whisper-cli"
echo "模型：$DEST_MODEL_DIR/$MODEL"
echo "可在歌词面板点「AI 对齐」使用；也可用 ZD_WHISPER_BIN / ZD_WHISPER_MODEL 覆盖路径。"
