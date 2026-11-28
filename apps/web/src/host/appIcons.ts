/**
 * The app icons a phone puts on its Home Screen, drawn when first asked for.
 *
 * The same mark as the page's favicon — a white hexagon on the violet-to-sky
 * gradient — rasterised here into PNG, so the repository carries no binary
 * images and the bundle no asset directory. Full-bleed squares: iOS and
 * Android cut their own rounded shape, and the hexagon sits well inside the
 * central 80% a maskable icon keeps.
 */
import { crc32, deflateSync } from "node:zlib";

const FROM = [0x8b, 0x5c, 0xf6];
const TO = [0x38, 0xbd, 0xf8];
/** The favicon's hexagon in its 20-unit box, and its stroke width. */
const HEXAGON: ReadonlyArray<readonly [number, number]> = [
  [10, 3.6],
  [15.5, 6.8],
  [15.5, 13.2],
  [10, 16.4],
  [4.5, 13.2],
  [4.5, 6.8],
];
const STROKE = 1.4;

function distanceToSegment(px: number, py: number, a: readonly [number, number], b: readonly [number, number]): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** One square PNG of the mark, `size` pixels a side. */
export function renderAppIcon(size: number): Buffer {
  const scale = size / 20;
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    const row = y * (size * 4 + 1);
    rows[row] = 0; // filter: none
    for (let x = 0; x < size; x += 1) {
      const t = (x + y) / (2 * (size - 1));
      const ux = (x + 0.5) / scale;
      const uy = (y + 0.5) / scale;
      let distance = Infinity;
      for (let index = 0; index < HEXAGON.length; index += 1) {
        distance = Math.min(distance, distanceToSegment(ux, uy, HEXAGON[index]!, HEXAGON[(index + 1) % HEXAGON.length]!));
      }
      // One pixel of anti-aliasing at the stroke's edge.
      const coverage = Math.max(0, Math.min(1, (STROKE / 2 - distance) * scale + 0.5));
      const offset = row + 1 + x * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const base = FROM[channel]! + (TO[channel]! - FROM[channel]!) * t;
        rows[offset + channel] = Math.round(base + (255 - base) * coverage);
      }
      rows[offset + 3] = 255;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The icon routes and their sizes: Android's two, and the 180 px iOS asks for. */
export const APP_ICON_SIZES: Readonly<Record<string, number>> = {
  "/icon-192.png": 192,
  "/icon-512.png": 512,
  "/apple-touch-icon.png": 180,
};

const cache = new Map<number, Buffer>();

export function appIcon(size: number): Buffer {
  let icon = cache.get(size);
  if (!icon) {
    icon = renderAppIcon(size);
    cache.set(size, icon);
  }
  return icon;
}
