import { expect, test } from "bun:test";
import { qrMatrix } from "./qr";

const uri = "otpauth://totp/Evumi%20(analytics.example.com):owner%40example.com?secret=MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43UOV3HO6DZPIYTEMZUGU3DOOBZ&issuer=Evumi+%28analytics.example.com%29&digits=6&period=30";

test("QR matrices pick the smallest version and keep finder, timing and format patterns intact", () => {
  expect(qrMatrix("hello").length).toBe(21);
  const matrix = qrMatrix(uri), size = matrix.length;
  expect((size - 17) % 4).toBe(0);
  expect(size).toBeGreaterThanOrEqual(45);
  const finder = (x: number, y: number) => Array.from({ length: 7 }, (_, dy) => Array.from({ length: 7 }, (_, dx) => matrix[y + dy]![x + dx]));
  const expected = Array.from({ length: 7 }, (_, y) => Array.from({ length: 7 }, (_, x) => Math.max(Math.abs(x - 3), Math.abs(y - 3)) !== 2));
  for (const [x, y] of [[0, 0], [size - 7, 0], [0, size - 7]] as const) expect(finder(x, y)).toEqual(expected);
  for (let i = 8; i < size - 8; i++) { expect(matrix[6]![i]).toBe(i % 2 === 0); expect(matrix[i]![6]).toBe(i % 2 === 0); }
  // Both copies of the 15-bit format information agree.
  const first = [0, 1, 2, 3, 4, 5, 7, 8].map(y => matrix[y]![8]).concat([7, 5, 4, 3, 2, 1, 0].map(x => matrix[8]![x]));
  const second = Array.from({ length: 8 }, (_, i) => matrix[8]![size - 1 - i]).concat(Array.from({ length: 7 }, (_, i) => matrix[size - 7 + i]![8]));
  expect(second).toEqual(first);
  expect(matrix[size - 8]![8]).toBe(true);
  expect(qrMatrix(uri)).toEqual(matrix);
  expect(() => qrMatrix("x".repeat(3000))).toThrow(RangeError);
});
