"""Offline review gate. Compare forward migration files with the reviewed R1 Git tree.

Requires pglast 7.25 (PostgreSQL 17). No database or credentials. Static checks
cannot prove dynamic SQL or effective ACLs: keep native grant/denial tests.
"""
from collections import Counter
from hashlib import sha256
from pathlib import Path
import re
import subprocess
import sys

from pglast import ast, parse_sql
from pglast.stream import RawStream

BASE = "50042ffb8858ed7c81ad3aac93d3f48b618911e5"
ROOT = Path(__file__).resolve().parents[2]
DIRECTORY = "supabase/migrations"
PUBLIC = {"public", "anon"}


def roles(specs):
    return {(s.rolename or s.roletype.name.removeprefix("ROLESPEC_")).lower()
            for s in specs or ()}


def routine_key(name, types):
    return tuple(n.sval for n in name), tuple(RawStream()(t) for t in types)


def definer(stmt):
    if isinstance(stmt, ast.CreateFunctionStmt):
        options = stmt.options
        args = (a.argType for a in stmt.parameters or ()
                if a.mode.name not in {"FUNC_PARAM_OUT", "FUNC_PARAM_TABLE"})
        name = stmt.funcname
    elif isinstance(stmt, ast.AlterFunctionStmt):
        options = stmt.actions
        args = stmt.func.objargs or ()
        name = stmt.func.objname
    else:
        return None
    if any(o.defname == "security" and o.arg.boolval for o in options or ()):
        return routine_key(name, args)
    return None


def findings(sql):
    pending = {}
    results = []
    for row in parse_sql(sql):
        stmt = row.stmt
        line = sql[:row.stmt_location].count("\n") + 1

        def flag(reason):
            # Do not log potentially sensitive SQL or values.
            digest = sha256(RawStream()(row.stmt).encode()).hexdigest()
            results.append(((reason, digest), line))

        if isinstance(stmt, ast.AlterDefaultPrivilegesStmt):
            stmt = stmt.action
        if isinstance(stmt, ast.GrantStmt):
            recipients = roles(stmt.grantees)
            if stmt.is_grant:
                privileges = {p.priv_name or "all" for p in stmt.privileges or ()}
                if PUBLIC & recipients:
                    flag("anonymous or PUBLIC grant")
                elif "authenticated" in recipients and (
                    stmt.grant_option or stmt.targtype.name != "ACL_TARGET_OBJECT"
                    or not privileges or privileges - {"select", "usage", "execute"}
                ):
                    flag("authenticated write, delegation or blanket grant")
            elif not stmt.grant_option and stmt.objtype.name in {
                "OBJECT_FUNCTION", "OBJECT_PROCEDURE", "OBJECT_ROUTINE"
            }:
                for obj in stmt.objects or ():
                    if isinstance(obj, ast.ObjectWithArgs) and not obj.args_unspecified:
                        key = routine_key(obj.objname, obj.objargs or ())
                        if key in pending:
                            pending[key][0].difference_update(recipients)
        elif isinstance(stmt, ast.GrantRoleStmt):
            if stmt.is_grant and roles(stmt.grantee_roles) & (PUBLIC | {"authenticated"}):
                flag("application role membership expansion")
        elif isinstance(stmt, ast.AlterTableStmt):
            if any(c.subtype.name in {"AT_DisableRowSecurity", "AT_NoForceRowSecurity"}
                   for c in stmt.cmds):
                flag("row security weakened")
        elif isinstance(stmt, (ast.CreatePolicyStmt, ast.AlterPolicyStmt)):
            if getattr(stmt, "permissive", True) and roles(stmt.roles) & PUBLIC:
                flag("policy exposed to anonymous or PUBLIC")
        if isinstance(stmt, (ast.CreateFunctionStmt, ast.DoStmt)):
            options = stmt.args if isinstance(stmt, ast.DoStmt) else stmt.options
            for opt in options or ():
                if opt.defname == "as":
                    arg = opt.arg if isinstance(opt.arg, ast.String) else opt.arg[0]
                    if re.search(r"\bgrant\s+(?:all|select|insert|update|delete|truncate|execute|usage|create|references|trigger|%[si])\b[^;]*?\bto\b", arg.sval, re.I):
                        flag("embedded grant requires static, reviewable SQL")
        key = definer(stmt)
        if key:
            pending[key] = (PUBLIC.copy(), line)
        if isinstance(stmt, ast.TransactionStmt) and stmt.kind.name == "TRANS_STMT_COMMIT":
            results.extend(unrevoked(pending))
            pending.clear()
    return results + unrevoked(pending)


def unrevoked(pending):
    return [(("definer missing explicit revoke from " + ", ".join(sorted(missing)), key), line)
            for key, (missing, line) in pending.items() if missing]


def added(previous, candidate):
    baseline = Counter(key for key, _ in findings(previous))
    for key, line in findings(candidate):
        if baseline[key]:
            baseline[key] -= 1
        else:
            yield line, key[0]


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def main():
    git("merge-base", "--is-ancestor", BASE, "HEAD")
    paths = git("diff", "--name-only", "-z", "--no-renames", BASE, "HEAD", "--", DIRECTORY)
    failed = checked = 0
    for raw in paths.split(b"\0"):
        if not raw.lower().endswith(b".sql"):
            continue
        path = raw.decode()
        checked += 1
        def source(rev):
            if not git("ls-tree", "-z", rev, "--", path):
                return ""
            return git("show", f"{rev}:{path}").decode("utf-8-sig")
        before, after = source(BASE), source("HEAD")
        for line, reason in added(before, after):
            print(f"{path!r} near line {line}: {reason}")
            failed += 1
    print(f"ERP grant baseline {BASE}: {checked} changed SQL files, {failed} new risks")
    return int(failed > 0)


if __name__ == "__main__":
    sys.exit(main())
