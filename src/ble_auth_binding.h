#pragma once

#include <stdint.h>
#include <string.h>

// Associates a GAP authentication result with the sole accepted GATT peer.
// GAP auth-complete events have no GATT connection id, so a pre-connect result
// may be held briefly and consumed once by an exact BDA match. In ESP-IDF 4.4.7,
// AUTH_CMPL.addr_type comes from BTM_ReadDevInfo (BTM's device/inquiry records),
// while GATTS_CONNECT.ble_addr_type comes from the L2CAP link control block.
// They are diagnostic metadata from different layers, not a comparable identity
// key. No address normalization or RPA-to-identity mapping is attempted. GAP
// supplies no connection id, so a delayed same-BDA event arriving after a
// disconnect cannot be distinguished perfectly from a fresh pre-connect event;
// the one-shot 1 s cache and lifecycle clears bound that ambiguity.
class BleAuthBinding {
 public:
  // Bounds the callback-order cache; it is discarded on disconnect/new connect.
  static constexpr uint32_t kPendingAuthTtlMs = 1000;

  enum class AuthResult { Ignored, Cached, Applied, AppliedAddressTypeDifferent, Rejected };

  AuthResult connected(uint16_t connection, const uint8_t address[6], uint8_t linkAddressType,
                       uint32_t now, uint8_t requiredMode) {
    bool fresh = hasPending_ &&
                 static_cast<uint32_t>(now - pendingAt_) < kPendingAuthTtlMs;
    bool modeMatches = (pendingAuthMode_ & requiredMode) == requiredMode;
    bool addressMatches = hasPending_ && sameAddress(address, pendingAddress_);
    bool typeMatches = pendingAuthAddressType_ == linkAddressType;
    bool usePending = fresh && modeMatches && addressMatches;
    clearPending();
    memcpy(currentAddress_, address, sizeof(currentAddress_));
    currentLinkAddressType_ = linkAddressType;
    currentConnection_ = connection;
    hasCurrent_ = true;
    authorized_ = usePending;
    if (!authorized_) return AuthResult::Ignored;
    return typeMatches ? AuthResult::Applied : AuthResult::AppliedAddressTypeDifferent;
  }

  AuthResult authenticationComplete(const uint8_t address[6], uint8_t authAddressType,
                                    bool success, uint8_t authMode, uint8_t requiredMode,
                                    uint32_t now) {
    bool policyValid = success && (authMode & requiredMode) == requiredMode;
    if (!policyValid) {
      clearPending();
      if (hasCurrent_ && sameAddress(address, currentAddress_)) authorized_ = false;
      return AuthResult::Rejected;
    }

    if (hasCurrent_) {
      clearPending();
      if (sameAddress(address, currentAddress_)) {
        authorized_ = true;
        return authAddressType == currentLinkAddressType_
                   ? AuthResult::Applied : AuthResult::AppliedAddressTypeDifferent;
      }
      return AuthResult::Ignored;
    }

    memcpy(pendingAddress_, address, sizeof(pendingAddress_));
    pendingAuthAddressType_ = authAddressType;
    pendingAuthMode_ = authMode;
    pendingAt_ = now;
    hasPending_ = true;
    return AuthResult::Cached;
  }

  void disconnected(uint16_t connection, const uint8_t address[6]) {
    if (hasPending_ && sameAddress(address, pendingAddress_)) clearPending();
    if (hasCurrent_ && currentConnection_ == connection && sameAddress(address, currentAddress_)) {
      hasCurrent_ = false;
      authorized_ = false;
      currentConnection_ = 0;
      currentLinkAddressType_ = 0;
      memset(currentAddress_, 0, sizeof(currentAddress_));
    }
  }

  void clearPending() {
    hasPending_ = false;
    pendingAt_ = 0;
    pendingAuthAddressType_ = 0;
    pendingAuthMode_ = 0;
    memset(pendingAddress_, 0, sizeof(pendingAddress_));
  }

  void clearCurrentAuthorization() { authorized_ = false; }

  bool authorized(uint16_t connection) const {
    return hasCurrent_ && currentConnection_ == connection && authorized_;
  }

 private:
  static bool sameAddress(const uint8_t a[6], const uint8_t b[6]) {
    return memcmp(a, b, 6) == 0;
  }

  uint8_t currentAddress_[6] = {};
  uint8_t pendingAddress_[6] = {};
  uint8_t currentLinkAddressType_ = 0, pendingAuthAddressType_ = 0, pendingAuthMode_ = 0;
  uint16_t currentConnection_ = 0;
  uint32_t pendingAt_ = 0;
  bool hasCurrent_ = false, hasPending_ = false, authorized_ = false;
};
