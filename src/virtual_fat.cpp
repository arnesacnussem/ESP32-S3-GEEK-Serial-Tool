#include "virtual_fat.h"
#include <string.h>

namespace {
void put16(uint8_t* p, uint16_t n) { p[0] = n; p[1] = n >> 8; }
void put32(uint8_t* p, uint32_t n) { put16(p, n); put16(p + 2, n >> 16); }
}
void VirtualFat::clear() { count_ = 0; next_ = 2; }
bool VirtualFat::add(const char name[11], uint32_t size) {
  uint32_t clusters = (static_cast<uint64_t>(size) + 2047) / 2048;
  uint32_t maxClusters = (kSectors - kDataSector) / kClusterSectors;
  if (count_ >= kMaxFiles || next_ - 2 + clusters > maxClusters) return false;
  Entry& e = files_[count_++]; memcpy(e.name, name, 11); e.size = size;
  e.first = clusters ? next_ : 0; e.clusters = clusters; next_ += clusters;
  return true;
}
int VirtualFat::sector(uint32_t lba, uint8_t* out, ReadFile readFile, void* context) const {
  memset(out, 0, kSectorSize);
  if (lba == 0) {
    out[0] = 0xeb; out[1] = 0x3c; out[2] = 0x90; memcpy(out + 3, "MSDOS5.0", 8);
    put16(out + 11, 512); out[13] = kClusterSectors; put16(out + 14, 1); out[16] = 2;
    put16(out + 17, 512); put16(out + 19, kSectors); out[21] = 0xf8;
    put16(out + 22, kFatSectors); put16(out + 24, 32); put16(out + 26, 64);
    out[36] = 0x80; out[38] = 0x29; put32(out + 39, 0x4753454b);
    memcpy(out + 43, "NO NAME    ", 11); memcpy(out + 54, "FAT16   ", 8);
    out[510] = 0x55; out[511] = 0xaa; return 0;
  }
  if (lba < 1 + 2 * kFatSectors) {
    uint32_t base = ((lba - 1) % kFatSectors) * 256;
    for (uint32_t i = 0; i < 256; ++i) {
      uint32_t cluster = base + i; uint16_t v = cluster == 0 ? 0xfff8 : cluster == 1 ? 0xffff : 0;
      for (size_t j = 0; cluster >= 2 && j < count_; ++j) {
        const Entry& e = files_[j];
        if (e.clusters && cluster >= e.first && cluster < e.first + e.clusters) {
          v = cluster + 1 == e.first + e.clusters ? 0xffff : cluster + 1; break;
        }
      }
      put16(out + 2 * i, v);
    }
    return 0;
  }
  if (lba < kDataSector) {
    uint32_t start = (lba - 1 - 2 * kFatSectors) * 16;
    for (unsigned i = 0; i < 16 && start + i < count_; ++i) {
      const Entry& e = files_[start + i]; uint8_t* p = out + i * 32;
      memcpy(p, e.name, 11); p[11] = 0x21; put16(p + 26, e.first); put32(p + 28, e.size);
    }
    return 0;
  }
  uint32_t rel = lba - kDataSector, cluster = rel / kClusterSectors + 2;
  for (size_t i = 0; i < count_; ++i) {
    const Entry& e = files_[i];
    if (e.clusters && cluster >= e.first && cluster < e.first + e.clusters) {
      uint32_t pos = (cluster - e.first) * 2048 + (rel % kClusterSectors) * 512;
      if (pos >= e.size) return 0;
      size_t n = e.size - pos; if (n > 512) n = 512;
      if (!readFile || readFile(context, i, pos, out, n) != static_cast<int>(n)) return -1;
      return 0;
    }
  }
  return 0;
}
int VirtualFat::read(uint32_t lba, uint32_t offset, void* buffer, uint32_t len, ReadFile readFile, void* context) const {
  if (offset >= 512 || static_cast<uint64_t>(lba) * 512 + offset + len > static_cast<uint64_t>(kSectors) * 512) return -1;
  uint8_t block[512]; uint8_t* dst = static_cast<uint8_t*>(buffer); uint32_t left = len;
  while (left) {
    if (sector(lba, block, readFile, context) < 0) return -1;
    uint32_t n = 512 - offset; if (n > left) n = left;
    memcpy(dst, block + offset, n); dst += n; left -= n; ++lba; offset = 0;
  }
  return len;
}
