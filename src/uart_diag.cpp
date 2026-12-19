#if defined(UART_DIAGNOSTIC_BUILD)

#include <Arduino.h>
#include <HardwareSerial.h>
#include <driver/uart.h>

#include <atomic>
#include <stdlib.h>
#include <string.h>

#include "uart_diag_protocol.h"

namespace {

constexpr int kRxPin = 44;
constexpr int kTxPin = 43;
constexpr uint32_t kBootBaud = 115200;
constexpr size_t kRxBufferBytes = 8192;
constexpr size_t kTxBufferBytes = 256;
constexpr size_t kRxChunkBytes = 512;
constexpr uint32_t kMinTimeoutMs = 100;
constexpr uint32_t kMaxTimeoutMs = 60000;
constexpr uint32_t kRxQuietMs = 100;
constexpr uint32_t kTxDrainGraceMs = 1000;
constexpr uint32_t kBaudChangeTimeoutMs = 2000;

HardwareSerial target(1);
portMUX_TYPE diagMux = portMUX_INITIALIZER_UNLOCKED;
std::atomic<uint32_t> fifoOverflowEvents{0};
std::atomic<uint32_t> driverFullEvents{0};
std::atomic<uint32_t> framingErrorEvents{0};

enum class TestMode : uint8_t { None, Rx, Tx, Duplex };
enum class TestState : uint8_t { Idle, Armed, Running, Done, TimedOut, Stopped };

struct RunInfo {
  TestMode mode = TestMode::None;
  TestState state = TestState::Idle;
  uint32_t runId = 0;
  uint32_t payloadBytes = 0;
  uint32_t timeoutMs = 0;
  uint32_t startedAt = 0;
  uint32_t lastRxAt = 0;
  uint16_t expectedFrames = 0;
  uint32_t rxWireBytes = 0;
  uint32_t txWireBytes = 0;
  uint32_t txPayloadBytes = 0;
  uint32_t txFramesQueued = 0;
  uint32_t fifoBase = 0;
  uint32_t driverBase = 0;
  uint32_t framingBase = 0;
  bool stopRequested = false;
  bool txDrainDone = false;
  UartDiagProtocol::FrameStats rx{};
};

RunInfo run;
UartDiagProtocol::FrameDecoder decoder;
uint32_t currentBaud = kBootBaud;
uint32_t requestedBaud = 0;
uint32_t baudRequestAt = 0;
uint8_t baudResult = 0;  // 0 idle, 1 pending, 2 applied, 3 timed out, 4 busy/invalid.

const char* modeName(TestMode mode) {
  switch (mode) {
    case TestMode::Rx: return "RX";
    case TestMode::Tx: return "TX";
    case TestMode::Duplex: return "DUPLEX";
    default: return "NONE";
  }
}

const char* stateName(TestState state) {
  switch (state) {
    case TestState::Armed: return "armed";
    case TestState::Running: return "running";
    case TestState::Done: return "done";
    case TestState::TimedOut: return "timeout";
    case TestState::Stopped: return "stopped";
    default: return "idle";
  }
}

bool supportedBaud(uint32_t baud) {
  switch (baud) {
    case 9600: case 19200: case 38400: case 57600: case 115200:
    case 230400: case 460800: case 921600: return true;
    default: return false;
  }
}

bool isTxMode(TestMode mode) {
  return mode == TestMode::Tx || mode == TestMode::Duplex;
}

bool isRxMode(TestMode mode) {
  return mode == TestMode::Rx || mode == TestMode::Duplex;
}

uint32_t frameCountFor(uint32_t payloadBytes) {
  return (payloadBytes + UartDiagProtocol::kMaxPayloadBytes - 1) /
         UartDiagProtocol::kMaxPayloadBytes;
}

bool parseU32(const char* text, uint32_t& value) {
  if (!text || !*text) return false;
  uint64_t parsed = 0;
  for (const char* p = text; *p; ++p) {
    if (*p < '0' || *p > '9') return false;
    parsed = parsed * 10 + static_cast<unsigned>(*p - '0');
    if (parsed > UINT32_MAX) return false;
  }
  value = static_cast<uint32_t>(parsed);
  return true;
}

void onUartError(hardwareSerial_error_t error) {
  if (error == UART_FIFO_OVF_ERROR) ++fifoOverflowEvents;
  else if (error == UART_BUFFER_FULL_ERROR) ++driverFullEvents;
  else if (error == UART_FRAME_ERROR || error == UART_PARITY_ERROR) ++framingErrorEvents;
}

void printError(const char* reason) {
  Serial.printf("[UART-DIAG] ERR reason=%s\n", reason);
}

void printStatus() {
  RunInfo copy;
  uint32_t baud;
  uint8_t baudStatus;
  portENTER_CRITICAL(&diagMux);
  copy = run;
  baud = currentBaud;
  baudStatus = baudResult;
  portEXIT_CRITICAL(&diagMux);

  const uint32_t elapsed = copy.startedAt ? static_cast<uint32_t>(millis() - copy.startedAt) : 0;
  const uint32_t fifo = static_cast<uint32_t>(fifoOverflowEvents.load() - copy.fifoBase);
  const uint32_t driver = static_cast<uint32_t>(driverFullEvents.load() - copy.driverBase);
  const uint32_t framing = static_cast<uint32_t>(framingErrorEvents.load() - copy.framingBase);
  Serial.printf(
      "[UART-DIAG] STATUS profile=uart_diag storage=none nvs_write=none state=%s mode=%s baud=%lu baud_status=%u run=%lu payload_bytes=%lu timeout_ms=%lu elapsed_ms=%lu rx_wire_bytes=%lu rx_frames=%lu rx_payload_bytes=%lu rx_missing=%lu rx_duplicates=%lu rx_out_of_order=%lu rx_bad_crc=%lu rx_foreign=%lu rx_partial=%lu rx_resync_bytes=%lu tx_wire_queued=%lu tx_frames_queued=%lu tx_payload_bytes=%lu tx_drain_done=%u fifo_overflow=%lu driver_full=%lu framing_errors=%lu psram_capture=not_instrumented preview_drop=not_instrumented\n",
      stateName(copy.state), modeName(copy.mode), static_cast<unsigned long>(baud),
      static_cast<unsigned>(baudStatus), static_cast<unsigned long>(copy.runId),
      static_cast<unsigned long>(copy.payloadBytes), static_cast<unsigned long>(copy.timeoutMs),
      static_cast<unsigned long>(elapsed), static_cast<unsigned long>(copy.rxWireBytes),
      static_cast<unsigned long>(copy.rx.validFrames), static_cast<unsigned long>(copy.rx.payloadBytes),
      static_cast<unsigned long>(copy.rx.missingFrames), static_cast<unsigned long>(copy.rx.duplicates),
      static_cast<unsigned long>(copy.rx.outOfOrder), static_cast<unsigned long>(copy.rx.badCrc),
      static_cast<unsigned long>(copy.rx.foreignFrames), static_cast<unsigned long>(copy.rx.partialFrames),
      static_cast<unsigned long>(copy.rx.resyncBytes), static_cast<unsigned long>(copy.txWireBytes),
      static_cast<unsigned long>(copy.txFramesQueued), static_cast<unsigned long>(copy.txPayloadBytes),
      static_cast<unsigned>(copy.txDrainDone), static_cast<unsigned long>(fifo),
      static_cast<unsigned long>(driver), static_cast<unsigned long>(framing));
}

bool splitTokens(char* line, char* tokens[], size_t tokenCapacity, size_t& tokenCount) {
  tokenCount = 0;
  char* save = nullptr;
  for (char* token = strtok_r(line, " \t\r", &save); token;
       token = strtok_r(nullptr, " \t\r", &save)) {
    if (tokenCount == tokenCapacity) return false;
    tokens[tokenCount++] = token;
  }
  return true;
}

void handleCommand(char* line) {
  char* tokens[6] = {};
  size_t count = 0;
  if (!splitTokens(line, tokens, 6, count) || count == 0) {
    printError("command");
    return;
  }

  if (strcmp(tokens[0], "STATUS") == 0 && count == 1) {
    printStatus();
    return;
  }
  if (strcmp(tokens[0], "SET_BAUD") == 0 && count == 2) {
    uint32_t baud = 0;
    if (!parseU32(tokens[1], baud) || !supportedBaud(baud)) {
      printError("baud");
      return;
    }
    portENTER_CRITICAL(&diagMux);
    const bool active = run.state == TestState::Armed || run.state == TestState::Running || requestedBaud;
    if (active) baudResult = 4;
    else {
      requestedBaud = baud;
      baudRequestAt = millis();
      baudResult = 1;
    }
    portEXIT_CRITICAL(&diagMux);
    if (active) printError("busy");
    else Serial.printf("[UART-DIAG] BAUD_PENDING baud=%lu\n", static_cast<unsigned long>(baud));
    return;
  }
  if (strcmp(tokens[0], "ARM") == 0 && count == 5) {
    TestMode mode = TestMode::None;
    if (strcmp(tokens[1], "RX") == 0) mode = TestMode::Rx;
    else if (strcmp(tokens[1], "TX") == 0) mode = TestMode::Tx;
    else if (strcmp(tokens[1], "DUPLEX") == 0) mode = TestMode::Duplex;
    uint32_t runId = 0, payloadBytes = 0, timeoutMs = 0;
    if (mode == TestMode::None || !parseU32(tokens[2], runId) ||
        !parseU32(tokens[3], payloadBytes) || !parseU32(tokens[4], timeoutMs) ||
        payloadBytes == 0 || payloadBytes > UartDiagProtocol::kMaxFrames * UartDiagProtocol::kMaxPayloadBytes ||
        timeoutMs < kMinTimeoutMs || timeoutMs > kMaxTimeoutMs) {
      printError("bounds");
      return;
    }
    if (target.available() != 0 || uart_wait_tx_done(UART_NUM_1, 0) != ESP_OK) {
      printError("uart_not_idle");
      return;
    }
    const uint16_t expectedFrames = static_cast<uint16_t>(frameCountFor(payloadBytes));
    portENTER_CRITICAL(&diagMux);
    const bool active = run.state == TestState::Armed || run.state == TestState::Running || requestedBaud;
    if (!active) {
      run = {};
      run.mode = mode;
      run.state = TestState::Armed;
      run.runId = runId;
      run.payloadBytes = payloadBytes;
      run.timeoutMs = timeoutMs;
      run.expectedFrames = expectedFrames;
    }
    portEXIT_CRITICAL(&diagMux);
    if (active) printError("busy");
    else Serial.printf("[UART-DIAG] ARMED run=%lu mode=%s payload_bytes=%lu frames=%u timeout_ms=%lu\n",
                       static_cast<unsigned long>(runId), modeName(mode),
                       static_cast<unsigned long>(payloadBytes), static_cast<unsigned>(expectedFrames),
                       static_cast<unsigned long>(timeoutMs));
    return;
  }
  if (strcmp(tokens[0], "STOP") == 0 && count == 1) {
    portENTER_CRITICAL(&diagMux);
    bool active = run.state == TestState::Armed || run.state == TestState::Running;
    if (active) run.stopRequested = true;
    portEXIT_CRITICAL(&diagMux);
    Serial.printf("[UART-DIAG] STOP_REQUESTED active=%u\n", static_cast<unsigned>(active));
    return;
  }
  printError("command");
}

void applyBaudRequest() {
  uint32_t baud = 0, requestedAt = 0;
  bool pending = false;
  portENTER_CRITICAL(&diagMux);
  pending = requestedBaud != 0;
  baud = requestedBaud;
  requestedAt = baudRequestAt;
  portEXIT_CRITICAL(&diagMux);
  if (!pending) return;

  if (static_cast<uint32_t>(millis() - requestedAt) >= kBaudChangeTimeoutMs) {
    portENTER_CRITICAL(&diagMux);
    if (requestedBaud == baud) { requestedBaud = 0; baudResult = 3; }
    portEXIT_CRITICAL(&diagMux);
    return;
  }
  if (target.available() != 0 || uart_wait_tx_done(UART_NUM_1, 0) != ESP_OK) return;

  target.updateBaudRate(baud);
  portENTER_CRITICAL(&diagMux);
  if (requestedBaud == baud) {
    currentBaud = baud;
    requestedBaud = 0;
    baudResult = 2;
  }
  portEXIT_CRITICAL(&diagMux);
}

void publishDecoderStats() {
  const auto stats = decoder.stats();
  portENTER_CRITICAL(&diagMux);
  run.rx = stats;
  portEXIT_CRITICAL(&diagMux);
}

void uartDiagnosticTask(void*) {
  uint8_t rxBuffer[kRxChunkBytes] = {};
  uint8_t txFrame[UartDiagProtocol::kMaxFrameBytes] = {};
  uint32_t activeRunId = 0;
  uint32_t activePayloadBytes = 0;
  uint32_t activeTimeoutMs = 0;
  uint16_t activeFrames = 0;
  TestMode activeMode = TestMode::None;
  uint16_t txSequence = 0;
  size_t txFrameLength = 0, txFrameOffset = 0;
  uint32_t txDrainStartedAt = 0;
  bool localTxDrainDone = true;

  for (;;) {
    applyBaudRequest();

    bool startRun = false;
    TestState state;
    bool stopRequested;
    uint32_t runId, payloadBytes, timeoutMs, startedAt, lastRxAt;
    uint16_t expectedFrames;
    TestMode mode;
    portENTER_CRITICAL(&diagMux);
    state = run.state;
    if (state == TestState::Armed) {
      startRun = true;
      activeMode = run.mode;
      activeRunId = run.runId;
      activePayloadBytes = run.payloadBytes;
      activeTimeoutMs = run.timeoutMs;
      activeFrames = run.expectedFrames;
      run.startedAt = millis();
      run.lastRxAt = run.startedAt;
      run.fifoBase = fifoOverflowEvents.load();
      run.driverBase = driverFullEvents.load();
      run.framingBase = framingErrorEvents.load();
      run.state = TestState::Running;
      run.txDrainDone = !isTxMode(activeMode);
      state = TestState::Running;
    }
    stopRequested = run.stopRequested;
    runId = run.runId; payloadBytes = run.payloadBytes; timeoutMs = run.timeoutMs;
    startedAt = run.startedAt; lastRxAt = run.lastRxAt;
    expectedFrames = run.expectedFrames; mode = run.mode;
    portEXIT_CRITICAL(&diagMux);

    if (startRun) {
      const uint16_t rxFrames = isRxMode(activeMode) ? activeFrames : 0;
      decoder.begin(activeRunId, UartDiagProtocol::kHostToGeek, rxFrames);
      txSequence = 0; txFrameLength = txFrameOffset = 0; txDrainStartedAt = 0;
      localTxDrainDone = !isTxMode(activeMode);
      publishDecoderStats();
    }

    if (state == TestState::Running) {
      const int available = target.available();
      if (available > 0) {
        int count = available;
        if (count > static_cast<int>(sizeof(rxBuffer))) count = sizeof(rxBuffer);
        count = target.read(rxBuffer, count);
        if (count > 0) {
          decoder.feed(rxBuffer, static_cast<size_t>(count));
          portENTER_CRITICAL(&diagMux);
          run.rxWireBytes += static_cast<uint32_t>(count);
          run.lastRxAt = millis();
          lastRxAt = run.lastRxAt;
          portEXIT_CRITICAL(&diagMux);
          publishDecoderStats();
        }
      }

      const uint32_t elapsed = static_cast<uint32_t>(millis() - startedAt);
      const bool timedOut = elapsed >= timeoutMs;
      const bool mayGenerate = !stopRequested && !timedOut;
      if ((stopRequested || timedOut) && isTxMode(mode) && !localTxDrainDone && !txDrainStartedAt)
        txDrainStartedAt = millis();
      if (isTxMode(mode)) {
        if (!txFrameLength && txSequence < expectedFrames && mayGenerate) {
          const uint32_t payloadOffset = static_cast<uint32_t>(txSequence) * UartDiagProtocol::kMaxPayloadBytes;
          uint16_t payloadLength = static_cast<uint16_t>(payloadBytes - payloadOffset);
          if (payloadLength > UartDiagProtocol::kMaxPayloadBytes)
            payloadLength = UartDiagProtocol::kMaxPayloadBytes;
          txFrameLength = UartDiagProtocol::makeFrame(
              runId, UartDiagProtocol::kGeekToHost, txSequence, payloadLength,
              txFrame, sizeof(txFrame));
          txFrameOffset = 0;
        }
        if (txFrameLength && txFrameOffset < txFrameLength) {
          int writable = target.availableForWrite();
          if (writable > 0) {
            size_t count = txFrameLength - txFrameOffset;
            if (count > static_cast<size_t>(writable)) count = static_cast<size_t>(writable);
            if (count > 128) count = 128;
            const size_t written = target.write(txFrame + txFrameOffset, count);
            if (written) {
              txFrameOffset += written;
              portENTER_CRITICAL(&diagMux);
              run.txWireBytes += static_cast<uint32_t>(written);
              portEXIT_CRITICAL(&diagMux);
            }
          }
        }
        if (txFrameLength && txFrameOffset == txFrameLength) {
          const uint16_t payloadLength = UartDiagProtocol::read16(txFrame + 11);
          portENTER_CRITICAL(&diagMux);
          ++run.txFramesQueued;
          run.txPayloadBytes += payloadLength;
          portEXIT_CRITICAL(&diagMux);
          ++txSequence;
          txFrameLength = txFrameOffset = 0;
        }
        if (txSequence >= expectedFrames && txFrameLength == 0) {
          if (uart_wait_tx_done(UART_NUM_1, 0) == ESP_OK) localTxDrainDone = true;
          else if (!txDrainStartedAt) txDrainStartedAt = millis();
        }
        if (!mayGenerate && txFrameLength == 0 && !localTxDrainDone &&
            uart_wait_tx_done(UART_NUM_1, 0) == ESP_OK) localTxDrainDone = true;
      }

      const auto stats = decoder.stats();
      const bool rxComplete = !isRxMode(mode) ||
          (stats.validFrames >= expectedFrames && static_cast<uint32_t>(millis() - lastRxAt) >= kRxQuietMs);
      const bool txComplete = !isTxMode(mode) || localTxDrainDone;
      const bool drainExpired = txDrainStartedAt &&
          static_cast<uint32_t>(millis() - txDrainStartedAt) >= kTxDrainGraceMs;
      if ((rxComplete && txComplete) ||
          ((stopRequested || timedOut) && (txComplete || drainExpired))) {
        decoder.finish();
        publishDecoderStats();
        portENTER_CRITICAL(&diagMux);
        run.txDrainDone = localTxDrainDone;
        run.state = stopRequested ? TestState::Stopped : (timedOut ? TestState::TimedOut : TestState::Done);
        run.stopRequested = false;
        portEXIT_CRITICAL(&diagMux);
      }
    }

    vTaskDelay(pdMS_TO_TICKS(1));
  }
}

void processConsole() {
  static char line[96];
  static size_t length = 0;
  static bool overflow = false;
  while (Serial.available()) {
    const int input = Serial.read();
    if (input < 0) break;
    const char c = static_cast<char>(input);
    if (c == '\n') {
      if (overflow) printError("command_too_long");
      else if (length) {
        line[length] = '\0';
        handleCommand(line);
      }
      length = 0; overflow = false;
    } else if (c != '\r') {
      if (length + 1 < sizeof(line)) line[length++] = c;
      else overflow = true;
    }
  }
}

}  // namespace

void setup() {
  Serial.begin(115200);  // USB console: control and diagnostics only.
  target.setRxBufferSize(kRxBufferBytes);
  target.setTxBufferSize(kTxBufferBytes);
  target.onReceiveError(onUartError);
  target.begin(kBootBaud, SERIAL_8N1, kRxPin, kTxPin);
  const BaseType_t created = xTaskCreatePinnedToCore(
      uartDiagnosticTask, "uart-diag", 4096, nullptr, 4, nullptr, 0);
  if (created != pdPASS) {
    Serial.println("[UART-DIAG] FATAL task_create_failed");
    return;
  }
  Serial.printf("[UART-DIAG] READY profile=uart_diag boot_baud=%lu rx_pin=%d tx_pin=%d max_payload=65536 nvs_write=none fs_write=none ble=off\n",
                static_cast<unsigned long>(kBootBaud), kRxPin, kTxPin);
}

void loop() {
  processConsole();
  delay(1);
}

#endif  // UART_DIAGNOSTIC_BUILD
