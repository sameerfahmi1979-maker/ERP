import Link from "next/link";
import { ERPPageHeader } from "@/components/erp/page-header";
import { canUseApplication, getAuthContext, isGlobalAdmin } from "@/lib/rbac/check";
import { canAccessRoute } from "@/lib/rbac/route-access-registry";

export default async function SettingsPage() {
  const ctx = await getAuthContext();
  const destinations = [
    { href: "/profile", title: "Your profile and password", description: "Review your account details and change your password." },
    { href: "/admin/settings/branding", title: "Application branding", description: "Review the application identity and brand assets." },
    { href: "/admin/settings/numbering", title: "Record numbering", description: "Review numbering rules for business records." },
    { href: "/admin/settings/email", title: "Email settings", description: "Review email delivery settings and send logs." },
    { href: "/admin/settings/ai", title: "AI settings", description: "Review AI providers, features and usage." },
  ].filter(item => canUseApplication(ctx) && canAccessRoute(item.href, ctx.permissionCodes, isGlobalAdmin(ctx), ctx.globalPermissionCodes));
  return (
    <div className="flex flex-col gap-6">
      <ERPPageHeader title="Settings" description="Account and application settings available to you." breadcrumbs={[{ label: "Settings" }]} />
      <ul className="grid gap-4 md:grid-cols-2">{destinations.map(item => <li key={item.href}>
        <Link href={item.href} className="block rounded-sm border bg-card p-5 hover:border-primary focus-visible:outline-2">
          <h2 className="font-semibold text-primary">{item.title}</h2><p className="mt-2 text-sm text-muted-foreground">{item.description}</p>
        </Link>
      </li>)}</ul>
    </div>
  );
}
