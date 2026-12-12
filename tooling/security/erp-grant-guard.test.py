"""Pass/fail fixtures for the offline privilege delta gate."""
from pathlib import Path
import runpy
import unittest

added = runpy.run_path(str(Path(__file__).with_name("erp-grant-guard.py")))["added"]
CREATE = "CREATE FUNCTION public.f(a int) RETURNS int SECURITY DEFINER LANGUAGE SQL AS 'SELECT 1';"
REVOKE = "REVOKE EXECUTE ON FUNCTION public.f(integer) FROM PUBLIC, anon;"


class Guard(unittest.TestCase):
    def test_disallowed(self):
        for sql in [
            'GRANT /* omitted */ SELECT ON TABLE public.t TO authenticated,"anon";',
            "grant all on public.t to authenticated;",
            "grant select on all tables in schema public to authenticated;",
            "grant select on t to authenticated with grant option;",
            "grant update(c) on t to authenticated;",
            "grant execute on function f() to public;",
            "alter default privileges grant execute on functions to anon;",
            "grant reader to authenticated;",
            "create policy exposed on t for select using (true);",
            "alter policy p on t to anon;",
            "alter table t disable row level security;",
            "alter table t no force row level security;",
            "do $$ begin execute format('GRANT SELECT ON %I TO anon', t); end $$;",
            CREATE, CREATE + REVOKE.replace("integer", "text"),
            CREATE + REVOKE.replace(", anon", ""),
            CREATE + "COMMIT;" + REVOKE,
            "ALTER FUNCTION public.f(int) SECURITY DEFINER;",
        ]:
            with self.subTest(sql=sql):
                self.assertTrue(list(added("", sql)))

    def test_allowed(self):
        for sql in [
            "REVOKE ALL ON public.t FROM anon, public;",
            "grant select on t to authenticated;",
            "grant execute on function f() to authenticated;",
            "create policy scoped on t for select to authenticated using (active);",
            "create policy deny on t as restrictive using(false);",
            CREATE + REVOKE,
            "DO $$ BEGIN EXECUTE 'REVOKE ALL ON t FROM PUBLIC'; END $$;",
            "-- GRANT SELECT ON t TO anon;\nSELECT 'grant all on t to public';",
        ]:
            with self.subTest(sql=sql):
                self.assertEqual(list(added("", sql)), [])

    def test_baseline_is_exact_and_counts_repetitions(self):
        old = "GRANT SELECT ON t TO anon;"
        self.assertEqual(list(added(old, "-- note\n" + old)), [])
        self.assertEqual(list(added(old, "REVOKE SELECT ON t FROM anon;")), [])
        self.assertEqual(len(list(added(old, old + old))), 1)
        self.assertEqual(len(list(added(old, old.replace(" t ", " u ")))), 1)
        self.assertTrue(list(added(CREATE + REVOKE, CREATE)))


if __name__ == "__main__":
    unittest.main()
