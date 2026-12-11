import {randomUUID} from 'node:crypto';
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { getAuthContext, type AuthContext } from "@/lib/rbac/check";
import {canReadFinanceReferences} from '@/lib/master-data/finance-reference-contract';
import { getBanks } from "@/features/master-data/finance-basics/actions";
import { LoadError } from "@/components/erp/load-error";
import { ERPPageHeader } from "@/components/erp/page-header";
import { BanksTable } from "@/features/master-data/finance-basics/components/banks-table";

export const metadata = {
  title: "Banks | Finance Basics | Master Data | ERP",
  description: "Manage bank master data including SWIFT codes, country, and contact information",
};

async function BanksContent({ authContext }: { authContext: AuthContext }) {
  const result = await getBanks();

  if (!result.success || !result.data) {
    return <LoadError title="Banks" retryHref="/admin/master-data/finance-basics/banks" />;
  }

  return <BanksTable banks={result.data} authContext={authContext} readGeneration={randomUUID()} />;
}

export default async function BanksPage() {
  const ctx = await getAuthContext();

  if (!canReadFinanceReferences(ctx)) {
    redirect("/access-denied");
  }

  return (
    <div className="p-6 space-y-4">
      <ERPPageHeader
        title="Banks"
        description="Manage bank institutions with SWIFT codes, country, type, and contact details"
        breadcrumbs={[
          { label: "Dashboard", href: "/dashboard" },
          { label: "Master Data", href: "/admin/master-data" },
          { label: "Finance Basics", href: "/admin/master-data/finance-basics/currencies" },
          { label: "Banks", href: "/admin/master-data/finance-basics/banks" },
        ]}
      />

      <Suspense
        fallback={
          <div role="status" className="flex items-center justify-center py-12">
            <span className="sr-only">Loading banks</span>
            <div aria-hidden="true" className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
          </div>
        }
      >
        <BanksContent authContext={ctx} />
      </Suspense>
    </div>
  );
}
