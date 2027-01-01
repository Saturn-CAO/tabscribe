// 生成扩展图标（纯 Node，无依赖）：深色圆角底 + 像素风声波柱。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'public/icons');
fs.mkdirSync(out, { recursive: true });

function crc32(buf) {
  let c;
  let crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, pixelFn) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixelFn(x, y, size);
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
      raw[o + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// 在 16x16 的逻辑网格上绘制，再按 size 缩放
const GRID = 16;
const bars = [
  [3, 6, 10],
  [5, 4, 12],
  [7, 2, 14],
  [9, 5, 11],
  [11, 7, 9],
];
function inRounded(x, y) {
  const r = 3;
  if (x < r && y < r) return (r - x) ** 2 + (r - y) ** 2 <= r * r;
  if (x >= GRID - r && y < r) return (x - (GRID - r - 1)) ** 2 + (r - y) ** 2 <= r * r;
  if (x < r && y >= GRID - r) return (r - x) ** 2 + (y - (GRID - r - 1)) ** 2 <= r * r;
  if (x >= GRID - r && y >= GRID - r) return (x - (GRID - r - 1)) ** 2 + (y - (GRID - r - 1)) ** 2 <= r * r;
  return true;
}
function colorAt(gx, gy) {
  if (!inRounded(gx, gy)) return [0, 0, 0, 0];
  for (const [bx, y0, y1] of bars) {
    if (gx >= bx && gx <= bx + 1 && gy >= y0 && gy <= y1) return [46, 107, 230, 255];
  }
  return [17, 17, 17, 255];
}
for (const size of [16, 32, 48, 128]) {
  const buf = png(size, (x, y) => {
    const gx = Math.floor((x / size) * GRID);
    const gy = Math.floor((y / size) * GRID);
    return colorAt(gx, gy);
  });
  fs.writeFileSync(path.join(out, `icon${size}.png`), buf);
}
console.log('[gen-icons] icons written to public/icons');
