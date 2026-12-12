"""Offline fixtures. No production SQL, access tokens or live connections."""

import unittest

from approval_history import encoded, sha
from ledger_rev3 import delta, encoding, validate


class LedgerRev3Test(unittest.TestCase):
    key = "20261211120100_demo"
    sql = b"begin;\nselect 'a';\ncommit;\n"

    def test_exact_storage_modes(self):
        for name, parts in [
            ("split", ["begin;", "select 'a';", "commit;"]),
            ("split-crlf", ["select\r\n 'a';"]),
            ("whole", [self.sql.decode()]),
        ]:
            data = b"select\n 'a';" if name == "split-crlf" else self.sql
            self.assertEqual(encoding(data, sha(encoded(parts))), name)

    def test_changed_literal_or_missing_transaction(self):
        for parts in [["begin;", "select 'b';", "commit;"], ["select 'a';"]]:
            with self.assertRaises(ValueError):
                encoding(self.sql, sha(encoded(parts)))

    def test_no_name_only_equivalence(self):
        remote = {
            "version": "20261211120101",
            "name": "demo",
            "sha256": sha(encoded([self.sql.decode()])),
        }
        rows = list(delta({}, {self.key: self.sql}, [remote]))
        self.assertEqual(
            [r["disposition"] for r in rows], ["unapplied-review", "retain-live-review"]
        )
        with self.assertRaises(ValueError):
            list(delta({}, {}, [remote, remote]))

    def test_drift(self):
        with self.assertRaises(ValueError):
            list(delta({self.key: self.sql}, {self.key: b"select 2;"}, []))
        with self.assertRaises(ValueError):
            validate({}, {"revision": "untrusted"})
