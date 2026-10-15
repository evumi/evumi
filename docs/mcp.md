# MCP with browser OAuth

Evumi exposes a read-only Streamable HTTP endpoint at `https://YOUR_EVUMI_HOST/api/mcp`. Add that URL to an OAuth-capable MCP client. Sign in through the browser, review the client and callback address, choose the permitted sites, and approve. No manually copied OpenPanel-style token is required.

The implementation follows the Fluxship module/service split, using Better Auth's pinned MCP/OAuth provider and the official MCP SDK. OAuth uses authorization code + PKCE S256, dynamic public-client registration, one-hour opaque access tokens, optional rotating refresh tokens (30 days), signed authorization parameters and explicit consent. Tokens are hashed by the provider. Discovery is available at:

- `/.well-known/oauth-protected-resource/api/mcp`
- `/.well-known/oauth-authorization-server/api/auth`

Available tools: `list_sites`, `query_report`, `list_goals`, `list_funnels`, `query_funnel`. Queries use the existing authorized report service and bounded date ranges/row counts. Arbitrary SQL, writes, account credentials and Google tokens are not exposed.

A grant belongs to the signed-in user and OAuth client, with explicitly selected site IDs. Each tool rechecks current membership and site access. Removing access takes effect immediately. In site settings → MCP, revoke a connected application to invalidate its grant, access tokens, refresh tokens and remembered consent. Revocation applies to that application across the user's selected sites.

`MCP_ALLOWED_ORIGINS` is an optional comma-separated allowlist for browser-based MCP clients (HTTPS origins or localhost HTTP). Desktop clients without an Origin are accepted. The MCP endpoint uses Bearer authorization and no credentialed cross-origin cookies. Consent and connection-management endpoints require the Evumi session and exact app Origin. Public OAuth token/registration endpoints do not permit foreign-origin session cookies.

The local tests verify discovery, login continuation, selected-site consent, PKCE rejection, initialize/tools calls, refresh, revocation, missing grants, live membership loss and CORS. Connecting a specific external desktop client is a separate acceptance step; automated protocol tests do not claim every client's interoperability.
