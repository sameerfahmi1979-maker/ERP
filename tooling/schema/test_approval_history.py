"""Synthetic, offline tests. No database, credentials or private archive required."""

import unittest
from unittest.mock import patch

import approval_history as history


def record(sql, name="example"):
    return {"name": name, "sha256": history.sha(sql), **history.analyze(sql)}


class ApprovalHistoryTests(unittest.TestCase):
    def test_preserves_statement_order_and_literals(self):
        sample = record("SELECT 'A B'; NOTIFY example, 'payload';")
        self.assertEqual(
            sample["ast"], record("-- header\n SELECT 'A B';\nNOTIFY example, 'payload';")["ast"]
        )
        self.assertNotEqual(sample["ast"], record("SELECT 'AB'; NOTIFY example, 'payload';")["ast"])
        self.assertNotEqual(
            sample["ast"], record("NOTIFY example, 'payload'; SELECT 'A B';")["ast"]
        )

    def test_wrapper_alone_requires_review(self):
        plain = {"1": record("select 1")}
        for sql, expected in [
            ("BEGIN; SELECT 1; COMMIT;", "review-transaction-wrapper"),
            ("BEGIN; SELECT 1; ROLLBACK;", "conflict-ast"),
            ("BEGIN READ ONLY; SELECT 1; COMMIT;", "conflict-ast"),
            ("SELECT 1; COMMIT;", "conflict-ast"),
        ]:
            self.assertEqual(
                history.disposition("1", plain, {"1": record(sql)}, "git", "0")[0], expected
            )

    def test_unique_renumbering_and_no_implicit_replay(self):
        old = {"1": record("select 1")}
        new = {"2": record("select 1", "new_name")}
        self.assertEqual(
            history.disposition("1", old, new, "git", "0"), ("renumbered-same-ast", "2")
        )
        new["3"] = new["2"]
        self.assertEqual(history.disposition("1", old, new, "git", "0")[0], "unapplied-review")
        self.assertEqual(history.disposition("1", old, new, "git", "1")[0], "retain-f02-baseline")
        empty = {"1": record("-- placeholder")}
        self.assertEqual(
            history.disposition("1", empty, {}, "git", "1")[0], "review-no-executable-statements"
        )

    def test_ordered_array_pin_detects_split_or_tampering(self):
        version = "20261210000000"
        parts = ["select 1;", "select 2;"]
        pin = {
            "versions": 1,
            "latest": version,
            "ordered_sha256": history.sha(
                version + " example " + history.sha(history.encoded(parts))
            ),
        }
        history.verify({version: ("example", parts)}, pin)
        for rows in [
            {},
            {version: ("example", parts[::-1])},
            {version: ("example", ["".join(parts)])},
            {version: ("changed", parts)},
        ]:
            with self.assertRaises(ValueError):
                history.verify(rows, pin)

    def test_copy_decoding_ignores_creator(self):
        data = (
            b"COPY supabase_migrations.schema_migrations (version, statements, name, created_by) FROM stdin;\n"
            b'20261210000000\t{"SELECT 1;","SELECT 2;"}\texample\tdiscard\n\\.\n'
        )
        with patch.object(history.subprocess, "check_output", return_value=data):
            self.assertEqual(
                list(history.archive_rows("archive", "pg_restore")),
                [("20261210000000", "example", ["SELECT 1;", "SELECT 2;"])],
            )
        with (
            patch.object(history.subprocess, "check_output", return_value=data[:-3]),
            self.assertRaises(ValueError),
        ):
            list(history.archive_rows("archive", "pg_restore"))

    def test_capture_completeness_and_overloads(self):
        row = {
            "kind": "routine",
            "name": "public.foo",
            "matches": 2,
            "bodies": [history.sha("select 1"), history.sha("select 2")],
            "effective_sha256": "a" * 64,
        }
        key = ("routine", "public.foo")
        for bad in [
            [],
            [row, row],
            [{**row, "matches": 1}],
            [{**row, "effective_sha256": "invalid"}],
        ]:
            with self.assertRaises(ValueError):
                history.catalog_index(bad, [key])
        catalog = history.catalog_index([row], [key])
        live = {
            "1": record("create function foo() returns int language sql as $$select 3$$;"),
            "2": record(
                "create or replace function foo() returns int language sql as $$select 2$$;"
            ),
        }
        self.assertEqual(history.scope({}, live), [key])
        receipt = history.report({}, live, "0", catalog)
        self.assertEqual(
            [item["observations"][0][2] for item in receipt["register"]],
            ["later-live-body-found", "body-found"],
        )


if __name__ == "__main__":
    unittest.main()
