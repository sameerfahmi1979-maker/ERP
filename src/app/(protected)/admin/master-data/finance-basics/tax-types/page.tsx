import {randomUUID} from 'node:crypto';
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { getAuthContext, type AuthContext } from "@/lib/rbac/check";
import {canReadFinanceReferences} from '@/lib/master-data/finance-reference-contract';
import { getTaxTypes } from "@/features/master-data/finance-basics/actions";
import { LoadError } from "@/components/erp/load-error";
import { ERPPageHeader } from "@/components/erp/page-header";
import { TaxTypesTable } from "@/features/master-data/finance-basics/components/tax-types-table";

export const metadata = {
  title: "Tax Types | Finance Basics | Master Data | ERP",
  description: "Manage tax types including VAT rates, treatment codes, and applicability flags",
};

async function TaxTypesContent({ authContext }: { authContext: AuthContext }) {
  const result = await getTaxTypes();

  if (!result.success || !result.data) {
    return <LoadError title="Tax types" retryHref="/admin/master-data/finance-basics/tax-types" />;
  }

  return <TaxTypesTable taxTypes={result.data} authContext={authContext} readGeneration={randomUUID()} />;
}

export default async function TaxTypesPage() {
  const ctx = await getAuthContext();

  if (!canReadFinanceReferences(ctx)) {
    redirect("/access-denied");
  }

  return (
    <div className="p-6 space-y-4">
      <ERPPageHeader
        title="Tax Types"
        description="Manage tax types with rates, VAT treatment codes, and sales/purchase applicability"
        breadcrumbs={[
          { label: "Dashboard", href: "/dashboard" },
          { label: "Master Data", href: "/admin/master-data" },
          { label: "Finance Basics", href: "/admin/master-data/finance-basics/currencies" },
          { label: "Tax Types", href: "/admin/master-data/finance-basics/tax-types" },
        ]}
      />

      <Suspense
        fallback={
          <div role="status" className="flex items-center justify-center py-12">
            <span className="sr-only">Loading tax types</span>
            <div aria-hidden="true" className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
          </div>
        }
      >
        <TaxTypesContent authContext={ctx} />
      </Suspense>
    </div>
  );
}
