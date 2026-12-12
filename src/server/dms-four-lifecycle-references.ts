/** Exact lookup keys for a validated, canonical credential reference. */
export function referenceSpellings(
  reference: string,
  original: unknown,
  type: "PASSPORT_COPY" | "EMIRATES_ID",
): string[] {
  const spellings = new Set([reference, reference.toLowerCase()]);
  const raw = typeof original === "string" ? original.trim() : "";
  if (type === "PASSPORT_COPY") {
    if (raw.toUpperCase() === reference) spellings.add(raw);
    return [...spellings];
  }

  // The credential parser allows each of the three boundaries to vary independently.
  const groups = /^(784)(\d{4})(\d{7})(\d)$/u.exec(reference);
  if (!groups) return [...spellings];
  const [, prefix, year, serial, check] = groups;
  const separators = ["", "-", " "];
  for (const first of separators) {
    for (const second of separators) {
      for (const third of separators) {
        spellings.add(`${prefix}${first}${year}${second}${serial}${third}${check}`);
      }
    }
  }
  if (spellings.has(raw.replace(/\s+/gu, " "))) spellings.add(raw);
  return [...spellings];
}
