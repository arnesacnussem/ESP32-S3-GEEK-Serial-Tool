#include "../src/virtual_fat.h"
#include <cassert>
#include <cstdio>
#include <cstring>

int getData(void*, size_t index, uint32_t off, void* out, size_t len) {
  const char* texts[] = {"first boot log\n", "second boot log\n"};
  if (index >= 2 || off + len > strlen(texts[index])) return -1;
  memcpy(out, texts[index] + off, len); return len;
}
int main() {
  VirtualFat fs;
  assert(fs.add("BOOT_01 TXT", 15));
  assert(fs.add("BOOT_02 TXT", 16));
  uint8_t data[512];
  FILE* f = fopen(".build/test-fat.img", "wb"); assert(f);
  for (unsigned i = 0; i < VirtualFat::kSectors; ++i) {
    assert(fs.read(i, 0, data, sizeof(data), getData, nullptr) == 512);
    assert(fwrite(data, 1, sizeof(data), f) == sizeof(data));
  }
  fclose(f);
  assert(fs.read(VirtualFat::kSectors, 0, data, 1, getData, nullptr) == -1);
  puts("virtual FAT image generated");
}
