/**
 * Offline check in the reviewed three-file checkout. No migration authority.
 *
 * node tooling/schema/dms-reservation-ledger.mjs pre|post remote.json captures.json two.json TWO_SHA256 reservation.json RESERVATION_SHA256
 *
 * Keep the inputs private. remote.json is the fresh {rows} ledger for this phase.
 * captures.json holds five {rows} ledgers: remoteBase, remoteTwo, isolatedBase,
 * isolatedTwo and isolatedThree. Preserve the original two-file pre/post receipts.
 * isolatedTwo is also the reservation's starting point in the same rehearsal.
 *
 * two.json is the original dms-release-ledger manifest, unchanged. Independently
 * pin the raw bytes of BOTH manifests. reservation.json contains exactly:
 * {format:1, twoManifestSha256, preSha256, postSha256,
 *  migration:{path,fileSha256,statementSha256}}. Use F02 digest() of the ordered
 * isolatedTwo/isolatedThree rows and of the new native statement array.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readCheckout, verifyReleaseLedger } from './dms-release-ledger.mjs';
import guard from './release-guard.cjs';

const { digest } = guard;
const version = '20261210131500';
const name = 'dms_retained_eid_reservation';
const path = 'supabase/migrations/' + version + '_' + name + '.sql';
const fileSha256 = 'c759a86d41dba1820764d8fa4c6d2989789427508fb294d22f6fb2850ef90817';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function verifyReservationLedger({
  phase, remote, captures, twoManifestBytes, twoManifestSha256,
  reservationBytes, reservationSha256, baseline, files,
}) {
  check(phase === 'pre' || phase === 'post', 'Invalid reservation phase');
  check(createHash('sha256').update(reservationBytes).digest('hex') === reservationSha256,
    'Reservation manifest pin mismatch');
  const manifest = JSON.parse(reservationBytes.toString('utf8'));
  const statementSha256 = manifest?.migration?.statementSha256;
  check(typeof statementSha256 === 'string' && /^[a-f0-9]{64}$/.test(statementSha256) && statementSha256 !== fileSha256,
    'Invalid reservation statement digest');

  // Only this reviewed file can be absent from the original checkout inventory.
  const candidates = files.filter((file) => file.path.startsWith('supabase/migrations/' + version + '_'));
  check(digest(candidates) === digest([{ path, sha256: fileSha256 }]), 'Reservation source mismatch');
  const { remoteBase, remoteTwo, isolatedBase, isolatedTwo, isolatedThree } = captures;
  check(Object.keys(captures).length === 5, 'Unexpected capture fields');
  const original = {
    manifestBytes: twoManifestBytes, manifestSha256: twoManifestSha256, baseline,
    files: files.filter((file) => file.path !== path), isolatedPre: isolatedBase, isolatedPost: isolatedTwo,
  };
  verifyReleaseLedger({ ...original, phase: 'pre', remote: remoteBase });
  const verified = verifyReleaseLedger({ ...original, phase: 'post', remote: remoteTwo });

  const before = isolatedTwo.rows;
  check(before.at(-1).version < version && !before.some((row) => row.name === name),
    'Reservation already present or out of order');
  const after = { rows: [...before, { version, name, sha256: statementSha256 }] };
  // Compare complete canonical objects, including their key sets. A common
  // drift in both captures cannot replace the pinned historical prefix.
  check(digest(manifest) === digest({
    format: 1, twoManifestSha256, preSha256: digest(before), postSha256: digest(after.rows),
    migration: { path, fileSha256, statementSha256 },
  }), 'Reservation manifest mismatch');
  check(digest(isolatedThree) === digest(after), 'Unexpected reservation rehearsal delta');
  check(digest(remote) === digest(phase === 'pre' ? isolatedTwo : after), 'Reservation history mismatch');
  return { ...verified, phase, stage: 'reservation', historyRows: remote.rows.length };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  const [phase, live, captures, two, twoManifestSha256, reservation, reservationSha256] = args;
  const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
  try {
    check(args.length === 7, 'Invalid arguments');
    const result = verifyReservationLedger({
      phase, remote: json(live), captures: json(captures), twoManifestBytes: readFileSync(two), twoManifestSha256,
      reservationBytes: readFileSync(reservation), reservationSha256,
      baseline: json(new URL('./baseline-manifest.json', import.meta.url)), files: readCheckout(),
    });
    console.log(JSON.stringify(result));
  } catch {
    console.error('Reservation ledger check failed. Verify the captures, checkout and both approved manifest pins.');
    process.exitCode = 1;
  }
}
