# Collector clock health

Collection timestamps and rolling visitor windows use the collector's system
clock. Keep both system time and the UTC hardware clock correct. A timezone change
does not fix clock skew. A consistent collector offset explains shifted hourly
buckets, but does not by itself explain excess rolling five-minute visitors when
ingestion and reporting use the same clock.

Prefer a working NTP service. On hosts where UDP/123 is unavailable, the optional
HTTPS fallback in `scripts/clock-guard.py` compares Google and Cloudflare over
certificate-verified HTTPS, with cache-busting requests. It rejects slow replies,
cached replies, disagreement over two seconds, a clock change during sampling,
offsets over 15 minutes, and backward steps. It tolerates two seconds of HTTP Date
precision. This is an operational fallback, not sub-second NTP synchronization.

## Install on a Linux host

Read-only check first:

```sh
python3 scripts/clock-guard.py
```

Review the reported offset and authorize a production time change before using
`--apply`. A forward step may expire sessions, leases, and scheduled jobs early;
it does not restart the application. Do not copy a correction from an earlier
observation. The script samples both sources again immediately before applying.

For the supplied UTC-RTC systemd units, install Python 3, CA certificates, and
`hwclock` (Ubuntu's `util-linux-extra` package), then:

```sh
sudo install -m 755 scripts/clock-guard.py /usr/local/sbin/evumi-clock-guard.py
sudo install -m 644 deploy/evumi-clock-guard.service deploy/evumi-clock-guard.timer /etc/systemd/system/
sudo systemd-analyze verify /etc/systemd/system/evumi-clock-guard.service /etc/systemd/system/evumi-clock-guard.timer
sudo systemctl daemon-reload
sudo systemctl enable --now evumi-clock-guard.timer
sudo systemctl start evumi-clock-guard.service
```

If the system clock was already corrected separately, synchronize the RTC once
with `sudo hwclock --systohc --utc --noadjfile`. Otherwise `--sync-rtc` writes it
after every forward correction. Omit that flag on hosts without a UTC RTC.
The timer runs shortly after boot and every five minutes thereafter, even if wall
time changes. NTP remains enabled and can resume when the network permits it.

## Verify and monitor

```sh
cat /var/lib/evumi-clock/status.json
systemctl list-timers evumi-clock-guard.timer
journalctl -u evumi-clock-guard.service --since '1 hour ago'
date -u
sudo hwclock --show --utc
```

Monitor failed runs and a status file older than ten minutes. `timedatectl` may
still say NTP is unsynchronized because this fallback does not pretend to be NTP.
A healthy systemd unit alone is insufficient: inspect the measured offset and
check that a later scheduled execution ran. Check collector, analytics, queue,
and report health separately. Disabling the fallback uses
`sudo systemctl disable --now evumi-clock-guard.timer`.

## Existing events

Clock correction only affects new timestamps. Do not shift all historical events
by the current offset: reboots and earlier corrections create different periods.
Establish the affected window from boot/journal evidence and independent time
anchors. Preserve original event and session timestamps, preview affected hourly
buckets, and apply corrections transactionally through the single analytics
owner. Imported GA4/Plausible dates must not be modified by a native-clock repair.

The analytics owner's internal `POST /maintenance/clock` accepts a report scope
(`teamId`, `siteId`, `timezone`, `start`, `end`) and a `repair` object containing
`id`, `offsetMs`, `uncertaintyMs`, and a nonempty `evidence` description. It uses
the existing internal bearer credential and has no public application route.
Only positive offsets up to 15 minutes and closed windows up to one day are
accepted. The uncertainty bound is at most ten seconds. A preview refuses an
estimate if either end of that interval falls in a different local hour for a
behavioral event (engagement is excluded from hourly visitor/event metrics), or if
the correction changes a visitor's local date.

Inspect the preview's event/session/bot counts and old/new hourly buckets. Apply
the same request with `apply: true` and `expectedDigest` from the preview; changed
rows cause a conflict requiring a fresh review. The owner serializes the repair
with ingestion and applies it in one transaction. Original and corrected instants
are retained in `clock_repair_rows`; `clock_repairs` stores the evidence, estimate,
uncertainty, and receipt. Reusing the same ID is idempotent; overlapping windows
are rejected. Native event IDs and visitor/session identities are preserved, and
imported events are excluded. Verify fixed-range totals and hourly buckets after
applying; do not expect unrelated collection differences to disappear.

Keep a consistent database backup before the operation. Original timestamps in
the audit tables support a scoped operator reversal through the single owner;
there is no public undo endpoint. Never restore an old whole-database snapshot
over newly collected events. A bounded historical estimate fixes proven hourly
placement without claiming exact original sub-second arrival times.
