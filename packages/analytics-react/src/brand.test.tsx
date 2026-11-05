import "../test/dom";
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { ProviderMark } from "./brand";
import { EvumiProvider } from "./provider";
import type { Provider } from "./types";
import { fakeSession } from "../test/fakes";

afterEach(cleanup);

const provider: Provider = {
  id: "cloud",
  name: "Evumi Cloud",
  url: "https://cloud.example.test",
  kind: "managed",
  trusted: true,
  recommended: true,
};

describe("ProviderMark", () => {
  test("uses the bundled inline mark without assetBase", () => {
    const { container } = render(
      <EvumiProvider client={fakeSession()} timeZone="UTC">
        <ProviderMark provider={provider} />
      </EvumiProvider>,
    );
    expect(container.querySelector("svg")).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
  });

  test("loads {kind}.svg from assetBase when the host provides one", () => {
    const { container } = render(
      <EvumiProvider client={fakeSession()} timeZone="UTC" assetBase="https://cdn.example.test/marks/">
        <ProviderMark provider={provider} />
      </EvumiProvider>,
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe("https://cdn.example.test/marks/managed.svg");
  });
});
