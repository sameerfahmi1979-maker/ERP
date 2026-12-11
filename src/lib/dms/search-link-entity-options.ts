/**
 * Searchable entity options for DMS document link picker (Add Link form).
 */

import {applySearchTerms} from "@/lib/ai/search/matching";
import { literalContains } from "@/lib/reads/search";
import { DMS_ENTITY_TYPES,getDmsEntityTypeLabel } from "@/lib/dms/dms-entity-types";
import { logger } from "@/lib/logger";
import type { SupabaseClient } from "@supabase/supabase-js";

export type DmsLinkEntityOption = {
  id: number;
  label: string;
  code: string | null;
  description: string | null;
};

const DEFAULT_LIMIT = 50;

function sanitizeSearch(search?: string): string | null {
  const q = search?.trim();
  if (!q) return null;
  if(q.length>200)throw new Error("Invalid entity search");
  return q;
}

function toOption(
  id: number,
  label: string,
  code?: string | null,
  description?: string | null
): DmsLinkEntityOption {
  return {
    id,
    label,
    code: code ?? null,
    description: description ?? null,
  };
}

function logSearchError(scope: string, error: { message: string }) {
  logger.warn(`searchDmsLinkEntityOptions:${scope}`, { error: error.message });
}

async function searchEmployees(
  supabase: SupabaseClient,
  search: string | null,
  limit: number
): Promise<DmsLinkEntityOption[]> {
  let query = supabase
    .from("employees")
    .select("id, employee_code, full_name_en, known_name")
    .is("deleted_at", null)
    .order("full_name_en", { ascending: true })
    .order("id", { ascending: true }).limit(limit);

  if (search) {
    query = applySearchTerms(query,["employee_code","full_name_en","full_name_ar","known_name"],search);
  }

  const { data, error } = await query;
  if (error) {
    logSearchError("employees", error);
    throw new Error("Linked entity search is unavailable");
  }
  return (data ?? []).map((row) =>
    toOption(
      row.id as number,
      row.full_name_en
        ? `${row.full_name_en as string}${row.employee_code ? ` (${row.employee_code as string})` : ""}`
        : (row.employee_code as string) ?? `Employee #${row.id}`,
      row.employee_code as string | null,
      row.known_name as string | null
    )
  );
}

async function searchParties(
  supabase: SupabaseClient,
  search: string | null,
  limit: number
): Promise<DmsLinkEntityOption[]> {
  let query = supabase
    .from("parties")
    .select("id, party_code, display_name, legal_name_en, trade_name_en")
    .eq("is_active", true)
    .order("display_name", { ascending: true })
    .order("id", { ascending: true }).limit(limit);

  if (search) {
    query = applySearchTerms(query,["display_name","party_code","legal_name_en","trade_name_en"],search);
  }

  const { data, error } = await query;
  if (error) {
    logSearchError("parties", error);
    throw new Error("Linked entity search is unavailable");
  }
  return (data ?? []).map((row) =>
    toOption(
      row.id as number,
      (row.display_name as string) ||
        (row.legal_name_en as string) ||
        (row.trade_name_en as string) ||
        `Party #${row.id}`,
      row.party_code as string | null
    )
  );
}

async function searchCompanies(
  supabase: SupabaseClient,
  search: string | null,
  limit: number
): Promise<DmsLinkEntityOption[]> {
  let query = supabase
    .from("owner_companies")
    .select("id, trade_name, legal_name_en, company_code")
    .order("trade_name", { ascending: true })
    .order("id", { ascending: true }).limit(limit);

  if (search) {
    query = applySearchTerms(query,["trade_name","legal_name_en","company_code"],search);
  }

  const { data, error } = await query;
  if (error) {
    logSearchError("employees", error);
    throw new Error("Linked entity search is unavailable");
  }
  return (data ?? []).map((row) =>
    toOption(
      row.id as number,
      (row.trade_name as string) || (row.legal_name_en as string) || `Company #${row.id}`,
      row.company_code as string | null
    )
  );
}

async function searchBranches(
  supabase: SupabaseClient,
  search: string | null,
  limit: number
): Promise<DmsLinkEntityOption[]> {
  let query = supabase
    .from("branches")
    .select("id, branch_name_en, branch_code")
    .order("branch_name_en", { ascending: true })
    .order("id", { ascending: true }).limit(limit);

  if (search) {
    query = applySearchTerms(query,["branch_name_en","branch_code"],search);
  }

  const { data, error } = await query;
  if (error) {
    logSearchError("employees", error);
    throw new Error("Linked entity search is unavailable");
  }
  return (data ?? []).map((row) =>
    toOption(
      row.id as number,
      (row.branch_name_en as string) || `Branch #${row.id}`,
      row.branch_code as string | null
    )
  );
}

async function searchBanks(
  supabase: SupabaseClient,
  search: string | null,
  limit: number
): Promise<DmsLinkEntityOption[]> {
  let query = supabase
    .from("banks")
    .select("id, bank_name_en, bank_code")
    .eq("is_active", true)
    .order("bank_name_en", { ascending: true })
    .order("id", { ascending: true }).limit(limit);

  if (search) {
    query = applySearchTerms(query,["bank_name_en","bank_code"],search);
  }

  const { data, error } = await query;
  if (error) {
    logSearchError("employees", error);
    throw new Error("Linked entity search is unavailable");
  }
  return (data ?? []).map((row) =>
    toOption(
      row.id as number,
      (row.bank_name_en as string) || `Bank #${row.id}`,
      row.bank_code as string | null
    )
  );
}

async function searchSites(
  supabase: SupabaseClient,
  search: string | null,
  limit: number
): Promise<DmsLinkEntityOption[]> {
  let query = supabase
    .from("work_sites")
    .select("id, site_name, site_code")
    .is("deleted_at", null)
    .order("site_name", { ascending: true })
    .order("id", { ascending: true }).limit(limit);

  if (search) {
    query = applySearchTerms(query,["site_name","site_code"],search);
  }

  const { data, error } = await query;
  if (error) {
    logSearchError("employees", error);
    throw new Error("Linked entity search is unavailable");
  }
  return (data ?? []).map((row) =>
    toOption(
      row.id as number,
      (row.site_name as string) || `Site #${row.id}`,
      row.site_code as string | null
    )
  );
}

async function searchFleetAssets(
  supabase: SupabaseClient,
  search: string | null,
  limit: number
): Promise<DmsLinkEntityOption[]> {
  const { data, error } = await supabase.rpc("t05_search_fleet_assets", {
    p_query: search,
    p_limit: limit,
    p_link_picker: true,
  });
  if (error) {
    logSearchError("fleet", error);
    throw new Error("Linked entity search is unavailable");
  }
  return (data ?? []).map((asset: { id: number; name: string; asset_no: string; plate: string | null }) =>
    toOption(asset.id, asset.name, asset.asset_no, asset.plate)
  );
}

async function searchPartyLicenses(
  supabase: SupabaseClient,
  search: string | null,
  limit: number
): Promise<DmsLinkEntityOption[]> {
  let query = supabase
    .from("party_licenses")
    .select("id, license_number, license_code, party:parties!party_licenses_party_id_fkey(display_name)")
    .is("archived_at", null)
    .order("license_number", { ascending: true })
    .order("id", { ascending: true }).limit(limit);

  if (search) {
    query = applySearchTerms(query,["license_number","license_code"],search);
  }

  const { data, error } = await query;
  if (error) {
    logSearchError("party_licenses", error);
    throw new Error("Linked entity search is unavailable");
  }
  return (data ?? []).map((row) => {
    const party = Array.isArray(row.party) ? row.party[0] : row.party;
    const partyName = party?.display_name as string | undefined;
    return toOption(
      row.id as number,
      row.license_number
        ? `${row.license_number as string}${partyName ? ` · ${partyName}` : ""}`
        : (row.license_code as string) || `License #${row.id}`,
      row.license_code as string | null,
      partyName ?? null
    );
  });
}

async function searchPartyTaxRegistrations(
  supabase: SupabaseClient,
  search: string | null,
  limit: number
): Promise<DmsLinkEntityOption[]> {
  let query = supabase
    .from("party_tax_registrations")
    .select("id, tax_registration_number, party:parties(display_name)")
    .is("archived_at", null)
    .order("tax_registration_number", { ascending: true })
    .order("id", { ascending: true }).limit(limit);

  if (search) {
    query = applySearchTerms(query, ["tax_registration_number"], search);
  }

  const { data, error } = await query;
  if (error) {
    logSearchError("party_tax_registrations", error);
    throw new Error("Linked entity search is unavailable");
  }
  return (data ?? []).map((row) => {
    const party = Array.isArray(row.party) ? row.party[0] : row.party;
    const partyName = party?.display_name as string | undefined;
    return toOption(
      row.id as number,
      row.tax_registration_number
        ? `TRN ${row.tax_registration_number as string}${partyName ? ` · ${partyName}` : ""}`
        : `Tax registration #${row.id}`,
      row.tax_registration_number as string | null,
      partyName ?? null
    );
  });
}

async function searchEmployeeDependents(
  supabase: SupabaseClient,
  search: string | null,
  limit: number
): Promise<DmsLinkEntityOption[]> {
  let query = supabase
    .from("employee_dependents")
    .select("id, dependent_name_en, employee:employees(full_name_en, employee_code)")
    .is("deleted_at", null)
    .order("dependent_name_en", { ascending: true })
    .order("id", { ascending: true }).limit(limit);

  if (search) {
    query = applySearchTerms(query,["dependent_name_en"],search);
  }

  const { data, error } = await query;
  if (error) {
    logSearchError("employees", error);
    throw new Error("Linked entity search is unavailable");
  }
  return (data ?? []).map((row) => {
    const emp = Array.isArray(row.employee) ? row.employee[0] : row.employee;
    return toOption(
      row.id as number,
      (row.dependent_name_en as string) || `Dependent #${row.id}`,
      emp?.employee_code as string | null,
      emp?.full_name_en as string | null
    );
  });
}

async function searchEmployeeIdentityDocuments(
  supabase: SupabaseClient,
  search: string | null,
  limit: number
): Promise<DmsLinkEntityOption[]> {
  let query = supabase
    .from("employee_identity_documents")
    .select(
      "id, document_number, document_type:hr_identity_document_types(name_en), employee:employees(full_name_en, employee_code)"
    )
    .order("document_number", { ascending: true })
    .order("id", { ascending: true }).limit(limit);

  if (search) {
    query = applySearchTerms(query,["document_number"],search);
  }

  const { data, error } = await query;
  if (error) {
    logSearchError("employees", error);
    throw new Error("Linked entity search is unavailable");
  }
  return (data ?? []).map((row) => {
    const emp = Array.isArray(row.employee) ? row.employee[0] : row.employee;
    const docType = Array.isArray(row.document_type) ? row.document_type[0] : row.document_type;
    return toOption(
      row.id as number,
      docType?.name_en && row.document_number
        ? `${docType.name_en as string} — ${row.document_number as string}`
        : (row.document_number as string) || `Identity doc #${row.id}`,
      emp?.employee_code as string | null,
      emp?.full_name_en as string | null
    );
  });
}

const complianceTargets = {
  employee_medical_insurance: { table: "employee_medical_insurances", number: "policy_number" },
  employee_access_card: { table: "employee_access_cards", number: "card_number" },
  employee_medical_record: { table: "employee_medical_records", number: "report_number" },
} as const;

async function searchComplianceRecords(
  supabase: SupabaseClient,
  entityType: keyof typeof complianceTargets,
  search: string | null,
  limit: number,
): Promise<DmsLinkEntityOption[]> {
  // A compliance link stores the child ID. Its employee is only a search/display relation.
  const { table, number } = complianceTargets[entityType];
  let query = supabase.from(table)
    .select(`id, reference:${number}, employee:employees(full_name_en, employee_code)${search ? ", search_employee:employees()" : ""}`)
    .is("deleted_at", null)
    .order(number, { ascending: true })
    .order("id", { ascending: true }).limit(limit);
  if (search) {
    const terms = search.split(/\s+/);
    if (terms.length > 40) throw Error("Invalid search text or fields");
    for (const term of terms) {
      const pattern = literalContains(term);
      query = query.or(
        ["employee_code", "full_name_en", "full_name_ar", "known_name"].map(field => `${field}.ilike.${pattern}`).join(","),
        { referencedTable: "search_employee" },
      );
    }
    const byNumber = terms.map(term => `${number}.ilike.${literalContains(term)}`).join(",");
    query = query.or(`and(${byNumber}),search_employee.not.is.null`);
  }
  const { data, error } = await query;
  if (error) {
    logSearchError(table, error);
    throw new Error("Linked entity search is unavailable");
  }
  type Employee = { employee_code: string | null; full_name_en: string | null };
  type RecordRow = { id: number; reference: string | null; employee: Employee | Employee[] | null };
  return ((data ?? []) as unknown as RecordRow[]).map(row => {
    const employee = Array.isArray(row.employee) ? row.employee[0] : row.employee;
    return toOption(row.id, row.reference || `${getDmsEntityTypeLabel(entityType)} #${row.id}`,
      employee?.employee_code, employee?.full_name_en);
  });
}

export async function searchDmsLinkEntityOptionsForType(
  supabase: SupabaseClient,
  entityType: string,
  search?: string,
  limit = DEFAULT_LIMIT
): Promise<DmsLinkEntityOption[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error("Invalid entity search limit");
  if (!(Object.values(DMS_ENTITY_TYPES) as string[]).includes(entityType)) throw new Error("Unsupported linked entity type");
  const q = sanitizeSearch(search);

  switch (entityType) {
    case "party":
      return searchParties(supabase, q, limit);
    case "party_license":
      return searchPartyLicenses(supabase, q, limit);
    case "party_tax_registration":
      return searchPartyTaxRegistrations(supabase, q, limit);
    case "company":
      return searchCompanies(supabase, q, limit);
    case "branch":
      return searchBranches(supabase, q, limit);
    case "bank":
      return searchBanks(supabase, q, limit);
    case "site":
      return searchSites(supabase, q, limit);
    case "vehicle":
    case "equipment":
      throw new Error("Select Fleet Asset to link to the canonical register.");
    case "fleet_asset":
      return searchFleetAssets(supabase, q, limit);
    case "employee_dependent":
      return searchEmployeeDependents(supabase, q, limit);
    case "employee_identity_document":
      return searchEmployeeIdentityDocuments(supabase, q, limit);
    case "employee_medical_insurance":
    case "employee_access_card":
    case "employee_medical_record":
      return searchComplianceRecords(supabase, entityType, q, limit);
    default:
      if (entityType.startsWith("employee")) {
        return searchEmployees(supabase, q, limit);
      }
      return [];
  }
}

export function getDmsLinkEntitySearchPlaceholder(entityType: string): string {
  const label = getDmsEntityTypeLabel(entityType);
  return `Search ${label.toLowerCase()} by name or code...`;
}
