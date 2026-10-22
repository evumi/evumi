import { expect, test } from "bun:test";
import { inflateSync } from "node:zlib";
import { renderLineChartPng } from "./notification-email-chart";

const dimensions = { width: 320, height: 210 };
const indigo = [99, 102, 241];
const white = [255, 255, 255];

function decode(png: Buffer) {
  expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunks: string[] = [];
  let width = 0, height = 0;
  const compressed: Buffer[] = [];
  for (let offset = 8; offset < png.length;) {
    const size = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + size);
    // Independently calculate CRC bit by bit (not the encoder's lookup table).
    let crc = 0xffffffff;
    for (const byte of png.subarray(offset + 4, offset + 8 + size)) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
    expect(png.readUInt32BE(offset + 8 + size)).toBe((crc ^ 0xffffffff) >>> 0);
    chunks.push(type);
    if (type === "IHDR") {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      expect([...data.subarray(8)]).toEqual([8, 2, 0, 0, 0]);
    }
    if (type === "IDAT") compressed.push(data);
    offset += size + 12;
  }
  expect(chunks).toEqual(["IHDR", "IDAT", "IEND"]);
  const rows = inflateSync(Buffer.concat(compressed));
  expect(rows.length).toBe(height * (width * 3 + 1));
  for (let row = 0; row < height; row++) expect(rows[row * (width * 3 + 1)]).toBe(0);
  return {
    width, height,
    pixel(x: number, y: number) {
      const offset = Math.floor(y * 2) * (width * 3 + 1) + 1 + Math.floor(x * 2) * 3;
      return [...rows.subarray(offset, offset + 3)];
    },
  };
}

test("writes deterministic, valid 2× PNG chunks and actual line segments", () => {
  const png = renderLineChartPng([0, 10, 0], dimensions);
  expect(png.equals(renderLineChartPng([0, 10, 0], dimensions))).toBe(true);
  const chart = decode(png);
  expect([chart.width, chart.height]).toEqual([640, 420]);
  // 36px left, 8px right, 10px top, 28px bottom as in preview geometry.
  expect(chart.pixel(36, 182)).toEqual(indigo);
  expect(chart.pixel(174, 10)).toEqual(indigo);
  expect(chart.pixel(312, 182)).toEqual(indigo);
  expect(chart.pixel(105, 96)).toEqual(indigo);
  expect(chart.pixel(174, 140)).toEqual(white); // no bar or filled area
});

test("zero values stay on zero baseline and empty series never invents traffic", () => {
  const empty = decode(renderLineChartPng([], dimensions));
  expect(empty.pixel(120, 182)).toEqual([228, 228, 231]);
  expect(empty.pixel(120, 10)).toEqual([228, 228, 231]);
  expect(empty.pixel(120, 96)).toEqual([228, 228, 231]);
  expect(empty.pixel(120, 70)).toEqual(white);
  const zero = decode(renderLineChartPng([0, 0, 0], dimensions));
  expect(zero.pixel(120, 182)).toEqual(indigo);
  expect(zero.pixel(120, 70)).toEqual(white);
});

test("single bucket is a centered point, never a fabricated full-width line", () => {
  for (const value of [0, 10]) {
    const chart = decode(renderLineChartPng([value], dimensions));
    const y = value === 0 ? 182 : 10;
    expect(chart.pixel(174, y)).toEqual(indigo);
    expect(chart.pixel(120, y)).toEqual([228, 228, 231]);
  }
});

test("compact plots keep only baseline and use 4px left inset", () => {
  const chart = decode(renderLineChartPng([0, 10], { width: 246, height: 85, compact: true }));
  expect(chart.pixel(4, 57)).toEqual(indigo);
  expect(chart.pixel(238, 10)).toEqual(indigo);
  expect(chart.pixel(50, 10)).toEqual(white);
  expect(chart.pixel(50, 33.5)).toEqual(white);
  expect(chart.pixel(50, 57)).toEqual([228, 228, 231]);
});

test("line uses rounded zero-baseline scale rather than minimum-value scale", () => {
  const chart = decode(renderLineChartPng([11, 19], dimensions));
  // Ceiling is 20, so 11 lands at 182 - 11/20 * 172 = 87.4.
  expect(chart.pixel(36, 87.5)).toEqual(indigo);
  expect(chart.pixel(36, 182)).toEqual([228, 228, 231]);
});

test("strict values and bounded buckets reject malformed input", () => {
  for (const value of [NaN, Infinity, -Infinity, -1, "12", null, undefined]) {
    expect(() => renderLineChartPng([value as number], dimensions)).toThrow(RangeError);
  }
  expect(() => renderLineChartPng(new Array(3), dimensions)).toThrow(RangeError);
  expect(() => renderLineChartPng(new Array(201).fill(1), dimensions)).toThrow(RangeError);
  expect(() => renderLineChartPng(new Array(200).fill(1), dimensions)).not.toThrow();
  // Large finite input must not overflow the scale and disappear.
  const chart = decode(renderLineChartPng([0, Number.MAX_VALUE], dimensions));
  expect(chart.pixel(312, 10)).toEqual(indigo);
});

test("bounds dimensions before allocating and supports minimum/maximum sizes", () => {
  for (const width of [0, -1, 63, 1025, Infinity, NaN, 320.5]) {
    expect(() => renderLineChartPng([], { ...dimensions, width })).toThrow(RangeError);
  }
  for (const height of [0, -1, 47, 513, Infinity, NaN, 210.5]) {
    expect(() => renderLineChartPng([], { ...dimensions, height })).toThrow(RangeError);
  }
  for (const [width, height] of [[64, 48], [1024, 512]] as const) {
    const png = renderLineChartPng([0, 1], { width, height });
    expect(png.readUInt32BE(16)).toBe(width * 2);
    expect(png.readUInt32BE(20)).toBe(height * 2);
    expect(png.length).toBeLessThan(100_000);
  }
});
