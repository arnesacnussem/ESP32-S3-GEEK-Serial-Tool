// Exercise the production download checks and esptool-js compressor against
// the release binaries before publishing Pages. Only the board is simulated.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { inflateSync } from 'node:zlib';
import { ESPLoader } from 'esptool-js';
import { downloadImage, flashDevice } from '../flash.js';
import manifest from '../firmware.json' with { type: 'json' };

globalThis.fetch = async path => new Response(await readFile(`dist/${path}`));
const factory = await downloadImage(manifest.tag, manifest.factory);
const update = await downloadImage(manifest.tag, manifest.update);
assert.deepEqual(factory.subarray(0x10000, 0x10000 + update.length), update);
const flash = Buffer.alloc(0x1000000, 0x55);
const loader = new ESPLoader({ transport: { getInfo: () => 'simulated ESP32-S3' }, baudrate: 115200 });
let offset, blocks, resets = 0, erases = 0;
Object.assign(loader, {
  main() { this.chip = { CHIP_NAME: 'ESP32-S3', BOOTLOADER_FLASH_OFFSET: 0 }; this.IS_STUB = true; },
  detectFlashSize: () => '16MB',
  eraseFlash() { flash.fill(0xff); erases++; },
  flashDeflBegin(size, compressed, address) {
    offset = address;
    blocks = [];
    return Math.ceil(compressed / this.FLASH_WRITE_SIZE);
  },
  flashDeflBlock(block, seq) { assert.equal(seq, blocks.length); blocks.push(block); },
  flashDeflFinish() { flash.set(inflateSync(Buffer.concat(blocks)), offset); },
  flashMd5sum(addr, size) { return createHash('md5').update(flash.subarray(addr, addr + size)).digest('hex'); },
  after() { resets++; },
});
await flashDevice(loader, manifest, 'factory', factory, () => {});
assert.equal(offset, 0);
assert.equal(Buffer.compare(flash, factory), 0);
// Fill NVS and LittleFS with recognizable markers and corrupt the installed app.
flash.fill(0x33, 0x9000, 0xe000);
flash.fill(0xaa, 0x310000);
const expected = Buffer.from(flash);
flash.fill(0xff, 0x10000, 0x10000 + update.length);
await flashDevice(loader, manifest, 'update', update, () => {});
assert.equal(offset, 0x10000);
assert.equal(Buffer.compare(flash, expected), 0);
assert.equal(erases, 1);
assert.equal(resets, 2);
console.log('Factory image matches all 16 MiB; update preserved NVS and LittleFS.');
