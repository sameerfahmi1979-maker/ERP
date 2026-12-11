# T01 · Supabase history and catalog evidence

**Status on 11 December 2026 · baseline verified, release gate open.** Preserve the database baseline. Replaying the legacy migration directory would omit live definitions. This review found no reason to repair the ledger or apply any historical file. It performed no database writes.

The source was Git commit `43ccf863f50f2027fb866ee8ccbff8393a9c59d4`. The read-only history capture at 09:09:06 UTC matched the recheck at 09:18:48 UTC. The ordered ledger digest covers the version, name and SHA-256 of the ordered statement array for each of 659 versions. The first 655 rows came from a restricted ledger archive. The last four were reconstructed from Git and each matched the live statement-array hash. The verified F02 prefix ends at `20260922103013`.

## History dispositions

| Comparison | Count | Disposition |
| --- | ---: | --- |
| Shared version and identical PostgreSQL syntax tree | 511 | Retain both histories |
| Shared version differing by outer transaction boundaries | 2 | Retain the actual execution boundaries for review |
| Different version, identical syntax tree | 12 pairs | Retain each original identifier, do not reapply |
| Other Git-only scripts within the F02 baseline | 113 | Retain as historical evidence |
| Empty Git-only migration | 1 | No executable statement in `20260621112215` |
| Other live-only versions within F02 | 14 | Retain the verified F02 state |
| Other live-only versions after F02 | 120 | Preserve the deployed state and compare current objects before replacing it |
| Unnumbered Git scripts | 2 | Exclude both temporary scripts from replay |

The two wrapper differences are `20261103035328` and `20261103042039`. The parser strips source offsets, preserves literals and statement order and treats only a plain outer BEGIN and COMMIT as a possible wrapper difference. Syntax equality alone cannot establish the original transaction outcome, environment or data changes. The restricted register contains 274 entries covering both sides of all 272 unmatched identifiers and the two transaction differences. Each row records the original digest, syntax digest, disposition, paired version where applicable and targeted observations.

## Current objects

The targeted scan covered 480 routine names and 364 table names directly declared in one-sided versions. All routine names were present. The only missing tables were `customers`, `customer_addresses`, `customer_bank_details`, `customer_contacts` and `customer_documents` in public. Git migration `20260614145000` explicitly drops all five.

Of 451 distinct routine names directly created by live-only versions, 410 matched their last such body, seven matched later direct replacements and 32 matched the retained pre-December 10 schema archive. The remaining two matched the archived preimages and live postimages pinned in `20261210131500_dms_retained_eid_reservation.sql` for `erp_private.dms_retained_eid_original` and `erp_private.dms_four_filing_evidence`. All 34 direct-definition differences therefore have corroborating body evidence. This comparison counts matching bodies by qualified name. The overloaded `erp_private.hr_weekday_key` and `erp_private.dms_four_filing_readiness_rows` require signature-specific checks.

For 409 names the matched current body had no identical direct definition in the pinned Git migrations. Examples include `public.dms_agent_center_read`, `public.dms_four_read_filing_input` and `erp_private.dms_catalog_worker_reader`. Restore from the protected schema baseline and preserve these readers during rollout.

The object digests include function definitions, owners, ACLs, selected effective grants, table columns, policy predicates, triggers and constraints. The 26 families in `dms-catalog-fingerprint.sql` were stable across two live reads. These were separate queries under the connector context. Compare matching contexts before using any digest across environments. Archive body agreement does not attest to current grants, signature equivalence, dynamic SQL, execution or application access. The DBA and security lead still need the two isolated rehearsals, a review of all candidate catalog changes and native allow/deny tests for affected readers. Keep T01 open until those results and source parity are proven.

## Restored baseline comparison

The isolated 659-version baseline matched 22 of 26 live catalog family hashes exactly. Four families retained the previously reviewed PostgreSQL rendering differences. Both sides contained 5,578 constraints, 1,288 policies, 947 non-internal triggers and 39 views. The older comparison identified 16 constraints, two triggers and seven views with matching PostgreSQL 17 syntax trees. Three policies and one view passed a native alias comparison using the deparsed temporary views in the isolated database.

The original and retained post-reservation differences matched as multisets in both directions for all four families. Adding only the two new constraint hashes and one trigger hash from `20261210194800` to each side's retained evidence reproduced all eight current family digests. An independent isolated query also matched the three new row hashes. The raw differences remain visible and no additional discrepancy was found in these families. This comparison applies to the 659-version baseline before candidate migrations.

## Reproduction

Use Python 3.12, `pglast==7.25` (PostgreSQL 17 parser), Git and PostgreSQL 17 `pg_restore` on the trusted operator workstation. Keep all captures, archives and generated queries outside Git and use only a trusted local archive. The Python command has no database connection. It reads Git objects and pipes archive text into memory.

1. Run `tooling/schema/approval-history-pin.sql` on the confirmed target through a read-only connection. Store its single result row as the JSON object `pin.json`. Verify the project separately. Keep the archived 655-row baseline and the pre-release schema archive private.
2. From the repository root run the first command below to produce paged catalog SELECTs. Run them in a stable read-only snapshot on the same target. Combine all returned rows into one JSON array in `objects.json`. Recheck the ledger and the full catalog fingerprint at both ends if separate reads are required.
3. Run the second command to generate the restricted register. If a pin changes or a page is missing, repeat the capture against the intended release. Review the output. The tool always leaves automatic replay and release approval disabled.

```powershell
$revision = '43ccf863f50f2027fb866ee8ccbff8393a9c59d4'
python tooling/schema/approval_history.py $revision "$db/ledger.dump" "$audit/pin.json" > "$audit/pages.sql"
python tooling/schema/approval_history.py $revision "$db/ledger.dump" "$audit/pin.json" --schema-archive "$db/database.dump" --objects "$audit/objects.json" > "$audit/receipt.json"
python -m unittest discover -s tooling/schema -p 'test_approval_history.py'
```

Set `$db` and `$audit` to the restricted archive and capture directories before running the commands. Use `--pg-restore` for a trusted binary outside PATH. This capture produced 15 pages and 844 distinct keys. The archive reader verifies the complete ordered ledger before parsing migrations. An unreproducible tail requires a fresh trusted archive.

| Evidence | SHA-256 |
| --- | --- |
| Ordered live ledger | `f652bf4203a09f98d50e734b8019e53f50a8fa63519b394f71420801fe0d10dc` |
| Canonical targeted object rows | `8734c10ab8961a8326b3330fb177fb326d4502ac03d85abe08158821082a024b` |
| Ledger archive | `4bc3d31d292ab3e02eacb107fa4a717dd636cb0b8b452d1907c33c9763cb49b0` |
| Schema archive | `07d4ff2357725cb07a36cb8261bcbeaf2c9368dbfb273592b4f09c95c6bc9c5b` |
| Restricted restored-baseline lineage check | `2cf190f11f84e20965668636012259a679e746d9934eb7d12e1eda2905d586b4` |
| Restricted register file as captured | `8961e3f1050508b25c061078616bd33a85b4e0efcc1c944104003629e709a2dd` |
