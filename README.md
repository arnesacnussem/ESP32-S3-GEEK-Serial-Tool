# ESP32-S3-GEEK Serial Tool

**[打开在线控制台](https://arnesacnussem.github.io/ESP32-S3-GEEK-Serial-Tool/)** · [USB 在线刷写](#usb-在线刷写) · [下载固件](https://github.com/arnesacnussem/ESP32-S3-GEEK-Serial-Tool/releases/latest)

控制台通过 Web Serial 刷写固件，通过 Web Bluetooth 连接设备、收发串口数据和同步日志。

把一块 [Waveshare ESP32-S3-GEEK](https://docs.waveshare.com/ESP32-S3-GEEK) 接到目标设备的串口上，随手记录日志，不必一直开着串口助手。板载小屏显示最近输出和存储用量；需要整理日志时，用蓝牙连上网页控制台同步、查看和下载。

项目仍在开发中。长时间运行、高负载和断电等情况尚未充分验证，**重要日志请同时用其他方式备份**。

![在线串口终端显示示例启动日志](docs/images/console-terminal-wide.png)

用 **3.3 V TTL** 串口接收日志，默认 **115200、8N1**。只采集时，目标设备 TX 接 GEEK 的 GPIO44，两端 GND 相连。需要从网页发送命令时，再把 GPIO43 接到目标设备 RX。

[构建与烧录](#构建与烧录) · [接线](#接线) · [使用](#使用) · [数据保存](#数据在哪)

## 界面预览

### ESP32-S3-GEEK 板载屏幕

![板载屏幕模拟图：左侧显示最近五行串口日志，右侧显示存储详情](docs/images/device-display.png)

左图是捕获时的串口输出。短按 **BOOT** 切换到右图，查看 PSRAM、收发缓冲和 Flash 用量。底部色条从左到右依次表示原始块（绿）、Zstd 压缩块（黄）、接收缓冲（蓝）和 Flash 占用（灰）。

两幅画面使用固件的绘制代码和示例数据模拟，按屏幕原始分辨率 240 × 135 渲染后放大。

### 网页控制台

以下截图使用模拟设备和示例日志。状态页可以直接查看当前 PSRAM 快照，关闭查看器后不会留下本地副本。

**状态**：连接情况、PSRAM 编码载荷、压缩统计和接收诊断。

![状态页](docs/images/console-status-wide.png)

<details>
<summary>展开查看日志、设备设置和手机界面</summary>

**日志与缓存**：同步当前 PSRAM 缓冲、读取 Flash 日志，并管理已校验的本地记录。

![日志与缓存](docs/images/console-cache-wide.png)

**只读日志查看器**：Monaco 提供搜索、行号、自动换行和日志关键字着色。

![Monaco 日志查看器](docs/images/console-viewer-wide.png)

**设备设置**：切换 UART 波特率，并查看接收诊断。

![设备设置](docs/images/console-settings-wide.png)

**手机上（390 px）**：四个标签页保持一行排列。

<img src="docs/images/console-status-mobile.png" alt="手机上的状态页" width="360">

</details>

## 硬件

ESP32-S3、16 MB Flash、2 MB PSRAM，240 × 135 ST7789 屏幕和一个 BOOT 按钮。仓库同时包含设备固件和配套网页控制台。

## 能做什么

**设备端**

- 接收串口输出，在屏幕上显示最近几行日志、系统状态和存储用量条。
- 日志先进入 PSRAM 环形缓冲区，写满后覆盖最旧的内容。
- 把 UART 数据按 8 KiB 分块，在后台用 Zstd 压缩后存入缓冲；压缩来不及或没有收益时保留原始块。
- 长按 BOOT 约 2 秒，把当前缓冲区保存到 Flash，写入后再读回校验（保存期间暂停接收）；串口仍在持续输出时需要等它静默约 5 秒才能保存；短按切换「存储详情」页。
- 首次蓝牙配对时在屏幕上显示 6 位数字，长按 BOOT 确认。

**网页控制台**（四个标签页）

- **状态**：设备与连接状态、PSRAM 编码载荷、压缩统计、接收诊断（FIFO 溢出、驱动缓冲满、覆盖字节、内存水位）。
- **在线串口终端**：打开后显示此后收到的串口输出，可切换 Ghostty / 普通终端，可向目标设备发送数据；接收显示换行默认自动识别，也可手动指定 CRLF / LF / CR / 原样。
- **日志与缓存**：把 PSRAM 当前缓冲同步到本地，读取并下载 Flash 日志，查看和下载已经保存到浏览器的记录。
- **设备设置**：切换 UART 波特率（9600 – 921600，保存到设备 NVS）。

**本地缓存**

- 同步或下载的数据先完整校验（分块 CRC32、连续偏移、结束校验、整段 SHA-256），再写入浏览器 IndexedDB。
- 完整记录可以用只读 Monaco 查看器打开（搜索、行号、自动换行、日志关键字着色），下载时按 UTF-8 文本导出为 `.txt`。
- 不连接设备也能查看和下载已保存的本地记录；未完成或校验失败的记录不可导出。
- 中断的传输可以从已校验的偏移续传。

## 接线

| 目标设备 | ESP32-S3-GEEK | 作用 |
| --- | --- | --- |
| TX | RX / GPIO44 | 接收目标设备的输出 |
| RX | TX / GPIO43 | 向目标设备发送数据，按需连接 |
| GND | GND | 共地 |

串口使用 **3.3 V TTL 电平**，不要直接连接 5 V 逻辑或 RS-232 电平。接线前核对板卡版本与连接器方向，也不要随意互连两边的电源引脚。

默认串口参数为 **115200、8N1**。

## 使用

1. 按上表接线并为 GEEK 供电，目标设备的输出会开始进入缓冲区。
2. 打开[在线控制台](https://arnesacnussem.github.io/ESP32-S3-GEEK-Serial-Tool/)，点击「连接设备」，选择 `GEEK-Capture`。自行部署时需要 HTTPS；本地开发可用 localhost。
3. 首次配对时，核对浏览器所在设备与 GEEK 屏幕上的数字是否一致，一致就在 GEEK 上长按 BOOT 约 2 秒。
4. 在网页上查看在线终端、同步 PSRAM 缓冲，或读取 Flash 中已保存的日志。也可以在设备上长按 BOOT 把当前缓冲保存到 Flash（需串口已静默约 5 秒）。

固件与网页请使用同一最新版本；开发阶段不保证与旧版协议或旧存储格式兼容。

### 数据在哪

- **PSRAM 缓冲**：掉电即失，写满后覆盖最旧内容。网页「同步当前缓冲」会把当前保留的内容（包括尚未凑满 8 KiB 的暂存尾部）作为一次快照取到浏览器；同步不改动设备缓冲，也不清除数据。
- **Flash 日志**：只有在设备上长按 BOOT 才会写入，按 `log_01.gzc`、`log_02.gzc` 依次命名（`.gzc` 容器内是逐块的原始或 Zstd 数据）。校验通过后设备的 PSRAM 缓冲会被清空，避免重复保存；保存失败则保留缓冲。网页下载 Flash 日志同样先落到本地缓存，再查看或导出。
- **浏览器本地记录**：保存在 IndexedDB，清除站点数据会一并清除。

## USB 在线刷写

适用于 Waveshare ESP32-S3-GEEK（16 MB Flash、2 MB PSRAM）。**进入下载模式前请先保存 PSRAM 日志**，重启后未保存的数据会丢失。

1. 用电脑上的 Chrome 或 Edge 打开[在线控制台](https://arnesacnussem.github.io/ESP32-S3-GEEK-Serial-Tool/)。先断开控制台的蓝牙连接，点击「USB 刷写固件」。无需蓝牙配对。
2. 关闭串口监视器。按住 GEEK 的 BOOT 键插入 USB，插好后松开。
3. 选择刷写方式，再选择 GEEK 对应的 USB 串口：
   - **更新固件**（默认）：适用于已安装本项目且分区表匹配的设备。仅写入应用 `geek-update.bin`（`0x10000`），保留 Flash 日志、设置和配对信息。
   - **首次安装 / 恢复**：适用于新板或需要重装的设备。写入完整镜像 `geek-factory.bin`（`0x0`），包含引导程序、分区表、应用和空白 LittleFS。**清空全部 Flash 数据**，请先备份。
4. 等待写入和校验完成，期间保持 USB 连接和页面打开。若设备未自动启动，重新插拔 USB。

网页会校验下载文件的 SHA-256，并在写入后核对 Flash 校验值。也可在 [GitHub Releases](https://github.com/arnesacnussem/ESP32-S3-GEEK-Serial-Tool/releases/latest) 下载 `.bin` 和 `SHA256SUMS`，使用 esptool 按上述地址写入。

## 构建与烧录

安装 [PlatformIO Core](https://docs.platformio.org/en/latest/core/installation/index.html) 和 [Node.js](https://nodejs.org/)（建议 22 LTS 或更新版本）。在仓库根目录构建固件，确认串口后执行最后一行烧录：

```sh
pio run -e geek
pio device list
pio run -e geek -t upload
```

固件位于 `.pio/build/geek/firmware.bin`。连接多个设备时，在烧录命令末尾加上 `--upload-port` 和对应的串口名。

空白设备的 LittleFS 日志分区需要初始化一次。**下面的命令会覆盖该分区已有数据**，只在确认分区为空或已备份后执行：

```sh
pio run -e geek -t uploadfs
```

构建网页并在本机预览：

```sh
cd web
npm ci
npm test
npm run build
npx vite preview
```

产物是单文件 `web/dist/index.html`，可直接部署到任意 HTTPS 静态站点，无需应用服务器。当前构建还会生成 `manifest.webmanifest`、Service Worker、PNG 图标和传统浏览器使用的 `favicon.ico`；把整个 `web/dist/` 目录部署后，支持安装为 PWA 和离线打开页面。即使只复制 `index.html`，页面本身仍可正常运行，只是没有 PWA 安装和离线壳能力。更多细节见 [WEB_CONSOLE.md](docs/design/WEB_CONSOLE.md)。

自行托管 USB 刷写功能时，还需将 [web/firmware.json](web/firmware.json) 中 `tag` 对应的两个 `.bin` 文件放入 `web/dist/firmware/<tag>/`。GitHub Pages 部署会自动下载并验证这两个文件。

## 一些限制

- PSRAM 是易失存储，缓冲区满时旧数据会被覆盖；断电后未保存的内容会丢失。
- 保存到 Flash 时 UART 接收会暂停，持续输入可能丢数据。在线终端是尽力而为的预览，不能当作完整日志。
- 在线终端只显示打开之后收到的数据；打开时会重置设备的预览队列，但仍在硬件 FIFO 中、尚未进入驱动的旧字节可能跨过这个边界。
- 快照边界是软件在捕获锁下确定的瞬间，不是物理串口时间戳；已在 FIFO 中的字节会进入后续数据。
- BLE 状态信息可被未认证客户端读取，不应视为私密信息；配置、发送和日志传输等操作需要认证。
- 手动同步时如果暂存尾部存在，会在捕获锁内做一次不超过 8 KiB 的内联压缩，这段时间的接收时序尚未实测。

## 更多资料

- [BLE 下载与归档设计](docs/design/BLE_DOWNLOAD_DESIGN.md)
- [网页控制台说明](docs/design/WEB_CONSOLE.md)
- [在线串口终端协议](src/LIVE_PREVIEW_PROTOCOL.md)
- [UART 诊断工具](docs/design/UART_DIAGNOSTIC.md)
