# Daily and weekly report templates

Status: visual proposal awaiting the user's choice. This document and the
standalone HTML preview are not a production feature or part of v0.1.28.
The current visual direction has not been approved; it is being handed off
for further design work. The latest request is to remove excessive borders,
shadows and layered card styling throughout the preview.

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

The existing Evumi type, colors and restrained surfaces remain the baseline.
The latest visual revision removes outlined cards, shadows, gradients and
decorative icon tiles. Keep a plain white report, two-column metrics, neutral
values, small colored comparisons and generous spacing between sections.
Only section boundaries use a faint separator. The HTML page and exported
SVG image use the same flat treatment, including notification previews.
The report itself is centered; notification previews open on demand so preview
controls do not compete with the report. At 390px the overview retains two
columns, and at 320px it switches to one column to keep values readable. Choose the
layout before implementing notification rendering or deploying these pages.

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
