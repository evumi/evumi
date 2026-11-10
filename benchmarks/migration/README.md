# Native migration baseline benchmark

`scripts/benchmark-migration.ts` measures the baseline copy of the [native online migration](../../docs/native-online-migration.md): pin a snapshot, read it in chunks, verify and import every chunk on a receiver, and compare final fingerprints.

```sh
bun scripts/benchmark-migration.ts [events=100000] [chunkRows=1024]
```

## What it covers

- Synthetic events for one team, ingested through the real store in 128-event batches. Sessions, receipt deduplication and schema tables are part of the copy.
- Two temporary analytics stores in one process. Each has one DuckDB thread and a 256 MB memory limit.
- The relay's real `prepareTeam`, and every command and response encoded to JSON and back as the HTTP transport does.
- A final check that source and receiver fingerprints are equal. A run that does not verify fails.

It does **not** cover the network, TLS, a second process, concurrent ingestion, a production host or the final write barrier. The numbers are compute cost on the test machine, not a prediction of migration time.

The script only uses commands that exist in v0.2.30, so the same file runs against an older checkout.

## Results, 2026-11-10

Before is commit `6bd5bcc` (chunks read with `OFFSET`). After reads each chunk by seeking past the previous one. Runs alternated before and after on the same machine: Linux x64, 8 cores, Bun 1.3.14, DuckDB 1.5.6. The machine was shared and timings moved by up to a third between runs, so each run is listed.

| Events | Rows copied | Chunk rows | Chunks | Baseline before | Baseline after | Source read before | Source read after |
| ---: | ---: | ---: | ---: | --- | --- | --- | --- |
| 100,000 | 115,788 | 1,024 | 114 | 11.1 s, 15.0 s, 14.6 s | 5.7 s, 6.3 s, 5.1 s | 7.6 s, 9.8 s, 9.4 s | 1.9 s, 2.2 s, 1.7 s |
| 300,000 | 317,350 | 1,024 | 311 | 76.7 s, 79.1 s | 17.0 s, 17.3 s | 63.0 s, 65.2 s | 5.6 s, 5.7 s |
| 300,000 | 317,350 | 8,192 | 40 | 17.8 s | 14.1 s | 10.3 s | 6.7 s |

- "Source read" is the time inside the source's `chunk` command. The rest is the receiver's import and verification, which this change does not alter (about 3.3–5.1 s at 100,000 events and 11–13.6 s at 300,000 in every run).
- Before, three times the data took about five to seven times as long: every chunk rescanned the table. After, the same step scales with the data: 114 chunks in about 1.9 s, 311 chunks in about 5.7 s.
- With 8,192-row chunks the old code made fewer scans, so the gap is smaller. The relay default stays at 1,024 rows; `chunkRows` is configurable.

Raw output of each run is in [results/2026-11-10-local.json](results/2026-11-10-local.json).
