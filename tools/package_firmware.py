"""Package a PlatformIO geek build for GitHub Releases and Web Serial."""
import hashlib
import json
from pathlib import Path
import sys

if len(sys.argv) != 4:
    sys.exit("Usage: python tools/package_firmware.py TAG BOOT_APP0_BIN OUTPUT_DIR")

tag, boot_app, output = sys.argv[1:]
build = Path(".pio/build/geek")
dest = Path(output)
dest.mkdir(parents=True, exist_ok=True)
app = (build / "firmware.bin").read_bytes()
table = (build / "partitions.bin").read_bytes()
fs = (build / "littlefs.bin").read_bytes()
if any(p.is_file() and p.name != ".gitkeep" for p in Path("data").rglob("*")):
    sys.exit("Only package an empty LittleFS image. Clean data/ and rebuild buildfs.")
if len(fs) != 0xcf0000 or len(table) != 0xc00:
    sys.exit("Unexpected partition layout")
factory = bytearray(b"\xff" * 0x1000000)
for offset, end, data in [
    (0, 0x8000, (build / "bootloader.bin").read_bytes()),
    (0x8000, 0x9000, table),
    (0xe000, 0x10000, Path(boot_app).read_bytes()),
    (0x10000, 0x310000, app),
    (0x310000, 0x1000000, fs),
]:
    if not 0 < len(data) <= end - offset:
        sys.exit(f"Invalid image size at {offset:#x}")
    factory[offset:offset + len(data)] = data

manifest = {"tag": tag, "partitionMd5": hashlib.md5(table).hexdigest()}
checksums = []
for mode, data in [("update", app), ("factory", factory)]:
    name = f"geek-{mode}.bin"
    (dest / name).write_bytes(data)
    sha = hashlib.sha256(data).hexdigest()
    manifest[mode] = {"name": name, "size": len(data), "sha256": sha,
                      "md5": hashlib.md5(data).hexdigest()}
    checksums.append(f"{sha}  {name}\n")
(dest / "SHA256SUMS").write_text("".join(checksums))
Path("web/firmware.json").write_text(json.dumps(manifest, indent=2) + "\n")
