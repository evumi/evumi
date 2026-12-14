import { describe, expect, test } from "bun:test";
import { Suspense } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { preloadableLazy } from "./preloadable-lazy";

describe("preloadableLazy", () => {
  test("renders synchronously without triggering Suspense fallback once preloaded", async () => {
    let loads = 0;
    const Sample = ({ label }: { label: string }) => <div>{label}</div>;
    const LazySample = preloadableLazy(async () => {
      loads++;
      return Sample;
    });

    // Deduplicates concurrent preloads
    await Promise.all([LazySample.preload(), LazySample.preload()]);
    expect(loads).toBe(1);

    // Renders synchronously without falling back to Suspense
    const html = renderToStaticMarkup(
      <Suspense fallback={<span>loading</span>}>
        <LazySample label="ready-immediately" />
      </Suspense>,
    );
    expect(html).toBe("<div>ready-immediately</div>");
  });

  test("catches synchronous throws from loader and recovers on retry", async () => {
    let attempt = 0;
    const Sample = () => <div>recovered</div>;
    const LazySample = preloadableLazy(() => {
      attempt++;
      if (attempt === 1) throw new Error("sync failure");
      return Promise.resolve(Sample);
    });

    await expect(LazySample.preload()).rejects.toThrow("sync failure");
    await LazySample.preload();
    expect(attempt).toBe(2);

    const html = renderToStaticMarkup(
      <Suspense fallback={<span>loading</span>}>
        <LazySample />
      </Suspense>,
    );
    expect(html).toBe("<div>recovered</div>");
  });

  test("recreates the underlying React.lazy wrapper after a failed mount so subsequent preload/mount recovers", async () => {
    let attempt = 0;
    const Sample = ({ text }: { text: string }) => <span>{text}</span>;
    const LazySample = preloadableLazy(async () => {
      attempt++;
      if (attempt === 1) throw new Error("chunk 502");
      return Sample;
    });

    // Simulate a first render attempt before preload completes (initializes React.lazy)
    let firstRenderThrew = false;
    try {
      renderToStaticMarkup(<LazySample text="v1" />);
    } catch {
      firstRenderThrew = true;
    }
    expect(firstRenderThrew).toBe(true);
    // Wait a tick for the rejected load promise to settle and clear `pending`
    await new Promise((r) => setTimeout(r, 10));

    // A later preload must reset the latched React.lazy failure and succeed cleanly
    await LazySample.preload();
    expect(attempt).toBe(2);
    const html = renderToStaticMarkup(
      <Suspense fallback={<span>loading</span>}>
        <LazySample text="recovered-after-mount-fail" />
      </Suspense>,
    );
    expect(html).toBe("<span>recovered-after-mount-fail</span>");
  });
});
