# Browser and in-app browser attribution

Evumi classifies each new event at the collector, before queueing. Updating this
logic does not require replacing the tracker on every site. Old events are not
reclassified: raw User-Agent strings are not retained.

## Classification order

1. Explicit Electron identity and Electron version.
2. A native app reporting through the mobile SDK or the documented Events API:
   a User-Agent whose first product is `EvumiApp`, as in
   `EvumiApp/2.3.1 (iPhone; iOS 17.4; Mobile)`. It is displayed as **Mobile App**
   with the app's own version as the client version. The token counts only in
   first position, so a WebView or browser that appends it keeps its own name.
3. Explicit application identity, including app variants such as Messenger Lite
   and Threads. These take priority over embedded Chrome, Safari and Facebook
   compatibility tokens.
4. Named browsers such as Quark, Vivo, Huawei, OPPO, MIUI and Samsung Internet.
5. Unnamed Android/iOS WebViews, displayed as **Mobile App** with a neutral mobile
   icon. A WebView without an app token cannot reliably identify its host app.
6. General browsers and supported Client Hints already present on the request.
   Generic Chromium or GREASE brands never replace a named application. Evumi
   does not request additional high-entropy hints from the client.

Browser, browser version, OS, OS version and device are separate dimensions.
The native app User-Agent carries only what these dimensions need: no device
model and no app name. A stock HTTP client's header (`okhttp/…`,
`CFNetwork/… Darwin/…`, `Dalvik/…`) is still counted, but names neither a client
nor, for the first two, an OS; the mobile guide tells native clients to set the
header.
HarmonyOS requires an explicit HarmonyOS/OpenHarmony marker; a Huawei device or
browser alone is not enough. A source/referrer such as Instagram or X is not
proof that the visit happened inside that application's browser. Client Hints
are classification hints, not proof of authenticity or a new visitor identity.

## Icons and maintenance

Every named classification has a local asset in `apps/web/public/icons/brands`.
`sources.json` records provenance. Names and aliases resolve through
`brand-assets.ts`, shared by report cards, detail tables and realtime rows.
Monochrome assets remain visible in dark mode. Unknown clients keep a neutral
fallback; no brand is inferred merely to display a logo.

When adding a rule, include representative public or synthetic tokens, conflicting
engine/app tokens, OS/device expectations and negative cases. The asset tests
check all named outputs and in-app labels, so adding a classifier without a
shipped icon fails the suite. Do not persist visitor UAs/IPs in fixtures or logs.

The current audit checked 81 relevant public UAParser samples for normalized
browser names, plus local version, platform, Client Hints and collector tests.
This is a focused sample comparison, not a claim of parity with every parser rule
or every app version. Real apps can suppress or change their identity tokens.

References: [UAParser API](https://docs.uaparser.dev/api/main/overview.html),
[InApps extension](https://docs.uaparser.dev/api/submodules/extensions/inapps.html),
[Client Hints](https://docs.uaparser.dev/api/main/idata/with-client-hints.html),
[Matomo browser definitions](https://github.com/matomo-org/device-detector/blob/master/regexes/client/browsers.yml).
Evumi uses its own bounded rules; the UAParser runtime is not bundled.
