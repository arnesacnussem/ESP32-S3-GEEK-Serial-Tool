# Zstd 分块捕获与 BLE 下载协议 v4（开发期）

## 安全与单一格式

只支持当前 v4 固件与当前网页，不协商、不兼容旧协议/旧存储格式，也不迁移旧文件。LittleFS 原有 `.txt` 文件不会自动删除、覆盖或格式化，但不再列入新 `.gzc` 文件列表。保存只在用户长按后发生；UART 接收按当前保存语义暂停，写入临时文件、复读校验后再原子 rename。任一步骤失败都会保留 PSRAM 缓冲；清空只在 Flash 保存成功后发生，且若 generation 清空失败则提示“文件已保存，缓冲保留”。

控制写入、Notify CCCD 和受保护状态特征仍要求加密 MITM 权限；固件发送/操作前还检查当前 peer、当前连接授权和订阅状态。Secure Connections + MITM + Bond、Numeric Comparison 长按确认及单客户端策略未放宽。ATT 成功不替代应用授权。

IDF 4.4.7 中，`GATTS_CONNECT.ble_addr_type` 来自 L2CAP 当前链路，`AUTH_CMPL.addr_type` 由 BTA SMP 回调通过 `BTM_ReadDevInfo` 查询 BTM 设备/查询记录；两个值只分别记录，不做等值比较。应用仍要求 6 字节 BDA 精确匹配、认证成功且 auth mode 同时满足 SC+MITM+Bond；不做 RPA/identity 归一化。GAP auth-complete 无 GATT `conn_id`；先到认证结果按同一 BDA 缓存 1 秒并一次性绑定。可观察到的新连接、断连和失败清缓存。SDK 不能标识“断连后迟到、且恰逢同地址重连”的旧认证事件；不能声称平台事件可彻底消除此边界。

## 捕获、压缩与有界内存

- UART RX 以原始字节组成 8192-byte 块；不足 8 KiB 的尾块在 PSRAM 同步或长按保存时写入环，不丢尾部。
- UART 接收任务优先级 3；压缩任务优先级 1。接收先将块按 RAW 写入环；工作区空闲且没有活动下载快照时交给后台压缩，不因 UART 驱动仍有数据而跳过。压缩完成后，仅在该 RAW 块仍是最新块且没有活动下载快照时，才将它替换成更小的 Zstd 块；否则保留 RAW，不改变后续块顺序。
- PSRAM ring 覆盖完整旧 record，推进绝对 oldest cursor 并使在途 snapshot 失效。存储失败单独报告，不能把失败的数据当作完整日志。
- 固件预留 1.5 MiB PSRAM 块环、一个 8 KiB staging、一个 8 KiB 后台工作区和一个 `ZSTD_compressBound(8192)` 输出块；没有独立编码队列。块头与编码载荷共同占用环。当前依赖 bound=8284 bytes，Zstd 使用 PSRAM allocator、level 1、`windowLog=13` 和 frame checksum。
- 上述固定 PSRAM 合计 **1,597,532 bytes**，不含其他分配和 Zstd context。x86-64 host 的 Zstd 1.5.5 context/工作区 peak 为 **121,840 bytes**，不是 ESP32 target 测量。
- worker stack 配置 16 KiB（内部 RAM）；RX stack 配置 4 KiB。SyncInfo v2 暴露压缩工作状态、上下文 peak、任务栈 high-water 和 fallback 计数；运行时资源需实际测量。

当前依赖是 PlatformIO `skhaz/ZSTD@1.0.4` 包中的上游 Zstd 1.5.5（包 metadata 标 BSD-1-Clause；Zstd 本体 BSD-3-Clause）；该轻封装最后更新较早，使用 `ZSTD_createCCtx_advanced`、PSRAM allocator、`windowLog=13` 和 `compress2`。Espressif Registry `rderr/esp-idf-zstd@1.5.7` 要求 IDF >=5.0，不适用于此 Arduino-ESP32/IDF 4.4.7 构建。网页使用 `@bokuweb/zstd-wasm@0.0.27`；包 metadata 声明 TypeScript glue 为 MIT，README 声明其 Zstd 为 BSD-3-Clause，单文件 Vite 构建会内联 WASM。已发布 npm 包/PlatformIO wrapper 未带独立 LICENSE 文件；公开分发前应按 upstream notices 保留相应许可文本。

注意：PlatformIO 配置仍使用 generic `esp32-s3-devkitc-1` board metadata（其页面标为 No PSRAM），项目 build flags 启用 `BOARD_HAS_PSRAM` 与 `qio_qspi`；这足以完成编译，但**不能**证明实际 Waveshare GEEK 上的 PSRAM 初始化或剩余容量。硬件运行时若固定分配失败，固件按当前策略显示 `PSRAM ERROR`；Zstd context/output不可用时应走 raw fallback 并由设备日志确认。

## GZC 容器

LittleFS 新日志名为 `log_XX.gzc`。PSRAM snapshot、Flash 文件和传输都使用同一 little-endian 容器；Flash 文件中的块只是 compressed/raw 字节，设备从不解压。

Archive header 固定 52 bytes：

| 偏移 | 字段 |
|---:|---|
| 0–3 | `GZC1` |
| 4–5 | format version 1 |
| 6–7 | header size 52 |
| 8–15 | raw start absolute cursor |
| 16–23 | raw end cursor |
| 24–31 | 有效原始数据字节数（不含 gap） |
| 32–35 | 拼接后原始数据 CRC32 |
| 36–39 | record 数 |
| 40–43 | encoded body size |
| 44–47 | flags，bit 0 表示含 gap |
| 48–51 | header CRC32（覆盖前 48 bytes） |

每个 record header 固定 32 bytes：`BLK1`、codec、保留位、raw absolute offset、raw length、stored length、raw CRC32、header CRC32（覆盖前 28 bytes）。codec 0 为 raw，1 为单个 Zstd frame，2 为明确丢失区间（无 payload）。每个 raw/Zstd block 最多 8192 raw bytes；payload 单独核对 raw CRC，Zstd frame 也带 checksum。文件/Flash identity 是整个 encoded GZC 文件的 SHA-256；浏览器另验每块 CRC、archive 总长度/CRC 和解压后的原始总 CRC。

含 gap 的 archive 可以留存并从设备读出其 metadata，但网页不把它标为完整，不允许作为完整 raw 日志导出。损坏的 GZC header/record、长度不符、解压错误和 CRC 错误都会明确失败；不尝试旧格式猜测。

## GATT v4、续传和互斥

Notify-only response，先完成受保护 CCCD 订阅。有限 4-slot Notify window，设备以 Bluedroid sendable-packet credit/拥塞回调暂停；客户端 ACK 连续编码 offset，CRC/乱序/丢帧有限重试。Flash transport offset 指向 encoded GZC；网页只在完整 raw block 已验证并写入 IndexedDB 后，保存对应的 block-aligned encoded resume offset。断线后浏览器以设备 ID、文件 ID、encoded SHA、raw prefix 和这个编码边界恢复；不同文件/不同身份不能共用前缀。

PSRAM 同步请求使用 raw absolute cursor 定义新 bounded snapshot；cursor 高 14 位放 request selector、低 32 位放 offset，数据通知 offset 独立从 snapshot 的 encoded stream 起点计。只有完整解压并校验的 block 才提交到 IndexedDB。断线/刷新恢复时重新读取受保护 SyncInfo，按 boot ID、clear generation、paused-RX drop count 和绝对游标开启新 snapshot；身份变化、本地 CRC 错误或 ring oldest 超过未读游标时禁止拼接。快照失效返回 `SnapshotChanged`（result 13），网页重新核对身份与已提交游标；若数据仍保留，则保留未完成前缀供用户手动续传，不把快照失效虚报为实际缺口。在线串口终端与可靠同步分离，终端输出不作为完整抓取。

手动 PSRAM 同步在捕获锁内将当时的 UART 暂存尾部提交为一个块并固定快照边界，因此可能产生不足 8 KiB 的块；正常接收仍按 8 KiB 分块。尾块在共享编码器空闲且不与已有快照重叠时**内联压缩**后写入环（快照因此直接包含 Zstd 块）；编码器正忙、压缩失败或结果不更小时保留 RAW 并计入 fallback，不等待后台任务。该内联压缩只在用户手动同步时发生，持续数毫秒并短暂占用捕获锁，正常 UART 接收路径不做同步压缩。扫描期间让出锁，若覆盖或清空使快照失效则明确报告错误，不重新提交后续尾部。READY 超时重发沿用同一活动快照；快照后新到的数据不属于本次同步。打开终端时网页向现有已认证预览特征写入单字节 `01`；固件等待在途 UART 读取完成，再在捕获锁内清空预览队列并跳过驱动已缓冲的旧字节，PSRAM 捕获不受影响。这不是带硬件时间戳的物理串口边界；预览仍可能溢出丢字节。网页不再提供实时记录，已存在的历史缓存不被删除。

Status/SyncInfo 只读；PSRAM clear、选定 Flash GZC 删除仍经网页二次确认，设备要求当前已认证 peer。清空可在捕获或活动快照期间执行：锁内清空环及暂存、递增 generation；压缩工作区保留到旧任务退出，旧 generation 的结果不会写回。已有快照失效，网页不得跨代拼接；保存或导出期间仍拒绝清空。Settings clear 使用同一受保护 Settings 命令并核对 clear generation；旧 4-byte snapshot endpoint 已移除，没有第二套低速/旧协议。

### 控制线格式

控制写入固定 12 bytes、小端、version=4：`version:u8, op:u8, selector/file:u16, offset:u32, maxPayload:u16, window:u8, flags:u8`。op 为 INFO=0、LIST=1、STREAM=2、ACK=3。Flash STREAM 的 selector 是 1–9999 文件 ID，offset 是 encoded GZC offset；PSRAM STREAM 用 flags=2，把 raw cursor 高 14 位放 selector、低 32 位放 offset。后续 PSRAM DATA/ACK selector 为 0，offset 为 snapshot encoded offset。响应 selector 高 2 位为 op，低 14 位为文件 ID/PSRAM cursor 高位。

Notify 响应由 16-byte header 和 payload 组成：version、result、selector、offset:u32、encoded total size:u32、payload CRC32:u32。LIST 每次返回一个下一个递增文件项，payload 为 `fileId:u16, rawRangeBytes:u32, rawDataBytes:u32, blockCount:u32, archiveFlags:u16`，size 为 encoded GZC size。INFO flags=1 分块读 archive SHA-256（32 bytes），flags=4 分块读 GZC archive header（52 bytes），flags=2 只删除该 Flash ID。STREAM READY 的 3-byte payload 是 `chunkSize:u16, window:u8`；Flash READY offset 是 encoded resume boundary。PSRAM READY 回显 raw cursor 请求，之后数据流从新 snapshot encoded offset 0 开始。每个 DATA Notify CRC 覆盖 encoded payload；GZC header、block header 和每块解压后的 raw bytes 另有 CRC 校验。

## MTU 与链路请求

本地 MTU 最多请求 517；每条连接按实测 MTU 限制通知 payload，MTU 517 时最多 496 encoded bytes，MTU 23 时最多 4 bytes。Ready、block header、GZC header 可以跨多条 Notify；网页解析是流式且只保留一个有限 Zstd block 的暂存数据。网页不能假设所有 Android/WebBluetooth 客户端都协商到 517。

连接后最佳努力请求 7.5–15 ms 连接间隔、251-byte DLE 和（SDK 启用 BLE 5 时）2M PHY。请求失败可退回原设置；中心端可选择慢参数。`*_request` 立即返回不表示已协商；`negotiated_conn_params`、`negotiated_data_length`、`negotiated_phy` 与 MTU event 才记录实际结果。链路速率不能单独推断认证等级；认证策略不变。CI、DLE、PHY、重传以及手机栈共同限制吞吐，不保证 100 KB/s。

## 验证范围

Host tests 覆盖：GZC archive/record serialization、raw/Zstd mixed block、尾块、ring wrap/gap/snapshot invalidation、offset resume、header/block/raw/file CRC、Notifications 23/517 MTU、重试/重复/乱序/断连、Flash identity、PSRAM restart/generation/overwrite/pause gaps。`test/zstd_archive_fixture.cpp` 使用 `.pio/libdeps/geek/ZSTD/src` 的上游 1.5.5 实际生成 GZC 样本；网页 Node test 用 `@bokuweb/zstd-wasm` 解码并验证该样本的 8 KiB compressed block 和 137-byte raw tail。

完整 build 只证明工具链兼容；PSRAM 实际剩余、运行时 Zstd context、worker stack high-water、Flash 故障恢复、Android/WebBluetooth/Windows 配对与吞吐仍需硬件验证。
