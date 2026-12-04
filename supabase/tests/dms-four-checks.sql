\set ON_ERROR_STOP on

SET statement_timeout = '10s';
SET lock_timeout = '3s';

DO $$
BEGIN
  IF current_database() <> 'dms_four_agents_test'
     OR to_regclass('erp_private.dms_four_test_principals') IS NULL THEN
    RAISE EXCEPTION 'The four-agent native test fixture is required';
  END IF;
END;
$$;

CREATE FUNCTION pg_temp.check_it(condition boolean, description text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF condition IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Four-agent assertion failed: %', description;
  END IF;
END;
$$;

CREATE FUNCTION pg_temp.expect_sqlstate(statement text, expected text, description text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE statement;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.check_it(SQLSTATE = expected, description || ' returned ' || SQLSTATE || ': ' || SQLERRM);
    RETURN;
  END;
  RAISE EXCEPTION 'Four-agent assertion failed: % unexpectedly succeeded', description;
END;
$$;

\ir dms-four-controls-checks.sql
\ir dms-four-queue-checks.sql
