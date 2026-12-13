import "server-only";

type Credential = Readonly<{
  ref: string;
  instance: string;
  holder: string;
  issuer: string;
  birth: string;
  issue: string | null;
  expiry: string;
}>;

type Comparison = {
  profile: "PASSPORT_COPY" | "EMIRATES_ID";
  candidate: Credential;
  prior: Credential;
  former: string | null;
  priorFormer?: string | null;
  document: {
    issue_date: string | null;
    expiry_date: string | null;
    expiry_tracking_override: string | null;
  };
};

/** Compare canonical, source-validated credentials. An unresolved pair must stay on hold. */
export function credentialRelationship({
  profile, candidate, prior, former, priorFormer = null, document,
}: Comparison): "likely_duplicate" | "renewal_candidate" | "historical_candidate" | null {
  if (prior.holder !== candidate.holder || prior.birth !== candidate.birth || prior.issuer !== candidate.issuer) return null;

  // Neither missing issue date can act as a wildcard. The stored record must corroborate both prior dates.
  if (!candidate.issue || !prior.issue || prior.issue !== document.issue_date || prior.expiry !== document.expiry_date) return null;
  if (profile === "PASSPORT_COPY") {
    if (candidate.instance !== candidate.ref || prior.instance !== prior.ref ||
        former === candidate.ref || priorFormer === prior.ref) return null;
  } else if (former !== null || priorFormer !== null || candidate.ref !== prior.ref) {
    return null;
  }

  if (candidate.instance === prior.instance) {
    return candidate.issue === prior.issue && candidate.expiry === prior.expiry ? "likely_duplicate" : null;
  }

  if (document.expiry_tracking_override !== null) return null;
  // Reverse chronology is advisory only. A changed passport needs a printed
  // predecessor reference on the newer issue, in either direction.
  if (candidate.issue < prior.issue && candidate.expiry < prior.expiry) {
    if (profile === "PASSPORT_COPY" && (priorFormer !== candidate.ref || former === prior.ref)) return null;
    return "historical_candidate";
  }
  if (profile === "PASSPORT_COPY" && (former !== prior.ref || priorFormer === candidate.ref)) return null;
  if (candidate.issue <= prior.issue || candidate.expiry <= prior.expiry) return null;
  return "renewal_candidate";
}
