import { readTrainingLayout } from "./training-evidence";
import type { Evidence } from "./provider-evidence";

const comparable = (s: string) => s.normalize("NFKC").replace(/[‐‑–−]/gu, "-").trim().replace(/\s+/gu, " ");
const lines = (s: string) => s.split(/\r?\n/u).map(comparable).filter(Boolean);
const headings = [/^This is to certify that\b/iu, /^attended a course at\b/iu, /^OPITO-approved standard/iu,
  /^Basic H2S Training$/iu, /^Awarded on\b/iu, /^Expiry Date\b/iu, /^Unique Certificate No/iu, /^OPITO Learner No/iu];
const forbidden = /(?:\f|\uFFFD|\p{Cf}|Level\s*(?:2|II)\b|Tropical Basic|T-BOSIET|does not certify|certificate of attendance|date of issue|issue date)/iu;

/** Only match a completed, single OPITO award. A course name alone is insufficient. */
export function isOpitoBasicAward(text: string) {
  if (text.length > 60000 || forbidden.test(text)) return false;
  const rows = lines(text);
  return headings.every(re => rows.filter(row => re.test(row)).length === 1) &&
    readTrainingLayout([{ page: 1, text }], "ADNOC_OPITO")?.profileId === "h2s-training-opito-basic";
}

/** Compare the source layer with the independently rendered award, preserving original values.
 * The ERP stores its only issue event ("Awarded on") in issue_date. Retain the printed label. */
export function readOpitoAward(native: string, raster: string): Record<string, Evidence> | undefined {
  if (!isOpitoBasicAward(native) || !raster || raster.length > 60000 || forbidden.test(raster)) return;
  const proof = readTrainingLayout([{ page: 1, text: native, method: "pdf-native" }], "ADNOC_OPITO");
  if (!proof || proof.reasons?.length) return;
  const source = lines(native);
  const photo = lines(raster);
  const first = source.findIndex(row => headings[0].test(row));
  const last = source.findIndex(row => headings[7].test(row));
  const title = source.indexOf("Basic H2S Training");
  if (first < 0 || last <= first || title <= first || title >= last ||
      !headings.every(re => photo.filter(row => re.test(row)).length === 1)) return;
  const learner = /^OPITO Learner No\.?\s*[:#]?\s*([A-Z0-9]{3,20})$/u.exec(source[last]);
  const code = source[title + 1];
  if (!learner || !/^\d{4}$/u.test(code)) return;
  const block = (a: string[]) => a.slice(a.findIndex(row => headings[0].test(row)),
    a.findIndex(row => headings[7].test(row)) + 1).join(" ");
  if (block(source) !== block(photo)) return;
  const p = proof.fields;
  if (!p.participant_name || !p.provider || !p.course_title || !p.award_date || !p.expiry_date ||
      !p.certificate_number || !p.printed_outcome || !p.awarding_body ||
      p.award_date.value >= p.expiry_date.value || p.certificate_number.value === learner[1]) return;
  const extra = (value: string, label: string, row: string): Evidence => ({
    value, raw: value, label, page: 1, line: native.split(/\r?\n/u).findIndex(v => comparable(v) === row) + 1,
    method: "pdf-native", region: "OPITO assessment block",
  });
  return {
    holder_name: p.participant_name, course_title: p.course_title, course_code: extra(code, "Course code", code),
    issuing_authority: p.provider, certificate_number: p.certificate_number,
    issue_date: p.award_date, expiry_date: p.expiry_date, printed_outcome: p.printed_outcome,
    learner_reference: extra(learner[1], "OPITO Learner No", source[last]),
  };
}

// Preserve the printed spelling. Only prose may vary in case, spacing or
// hyphen glyph. Do not fold identifiers, invent missing values or change
// confidence. The caller re-reads both native text and rendered evidence.
export function reconcileOpitoReading(
  proof: Record<string, Evidence>, reading: { fieldCode: string; value: string }[],
) {
  const prose = new Set(["holder_name","course_title","issuing_authority","printed_outcome"]);
  const witnesses = new Map<string, string>();
  for (const {fieldCode: code, value} of reading) {
    if (!value?.trim()) continue;
    if (!Object.hasOwn(proof, code) || witnesses.has(code)) return;
    const key = (v: string) => {
      if (!prose.has(code)) return v.trim();
      const words = v.normalize("NFC").replace(/[‐‑]/gu, "-").trim().replace(/\s+/gu, " ").toLowerCase();
      return code === "printed_outcome" ? words.replace(/^and /u, "").replace(/:$/u, "") : words;
    };
    if (key(proof[code].value) !== key(value)) return;
    witnesses.set(code, proof[code].value);
  }
  return witnesses;
}
