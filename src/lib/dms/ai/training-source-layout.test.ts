import { describe, expect, it } from "vitest";
import { detectIntakeSourceLayout } from "./classification-resolver";

const induction = "Certificate Number: TEST123\nDate of Issue: 02 April 2026\nDate of Expiry: 02 April 2027\nOnshore Induction + ADNOC Life Saving Rules";
const aidTitle = "Highfield International Emergency First Aid,\nAED & CPR All Ages (Level 3 Award)";
const award = "Highfield Qualifications\nhas successfully passed an assessment in";

describe("source training classification", () => {
  it("uses the printed Academy induction layout even with a trainee identity number", () => {
    expect(detectIntakeSourceLayout(`${induction}\nTrainee ID: 784-2000-1111111-0`)).toMatchObject({ state: "verified", code: "ADNOC_INDUCTION" });
    expect(detectIntakeSourceLayout(induction.replace("Onshore", "Offshore"))).toMatchObject({ state: "verified", code: "ADNOC_INDUCTION" });
  });

  it("requires the distinct validity labels and rejects induction booking and attendance", () => {
    expect(detectIntakeSourceLayout(induction.replace("Date of Expiry", "Course Date"))).toEqual({ state: "unresolved" });
    expect(detectIntakeSourceLayout(`Certificate of Attendance\n${induction}`)).toEqual({ state: "unresolved" });
    expect(detectIntakeSourceLayout(`Booking Confirmation\n${induction}`)).toEqual({ state: "unresolved" });
  });

  it("recognizes the Highfield award and the printed wrapped First Aid title", () => {
    expect(detectIntakeSourceLayout(`${award}\n${aidTitle}`)).toMatchObject({ state: "verified", code: "TRAINING_AWARD" });
    expect(detectIntakeSourceLayout(`${award}\n${aidTitle.replace(",", "")}`)).toMatchObject({ state: "verified", code: "TRAINING_AWARD" });
    expect(detectIntakeSourceLayout(`${award}\nHighfield Level 2 International Award in Fire Safety`)).toMatchObject({ state: "verified", code: "TRAINING_AWARD" });
    expect(detectIntakeSourceLayout(`Highfield Qualifications\n${aidTitle}`)).toEqual({ state: "unresolved" });
  });

  it("keeps completed attendance from being recorded as an assessed award", () => {
    expect(detectIntakeSourceLayout(`CERTIFICATE OF ATTENDANCE\nhas successfully completed\n${aidTitle}\nCourse Date: 05 September 2026`))
      .toMatchObject({ state: "verified", code: "TRAINING_ACTIVITY" });
    expect(detectIntakeSourceLayout(`CERTIFICATE OF ATTENDANCE\n${award}\n${aidTitle}\nCourse Date: 05 September 2026`))
      .toEqual({ state: "unresolved" });
  });

  it("never joins a title to a different page's assessment, dates or certificate number", () => {
    expect(detectIntakeSourceLayout(induction.replace("Date of Issue", "\fDate of Issue"))).toEqual({ state: "unresolved" });
    expect(detectIntakeSourceLayout(award + "\f" + aidTitle)).toEqual({ state: "unresolved" });
    expect(detectIntakeSourceLayout(induction.replace("TEST123", ""))).toEqual({ state: "unresolved" });
  });

  it("holds mixed training credentials and an unrelated physical identity card", () => {
    expect(detectIntakeSourceLayout(induction + "\f" + award + "\n" + aidTitle)).toEqual({ state: "conflict" });
    expect(detectIntakeSourceLayout(induction + "\fUnited Arab Emirates\nIdentity Card")).toEqual({ state: "conflict" });
  });
});
