export const ILOE_CERTIFICATE_TYPE = "ILOE_CERTIFICATE";

const schemeHeading = /^[ \t]*involuntary[ \t]+loss[ \t]+of[ \t]+employment(?:[ \t]+\(?ILOE\)?)?[ \t]*$/imu;
const certificateHeading = /^[ \t]*insurance[ \t]+certificate[ \t]*$/imu;
const certificateNumberLabel = /\binsurance[ \t]+certificate[ \t]+(?:number\b|no\b)/iu;
const invoiceHeading = /^[ \t]*tax[ \t]+invoice[ \t]*$/imu;

/** Detect the issued certificate heading before any supporting invoice page. */
export function hasIloeCertificateLayout(text: string): boolean {
  const normalized = text.normalize("NFKC");
  const firstPage = normalized.split("\f", 1)[0];
  const invoiceStart = firstPage.search(invoiceHeading);
  const certificateSection = invoiceStart === -1 ? firstPage : firstPage.slice(0, invoiceStart);

  return schemeHeading.test(certificateSection)
    && certificateHeading.test(certificateSection)
    && certificateNumberLabel.test(certificateSection);
}
