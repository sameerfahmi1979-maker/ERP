const UAE_ISSUER = /\bUnited[ \t]+Arab[ \t]+Emirates\b|الإمارات[ \t]+العربية[ \t]+المتحدة/iu;
const PASSPORT_LABEL = /\bPassport[ \t]+(?:No\.?|Number)\b|رقم[ \t]+الجواز/iu;
const ISSUE_DATE_LABEL = /\b(?:Issue[ \t]+Date|Date[ \t]+of[ \t]+Issue)\b|تاريخ[ \t]+الإصدار/iu;
const EXPIRY_DATE_LABEL = /\b(?:Expiry[ \t]+Date|Date[ \t]+of[ \t]+Expiry)\b|تاريخ[ \t]+الانتهاء/iu;
const RESIDENCE_HEADING = /^(?:Residence(?:[ \t]+(?:Permit|Visa))?|إقامة|تصريح[ \t]+إقامة)$/imu;
const RESIDENCE_BILINGUAL_HEADING = /^(?:Residence(?:[ \t]+(?:Permit|Visa))?[ \t|/–-]+(?:إقامة|تصريح[ \t]+إقامة)|(?:إقامة|تصريح[ \t]+إقامة)[ \t|/–-]+Residence(?:[ \t]+(?:Permit|Visa))?)$/imu;
const RESIDENCE_REFERENCE_LABEL = /\b(?:Residence|Residency|File|ID|Identity)[ \t]+(?:No\.?|Number)\b|رقم[ \t]+(?:الإقامة|الملف|الهوية)/iu;
const RESIDENCE_CANCELLATION_HEADING = /^(?:Residence[ \t]+Cancellation|Cancel[ \t]+Residence|Cancellation[ \t]+of[ \t]+Residence(?:[ \t]+Permit)?|إلغاء[ \t]+(?:الإقامة|إقامة))$/imu;
const UAE_IDENTITY_CARD_HEADING = /^(?:(?:Emirates[ \t]+|Resident[ \t]+)?Identity[ \t]+Card|(?:Emirates[ \t]+)?ID[ \t]+Card|بطاقة[ \t]+الهوية)$/imu;
const ENTRY_PERMIT_HEADING = /^(?:(?:UAE[ \t]+)?Entry[ \t]+Permit|(?:e-?Visa[ \t|/–-]+)?إذن[ \t]+دخول(?:[ \t]+[اإ]لكتروني)?)$/imu;
const ENTRY_PERMIT_LABEL = /\bEntry[ \t]+Permit[ \t]+(?:No\.?|Number)\b|رقم[ \t]+إذن[ \t]+الدخول/iu;
const VISIT_VISA_HEADING = /^(?:Visa|e-?Visa|Visit[ \t]+Visa|Tourist[ \t]+Visa|تأشيرة(?:[ \t]+زيارة)?)$/imu;
const VISIT_PURPOSE = /\b(?:Tourism|Tourist|Visit[ \t]+Visa)\b|سياحة|تأشيرة[ \t]+زيارة/iu;
const VISA_NUMBER_LABEL = /\bVisa[ \t]+(?:No\.?|Number)\b|رقم[ \t]+التأشيرة/iu;
const VISIT_DATE_LABEL = /\bValid[ \t]+(?:Until|To|Thru|Till)\b|صالح[ \t]+لغاية/iu;
const STAY_DURATION_LABEL = /\b(?:Duration[ \t]+(?:of[ \t]+Stay)?|Stay[ \t]+Duration)\b|مدة[ \t]+الإقامة/iu;

function normalizedLines(text: string): string {
  return text.normalize("NFKC").replace(/[\u0640\u064B-\u065F\u0670\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, "")
    .split(/\r?\n/u).map(line => line.trim()).join("\n");
}

/** The Emirates ID number on this form is a holder reference. */
export function hasUaeResidencePermitEvidence(text: string): boolean {
  const source = normalizedLines(text);
  return isUaeResidencePermitHeading(source)
    && PASSPORT_LABEL.test(source) && RESIDENCE_REFERENCE_LABEL.test(source)
    && ISSUE_DATE_LABEL.test(source) && EXPIRY_DATE_LABEL.test(source);
}

function isUaeResidencePermitHeading(source: string): boolean {
  return UAE_ISSUER.test(source) && !RESIDENCE_CANCELLATION_HEADING.test(source) &&
    (RESIDENCE_HEADING.test(source) || RESIDENCE_BILINGUAL_HEADING.test(source));
}

export function hasUaeResidencePermitHeading(text: string): boolean {
  return isUaeResidencePermitHeading(normalizedLines(text));
}

export function hasResidenceCancellationHeading(text: string): boolean {
  return RESIDENCE_CANCELLATION_HEADING.test(normalizedLines(text));
}

export function hasUaeIdentityCardHeading(text: string): boolean {
  const source = normalizedLines(text);
  return UAE_ISSUER.test(source) && UAE_IDENTITY_CARD_HEADING.test(source);
}

/** A permit to enter for a residence or family purpose is still an entry permit. */
export function hasUaeEntryOrVisitVisaEvidence(text: string): boolean {
  const source = normalizedLines(text);
  if (!UAE_ISSUER.test(source) || !PASSPORT_LABEL.test(source)) return false;
  if (ENTRY_PERMIT_HEADING.test(source) && ENTRY_PERMIT_LABEL.test(source)) return true;
  return VISIT_VISA_HEADING.test(source) && VISIT_PURPOSE.test(source) && VISA_NUMBER_LABEL.test(source)
    && VISIT_DATE_LABEL.test(source) && STAY_DURATION_LABEL.test(source);
}
