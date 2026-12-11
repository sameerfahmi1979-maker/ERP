# Uses a fresh loopback-only database named t23_isolated. Fixture DDL and assertions are rolled back.
param([Parameter(Mandatory=$true)][int]$Port,[string]$Psql='psql')
$ErrorActionPreference='Stop'
$base=Join-Path $PSScriptRoot '../../supabase/migrations'
function Read-T23Function([string]$file,[string]$name) {
  $source=Get-Content -Raw -LiteralPath (Join-Path $base $file)
  $pattern='(?is)CREATE (?:OR REPLACE )?FUNCTION '+[Regex]::Escape($name)+'\s*\(.*?\$\$.*?\$\$;'
  $match=[Regex]::Match($source,$pattern)
  if(!$match.Success){ throw "Missing native dependency $name" }
  $match.Value
}
$foundation='20261119222800_supply_t11_foundation.sql'
$receipts='20261119092724_hr_t02_integrated_authority_policy.sql'
$target=Get-Content -Raw -LiteralPath (Join-Path $base '20261211122300_global_purchase_bank_controls.sql')
if(!$target.StartsWith('BEGIN;') -or !$target.TrimEnd().EndsWith('COMMIT;')){ throw 'Review migration transaction boundary' }
$batch=@(
 'BEGIN;'
 Get-Content -Raw -LiteralPath "$PSScriptRoot/t23-t24.fixture.sql"
 (Get-Content -Raw -LiteralPath (Join-Path $base '20261211120400_global_approval_policy.sql')) -replace '(?im)^\s*(begin|commit);\s*$',''
 Read-T23Function '20261004032040_f06_party_revision_saves.sql' 'erp_private.party_record_revision'
 'CREATE TRIGGER f06_party_revision BEFORE INSERT OR UPDATE ON public.party_bank_details FOR EACH ROW EXECUTE FUNCTION erp_private.party_record_revision();'
 Read-T23Function '20261119115139_fleet_t05_asset_identity_and_dms.sql' 'erp_private.t05_fields'
 Read-T23Function '20261119215800_workshop_t10_job_cards.sql' 'erp_private.t10_text'
 foreach($name in 't02_digest','t02_replay','t02_save_receipt'){ Read-T23Function $receipts "erp_private.$name" }
 foreach($name in 't11_key','t11_quantity','t11_scope','t11_pilot'){ Read-T23Function $foundation "erp_private.$name" }
 Read-T23Function '20261119225600_supply_t11_receipts_and_fuel.sql' 'erp_private.t11_supplier_ready'
 Read-T23Function '20261211122200_global_stock_fuel_receipts.sql' 'public.t11_purchase_command'
 $target.Substring(6,$target.LastIndexOf('COMMIT;')-6)
 Get-Content -Raw -LiteralPath "$PSScriptRoot/t23-t24.native.sql"
 'ROLLBACK;'
)
$batch -join [Environment]::NewLine | & $Psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -p $Port -U postgres -d t23_isolated
if($LASTEXITCODE -ne 0){ throw 'T23/T24 native test failed' }
