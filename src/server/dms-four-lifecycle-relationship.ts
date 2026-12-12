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
  document: {
    issue_date: string | null;
    expiry_date: string | null;
    expiry_tracking_override: string | null;
  };
};

/** Compare canonical, source-validated credentials. An unresolved pair must stay on hold. */
export function credentialRelationship({
  profile, candidate, prior, former, document,
}: Comparison): "likely_duplicate" | "renewal_candidate" | null {
  if (prior.holder !== candidate.holder || prior.birth !== candidate.birth || prior.issuer !== candidate.issuer) return null;

  // Neither missing issue date can act as a wildcard. The stored record must corroborate both prior dates.
  if (!candidate.issue || !prior.issue || prior.issue !== document.issue_date || prior.expiry !== document.expiry_date) return null;
  if (profile === "PASSPORT_COPY") {
    if (candidate.instance !== candidate.ref || prior.instance !== prior.ref || former === candidate.ref) return null;
  } else if (former !== null || candidate.ref !== prior.ref) {
    return null;
  }

  if (candidate.instance === prior.instance) {
    return candidate.issue === prior.issue && candidate.expiry === prior.expiry ? "likely_duplicate" : null;
  }

  // A new passport needs an explicit predecessor. An ID renewal keeps its series and changes card.
  if (profile === "PASSPORT_COPY" && former !== prior.ref) return null;
  if (document.expiry_tracking_override !== null || candidate.issue <= prior.issue || candidate.expiry <= prior.expiry) return null;
  return "renewal_candidate";
}
