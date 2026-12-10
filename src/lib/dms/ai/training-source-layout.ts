const academyTitle = /^(?:Onshore|Offshore) Induction\s*\+\s*ADNOC Life[- ]Saving Rules$/imu;
const firstAidTitle = /^Highfield International Emergency First Aid,?\s+AED\s*&\s*CPR All Ages\s*\(\s*Level 3 Award\s*\)$/imu;
const fireSafetyTitle = /^(?:Highfield )?Level 2 International Award in Fire Safety$/imu;
const certificateReference = /^(?:Certificate Number|Certificate No\.)[ \t]*[:#]?[ \t]*[A-Z0-9]/imu;
const issueDate = /^(?:Date of Issue|Issue Date)\b/imu;
const expiryDate = /^(?:Date of Expiry|Expiry Date)\b/imu;
const attendance = /^Certificate of Attendance$/imu;
const assessment = /^has successfully passed an assessment in$/imu;
const trainingClass = /^(?:\s*Certificate of Attestation|Booking Confirmation|Training Schedule)\s*$/imu;

export function hasAcademyInductionLayout(text: string): boolean {
  return academyTitle.test(text) && certificateReference.test(text) && issueDate.test(text) && expiryDate.test(text)
    && !attendance.test(text) && !trainingClass.test(text) && !assessment.test(text);
}

export function hasHighfieldTrainingAwardLayout(text: string): boolean {
  return (firstAidTitle.test(text) || fireSafetyTitle.test(text))
    && /^Highfield Qualifications$/imu.test(text) && assessment.test(text)
    && !attendance.test(text) && !trainingClass.test(text);
}

export function hasFirstAidAttendanceLayout(text: string): boolean {
  return attendance.test(text) && firstAidTitle.test(text) && /^Course Date\b/imu.test(text)
    && !assessment.test(text) && !trainingClass.test(text);
}
