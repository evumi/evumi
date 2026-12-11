import { expect, test } from "bun:test";
import { renderToReadableStream } from "react-dom/server";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DataTableProvider } from "@evumi/data-table";
import * as m from "@evumi/i18n/messages";
import type { Board, BoardSummary, Site } from "@evumi/shared";
import type { Me } from "../../lib/session";
import { boardKey, boardsKey } from "./api";
import { BoardPage } from "./board-page";
import { validateBoardSearch, type BoardSearch } from "./board-search";
import { BoardsPage } from "./boards-page";

const site = { id: "site-1", teamId: "team-1", name: "", domain: "one.example", timezone: "UTC", createdAt: 0, canEdit: true } as Site;
const team = (role: Me["teams"][number]["role"]): Me["teams"][number] => ({ id: "team-1", name: "Acme", slug: "acme1", role });
const me = (role: Me["teams"][number]["role"]): Me => ({ user: { id: "u1", name: "Ada", email: "ada@example.test" }, teams: [team(role)], sites: [site] });
const summary = (extra: Partial<BoardSummary> = {}): BoardSummary => ({
  id: "b1", teamId: "team-1", name: "Growth", visibility: "team", createdBy: "u2", createdByName: "Grace", createdAt: 0, updatedAt: Date.UTC(2026, 10, 2),
  version: 3, widgetCount: 3, canEdit: true, ...extra,
});
const board = (extra: Partial<Board> = {}): Board => ({
  ...summary(),
  definition: {
    range: { period: "7d" },
    widgets: [
      { id: "a", kind: "metric", title: "", w: 3, h: "s", siteId: "site-1", filters: [], metric: "visitors" },
      { id: "b", kind: "breakdown", title: "Where they come from", w: 4, h: "m", siteId: "hidden-site", filters: [], dimension: "source", limit: 9 },
      { id: "n", kind: "note", title: "", w: 4, h: "s", text: "Launch week <b>notes</b>" },
    ],
  },
  sites: [site], unavailableSites: { "hidden-site": "no_access" }, ...extra,
});
const escaped = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");

/** Renders a boards page at its real address, with the given responses already in the query cache. */
async function page(url: string, role: Me["teams"][number]["role"], seed: (client: QueryClient) => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  seed(client);
  const root = createRootRoute();
  const list = createRoute({ getParentRoute: () => root, path: "$teamSlug/boards", component: () => <BoardsPage me={me(role)} team={team(role)} /> });
  const detail = createRoute({
    getParentRoute: () => root, path: "$teamSlug/boards/$boardId", validateSearch: validateBoardSearch,
    component: function Detail() { return <BoardPage me={me(role)} team={team(role)} boardId={(detail.useParams() as { boardId: string }).boardId} search={detail.useSearch() as BoardSearch} />; },
  });
  const router = createRouter({ routeTree: root.addChildren([list, detail]), history: createMemoryHistory({ initialEntries: [url] }), isServer: true, origin: "http://localhost" });
  await router.load();
  // The root layout provides the table context. Wait for lazily loaded parts of the frame, then drop React's streaming markers.
  const stream = await renderToReadableStream(<QueryClientProvider client={client}><DataTableProvider><RouterProvider router={router as never} /></DataTableProvider></QueryClientProvider>);
  await stream.allReady;
  return (await new Response(stream).text()).replace(/<!--[\s\S]*?-->/g, "");
}

test("the list shows team and personal boards with their state; an empty team explains what a board is", async () => {
  const html = await page("/acme1/boards", "editor", (client) => client.setQueryData(boardsKey("team-1"), [summary(), summary({ id: "b2", name: "Mine", visibility: "personal", widgetCount: 0 })]));
  expect(html).toContain(`Acme · ${escaped(m.board_list_title())}`);
  expect(html).toContain('href="/acme1/boards/b1"');
  expect(html).toContain('href="/acme1/boards/b2"');
  expect(html).toContain(escaped(m.board_visibility_team()));
  expect(html).toContain(escaped(m.board_visibility_personal()));
  expect(html).toContain(escaped(m.board_new()));
  expect(html).toContain(escaped(m.board_actions_for({ name: "Growth" })));
  const empty = await page("/acme1/boards", "viewer", (client) => client.setQueryData(boardsKey("team-1"), []));
  expect(empty).toContain(escaped(m.board_list_empty_title()));
  expect(empty).toContain(escaped(m.board_list_empty_help()));
  // Viewers keep personal boards, so the empty list still offers to create one.
  expect(empty).toContain(escaped(m.board_new()));
});

test("a board renders its widgets for the reader, without naming sites they cannot open", async () => {
  const html = await page("/acme1/boards/b1", "editor", (client) => client.setQueryData(boardKey("b1"), board()));
  expect(html).toContain("Growth");
  expect(html).toContain(escaped(m.board_edit()));
  // The metric widget is titled by its metric and links to its site; the note is plain text.
  expect(html).toContain(escaped(m.unique_visitors_716b57()));
  expect(html).toContain('href="/one.example"');
  expect(html).toContain("Launch week &lt;b&gt;notes&lt;/b&gt;");
  // The breakdown's site is not readable: its own title stays, the site is described but not named.
  expect(html).toContain("Where they come from");
  expect(html).toContain(escaped(m.board_widget_no_access_title()));
  expect(html).not.toContain("hidden-site");
  expect(html.match(/data-widget="/g)).toHaveLength(3);
  // View mode has no editing controls.
  expect(html).not.toContain("data-move=");
  expect(html).not.toContain(escaped(m.board_save()));

  const readonly = await page("/acme1/boards/b1", "viewer", (client) => client.setQueryData(boardKey("b1"), board({ canEdit: false })));
  expect(readonly).toContain("Growth");
  expect(readonly).not.toContain(`>${escaped(m.board_edit())}<`);
});

test("an empty board, a board of another team and a missing board each say what they are", async () => {
  const empty = await page("/acme1/boards/b1", "editor", (client) => client.setQueryData(boardKey("b1"), board({ definition: { range: { period: "28d" }, widgets: [] }, sites: [], unavailableSites: {} })));
  expect(empty).toContain(escaped(m.board_empty_title()));
  expect(empty).toContain(escaped(m.board_add_first_widget()));
  const viewer = await page("/acme1/boards/b1", "viewer", (client) => client.setQueryData(boardKey("b1"), board({ canEdit: false, definition: { range: { period: "28d" }, widgets: [] }, sites: [], unavailableSites: {} })));
  expect(viewer).toContain(escaped(m.board_empty_readonly()));
  expect(viewer).not.toContain(escaped(m.board_add_first_widget()));
  const foreign = await page("/acme1/boards/b1", "editor", (client) => client.setQueryData(boardKey("b1"), board({ teamId: "another-team" })));
  expect(foreign).toContain(escaped(m.board_not_found_title()));
  expect(foreign).not.toContain("Growth");
  // Nothing cached and nothing fetched during a static render: the page waits instead of guessing.
  const pending = await page("/acme1/boards/b1", "editor", () => {});
  expect(pending).toContain('data-slot="skeleton"');
});
