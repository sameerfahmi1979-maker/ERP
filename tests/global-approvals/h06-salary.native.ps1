# Run only against a new, empty local PostgreSQL cluster with an h06_isolated database.
param([Parameter(Mandatory=$true)][int]$Port, [string]$Psql='psql')
$ErrorActionPreference='Stop'
$base=Join-Path $PSScriptRoot '..\..\supabase\migrations'
function Read-H06Definition([string]$file,[string]$start,[string]$finish) {
 $source=(Get-Content -Raw -LiteralPath (Join-Path $base $file)).Replace([string][char]13,'')
 $a=$source.IndexOf($start,[StringComparison]::Ordinal)
 if($a -lt 0){throw "Missing predecessor $start"}
 $b=$source.IndexOf($finish,$a,[StringComparison]::Ordinal)
 if($b -le $a){throw "Missing predecessor end $finish"}
 $source.Substring($a,$b-$a)
}
$child='20261020124759_f11_payroll_child_recovery.sql'
$f12='20261023070903_f12_salary_review_application.sql'
$fixture=@(
 'BEGIN;'
 Get-Content -Raw -LiteralPath "$PSScriptRoot/h06-salary.fixture.sql"
 Read-H06Definition '20260618230000_erp_hr_5_payroll_wps_readiness.sql' 'CREATE TABLE IF NOT EXISTS employee_salary_components (' 'CREATE TRIGGER set_updated_at_employee_salary_components'
 'ALTER TABLE public.employee_salary_components ADD COLUMN workspace_revision bigint NOT NULL DEFAULT 1;'
 Read-H06Definition '20260618230000_erp_hr_5_payroll_wps_readiness.sql' 'CREATE TABLE IF NOT EXISTS employee_salary_revisions (' '-- No updated_at trigger'
 Read-H06Definition '20260928045514_f04_atomic_workspace_saves.sql' 'create function erp_private.workspace_revision()' 'revoke all on function erp_private.workspace_revision'
 'CREATE TRIGGER f04_payroll_revision BEFORE INSERT OR UPDATE ON public.employee_salary_components FOR EACH ROW EXECUTE FUNCTION erp_private.workspace_revision();'
 Read-H06Definition '20261019032937_f11_child_save_contract.sql' 'CREATE TABLE erp_private.f11_child_receipts(' 'ALTER TABLE erp_private.f11_child_receipts ENABLE'
 "ALTER TABLE erp_private.f11_child_receipts DROP CONSTRAINT f11_child_receipts_kind_check,DROP CONSTRAINT f11_child_receipts_action_check,ADD COLUMN eos_case_id bigint;"
 Read-H06Definition '20261020084148_f11_clearance_case_receipts.sql' 'CREATE OR REPLACE FUNCTION erp_private.f11_child_receipt(' 'CREATE OR REPLACE FUNCTION erp_private.f11_recent_child_receipts'
 Read-H06Definition $child 'CREATE FUNCTION erp_private.f11_payroll_columns(' 'CREATE FUNCTION public.f11_salary_revision_opening'
 Read-H06Definition $child 'CREATE FUNCTION erp_private.f11_validate_payroll(' 'CREATE FUNCTION erp_private.f11_capture_payroll_child'
 Read-H06Definition '20261020131041_f11_payroll_active_hold_archive_guard.sql' 'CREATE OR REPLACE FUNCTION erp_private.f11_capture_payroll_child()' "NOTIFY pgrst"
 'CREATE TRIGGER f11_payroll_child_capture AFTER INSERT OR UPDATE ON public.employee_salary_components FOR EACH ROW EXECUTE FUNCTION erp_private.f11_capture_payroll_child();'
 Read-H06Definition $f12 'CREATE TABLE public.employee_salary_revision_reviews (' 'ALTER TABLE public.employee_salary_revision_reviews ENABLE'
 Read-H06Definition $f12 'CREATE TABLE erp_private.f12_salary_events (' 'ALTER TABLE erp_private.f12_salary_events ENABLE'
 Read-H06Definition $f12 'CREATE FUNCTION erp_private.f12_salary_review_command(' 'REVOKE ALL ON FUNCTION erp_private.f12_salary_review_command('
 Read-H06Definition $f12 'CREATE OR REPLACE FUNCTION public.f11_salary_revision_opening(' '-- Private mutation authority'
 Read-H06Definition '20261120071100_workshop_t12_labour.sql' 'CREATE FUNCTION erp_private.t12_is_subject(' 'CREATE FUNCTION erp_private.t12_day_lock('
 Read-H06Definition '20261120110000_hr_t14_salary_sources.sql' 'CREATE FUNCTION erp_private.t14_salary_day(' 'CREATE FUNCTION erp_private.t14_leave_day('
 Read-H06Definition '20261120123000_hr_t15_payroll_review_lifecycle.sql' 'CREATE FUNCTION erp_private.t15_independent(' '-- T16''s trusted caller'
 "INSERT INTO public.employee_salary_components(employee_id,component_type_id,amount,effective_from,created_by) VALUES(100,1,1000,'2026-01-01',1);"
 (Get-Content -Raw -LiteralPath "$base/20261211121800_global_salary_component_review.sql") -replace '(?m)^(BEGIN|COMMIT);',''
 Get-Content -Raw -LiteralPath "$PSScriptRoot/h06-salary.native.sql"
)
($fixture + 'ROLLBACK;') -join [char]10 | & $Psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -p $Port -U postgres -d h06_isolated
if($LASTEXITCODE -ne 0){throw 'H06 isolated PostgreSQL test failed'}
