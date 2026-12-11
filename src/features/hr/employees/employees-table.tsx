"use client";

import { WorklistColgroup, WorklistFitControl, WorklistScrollRegion } from "@/components/erp/table/worklist-fit-control";
import { HrIconButton } from "@/features/hr/employees/hr-icon-button";
import { readHasFailed } from "@/components/erp/query-read-boundary";
import {EMPLOYEE_QUALITY_FILTERS,type EmployeeQualityFilter}from '@/lib/hr/employee-foundation';

import { useCallback, useEffect, useMemo, useState} from "react";
import { useQuery } from "@tanstack/react-query";
import { useWorkspace } from "@/hooks/use-workspace";
import { useWorkspaceTableState } from "@/hooks/use-workspace-table-state";
import type { AuthContext } from "@/lib/rbac/check";
import { hasPermission } from "@/lib/rbac/scope";
import type { EmployeeRegisterRow } from "@/server/reads/employees";
import {EmployeeArchiveDialog, type ArchiveRecordRead} from './employee-archive-dialog';
import {EmployeeRecoveryInbox}from './employee-recovery-inbox';
import {hrReadIdentity} from '@/lib/reads/hr-read-identity';
import { useServerPage, type ServerPageSeed } from "@/hooks/use-server-page";
import { readJson, retryAuthorizedRead } from "@/lib/reads/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ERPComboboxOption } from "@/components/erp/combobox";
import { SortColHeader } from "@/components/erp/table/sort-col-header";
import { TablePagination } from "@/components/erp/table/table-pagination";
import { ConfiguredRow, EditColumns, EditFilters, useListColumns, type FilterValues, type ListColumn } from "@/components/erp/table/list-controls";
import { useEmployeeFilterChoices } from "@/hooks/lookups/use-employee-filter-choices";

import {
  EmployeeStatusBadge,
  EMPLOYEE_STATUS_FILTER_VALUES,
} from "./employee-status-badge";
import { toast } from "sonner";
import {
  Plus,
  Search,
  ExternalLink,
  Edit,
  Archive,
  Users,
  RefreshCw,
  Loader2,
  FileStack,
} from "lucide-react";
import { HrDocumentEmployeeCreateWizard } from "./document-create/hr-document-employee-create-wizard";
import { canStartDocumentEmployee } from "@/lib/hr/numbered-document-employee-contract";
import type { SortDir } from "@/hooks/use-sort-paginate";
import { useRealtimeSync } from "@/hooks/realtime/use-realtime-sync";
import { usePersistentUiState } from "@/hooks/use-persistent-ui-state";

type EmpColKey =
  | "code"
  | "name"
  | "nationality"
  | "department"
  | "designation"
  | "status"
  | "company";

const DEFAULT_EMP_COL_WIDTHS: Record<EmpColKey, number> = {
  code: 120,
  name: 220,
  nationality: 120,
  department: 140,
  designation: 140,
  status: 100,
  company: 100,
};

const EMP_COLUMNS: ListColumn[] = Object.entries(DEFAULT_EMP_COL_WIDTHS).map(([id, width]) => ({ id, width, label: ({code:"Employee code",name:"Full name",nationality:"Nationality",department:"Department",designation:"Designation",status:"Status",company:"Company"} as Record<string,string>)[id], visible: id !== "nationality", required: id === "code" || id === "name" }));

type EmployeeFilters = {
  quality: EmployeeQualityFilter | null;
  status: string | null;
  companyId: number | null;
  departmentId: number | null;
  designationId: number | null;
  nationalityId: number | null;
};

type ChoiceFilter = keyof Pick<EmployeeFilters, "companyId" | "departmentId" | "designationId" | "nationalityId">;


type Props = {
  initialRows: EmployeeRegisterRow[];
  initialTotal: number;
  initialUpdatedAt: number;
  initialReadIdentity: ServerPageSeed<EmployeeRegisterRow>["identity"];
  initialStatus?: string;
  authContext: AuthContext;
  documentWizardEnabled?: boolean;
};

function parseFilters(raw: Record<string, unknown>): EmployeeFilters {
  return {
    quality:EMPLOYEE_QUALITY_FILTERS.some(option=>option.value===raw.quality)?raw.quality as EmployeeQualityFilter:null,
    status: typeof raw.status === "string" ? raw.status : null,
    companyId: typeof raw.companyId === "number" ? raw.companyId : null,
    departmentId: typeof raw.departmentId === "number" ? raw.departmentId : null,
    designationId: typeof raw.designationId === "number" ? raw.designationId : null,
    nationalityId: typeof raw.nationalityId === "number" ? raw.nationalityId : null,
  };
}

function statusFilterLabel(s: string): string {
  return s.replace(/_/g, " ").replace(/\b\w/g, (l) => l.toUpperCase());
}

export function EmployeesTable({ initialRows, initialTotal, initialUpdatedAt, initialReadIdentity, initialStatus, authContext, documentWizardEnabled = false }: Props) {
  const { openTab } = useWorkspace();

  const {
    search,
    setSearch,
    filters: rawFilters,
    setFilters,
    pagination,
    setPagination,
  } = useWorkspaceTableState({
    key: "employees-table",
    scope: "route",
    identifier: initialStatus?`/admin/hr/employees?status=${encodeURIComponent(initialStatus)}`:"/admin/hr/employees",
    initialFilters: initialStatus?{status:initialStatus}:{},
    initialPagination: { pageIndex: 0, pageSize: 25 },
    initialColumnVisibility: { nationality: false },
  });

  const filters = useMemo(
    () => parseFilters(rawFilters),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      rawFilters.status,
      rawFilters.quality,
      rawFilters.companyId,
      rawFilters.departmentId,
      rawFilters.designationId,
      rawFilters.nationalityId,
    ]
  );

  const [archiveTarget, setArchiveTarget] = useState<EmployeeRegisterRow | null>(null);
  const archivePrincipal=hrReadIdentity(authContext);
  const [archiveIdentity,setArchiveIdentity]=useState(archivePrincipal);
  if(archiveIdentity!==archivePrincipal){setArchiveIdentity(archivePrincipal);setArchiveTarget(null);}
  const [wizardOpen, setWizardOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [sortKey, setSortKey] = usePersistentUiState<string | null>("employees:sort-key", "employee_code");
  const [sortDir, setSortDir] = usePersistentUiState<SortDir>("employees:sort-direction", "asc");

  const page = pagination.pageIndex + 1;
  const pageSize = pagination.pageSize;

  const canCreate = hasPermission(authContext, "hr.employees.create");

  const columnState = useListColumns("hr-employees", EMP_COLUMNS, "hr-employees", { trailingWidth: 104 });
  const showNationality = true; // ConfiguredRow owns visibility and ordering.
  const { viewport } = columnState;
  const colWidths = Object.fromEntries(viewport.columns.map(column => [column.id, column.width])) as Record<EmpColKey, number>;

  const companyRead = useEmployeeFilterChoices("companies", {selectedId:filters.companyId??undefined});
  const countryRead = useEmployeeFilterChoices("countries", {selectedId:filters.nationalityId??undefined});
  // Lookup capabilities are separate from employee access. Do not request a
  // forbidden master-data list and then disable an otherwise permitted grid.
  const canFilterDepartments = hasPermission(authContext, "common_md.view") || hasPermission(authContext, "common_md.departments.view");
  const canFilterDesignations = hasPermission(authContext, "common_md.view") || hasPermission(authContext, "common_md.designations.view");

  const uiRead1 = useQuery({
    queryKey: ["read", "employee-filter-departments", filters.companyId, filters.departmentId],
    enabled: canFilterDepartments,
    retry: retryAuthorizedRead,
    queryFn: async ({signal}) => {
      const result=await readJson<{success:true;data:ERPComboboxOption[]}>("employee-filter-departments",{owner_company_id:filters.companyId??undefined,selectedId:filters.departmentId??undefined},signal);
      return result.data;
    },
    staleTime: 60_000,
  });
  const uiRead2 = useQuery({
    queryKey: ["read", "employee-filter-designations", filters.companyId, filters.departmentId, filters.designationId],
    enabled: canFilterDesignations,
    retry: retryAuthorizedRead,
    queryFn: async ({signal}) => {
      const result=await readJson<{success:true;data:ERPComboboxOption[]}>("employee-filter-designations",{owner_company_id:filters.companyId??undefined,department_id:filters.departmentId??undefined,selectedId:filters.designationId??undefined},signal);
      return result.data;
    },
    staleTime: 60_000,
  });
  const filterChoices: Array<{
    id: ChoiceFilter;
    label: string;
    options: ERPComboboxOption[];
    query: Parameters<typeof readHasFailed>[0] & { isPending: boolean; isFetching: boolean };
  }> = [
    { id: "companyId", label: "Company", options: companyRead.options, query: companyRead },
    ...(canFilterDepartments ? [{ id: "departmentId" as const, label: "Department", options: uiRead1.data ?? [], query: uiRead1 }] : []),
    ...(canFilterDesignations ? [{ id: "designationId" as const, label: "Designation", options: uiRead2.data ?? [], query: uiRead2 }] : []),
    { id: "nationalityId", label: "Nationality", options: countryRead.options, query: countryRead },
  ];
  const lookupFields = filterChoices.map(choice => {
    const failed = readHasFailed(choice.query);
    return { ...choice, failed, blocked: failed || choice.query.isPending || choice.query.isFetching };
  });
  const failedLookups = lookupFields.filter(field => field.failed);
  const lookupFeedback = failedLookups.length > 0 && <div className="space-y-2">
    {failedLookups.map(({ id, label, query }) => <div key={id} className="flex flex-wrap items-center gap-2 text-sm">
      <p role="alert">{label} choices could not be loaded.</p>
      <Button type="button" variant="outline" size="sm" disabled={query.isFetching}
        onClick={() => { void query.refetch(); }}>Retry {label} choices</Button>
    </div>)}
  </div>;

  const statusOptions: ERPComboboxOption[] = useMemo(
    () => EMPLOYEE_STATUS_FILTER_VALUES.map((s) => ({ value: s, label: statusFilterLabel(s) })),
    []
  );

  const seed = useMemo<ServerPageSeed<EmployeeRegisterRow>>(() => ({identity:initialReadIdentity,params:{page:1,pageSize:25,sortKey:"employee_code",sortDir:"asc",...(initialStatus?{employeeStatus:initialStatus}:{})},data:{rows:initialRows,totalCount:initialTotal,page:1,pageSize:25},updatedAt:initialUpdatedAt}),[initialRows,initialTotal,initialUpdatedAt,initialReadIdentity,initialStatus]);
  const uiReadEmployees=useServerPage<EmployeeRegisterRow>({resource:"employees",params:{page,pageSize,search:search.trim()||undefined,quality:filters.quality??undefined,employeeStatus:filters.status??undefined,ownerCompanyId:filters.companyId??undefined,departmentId:filters.departmentId??undefined,designationId:filters.designationId??undefined,nationalityId:filters.nationalityId??undefined,sortKey:sortKey??"employee_code",sortDir},seed});
  const rows=uiReadEmployees.data?.rows??[];
  const totalCount=uiReadEmployees.data?.totalCount??0;
  const fetching=uiReadEmployees.isBusy;
  const pageFailed = uiReadEmployees.isError;
  const fetchEmployees = () => { void uiReadEmployees.refetch().catch(() => { /* The read owner may have retired. */ }); };

  let archiveRecordRead: ArchiveRecordRead = { status: "changed" };
  if (fetching) archiveRecordRead = { status: "checking" };
  else if (!uiReadEmployees.canUseData) archiveRecordRead = { status: "unavailable", retry: fetchEmployees };
  else if (archiveTarget && rows.some(row => row.id === archiveTarget.id &&
    row.workspace_revision === archiveTarget.workspace_revision && row.actions?.archive === true)) {
    archiveRecordRead = { status: "current" };
  }

  // ERP REALTIME.1C — live employee list sync (Pattern C hybrid).
  // When another user creates/updates/archives an employee, re-fetch with
  // current page/search/filter state so this list updates automatically.
  useRealtimeSync({
    table: "employees",
    event: "*",
    debounceMs: 500,
    onEvent: () => {
      fetchEmployees();
    },
  });

  const setFilter = useCallback(
    (patch: Partial<EmployeeFilters>) => {
      setFilters((prev) => {
        const current = parseFilters(prev);
        const next = { ...current, ...patch };
        if (patch.companyId !== undefined && patch.companyId !== current.companyId) {
          next.departmentId = null;
          next.designationId = null;
        }
        if (patch.departmentId !== undefined && patch.departmentId !== current.departmentId) {
          next.designationId = null;
        }
        return next as Record<string, unknown>;
      });
      setPagination((prev) => ({ ...prev, pageIndex: 0 }));
    },
    [setFilters, setPagination]
  );

  const applyFilters = (values: FilterValues) => {
    const patch: Partial<EmployeeFilters> = {
      quality: EMPLOYEE_QUALITY_FILTERS.some(option => option.value === values.quality) ? values.quality as EmployeeQualityFilter : null,
      status: values.status || null,
    };
    for (const { id, blocked, options } of lookupFields) {
      const value = values[id];
      // An open filter dialog keeps its draft during failures. A blocked field
      // cannot apply a stale choice or be cleared by another field's Apply.
      if (filtersOpen && (blocked || (value && value !== String(filters[id]) && !options.some(option => String(option.value) === value)))) continue;
      patch[id] = value ? Number(value) : null;
    }
    setFilter(patch);
  };

  const toggleSort = (field: string) => {
    setPagination(prev=>({...prev,pageIndex:0}));
    if (sortKey === field) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(field);
      setSortDir("asc");
    }
  };

  const sortedRows=rows;

  const activeFilterCount = Object.values(filters).filter(value => value != null).length;

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  useEffect(()=>{
    if(!uiReadEmployees.isBusy&&!uiReadEmployees.isError&&uiReadEmployees.data&&page>totalPages)
      setPagination(prev=>({...prev,pageIndex:totalPages-1}));
  },[page,totalPages,uiReadEmployees.isBusy,uiReadEmployees.isError,uiReadEmployees.data,setPagination]);

  const openAdd = () => {
    openTab({
      route: "/admin/hr/employees/record/new",
      title: "New Employee",
      tabKind: "record",
      entityType: "employee",
      formMode: "add",
      closable: true,
    });
  };

  const openView = (emp: EmployeeRegisterRow) => {
    openTab({
      route: `/admin/hr/employees/record/${emp.id}?mode=view`,
      title: `${emp.employee_code} — ${emp.full_name_en}`,
      subtitle: emp.employee_code,
      tabKind: "record",
      entityType: "employee",
      entityId: emp.id,
      formMode: "view",
      closable: true,
    });
  };

  const openEdit = (emp: EmployeeRegisterRow) => {
    openTab({
      route: `/admin/hr/employees/record/${emp.id}?mode=edit`,
      title: `${emp.employee_code} — ${emp.full_name_en}`,
      subtitle: emp.employee_code,
      tabKind: "record",
      entityType: "employee",
      entityId: emp.id,
      formMode: "edit",
      closable: true,
    });
  };

  const colSpan = columnState.visible.length + 1;

  return (
    <div className="space-y-4">
      <EmployeeRecoveryInbox authContext={authContext}/>
      {/* Row 1: Search + actions */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
          <Input
            aria-label="Search employees"
            placeholder="Search by code, name, mobile..."
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPagination((prev) => ({ ...prev, pageIndex: 0 }));
            }}
            className="pl-8 h-8 text-sm"
          />
        </div>

        <div className="ml-0 flex w-full min-w-0 flex-wrap items-center gap-2 md:ml-auto md:w-auto md:flex-nowrap">
          <EditColumns columns={columnState.columns} defaults={EMP_COLUMNS} onApply={columnState.setColumns} />
          <WorklistFitControl viewport={viewport} />

          <HrIconButton aria-label="Refresh"
            variant="outline"
            size="sm"
            onClick={fetchEmployees}
            disabled={fetching}
            title="Refresh"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${fetching ? "animate-spin" : ""}`} />
          </HrIconButton>

          {canCreate && (
            <>
              {documentWizardEnabled && canStartDocumentEmployee(authContext) && (
                <Button aria-label="Create employee from existing DMS documents"
                  variant="outline"
                  size="sm"
                  onClick={() => setWizardOpen(true)}
                  className="gap-1.5"
                  title="Create employee from existing DMS documents"
                >
                  <FileStack className="h-3.5 w-3.5" />
                  Add from Documents
                </Button>
              )}
              <Button size="sm" onClick={openAdd} className="gap-1.5">
                <Plus className="h-3.5 w-3.5" />
                Add Employee
              </Button>
            </>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <EditFilters scopeLabel="Search and filters query all permitted employees. Apply a changed company before choosing its department, and a changed department before its designation."
          onOpenChange={setFiltersOpen}
          definitions={[
            {id:"quality",label:"Data review",type:"select",options:[...EMPLOYEE_QUALITY_FILTERS]},
            {id:"status",label:"Status",type:"select",options:statusOptions.map(o=>({value:String(o.value),label:o.label}))},
            ...lookupFields.map(({ id, label, blocked, failed, options }) => ({
              id, label, type: "select" as const, disabled: blocked,
              options: failed ? [] : options.map(option => ({ value: String(option.value), label: option.label })),
            })),
          ]}
          values={Object.fromEntries(Object.entries(filters).map(([key,value])=>[key,value == null ? "" : String(value)]))}
          onApply={applyFilters}>{filtersOpen && lookupFeedback}</EditFilters>
        <span className="text-xs text-muted-foreground">Search, filters and sorting apply to all permitted employees.</span>
        {(!canFilterDepartments || !canFilterDesignations) && <span className="text-xs text-muted-foreground">Some filters are unavailable with your current permissions.</span>}
      </div>
      {!filtersOpen && lookupFeedback}
      {pageFailed && <div className="flex flex-wrap items-center gap-2 text-sm">
        <p role="alert">Employee records could not be loaded.</p>
        <Button type="button" variant="outline" size="sm" disabled={fetching} onClick={fetchEmployees}>Retry employee list</Button>
      </div>}

      {/* Table */}
      <WorklistScrollRegion attach={viewport.attachViewport} aria-label="Scrollable employees" aria-busy={fetching} inert={fetching||pageFailed||undefined} className="rounded-md border border-border relative">
        {fetching && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/50">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        )}

        <table aria-label="Employees" className="w-full text-sm table-fixed" {...viewport.tableProps}>
          <WorklistColgroup viewport={viewport} />
          <thead>
            <ConfiguredRow columns={columnState.columns} className="border-b border-border bg-muted/30">
              <SortColHeader data-column="code"
                field="employee_code"
                sortKey={sortKey}
                sortDir={sortDir}
                onSort={toggleSort}
                className="px-3 py-2 text-muted-foreground font-medium"
                width={colWidths.code}
              >
                Employee Code
              </SortColHeader>
              <SortColHeader data-column="name"
                field="full_name_en"
                sortKey={sortKey}
                sortDir={sortDir}
                onSort={toggleSort}
                className="px-3 py-2 text-muted-foreground font-medium"
                width={colWidths.name}
              >
                Full Name
              </SortColHeader>
              {showNationality && (
                <SortColHeader data-column="nationality"
                  field="nationality"
                  sortKey={sortKey}
                  sortDir={sortDir}
                  onSort={toggleSort}
                  className="px-3 py-2 text-muted-foreground font-medium"
                  width={colWidths.nationality}
                >
                  Nationality
                </SortColHeader>
              )}
              <SortColHeader data-column="department"
                field="department"
                sortKey={sortKey}
                sortDir={sortDir}
                onSort={toggleSort}
                className="px-3 py-2 text-muted-foreground font-medium"
                width={colWidths.department}
              >
                Department
              </SortColHeader>
              <SortColHeader data-column="designation"
                field="designation"
                sortKey={sortKey}
                sortDir={sortDir}
                onSort={toggleSort}
                className="px-3 py-2 text-muted-foreground font-medium"
                width={colWidths.designation}
              >
                Designation
              </SortColHeader>
              <SortColHeader data-column="status"
                field="employee_status"
                sortKey={sortKey}
                sortDir={sortDir}
                onSort={toggleSort}
                className="px-3 py-2 text-muted-foreground font-medium"
                width={colWidths.status}
              >
                Status
              </SortColHeader>
              <SortColHeader data-column="company"
                field="company"
                sortKey={sortKey}
                sortDir={sortDir}
                onSort={toggleSort}
                className="px-3 py-2 text-muted-foreground font-medium"
                width={colWidths.company}
              >
                Company
              </SortColHeader>
              <th className="px-3 py-2 text-right font-medium">Actions</th>
            </ConfiguredRow>
          </thead>
          <tbody>
            {pageFailed && sortedRows.length === 0 ? null : sortedRows.length === 0 ? (
              <tr>
                <td colSpan={colSpan} className="text-center py-10 text-muted-foreground">
                  <div className="flex flex-col items-center gap-2">
                    <Users className="h-8 w-8 opacity-30" />
                    <p className="text-sm">
                      {fetching ? "Loading employees…" : search || activeFilterCount > 0
                        ? "No employees found matching your search or filters"
                        : "No employees found"}
                    </p>
                    {canCreate && !uiReadEmployees.isError && !fetching && !search && activeFilterCount === 0 && (
                      <Button size="sm" variant="outline" onClick={openAdd} className="mt-1 gap-1.5">
                        <Plus className="h-3.5 w-3.5" />
                        Add first employee
                      </Button>
                    )}
                  </div>
                </td>
              </tr>
            ) : (
              sortedRows.map((emp) => (
                <ConfiguredRow columns={columnState.columns}
                  key={emp.id}
                  className="border-b border-border hover:bg-muted/20 transition-colors"
                >
                  <td data-column="code" className="px-3 py-2 font-mono font-medium text-primary overflow-hidden">
                    <button
                      type="button"
                      onClick={() => openView(emp)}
                      className="hover:underline block max-w-full"
                    >
                      {emp.employee_code}
                    </button>
                  </td>
                  <td data-column="name" className="px-3 py-2 overflow-hidden">
                    <div className="min-w-0">
                      <span className="truncate block font-medium">{emp.full_name_en}</span>
                      {emp.full_name_ar && (
                        <span className="truncate block text-muted-foreground mt-0.5" dir="auto">
                          {emp.full_name_ar}
                        </span>
                      )}
                    </div>
                  </td>
                  {showNationality && (
                    <td data-column="nationality" className="px-3 py-2 text-muted-foreground truncate">
                      {emp.nationality?.name_en ?? "—"}
                    </td>
                  )}
                  <td data-column="department" className="px-3 py-2 text-muted-foreground truncate">
                    {emp.department?.department_name_en ?? "—"}
                  </td>
                  <td data-column="designation" className="px-3 py-2 text-muted-foreground truncate">
                    {emp.designation?.designation_name_en ?? "—"}
                  </td>
                  <td data-column="status" className="px-3 py-2">
                    <EmployeeStatusBadge status={emp.employee_status} />
                  </td>
                  <td data-column="company" className="px-3 py-2 text-muted-foreground truncate">
                    {emp.owner_company?.company_code ?? "—"}
                  </td>
                  <td data-worklist-actions className="px-3 py-2">
                    <div className="flex items-center gap-1 justify-end">
                      <HrIconButton aria-label="View"
                        size="icon"
                        variant="ghost"
                        className="h-11 w-11 sm:h-8 sm:w-8"
                        onClick={() => openView(emp)}
                        title="View"
                      >
                        <ExternalLink className="h-3 w-3" />
                      </HrIconButton>
                      {emp.actions?.edit === true && (
                        <HrIconButton aria-label="Edit"
                          size="icon"
                          variant="ghost"
                          className="h-11 w-11 sm:h-8 sm:w-8"
                          disabled={!uiReadEmployees.canUseData}
                          onClick={() => { if (uiReadEmployees.canUseData) openEdit(emp); }}
                          title="Edit"
                        >
                          <Edit className="h-3 w-3" />
                        </HrIconButton>
                      )}
                      {emp.actions?.archive === true && (
                        <HrIconButton aria-label="Archive"
                          size="icon"
                          variant="ghost"
                          className="h-11 w-11 sm:h-8 sm:w-8 text-destructive hover:text-destructive"
                          disabled={!uiReadEmployees.canUseData}
                          onClick={() => {
                            if (!uiReadEmployees.canUseData) return;
                            setArchiveIdentity(archivePrincipal);
                            setArchiveTarget(emp);
                          }}
                          title="Archive"
                        >
                          <Archive className="h-3 w-3" />
                        </HrIconButton>
                      )}
                    </div>
                  </td>
                </ConfiguredRow>
              ))
            )}
          </tbody>
        </table>

        <TablePagination
          page={page}
          totalPages={totalPages}
          onPage={(p) => setPagination((prev) => ({ ...prev, pageIndex: p - 1 }))}
          pageSize={pageSize}
          onPageSize={(s) => {
            setPagination({ pageIndex: 0, pageSize: s });
          }}
          total={totalCount}
        />
      </WorklistScrollRegion>

      <div role="status" className="text-xs text-muted-foreground">
        {pageFailed ? "Employee count unavailable" : fetching ? "Loading employee count…" : totalCount === 0
          ? "No results"
          : `Showing ${Math.min((page - 1) * pageSize + 1, totalCount)}–${Math.min(page * pageSize, totalCount)} of ${totalCount} employees`}
      </div>

      {archiveTarget&&archiveIdentity===archivePrincipal&&<EmployeeArchiveDialog key={`${archivePrincipal}:${archiveTarget.id}`} employee={archiveTarget} authContext={authContext} recordRead={archiveRecordRead} onClose={()=>setArchiveTarget(null)} onArchived={()=>{toast.success(`Employee ${archiveTarget.employee_code} archived`);setArchiveTarget(null);fetchEmployees();}}/>}

      <HrDocumentEmployeeCreateWizard
        open={wizardOpen}
        onOpenChange={setWizardOpen}
        authContext={authContext}
      />
    </div>
  );
}
