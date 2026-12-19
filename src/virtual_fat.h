#pragma once
#include <stddef.h>
#include <stdint.h>

// Read-only FAT16 superfloppy, constructed from immutable file metadata.
class VirtualFat {
 public:
  static constexpr uint32_t kSectors = 32768;
  static constexpr uint32_t kSectorSize = 512;
  static constexpr uint32_t kClusterSectors = 4;
  static constexpr uint32_t kFatSectors = 32;
  static constexpr uint32_t kRootSectors = 32;
  static constexpr uint32_t kDataSector = 1 + 2 * kFatSectors + kRootSectors;
  static constexpr size_t kMaxFiles = 256;
  typedef int (*ReadFile)(void*, size_t, uint32_t, void*, size_t);
  struct Entry { char name[11]; uint32_t size; uint16_t first; uint16_t clusters; };
  void clear();
  bool add(const char name[11], uint32_t size);
  int read(uint32_t lba, uint32_t offset, void* buffer, uint32_t len, ReadFile readFile, void* context) const;
  size_t count() const { return count_; }
 private:
  int sector(uint32_t lba, uint8_t* out, ReadFile readFile, void* context) const;
  Entry files_[kMaxFiles] = {};
  size_t count_ = 0;
  uint16_t next_ = 2;
};
