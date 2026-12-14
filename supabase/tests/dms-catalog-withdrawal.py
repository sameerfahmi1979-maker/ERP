"""Local PG17 exercise of publication and operator-only compensation."""
from pathlib import Path
import hashlib
import runpy
import sys

HERE = Path(__file__).resolve().parent
publication = runpy.run_path(str(HERE / "dms-catalog-publication.py"))
fixture = publication["fixture"]
MIGRATION = HERE.parent / "migrations" / "20261214083500_dms_catalog_withdrawal.sql"

TABLES = """
CREATE TABLE erp_private.dms_r3_catalog_replays(prior_result bigint,type_id bigint);
CREATE TABLE erp_private.f07_intake_reviews(upload_session_id bigint,document_type_id bigint);
CREATE TABLE erp_private.dms_four_filing_actions(intake_id bigint,type_id bigint);
CREATE TABLE erp_private.dms_four_service_policies(type_id bigint);
CREATE TABLE public.dms_documents(document_type_id bigint REFERENCES public.dms_document_types(id));
CREATE TABLE public.dms_document_tags(tag_id bigint REFERENCES public.dms_tags(id));
CREATE TABLE public.dms_document_metadata_values(definition_id bigint REFERENCES public.dms_metadata_definitions(id));
CREATE FUNCTION deny_withdrawal() RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  PERFORM erp_private.dms_catalog_withdraw(31,'test');
  RETURN false;
EXCEPTION WHEN insufficient_privilege OR SQLSTATE '55000' THEN RETURN true;
END $$;
SELECT expect(NOT has_function_privilege(r,'erp_private.dms_catalog_withdraw(bigint,text)','EXECUTE'),
  'private withdrawal exposed') FROM unnest(ARRAY['anon','authenticated','service_role']) r;
"""

DENIALS = {
    "edited tag": "UPDATE public.dms_tags SET tag_name='Manual'",
    "edited type": "UPDATE public.dms_document_types SET name_en='Manual'",
    "edited field": "UPDATE public.dms_metadata_definitions SET is_required=true",
    "edited category": "UPDATE public.dms_document_categories SET name_en='Manual'",
    "rewritten receipt": "UPDATE erp_private.dms_catalog_publications SET summary='{}'",
    "used tag": "INSERT INTO public.dms_document_tags SELECT id FROM public.dms_tags",
    "used type": "INSERT INTO public.dms_documents SELECT id FROM public.dms_document_types",
    "used field": "INSERT INTO public.dms_document_metadata_values SELECT id FROM public.dms_metadata_definitions",
    "replay": "INSERT INTO erp_private.dms_r3_catalog_replays VALUES(31,NULL)",
    "officer draft": "INSERT INTO public.dms_intake_review_values VALUES(19)",
    "filing action": "INSERT INTO erp_private.dms_four_filing_actions VALUES(19,NULL)",
    "signed review": "INSERT INTO erp_private.f07_intake_reviews VALUES(19,NULL)",
    "published routing": """INSERT INTO erp_private.global_approval_policies
        VALUES('published','{"module":"dms","subtype":"SITE_PERMIT"}')""",
}

CHECKS = """
SELECT expect((erp_private.dms_catalog_withdraw(31,'unused test')->>'resultId')::bigint=31,'withdrawal');
SELECT expect(NOT EXISTS(SELECT FROM public.dms_metadata_definitions WHERE is_active)
  AND NOT EXISTS(SELECT FROM public.dms_tags WHERE is_active)
  AND NOT EXISTS(SELECT FROM public.dms_document_types WHERE is_active)
  AND NOT EXISTS(SELECT FROM public.dms_document_categories WHERE is_active),'active additions left behind');
SELECT expect((SELECT withdrawn_by='postgres' AND withdrawal_reason='unused test' AND withdrawn_at IS NOT NULL
    FROM erp_private.dms_catalog_publications) AND EXISTS(SELECT FROM erp_private.dms_catalog_aliases)
    AND EXISTS(SELECT FROM public.dms_tags) AND EXISTS(SELECT FROM public.dms_document_types)
    AND EXISTS(SELECT FROM public.dms_document_categories) AND EXISTS(SELECT FROM public.dms_metadata_definitions),
    'withdrawal lost history');
SELECT expect(erp_private.dms_catalog_withdraw(31,'retry')->>'replayed'='true'
  AND (SELECT count(*)=1 FROM public.audit_logs WHERE action='DMS_CATALOG_WITHDRAWN'),'receipt replay');
ROLLBACK;

-- The second publication reuses manually created rows, including a tag.
BEGIN;
SELECT erp_private.dms_catalog_apply_type(proposal(),4);
SELECT erp_private.dms_catalog_apply_fields(proposal()-'metadata',4,id) FROM public.dms_document_types;
UPDATE erp_private.dms_pipeline_jobs SET status='blocked',lease_until=NULL,lease_owner=NULL;
SELECT login_as_machine('review');
SELECT expect(public.dms_four_catalog_next(1,1,'worker')->'proposal'=proposal(),'second proposal');
SELECT expect(act('activate')->>'state'='published','reused type');
RESET request.jwt.claims;
SELECT erp_private.dms_catalog_withdraw(31,'reused');
SELECT expect((SELECT is_active FROM public.dms_document_categories)
  AND (SELECT is_active FROM public.dms_document_types) AND (SELECT is_active FROM public.dms_tags)
  AND (SELECT NOT is_active FROM public.dms_metadata_definitions),'manual masters changed');
ROLLBACK;
"""


def main(scratch):
    fixture.ROOT = scratch.resolve(strict=True)
    original = MIGRATION.read_bytes()
    baseline, checks = publication["setup"]().split(publication["CHECKS"])
    assert not checks.strip()
    held = publication["CHECKS"].split("\nROLLBACK;")[0]
    sql = "\n".join([
        baseline, original.decode("utf8"), TABLES, held,
        "SELECT expect(deny_withdrawal(),'worker withdrawal'); RESET request.jwt.claims;",
        *(f"SAVEPOINT before_change; {change}; SELECT expect(deny_withdrawal(),'{label}'); ROLLBACK TO before_change;"
          for label, change in DENIALS.items()), CHECKS])
    name = "dms-catalog-withdrawal"
    with fixture.NativePgDockerShim(label=name) as pg:
        pg.run(["docker", "run", "--name", name])
        result = pg.run(["docker", "exec", name, "psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
                         "-U", "postgres", "-d", "postgres"], input=sql, encoding="utf8", capture_output=True, timeout=55)
        if result.returncode:
            print(result.stderr, file=sys.stderr)
            result.check_returncode()
        assert original == MIGRATION.read_bytes()
        print(MIGRATION.name, hashlib.sha256(original).hexdigest())
        print("PG17.10 private withdrawal, dependencies, edited rows, audit and reuse passed")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
