# Referrer spam data

Source: [Matomo referrer-spam-list](https://github.com/matomo-org/referrer-spam-list), snapshot `eaaa5eaa6990be274fb560488a155459f735318d` (2026-10-15), 2,352 hostnames.

The upstream README declares this list public domain (no copyright). `referrer-spam.json` is the unmodified line list from `spammers.txt`, serialized as JSON. Match exact hosts and dot-delimited subdomains, never arbitrary substrings. Review upstream changes before updating the bundled snapshot; collection does not fetch third-party data at request time.

Known automation user agents use the separately pinned Unlicense `isbot` package. The collector deliberately retains a missing User-Agent and the exact Node/Undici runtime identifiers, so these alone do not identify server-side events as bots. No client-supplied skip flag is trusted.
