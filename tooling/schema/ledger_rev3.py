"""Offline Rev3 delta from a verified T01 receipt. Never executes migration SQL."""

import json
import re
import subprocess
import sys
from collections import Counter
from pathlib import Path

from approval_history import encoded, git_sources, parser, require, sha, split

BASE = "43ccf863f50f2027fb866ee8ccbff8393a9c59d4"
HEAD = "50042ffb8858ed7c81ad3aac93d3f48b618911e5"
RECEIPT = "c4e51d5cbea827ad3c1eb2bcb8e9faff609b1465a1a6b8a16237939708141cc2"
PREFIX = "f652bf4203a09f98d50e734b8019e53f50a8fa63519b394f71420801fe0d10dc"
ORDERED = "da84b4b7ecd588443f358bfa91ffa9df3421eb025cd9ac017e57c3ec302c7b74"
TAIL = "d942b6d018c1720f42ac8bf3a8548d5b97816aa66080cc996c9f4f09a61bc1af"


def validate(pin, receipt):
    require(
        sha(encoded(receipt)) == RECEIPT and receipt["revision"] == BASE,
        "Use the archived T01 receipt",
    )
    require(
        pin["prefix_versions"] == 659
        and pin["prefix_sha256"] == PREFIX
        and receipt["historySha256"] == PREFIX,
        "Historical drift",
    )
    require(
        pin["versions"] == 682
        and pin["ordered_sha256"] == ORDERED
        and sha(encoded(pin["tail"])) == TAIL,
        "Refresh and review the release boundary",
    )


def encoding(data, digest):
    # Match ordered statement arrays byte for byte, including transaction boundaries.
    text = data.decode("utf-8-sig").replace("\r\n", "\n")
    pieces = [s + ";" for s in split(text)]
    for mode, statements in [
        ("split", pieces),
        ("split-crlf", [s.replace("\n", "\r\n") for s in pieces]),
        ("whole", [text]),
    ]:
        if sha(encoded(statements)) == digest:
            return mode
    raise ValueError("Unrecognized statement array")


def delta(old, new, tail):
    require(all(new.get(k) == v for k, v in old.items()), "Historical Git drift")
    local = {}
    for key in new.keys() - old.keys():
        version, _, name = key.partition("_")
        require(
            re.fullmatch(r"[0-9]{14}", version)
            and version > "20261210194800"
            and name
            and version not in local,
            "Unexpected source",
        )
        local[version] = (name, new[key])
    remote = {r["version"]: r for r in tail}
    require(len(remote) == len(tail), "Duplicate version")
    for version in sorted(local.keys() | remote.keys()):
        if version not in local:
            yield {
                "side": "live",
                **remote[version],
                "disposition": "retain-live-review",
            }
        elif version not in remote:
            name, data = local[version]
            yield {
                "side": "git",
                "version": version,
                "name": name,
                "sha256": sha(data),
                "disposition": "unapplied-review",
            }
        else:
            name, data = local[version]
            require(remote[version]["name"] == name, "Name mismatch")
            mode = encoding(data, remote[version]["sha256"])
            yield {"side": "both", **remote[version], "disposition": mode}


def reconcile(pin, receipt):
    validate(pin, receipt)
    old = dict(git_sources(BASE))
    new = dict(git_sources(HEAD))
    changes = list(delta(old, new, pin["tail"]))
    previous = [
        {
            k: r[k]
            for k in (
                "version",
                "side",
                "name",
                "disposition",
                "sha256",
                "otherVersion",
            )
        }
        for r in receipt["register"]
        if r["disposition"] != "review-transaction-wrapper"
    ]
    register = previous + [r for r in changes if r["side"] != "both"]
    counts = Counter(f"{r['side']}_{r['disposition']}" for r in register)
    require(
        len(register) == 284
        and len({(r["side"], r["version"]) for r in register}) == 284,
        "Unexpected exception coverage",
    )
    return {
        "revision": HEAD,
        "orderedSha256": ORDERED,
        "automaticReplay": False,
        "releaseApproved": False,
        "sharedTransactionDifferences": [
            r["version"]
            for r in receipt["register"]
            if r["disposition"] == "review-transaction-wrapper"
        ],
        "sharedTail": [r for r in changes if r["side"] == "both"],
        "counts": counts,
        "exceptions": register,
    }


if __name__ == "__main__":
    try:
        print(
            encoded(
                reconcile(
                    json.load(sys.stdin), json.loads(Path(sys.argv[1]).read_bytes())
                )
            )
        )
    except (
        ValueError,
        TypeError,
        OSError,
        IndexError,
        KeyError,
        subprocess.SubprocessError,
        parser.ParseError,
    ) as exc:
        # Never print private input, paths, or parser diagnostics.
        raise SystemExit(
            f"Reconciliation failed ({type(exc).__name__}). Verify pinned inputs."
        ) from None
