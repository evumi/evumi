# Third-Party Notices

Evumi incorporates or distributes data and components from the following third-party projects. Each retains its own copyright and license terms.

---

## 1. Plausible Analytics Tracker (MIT)

- **Path**: `packages/tracker-assets/vendor/` (bundled into `packages/tracker`)
- **Upstream**: https://github.com/plausible/analytics/tree/v3.2.1/tracker
- **License**: MIT License
- **Copyright**: Copyright 2020 Plausible Insights OÜ
- Full upstream license text is preserved in `packages/tracker-assets/vendor/npm_package/LICENSE.md` and `packages/tracker/LICENSE`.

---

## 2. Matomo Device Detector Bot Rules (LGPL-3.0-or-later)

- **Path**: `apps/server/src/data/matomo-bots.json`
- **Upstream**: https://github.com/matomo-org/device-detector (release `6.3.2`)
- **License**: GNU Lesser General Public License v3.0 or later (`LGPL-3.0-or-later`)
  - Official LGPL-3.0 text: https://www.gnu.org/licenses/lgpl-3.0.txt
  - Official GPL-3.0 text: https://www.gnu.org/licenses/gpl-3.0.txt
- **Notes**: `apps/server/src/data/matomo-bots.json` is an extracted data file regenerated deterministically via `bun scripts/update-bot-rules.ts` (which pins upstream SHA-256 checksums). Operators may modify or replace `apps/server/src/data/matomo-bots.json` independently without modifying Evumi's source code.

---

## 3. Matomo Referrer Spam List (Public Domain)

- **Path**: `apps/server/src/data/referrer-spam.json`
- **Upstream**: https://github.com/matomo-org/referrer-spam-list
- **License**: Public Domain (no copyright claimed by upstream)

---

## 4. X4BNet Datacenter & VPN Lists (MIT)

- **Path**: `apps/server/src/data/datacenter-ipv4.txt`, `apps/server/src/data/datacenter-ipv6.txt`
- **Upstream**: https://github.com/X4BNet/lists_vpn
- **License**: MIT License

```text
MIT License

Copyright (c) 2024 X4B

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 5. Apple iCloud Private Relay Egress Ranges

- **Path**: `apps/server/src/data/private-relay-egress.txt`
- **Upstream**: https://mask-api.icloud.com/egress-ip-ranges.csv (published by Apple for network operators)

---

## 6. Natural Earth World Map Geometry (Public Domain)

- **Path**: `packages/ui/src/data/world.json`
- **Upstream**: Natural Earth via `world-atlas` (`countries-110m.json`)
- **License**: Public Domain (see `packages/ui/src/data/NOTICE.md`)

---

## 7. Litestream (Apache-2.0)

- **Path**: Installed in container images (`Dockerfile`)
- **Upstream**: https://github.com/benbjohnson/litestream
- **License**: Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

---

## 8. DB-IP Geolocation Attribution (Optional Runtime Data)

Evumi does not bundle GeoIP databases. When operators supply a DB-IP Lite MMDB database, Evumi renders the required "IP Geolocation by DB-IP" attribution link (CC-BY-4.0) in geographic report views.

---

## 9. Brand, Browser, and OS Icons

- **Path**: `apps/web/public/icons/brands/` (provenance listed in `sources.json`)
- Many icons are sourced from [Simple Icons](https://github.com/simple-icons/simple-icons) (`CC0-1.0`).
- **Android Robot** (`os-android.ico`): Reproduced or modified from work created and shared by Google and used according to terms described in the Creative Commons 3.0 Attribution License (`CC-BY-3.0`).
- **Linux Tux** (`os-linux.png`): Original Tux mascot by Larry Ewing (`lewing@isc.tamu.edu`) and The GIMP.
- All third-party product names, logos, and trademarks remain the property of their respective owners and are used solely to identify traffic sources, browsers, and operating systems in analytics reports.
