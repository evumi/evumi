import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as m from "@evumi/i18n/messages";
import type { Site } from "@evumi/shared";
import { UmamiImport, UmamiImportNote, type UmamiDetails } from "./umami-import";

const site = { id: "site-1", teamId: "team-1", domain: "example.com", timezone: "Europe/Berlin", createdAt: 0 } as Site;
const details: UmamiDetails = {
  format: "umami-events", visitKey: "session_hour", ignoredFiles: ["event_data.csv"], missingColumns: ["hostname"],
  range: { startDate: "2024-01-01", endDate: "2024-03-31", collectedFrom: "2024-04-01" },
  rows: { read: 1500, pageviews: 1200, events: 250, skipped: { invalid: 2, otherEventTypes: 5, outsideRequestedRange: 0, collectedData: 43, unfinishedDay: 0 } },
};
const render = (node: React.ReactNode) => renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);

// Messages render in the test runtime's locale; compare with the same message functions.
const escaped = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");

test("the upload form is offered to administrators only and explains where the export comes from", () => {
  const admin = render(<UmamiImport site={site} canManage onChange={() => {}} />);
  expect(admin).toContain('accept=".csv,.gz,.zip"');
  expect(admin.match(/type="date"/g)).toHaveLength(2);
  expect(admin).toContain(escaped(m.umami_import_how()));
  expect(admin).toContain(escaped(m.umami_import_range_help()));
  expect(admin).toContain('href="/docs/guides/queries#imported-history"');
  const viewer = render(<UmamiImport site={site} canManage={false} onChange={() => {}} />);
  expect(viewer).not.toContain('type="file"');
  expect(viewer).toContain(escaped(m.only_team_owners_and_administrators_620b97()));
});

test("the preview note states what was read and lists only the reasons rows were left out", () => {
  const html = render(<UmamiImportNote details={details} />);
  expect(html).toContain(escaped(m.umami_import_note_summary({ pageviews: "1,200", events: "250", start: "2024-01-01", end: "2024-03-31" })));
  expect(html).toContain(escaped(m.umami_import_note_collected({ date: "2024-04-01", count: "43" })));
  expect(html).toContain(escaped(m.umami_import_note_invalid({ count: "2" })));
  expect(html).toContain(escaped(m.umami_import_note_other({ count: "5" })));
  expect(html).toContain(escaped(m.umami_import_note_visits()));
  expect(html).toContain(escaped(m.umami_import_note_missing({ columns: "hostname" })));
  expect(html).toContain(escaped(m.umami_import_note_ignored({ files: "event_data.csv" })));
  // Nothing was skipped for today or for a requested range, so neither is mentioned.
  expect(html.match(/<li/g)).toHaveLength(6);
  // Other import kinds carry no such details.
  expect(render(<UmamiImportNote details={undefined} />)).toBe("");
});
