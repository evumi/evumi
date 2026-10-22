import { deflateSync } from "node:zlib";

export interface NotificationLineChartOptions {
  /** Logical (CSS) dimensions. The PNG contains twice as many pixels per axis. */
  width: number;
  height: number;
  compact?: boolean;
}

const SCALE = 2;
const INDIGO = [99, 102, 241] as const;
const GRID = [228, 228, 231] as const;
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function chunk(type: string, data: Buffer): Buffer {
  const output = Buffer.alloc(data.length + 12);
  output.writeUInt32BE(data.length, 0);
  output.write(type, 4, 4, "ascii");
  data.copy(output, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < output.length - 4; i++) crc = crcTable[(crc ^ output[i]!) & 255]! ^ (crc >>> 8);
  output.writeUInt32BE((crc ^ 0xffffffff) >>> 0, output.length - 4);
  return output;
}

/**
 * Email-safe, opaque PNG with the preview's zero-based line geometry. No labels,
 * invented buckets, remote resources, or chart/browser dependencies. Callers put
 * accessible values and time/axis labels in HTML outside the image.
 *
 * Reject malformed data instead of turning unknown values into zero. Size and
 * bucket limits bound synchronous work and memory before any image allocation.
 */
export function renderLineChartPng(series: readonly number[], options: NotificationLineChartOptions): Buffer {
  const { width, height, compact = false } = options;
  if (!Number.isInteger(width) || width < 64 || width > 1024
    || !Number.isInteger(height) || height < 48 || height > 512) {
    throw new RangeError("Chart dimensions must be integers: width 64–1024, height 48–512");
  }
  if (!Array.isArray(series) || series.length > 200) throw new RangeError("Chart series must contain at most 200 buckets");
  let maximum = 1;
  for (const value of series) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new RangeError("Chart values must be finite nonnegative numbers");
    }
    maximum = Math.max(maximum, value);
  }

  // docs/design/notification-report-preview.html: chartGeometry / plot.
  const left = compact ? 4 : 36;
  const right = width - 8;
  const top = 10;
  const baseline = height - 28;
  const step = 10 ** Math.floor(Math.log10(maximum));
  const roundedMaximum = Math.ceil(maximum / step) * step;
  // Rounding Number.MAX_VALUE up may overflow; the finite maximum still works.
  const ceiling = Number.isFinite(roundedMaximum) ? roundedMaximum : maximum;
  const rasterWidth = width * SCALE;
  const rasterHeight = height * SCALE;
  const pixels = Buffer.alloc(rasterWidth * rasterHeight * 3, 255);
  const coverage = new Uint8Array(rasterWidth * rasterHeight);

  // Distance to a segment gives round caps/joins and a one-pixel antialias edge.
  // Taking the maximum coverage avoids dark seams where adjacent segments meet.
  function segment(x1: number, y1: number, x2: number, y2: number, thickness: number) {
    x1 *= SCALE; y1 *= SCALE; x2 *= SCALE; y2 *= SCALE;
    const radius = thickness * SCALE / 2;
    const dx = x2 - x1, dy = y2 - y1;
    const lengthSquared = dx * dx + dy * dy;
    const minX = Math.max(0, Math.floor(Math.min(x1, x2) - radius - 1));
    const maxX = Math.min(rasterWidth - 1, Math.ceil(Math.max(x1, x2) + radius + 1));
    const minY = Math.max(0, Math.floor(Math.min(y1, y2) - radius - 1));
    const maxY = Math.min(rasterHeight - 1, Math.ceil(Math.max(y1, y2) + radius + 1));
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1,
          ((x + 0.5 - x1) * dx + (y + 0.5 - y1) * dy) / lengthSquared));
        const distance = Math.hypot(x + 0.5 - x1 - t * dx, y + 0.5 - y1 - t * dy);
        const alpha = Math.round(Math.max(0, Math.min(1, radius + 0.5 - distance)) * 255);
        const index = y * rasterWidth + x;
        coverage[index] = Math.max(coverage[index]!, alpha);
      }
    }
  }

  function paint(color: readonly number[]) {
    for (let i = 0; i < coverage.length; i++) {
      if (!coverage[i]) continue;
      const alpha = coverage[i]! / 255;
      for (let channel = 0; channel < 3; channel++) {
        const offset = i * 3 + channel;
        pixels[offset] = Math.round(pixels[offset]! * (1 - alpha) + color[channel]! * alpha);
      }
    }
    coverage.fill(0);
  }

  for (const tick of compact ? [0] : [0, 0.5, 1]) {
    const y = baseline - tick * (baseline - top);
    segment(left, y, right, y, 1);
  }
  paint(GRID);

  const points = series.map((value, index) => ({
    x: series.length === 1 ? (left + right) / 2 : left + index * (right - left) / (series.length - 1),
    y: baseline - (value / ceiling) * (baseline - top),
  }));
  if (points.length === 1) {
    const point = points[0]!;
    segment(point.x, point.y, point.x, point.y, 4);
  }
  for (let i = 1; i < points.length; i++) {
    const start = points[i - 1]!, end = points[i]!;
    segment(start.x, start.y, end.x, end.y, 2);
  }
  paint(INDIGO);

  // PNG truecolor, no alpha/interlace; filter 0 for each scanline.
  const stride = rasterWidth * 3;
  const scanlines = Buffer.alloc((stride + 1) * rasterHeight);
  for (let row = 0; row < rasterHeight; row++) {
    pixels.copy(scanlines, row * (stride + 1) + 1, row * stride, (row + 1) * stride);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(rasterWidth, 0);
  header.writeUInt32BE(rasterHeight, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(scanlines, { level: 6 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
