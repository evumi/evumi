# Security Policy

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through one of these channels:
- **GitHub Private Vulnerability Reporting** (Security → Advisories → Report a vulnerability)
- **Email**: `support@bunship.site`

Please include:
- Affected version or commit SHA
- Reproduction steps or proof of concept
- Impact assessment (e.g., tenant isolation, auth bypass, SSRF, XSS, SQL/DuckDB injection)

We aim to acknowledge reports within 48 hours and coordinate a fix before public disclosure.

## Scope & Security Model

Evumi is designed around the following core boundaries:
- **Single DuckDB writer**: Only `apps/analytics` opens DuckDB databases; internal HTTP routes require `INTERNAL_API_SECRET`.
- **Tenant & site authorization**: All console, Stats/Sites API, and MCP queries enforce server-side team roles, site grants, or scoped Bearer keys.
- **Privacy by default**: Raw IP addresses and raw User-Agent strings are never persisted to queue payloads, DuckDB, or logs.
- **Secrets at rest**: Third-party OAuth credentials and notification secrets are encrypted using `TOKEN_ENCRYPTION_KEY`.
