import {randomUUID} from 'node:crypto';
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { getAuthContext, type AuthContext } from "@/lib/rbac/check";
import {canReadFinanceReferences} from '@/lib/master-data/finance-reference-contract';
import { getPaymentTerms } from "@/features/master-data/finance-basics/actions";
import { LoadError } from "@/components/erp/load-error";
import { ERPPageHeader } from "@/components/erp/page-header";
import { PaymentTermsTable } from "@/features/master-data/finance-basics/components/payment-terms-table";

export const metadata = {
  title: "Payment Terms | Finance Basics | Master Data | ERP",
  description: "Manage commercial payment terms including due days, advance and retention percentages",
};

async function PaymentTermsContent({ authContext }: { authContext: AuthContext }) {
  const result = await getPaymentTerms();

  if (!result.success || !result.data) {
    return <LoadError title="Payment terms" retryHref="/admin/master-data/finance-basics/payment-terms" />;
  }

  return <PaymentTermsTable paymentTerms={result.data} authContext={authContext} readGeneration={randomUUID()} />;
}

export default async function PaymentTermsPage() {
  const ctx = await getAuthContext();

  if (!canReadFinanceReferences(ctx)) {
    redirect("/access-denied");
  }

  return (
    <div className="p-6 space-y-4">
      <ERPPageHeader
        title="Payment Terms"
        description="Manage commercial payment terms with due days, advance and retention percentages"
        breadcrumbs={[
          { label: "Dashboard", href: "/dashboard" },
          { label: "Master Data", href: "/admin/master-data" },
          { label: "Finance Basics", href: "/admin/master-data/finance-basics/currencies" },
          { label: "Payment Terms", href: "/admin/master-data/finance-basics/payment-terms" },
        ]}
      />

      <Suspense
        fallback={
          <div role="status" className="flex items-center justify-center py-12">
            <span className="sr-only">Loading payment terms</span>
            <div aria-hidden="true" className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
          </div>
        }
      >
        <PaymentTermsContent authContext={ctx} />
      </Suspense>
    </div>
  );
}
