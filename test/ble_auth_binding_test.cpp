#include "../src/ble_auth_binding.h"
#include <assert.h>
#include <stdint.h>
#include <stdio.h>

namespace {
constexpr uint8_t kScMitmBond = 0x0d;  // ESP_LE_AUTH_REQ_SC_MITM_BOND
constexpr uint8_t kMitmBond = 0x05;    // Missing Secure Connections bit.
const uint8_t kPeerA[6] = {1, 2, 3, 4, 5, 6};
const uint8_t kPeerB[6] = {6, 5, 4, 3, 2, 1};

void authBeforeConnectBindsOnce() {
  BleAuthBinding binding;
  assert(binding.authenticationComplete(kPeerA, 1, true, kScMitmBond, kScMitmBond, 100) ==
         BleAuthBinding::AuthResult::Cached);
  assert(binding.connected(7, kPeerA, 0, 101, kScMitmBond) ==
         BleAuthBinding::AuthResult::AppliedAddressTypeDifferent);
  assert(binding.authorized(7));
  assert(!binding.authorized(8));
  binding.disconnected(7, kPeerA);
  assert(!binding.authorized(7));
  assert(binding.connected(8, kPeerA, 0, 102, kScMitmBond) ==
         BleAuthBinding::AuthResult::Ignored);
}

void connectBeforeAuthAuthorizesOnlyCurrentConnection() {
  BleAuthBinding binding;
  assert(binding.connected(11, kPeerA, 0, 200, kScMitmBond) ==
         BleAuthBinding::AuthResult::Ignored);
  assert(binding.authenticationComplete(kPeerA, 1, true, kScMitmBond, kScMitmBond, 201) ==
         BleAuthBinding::AuthResult::AppliedAddressTypeDifferent);
  assert(binding.authorized(11));
  assert(!binding.authorized(12));
}

void addressMismatchAndInsufficientPolicyFailClosed() {
  BleAuthBinding binding;
  assert(binding.authenticationComplete(kPeerA, 1, true, kScMitmBond, kScMitmBond, 300) ==
         BleAuthBinding::AuthResult::Cached);
  assert(binding.connected(21, kPeerB, 0, 301, kScMitmBond) ==
         BleAuthBinding::AuthResult::Ignored);  // Consume, do not retain for a later peer.
  binding.disconnected(21, kPeerB);
  assert(binding.connected(22, kPeerA, 0, 302, kScMitmBond) ==
         BleAuthBinding::AuthResult::Ignored);
  binding.disconnected(22, kPeerA);

  assert(binding.connected(23, kPeerA, 0, 303, kScMitmBond) ==
         BleAuthBinding::AuthResult::Ignored);
  assert(binding.authenticationComplete(kPeerA, 1, true, kMitmBond, kScMitmBond, 304) ==
         BleAuthBinding::AuthResult::Rejected);
  assert(!binding.authorized(23));
  assert(binding.authenticationComplete(kPeerB, 1, true, kScMitmBond, kScMitmBond, 305) ==
         BleAuthBinding::AuthResult::Ignored);
  assert(!binding.authorized(23));
}

void disconnectAndFailureInvalidateOldAuthorization() {
  BleAuthBinding binding;
  assert(binding.connected(31, kPeerA, 0, 400, kScMitmBond) ==
         BleAuthBinding::AuthResult::Ignored);
  assert(binding.authenticationComplete(kPeerA, 0, true, kScMitmBond, kScMitmBond, 401) ==
         BleAuthBinding::AuthResult::Applied);
  assert(binding.authorized(31));
  binding.disconnected(31, kPeerA);
  assert(binding.connected(32, kPeerA, 0, 402, kScMitmBond) ==
         BleAuthBinding::AuthResult::Ignored);

  assert(binding.authenticationComplete(kPeerA, 0, false, kScMitmBond, kScMitmBond, 403) ==
         BleAuthBinding::AuthResult::Rejected);
  assert(binding.connected(33, kPeerA, 0, 404, kScMitmBond) ==
         BleAuthBinding::AuthResult::Ignored);
  assert(binding.authenticationComplete(kPeerA, 0, true, kMitmBond, kScMitmBond, 405) ==
         BleAuthBinding::AuthResult::Rejected);
  assert(binding.connected(34, kPeerA, 0, 406, kScMitmBond) ==
         BleAuthBinding::AuthResult::Ignored);

  BleAuthBinding activeFailure;
  assert(activeFailure.connected(35, kPeerA, 0, 407, kScMitmBond) ==
         BleAuthBinding::AuthResult::Ignored);
  assert(activeFailure.authenticationComplete(kPeerA, 0, true, kScMitmBond, kScMitmBond, 408) ==
         BleAuthBinding::AuthResult::Applied);
  assert(activeFailure.authorized(35));
  assert(activeFailure.authenticationComplete(kPeerA, 0, false, kScMitmBond, kScMitmBond, 409) ==
         BleAuthBinding::AuthResult::Rejected);
  assert(!activeFailure.authorized(35));
}

void oldDisconnectWithReusedConnectionIdCannotClearAnotherPeer() {
  BleAuthBinding binding;
  assert(binding.connected(36, kPeerA, 0, 450, kScMitmBond) ==
         BleAuthBinding::AuthResult::Ignored);
  assert(binding.authenticationComplete(kPeerA, 0, true, kScMitmBond, kScMitmBond, 451) ==
         BleAuthBinding::AuthResult::Applied);
  binding.disconnected(36, kPeerB);  // Same conn_id, different remote address.
  assert(binding.authorized(36));
  binding.disconnected(36, kPeerA);
  assert(!binding.authorized(36));
}

void disconnectClearsUnboundAuthAndExpiredAuthIsNotConsumed() {
  BleAuthBinding binding;
  assert(binding.authenticationComplete(kPeerA, 1, true, kScMitmBond, kScMitmBond, 500) ==
         BleAuthBinding::AuthResult::Cached);
  binding.disconnected(0xffff, kPeerA);  // A late/old disconnect must discard pending auth.
  assert(binding.connected(41, kPeerA, 0, 501, kScMitmBond) ==
         BleAuthBinding::AuthResult::Ignored);
  binding.disconnected(41, kPeerA);

  assert(binding.authenticationComplete(kPeerA, 1, true, kScMitmBond, kScMitmBond, 600) ==
         BleAuthBinding::AuthResult::Cached);
  assert(binding.connected(42, kPeerA, 0, 600 + BleAuthBinding::kPendingAuthTtlMs,
                           kScMitmBond) == BleAuthBinding::AuthResult::Ignored);
}
}  // namespace

int main() {
  authBeforeConnectBindsOnce();
  connectBeforeAuthAuthorizesOnlyCurrentConnection();
  addressMismatchAndInsufficientPolicyFailClosed();
  disconnectAndFailureInvalidateOldAuthorization();
  oldDisconnectWithReusedConnectionIdCannotClearAnotherPeer();
  disconnectClearsUnboundAuthAndExpiredAuthIsNotConsumed();
  puts("BLE auth binding tests passed");
}
