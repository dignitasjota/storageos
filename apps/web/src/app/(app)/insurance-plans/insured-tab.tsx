'use client';

import { type ColumnDef } from '@tanstack/react-table';
import { FileSpreadsheet } from 'lucide-react';
import Link from 'next/link';

import type { InsuredUnitDto } from '@storageos/shared';

import { SectionError } from '@/components/dashboard/section-state';
import { DataTable } from '@/components/data-table';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useHasPermission } from '@/lib/auth/hooks';
import { localDateString } from '@/lib/dates';
import { useHeaderFacilityId } from '@/lib/facilities/store';
import { formatDate, formatEur } from '@/lib/format';
import { useInsuredUnits } from '@/lib/insurance/hooks';

/** Unidades aseguradas hoy, con enlace a los dos informes de seguros. */
export function InsuredTab() {
  const facilityId = useHeaderFacilityId();
  const insured = useInsuredUnits(facilityId);
  const canReports = useHasPermission('reports:read');
  const canBilled = useHasPermission('invoices:read');
  const data = insured.data;

  const month = localDateString().slice(0, 7);
  const lastMonth = (() => {
    const [y, m] = month.split('-').map(Number) as [number, number];
    const d = new Date(Date.UTC(y, m - 2, 1));
    return d.toISOString().slice(0, 7);
  })();
  const facilityParam = facilityId ? `&facilityId=${encodeURIComponent(facilityId)}` : '';

  const columns: ColumnDef<InsuredUnitDto>[] = [
    {
      accessorKey: 'facilityName',
      header: 'Local',
      meta: { mobileHidden: !!facilityId },
    },
    {
      accessorKey: 'unitCode',
      header: 'Unidad',
      cell: ({ row }) => (
        <Link href={`/units/${row.original.unitId}`} className="font-medium hover:underline">
          {row.original.unitCode}
        </Link>
      ),
    },
    {
      accessorKey: 'customerName',
      header: 'Inquilino',
      cell: ({ row }) => (
        <Link href={`/customers/${row.original.customerId}`} className="hover:underline">
          {row.original.customerName}
        </Link>
      ),
    },
    {
      accessorKey: 'contractNumber',
      header: 'Contrato',
      cell: ({ row }) => (
        <Link href={`/contracts/${row.original.contractId}`} className="hover:underline">
          {row.original.contractNumber}
        </Link>
      ),
    },
    { accessorKey: 'planName', header: 'Plan' },
    {
      accessorKey: 'coverageAmount',
      header: 'Cobertura',
      cell: ({ row }) => formatEur(row.original.coverageAmount),
    },
    {
      accessorKey: 'monthlyPremium',
      header: 'Prima/mes',
      cell: ({ row }) => (
        <span className="tabular-nums">
          {formatEur(row.original.monthlyPremium)}
          <span className="block text-xs text-muted-foreground">
            {formatEur(row.original.monthlyPremiumWithVat)} con IVA
          </span>
        </span>
      ),
    },
    {
      accessorKey: 'since',
      header: 'Desde',
      cell: ({ row }) => formatDate(row.original.since),
    },
  ];

  if (insured.isError) return <SectionError onRetry={() => void insured.refetch()} />;

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-normal text-muted-foreground">
              Unidades aseguradas hoy
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-semibold tabular-nums">
              {data ? data.totals.contracts : '—'}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-normal text-muted-foreground">
              Primas al mes
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-semibold tabular-nums">
              {data ? formatEur(data.totals.monthlyPremium) : '—'}
            </p>
            <p className="text-xs text-muted-foreground">
              {data ? `${formatEur(data.totals.monthlyPremiumWithVat)} con IVA` : ''}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-normal text-muted-foreground">
              Cobertura total
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-semibold tabular-nums">
              {data ? formatEur(data.totals.coverageAmount) : '—'}
            </p>
          </CardContent>
        </Card>
      </div>

      <DataTable
        columns={columns}
        data={data?.items ?? []}
        isLoading={insured.isLoading}
        searchPlaceholder="Buscar unidad, inquilino o plan..."
        rowHref={(r) => `/contracts/${r.contractId}`}
        emptyText="Ninguna unidad tiene seguro hoy. Se lo pones a un contrato desde su ficha."
        toolbarRight={
          canReports ? (
            <div className="flex flex-wrap gap-2">
              <Button asChild variant="outline" size="sm">
                <Link href={`/reports?run=insured_units${facilityParam}`}>
                  <FileSpreadsheet className="mr-1 h-4 w-4" /> Informe de asegurados
                </Link>
              </Button>
              {canBilled && (
                <Button asChild variant="outline" size="sm">
                  <Link href={`/reports?run=insurance_month&month=${lastMonth}${facilityParam}`}>
                    <FileSpreadsheet className="mr-1 h-4 w-4" /> Resumen mensual
                  </Link>
                </Button>
              )}
            </div>
          ) : null
        }
      />
    </div>
  );
}
