import { LoadError } from "@/components/erp/load-error";
import { notFound } from "next/navigation";
import { getAuthContext, hasPermission } from "@/lib/rbac/check";
import { getUserById, listUserRoleOptions } from "@/server/queries/users";
import { listUserScopeOptions } from "@/server/queries/user-scope-options";
import { canManageRecord, directoryActions } from "@/features/users/directory-actions";
import { UserWorkspaceForm } from "@/features/users/user-workspace-form";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

type Props = { params: Promise<{ id: string }>; searchParams: Promise<{ mode?: string }> };

export default async function UserRecordPage({ params, searchParams }: Props) {
  const { id } = await params;
  const { mode: modeParam } = await searchParams;

  const authContext = await getAuthContext();

  if (!hasPermission(authContext, "users.view")) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Access Denied</CardTitle>
          <CardDescription>You need the users.view permission.</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const userId = Number(id);
  if (!/^\d+$/.test(id) || !Number.isSafeInteger(userId) || userId < 1) notFound();

  const editing = modeParam === "edit";
  const retryHref = `/admin/users/record/${userId}${editing ? "?mode=edit" : ""}`;
  const [user, scopeOptions, roles] = await Promise.all([
    getUserById(userId, authContext).catch(() => undefined),
    listUserScopeOptions().catch(() => null),
    editing && hasPermission(authContext, "users.roles.assign") ? listUserRoleOptions(authContext).catch(() => null) : [],
  ]);

  if (user === undefined) return <LoadError title="User profile and role assignments" retryHref={retryHref} />;
  if (!user) notFound();
  const actions = directoryActions(authContext, user);
  const mode = editing && canManageRecord(actions) ? "edit" : "view";
  const missingChoices = (actions.assign && !roles) || ((actions.assign || actions.update) && !scopeOptions);
  if (mode === "edit" && missingChoices) {
    return <LoadError title="User role and scope choices" retryHref={retryHref} />;
  }

  const companies = scopeOptions?.companies ?? [];
  const branches = scopeOptions?.branches ?? [];

  return (
    <UserWorkspaceForm
      user={user}
      mode={mode}
      authContext={authContext}
      companies={companies}
      branches={branches}
      roles={roles ?? []}
    />
  );
}
