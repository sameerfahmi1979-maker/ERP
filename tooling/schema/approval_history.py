"""Offline comparison only. No DB connection, application DML or SQL execution."""

import hashlib
import json
import re
import subprocess
from pathlib import Path

from pglast import parser, split


def sha(data):
    return hashlib.sha256(data if isinstance(data, bytes) else data.encode()).hexdigest()


def encoded(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def git_sources(revision):
    if not re.fullmatch(r"[a-f0-9]{40}", revision):
        raise ValueError("Expected a pinned Git commit")
    paths = (
        subprocess.check_output(
            ["git", "ls-tree", "-r", "--name-only", revision, "supabase/migrations"]
        )
        .decode()
        .splitlines()
    )
    refs = "".join(f"{revision}:{path}\n" for path in paths)
    raw = subprocess.check_output(["git", "cat-file", "--batch"], input=refs.encode())
    pos = 0
    for path in paths:
        end = raw.index(b"\n", pos)
        _, kind, size = raw[pos:end].split()
        if kind != b"blob" or not re.fullmatch(r"supabase/migrations/[a-zA-Z0-9_]+\.sql", path):
            raise ValueError("Unexpected source entry")
        pos = end + 1
        data = raw[pos : pos + int(size)]
        pos += len(data) + 1
        yield Path(path).stem, data


def archive_rows(archive, pg_restore):
    # Emit SQL to a private pipe only. Never restore it or log metadata columns.
    raw = subprocess.check_output(
        [
            pg_restore,
            "--data-only",
            "--schema=supabase_migrations",
            "--table=schema_migrations",
            "--file=-",
            str(archive),
        ]
    )
    header = b"COPY supabase_migrations.schema_migrations (version, statements, name, "
    if raw.count(header) != 1:
        raise ValueError("Expected one schema_migrations COPY")
    body = raw.split(header)[1].split(b"\n", 1)[1]
    escapes = {"n": "\n", "r": "\r", "t": "\t", "f": "\f", "b": "\b", "v": "\v", "\\": "\\"}
    for line in body.split(b"\n"):
        if line.rstrip(b"\r") == b"\\.":
            return
        version, field, name, _ = line.split(b"\t", 3)
        field = re.sub(r"\\(.)", lambda m: escapes[m.group(1)], field.decode())
        if not field.startswith("{") or not field.endswith("}"):
            raise ValueError("Unexpected statement array")
        parts = []
        pos = 1
        while pos < len(field) - 1:
            match = re.compile(r'(?:"((?:[^"\\]|\\.)*)"|([^,{}"]+))([,}])', re.DOTALL).match(
                field, pos
            )
            if not match:
                raise ValueError("Unsupported array encoding")
            item = match[1] if match[1] is not None else match[2]
            parts.append(re.sub(r"\\(.)", r"\1", item, flags=re.DOTALL))
            pos = match.end()
        yield version.decode(), name.decode(), parts
    raise ValueError("Incomplete COPY")


def normalized(sql):
    obj = json.loads(parser.parse_sql_json(sql))
    for item in obj["stmts"]:
        item.pop("stmt_len", None)
        item.pop("stmt_location", None)

    def clean(x):
        if isinstance(x, list):
            return [clean(v) for v in x]
        if isinstance(x, dict):
            return {
                k: clean(v)
                for k, v in x.items()
                if k not in ("location", "arg_location", "payload_location")
            }
        return x

    return [clean(item["stmt"]) for item in obj["stmts"]]


def analyze(sql):
    stmts = normalized(sql)
    # Only a plain outer BEGIN and COMMIT can be noted as a wrapper difference.
    inner = stmts
    if (
        len(stmts) > 2
        and stmts[0] == {"TransactionStmt": {"kind": "TRANS_STMT_BEGIN"}}
        and stmts[-1] == {"TransactionStmt": {"kind": "TRANS_STMT_COMMIT"}}
    ):
        inner = stmts[1:-1]
    objects = {}
    for stmt in stmts:
        if "CreateStmt" in stmt:
            rel = stmt["CreateStmt"]["relation"]
            objects[("table", rel.get("schemaname", "public") + "." + rel["relname"])] = None
        if "CreateFunctionStmt" in stmt:
            fn = stmt["CreateFunctionStmt"]
            name = ".".join(z["String"]["sval"] for z in fn["funcname"])
            if "." not in name:
                name = "public." + name
            for opt in fn.get("options", []):
                el = opt["DefElem"]
                if el["defname"] == "as":
                    objects[("routine", name)] = sha(
                        el["arg"]["List"]["items"][0]["String"]["sval"]
                    )
    return {
        "ast": sha(encoded(stmts)),
        "inner": sha(encoded(inner)),
        "objects": objects,
        "kinds": sorted({next(iter(stmt)) for stmt in stmts}),
    }


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def verify(rows, pin):
    require(
        rows and len(rows) == pin["versions"] and max(rows) == pin["latest"], "Incomplete history"
    )
    lines = []
    for version, (name, parts) in sorted(rows.items()):
        require(
            re.fullmatch(r"[0-9]{14}", version)
            and re.fullmatch(r"[A-Za-z0-9_]+", name)
            and parts
            and all(isinstance(s, str) for s in parts),
            "Malformed history",
        )
        lines.append(f"{version} {name} {sha(encoded(parts))}")
    require(sha("\n".join(lines)) == pin["ordered_sha256"], "History pin differs")


def collect(revision, archive, pg_restore, pin):
    sources = {}
    excluded = {}
    for stem, data in git_sources(revision):
        if stem in ("temp_chunk1_lookups", "temp_geography_tables"):
            excluded[stem + ".sql"] = sha(data)
            continue
        match = re.fullmatch(r"([0-9]{14})_([a-zA-Z0-9_]+)", stem)
        require(match and match[1] not in sources, "Unrecognized or duplicate migration source")
        sources[match[1]] = (match[2], data)
    rows = {}
    for version, name, parts in archive_rows(archive, pg_restore):
        require(version not in rows, "Duplicate history version")
        rows[version] = (name, parts)
    # The retained dump can predate the final release. Accept a Git-derived tail
    # only if each ordered statement array and the full live digest both match.
    for row in pin["tail"] or []:
        v = row["version"]
        if v in rows:
            continue
        name, data = sources[v]
        parts = [part + ";" for part in split(data.decode("utf-8-sig").replace("\r\n", "\n"))]
        require(
            name == row["name"] and sha(encoded(parts)) == row["sha256"], "Tail is not reproducible"
        )
        rows[v] = (name, parts)
    verify(rows, pin)
    history = [{"version": v, "sha256": sha(encoded(p))} for v, (_, p) in sorted(rows.items())]
    baseline = json.loads(
        subprocess.check_output(
            ["git", "show", revision + ":tooling/schema/baseline-manifest.json"]
        )
    )["applied"]
    require(baseline and history[: len(baseline)] == baseline, "F02 prefix differs")
    git = {
        v: {
            "name": name,
            "sha256": sha(data),
            **analyze(data.decode("utf-8-sig").replace("\r\n", "\n")),
        }
        for v, (name, data) in sorted(sources.items())
    }
    live = {
        v: {
            "name": name,
            "sha256": sha(encoded(parts)),
            **analyze("\n;\n".join(parts).replace("\r\n", "\n")),
        }
        for v, (name, parts) in sorted(rows.items())
    }
    return git, live, excluded, baseline[-1]["version"]


def scope(git, live):
    return sorted(
        {
            obj
            for source, other in [(git, live), (live, git)]
            for v, row in source.items()
            if v not in other
            for obj in row["objects"]
        }
    )


def catalog_index(capture, expected):
    result = {}
    for row in capture:
        key = (row["kind"], row["name"])
        require(
            key not in result
            and type(row["matches"]) is int
            and row["matches"] >= 0
            and re.fullmatch("[a-f0-9]{64}", row["effective_sha256"]),
            "Bad catalog row",
        )
        bodies = row["bodies"] or []
        require(
            len(bodies) == (row["matches"] if key[0] == "routine" else 0)
            and all(re.fullmatch("[a-f0-9]{64}", body) for body in bodies),
            "Bad body hashes",
        )
        result[key] = row
    require(sorted(result) == expected, "Missing or extra catalog rows")
    return result


def disposition(v, source, other, side, cutoff):
    row = source[v]
    if not row["kinds"]:
        return "review-no-executable-statements", None
    if v in other:
        target = other[v]
        if row["name"] != target["name"]:
            return "conflict-name", v
        if row["ast"] == target["ast"]:
            return "same-ast", v
        if row["inner"] == target["inner"]:
            return "review-transaction-wrapper", v
        return "conflict-ast", v
    candidates = [k for k, r in other.items() if k not in source and r["ast"] == row["ast"]]
    if len(candidates) == 1 and sum(r["ast"] == row["ast"] for r in source.values()) == 1:
        return "renumbered-same-ast", candidates[0]
    if v <= cutoff:
        return "retain-f02-baseline", None
    return ("retain-live-review" if side == "live" else "unapplied-review"), None


def report(git, live, cutoff, objects):
    from collections import Counter

    counts = Counter()
    register = []
    for side, source, other in [("git", git, live), ("live", live, git)]:
        for v, row in source.items():
            if side == "live" and v in other:
                continue
            status, peer = disposition(v, source, other, side, cutoff)
            counts[side + "_" + status] += 1
            if status == "same-ast":
                continue
            evidence = []
            for key, body in sorted(row["objects"].items()):
                if key not in objects:
                    continue
                current = objects[key]
                state = "present" if current["matches"] else "absent"
                if body and current["matches"]:
                    if body in current["bodies"]:
                        state = "body-found"
                    elif any(
                        k > v and r["objects"].get(key) in current["bodies"]
                        for k, r in live.items()
                    ):
                        state = "later-live-body-found"
                    else:
                        state = "review-current-body"
                evidence.append([*key, state, current["effective_sha256"]])
            register.append(
                {
                    "side": side,
                    "version": v,
                    "name": row["name"],
                    "sha256": row["sha256"],
                    "astSha256": row["ast"],
                    "disposition": status,
                    "otherVersion": peer,
                    "otherSha256": other[peer]["sha256"] if peer else None,
                    "statementKinds": row["kinds"],
                    "observations": evidence,
                }
            )
    return {"counts": dict(counts), "register": register}


def coverage(git, live, objects):
    """Compare directly declared names. Dynamic DDL and overloads need separate review."""

    def last(source, other=None):
        return {
            obj: body
            for v, row in sorted(source.items())
            if other is None or v not in other
            for obj, body in row["objects"].items()
            if obj[0] == "routine"
        }

    historical = last(live, git)
    all_live = last(live)
    git_bodies = {
        h for row in git.values() for key, h in row["objects"].items() if key[0] == "routine"
    }
    same = [key for key, body in historical.items() if body in (objects[key]["bodies"] or [])]
    replaced = [
        key
        for key in historical
        if key not in same and all_live[key] in (objects[key]["bodies"] or [])
    ]
    return {
        "routineNames": sum(k[0] == "routine" for k in objects),
        "tableNames": sum(k[0] == "table" for k in objects),
        "missing": sorted(k for k, r in objects.items() if not r["matches"]),
        "overloads": sorted(k for k, r in objects.items() if r["matches"] > 1),
        "liveOnlyDirectRoutineNames": len(historical),
        "bodyFound": len(same),
        "laterDirectBodyFound": len(replaced),
        "reviewCurrentBodies": sorted(
            k[1] for k in historical if k not in same and k not in replaced
        ),
        "currentNamesWithBodyAbsentFromGitDirectDefinitions": sum(
            historical[k] not in git_bodies for k in same
        ),
    }


def archive_evidence(schema_archive, pg_restore, revision, review_names, objects):
    """Corroborate direct-source differences using the isolated pre-release schema."""
    raw = subprocess.check_output([pg_restore, "--schema-only", "--file=-", str(schema_archive)])
    ddl = raw.decode().replace("\r\n", "\n")
    # Match pg_dump's CREATE FUNCTION sections, then verify each with PostgreSQL's
    # parser. Never execute a statement from the archive or emit a body.
    sections = re.split(r"(?m)^--\n-- Name: ", ddl)
    observed = {}
    for section in sections:
        name = re.search(r"(?m)^CREATE FUNCTION ([a-zA-Z0-9_.]+)\(", section)
        if not name or name[1] not in review_names:
            continue
        key = ("routine", name[1])
        statement = split(section[name.start() :].split("\n--\n", 1)[0])[0]
        body = analyze(statement)["objects"].get(key)
        if body:
            observed.setdefault(name[1], set()).add(body)
    source = subprocess.check_output(
        [
            "git",
            "show",
            revision + ":supabase/migrations/20261210131500_dms_retained_eid_reservation.sql",
        ]
    ).decode()
    patches = re.findall(
        r"'([a-zA-Z0-9_.]+)\([^']*\)'::regprocedure,\s*'([a-f0-9]{64})',\s*'([a-f0-9]{64})',",
        source,
    )
    matched = []
    patched = []
    unresolved = []
    for name in review_names:
        pre = observed.get(name, set())
        current = set(objects["routine", name]["bodies"] or [])
        if pre & current:
            matched.append(name)
        elif any(n == name and before in pre and after in current for n, before, after in patches):
            patched.append(name)
        else:
            unresolved.append(name)
    return {
        "archiveSha256": sha(schema_archive.read_bytes()),
        "matchedArchivedBody": matched,
        "matchedReservationPreAndPostImages": patched,
        "unresolved": unresolved,
    }


def main():
    import argparse

    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("revision")
    cli.add_argument("archive", type=Path)
    cli.add_argument("pin", type=Path)
    cli.add_argument("--pg-restore", default="pg_restore")
    cli.add_argument(
        "--schema-archive", type=Path, help="Optional restricted pre-Dec10 schema-only archive."
    )
    cli.add_argument(
        "--objects", type=Path, help="Combined rows of all pages. Omit to emit SELECT pages."
    )
    args = cli.parse_args()
    pin = json.loads(args.pin.read_bytes())
    git, live, excluded, cutoff = collect(args.revision, args.archive, args.pg_restore, pin)
    keys = scope(git, live)
    if args.objects is None:
        template = (
            Path(__file__).with_name("approval-history-objects.sql").read_text(encoding="utf-8")
        )
        require(
            all(re.fullmatch(r"[a-zA-Z0-9_]+\.[a-zA-Z0-9_]+", name) for _, name in keys),
            "Unexpected object name",
        )
        for i in range(0, len(keys), 60):
            print(template.replace("__OBJECTS__", encoded(keys[i : i + 60])))
        return
    objects = catalog_index(json.loads(args.objects.read_bytes()), keys)
    checks = coverage(git, live, objects)
    if args.schema_archive:
        checks["archiveEvidence"] = archive_evidence(
            args.schema_archive,
            args.pg_restore,
            args.revision,
            checks["reviewCurrentBodies"],
            objects,
        )
    print(
        encoded(
            {
                "revision": args.revision,
                "observedAt": pin["observed_at"],
                "historySha256": pin["ordered_sha256"],
                "f02Through": cutoff,
                "excluded": excluded,
                "objectCaptureSha256": sha(encoded([objects[k] for k in keys])),
                "coverage": checks,
                "releaseApproved": False,
                "automaticReplay": False,
                **report(git, live, cutoff, objects),
            }
        )
    )


if __name__ == "__main__":
    try:
        main()
    except (
        ValueError,
        OSError,
        TypeError,
        KeyError,
        IndexError,
        subprocess.SubprocessError,
        parser.ParseError,
    ) as err:
        # Parser, archive and filesystem errors can contain source or private paths.
        raise SystemExit(
            "Reconciliation failed (" + type(err).__name__ + "). Check inputs and pinned digests."
        ) from None
