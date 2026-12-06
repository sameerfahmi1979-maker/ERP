# Desktop renewal cancellation

The desktop Renewals table submits the document and request revision the manager reviewed. The database checks the current signed session and document permission, locks the renewal, and records the cancelled state, document event, audit and receipt in one transaction. The same manager can recover a lost response by submitting the same request, revision and reason. A historical cancellation or a terminal transition by another writer returns a conflict.

## Local verification

Run the application checks from the repository root with its installed Node dependencies.

```sh
node node_modules/vitest/vitest.mjs run --config tests/remediation/f07/vitest.config.mts tests/remediation/f07/desktop-renewal-cancel.test.ts tests/remediation/f07/renewal-completion.test.ts
node node_modules/vitest/vitest.mjs run --config tests/performance/unit.config.mts tests/performance/p04-expiry-controls.test.tsx tests/performance/p04-renewal-page.test.ts tests/performance/p04-renewal-completeness.test.ts
```

For native verification, use a disposable loopback PostgreSQL 17 cluster with a new empty database named `dms_desktop_cancel_test`. Set `PGHOST` to `127.0.0.1` or `::1` and select the fixture owner with the ordinary libpq connection settings. The native fixture uses Python with `psycopg2`, creates synthetic roles and records, and loads the shipping session, document permission, authority lock and revision routines from the repository. Run the following commands in order. The Node check exercises the actual desktop server action against the fixture through a PostgreSQL test adapter. It expects a fresh synthetic request for its first invocation.

```sh
python tests/remediation/f07/desktop-renewal-cancel-native.py
node node_modules/vitest/vitest.mjs run --config tests/remediation/f07/desktop-renewal-native.config.mts
```

## Release order

1. Verify the intended database, migration history, unused new object names, existing public revision trigger and document authorization routines. Check the normal migration owner against any deployment-specific write enforcement. Rehearse coexistence with any other checked cancellation writer using its ordinary authenticated caller.
2. Apply the exact [additive migration](../../supabase/migrations/20261206143119_dms_atomic_desktop_renewal_cancel.sql) through the target's normal migration history mechanism. Verify its checksum, both function signatures, authenticated-only execution, and that authenticated users cannot read or write the private receipt table directly.
3. Qualify the reviewed web build against that target. With an authorized synthetic request, verify an allowed cancellation, same-event replay, a stale-revision conflict and a denied document. Read back the committed revision, event and audit. If existing enforcement denies the writer, retain the serving checked implementation and its permissions.
4. Deploy the qualified web build and drain all old instances and in-flight requests using the former split-write action before accepting the cutover. A successful public check qualifies only the tested distribution and target.

## Suspending or restoring this operation

For an isolated rollback, keep the receipt-aware web build in service. Suspend only the new operation by running the following statements in a versioned compensation migration. Existing business records, event history and receipt evidence must remain available.

```sql
BEGIN;
REVOKE EXECUTE ON FUNCTION public.dms_cancel_desktop_renewal(bigint,bigint,bigint,text),
  erp_private.cancel_desktop_renewal(bigint,bigint,bigint,text) FROM authenticated;
COMMIT;
```

The server action then returns a permission denial. Verify the denied action and unchanged business counts. Restore the same two authenticated execute grants in a later versioned migration once the corrected build passes the native checks. A retry with the original input must return the original event. Reintroducing the legacy split-write action would restore the false-success defect.
