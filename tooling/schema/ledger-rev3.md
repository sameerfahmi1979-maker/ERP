# Rev3 migration reconciliation · 12 December 2026

**284 one-sided ledger entries classified. Zero authorized for automatic replay.** The target is the production snapshot through `20261212120500`. The source is Git `50042ffb8858ed7c81ad3aac93d3f48b618911e5`. Production's ordered history SHA-256 is `da84b4b7ecd588443f358bfa91ffa9df3421eb025cd9ac017e57c3ec302c7b74`.

| Disposition | Git only | Production only | Decision |
|---|---:|---:|---|
| Renumbered with identical parsed statements | 12 | 12 | Keep the twelve pairs under their original IDs |
| Other F02 baseline history | 113 | 14 | Restore the controlled baseline instead of replaying |
| Empty migration | 1 | 0 | Skip 20260621112215 |
| Private history after F02 through T01 | 0 | 120 | Retain deployed objects and check signatures before replacement |
| New private history since T01 | 0 | 4 | Preserve in restricted release material |
| Pending candidates since T01 | 8 | 0 | Rehearse separately before release |
| **Total** | **134** | **150** | **284 entries** |

Git has 666 numbered versions and two temporary scripts excluded by T01. Production has 682 versions. Both contain 532 matching version/name pairs. The unchanged 659-version production prefix and unchanged historical Git blobs allow reuse of the [T01 review](approval-history-T01.md). Its 511 identical syntax trees and two transaction wrapper differences (20261103035328, 20261103042039) remain in the shared set. All 19 additional shared versions match ordered stored statement arrays exactly after reproducing the storage format. Sixteen use split LF, one uses split CRLF (20261211122400), two use complete files. No transaction boundaries are discarded. This comparison does not establish effective grants or runtime equivalence.

## Replay and rollout blockers

- An empty database built from Git would omit production-only objects. Restore a private schema baseline and compare the catalog, including grants, overloads, triggers and policies. Never push the full historical directory or rewrite the ledger to make counts match.
- Preserve `20261211121145` (review profile binding), `20261211122700` (Quality v39), `20261212095500` and `20261212100200` (retained pairs and test control) in order. The last two form a unit. Do not restore intermediate authority.
- The new index migration `20261212120500` returns early on a missing runtime schema. Production has prerequisites `20261206142525` and `20261206145625` outside Git. Verify the active poll implementation and worker execution after restoring. Migration history alone cannot prove publication.
- All eight pending files below have an absent live sentinel routine. This was a read-only function catalog check, not proof every object in each migration is missing. The database operator should review their exact hashes, pending records and supported client contracts in isolated rehearsals. Check both acceptance and denial paths before deploying scoped forward changes.

| Git version | Missing live routine | Release dependency |
|---|---|---|
| 20261211121200 | f07_complete_reviewed_renewal | Web renewal picker and mobile independent review must match the digest contract. Zero existing mobile contexts and renewal requests at inspection. This affects renewal, not new document issuance. |
| 20261211121600 | global_hr_can_decide_request | HR reviewer routing and independence |
| 20261211121700 | global_guard_termination | HR decision routing and recruitment lifecycle |
| 20261211121800 | h06_guard_component | Salary component review and payroll periods |
| 20261211122000 | fleet_reviewer_current | Fleet reviewer and extension rules |
| 20261211122100 | t21_authorize_repair | Workshop authorization and job state |
| 20261211122200 | t22_reviewer_current | Stock, fuel and receipt reviewer checks |
| 20261211122300 | guard_bank_destination | Purchase and bank verification controls |

## Reproduce the restricted register

Use Python 3.12 with pglast 7.25. From the project root, run [the read-only pin query](ledger-rev3-pin.sql) on the confirmed production target and pass its single JSON object through standard input. Use the archived, pinned T01 receipt. The offline tool checks the historical receipt digest, prefix, full ordered digest, complete tail and pinned Git blobs. A subsequent migration requires a reviewed successor snapshot. Retain the detailed per-version JSON outside Git.

```powershell
Get-Content -Raw "$audit/rev3-pin.json" | python -B tooling/schema/ledger_rev3.py "$t01/receipt.json" > "$audit/rev3-register.json"
python -B -m unittest discover -s tooling/schema -p 'test_*.py'
```

The offline run returned 284 distinct side/version exceptions and 19 matched tail entries. Ten tests passed. No database writes, replay, release approval or transaction simulation were performed by this audit.
