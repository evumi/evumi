# Site directory and public sharing

`/sites` is Explore, a public directory. `GET /api/public/sites` returns only
sites with both public sharing and directory publishing enabled. The directory
is accessible with or without a session, and always uses the public projection:
hidden site identities and restricted report sections remain protected.

After signing in, the default entry automatically opens `/:teamSlug/sites`.
The "Only current team" checkbox is checked and the list includes the member's
authorized private and unlisted sites. Guest members see only granted sites.
Unchecking opens Explore; rechecking returns to the selected team. This explicit
choice is remembered in the browser tab. A new sign-in resets to the team view.
Team routes require membership even when the URL is known.

## Site settings

- **Enable public sharing** permits anonymous visitors and signed-in nonmembers
  to read the allowed public reports.
- **Publish to Explore** additionally makes the site discoverable in `/sites`.
  This option requires public sharing.
- Unlisted shares and shares with hidden identities use `/share/:publicSiteId`.
  Visible, listed sites retain their domain URL.
- Unpublishing removes directory visibility without revoking sharing. Disabling
  public sharing also clears publishing. Re-enabling sharing does not silently
  publish the site again.
- Members retain their existing domain routes and full authorized reports.
  Public section restrictions, identity hiding and path hiding are enforced by
  the server, including direct API requests.

## Team URLs and migration

Team slugs and public share IDs are generated with Nano ID using six lowercase
letters or digits. Team owners and administrators can edit the team slug in
General settings using 4–64 lowercase letters or digits. Public share IDs
remain six characters. Field errors appear inline, and unavailable identifiers
receive a neutral request to choose another identifier. Format and uniqueness are checked on the server; database
constraints protect against collisions. Historical team slugs remain reserved
to their original team and redirect to its current URL.

Control database migration 19 runs transactionally at application startup:

1. Add directory publishing with a default of off.
2. Allocate short team and sharing IDs while retaining old URL aliases.
3. Keep internal team and site IDs, memberships, domain registrations, and all
   analytics data unchanged.

Existing public sites remain accessible but are not automatically published to
Explore. Old `share-<32 hex characters>` links remain valid while sharing is
enabled. Domain registration remains globally unique. The SDK and collection
API do not change.

Before upgrading production, back up the control SQLite database. Validate
private team access, anonymous Explore, old links and restricted report routes
after migration. The migration does not modify DuckDB files.
