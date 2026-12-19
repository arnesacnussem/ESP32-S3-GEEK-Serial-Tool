#include <Arduino.h>
#include <LittleFS.h>
#include <TFT_eSPI.h>
#include <esp_heap_caps.h>
#include <esp_system.h>
#include <rom/crc.h>
#include <mbedtls/sha256.h>
#include <USB.h>
#include <USBMSC.h>
#include <BLEDevice.h>
#include <BLE2902.h>
#include <esp_bt.h>
#include <esp_bt_main.h>
#include <esp_gap_ble_api.h>
#include <esp_gatt_common_api.h>
#include <driver/uart.h>
#include <atomic>
#include <Preferences.h>
#define ZSTD_STATIC_LINKING_ONLY
#include <zstd.h>
#include "capture_core.h"
#include "compression_dispatch.h"
#include "virtual_fat.h"
#include "ble_status.h"
#include "download_protocol.h"
#include "uart_config.h"
#include "psram_snapshot.h"
#include "live_preview.h"
#include "capture_actions.h"
#include "display_state.h"
#include "display_frame.h"
#include "ble_auth_binding.h"
#include "download_window.h"
#include "device_settings.h"

namespace {
constexpr int kRx = 44, kTx = 43, kButton = 0, kBacklight = 7;
constexpr uint32_t kBaud = 115200, kSilenceMs = 5000;
constexpr size_t kRingBytes = 1536 * 1024;
constexpr size_t kPreviewQueueBytes = 32 * 1024;
constexpr uint32_t kCompressionTaskStackBytes = 16 * 1024;
constexpr uint16_t green = 0x7fe0, cyan = 0x071f, white = TFT_WHITE, black = TFT_BLACK;
TFT_eSPI screen;
TFT_eSprite frame(&screen);
HardwareSerial target(1);
CaptureBlocks::BlockRing* ring = nullptr;
PsramSnapshot* snapshots = nullptr;
uint8_t* blockPayloadMemory = nullptr;
uint8_t* rawBlockStage = nullptr;
uint8_t* compressionInput = nullptr;
uint8_t* zstdOutput = nullptr;
uint8_t* previewQueueMemory = nullptr;
size_t zstdOutputCapacity = 0, rawBlockStageSize = 0;
uint64_t rawBlockStageOffset = 0, rawBytesReceived = 0;
uint64_t compressionOffset = 0;
uint64_t compressionGeneration = 0;
uint32_t compressionLength = 0;
bool compressionBusy = false, zstdReady = false, captureStoreFault = false;
ZSTD_CCtx* zstdContext = nullptr;
TaskHandle_t compressionTaskHandle = nullptr;
std::atomic<size_t> zstdHeapCurrent{0}, zstdHeapPeak{0};
std::atomic<uint32_t> compressionStackFreeBytes{0};
uint32_t compressedBlockCount = 0, rawFallbackBacklogCount = 0;
uint32_t rawFallbackSizeCount = 0, rawFallbackErrorCount = 0;
uint64_t storeDropBytes = 0;
  LivePreview livePreview;
uint32_t previewSessionCounter = 0;
SemaphoreHandle_t lock;
bool fsReady = false, paused = false, capturing = false, saving = false;
bool rxReadInFlight = false;
bool saveRequest = false, failed = false, writeActive = false;
bool exportMode = false, exportRequest = false, exportStart = false;
std::atomic<bool> exportEjected{false};
std::atomic<uint32_t> fifoOverflowEvents{0}, driverFullEvents{0}, framingErrors{0};
std::atomic<bool> bleConnected{false};
std::atomic<bool> secureLink{false}, pairPending{false};
std::atomic<uint32_t> pairNumber{0}, pairStart{0};
uint32_t secureGeneration = 0;
BleAuthBinding authBinding;
esp_bd_addr_t pairAddress{};
esp_bd_addr_t peerAddress{};
uint8_t peerAddressType = 0;
uint16_t peerConnection = 0;
bool peerActive = false;
uint32_t pairGeneration = 0;
SemaphoreHandle_t fileLock;
BLECharacteristic* downloadResponse = nullptr;
BLE2902 downloadResponseCccd;
uint16_t downloadCccdHandle = 0;
esp_gatt_if_t downloadGattsIf = ESP_GATT_IF_NONE;
DownloadProtocol::Request downloadRequest{};
bool downloadPending = false;
uint16_t peerMtu = 23;
uint8_t downloadResult[DownloadProtocol::kMaxResponseSize] = {};
size_t downloadResultLength = 0;
DownloadWindow downloadWindow;
uint8_t downloadFrames[DownloadWindow::kMaxSlots][DownloadProtocol::kMaxResponseSize] = {};
size_t downloadFrameLengths[DownloadWindow::kMaxSlots] = {};
bool downloadSubscribed = false, downloadCongested = false;
bool downloadStreamReady = false, downloadReadySent = false, downloadEofSent = false;
bool downloadNotifyPending = false;
uint8_t downloadNotifyKind = 0;
uint32_t downloadGeneration = 0, downloadNotifyGeneration = 0, downloadSendRetryAt = 0;
uint8_t downloadSendFailures = 0;
uint32_t buttonHeldMs = 0;
uint32_t currentBaud = kBaud, requestedBaud = 0, persistBaud = 0;
uint32_t persistedBaud = kBaud, savePauseCount = 0;
bool persistedBaudKnown = false;
bool memoryDetailsRequested = false;
// Results: 0 idle, 1 pending, 2 applied and persisted, 3 invalid, 4 busy, 5 persistence error, 6 canceled.
uint8_t baudResult = 0, txResult = 0;
uint8_t settingsResult = 0;
uint8_t txQueue[128];
size_t txHead = 0, txSize = 0;
uint64_t captureBootId = 0;
bool downloadSnapshotActive = false;
bool snapshotCreating = false;
PsramSnapshot::Snapshot downloadSnapshot;
struct FileIdentityCache {
  bool valid = false;
  uint16_t file = 0;
  uint32_t size = 0, secureEpoch = 0;
  uint8_t sha256[32] = {};
};
FileIdentityCache downloadFileIdentity;
USBMSC msc;
VirtualFat disk;
char exportPaths[VirtualFat::kMaxFiles][32];
uint32_t lastRx = 0, savedUntil = 0;
bool savedWithGaps = false;
unsigned savePercent = 0;
char message[30] = "Waiting for target...", savedName[32] = {};
char lines[5][39] = {};
size_t displayCol = 0;
uint64_t flashUsed = 0, flashTotal = 0;

void resetDownloadStreamLocked();

// Caller holds lock. Apply the existing authenticated-session side effects.
void applyAuthResultLocked(bool valid) {
  secureLink = valid; ++secureGeneration; pairPending = false; ++pairGeneration;
  if (!valid) { resetDownloadStreamLocked(); downloadFileIdentity.valid = false; }
  cancelPendingBaud(requestedBaud, baudResult);
  livePreview.clear();
  if (valid && previewSessionCounter != UINT32_MAX) livePreview.begin(++previewSessionCounter);
  if (!valid) { txSize = 0; txHead = 0; }
}

constexpr uint8_t kNotifySingle = 0, kNotifyReady = 1, kNotifyEof = 2;

void clearDownloadFramesLocked() {
  for (size_t i = 0; i < DownloadWindow::kMaxSlots; ++i) downloadFrameLengths[i] = 0;
}

void resetDownloadStreamLocked() {
  downloadWindow.abort();
  downloadSnapshotActive = false; downloadSnapshot = {};
  downloadPending = false;
  downloadStreamReady = false; downloadReadySent = false; downloadEofSent = false;
  downloadNotifyPending = false; downloadNotifyKind = kNotifySingle;
  downloadResultLength = 0; downloadRequest = {};
  downloadSendFailures = 0; downloadSendRetryAt = 0;
  clearDownloadFramesLocked();
  ++downloadGeneration; ++downloadNotifyGeneration;
}

void encodeDownloadResultLocked(DownloadProtocol::Result result,
                                const DownloadProtocol::Request& request,
                                uint32_t size, uint32_t crc,
                                const uint8_t* payload, size_t payloadLength,
                                uint8_t notifyKind = kNotifySingle) {
  if (!DownloadProtocol::encodeResponse(downloadResult, sizeof(downloadResult), downloadResultLength,
                                        result, request, size, crc, payload, payloadLength)) {
    downloadResultLength = 0;
    downloadNotifyPending = false;
  } else {
    downloadNotifyPending = true;
    downloadNotifyKind = notifyKind;
    ++downloadNotifyGeneration;
  }
}

constexpr char kBleService[] = "2c7618f0-5c62-48fb-97de-472dbe126801";
constexpr char kBleStatus[] = "2c7618f1-5c62-48fb-97de-472dbe126801";
constexpr char kBleControl[] = "2c7618f2-5c62-48fb-97de-472dbe126801";
constexpr char kBleResponse[] = "2c7618f3-5c62-48fb-97de-472dbe126801";
constexpr char kBleBaud[] = "2c7618f4-5c62-48fb-97de-472dbe126801";
constexpr char kBleTx[] = "2c7618f5-5c62-48fb-97de-472dbe126801";
constexpr char kBleTxStatus[] = "2c7618f6-5c62-48fb-97de-472dbe126801";
constexpr char kBleCaptureRisks[] = "2c7618f9-5c62-48fb-97de-472dbe126801";
constexpr char kBlePreview[] = "2c7618fa-5c62-48fb-97de-472dbe126801";
class PreviewCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic* c, esp_ble_gatts_cb_param_t* p) override {
    const auto command = c->getValue();
    for (;;) {
      xSemaphoreTake(lock, portMAX_DELAY);
      const bool authorized = peerActive && p->write.conn_id == peerConnection && secureLink.load();
      if (!authorized || !rxReadInFlight) {
        const int pending = authorized ? target.available() : 0;
        livePreview.resetSession(authorized, reinterpret_cast<const uint8_t*>(command.data()), command.size(),
                                 previewSessionCounter, pending > 0 ? static_cast<size_t>(pending) : 0);
        xSemaphoreGive(lock);
        break;
      }
      xSemaphoreGive(lock);
      vTaskDelay(1);
    }
  }
  void onRead(BLECharacteristic* c, esp_ble_gatts_cb_param_t* p) override {
    uint8_t reply[LivePreview::kMaxResponseSize] = {1};
    size_t replyLength = LivePreview::kHeaderSize;
    if (xSemaphoreTake(lock, 0) == pdTRUE) {
      if (peerActive && p->read.conn_id == peerConnection && secureLink.load()) {
        size_t responseLimit = peerMtu > 2 ? peerMtu - 2 : 0;
        if (responseLimit > LivePreview::kMaxResponseSize) responseLimit = LivePreview::kMaxResponseSize;
        size_t payloadLimit = responseLimit > LivePreview::kHeaderSize ? responseLimit - LivePreview::kHeaderSize : 0;
        replyLength = livePreview.read(reply, payloadLimit);
        // Compress only the already-queued preview batch. The operation is bounded
        // to one BLE-sized batch and is optional; raw data is always the fallback.
        // It may briefly contend on the capture lock, so hardware pressure testing
        // must still measure RX FIFO/driver overflow under sustained traffic.
        // Status 3 means the payload is a self-contained Zstd frame; status 0 is raw.
        const size_t rawLength = reply[1] | (static_cast<size_t>(reply[2]) << 8);
        if (reply[0] == 0 && rawLength >= 32 && zstdReady && zstdContext && zstdOutput &&
            !compressionBusy && rawLength <= zstdOutputCapacity) {
          const size_t reset = ZSTD_CCtx_reset(zstdContext, ZSTD_reset_session_only);
          const size_t pledged = ZSTD_CCtx_setPledgedSrcSize(zstdContext, rawLength);
          const size_t compressed = (!ZSTD_isError(reset) && !ZSTD_isError(pledged)) ?
              ZSTD_compress2(zstdContext, zstdOutput, zstdOutputCapacity, reply + LivePreview::kHeaderSize, rawLength) : SIZE_MAX;
          if (!ZSTD_isError(compressed) && compressed < rawLength && compressed <= payloadLimit) {
            memcpy(reply + LivePreview::kHeaderSize, zstdOutput, compressed);
            reply[0] = 3;
            reply[1] = static_cast<uint8_t>(compressed);
            reply[2] = static_cast<uint8_t>(compressed >> 8);
            replyLength = LivePreview::kHeaderSize + compressed;
          }
        }
      } else reply[0] = 2;
      xSemaphoreGive(lock);
    }
    c->setValue(reply, replyLength);
  }
};
PreviewCallbacks previewCallbacks;
class BaudCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic* c, esp_ble_gatts_cb_param_t* p) override {
    auto value = c->getValue(); uint32_t baud = 0;
    bool valid = decodeUartBaud(reinterpret_cast<const uint8_t*>(value.data()), value.size(), baud);
    xSemaphoreTake(lock, portMAX_DELAY);
    if (peerActive && p->write.conn_id == peerConnection && secureLink.load()) {
      if (requestedBaud || persistBaud) baudResult = 4;
      else if (!valid) baudResult = 3;
      else if (saving || paused || saveRequest || exportMode || exportRequest || txSize) baudResult = 4;
      else { requestedBaud = baud; baudResult = 1; }
    }
    xSemaphoreGive(lock);
  }
  void onRead(BLECharacteristic* c, esp_ble_gatts_cb_param_t* p) override {
    uint8_t value[10] = {};
    xSemaphoreTake(lock, portMAX_DELAY);
    if (peerActive && p->read.conn_id == peerConnection && secureLink.load()) {
      value[0] = baudResult;
      for (unsigned i = 0; i < 4; ++i) value[i + 1] = currentBaud >> (8 * i);
      for (unsigned i = 0; i < 4; ++i) value[i + 5] = persistedBaud >> (8 * i);
      value[9] = persistedBaudKnown ? 1 : 0;
    }
    xSemaphoreGive(lock); c->setValue(value, sizeof(value));
  }
};
class TxCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic* c, esp_ble_gatts_cb_param_t* p) override {
    auto value = c->getValue();
    xSemaphoreTake(lock, portMAX_DELAY);
    if (peerActive && p->write.conn_id == peerConnection && secureLink.load()) {
      if (value.empty() || value.size() > 20) txResult = 3;
      else if (paused || saving || saveRequest || exportMode || exportRequest ||
               requestedBaud || persistBaud ||
               value.size() > sizeof(txQueue) - txSize) txResult = 4;
      else {
        for (uint8_t byte : value) { txQueue[(txHead + txSize) % sizeof(txQueue)] = byte; ++txSize; }
        txResult = 2;
      }
    }
    xSemaphoreGive(lock);
  }
};
class TxStatusCallbacks : public BLECharacteristicCallbacks {
  void onRead(BLECharacteristic* c, esp_ble_gatts_cb_param_t* p) override {
    uint8_t value[2] = {};
    xSemaphoreTake(lock, portMAX_DELAY);
    if (peerActive && p->read.conn_id == peerConnection && secureLink.load()) { value[0] = txResult; value[1] = txSize; }
    xSemaphoreGive(lock); c->setValue(value, sizeof(value));
  }
};
BaudCallbacks baudCallbacks;
TxCallbacks txCallbacks;
TxStatusCallbacks txStatusCallbacks;
class DeviceSettingsCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic* c, esp_ble_gatts_cb_param_t* p) override {
    auto request = c->getValue();
    DeviceSettings::Command command{};
    bool valid = DeviceSettings::decodeCommand(reinterpret_cast<const uint8_t*>(request.data()), request.size(), command);
    uint8_t result = DeviceSettings::Invalid;
    xSemaphoreTake(lock, portMAX_DELAY);
    if (!peerActive || p->write.conn_id != peerConnection || !secureLink.load()) result = DeviceSettings::Unauthorized;
    else if (!valid) result = DeviceSettings::Invalid;
    else {
      const bool busy = DeviceSettings::mutationsBusy(saving || saveRequest, paused, exportMode || exportRequest,
          requestedBaud || persistBaud, txSize != 0);
      if (command.operation == DeviceSettings::kClearPsram &&
          !(saving || saveRequest || paused || exportMode || exportRequest)) {
        result = snapshots->clear() == PsramSnapshot::Result::Ok ? DeviceSettings::Ok : DeviceSettings::Busy;
        if (result == DeviceSettings::Ok) {
          rawBlockStageSize = 0; rawBlockStageOffset = 0; rawBytesReceived = 0;
          storeDropBytes = 0; captureStoreFault = false;
          compressedBlockCount = rawFallbackBacklogCount = rawFallbackSizeCount = rawFallbackErrorCount = 0;
          const size_t previewSkip = livePreview.pendingSkip();
          livePreview.clear();
          if (secureLink.load() && previewSessionCounter != UINT32_MAX)
            livePreview.begin(++previewSessionCounter, previewSkip);
        }
      } else if (busy || command.operation == DeviceSettings::kClearPsram) result = DeviceSettings::Busy;
    }
    settingsResult = result;
    xSemaphoreGive(lock);
  }

  void onRead(BLECharacteristic* c, esp_ble_gatts_cb_param_t* p) override {
    uint8_t value[DeviceSettings::kStatusSize] = {};
    DeviceSettings::Status status{};
    xSemaphoreTake(lock, portMAX_DELAY);
    if (peerActive && p->read.conn_id == peerConnection && secureLink.load()) {
      status.result = settingsResult;
      status.savePauseCount = savePauseCount;
    } else status.result = DeviceSettings::Unauthorized;
    xSemaphoreGive(lock);
    DeviceSettings::encodeStatus(status, value);
    c->setValue(value, sizeof(value));
  }
};

class CaptureSyncInfoCallbacks : public BLECharacteristicCallbacks {
  void onRead(BLECharacteristic* c, esp_ble_gatts_cb_param_t* p) override {
    uint8_t value[152] = {2, 3};
    xSemaphoreTake(lock, portMAX_DELAY);
    if (peerActive && p->read.conn_id == peerConnection && secureLink.load()) {
      PsramSnapshot::Info info{};
      auto result = snapshots->info(info);
      if (result == PsramSnapshot::Result::Ok) {
        value[1] = 0; value[2] = 1;
        value[3] = downloadSnapshotActive ? 1 : 0;
        auto put64 = [&](size_t offset, uint64_t n) {
          for (unsigned i = 0; i < 8; ++i) value[offset + i] = n >> (8 * i);
        };
        put64(4, captureBootId); put64(12, info.generation);
        put64(20, info.oldestOffset); put64(28, info.writeOffset);
        for (unsigned i = 0; i < 4; ++i) value[36 + i] = info.capacity >> (8 * i);
        put64(40, 0);  // Reserved: remote UART pause was removed.
        if (downloadSnapshotActive) {
          put64(48, downloadSnapshot.startOffset);
          put64(56, downloadSnapshot.endOffset);
          put64(64, downloadSnapshot.generation);
        }
        for (unsigned i = 0; i < 4; ++i) value[72 + i] = info.storedPayloadBytes >> (8 * i);
        put64(76, info.rawDataBytes); put64(84, rawBytesReceived);
        put64(92, rawBytesReceived >= info.writeOffset ? rawBytesReceived - info.writeOffset : 0);
        put64(100, storeDropBytes);
        for (unsigned i = 0; i < 4; ++i) {
          value[108 + i] = info.gapCount >> (8 * i);
          value[112 + i] = info.blockCount >> (8 * i);
          value[116 + i] = compressedBlockCount >> (8 * i);
          value[120 + i] = rawFallbackBacklogCount >> (8 * i);
          value[124 + i] = rawFallbackSizeCount >> (8 * i);
          value[128 + i] = rawFallbackErrorCount >> (8 * i);
          value[136 + i] = zstdHeapCurrent.load() >> (8 * i);
          value[140 + i] = zstdHeapPeak.load() >> (8 * i);
          value[144 + i] = compressionStackFreeBytes.load() >> (8 * i);
        }
        value[132] = compressionBusy ? 1 : 0;
        if (captureStoreFault) value[3] |= 0x02;
      } else value[1] = 2;
    }
    xSemaphoreGive(lock);
    uint32_t checksum = DownloadProtocol::crc32(value, 148);
    for (unsigned i = 0; i < 4; ++i) value[148 + i] = checksum >> (8 * i);
    c->setValue(value, sizeof(value));
  }
};
DeviceSettingsCallbacks deviceSettingsCallbacks;
CaptureSyncInfoCallbacks captureSyncInfoCallbacks;

class CaptureRisksCallbacks : public BLECharacteristicCallbacks {
  void onRead(BLECharacteristic* c, esp_ble_gatts_cb_param_t* p) override {
    uint8_t value[4] = {};
    xSemaphoreTake(lock, portMAX_DELAY);
    if (peerActive && p->read.conn_id == peerConnection && secureLink.load())
      for (unsigned i = 0; i < 4; ++i) value[i] = savePauseCount >> (8 * i);
    xSemaphoreGive(lock); c->setValue(value, sizeof(value));
  }
};
CaptureRisksCallbacks captureRisksCallbacks;
void secureGap(esp_gap_ble_cb_event_t event, esp_ble_gap_cb_param_t* p) {
  if (event == ESP_GAP_BLE_NC_REQ_EVT) {
    xSemaphoreTake(lock, portMAX_DELAY);
    authBinding.clearPending();
    bool active = peerActive;
    bool addressMatches = active && !memcmp(peerAddress, p->ble_security.ble_req.bd_addr, sizeof(peerAddress));
    bool isSaving = saving;
    bool matches = active && !isSaving && addressMatches;
    if (matches) {
      authBinding.clearCurrentAuthorization();
      memcpy(pairAddress, p->ble_security.ble_req.bd_addr, sizeof(pairAddress));
      pairNumber = p->ble_security.key_notif.passkey;
      secureLink = false; ++secureGeneration; ++pairGeneration;
      cancelPendingBaud(requestedBaud, baudResult);
      downloadPending = false; downloadResultLength = 0; memset(downloadResult, 0, sizeof(downloadResult));
      resetDownloadStreamLocked();
       txSize = 0; txHead = 0; livePreview.clear();
      pairStart = millis(); pairPending = true;
    }
    xSemaphoreGive(lock);
    Serial.printf("[GEEK-SEC] numeric_request active=%u addr_match=%u saving=%u eligible=%u\n",
                  static_cast<unsigned>(active), static_cast<unsigned>(addressMatches),
                  static_cast<unsigned>(isSaving), static_cast<unsigned>(matches));
    if (!matches) {
      esp_err_t result = esp_ble_confirm_reply(p->ble_security.ble_req.bd_addr, false);
      Serial.printf("[GEEK-SEC] numeric_reply accept=0 result=%d\n", static_cast<int>(result));
    }
  } else if (event == ESP_GAP_BLE_SEC_REQ_EVT) {
    const auto& request = p->ble_security.ble_req;
    xSemaphoreTake(lock, portMAX_DELAY);
    bool active = peerActive;
    bool addressMatches = active && !memcmp(peerAddress, request.bd_addr, sizeof(peerAddress));
    xSemaphoreGive(lock);
    Serial.printf("[GEEK-SEC] security_request active=%u addr_match=%u\n",
                  static_cast<unsigned>(active), static_cast<unsigned>(addressMatches));
  } else if (event == ESP_GAP_BLE_AUTH_CMPL_EVT) {
    const auto& a = p->ble_security.auth_cmpl;
    bool valid = a.success && (a.auth_mode & ESP_LE_AUTH_REQ_SC_MITM_BOND) == ESP_LE_AUTH_REQ_SC_MITM_BOND;
    xSemaphoreTake(lock, portMAX_DELAY);
    bool active = peerActive;
    bool addressMatches = active && !memcmp(peerAddress, a.bd_addr, sizeof(peerAddress));
    bool addressTypesEqual = active && peerAddressType == a.addr_type;
    uint16_t connection = peerConnection;
    BleAuthBinding::AuthResult bindingResult = authBinding.authenticationComplete(
        a.bd_addr, static_cast<uint8_t>(a.addr_type), a.success, a.auth_mode,
        ESP_LE_AUTH_REQ_SC_MITM_BOND, millis());
    bool samePeerAddress = active && addressMatches;
    bool applied = samePeerAddress &&
        (bindingResult == BleAuthBinding::AuthResult::Applied ||
         bindingResult == BleAuthBinding::AuthResult::AppliedAddressTypeDifferent);
    if (samePeerAddress) {
      applyAuthResultLocked(applied);
    }
    xSemaphoreGive(lock);
    Serial.printf("[GEEK-SEC] auth success=%u fail=%u mode=0x%02x auth_addr_type=%u peer_active=%u addr_match=%u link_addr_type=%u addr_types_equal=%u policy=%u binding=%u applied=%u conn=%u\n",
                  static_cast<unsigned>(a.success), static_cast<unsigned>(a.fail_reason),
                  static_cast<unsigned>(a.auth_mode), static_cast<unsigned>(a.addr_type),
                  static_cast<unsigned>(active), static_cast<unsigned>(addressMatches),
                  static_cast<unsigned>(peerAddressType), static_cast<unsigned>(addressTypesEqual),
                  static_cast<unsigned>(valid),
                  static_cast<unsigned>(bindingResult),
                  static_cast<unsigned>(applied), static_cast<unsigned>(connection));
  } else if (event == ESP_GAP_BLE_UPDATE_CONN_PARAMS_EVT) {
    Serial.printf("[GEEK-BLE] negotiated_conn_params status=%u interval_1p25ms=%u latency=%u timeout_10ms=%u\n",
                  static_cast<unsigned>(p->update_conn_params.status),
                  static_cast<unsigned>(p->update_conn_params.conn_int),
                  static_cast<unsigned>(p->update_conn_params.latency),
                  static_cast<unsigned>(p->update_conn_params.timeout));
  } else if (event == ESP_GAP_BLE_SET_PKT_LENGTH_COMPLETE_EVT) {
    Serial.printf("[GEEK-BLE] negotiated_data_length status=%u tx_bytes=%u rx_bytes=%u\n",
                  static_cast<unsigned>(p->pkt_data_lenth_cmpl.status),
                  static_cast<unsigned>(p->pkt_data_lenth_cmpl.params.tx_len),
                  static_cast<unsigned>(p->pkt_data_lenth_cmpl.params.rx_len));
#if defined(CONFIG_BT_BLE_50_FEATURES_SUPPORTED) && CONFIG_BT_BLE_50_FEATURES_SUPPORTED
  } else if (event == ESP_GAP_BLE_PHY_UPDATE_COMPLETE_EVT) {
    Serial.printf("[GEEK-BLE] negotiated_phy status=%u tx=%u rx=%u\n",
                  static_cast<unsigned>(p->phy_update.status),
                  static_cast<unsigned>(p->phy_update.tx_phy),
                  static_cast<unsigned>(p->phy_update.rx_phy));
#endif
  }
}

void requestBleThroughput(esp_bd_addr_t remote) {
  esp_ble_conn_update_params_t params{};
  memcpy(params.bda, remote, sizeof(params.bda));
  params.min_int = 6;       // 7.5 ms; the central may choose a slower interval.
  params.max_int = 12;      // 15 ms.
  params.latency = 0;
  params.timeout = 400;     // 4 seconds.
  esp_err_t intervalResult = esp_ble_gap_update_conn_params(&params);
  esp_err_t dataLengthResult = esp_ble_gap_set_pkt_data_len(remote, 251);
  Serial.printf("[GEEK-BLE] link_request conn_rc=%d min_interval_1p25ms=6 max_interval_1p25ms=12 latency=0 timeout_10ms=400 dle_rc=%d dle_bytes=251\n",
                static_cast<int>(intervalResult), static_cast<int>(dataLengthResult));
#if defined(CONFIG_BT_BLE_50_FEATURES_SUPPORTED) && CONFIG_BT_BLE_50_FEATURES_SUPPORTED
  esp_err_t phyResult = esp_ble_gap_set_prefered_phy(remote, 0,
      ESP_BLE_GAP_PHY_2M_PREF_MASK, ESP_BLE_GAP_PHY_2M_PREF_MASK,
      ESP_BLE_GAP_PHY_OPTIONS_NO_PREF);
  Serial.printf("[GEEK-BLE] phy_request rc=%d tx=2M rx=2M\n", static_cast<int>(phyResult));
#endif
}
class DownloadControl : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic* c, esp_ble_gatts_cb_param_t* param) override {
    auto bytes = c->getValue();
    DownloadProtocol::Request r{};
    bool valid = DownloadProtocol::decode(reinterpret_cast<const uint8_t*>(bytes.data()), bytes.size(), r);
    bool denied = false;
    xSemaphoreTake(lock, portMAX_DELAY);
    if (!peerActive || param->write.conn_id != peerConnection) { /* Ignore other peers. */ }
    else if (!valid) {
      if (secureLink.load() && downloadSubscribed)
        encodeDownloadResultLocked(DownloadProtocol::Invalid, r, 0, 0, nullptr, 0);
    } else if (!secureLink.load()) {
      if (downloadSubscribed) encodeDownloadResultLocked(DownloadProtocol::Denied, r, 0, 0, nullptr, 0);
      denied = true;
    } else if (!downloadSubscribed) {
      resetDownloadStreamLocked();
    } else if (r.op == DownloadProtocol::Ack) {
      bool accepted = false;
      if (r.flags == DownloadProtocol::kAckCancel) {
        resetDownloadStreamLocked(); accepted = true;
      } else if (r.flags == DownloadProtocol::kAckStart) {
        if (downloadWindow.active() && downloadReadySent &&
            r.file == downloadWindow.file() && r.offset == downloadWindow.acknowledgedOffset()) {
          downloadReadySent = false; downloadStreamReady = true; accepted = true;
        }
      } else if (r.flags == DownloadProtocol::kAckFinish) {
        if (downloadWindow.active() && downloadEofSent &&
            r.file == downloadWindow.file() && r.offset == downloadWindow.fileSize()) {
          resetDownloadStreamLocked(); accepted = true;
        }
      } else if (downloadWindow.active() && r.file == downloadWindow.file()) {
        DownloadWindow::AckResult ack = downloadWindow.acknowledge(
            r.offset, r.flags == DownloadProtocol::kAckRetry);
        if (ack != DownloadWindow::AckResult::Invalid) {
          for (uint8_t i = 0; i < DownloadWindow::kMaxSlots; ++i)
            if (!downloadWindow.slotUsed(i)) downloadFrameLengths[i] = 0;
          if (ack == DownloadWindow::AckResult::Retry) {
            downloadEofSent = false;
            ++downloadGeneration;  // Invalidate any pre-retry packet prepared by the main loop.
          }
          downloadStreamReady = true; accepted = true;
        }
      }
      if (!accepted && downloadSubscribed) {
        resetDownloadStreamLocked();
        encodeDownloadResultLocked(DownloadProtocol::Invalid, r, 0, 0, nullptr, 0);
      }
    } else if (downloadPending || downloadNotifyPending) {
      // One control operation/notification at a time; duplicates are retried by the client.
    } else if (downloadSnapshotActive && downloadWindow.active() && !downloadStreamReady &&
               DownloadProtocol::samePsramRequest(r, downloadRequest)) {
      const uint16_t chunk = downloadWindow.chunkSize();
      const uint8_t payload[] = {static_cast<uint8_t>(chunk), static_cast<uint8_t>(chunk >> 8),
                                 downloadWindow.windowSize()};
      encodeDownloadResultLocked(DownloadProtocol::Ready, r, static_cast<uint32_t>(downloadSnapshot.length),
                                 DownloadProtocol::crc32(payload, sizeof(payload)), payload, sizeof(payload), kNotifyReady);
    } else if ((saving || paused || saveRequest || exportMode || exportRequest ||
                requestedBaud || persistBaud) && r.op != DownloadProtocol::Ack) {
      encodeDownloadResultLocked(DownloadProtocol::Busy, r, 0, 0, nullptr, 0);
    } else if (r.op == DownloadProtocol::Info && downloadWindow.active()) {
      encodeDownloadResultLocked(DownloadProtocol::Busy, r, 0, 0, nullptr, 0);
    } else if (r.op == DownloadProtocol::List || r.op == DownloadProtocol::Stream ||
               r.op == DownloadProtocol::Info) {
      if ((r.op == DownloadProtocol::Info &&
           ((r.flags == DownloadProtocol::kInfoFingerprint && r.offset == 0) ||
            r.flags == DownloadProtocol::kInfoDelete)) ||
          (r.op == DownloadProtocol::Stream && !(r.flags & DownloadProtocol::kStreamRequireIdentity)))
        downloadFileIdentity.valid = false;
      resetDownloadStreamLocked();
      downloadRequest = r; downloadPending = true;
      if (r.op == DownloadProtocol::Info && r.flags == DownloadProtocol::kInfoDelete && downloadFileIdentity.file == r.file)
        downloadFileIdentity.valid = false;
    } else if (downloadSubscribed) {
      encodeDownloadResultLocked(DownloadProtocol::Invalid, r, 0, 0, nullptr, 0);
    }
    xSemaphoreGive(lock);
    if (denied) Serial.printf("[GEEK-BLE] control denied conn=%u peer_match=1 secure=0\n", static_cast<unsigned>(param->write.conn_id));
  }
};
DownloadControl downloadControl;
void logMemory(const char* phase) {
  Serial.printf("[GEEK-BLE] phase=%s internal_free=%u internal_min=%u internal_largest=%u psram_free=%u psram_min=%u psram_largest=%u fifo_events=%u driver_full_events=%u\n",
    phase, static_cast<unsigned>(heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT)),
    static_cast<unsigned>(heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT)),
    static_cast<unsigned>(heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT)),
    static_cast<unsigned>(heap_caps_get_free_size(MALLOC_CAP_SPIRAM)),
    static_cast<unsigned>(heap_caps_get_minimum_free_size(MALLOC_CAP_SPIRAM)),
    static_cast<unsigned>(heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM)),
    fifoOverflowEvents.load(), driverFullEvents.load());
}
class StatusCallbacks : public BLECharacteristicCallbacks {
 public:
  void onRead(BLECharacteristic* characteristic) override {
    BleStatus s = {};
    xSemaphoreTake(lock, portMAX_DELAY);
    s.mode = failed ? 4 : exportMode ? 3 : saving ? 2 : capturing ? 1 : 0;
    s.baud = currentBaud;
    s.bufferUsed = ring->size(); s.bufferCapacity = ring->capacity();
    s.overwrittenBytes = ring->overwrittenBytes();
    xSemaphoreGive(lock);
    s.fifoEvents = fifoOverflowEvents.load(); s.driverEvents = driverFullEvents.load();
    s.internalFree = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    s.psramFree = heap_caps_get_free_size(MALLOC_CAP_SPIRAM);
    uint8_t value[kBleStatusSize]; encodeBleStatus(s, value);
    characteristic->setValue(value, sizeof(value));
  }
};
class ServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer* server, esp_ble_gatts_cb_param_t* p) override {
    xSemaphoreTake(lock, portMAX_DELAY);
    bool accept = !peerActive;
    bool preauthorized = false;
    bool preauthTypeMatches = false;
    if (accept) {
      peerActive = true; peerConnection = p->connect.conn_id;
      memcpy(peerAddress, p->connect.remote_bda, sizeof(peerAddress));
      peerAddressType = p->connect.ble_addr_type;
      peerMtu = 23; downloadPending = false; downloadRequest = {};
      downloadResultLength = 0;
      memset(downloadResult, 0, sizeof(downloadResult));
      downloadSubscribed = false; downloadCongested = false; resetDownloadStreamLocked();
      downloadFileIdentity.valid = false;
      secureLink = false; ++secureGeneration; bleConnected = true;
      BleAuthBinding::AuthResult bindingResult = authBinding.connected(
          peerConnection, peerAddress, peerAddressType, millis(), ESP_LE_AUTH_REQ_SC_MITM_BOND);
      preauthorized = bindingResult == BleAuthBinding::AuthResult::Applied ||
                      bindingResult == BleAuthBinding::AuthResult::AppliedAddressTypeDifferent;
      preauthTypeMatches = bindingResult == BleAuthBinding::AuthResult::Applied;
      if (preauthorized) applyAuthResultLocked(true);
    } else {
      authBinding.clearPending();
    }
    xSemaphoreGive(lock);
    Serial.printf("[GEEK-BLE] connect conn=%u accepted=%u link_addr_type=%u preauth=%u preauth_type_match=%u\n",
                  static_cast<unsigned>(p->connect.conn_id), static_cast<unsigned>(accept),
                  static_cast<unsigned>(p->connect.ble_addr_type), static_cast<unsigned>(preauthorized),
                  static_cast<unsigned>(preauthTypeMatches));
    if (!accept) server->disconnect(p->connect.conn_id);
    else requestBleThroughput(p->connect.remote_bda);
  }
  void onDisconnect(BLEServer*, esp_ble_gatts_cb_param_t* p) override {
    xSemaphoreTake(lock, portMAX_DELAY);
    bool addressMatches = peerActive && !memcmp(peerAddress, p->disconnect.remote_bda, sizeof(peerAddress));
    bool ours = peerActive && p->disconnect.conn_id == peerConnection && addressMatches;
    authBinding.disconnected(p->disconnect.conn_id, p->disconnect.remote_bda);
    if (ours) {
      peerActive = false; pairPending = false; ++pairGeneration; bleConnected = false;
      secureLink = false; ++secureGeneration; downloadPending = false; downloadResultLength = 0;
      memset(downloadResult, 0, sizeof(downloadResult)); peerMtu = 23; downloadRequest = {};
      downloadSubscribed = false; downloadCongested = false; resetDownloadStreamLocked();
      downloadFileIdentity.valid = false;
      cancelPendingBaud(requestedBaud, baudResult);
      txSize = 0; txHead = 0; txResult = 0;
       livePreview.clear();
    }
    xSemaphoreGive(lock);
    Serial.printf("[GEEK-BLE] disconnect conn=%u ours=%u addr_match=%u reason=%u\n",
                  static_cast<unsigned>(p->disconnect.conn_id), static_cast<unsigned>(ours),
                  static_cast<unsigned>(addressMatches),
                  static_cast<unsigned>(p->disconnect.reason));
    if (ours) BLEDevice::startAdvertising();
  }
  void onMtuChanged(BLEServer*, esp_ble_gatts_cb_param_t* p) override {
    xSemaphoreTake(lock, portMAX_DELAY);
    bool ours = peerActive && p->mtu.conn_id == peerConnection;
    if (ours) peerMtu = p->mtu.mtu;
    uint16_t negotiated = ours ? peerMtu : 0;
    xSemaphoreGive(lock);
    if (ours) Serial.printf("[GEEK-BLE] mtu conn=%u negotiated=%u\n",
                            static_cast<unsigned>(p->mtu.conn_id), static_cast<unsigned>(negotiated));
  }
};

void downloadGattEventHandler(esp_gatts_cb_event_t event, esp_gatt_if_t gattsIf,
                             esp_ble_gatts_cb_param_t* param) {
  if (event == ESP_GATTS_REG_EVT) {
    if (param->reg.status == ESP_GATT_OK) downloadGattsIf = gattsIf;
    return;
  }
  if (event == ESP_GATTS_CONGEST_EVT) {
    xSemaphoreTake(lock, portMAX_DELAY);
    if (peerActive && param->congest.conn_id == peerConnection) {
      downloadCongested = param->congest.congested;
      if (!downloadCongested) downloadSendRetryAt = 0;
    }
    xSemaphoreGive(lock);
    return;
  }
  if (event == ESP_GATTS_WRITE_EVT && downloadCccdHandle && param->write.handle == downloadCccdHandle) {
    xSemaphoreTake(lock, portMAX_DELAY);
    if (peerActive && param->write.conn_id == peerConnection && param->write.len == 2) {
      downloadSubscribed = (param->write.value[0] & 0x01) != 0;
      if (!downloadSubscribed) resetDownloadStreamLocked();
    }
    xSemaphoreGive(lock);
  }
}

StatusCallbacks statusCallbacks;
ServerCallbacks serverCallbacks;
void startBle() {
  logMemory("before_init");
  BLEDevice::init("GEEK-Capture");
  esp_err_t mtuResult = BLEDevice::setMTU(517);
  if (mtuResult != ESP_OK) Serial.printf("[GEEK-BLE] local_mtu rc=%d\n", static_cast<int>(mtuResult));
  BLEDevice::setCustomGattsHandler(downloadGattEventHandler);
  if (esp_bt_controller_get_status() != ESP_BT_CONTROLLER_STATUS_ENABLED ||
      esp_bluedroid_get_status() != ESP_BLUEDROID_STATUS_ENABLED) {
    Serial.println("[GEEK-BLE] initialization failed");
    return;
  }
  BLEServer* server = BLEDevice::createServer();
  if (!server) { Serial.println("[GEEK-BLE] server failed"); return; }
  server->setCallbacks(&serverCallbacks);
  BLEDevice::setCustomGapHandler(secureGap);
  BLESecurity security;
  security.setCapability(ESP_IO_CAP_IO);
  security.setAuthenticationMode(ESP_LE_AUTH_REQ_SC_MITM_BOND);
  security.setKeySize(16);
  uint8_t minKey = 16, onlySpecified = 1;
  esp_ble_gap_set_security_param(ESP_BLE_SM_MIN_KEY_SIZE, &minKey, sizeof(minKey));
  esp_ble_gap_set_security_param(ESP_BLE_SM_ONLY_ACCEPT_SPECIFIED_SEC_AUTH, &onlySpecified, sizeof(onlySpecified));
  security.setInitEncryptionKey(ESP_BLE_ENC_KEY_MASK | ESP_BLE_ID_KEY_MASK);
  security.setRespEncryptionKey(ESP_BLE_ENC_KEY_MASK | ESP_BLE_ID_KEY_MASK);
  BLEService* service = server->createService(BLEUUID(kBleService), 28);
  if (!service) { Serial.println("[GEEK-BLE] service failed"); return; }
  BLECharacteristic* status = service->createCharacteristic(kBleStatus, BLECharacteristic::PROPERTY_READ);
  if (!status) { Serial.println("[GEEK-BLE] characteristic failed"); return; }
  status->setAccessPermissions(ESP_GATT_PERM_READ);
  status->setCallbacks(&statusCallbacks);
  BLECharacteristic* command = service->createCharacteristic(kBleControl, BLECharacteristic::PROPERTY_WRITE);
  downloadResponse = service->createCharacteristic(kBleResponse, BLECharacteristic::PROPERTY_NOTIFY);
  if (!command || !downloadResponse) { Serial.println("[GEEK-BLE] download characteristic failed"); return; }
  command->setAccessPermissions(ESP_GATT_PERM_WRITE_ENC_MITM);
  command->setCallbacks(&downloadControl);
  downloadResponse->setAccessPermissions(ESP_GATT_PERM_READ_ENC_MITM);
  downloadResponseCccd.setAccessPermissions(ESP_GATT_PERM_READ_ENC_MITM | ESP_GATT_PERM_WRITE_ENC_MITM);
  downloadResponse->addDescriptor(&downloadResponseCccd);
  BLECharacteristic* baud = service->createCharacteristic(kBleBaud, BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_WRITE);
  BLECharacteristic* tx = service->createCharacteristic(kBleTx, BLECharacteristic::PROPERTY_WRITE);
  BLECharacteristic* txStatus = service->createCharacteristic(kBleTxStatus, BLECharacteristic::PROPERTY_READ);
  if (!baud || !tx || !txStatus) { Serial.println("[GEEK-BLE] UART characteristics failed"); return; }
  baud->setAccessPermissions(ESP_GATT_PERM_READ_ENC_MITM | ESP_GATT_PERM_WRITE_ENC_MITM); baud->setCallbacks(&baudCallbacks);
  tx->setAccessPermissions(ESP_GATT_PERM_WRITE_ENC_MITM); tx->setCallbacks(&txCallbacks);
  txStatus->setAccessPermissions(ESP_GATT_PERM_READ_ENC_MITM); txStatus->setCallbacks(&txStatusCallbacks);
  BLECharacteristic* risks = service->createCharacteristic(kBleCaptureRisks, BLECharacteristic::PROPERTY_READ);
  if (!risks) { Serial.println("[GEEK-BLE] risk characteristic failed"); return; }
  risks->setAccessPermissions(ESP_GATT_PERM_READ_ENC_MITM); risks->setCallbacks(&captureRisksCallbacks);
  BLECharacteristic* preview = service->createCharacteristic(kBlePreview, BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_WRITE);
  if (!preview) { Serial.println("[GEEK-BLE] preview characteristic failed"); return; }
  preview->setAccessPermissions(ESP_GATT_PERM_READ_ENC_MITM | ESP_GATT_PERM_WRITE_ENC_MITM); preview->setCallbacks(&previewCallbacks);
  BLECharacteristic* settings = service->createCharacteristic(
      BLEUUID("2c7618fb-5c62-48fb-97de-472dbe126801"),
      BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_WRITE);
  BLECharacteristic* syncInfo = service->createCharacteristic(
      BLEUUID("2c7618fc-5c62-48fb-97de-472dbe126801"), BLECharacteristic::PROPERTY_READ);
  if (!settings || !syncInfo) { Serial.println("[GEEK-BLE] settings/sync info characteristic failed"); return; }
  settings->setAccessPermissions(ESP_GATT_PERM_READ_ENC_MITM | ESP_GATT_PERM_WRITE_ENC_MITM);
  settings->setCallbacks(&deviceSettingsCallbacks);
  syncInfo->setAccessPermissions(ESP_GATT_PERM_READ_ENC_MITM);
  syncInfo->setCallbacks(&captureSyncInfoCallbacks);
  service->start();
  downloadCccdHandle = downloadResponseCccd.getHandle();
  BLEAdvertising* advertising = BLEDevice::getAdvertising();
  advertising->addServiceUUID(kBleService);
  advertising->setScanResponse(true);
  BLEDevice::startAdvertising();
  logMemory("advertising_requested");
}

void onUartError(hardwareSerial_error_t error) {
  if (error == UART_FIFO_OVF_ERROR) ++fifoOverflowEvents;
  else if (error == UART_BUFFER_FULL_ERROR) ++driverFullEvents;
  else if (error == UART_FRAME_ERROR || error == UART_PARITY_ERROR) ++framingErrors;
}

int exportFileRead(void*, size_t index, uint32_t offset, void* buffer, size_t n) {
  if (index >= disk.count()) return -1;
  File f = LittleFS.open(exportPaths[index], FILE_READ);
  if (!f || !f.seek(offset)) return -1;
  return f.read(static_cast<uint8_t*>(buffer), n);
}

int32_t mscRead(uint32_t lba, uint32_t off, void* buffer, uint32_t n) {
  return disk.read(lba, off, buffer, n, exportFileRead, nullptr);
}
int32_t mscWrite(uint32_t, uint32_t, uint8_t*, uint32_t) { return -1; }
bool mscStop(uint8_t, bool start, bool eject) {
  if (!start && eject) { exportEjected = true; msc.mediaPresent(false); }
  return true;
}

bool prepareExport() {
  disk.clear();
  File root = LittleFS.open("/");
  if (!root || !root.isDirectory()) return false;
  File f = root.openNextFile();
  while (f) {
    const char* base = strrchr(f.name(), '/'); base = base ? base + 1 : f.name();
    uint16_t id = 0;
    if (!f.isDirectory() && DownloadProtocol::parseLogFileName(base, id)) {
      if (disk.count() >= VirtualFat::kMaxFiles) return false;
      char name[12] = "           ";
      char stem[9];
      snprintf(stem, sizeof(stem), "LOG_%02u", static_cast<unsigned>(id));
      memcpy(name, stem, strlen(stem)); memcpy(name + 8, "GZC", 3);
      snprintf(exportPaths[disk.count()], sizeof(exportPaths[0]), "/%s", base);
      if (!disk.add(name, f.size())) return false;
    }
    f = root.openNextFile();
  }
  return true;
}

bool startExport() {
  if (!fsReady || !prepareExport()) return false;
  msc.vendorID("GEEK"); msc.productID("LOGS READ ONLY"); msc.productRevision("1.0");
  msc.onRead(mscRead); msc.onWrite(mscWrite); msc.onStartStop(mscStop);
  if (!msc.begin(VirtualFat::kSectors, VirtualFat::kSectorSize)) return false;
  msc.mediaPresent(true);
  return USB.begin();
}

void scrollLine() {
  for (int i = 0; i < 4; ++i) memcpy(lines[i], lines[i + 1], sizeof(lines[i]));
  memset(lines[4], 0, sizeof(lines[4]));
  displayCol = 0;
}

void observe(uint8_t c) {
  if (c == '\n') {
    scrollLine();
  } else if (c != '\r') {
    if (displayCol == 38) scrollLine();
    lines[4][displayCol++] = c >= 32 && c < 127 ? c : '?';
    lines[4][displayCol] = 0;
  }
}

struct ZstdAllocationHeader { size_t size; };
constexpr size_t kZstdAllocationPrefix = 8;

void* allocateZstdInPsram(void*, size_t size) {
  if (size > SIZE_MAX - kZstdAllocationPrefix) return nullptr;
  uint8_t* base = static_cast<uint8_t*>(heap_caps_malloc(
      size + kZstdAllocationPrefix, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  if (!base) return nullptr;
  reinterpret_cast<ZstdAllocationHeader*>(base)->size = size;
  const size_t allocated = size + kZstdAllocationPrefix;
  const size_t current = zstdHeapCurrent.fetch_add(allocated) + allocated;
  size_t peak = zstdHeapPeak.load();
  while (current > peak && !zstdHeapPeak.compare_exchange_weak(peak, current)) {}
  return base + kZstdAllocationPrefix;
}

void freeZstdFromPsram(void*, void* address) {
  if (!address) return;
  uint8_t* base = static_cast<uint8_t*>(address) - kZstdAllocationPrefix;
  const size_t size = reinterpret_cast<ZstdAllocationHeader*>(base)->size;
  zstdHeapCurrent.fetch_sub(size + kZstdAllocationPrefix);
  heap_caps_free(base);
}

void recordCompressionDecision(CompressionDecision decision) {
  recordCompressionDecision(decision, compressedBlockCount, rawFallbackBacklogCount,
                            rawFallbackSizeCount, rawFallbackErrorCount);
}

// Seal the staged UART bytes. Normal capture publishes RAW first and may hand
// the block to the worker; a manual snapshot compresses the tail inline so the
// frozen snapshot already holds the encoded block and no later block can
// overtake it. Inline compression runs only while the shared encoder is idle.
bool appendCaptureStageLocked(bool compressInline) {
  if (!rawBlockStageSize) return true;
  const uint32_t size = static_cast<uint32_t>(rawBlockStageSize);
  const uint32_t checksum = CaptureBlocks::crc32(rawBlockStage, size);
  uint8_t codec = CaptureBlocks::kCodecRaw;
  const uint8_t* stored = rawBlockStage;
  size_t storedLength = size;
  const bool snapshotOverlap = downloadSnapshotActive &&
      (downloadSnapshot.generation != ring->generation() || rawBlockStageOffset < downloadSnapshot.endOffset);
  CompressionDecision decision = CompressionDecision::Backlog;
  if (compressInline) {
    decision = compressionDispatch(zstdReady, compressionTaskHandle != nullptr,
                                   compressionBusy, snapshotOverlap);
    if (decision == CompressionDecision::Attempt) {
      const size_t reset = ZSTD_CCtx_reset(zstdContext, ZSTD_reset_session_only);
      const size_t pledged = ZSTD_CCtx_setPledgedSrcSize(zstdContext, size);
      const size_t compressed = (!ZSTD_isError(reset) && !ZSTD_isError(pledged)) ?
          ZSTD_compress2(zstdContext, zstdOutput, zstdOutputCapacity, rawBlockStage, size) : SIZE_MAX;
      const bool error = compressed == SIZE_MAX || ZSTD_isError(compressed);
      if (!error && compressed < size) {
        codec = CaptureBlocks::kCodecZstd; stored = zstdOutput; storedLength = compressed;
        recordCompressionDecision(CompressionDecision::Compressed);
      } else {
        recordCompressionDecision(error ? CompressionDecision::Error : CompressionDecision::Size);
      }
    } else {
      recordCompressionDecision(decision);
    }
  }
  if (captureStoreFault || snapshots->appendBlock(rawBlockStageOffset, size, codec,
          checksum, stored, storedLength) != PsramSnapshot::Result::Ok) {
    captureStoreFault = true; failed = true;
    strlcpy(message, "PSRAM BLOCK STORE ERROR", sizeof(message));
    storeDropBytes = size > UINT64_MAX - storeDropBytes ? UINT64_MAX : storeDropBytes + size;
    rawBlockStageSize = 0;
    return false;
  }
  if (!compressInline) {
    decision = compressionDispatch(zstdReady, compressionTaskHandle != nullptr,
                                   compressionBusy, snapshotOverlap);
    if (decision == CompressionDecision::Attempt) {
      memcpy(compressionInput, rawBlockStage, size);
      compressionOffset = rawBlockStageOffset; compressionLength = size;
      compressionGeneration = ring->generation();
      compressionBusy = true;
      xTaskNotifyGive(compressionTaskHandle);
    } else {
      recordCompressionDecision(decision);
    }
  }
  rawBlockStageSize = 0;
  return true;
}

bool flushCaptureStageLocked() { return appendCaptureStageLocked(false); }

void appendCapturedBytesLocked(const uint8_t* data, size_t length) {
  while (length) {
    if (!rawBlockStageSize) rawBlockStageOffset = rawBytesReceived;
    const size_t room = CaptureBlocks::kRawBlockSize - rawBlockStageSize;
    const size_t count = length < room ? length : room;
    memcpy(rawBlockStage + rawBlockStageSize, data, count);
    rawBlockStageSize += count; data += count; length -= count;
    if (rawBytesReceived <= UINT64_MAX - count) rawBytesReceived += count;
    else { failed = true; strlcpy(message, "RX OFFSET EXHAUSTED", sizeof(message)); }
    if (rawBlockStageSize == CaptureBlocks::kRawBlockSize) flushCaptureStageLocked();
  }
}

bool processOneCaptureBlock() {
  xSemaphoreTake(lock, portMAX_DELAY);
  const bool haveWork = compressionBusy;
  const uint64_t rawOffset = compressionOffset;
  const uint32_t rawSize = compressionLength;
  const uint64_t generation = compressionGeneration;
  xSemaphoreGive(lock);
  if (!haveWork) return false;
  const size_t reset = ZSTD_CCtx_reset(zstdContext, ZSTD_reset_session_only);
  const size_t pledged = ZSTD_CCtx_setPledgedSrcSize(zstdContext, rawSize);
  const size_t compressed = (!ZSTD_isError(reset) && !ZSTD_isError(pledged)) ?
      ZSTD_compress2(zstdContext, zstdOutput, zstdOutputCapacity, compressionInput, rawSize) : SIZE_MAX;

  xSemaphoreTake(lock, portMAX_DELAY);
  if (generation != ring->generation()) {
    compressionBusy = false;
    xSemaphoreGive(lock);
    return true;
  }
  const bool error = compressed == SIZE_MAX || ZSTD_isError(compressed);
  const bool smaller = !error && compressed < rawSize;
  const bool protectedSnapshot = downloadSnapshotActive || snapshotCreating;
  const uint64_t snapshotEnd = snapshotCreating || (downloadSnapshotActive && downloadSnapshot.generation != generation) ?
      UINT64_MAX : downloadSnapshot.endOffset;
  const bool committed = smaller && ring->compressLatest(rawOffset, zstdOutput, compressed,
                                                        protectedSnapshot, generation, snapshotEnd);
  recordCompressionDecision(compressionResult(error, smaller, committed));
  compressionBusy = false;
  xSemaphoreGive(lock);
  return true;
}

void compressionTask(void*) {
  const size_t bound = ZSTD_compressBound(CaptureBlocks::kRawBlockSize);
  ZSTD_customMem customMemory{allocateZstdInPsram, freeZstdFromPsram, nullptr};
  zstdContext = ZSTD_createCCtx_advanced(customMemory);
  bool parametersOk = zstdContext && zstdOutput && zstdOutputCapacity >= bound;
  if (parametersOk) {
    parametersOk = !ZSTD_isError(ZSTD_CCtx_setParameter(zstdContext, ZSTD_c_compressionLevel, 1)) &&
        !ZSTD_isError(ZSTD_CCtx_setParameter(zstdContext, ZSTD_c_windowLog, 13)) &&
        !ZSTD_isError(ZSTD_CCtx_setParameter(zstdContext, ZSTD_c_checksumFlag, 1));
  }
  xSemaphoreTake(lock, portMAX_DELAY); zstdReady = parametersOk; xSemaphoreGive(lock);
  compressionStackFreeBytes.store(static_cast<uint32_t>(uxTaskGetStackHighWaterMark(nullptr) * sizeof(StackType_t)));
  Serial.printf("[GEEK-ZSTD] version=%s ready=%u raw_block=%u window_log=13 compress_bound=%u output_psram=%u context_psram=%u stack_free_bytes=%u\n",
      ZSTD_versionString(), parametersOk ? 1 : 0,
      static_cast<unsigned>(CaptureBlocks::kRawBlockSize), static_cast<unsigned>(bound),
      zstdOutput ? 1 : 0, static_cast<unsigned>(zstdHeapCurrent.load()),
      static_cast<unsigned>(compressionStackFreeBytes.load()));
  for (;;) {
    if (processOneCaptureBlock()) {
      compressionStackFreeBytes.store(static_cast<uint32_t>(uxTaskGetStackHighWaterMark(nullptr) * sizeof(StackType_t)));
      vTaskDelay(1);
    } else {
      ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(100));
      compressionStackFreeBytes.store(static_cast<uint32_t>(uxTaskGetStackHighWaterMark(nullptr) * sizeof(StackType_t)));
    }
  }
}

void receiveTask(void*) {
  uint8_t buf[512];
  for (;;) {
    xSemaphoreTake(lock, portMAX_DELAY);
    bool stop = paused;
    xSemaphoreGive(lock);
    if (!stop) {
      int count = target.available();
      if (count > 0) {
        if (count > static_cast<int>(sizeof(buf))) count = sizeof(buf);
        xSemaphoreTake(lock, portMAX_DELAY); rxReadInFlight = true; xSemaphoreGive(lock);
        count = target.read(buf, count);
        if (count > 0) {
          xSemaphoreTake(lock, portMAX_DELAY);
          // A save request is only accepted by the receive task, after draining RX.
          capturing = true; lastRx = millis();
          appendCapturedBytesLocked(buf, count);
          livePreview.append(buf, count);
          for (int i = 0; i < count; ++i) observe(buf[i]);
          rxReadInFlight = false;
          xSemaphoreGive(lock);
        } else {
          xSemaphoreTake(lock, portMAX_DELAY); rxReadInFlight = false; xSemaphoreGive(lock);
        }
      }
      xSemaphoreTake(lock, portMAX_DELAY);
      if (capturing && millis() - lastRx >= kSilenceMs && !target.available()) capturing = false;
      if (requestedBaud && !capturing && !target.available() && !saving && !txSize && uart_wait_tx_done(UART_NUM_1, 0) == ESP_OK) {
        target.updateBaudRate(requestedBaud);
        currentBaud = requestedBaud; persistBaud = requestedBaud; requestedBaud = 0;
      }
      // Only enqueue a byte when RX is drained and the driver can accept it without blocking.
      if (txSize && secureLink.load() && !target.available() && target.availableForWrite() > 0) {
        target.write(txQueue[txHead]); txHead = (txHead + 1) % sizeof(txQueue); --txSize;
      }
      if (saveRequest) {
        const size_t captured = rawBytesReceived ? 1 : ring->size();
        const char* rejection = captureStoreFault ? "PSRAM BLOCK STORE ERROR" :
            saveRejection(pairPending.load(), saving || paused, captured, fsReady, capturing || target.available());
        if (!rejection && (txSize || requestedBaud || persistBaud || downloadPending ||
                           downloadNotifyPending || downloadWindow.active() ||
                           downloadSnapshotActive || rxReadInFlight)) rejection = "TRANSFER BUSY";
        if (rejection) {
          saveRequest = false; failed = true; strlcpy(message, rejection, sizeof(message));
        } else if (flushCaptureStageLocked()) {
          saveRequest = false;
          paused = true; saving = true; failed = false; savePercent = 0; ++savePauseCount;
          strlcpy(message, "RX PAUSED - LOSS POSSIBLE", sizeof(message));
        }
      }
      if (exportRequest) {
        exportRequest = false;
        if (!capturing && !target.available() && !rawBytesReceived && !ring->size() && fsReady && !saving && !txSize &&
            !requestedBaud && !persistBaud &&
            !downloadPending && !downloadNotifyPending && !downloadWindow.active() &&
            !downloadSnapshotActive) {
          paused = true; exportMode = true; exportStart = true; failed = false;
        } else {
          strlcpy(message, (rawBytesReceived || ring->size()) ? "SAVE BUFFER FIRST" : "WAIT FOR IDLE", sizeof(message));
          failed = true;
        }
      }
      xSemaphoreGive(lock);
    }
    vTaskDelay(pdMS_TO_TICKS(2));
  }
}

void initScreen(const char* text, int percent) {
  screen.fillScreen(black);
  screen.setTextColor(white, black); screen.setCursor(4, 4); screen.print("INIT");
  screen.setCursor(4, 30); screen.print(text);
  screen.drawRect(4, 100, 232, 12, white);
  screen.fillRect(5, 101, 230 * percent / 100, 10, green);
}

void updateFlashUsage() {
  if (fsReady) { flashUsed = LittleFS.usedBytes(); flashTotal = LittleFS.totalBytes(); }
}

bool sha256File(File& file, uint8_t digest[32]) {
  mbedtls_sha256_context context;
  mbedtls_sha256_init(&context);
  int result = mbedtls_sha256_starts_ret(&context, 0);
  uint8_t buffer[1024];
  while (result == 0 && file.available()) {
    size_t count = file.read(buffer, sizeof(buffer));
    if (!count) { result = -1; break; }
    result = mbedtls_sha256_update_ret(&context, buffer, count);
  }
  if (result == 0) result = mbedtls_sha256_finish_ret(&context, digest);
  mbedtls_sha256_free(&context);
  return result == 0;
}

bool readArchiveHeader(File& file, CaptureBlocks::ArchiveHeader& header,
                       uint8_t encoded[CaptureBlocks::kArchiveHeaderSize]) {
  if (!file || file.size() < CaptureBlocks::kArchiveHeaderSize || !file.seek(0)) return false;
  if (file.read(encoded, CaptureBlocks::kArchiveHeaderSize) != CaptureBlocks::kArchiveHeaderSize ||
      !CaptureBlocks::decodeArchiveHeader(encoded, CaptureBlocks::kArchiveHeaderSize, header)) return false;
  return uint64_t(CaptureBlocks::kArchiveHeaderSize) + header.bodySize == file.size();
}

void yieldCaptureLock(void*) {
  xSemaphoreGive(lock);
  taskYIELD();
  xSemaphoreTake(lock, portMAX_DELAY);
}

void processDownload() {
  DownloadProtocol::Request r{};
  uint32_t generation, streamGeneration;
  FileIdentityCache identity{};
  xSemaphoreTake(lock, portMAX_DELAY);
  bool pending = downloadPending && secureLink.load();
  if (pending) { r = downloadRequest; identity = downloadFileIdentity; }
  generation = secureGeneration;
  streamGeneration = downloadGeneration;
  uint16_t mtu = peerMtu;
  xSemaphoreGive(lock);
  if (!pending) return;
  if (r.op == DownloadProtocol::Stream && r.flags == DownloadProtocol::kStreamPsramSync) {
    if (xSemaphoreTake(lock, 0) != pdTRUE) return;
    if (!downloadPending || streamGeneration != downloadGeneration ||
        r.op != downloadRequest.op || r.file != downloadRequest.file ||
        r.offset != downloadRequest.offset || r.maxPayload != downloadRequest.maxPayload ||
        r.window != downloadRequest.window || r.flags != downloadRequest.flags ||
        generation != secureGeneration || !peerActive || !secureLink.load() || !downloadSubscribed) {
      xSemaphoreGive(lock);
      return;
    }
    PsramSnapshot::Snapshot snapshot{};
    const uint64_t rawCursor = (uint64_t(r.file) << 32) | r.offset;
    snapshotCreating = true;
    auto snapshotResult = snapshots->beginManual(snapshot, rawCursor,
        []() { return appendCaptureStageLocked(true); }, yieldCaptureLock, nullptr);
    snapshotCreating = false;
    if (!downloadPending || streamGeneration != downloadGeneration || generation != secureGeneration ||
        !peerActive || !secureLink.load() || !downloadSubscribed) {
      xSemaphoreGive(lock);
      return;
    }
    // Do not reseal newly arrived UART data on a scan retry. An overwritten
    // snapshot is reported so a new user action can choose a fresh boundary.
    DownloadProtocol::Result result = captureStoreFault ? DownloadProtocol::Io : DownloadProtocol::Gap;
    uint8_t payload[3] = {};
    size_t payloadLength = 0;
    uint16_t acceptedChunk = 0;
    uint32_t size = static_cast<uint32_t>(snapshot.length);
    uint32_t crc = 0;
    if (!captureStoreFault && snapshotResult == PsramSnapshot::Result::Ok && snapshot.length <= UINT32_MAX) {
      const uint16_t mtuPayload = DownloadProtocol::maxPayloadForNotificationMtu(mtu);
      acceptedChunk = r.maxPayload < mtuPayload ? r.maxPayload : mtuPayload;
      if (acceptedChunk && r.window && r.window <= DownloadProtocol::kMaxWindow) {
        payload[0] = acceptedChunk; payload[1] = acceptedChunk >> 8; payload[2] = r.window;
        payloadLength = sizeof(payload); crc = DownloadProtocol::crc32(payload, payloadLength);
        result = DownloadProtocol::Ready;
      } else result = DownloadProtocol::Invalid;
    } else if (captureStoreFault) {
      result = DownloadProtocol::Io;
    } else if (snapshotResult == PsramSnapshot::Result::StoreError) {
      result = DownloadProtocol::Io;
    } else if (snapshotResult == PsramSnapshot::Result::Invalidated) {
      result = DownloadProtocol::SnapshotChanged;
    } else if (snapshotResult == PsramSnapshot::Result::CounterExhausted ||
               snapshotResult == PsramSnapshot::Result::Gap) {
      result = DownloadProtocol::Gap;
    } else result = DownloadProtocol::Invalid;
    if (result == DownloadProtocol::Ready &&
        downloadWindow.begin(0, size, 0, acceptedChunk, r.window,
                             secureLink.load(), downloadSubscribed)) {
      downloadSnapshot = snapshot; downloadSnapshotActive = true;
      downloadStreamReady = false; downloadReadySent = false; downloadEofSent = false;
      clearDownloadFramesLocked();
      encodeDownloadResultLocked(result, r, size, crc, payload, payloadLength, kNotifyReady);
    } else {
      if (result == DownloadProtocol::Ready) { result = DownloadProtocol::Denied; payloadLength = 0; }
      encodeDownloadResultLocked(result, r, size, crc, payload, payloadLength);
    }
    downloadPending = false;
    xSemaphoreGive(lock);
    return;
  }
  if (xSemaphoreTake(fileLock, 0) != pdTRUE) return;
  uint8_t payload[DownloadProtocol::kMaxChunkPayload] = {};
  size_t payloadLength = 0;
  uint32_t size = 0;
  uint32_t crc = 0;
  uint16_t acceptedChunk = 0;
  uint8_t fileSha[32] = {};
  bool cacheFileIdentity = false, deletedFile = false;
  DownloadProtocol::Result result = DownloadProtocol::Io;
  if (fsReady && r.op == DownloadProtocol::List && r.offset != 0) {
    result = DownloadProtocol::Invalid;
  } else if (fsReady && r.op == DownloadProtocol::List) {
    File root = LittleFS.open("/");
    if (root && root.isDirectory()) {
      unsigned lowest = 10000; uint32_t foundSize = 0;
      uint32_t foundRawSize = 0, foundRawDataBytes = 0, foundBlockCount = 0;
      uint16_t foundFlags = 0;
      for (File f = root.openNextFile(); f; f = root.openNextFile()) {
        const char* base = strrchr(f.name(), '/'); base = base ? base + 1 : f.name();
        uint16_t id = 0;
        if (!f.isDirectory() && DownloadProtocol::parseLogFileName(base, id) && id > r.file && id < lowest) {
          lowest = id; foundSize = f.size();
          CaptureBlocks::ArchiveHeader archive{};
          uint8_t encoded[CaptureBlocks::kArchiveHeaderSize];
          if (readArchiveHeader(f, archive, encoded) && archive.rawEnd >= archive.rawStart &&
              archive.rawEnd - archive.rawStart <= UINT32_MAX && archive.rawDataBytes <= UINT32_MAX) {
            foundRawSize = static_cast<uint32_t>(archive.rawEnd - archive.rawStart);
            foundRawDataBytes = static_cast<uint32_t>(archive.rawDataBytes);
            foundBlockCount = archive.blockCount;
            foundFlags = static_cast<uint16_t>(archive.flags);
          } else foundFlags = 0x8000;
        }
      }
      if (lowest == 10000) result = DownloadProtocol::End;
      else {
        result = DownloadProtocol::Ok; size = foundSize;
        payload[0] = lowest; payload[1] = lowest >> 8;
        for (unsigned i = 0; i < 4; ++i) {
          payload[2 + i] = foundRawSize >> (8 * i);
          payload[6 + i] = foundRawDataBytes >> (8 * i);
          payload[10 + i] = foundBlockCount >> (8 * i);
        }
        payload[14] = foundFlags; payload[15] = foundFlags >> 8;
        payloadLength = 16;
        crc = DownloadProtocol::crc32(payload, payloadLength);
      }
    }
  } else if (fsReady && r.op == DownloadProtocol::Info && r.flags == DownloadProtocol::kInfoFingerprint) {
    acceptedChunk = DownloadProtocol::maxPayloadForNotificationMtu(mtu);
    if (!acceptedChunk || r.offset >= 32) result = DownloadProtocol::Invalid;
    else if (r.offset) {
      if (!identity.valid || identity.file != r.file || identity.secureEpoch != generation)
        result = DownloadProtocol::IdentityChanged;
      else {
        size = identity.size;
        payloadLength = acceptedChunk < (32 - r.offset) ? acceptedChunk : (32 - r.offset);
        memcpy(payload, identity.sha256 + r.offset, payloadLength);
        crc = DownloadProtocol::crc32(payload, payloadLength);
        result = DownloadProtocol::FileInfo;
      }
    } else {
      char name[16], path[24];
      if (!DownloadProtocol::formatLogFileName(r.file, name, sizeof(name))) result = DownloadProtocol::Invalid;
      else {
        snprintf(path, sizeof(path), "/%s", name);
        File f = LittleFS.open(path, FILE_READ);
        if (!f) result = DownloadProtocol::NotFound;
        else {
          size = f.size();
          if (sha256File(f, fileSha)) {
            payloadLength = acceptedChunk < sizeof(fileSha) ? acceptedChunk : sizeof(fileSha);
            memcpy(payload, fileSha, payloadLength);
            crc = DownloadProtocol::crc32(payload, payloadLength);
            result = DownloadProtocol::FileInfo; cacheFileIdentity = true;
          } else result = DownloadProtocol::Io;
          f.close();
        }
      }
    }
  } else if (fsReady && r.op == DownloadProtocol::Info && r.flags == DownloadProtocol::kInfoArchiveMeta) {
    acceptedChunk = DownloadProtocol::maxPayloadForNotificationMtu(mtu);
    if (!acceptedChunk || r.offset >= CaptureBlocks::kArchiveHeaderSize) result = DownloadProtocol::Invalid;
    else {
      char name[16], path[24];
      if (!DownloadProtocol::formatLogFileName(r.file, name, sizeof(name))) result = DownloadProtocol::Invalid;
      else {
        snprintf(path, sizeof(path), "/%s", name);
        File f = LittleFS.open(path, FILE_READ);
        CaptureBlocks::ArchiveHeader archive{};
        uint8_t header[CaptureBlocks::kArchiveHeaderSize];
        if (!f) result = DownloadProtocol::NotFound;
        else if (!readArchiveHeader(f, archive, header)) result = DownloadProtocol::Io;
        else {
          size = f.size();
          payloadLength = acceptedChunk < (CaptureBlocks::kArchiveHeaderSize - r.offset) ?
              acceptedChunk : (CaptureBlocks::kArchiveHeaderSize - r.offset);
          memcpy(payload, header + r.offset, payloadLength);
          crc = DownloadProtocol::crc32(payload, payloadLength);
          result = DownloadProtocol::FileInfo;
        }
        if (f) f.close();
      }
    }
  } else if (fsReady && r.op == DownloadProtocol::Info && r.flags == DownloadProtocol::kInfoDelete) {
    char name[16], path[24];
    if (!DownloadProtocol::formatLogFileName(r.file, name, sizeof(name))) result = DownloadProtocol::Invalid;
    else {
      snprintf(path, sizeof(path), "/%s", name);
      if (!LittleFS.exists(path)) result = DownloadProtocol::NotFound;
      else if (LittleFS.remove(path)) { result = DownloadProtocol::Deleted; deletedFile = true; }
      else result = DownloadProtocol::Io;
    }
  } else if (fsReady && r.op == DownloadProtocol::Stream && r.file >= 1 && r.file <= 9999) {
    char name[16], path[24];
    if (!DownloadProtocol::formatLogFileName(r.file, name, sizeof(name))) result = DownloadProtocol::Invalid;
    else {
      snprintf(path, sizeof(path), "/%s", name);
      File f = LittleFS.open(path, FILE_READ);
      if (!f) result = DownloadProtocol::Io;
      else {
        size = f.size();
        uint16_t mtuPayload = DownloadProtocol::maxPayloadForNotificationMtu(mtu);
        acceptedChunk = r.maxPayload < mtuPayload ? r.maxPayload : mtuPayload;
        if (!r.maxPayload || !acceptedChunk || r.offset > size) result = DownloadProtocol::Invalid;
        else if ((r.flags & DownloadProtocol::kStreamRequireIdentity) &&
                 (!identity.valid || identity.file != r.file || identity.size != size ||
                  identity.secureEpoch != generation || !sha256File(f, fileSha) ||
                  memcmp(identity.sha256, fileSha, sizeof(fileSha)))) result = DownloadProtocol::IdentityChanged;
        else {
          payload[0] = acceptedChunk; payload[1] = acceptedChunk >> 8;
          payload[2] = r.window; payloadLength = 3;
          crc = DownloadProtocol::crc32(payload, payloadLength);
          result = DownloadProtocol::Ready;
        }
      }
    }
  } else if (fsReady) result = DownloadProtocol::Invalid;
  xSemaphoreGive(fileLock);
  if (deletedFile) updateFlashUsage();
  xSemaphoreTake(lock, portMAX_DELAY);
  if (downloadPending && secureLink.load() && downloadSubscribed &&
      generation == secureGeneration && streamGeneration == downloadGeneration &&
      r.op == downloadRequest.op && r.file == downloadRequest.file &&
      r.offset == downloadRequest.offset && r.maxPayload == downloadRequest.maxPayload &&
      r.window == downloadRequest.window && r.flags == downloadRequest.flags) {
    if (cacheFileIdentity) {
      downloadFileIdentity.valid = true;
      downloadFileIdentity.file = r.file;
      downloadFileIdentity.size = size;
      downloadFileIdentity.secureEpoch = generation;
      memcpy(downloadFileIdentity.sha256, fileSha, sizeof(fileSha));
    } else if ((r.op == DownloadProtocol::Info && result == DownloadProtocol::IdentityChanged) ||
               (r.op == DownloadProtocol::Stream && !r.flags)) {
      downloadFileIdentity.valid = false;
    }
    uint8_t notifyKind = kNotifySingle;
    if (result == DownloadProtocol::Ready) {
      if (!downloadWindow.begin(r.file, size, r.offset, acceptedChunk, r.window,
                                secureLink.load(), downloadSubscribed)) {
        result = DownloadProtocol::Denied;
        payloadLength = 0;
      } else {
        downloadStreamReady = false; downloadReadySent = false; downloadEofSent = false;
        clearDownloadFramesLocked(); notifyKind = kNotifyReady;
      }
    }
    encodeDownloadResultLocked(result, r, size, crc, payload, payloadLength, notifyKind);
    downloadPending = false;
  }
  xSemaphoreGive(lock);
}

void pumpDownloadNotifications() {
  for (unsigned burst = 0; burst < 2; ++burst) {
    uint8_t packet[DownloadProtocol::kMaxResponseSize] = {};
    uint8_t payload[DownloadProtocol::kMaxChunkPayload] = {};
    size_t packetLength = 0;
    uint16_t connection = 0, handle = 0, file = 0, chunkSize = 0;
    uint8_t windowSize = 0, slot = DownloadWindow::kNoSlot, notifyKind = kNotifySingle;
    esp_gatt_if_t gattsIf = ESP_GATT_IF_NONE;
    uint32_t generation = 0, notifyGeneration = 0, offset = 0, fileSize = 0;
    bool controlPacket = false, needsRead = false, prepared = false;
    bool congested = false;
    bool psramSource = false;
    PsramSnapshot::Snapshot snapshotToRead{};

    xSemaphoreTake(lock, portMAX_DELAY);
    uint32_t now = millis();
    if (!peerActive || !secureLink.load() || !downloadSubscribed) {
      if (downloadPending || downloadNotifyPending || downloadWindow.active()) resetDownloadStreamLocked();
      xSemaphoreGive(lock);
      return;
    }
    if (downloadSendRetryAt && static_cast<int32_t>(now - downloadSendRetryAt) < 0) {
      xSemaphoreGive(lock);
      return;
    }
    connection = peerConnection;
    handle = downloadResponse ? downloadResponse->getHandle() : 0;
    gattsIf = downloadGattsIf;
    generation = downloadGeneration;
    congested = downloadCongested;

    if (downloadNotifyPending && downloadResultLength &&
        downloadResultLength <= sizeof(packet)) {
      packetLength = downloadResultLength;
      memcpy(packet, downloadResult, packetLength);
      controlPacket = true;
      notifyKind = downloadNotifyKind;
      notifyGeneration = downloadNotifyGeneration;
      prepared = true;
    } else if (downloadWindow.active() && downloadStreamReady) {
      if (downloadWindow.readyForEof() && !downloadEofSent) {
        DownloadProtocol::Request end = downloadRequest;
        end.op = DownloadProtocol::Stream;
        end.offset = downloadWindow.fileSize();
        end.maxPayload = downloadWindow.chunkSize();
        end.window = downloadWindow.windowSize();
        encodeDownloadResultLocked(DownloadProtocol::End, end, downloadWindow.fileSize(),
                                   0, nullptr, 0, kNotifyEof);
        if (downloadNotifyPending && downloadResultLength) {
          packetLength = downloadResultLength;
          memcpy(packet, downloadResult, packetLength);
          controlPacket = true; notifyKind = kNotifyEof;
          notifyGeneration = downloadNotifyGeneration; prepared = true;
        }
      } else {
        slot = downloadWindow.nextUnsentSlot();
        if (slot == DownloadWindow::kNoSlot) {
          if (downloadWindow.reserve(slot, offset, chunkSize)) {
            downloadFrameLengths[slot] = 0;
            needsRead = true;
          }
        } else {
          offset = downloadWindow.slotOffset(slot);
          chunkSize = downloadWindow.slotLength(slot);
          needsRead = downloadFrameLengths[slot] == 0;
          if (!needsRead && downloadFrameLengths[slot] <= sizeof(packet)) {
            packetLength = downloadFrameLengths[slot];
            memcpy(packet, downloadFrames[slot], packetLength);
            file = downloadWindow.file(); fileSize = downloadWindow.fileSize();
            prepared = true;
          }
        }
        if (needsRead) {
          file = downloadWindow.file(); fileSize = downloadWindow.fileSize();
          chunkSize = downloadWindow.slotLength(slot);
          windowSize = downloadWindow.windowSize();
          psramSource = file == 0 && downloadSnapshotActive;
          if (psramSource) snapshotToRead = downloadSnapshot;
        }
      }
    }
    xSemaphoreGive(lock);

    if (needsRead) {
      bool readOk = false;
      DownloadProtocol::Result readFailure = DownloadProtocol::Io;
      if (psramSource) {
        if (xSemaphoreTake(lock, 0) != pdTRUE) {
          xSemaphoreTake(lock, portMAX_DELAY);
          if (generation == downloadGeneration && downloadWindow.slotUsed(slot) &&
              !downloadWindow.slotSent(slot)) {
            downloadWindow.rollback(slot); downloadFrameLengths[slot] = 0;
            downloadSendRetryAt = millis() + 5;
          }
          xSemaphoreGive(lock);
          return;
        }
        if (generation == downloadGeneration && downloadSnapshotActive) {
          size_t copied = 0;
          auto syncResult = snapshots->read(snapshotToRead, offset, payload, chunkSize, copied);
          readOk = syncResult == PsramSnapshot::Result::Ok && copied == chunkSize;
          if (syncResult == PsramSnapshot::Result::Invalidated) readFailure = DownloadProtocol::SnapshotChanged;
          else if (syncResult == PsramSnapshot::Result::CounterExhausted ||
              syncResult == PsramSnapshot::Result::Gap) readFailure = DownloadProtocol::Gap;
        }
        xSemaphoreGive(lock);
      } else {
        if (xSemaphoreTake(fileLock, 0) != pdTRUE) {
          xSemaphoreTake(lock, portMAX_DELAY);
          if (generation == downloadGeneration && downloadWindow.slotUsed(slot) &&
              !downloadWindow.slotSent(slot)) {
            downloadWindow.rollback(slot); downloadFrameLengths[slot] = 0;
            downloadSendRetryAt = millis() + 5;
          }
          xSemaphoreGive(lock);
          return;
        }
        char name[16], path[24];
        if (DownloadProtocol::formatLogFileName(file, name, sizeof(name))) {
          snprintf(path, sizeof(path), "/%s", name);
          File f = LittleFS.open(path, FILE_READ);
          if (f && f.size() == fileSize && f.seek(offset)) {
            int n = f.read(payload, chunkSize);
            readOk = n == static_cast<int>(chunkSize);
          }
        }
        xSemaphoreGive(fileLock);
      }

      xSemaphoreTake(lock, portMAX_DELAY);
      if (generation == downloadGeneration && downloadWindow.slotUsed(slot) &&
          downloadWindow.slotOffset(slot) == offset && downloadWindow.slotLength(slot) == chunkSize) {
        if (readOk && peerActive && secureLink.load() && downloadSubscribed) {
          DownloadProtocol::Request data{};
          data.op = DownloadProtocol::Stream; data.file = file; data.offset = offset;
          data.maxPayload = downloadWindow.chunkSize(); data.window = downloadWindow.windowSize();
          uint32_t crc = DownloadProtocol::crc32(payload, chunkSize);
          if (!DownloadProtocol::encodeResponse(downloadFrames[slot], sizeof(downloadFrames[slot]),
                downloadFrameLengths[slot], DownloadProtocol::Ok, data, fileSize, crc,
                payload, chunkSize)) readOk = false;
        }
        if (!readOk) {
          DownloadProtocol::Request errorRequest{};
          errorRequest.op = DownloadProtocol::Stream; errorRequest.file = file;
          errorRequest.offset = offset; errorRequest.maxPayload = downloadWindow.chunkSize();
          errorRequest.window = downloadWindow.windowSize();
          resetDownloadStreamLocked();
          encodeDownloadResultLocked(readFailure, errorRequest, 0, 0, nullptr, 0);
        }
      }
      xSemaphoreGive(lock);
      continue;
    }
    if (!prepared || !packetLength || !handle || gattsIf == ESP_GATT_IF_NONE) return;
    if (congested) return;
    if (esp_ble_get_cur_sendable_packets_num(connection) == 0) {
      xSemaphoreTake(lock, portMAX_DELAY);
      if (generation == downloadGeneration) downloadSendRetryAt = millis() + 10;
      xSemaphoreGive(lock);
      return;
    }

    esp_err_t result = ESP_FAIL;
    bool attempted = false, stopped = false;
    xSemaphoreTake(lock, portMAX_DELAY);
    bool stillCurrent = generation == downloadGeneration && peerActive &&
        peerConnection == connection && secureLink.load() && downloadSubscribed && !downloadCongested;
    if (stillCurrent && controlPacket) {
      stillCurrent = downloadNotifyPending && notifyGeneration == downloadNotifyGeneration;
    } else if (stillCurrent) {
      stillCurrent = downloadWindow.slotUsed(slot) && !downloadWindow.slotSent(slot) &&
          downloadWindow.slotOffset(slot) == offset;
    }
    if (stillCurrent) {
      // One bounded, non-confirmed notification submission; never wait for TX credits here.
      result = esp_ble_gatts_send_indicate(gattsIf, connection, handle,
          static_cast<uint16_t>(packetLength), packet, false);
      attempted = true;
    }
    if (attempted) {
      if (result == ESP_OK) {
        downloadSendFailures = 0; downloadSendRetryAt = 0;
        if (controlPacket && downloadNotifyPending && notifyGeneration == downloadNotifyGeneration) {
          downloadNotifyPending = false; downloadResultLength = 0;
          if (notifyKind == kNotifyReady) downloadReadySent = true;
          else if (notifyKind == kNotifyEof) downloadEofSent = true;
        } else if (!controlPacket && downloadWindow.slotUsed(slot) &&
                   downloadWindow.slotOffset(slot) == offset) {
          downloadWindow.markSent(slot);
        }
      } else {
        ++downloadSendFailures;
        downloadSendRetryAt = millis() + 10;
        if (downloadSendFailures >= 5) {
          DownloadProtocol::Request errorRequest = downloadRequest;
          resetDownloadStreamLocked();
          if (!controlPacket || notifyKind != kNotifySingle)
            encodeDownloadResultLocked(DownloadProtocol::Io, errorRequest, 0, 0, nullptr, 0);
          stopped = true;
        }
      }
    }
    xSemaphoreGive(lock);
    if (stopped) Serial.printf("[GEEK-BLE] notify stopped rc=%d\n", static_cast<int>(result));
  }
}

void render() {
  xSemaphoreTake(lock, portMAX_DELAY);
  bool isSaving = saving, isCapturing = capturing, isFailed = failed;
  bool isExport = exportMode;
  bool pairing = pairPending.load();
  uint32_t code = pairNumber.load();
  uint32_t held = buttonHeldMs;
  uint32_t now = millis();
  bool activity = lastRx && now - lastRx < 100;
  bool isSaved = savedUntil && static_cast<int32_t>(savedUntil - now) > 0;
  bool showMemory = memoryDetailsRequested;
  bool bluetoothConnected = bleConnected.load();
  bool overflow = ring && ring->overwritten();
  size_t used = ring ? ring->size() : 0, capacity = ring ? ring->capacity() : 0;
  CaptureBlocks::BlockRing::Info ringInfo{};
  if (ring) ring->info(ringInfo);
  uint64_t rawReceived = rawBytesReceived;
  size_t bufferUsed = rawBlockStageSize + (compressionBusy ? compressionLength : 0);
  size_t queuedTx = txSize;
  bool hasCapture = rawBytesReceived || used || rawBlockStageSize;
  bool captureLoss = overflow || storeDropBytes || captureStoreFault;
  char msg[30], name[32], localLines[5][39];
  strlcpy(msg, message, sizeof(msg)); strlcpy(name, savedName, sizeof(name));
  memcpy(localLines, lines, sizeof(lines));
  unsigned pct = savePercent; bool writing = writeActive;
  uint64_t fu = flashUsed, ft = flashTotal;
  xSemaphoreGive(lock);

  TFT_eSprite& screen = frame;
  DisplayFrame::clear(screen, black);
  uint16_t bg = isFailed ? screen.color565(70, 0, 0) : isExport ? screen.color565(0, 20, 75) : isCapturing ? screen.color565(0, 50, 55) : screen.color565(0, 35, 0);
  screen.fillRect(0, 0, 240, 20, bg);
  if (held) screen.fillRect(0, 0, min(240U, 240U * held / 2000U), 20, screen.color565(70, 70, 0));
  else if (isSaving) screen.fillRect(0, 0, 240U * pct / 100U, 20, screen.color565(90, 45, 0));
  screen.fillCircle(7, 10, 3, activity ? green : TFT_DARKGREY);
  screen.setTextColor(isFailed || captureLoss ? TFT_RED : isCapturing ? cyan : green);
  screen.setCursor(14, 6);
  if (pairing) screen.print("HOLD BTN 2S TO PAIR");
  else if (captureLoss && !isSaving && !isSaved && !isExport) screen.print(isCapturing ? "CAPTURE GAP" : "GAP - HOLD SAVE");
  else if (!isCapturing && hasCapture && !isSaving && !isSaved && !isFailed && !isExport) screen.print("HOLD BTN 2S TO SAVE");
  else if (isFailed) screen.print(msg);
  else if (isSaving) screen.printf("SAVING %u%%%s", pct, writing ? "*" : "");
  else if (isExport) screen.print(exportEjected ? "EJECTED: HOLD BTN" : "USB READ ONLY");
  else if (isSaved) screen.print(savedWithGaps ? "SAVED WITH GAPS" : name);
  else if (fifoOverflowEvents || driverFullEvents) screen.print("UART LOSS DETECTED");
  else screen.print(isCapturing ? "CAPTURING" : "WAITING");
  if (DisplayState::bluetoothIndicatorVisible(bluetoothConnected)) {
    screen.fillCircle(208, 10, 3, green);
    screen.setTextColor(white); screen.setTextDatum(TR_DATUM); screen.drawString("BLE", 236, 6); screen.setTextDatum(TL_DATUM);
  }
  int y = 25;
  if (pairing) {
    screen.setCursor(4, y); screen.printf("COMPARE %06u", code); y += 16;
  } else if (showMemory) {
    screen.setCursor(4, 25); screen.print("STORAGE / CAPACITY");
    screen.setCursor(4, 41);
    screen.printf("PSRAM %llu/%llu KB",
                  static_cast<unsigned long long>(DisplayState::roundedKilobytes(used)),
                  static_cast<unsigned long long>(DisplayState::roundedKilobytes(capacity)));
    screen.setCursor(4, 57); screen.printf("RAW %llu ZSTD %llu KB",
        static_cast<unsigned long long>(DisplayState::roundedKilobytes(ringInfo.rawStoredBytes)),
        static_cast<unsigned long long>(DisplayState::roundedKilobytes(ringInfo.compressedStoredBytes)));
    screen.setCursor(4, 73); screen.printf("BUFFER %llu/%llu KB",
        static_cast<unsigned long long>(DisplayState::roundedKilobytes(bufferUsed)),
        static_cast<unsigned long long>(DisplayState::roundedKilobytes(2 * CaptureBlocks::kRawBlockSize)));
    screen.setCursor(4, 89); screen.printf("RX %llu KB TX QUEUE %u B",
        static_cast<unsigned long long>(DisplayState::roundedKilobytes(rawReceived)),
        static_cast<unsigned>(queuedTx));
    screen.setCursor(4, 105);
    if (fsReady && ft) screen.printf("FLASH %llu/%llu KB",
        static_cast<unsigned long long>(DisplayState::roundedKilobytes(fu)),
        static_cast<unsigned long long>(DisplayState::roundedKilobytes(ft)));
    else screen.print("FLASH NOT READY");
  }
  if (!showMemory) {
    for (int i = 0; i < 5 && y <= 105; ++i) { screen.setCursor(4, y); screen.print(localLines[i]); y += 16; }
  }
  DisplayFrame::storageBar(screen, ringInfo.rawStoredBytes, ringInfo.compressedStoredBytes, capacity,
      bufferUsed, 2 * CaptureBlocks::kRawBlockSize, fu, ft, TFT_LIGHTGREY, green, TFT_YELLOW, TFT_BLUE);
  screen.pushSprite(0, 0);
}

// Called only after RX is paused and the compression worker has finished.
void saveBuffer() {
  char path[32] = {}, temp[32] = {};
  for (unsigned i = 1; i <= 9999; ++i) {
    char name[16];
    if (!DownloadProtocol::formatLogFileName(i, name, sizeof(name))) break;
    snprintf(path, sizeof(path), "/%s", name);
    snprintf(temp, sizeof(temp), "/capture_%04u.gzt", i);
    if (!LittleFS.exists(path) && !LittleFS.exists(temp)) break;
    path[0] = 0; temp[0] = 0;
  }
  PsramSnapshot::Snapshot snapshot{};
  PsramSnapshot::Info info{};
  xSemaphoreTake(lock, portMAX_DELAY);
  bool ok = path[0] != 0 && !compressionBusy && rawBlockStageSize == 0 &&
      snapshots->begin(snapshot) == PsramSnapshot::Result::Ok &&
      snapshots->info(info) == PsramSnapshot::Result::Ok;
  xSemaphoreGive(lock);
  if (snapshot.length == CaptureBlocks::kArchiveHeaderSize && !snapshot.blockCount) ok = false;
  const size_t total = snapshot.length;
  File f;
  if (ok) { f = LittleFS.open(temp, FILE_WRITE); ok = bool(f); }
  uint8_t chunk[PsramSnapshot::kMaxReadBytes]; size_t pos = 0; uint32_t crc = 0;
  while (ok && pos < total) {
    size_t n = 0;
    xSemaphoreTake(lock, portMAX_DELAY);
    auto readResult = snapshots->read(snapshot, pos, chunk, sizeof(chunk), n);
    xSemaphoreGive(lock);
    if (readResult != PsramSnapshot::Result::Ok || !n) { ok = false; break; }
    xSemaphoreTake(lock, portMAX_DELAY); writeActive = true; xSemaphoreGive(lock);
    render();
    size_t written = f.write(chunk, n);
    xSemaphoreTake(lock, portMAX_DELAY); writeActive = false; xSemaphoreGive(lock);
    if (written != n) { ok = false; break; }
    crc = crc32_le(crc, chunk, n); pos += n;
    xSemaphoreTake(lock, portMAX_DELAY); savePercent = total ? 100 * pos / total : 0; xSemaphoreGive(lock);
    delay(1);
  }
  if (f) { f.flush(); f.close(); }
  uint32_t check = 0; size_t readTotal = 0;
  if (ok) {
    f = LittleFS.open(temp, FILE_READ); ok = bool(f);
    while (ok && f.available()) {
      size_t n = f.read(chunk, sizeof(chunk));
      if (!n) { ok = false; break; }
      check = crc32_le(check, chunk, n); readTotal += n;
    }
    if (f) f.close();
    ok = ok && readTotal == total && check == crc;
  }
  if (ok) ok = LittleFS.rename(temp, path);
  if (!ok && temp[0] && LittleFS.exists(temp)) LittleFS.remove(temp);
  xSemaphoreTake(lock, portMAX_DELAY);
  if (ok) {
    strlcpy(savedName, path + 1, sizeof(savedName)); savedUntil = millis() + 3000;
    savedWithGaps = info.gapCount != 0;
    const auto clearResult = snapshots->clear();
    if (clearResult == PsramSnapshot::Result::Ok) {
      rawBytesReceived = 0; storeDropBytes = 0;
      captureStoreFault = false;
      compressedBlockCount = rawFallbackBacklogCount = rawFallbackSizeCount = rawFallbackErrorCount = 0;
      strlcpy(message, info.gapCount ? "SAVED WITH GAPS" : "SAVED", sizeof(message));
    } else {
      strlcpy(message, "SAVED; BUFFER RETAINED", sizeof(message));
    }
  }
  else { failed = true; strlcpy(message, "SAVE FAILED", sizeof(message)); }
  updateFlashUsage(); saving = false; paused = false; writeActive = false;
  xSemaphoreGive(lock);
}
}

extern "C" bool tud_msc_is_writable_cb(uint8_t) { return false; }

void setup() {
  Serial.begin(115200);
  pinMode(kButton, INPUT_PULLUP); pinMode(kBacklight, OUTPUT); digitalWrite(kBacklight, HIGH);
  captureBootId = (static_cast<uint64_t>(esp_random()) << 32) | esp_random();
  if (!captureBootId) captureBootId = 1;
  screen.init(); screen.setRotation(1); screen.setTextFont(1); screen.setTextSize(1);
  initScreen("PSRAM CHECK", 20);
  lock = xSemaphoreCreateMutex();
  fileLock = xSemaphoreCreateMutex();
  blockPayloadMemory = static_cast<uint8_t*>(heap_caps_malloc(kRingBytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  compressionInput = static_cast<uint8_t*>(heap_caps_malloc(CaptureBlocks::kRawBlockSize,
                       MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  rawBlockStage = static_cast<uint8_t*>(heap_caps_malloc(CaptureBlocks::kRawBlockSize,
                       MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  zstdOutputCapacity = ZSTD_compressBound(CaptureBlocks::kRawBlockSize);
  zstdOutput = static_cast<uint8_t*>(heap_caps_malloc(zstdOutputCapacity,
                        MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  previewQueueMemory = static_cast<uint8_t*>(heap_caps_malloc(kPreviewQueueBytes,
                        MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  Serial.printf("[GEEK-ZSTD] fixed_psram ring=%u worker=%u stage=%u output=%u total=%u task_stack_internal=%u\n",
      static_cast<unsigned>(kRingBytes),
      static_cast<unsigned>(CaptureBlocks::kRawBlockSize), static_cast<unsigned>(CaptureBlocks::kRawBlockSize),
      static_cast<unsigned>(zstdOutputCapacity),
      static_cast<unsigned>(kRingBytes + 2 * CaptureBlocks::kRawBlockSize + zstdOutputCapacity),
      static_cast<unsigned>(kCompressionTaskStackBytes));
  if (!blockPayloadMemory || !compressionInput || !rawBlockStage || !lock || !fileLock) {
    initScreen("PSRAM ERROR", 0); while (true) delay(1000);
  }
  ring = new CaptureBlocks::BlockRing(blockPayloadMemory, kRingBytes);
  snapshots = new PsramSnapshot(*ring);
  if (previewQueueMemory) livePreview.attach(previewQueueMemory, kPreviewQueueBytes);
  else Serial.println("[GEEK-BLE] preview_psram_queue_unavailable fallback=512");
  if (!ring || !snapshots) { initScreen("PSRAM ERROR", 0); while (true) delay(1000); }
  frame.setColorDepth(16);
  if (!frame.createSprite(240, 135)) { initScreen("DISPLAY RAM ERROR", 0); while (true) delay(1000); }
  frame.setTextFont(1); frame.setTextSize(1);
  initScreen("FILESYSTEM", 50);
  fsReady = LittleFS.begin(false, "/littlefs", 10, "littlefs");
  if (!fsReady) { failed = true; strlcpy(message, "FILESYSTEM NOT MOUNTED", sizeof(message)); }
  else updateFlashUsage();
  initScreen("UART", 80);
  Preferences prefs;
  if (prefs.begin("uart", true)) { uint32_t stored = prefs.getUInt("baud", kBaud); if (supportedUartBaud(stored)) { currentBaud = stored; persistedBaud = stored; persistedBaudKnown = true; } prefs.end(); }
  target.setRxBufferSize(8192); target.setTxBufferSize(256); target.onReceiveError(onUartError); target.begin(currentBaud, SERIAL_8N1, kRx, kTx);
  initScreen("READY", 100);
  Serial.printf("[GEEK] psram_total=%u psram_free=%u internal_free=%u internal_largest=%u psram_largest=%u fs=%s fs_total=%llu fs_used=%llu\n",
                static_cast<unsigned>(ESP.getPsramSize()),
                static_cast<unsigned>(heap_caps_get_free_size(MALLOC_CAP_SPIRAM)),
                static_cast<unsigned>(heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT)),
                static_cast<unsigned>(heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT)),
                static_cast<unsigned>(heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM)),
                fsReady ? "mounted" : "mount_failed",
                static_cast<unsigned long long>(flashTotal), static_cast<unsigned long long>(flashUsed));
  Serial.printf("[GEEK] crc32_test=%08x\n", crc32_le(0, reinterpret_cast<const uint8_t*>("123456789"), 9));
  BaseType_t workerResult = xTaskCreatePinnedToCore(compressionTask, "zstd-rx", kCompressionTaskStackBytes,
      nullptr, 1, &compressionTaskHandle, 0);
  if (workerResult != pdPASS) {
    compressionTaskHandle = nullptr;
    Serial.println("[GEEK-ZSTD] worker unavailable; raw storage enabled");
  }
  xTaskCreatePinnedToCore(receiveTask, "uart-rx", 4096, nullptr, 3, nullptr, 0);
  startBle();
}

void loop() {
  static uint32_t lastDraw = 0, lastChange = 0;
  static bool wasConnected = false;
  static uint32_t pressedAt = 0;
  static uint32_t pressPairGeneration = 0;
  static bool pressWasPairing = false;
  static bool longFired = false;
  static bool previous = HIGH, stable = HIGH;
  bool refreshMemoryDetails = false;
  bool button = digitalRead(kButton);
  if (button != previous) { previous = button; lastChange = millis(); }
  if (button != stable && millis() - lastChange >= 40) {
    stable = button;
    if (stable == LOW) {
      pressedAt = millis(); longFired = false;
      xSemaphoreTake(lock, portMAX_DELAY);
      pressPairGeneration = pairGeneration; pressWasPairing = pairPending.load();
      xSemaphoreGive(lock);
    }
    else {
      xSemaphoreTake(lock, portMAX_DELAY);
      buttonHeldMs = 0;
      bool shortPress = !longFired && static_cast<uint32_t>(millis() - pressedAt) < 2000;
      if (DisplayState::shouldShowMemoryDetails(shortPress, pressWasPairing, pairPending.load(), pressPairGeneration == pairGeneration)) {
        memoryDetailsRequested = DisplayState::toggleMemoryDetails(memoryDetailsRequested,
            shortPress, pressWasPairing, pairPending.load(), pressPairGeneration == pairGeneration);
        refreshMemoryDetails = true;
      }
      xSemaphoreGive(lock);
    }
  }
  if (refreshMemoryDetails) updateFlashUsage();
  if (stable == LOW && !longFired) {
    uint32_t elapsed = millis() - pressedAt;
    esp_bd_addr_t address{}; bool confirm = false;
    xSemaphoreTake(lock, portMAX_DELAY);
    buttonHeldMs = elapsed > 2000 ? 2000 : elapsed;
    if (elapsed >= 2000) {
      longFired = true;
      if (pressWasPairing && pairPending.load() && pressPairGeneration == pairGeneration && millis() - pairStart.load() < 30000) {
        memcpy(address, pairAddress, sizeof(address)); pairPending = false; confirm = true;
      } else if (!pressWasPairing && !pairPending.load() && pressPairGeneration == pairGeneration) {
        if (paused || saving || exportMode) { failed = true; strlcpy(message, "SAVE BUSY", sizeof(message)); }
        else { failed = false; saveRequest = true; }
      }
      buttonHeldMs = 0;
    }
    xSemaphoreGive(lock);
    if (confirm) {
      esp_err_t result = esp_ble_confirm_reply(address, true);
      Serial.printf("[GEEK-SEC] numeric_reply accept=1 result=%d\n", static_cast<int>(result));
    }
  }
  esp_bd_addr_t expiredAddress{}; bool expired = false;
  xSemaphoreTake(lock, portMAX_DELAY);
  if (pairPending.load() && millis() - pairStart.load() >= 30000) {
    memcpy(expiredAddress, pairAddress, sizeof(expiredAddress)); pairPending = false; expired = true;
  }
  xSemaphoreGive(lock);
  if (expired) {
    esp_err_t result = esp_ble_confirm_reply(expiredAddress, false);
    Serial.printf("[GEEK-SEC] numeric_reply accept=0 reason=timeout result=%d\n", static_cast<int>(result));
  }
  xSemaphoreTake(lock, portMAX_DELAY);
  bool doSave = saving && !compressionBusy;
  xSemaphoreGive(lock);
  if (doSave) saveBuffer();
  xSemaphoreTake(lock, portMAX_DELAY);
  uint32_t toPersist = (!capturing && !saving && !target.available()) ? persistBaud : 0;
  xSemaphoreGive(lock);
  if (toPersist) {
    Preferences prefs; bool ok = prefs.begin("uart", false);
    if (ok) { ok = prefs.putUInt("baud", toPersist) == sizeof(toPersist); prefs.end(); }
    xSemaphoreTake(lock, portMAX_DELAY);
    if (persistBaud == toPersist) { persistBaud = 0; baudResult = ok ? 2 : 5; persistedBaudKnown = ok; if (ok) persistedBaud = toPersist; }
    xSemaphoreGive(lock);
  }
  processDownload();
  pumpDownloadNotifications();
  bool connected = bleConnected.load();
  if (connected != wasConnected) { logMemory(connected ? "connected" : "disconnected"); wasConnected = connected; }
  if (millis() - lastDraw >= 100) { render(); lastDraw = millis(); }
  delay(2);
}
