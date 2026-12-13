const months = "january february march april may june july august september october november december".split(" ");
const arabicMonths = "يناير فبراير مارس أبريل مايو يونيو يوليو أغسطس سبتمبر أكتوبر نوفمبر ديسمبر".split(" ");

/** Return an ISO date separately from the original printed evidence. */
export function printedDateValue(text: string) {
  text = text.normalize("NFC").trim().toLowerCase()
    .replace(/[٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 15))
    .replace(/[\u061c\u200e\u200f]/gu, "");
  let date = text;
  const parts = /^(\d{1,2})([./-])(\d{1,2})\2(\d{4})$/u.exec(text);
  if (parts) {
    const [, first, , second, year] = parts;
    if ((Number(first) <= 12) === (Number(second) <= 12) && first !== second) return null;
    const [day, month] = Number(first) > 12 ? [first, second] : [second, first];
    date = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  }
  const english = /^(\d{1,2})(?:st|nd|rd|th)?[ .-]+([a-z]{3,9})[ .-]+(\d{4})$/u.exec(text);
  const arabic = /^(\d{1,2})[ .-]+([\p{Script=Arabic}]{3,8})[ .-]+(\d{4})(?:[ ]*م)?$/u.exec(text);
  const named = english ?? arabic;
  if (named) {
    const [, day, name, year] = named;
    const index = arabic
      ? arabicMonths.findIndex(month => month === name || month.replace(/^أ/u, "ا") === name)
      : months.findIndex(month => month === name || month.slice(0, 3) === name);
    if (index < 0) return null;
    date = `${year}-${String(index + 1).padStart(2, "0")}-${day.padStart(2, "0")}`;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date) || date.startsWith("0000-")) return null;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date) ? date : null;
}
