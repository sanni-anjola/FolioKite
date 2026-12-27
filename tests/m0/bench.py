"""Measure native compression on macOS/Linux. See docs/notes/M0.md for the test protocol."""
import argparse
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import time

from fixtures import ROOT, sha

BIN = Path("target/debug/foliokite-m0")
PROFILES = ("lossless", "detail", "balanced", "compact")


def measure(profile, name):
    out = ROOT / f"{name}-{profile}.pdf"
    if out.exists() or out.is_symlink():
        out.unlink()
    start = time.perf_counter()
    with subprocess.Popen([BIN, profile, name]) as p:
        _, status, usage = os.wait4(p.pid, 0)
        p.returncode = os.waitstatus_to_exitcode(status)
        if p.returncode:
            raise RuntimeError(f"{name}/{profile} failed with status {p.returncode}")
    elapsed = time.perf_counter() - start
    rss = usage.ru_maxrss * (1 if sys.platform == "darwin" else 1024)
    result = dict(profile=profile, bytes=out.stat().st_size, seconds=round(elapsed, 3),
                  peak_rss_bytes=rss)
    print(name, result, flush=True)
    return result


def bench(name):
    meta = json.loads((ROOT / f"{name}.json").read_text())
    source = ROOT / f"{name}.pdf"
    if sha(source) != meta["sha256"]:
        raise ValueError(f"{name} has changed. Regenerate fixtures")
    if shutil.disk_usage(ROOT).free < meta["bytes"]*4 + 128_000_000:
        raise RuntimeError("Insufficient free space for test candidates")
    profiles = list(PROFILES)
    if name == "scan":
        profiles.extend(["ocr", "searchable"])
    stats = [measure(profile, name) for profile in profiles]
    if sha(source) != meta["sha256"]:
        raise ValueError("Source changed during conversion")
    (ROOT / f"{name}-runs.json").write_text(json.dumps(stats, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--large", action="store_true")
    args = parser.parse_args()
    if platform.system() not in ("Darwin", "Linux"):
        parser.error("wait4 measurements require macOS or Linux")
    os.environ["XDG_CACHE_HOME"] = str((ROOT / "cache").resolve())
    for fixture in ["text", "scan", "jpeg"] + (["large"] if args.large else []):
        bench(fixture)
