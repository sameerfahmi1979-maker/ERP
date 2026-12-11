'use client';

import type {
  DataQualityFindingsFilter,
  DataQualityPermissionState,
  DataQualitySummary,
} from '@/lib/ai/common/data-quality/types';
import { queryKeys } from '@/lib/query/query-keys';
import {
  getDataQualityFindingEvents,
  getDataQualityFindings,
} from '@/server/actions/ai/common/data-quality';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { DataQualityFilters } from './data-quality-filters';
import { DataQualityFindingDetailPanel } from './data-quality-finding-detail-panel';
import { DataQualityFindingsTable } from './data-quality-findings-table';
import { DataQualityPermissionEmpty } from './data-quality-permission-empty';
import { DataQualityScanCard } from './data-quality-scan-card';
import { DataQualitySummaryCards } from './data-quality-summary-cards';

interface Props {
  initialSummary: DataQualitySummary | null;
  permissions: DataQualityPermissionState;
  isEnabled: boolean | null;
}

export function AiDataQualityPageClient({ initialSummary, permissions, isEnabled }: Props) {
  const [filter, setFilter] = useState<DataQualityFindingsFilter>({
    statuses: ['open', 'reviewed'],
  });
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const router = useRouter();

  const findingsQuery = useQuery({
    queryKey: queryKeys.ai.dataQualityFindings(filter as Record<string, unknown>),
    queryFn: async () => {
      const { data, error } = await getDataQualityFindings(filter);
      if (error || !Array.isArray(data)) throw new Error('Findings unavailable');
      return data;
    },
    retry: false,
    enabled: permissions.canView,
  });
  const selectedFinding = findingsQuery.isSuccess
    ? findingsQuery.data.find(f => f.id === selectedId)
    : undefined;

  const eventsQuery = useQuery({
    queryKey: selectedFinding
      ? queryKeys.ai.dataQualityFindingEvents(selectedFinding.id)
      : ['noop'],
    queryFn: async () => {
      if (!selectedFinding) return [];
      const { data, error } = await getDataQualityFindingEvents(selectedFinding.id);
      if (error || !Array.isArray(data)) throw new Error('Finding history unavailable');
      return data;
    },
    retry: false,
    enabled: !!selectedFinding && permissions.canView,
  });

  function refreshFindings() {
    setSelectedId(null);
    void findingsQuery.refetch();
    router.refresh();
  }

  if (!permissions.canView) {
    return <DataQualityPermissionEmpty />;
  }

  return (
    <div className="space-y-6 p-6">
      {/* Header */}
      <div className="flex items-start justify-between">
        <div>
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-primary" />
            <h1 className="text-xl font-semibold">AI Data Quality Monitor</h1>
            <span className="rounded-full border border-slate-200 dark:border-slate-700 px-2 py-0.5 text-xs text-muted-foreground">
              Read-Only
            </span>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Deterministic data quality findings for existing ERP scope. No source records are modified.
          </p>
        </div>

        {!isEnabled && (
          <div className="flex items-center gap-1.5 rounded-full border border-yellow-200 dark:border-yellow-800 bg-yellow-50 dark:bg-yellow-950/20 px-3 py-1 text-xs text-yellow-700 dark:text-yellow-400">
            <AlertTriangle className="h-3.5 w-3.5" />
            {isEnabled === null ? 'Scan availability could not be verified. Reload to retry.' : 'Scanning is disabled.'}
          </div>
        )}
      </div>

      {/* Summary */}
      {initialSummary && <DataQualitySummaryCards summary={initialSummary} />}

      {/* Scan */}
      {permissions.canScan && (
        <DataQualityScanCard canScan={isEnabled === true} onScanComplete={refreshFindings} />
      )}

      {/* Filters */}
      <DataQualityFilters
        filter={filter}
        onChange={(f) => {
          setFilter(f);
          setSelectedId(null);
        }}
      />

      {/* Content: Table + Detail Panel */}
      <div className={selectedFinding ? 'grid grid-cols-1 gap-4 lg:grid-cols-2' : ''}>
        <div>
          {findingsQuery.isError ? (
            <div role="alert" className="space-y-2 text-sm">
              <p>Findings could not be loaded. Check your access and try again.</p>
              <Button variant="outline" disabled={findingsQuery.isFetching} onClick={() => void findingsQuery.refetch()}>Retry findings</Button>
            </div>
          ) : findingsQuery.isSuccess ? (
            <DataQualityFindingsTable
              findings={findingsQuery.data}
              selectedId={selectedFinding?.id}
              onSelect={(f) => setSelectedId(f.id)}
            />
          ) : (
            <p role="status" className="mt-2 text-xs text-muted-foreground">Loading findings…</p>
          )}
        </div>

        {selectedFinding && (
          <div className="space-y-2">
            {eventsQuery.isError && <div role="alert" className="space-y-2 text-sm">
              <p>Finding history could not be loaded.</p>
              <Button variant="outline" disabled={eventsQuery.isFetching} onClick={() => void eventsQuery.refetch()}>Retry history</Button>
            </div>}
            <DataQualityFindingDetailPanel
              key={selectedFinding.id}
              finding={selectedFinding}
              events={eventsQuery.isSuccess ? eventsQuery.data : undefined}
              canReview={permissions.canReview}
              onClose={() => setSelectedId(null)}
              onStatusChange={refreshFindings}
            />
          </div>
        )}
      </div>
    </div>
  );
}
