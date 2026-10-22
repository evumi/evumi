# Daily and weekly report templates

Status: visual proposal awaiting the user's choice. This document and the
standalone HTML preview are not a production feature or part of v0.1.28.
The visual direction below is a redesign proposal and has not been approved.
Earlier revisions were rejected for excessive borders, shadows, large radii and
nested cards; this revision restructures the hierarchy rather than restyling them.

## Preview

Open [the interactive preview](notification-report-preview.html). It includes
three templates, daily/weekly periods, image/text notification previews, and a
responsive report-page preview. All displayed numbers are synthetic.
The preview uses HTML for the responsive page and SVG for the image mockup;
it does not generate or host production PNG/JPEG files.

Open the HTML directly, or serve it from the repository root:

```sh
python3 -m http.server 19019 --bind 127.0.0.1 --directory docs/design
```

Then visit `http://localhost:19019/notification-report-preview.html`.
It is self-contained and makes no external requests or notification sends.

1. **Overview:** six metrics, period comparisons, and a compact traffic chart.
2. **Trends:** key metrics, a larger chart, top sources and top pages.
3. **Sites:** separate rows and charts for each team site. Visitors are never
   added together as if they were deduplicated across domains.

## Revised visual direction — 2026-10-22

This revision is a proposal for review, not an approved design. It changes the
reading order rather than merely reducing the old cards' decoration:

- **Overview:** a lead visitor figure beside its traffic chart, followed by
  supporting metrics with aligned values and comparisons. The trend should be
  visible before the reader has scrolled past six equally prominent metrics.
- **Trends:** a dominant traffic chart, compact supporting metrics, then sources
  and pages in two quiet ranking columns. Mobile stacks these in reading order.
- **Multiple sites:** separate aligned site summaries with their own values,
  comparisons and small charts. Never create a cross-domain visitor total.

Use Evumi's otter mark and system sans typography. Primary text is `#18181b`,
secondary text `#71717a`, actions `#4f46e5`, and the traffic line `#6366f1`.
Comparisons stay in neutral text with explicit signs (`+`, `−`, `pp`) and the
comparison period, because a rise is not always good (for example bounce rate).
The report is one white surface on a restrained neutral page. There are no metric
outlines, nested cards, shadows, gradients or decorative icon backgrounds.
Only major section boundaries receive a subtle separator. Spacing and type size
carry the hierarchy; supporting text must remain readable on small screens.

HTML and generated SVG share content, chart geometry and visual tokens. The HTML
reflows at narrow widths while the downloadable image retains a deliberate fixed
composition. Both identify synthetic data and include period, timezone and
comparison context. The static image is a summary, not a replacement for the
responsive report page. Notification previews remain on demand, outside the
report's reading flow. The report link returns to and focuses the matching
report without changing the selected template or period.

### Verification of this proposal

- 3 templates × 2 periods × image/text notification modes at 1440px, 390px and
  320px: no page-level or dialog horizontal overflow and no clipped metric
  values, labels or site names.
- Report surface, metrics, charts and rankings compute to `border-width: 0` and
  `box-shadow: none`; only section separators use `#e4e4e7`.
- Charts are keyboard-focusable (←/→/Home/End) with a live readout and an
  expandable data table. The dialog opens on the close button, closes with Esc,
  the close button or a backdrop click, and returns focus to its trigger.
- All six SVG exports parse as XML and include title, description, date,
  timezone and the synthetic-data label.
- Screenshots: [desktop](screenshots/report-desktop.png) and
  [390px](screenshots/report-mobile-390.jpg).

Known limitations: the image is static SVG using system fonts (production
PNG/JPEG needs bundled fonts); the fixed 960px composition is small in a
notification thumbnail, so the full-size link and report link remain necessary;
light theme only; all data is synthetic and the report link only returns to the
preview.

Production generation, hosting, permission checks and delivery are outside this
preview revision. The existing implementation stages below remain conditional on
design approval.

## Confirmed behavior

- Image availability means the **Evumi deployment** can both generate an image
  and provide a reachable HTTPS URL. It is not merely a channel capability.
- When images are available and the destination can present them, send the
  template image with a short summary and a link to the complete report.
- Otherwise send ordinary text and a **View daily report / View weekly report**
  link. Do not depend on the destination rendering Markdown.
- Image rendering, storage or delivery-URL preparation failures must fall back
  to text before sending. Do not send a second notification after an ambiguous
  network response; existing idempotency and retry semantics remain intact.
- Report pages work independently of image generation. Proposed site entries
  are `/:domain/daily` and `/:domain/weekly`; team summaries use an explicitly
  team-scoped route. Links retain the report's period, date and selected scope.
- Existing member/public/share rules apply. A private report never becomes
  publicly readable simply because its link was sent in a notification.

## Implementation after design selection

Use one validated report snapshot for the image, plain-text notification and
report page, as Fluxship already does for its native cards and text. Render
values from analytics; do not use an image-generation model to invent charts.
Default periods cover completed days in each site's timezone; comparisons use
an equally scoped preceding period and preserve unavailable values.

Image support is optional. A local renderer and same-origin image endpoint can
work without R2. Self-hosted installations can disable the feature. An image
URL that a recipient service fetches must use a scoped, expiring token tied to
the specific snapshot; it must not expose arbitrary site data or credentials.
The image route must enforce expiry, revocation and cache policy. Never put an
API key, login token or notification Device Key in that URL.

Bark accepts an `image` URL and Telegram offers `sendPhoto`; other providers
need explicit, verified support. Current Feishu bot-webhook credentials do not
by themselves imply image-upload credentials. Generic webhooks should retain a
stable text-and-report-link contract. An automatic image fallback is a runtime
choice, not an extra user-facing provider-selection form.

A report-page link retains normal access checks. Image URL scope and report
page authorization are deliberately separate because notification providers
cannot use the recipient's Evumi browser session. Runtime image capability and
chosen template should be discoverable through the existing scoped MCP tools.

## Acceptance checks

- Preview and final report use the same period, timezone, filters and metrics.
- Template choice persists and is editable in the existing rule form and MCP.
- Unavailable renderer, failed storage and missing public HTTPS support send
  plain text plus the report link, without delaying the notification.
- Private, public, share-link, revoked-access and cross-team paths are checked.
- PNG/JPEG output has bundled fonts, bounded size and resource use; no full
  Chromium service is required just to send a notification.
- Image generation does not silently activate previously disabled schedules.
- Daily/weekly pages and notification previews work at desktop, 390px and 320px.

## References

- [Bark image parameter](https://bark.day.app/#/params)
- [Telegram sendPhoto](https://core.telegram.org/bots/api#sendphoto)
- Fluxship: `packages/notification/src/daily-report.ts` and provider adapters.
