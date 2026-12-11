import { Suspense } from "react";
import { redirect } from "next/navigation";
import { getAuthContext, hasPermission,hasGlobalPermission, type AuthContext } from "@/lib/rbac/check";
import { getCurrencies } from "@/features/master-data/finance-basics/actions";
import { LoadError } from "@/components/erp/load-error";
import { ERPPageHeader } from "@/components/erp/page-header";
import { CurrenciesTable } from "@/features/master-data/finance-basics/components/currencies-table";

export const metadata = {
  title: "Currencies | Finance Basics | Master Data | ERP",
  description: "Manage currency master data including ISO codes, decimal places, and base currency",
};

async function CurrenciesContent({ authContext }: { authContext: AuthContext }) {
  const result = await getCurrencies();

  if (!result.success || !result.data) {
    return <LoadError title="Currencies" retryHref="/admin/master-data/finance-basics/currencies" />;
  }

  return <CurrenciesTable currencies={result.data} authContext={authContext} />;
}

export default async function CurrenciesPage() {
  const ctx = await getAuthContext();

  if (!hasPermission(ctx, "master_data.finance_basics.view")&&!hasGlobalPermission(ctx,"master_data.finance_basics.manage")&&!hasGlobalPermission(ctx,"master_data.lookups.lock")) {
    redirect("/access-denied");
  }

  return (
    <div className="p-6 space-y-4">
      <ERPPageHeader
        title="Currencies"
        description="Manage ISO 4217 currency codes, decimal places, and base currency configuration"
        breadcrumbs={[
          { label: "Dashboard", href: "/dashboard" },
          { label: "Master Data", href: "/admin/master-data" },
          { label: "Finance Basics", href: "/admin/master-data/finance-basics/currencies" },
          { label: "Currencies", href: "/admin/master-data/finance-basics/currencies" },
        ]}
      />

      <Suspense
        fallback={
          <div role="status" className="flex items-center justify-center py-12">
            <span className="sr-only">Loading currencies</span>
            <div aria-hidden="true" className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
          </div>
        }
      >
        <CurrenciesContent authContext={ctx} />
      </Suspense>
    </div>
  );
}
