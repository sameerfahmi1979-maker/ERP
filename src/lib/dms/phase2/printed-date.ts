const months = "january february march april may june july august september october november december".split(" ");

/** Parse a complete, unambiguous printed Gregorian date after digit and case folding. */
export function printedDateValue(text: string) {
  let date = text;
  const parts = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/u.exec(text);
  if (parts) {
    const [, first, second, year] = parts;
    if ((Number(first) <= 12) === (Number(second) <= 12) && first !== second) return null;
    const [day, month] = Number(first) > 12 ? [first, second] : [second, first];
    date = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  }
  const named = /^(\d{1,2})(?:st|nd|rd|th)?[ .-]+([a-z]{3,9})[ .-]+(\d{4})$/u.exec(text);
  if (named) {
    const [, day, name, year] = named;
    const index = months.findIndex(month => month === name || month.slice(0, 3) === name);
    if (index < 0) return null;
    date = `${year}-${String(index + 1).padStart(2, "0")}-${day.padStart(2, "0")}`;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) return null;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date) ? date : null;
}
