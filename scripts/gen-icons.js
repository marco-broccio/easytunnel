#!/usr/bin/env node
/*
 * Generates the application and tray icons as PNG files without any external
 * dependency (pure Node: SDF rasterizer + minimal PNG encoder).
 *   node scripts/gen-icons.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT = path.join(__dirname, '..', 'assets');
fs.mkdirSync(OUT, { recursive: true });

// ---------- PNG encoder ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePNG(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- shapes (normalized 0..1 coordinates) ----------
function hex(c) {
  return [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
}
function inRoundRect(x, y, x0, y0, x1, y1, r) {
  const cx = Math.max(x0 + r, Math.min(x, x1 - r));
  const cy = Math.max(y0 + r, Math.min(y, y1 - r));
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}
// Tunnel arch: half annulus on top + two legs, plus a "light" dot inside.
function inArch(x, y, s = 1) {
  const cx = 0.5, cy = 0.5;
  const ro = 0.30 * s, ri = 0.185 * s;
  const bottom = cy + 0.24 * s;
  const d = Math.hypot(x - cx, y - cy);
  if (y <= cy && d <= ro && d >= ri) return true;
  if (y > cy && y <= bottom) {
    if (x >= cx - ro && x <= cx - ri) return true;
    if (x >= cx + ri && x <= cx + ro) return true;
  }
  // ground line
  if (y >= bottom - 0.0 && y <= bottom + 0.06 * s && x >= cx - ro - 0.06 * s && x <= cx + ro + 0.06 * s) {
    return inRoundRect(x, y, cx - ro - 0.06 * s, bottom, cx + ro + 0.06 * s, bottom + 0.06 * s, 0.03 * s);
  }
  // light at the end of the tunnel
  if (Math.hypot(x - cx, y - (cy + 0.07 * s)) <= 0.075 * s) return true;
  return false;
}

function render(size, painter) {
  const SS = 4;
  const buf = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (px + (sx + 0.5) / SS) / size;
          const y = (py + (sy + 0.5) / SS) / size;
          const c = painter(x, y);
          if (c) { r += c[0] * c[3]; g += c[1] * c[3]; b += c[2] * c[3]; a += c[3]; }
        }
      }
      const n = SS * SS;
      const i = (py * size + px) * 4;
      if (a > 0) {
        buf[i] = Math.round(r / a);
        buf[i + 1] = Math.round(g / a);
        buf[i + 2] = Math.round(b / a);
      }
      buf[i + 3] = Math.round((a / n) * 255);
    }
  }
  return encodePNG(size, size, buf);
}

const C1 = hex('#10b981'); // emerald
const C2 = hex('#0ea5e9'); // sky
const C3 = hex('#6366f1'); // indigo

function appPainter(x, y) {
  if (!inRoundRect(x, y, 0.06, 0.06, 0.94, 0.94, 0.22)) return null;
  if (inArch(x, y)) return [255, 255, 255, 1];
  const t = Math.min(1, Math.max(0, (x + y) / 2));
  const lerp = (a, b, k) => a + (b - a) * k;
  const col = t < 0.5
    ? C1.map((v, i) => lerp(v, C2[i], t / 0.5))
    : C2.map((v, i) => lerp(v, C3[i], (t - 0.5) / 0.5));
  return [...col, 1];
}

function trayPainter(color) {
  const c = hex(color);
  return (x, y) => (inArch(x, y, 1.45) ? [...c, 1] : null);
}

fs.writeFileSync(path.join(OUT, 'icon.png'), render(512, appPainter));
fs.writeFileSync(path.join(OUT, 'icon-256.png'), render(256, appPainter));

const TRAY = { idle: '#94a3b8', active: '#10b981', warn: '#f59e0b', error: '#ef4444' };
for (const [name, color] of Object.entries(TRAY)) {
  fs.writeFileSync(path.join(OUT, `tray-${name}.png`), render(32, trayPainter(color)));
  fs.writeFileSync(path.join(OUT, `tray-${name}@2x.png`), render(64, trayPainter(color)));
}
console.log('Icons written to', OUT);
