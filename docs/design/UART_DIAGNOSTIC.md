# Direct UART diagnostic

This is a separate `geek-uart-diag` build profile. It does not alter the normal
GEEK firmware path, initialize BLE, mount LittleFS, access NVS, or save/clear
device data. It starts UART1 at 115200 and changes only its runtime baud. The
normal firmware's saved baud and Flash log files remain untouched. This image
does not use the production PSRAM ring or live-preview queue, so it does not
measure production capture, PSRAM overwrite, preview drops, or BLE contention.

## Build and test

```sh
python -m unittest discover -s tools
pio run -e geek-uart-diag
```

Use `pio run -e geek-uart-diag -t upload` to replace the capture application
with the diagnostic firmware. No filesystem upload is needed. Restore the
capture application with `pio run -e geek -t upload` when finished.

## Wiring and ports

Disconnect the target device. Connect a 3.3 V USB-UART adapter to the GEEK:
TX to GPIO44, RX to GPIO43 and GND to GND. Connect the GEEK USB console
separately. Set `CONTROL_PORT` to the GEEK console and `DATA_PORT` to the
adapter's serial port. The host checks the diagnostic firmware marker before
transmitting binary frames. Without `--run` it only prints the plan.

```sh
python -m pip install pyserial
python tools/geek_uart_diag.py
python tools/geek_uart_diag.py --control-port "$CONTROL_PORT" --data-port "$DATA_PORT" --run
```

The USB console accepts `STATUS`, `SET_BAUD`, `ARM`, and `STOP`. The adapter carries
`NDAP` frames with direction, run ID, sequence, deterministic payload and CRC32.
The modes are: adapter→GEEK RX, GEEK→adapter TX, and simultaneous full duplex.
Defaults are 256 payload bytes per direction, at most 5 seconds per run, and
115200/921600 baud; payload is bounded at 64 KiB and timeout at 60 seconds.
The script rejects a timeout shorter than the 8N1 serialization lower bound plus
1 second, records measured durations and actual byte/frame counts, and restores
the diagnostic boot baud at exit. Baud changes are runtime-only; no NVS write is
performed.

Reports include sequence gaps, duplicates, reordering, CRC/partial frames,
UART FIFO overflow, driver-buffer-full and framing-error counts. PSRAM overwrite
and preview-drop fields are explicitly not instrumented in this isolated image.
Host flush/receive times are measurements of this direct UART path; they are not
simulated BLE or production-firmware throughput claims. Binary test frames are
sent into the attached target, so run them only when that target is safe to
receive test data.
