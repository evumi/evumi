#!/usr/bin/env python3
"""Conservative HTTPS fallback for hosts whose NTP traffic is unavailable.

Read-only unless --apply is specified. Never moves a running clock backwards.
Both independent TLS-authenticated sources must agree. NTP remains preferred.
"""
import argparse
import email.utils
import fcntl
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import time
import urllib.request

SOURCES = ("https://www.google.com/generate_204", "https://www.cloudflare.com/cdn-cgi/trace")
MAX_RTT = 5
MAX_AGREEMENT = 2
MAX_CORRECTION = 900
TOLERANCE = 2


def sample(url):
    started = time.monotonic()
    request = urllib.request.Request(url + "?evumi_clock=" + str(time.monotonic_ns()),
                                     headers={"Cache-Control": "no-cache"})
    with urllib.request.urlopen(request, timeout=10) as response:
        if not response.url.startswith("https://"):
            raise ValueError("Time source redirected outside HTTPS")
        if int(response.headers.get("Age", "0")) > 0:
            raise ValueError("Cached time response")
        stamp = email.utils.parsedate_to_datetime(response.headers["Date"])
        if stamp.tzinfo is None:
            raise ValueError("Time source missing timezone")
        timestamp = stamp.timestamp()
    finished = time.monotonic()
    elapsed = finished - started
    if elapsed > MAX_RTT:
        raise ValueError("Time source too slow")
    # HTTP Date has one-second precision; tolerate small offsets instead of jittering.
    return {"epoch": timestamp + elapsed / 2, "monotonic": finished, "rtt": elapsed}


def decision(samples, monotonic_now, wall_now):
    if len(samples) != 2:
        raise ValueError("Two independent time sources are required")
    targets = [s["epoch"] + monotonic_now - s["monotonic"] for s in samples]
    if not all(math.isfinite(t) for t in targets):
        raise ValueError("Invalid time sample")
    if abs(targets[0] - targets[1]) > MAX_AGREEMENT:
        raise ValueError("Time sources disagree")
    target = sum(targets) / len(targets)
    offset = target - wall_now
    if abs(offset) > MAX_CORRECTION:
        raise ValueError("Clock offset exceeds 15 minutes; operator review required")
    if offset < -TOLERANCE:
        raise ValueError("Clock is ahead; refusing a backward step")
    return target, offset


def check(apply=False):
    wall_start, mono_start = time.time(), time.monotonic()
    samples = [sample(url) for url in SOURCES]
    mono_now, wall_now = time.monotonic(), time.time()
    if abs((wall_now - wall_start) - (mono_now - mono_start)) > 1:
        raise ValueError("Clock changed during sampling; retry on next run")
    target, offset = decision(samples, mono_now, wall_now)
    result = {"checkedAt": wall_now, "offsetSeconds": round(offset, 3),
              "sourceRttSeconds": [round(s["rtt"], 3) for s in samples],
              "action": "healthy" if abs(offset) <= TOLERANCE else "correction_required"}
    if apply and offset > TOLERANCE:
        # Account for elapsed monotonic time immediately before the system call.
        time.clock_settime(time.CLOCK_REALTIME, target + time.monotonic() - mono_now)
        result.update(action="corrected_forward", correctedAt=time.time())
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--sync-rtc", action="store_true", help="After a correction, also write a UTC hardware clock")
    parser.add_argument("--state-dir", type=Path, default=Path("/var/lib/evumi-clock"))
    args = parser.parse_args()
    if not args.apply:
        print(json.dumps(check()))
        return
    args.state_dir.mkdir(mode=0o750, parents=True, exist_ok=True)
    with (args.state_dir / "lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            result = check(apply=True)
            if args.sync_rtc and result["action"] == "corrected_forward":
                hwclock = shutil.which("hwclock")
                if not hwclock:
                    raise RuntimeError("System time corrected, but hwclock is unavailable")
                subprocess.run([hwclock, "--systohc", "--utc", "--noadjfile"], check=True, timeout=5, capture_output=True)
                result["rtcSynced"] = True
        except Exception as error:
            result = {"checkedAt": time.time(), "action": "failed", "error": str(error)}
        temporary = args.state_dir / "status.tmp"
        temporary.write_text(json.dumps(result) + "\n")
        os.replace(temporary, args.state_dir / "status.json")
        print(json.dumps(result), flush=True)
        if result["action"] == "failed":
            raise SystemExit(1)


if __name__ == "__main__":
    main()
