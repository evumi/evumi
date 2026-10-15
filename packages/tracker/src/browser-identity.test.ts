import { test, expect } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { browserIdentity } from "./browser-identity";

test("simultaneous first tabs and later loads share one ID; sites and browser profiles remain separate", async () => {
  const original = globalThis.indexedDB;
  try {
    globalThis.indexedDB = new IDBFactory();
    const ids = await Promise.all(
      Array.from({ length: 12 }, () => browserIdentity("site.test")),
    );
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(ids).size).toBe(1);
    expect(await browserIdentity("site.test")).toBe(ids[0]!);
    expect(await browserIdentity("other.test")).not.toBe(ids[0]!);
    globalThis.indexedDB = new IDBFactory();
    expect(await browserIdentity("site.test")).not.toBe(ids[0]!);
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: {
        open() {
          throw new Error("storage blocked");
        },
      },
    });
    expect(await browserIdentity("site.test")).toBeNull();
  } finally {
    globalThis.indexedDB = original;
  }
});
