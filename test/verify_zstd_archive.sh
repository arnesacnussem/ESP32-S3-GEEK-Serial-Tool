#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
ZSTD_SRC="$ROOT/.pio/libdeps/geek/ZSTD/src"
if [ ! -d "$ZSTD_SRC" ]; then
  echo "Run PlatformIO geek build first to install the pinned ZSTD dependency." >&2
  exit 1
fi

BUILD=$(mktemp -d "${TMPDIR:-/tmp}/geek-zstd-host.XXXXXX")
trap 'rm -rf "$BUILD"' EXIT HUP INT TERM
OBJECTS=""
for DIR in common compress decompress; do
  for SOURCE in "$ZSTD_SRC/$DIR"/*.c; do
    OBJECT="$BUILD/${DIR}_$(basename "$SOURCE" .c).o"
    gcc -std=c99 -O2 -I"$ZSTD_SRC" -I"$ZSTD_SRC/common" -I"$ZSTD_SRC/compress" \
      -I"$ZSTD_SRC/decompress" -c "$SOURCE" -o "$OBJECT"
    OBJECTS="$OBJECTS $OBJECT"
  done
done
gcc -O2 -I"$ZSTD_SRC" -I"$ZSTD_SRC/common" -I"$ZSTD_SRC/compress" \
  -I"$ZSTD_SRC/decompress" -c "$ZSTD_SRC/decompress/huf_decompress_amd64.S" \
  -o "$BUILD/decompress_huf_decompress_amd64.o"
g++ -std=c++11 -O2 -Wall -Wextra -Werror \
  "$ROOT/test/zstd_archive_fixture.cpp" "$ROOT/src/capture_core.cpp" "$ROOT/src/psram_snapshot.cpp" \
  -I"$ZSTD_SRC" $OBJECTS "$BUILD/decompress_huf_decompress_amd64.o" \
  -o "$BUILD/zstd_archive_fixture"
"$BUILD/zstd_archive_fixture" "$BUILD/generated.gzc"
python3 - "$BUILD/generated.gzc" "$ROOT/web/test/fixtures/zstd-v1.5.5.gzc.b64" <<'PY'
import base64
from pathlib import Path
import sys

generated = Path(sys.argv[1]).read_bytes()
fixture = base64.b64decode(Path(sys.argv[2]).read_text().strip())
if generated != fixture:
    raise SystemExit("Generated Zstd/GZC fixture differs from the browser decoder fixture")
print("PlatformIO Zstd 1.5.5 archive fixture matches the browser test data")
PY
