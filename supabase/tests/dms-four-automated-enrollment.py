"""Exercise the actual two enrollment predicates in an isolated PG17.10 fixture.

This tests candidate filtering and locked-qualification dispatch. The verifier
itself is a test double, and no numbered document is created.
"""
import hashlib
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "tests" / "communications"))
from native_pg_fallback import NativePgDockerShim


SETUP = r"""
CREATE SCHEMA erp_private;
CREATE TABLE erp_private.dms_four_service_policies(
 revision bigint, company_id bigint, branch_id bigint, worker_actor bigint,
 worker_uid text, worker_id text, type_id bigint, global_filing_policy jsonb,
 revoked_at timestamptz, starts_at timestamptz, expires_at timestamptz, policy jsonb);
CREATE TABLE erp_private.dms_four_service_bindings(
 enrollment_id bigint, policy_revision bigint, evidence_digest text);
INSERT INTO erp_private.dms_four_service_bindings VALUES(1,2,'bound');
INSERT INTO erp_private.dms_four_service_policies VALUES
 (2,5,6,7,'uid','review',8,'{}',NULL,now()-interval '1 day',now()+interval '1 day',
 '{"authorization":"qualified_cohort","reviewVersion":"dms-intake-review/3","evaluationId":10,
   "datasetId":11,"profileRevision":"current"}');
CREATE TABLE permit(
 id bigint, company_id bigint, branch_id bigint, worker_id text, actor_id bigint, actor_auth_user_id text,
 type_id bigint, subject_link_mode text, release_digest text, profile_revision text);
INSERT INTO permit VALUES(1,5,6,'review',7,'uid',8,'deferred','bound','current');
CREATE TABLE evidence(
 id bigint, state text, actor bigint, reviewer bigint, reviewed_at timestamptz);
INSERT INTO evidence VALUES(11,'approved',3,NULL,now()),(12,'approved',3,NULL,now()),(13,'approved',3,NULL,now()),
 (10,'draft',3,NULL,NULL);
CREATE FUNCTION erp_private.dms_four_quality_authorization_current(permit,text,jsonb)
 RETURNS boolean LANGUAGE sql AS $a$
 SELECT ($3->>'state'='approved' AND ($3->>'reviewer')::bigint<>($3->>'actor')::bigint
   AND ($3->>'reviewer')::bigint<>($1).actor_id AND $3->>'reviewed_at' IS NOT NULL) IS TRUE
$a$;
CREATE FUNCTION erp_private.dms_four_qualification_current(erp_private.dms_four_service_policies)
 RETURNS boolean LANGUAGE sql AS $a$
 SELECT ($1).revoked_at IS NULL AND current_setting('test.qualification')='pass'
$a$;

CREATE VIEW actual AS
 SELECT (true /*COHORT*/) IS TRUE AS candidate, (true /*CONTROL*/) IS TRUE AS allowed
 FROM erp_private.dms_four_service_policies registered_policy
 CROSS JOIN LATERAL (SELECT registered_policy.policy AS p_policy) input
 CROSS JOIN LATERAL (SELECT 5 AS "companyId",6 AS "branchId",7 AS "workerId",
    p_policy->>'reviewVersion' AS "reviewVersion",'deferred' AS "subjectLinkMode") p
 CROSS JOIN (SELECT 8 AS id) t
 CROSS JOIN permit p_enrollment
 JOIN evidence dataset ON dataset.id=11
 JOIN evidence baseline_data ON baseline_data.id=12
 JOIN evidence baseline ON baseline.id=13
 JOIN evidence ev ON ev.id=10
 JOIN evidence profile_dataset ON profile_dataset.id=12
 JOIN evidence profile_evaluation ON profile_evaluation.id=13
 JOIN evidence evaluation ON evaluation.id=10;

CREATE FUNCTION check_result(expected_candidate boolean, expected_allowed boolean, reason text)
 RETURNS void LANGUAGE plpgsql AS $a$
 BEGIN
   IF NOT EXISTS (SELECT FROM actual WHERE (candidate,allowed)=(expected_candidate,expected_allowed))
     THEN RAISE EXCEPTION 'Unexpected candidate or enrollment decision for %',reason; END IF;
 END $a$;

SET test.qualification='pass';
SELECT check_result(true,true,'qualified automated service');
SET test.qualification='fail';
SELECT check_result(true,false,'qualification revoked during filing');
SET test.qualification='pass';
UPDATE permit SET branch_id=9;
SELECT check_result(true,false,'sibling branch permit');
UPDATE permit SET branch_id=6;
UPDATE erp_private.dms_four_service_policies SET revoked_at=now();
SELECT check_result(false,false,'revoked service');
UPDATE erp_private.dms_four_service_policies SET revoked_at=NULL,
 policy=policy||'{"reviewVersion":"dms-intake-review/2"}';
SELECT check_result(false,false,'legacy revision cannot use draft');
UPDATE erp_private.dms_four_service_policies SET policy=policy||'{"reviewVersion":"dms-intake-review/3"}';
UPDATE evidence SET state='draft' WHERE id=13;
SELECT check_result(false,false,'draft baseline');
UPDATE evidence SET state='approved' WHERE id=13;
UPDATE evidence SET reviewer=7 WHERE id=11;
SELECT check_result(false,false,'worker reviewing own dataset');
UPDATE evidence SET reviewer=NULL WHERE id=11;
UPDATE evidence SET state='approved',reviewed_at=now() WHERE id=10;
SELECT check_result(false,false,'runtime approval without reviewer');
SET test.qualification='fail';
UPDATE evidence SET reviewer=4;
SELECT check_result(true,true,'prior independent route');
"""


def main():
    migration = HERE.parent / "migrations" / "20261212180500_dms_automated_enrollment.sql"
    body = migration.read_bytes()
    cohort, control = re.findall(r"\$new\$(.*?)\$new\$", body.decode("utf8").replace("\r\n", "\n"), re.S)
    # The pre-existing profile metadata comparisons are unchanged. Test the
    # two complete new permission predicates with their original table aliases.
    cohort = cohort[cohort.index("AND baseline_data.state="):]
    control = control[control.index("AND (\n      (erp_private.dms_four_quality_authorization_current"):]
    script = SETUP.replace("/*COHORT*/", cohort).replace("/*CONTROL*/", control)
    name = "dms-automated-enrollment"
    with NativePgDockerShim(label=name) as pg:
        pg.run(["docker", "run", "--name", name])
        result = pg.run(["docker", "exec", name, "psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
                         "-U", "postgres", "-d", "postgres"],
                        input=script, text=True, capture_output=True, timeout=45)
        if result.returncode:
            print(result.stderr, file=sys.stderr)
            result.check_returncode()
        if migration.read_bytes() != body:
            raise RuntimeError("Migration changed during test")
        print("Enrollment predicate checks passed", hashlib.sha256(body).hexdigest())


if __name__ == "__main__":
    main()
