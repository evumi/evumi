import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { assembleTrackerScript, assetsModule } from "./assets";

describe("assetsModule hosted tracker scripts", () => {
  test("assembleTrackerScript uses ES2017-safe try/finally and cleans up flags even if an add-on throws", () => {
    const plain = assembleTrackerScript(["/*capture*/", "/*errors*/", "/*vitals*/"], []);
    expect(plain).toBe("/*capture*/\n/*errors*/\n/*vitals*/");
    expect(plain).not.toContain("__evumiScriptFlags");

    const legacy = assembleTrackerScript(
      ["globalThis.ran = ['capture'];", "globalThis.seen = window.__evumiScriptFlags; throw new Error('boom');", "globalThis.ran.push('vitals');"],
      ["js-errors"],
    );
    // Must not use ES2019 optional catch binding `catch{`
    expect(legacy).not.toMatch(/\bcatch\s*\{/);
    expect(legacy).toContain('window.__evumiScriptFlags={"js-errors":true}');

    const ctx: any = {};
    ctx.window = ctx;
    expect(() => runInNewContext(legacy, ctx)).toThrow("boom");
    expect(ctx.seen).toEqual({ "js-errors": true });
    expect(ctx.__evumiScriptFlags).toBeUndefined();
  });

  test("serves assembled scripts from injected fixtures, caches responses, and handles legacy flags without prebuilt public artifacts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evumi-assets-test-"));
    try {
      const capturePath = join(dir, "script.js");
      const errorsPath = join(dir, "errors.js");
      const vitalsPath = join(dir, "vitals.js");
      await Promise.all([
        writeFile(capturePath, "/*capture-v1*/"),
        writeFile(errorsPath, "/*errors:data-js-errors*/"),
        writeFile(vitalsPath, "/*vitals:data-web-vitals*/"),
      ]);

      let lookups = 0;
      const app = assetsModule({
        customScriptPath: "",
        resolveFiles: (name) => {
          lookups++;
          if (!/^script(?:\.[a-z-]+)*\.js$/.test(name)) return null;
          return [capturePath, errorsPath, vitalsPath];
        },
      });

      const res1 = await app.handle(new Request("http://localhost/js/script.js"));
      expect(res1.status).toBe(200);
      expect(res1.headers.get("content-type")).toBe("application/javascript");
      const body1 = await res1.text();
      expect(body1).toContain("data-js-errors");
      expect(body1).toContain("data-web-vitals");
      expect(body1).not.toContain("window.__evumiScriptFlags=");
      expect(lookups).toBe(1);

      // Second request serves from bounded in-memory cache without touching disk.
      const res2 = await app.handle(new Request("http://localhost/js/script.js"));
      expect(res2.status).toBe(200);
      expect(await res2.text()).toBe(body1);
      expect(lookups).toBe(1);

      const errRes = await app.handle(new Request("http://localhost/js/script.js-errors.js"));
      expect(errRes.status).toBe(200);
      const errBody = await errRes.text();
      expect(errBody).toContain('window.__evumiScriptFlags={"js-errors":true}');
      expect(errBody).toContain("finally{try{delete window.__evumiScriptFlags}catch(e){window.__evumiScriptFlags=void 0}}");

      const bothRes = await app.handle(
        new Request("http://localhost/js/script.web-vitals.outbound-links.js-errors.js"),
      );
      expect(bothRes.status).toBe(200);
      expect(await bothRes.text()).toContain('window.__evumiScriptFlags={"js-errors":true,"web-vitals":true}');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
