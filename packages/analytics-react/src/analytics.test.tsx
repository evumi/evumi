import "../test/dom";
import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { EvumiAnalytics } from "./analytics";
import { MetricsBar } from "./report/metrics";
import { BrandIcon } from "../../../apps/web/src/features/reports/brand-icon";
import { dimensionLabel } from "../../../apps/web/src/features/reports/report-rows";
import { getLocale } from "../../i18n/src/index";
import { EvumiProvider } from "./provider";
import type { ConnectRequest, EvumiClient, HostState } from "./types";
import { fakeHost, fakeSession, hostState, overview } from "../test/fakes";

const screen = within(document.body);

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "https://host.example.test/reports");
});

function mount(client: EvumiClient) {
  return render(
    <EvumiProvider client={client} timeZone="UTC">
      <EvumiAnalytics />
    </EvumiProvider>,
  );
}

function withState(state: HostState) {
  return fakeHost(state);
}

test("shared report labels use the requested locale without changing the global locale", () => {
  const before = getLocale();
  expect(dimensionLabel("page", "en")).toBe("Pages");
  expect(dimensionLabel("page", "zh-CN")).not.toBe("Pages");
  expect(getLocale()).toBe(before);
});

test("shared brand icons use the supplied SDK asset resolver", () => {
  const view = render(<BrandIcon name="Chrome" kind="browser" assetUrl={(file) => `data:image/test,${file}`} />);
  expect(view.container.querySelector("img")?.getAttribute("src")).toBe("data:image/test,browser-chrome.svg");
  view.rerender(<BrandIcon name="Chrome" kind="browser" assetUrl={() => undefined} />);
  expect(view.container.querySelector("img")).toBeNull();
});

describe("tiles", () => {
  test("renders the totals", () => {
    render(
      <EvumiProvider client={fakeSession()} timeZone="UTC">
        <MetricsBar current={overview} pending={false} />
      </EvumiProvider>,
    );
    expect(screen.getByText("1,234")).toBeTruthy();
    expect(screen.getByText("42.5%")).toBeTruthy();
    expect(screen.getByText("1:35")).toBeTruthy();
  });
});

describe("host states", () => {
  test("ready renders the trend, metrics and the four breakdown panels only", async () => {
    mount(withState(hostState()));
    expect(await screen.findByText("1,234")).toBeTruthy();
    expect((await screen.findAllByText("google.com")).length).toBeGreaterThan(0);
    for (const title of ["Top pages", "Channels", "Countries", "Browsers", "Sources", "Entry pages", "Exit pages"]) {
      expect(screen.getByRole("tab", { name: title })).toBeTruthy();
    }
    for (const removed of ["Goals", "Properties", "Top events", "Devices", "Filters"]) {
      expect(screen.queryByText(removed)).toBeNull();
    }
  });

  test("the trend chart leaves out dashboard annotations: no session API calls or controls", async () => {
    // Annotations are an Evumi dashboard feature; inside a host they would call the host's own
    // /api/sites/... with its cookies. A host answering such a call must still show nothing.
    const original = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(input instanceof Request ? input.url : String(input));
      return Response.json({ annotations: [{ id: "a1", siteId: "site_1", timestamp: Date.now(), text: "Host release", source: "console", creator: { type: "user", id: null, name: null }, createdAt: 0, updatedAt: 0 }], hasMore: false, canEdit: true });
    }) as typeof fetch;
    try {
      mount(withState(hostState()));
      expect(await screen.findByText("1,234")).toBeTruthy();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(urls.filter((url) => url.includes("/api/sites/"))).toEqual([]);
      expect(document.querySelector("[data-add-annotation]")).toBeNull();
      expect(screen.queryByRole("button", { name: /Host release/ })).toBeNull();
    } finally {
      globalThis.fetch = original;
    }
  });

  test("report row filters all requests and can be removed", async () => {
    const query = mock(async (card: import("./types").CardName, _scope: import("./types").ReportScope) => card === "overview" ? overview : (await import("../test/fakes")).breakdown);
    mount(fakeHost(hostState(), { query: query as import("./types").HostClient["query"] }));
    const row = (await screen.findAllByRole("button", { name: "google.com" }))[0]!;
    fireEvent.click(row);
    await waitFor(() => expect(query.mock.calls.some(([card, scope]) => card === "overview" && scope.filters?.some((f) => f.dimension === "source" && f.operator === "is" && f.values[0] === "google.com"))).toBe(true));
    const beforeEdit = query.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: /Edit filter/ }));
    await waitFor(() => expect(query.mock.calls.slice(beforeEdit).some(([card, scope]) => card === "breakdown/source" && scope.limit === 100 && scope.filters?.length === 0)).toBe(true));
    fireEvent.keyDown(document, { key: "Escape", code: "Escape" });
    const remove = screen.getByRole("button", { name: /Remove filter/ });
    const callsBefore = query.mock.calls.length;
    fireEvent.click(remove);
    await waitFor(() => expect(query.mock.calls.slice(callsBefore).some(([card, scope]) => card === "overview" && scope.filters?.length === 0)).toBe(true));
  });

  test("original report tabs query the selected dimension through the host client", async () => {
    const query = mock(async (card: import("./types").CardName) => card === "overview" ? overview : (await import("../test/fakes")).breakdown);
    mount(fakeHost(hostState(), { query: query as import("./types").HostClient["query"] }));
    const tab = await screen.findByRole("tab", { name: "Entry pages" });
    fireEvent.mouseDown(tab, { button: 0, ctrlKey: false });
    await waitFor(() => expect(query.mock.calls.some(([card]) => card === "breakdown/entry_page")).toBe(true));
  });

  test("offers compact range presets and switches the plotted metric", async () => {
    mount(withState(hostState()));
    await screen.findByText("1,234");
    fireEvent.click(screen.getByText("Total pageviews"));
    expect(screen.getByRole("button", { name: /Total pageviews/ }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(document.querySelector('summary[aria-label="Date range"]')!);
    expect(screen.getByRole("button", { name: "Last 7 days" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "All time" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Last 7 days" }));
    expect(document.querySelector('summary[aria-label="Date range"]')!.textContent).toContain("Last 7 days");
  });

  test("needs_connection lists providers and starts the connect redirect", async () => {
    const connect = mock(async (_request: ConnectRequest) => ({ authorizeUrl: "https://evumi.example.test/authorize" }));
    const client = fakeHost(
      hostState({
        status: "needs_connection",
        binding: null,
        providers: [
          { id: "cloud", name: "Evumi Cloud", url: "https://cloud.example.test", kind: "managed", trusted: true, recommended: true },
        ],
      }),
      { connect },
    );
    mount(client);
    expect(await screen.findByText("Evumi Cloud")).toBeTruthy();
    expect(screen.getByText("Recommended")).toBeTruthy();
    const assign = mock((_url: string) => undefined);
    Object.defineProperty(window.location, "assign", { value: assign, configurable: true });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://evumi.example.test/authorize"));
    expect(connect.mock.calls[0]?.[0]).toMatchObject({ providerId: "cloud" });
    Reflect.deleteProperty(window.location, "assign");
  });

  test("needs_site binds the chosen site and then shows the report", async () => {
    const bind = mock(async () => hostState());
    const client = fakeHost(
      hostState({
        status: "needs_site",
        binding: null,
        dataDomain: "example.com",
        sites: [{ id: "site_1", domain: "example.com", timezone: "UTC", match: "exact", dataStatus: "receiving" }],
      }),
      { bind },
    );
    mount(client);
    fireEvent.click(await screen.findByRole("button", { name: "Use this site" }));
    await waitFor(() => expect(bind).toHaveBeenCalledWith({ siteId: "site_1" }));
    expect(await screen.findByText("1,234")).toBeTruthy();
  });

  test("needs_site explains when no authorized site matches", async () => {
    mount(fakeHost(hostState({ status: "needs_site", binding: null, sites: [] })));
    expect(await screen.findByText("No authorized site matches example.com.")).toBeTruthy();
  });

  test("reauth_required offers to reconnect the existing connection", async () => {
    mount(
      fakeHost(
        hostState({
          status: "reauth_required",
          binding: null,
          connection: {
            id: "conn_1",
            providerId: "cloud",
            team: { id: "t", name: "Team" },
            scopes: ["reports:read"],
            status: "reauth_required",
          },
        }),
      ),
    );
    expect(await screen.findByText("Reconnect to Evumi")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
  });

  test("provider_unavailable shows the unavailable state with a retry", async () => {
    mount(fakeHost(hostState({ status: "provider_unavailable", binding: null })));
    expect(await screen.findByText("Evumi is unavailable")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});

describe("open in Evumi", () => {
  const connected = hostState({
    providers: [
      { id: "cloud", name: "Evumi Cloud", url: "https://cloud.example.test/", kind: "managed", trusted: true, recommended: true },
    ],
    connection: { id: "conn_1", providerId: "cloud", team: { id: "t", name: "Team" }, scopes: ["reports:read"], status: "active" },
  });

  test("links to the bound site in the connected Evumi, in a new tab", async () => {
    mount(fakeHost(connected));
    const link = await screen.findByRole("link", { name: "Open in Evumi" });
    expect(link.getAttribute("href")).toBe("https://cloud.example.test/example.com?period=28d");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  test("passes the selected range when Evumi uses the same period", async () => {
    render(
      <EvumiProvider client={fakeHost(connected)} timeZone="UTC">
        <EvumiAnalytics state={{ range: { preset: "7d" } }} />
      </EvumiProvider>,
    );
    const link = await screen.findByRole("link", { name: "Open in Evumi" });
    expect(link.getAttribute("href")).toBe("https://cloud.example.test/example.com?period=7d");
  });

  test("is hidden for Evumi's own session client", async () => {
    mount(fakeSession());
    expect(await screen.findByText("1,234")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open in Evumi" })).toBeNull();
  });
});

describe("evumi_connect marker", () => {
  test("is removed from the URL and shown as a notice", async () => {
    window.history.replaceState(null, "", "https://host.example.test/reports?range=7d&evumi_connect=cancelled");
    mount(fakeHost(hostState({ status: "needs_connection", binding: null, providers: [] })));
    expect(await screen.findByText("The connection was cancelled.")).toBeTruthy();
    expect(window.location.href).toBe("https://host.example.test/reports?range=7d");
  });
});
