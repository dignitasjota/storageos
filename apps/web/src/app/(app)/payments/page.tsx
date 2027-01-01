'use client';

import { PAYMENT_RECORD_METHOD_LABELS, type PaymentDto } from '@storageos/shared';
import { type ColumnDef } from '@tanstack/react-table';
import Link from 'next/link';

import { SectionError } from '@/components/dashboard/section-state';
import { DataTable } from '@/components/data-table';
import { Badge } from '@/components/ui/badge';
import { useHeaderFacilityId } from '@/lib/facilities/store';
import { useDebouncedSearch, usePagedList } from '@/lib/pagination';

const STATUS_LABELS: Record<string, string> = {
  pending: 'Pendiente',
  processing: 'Procesando',
  succeeded: 'Cobrado',
  failed: 'Fallido',
  refunded: 'Reembolsado',
  partially_refunded: 'Reemb. parcial',
};
const METHOD_LABELS: Record<string, string> = PAYMENT_RECORD_METHOD_LABELS;

export default function PaymentsPage() {
  const headerFacilityId = useHeaderFacilityId();
  const [searchText, search, setSearchText] = useDebouncedSearch();
  const payments = usePagedList<PaymentDto>('payments', '/payments', {
    facilityId: headerFacilityId,
    search: search || undefined,
  });

  const columns: ColumnDef<PaymentDto>[] = [
    {
      accessorKey: 'createdAt',
      header: 'Fecha',
      cell: ({ row }) =>
        new Date(row.original.createdAt).toLocaleString('es-ES', {
          dateStyle: 'short',
          timeStyle: 'short',
        }),
    },
    {
      accessorKey: 'invoiceNumber',
      header: 'Factura',
      cell: ({ row }) =>
        row.original.invoiceId ? (
          <Link
            href={`/invoices/${row.original.invoiceId}`}
            className="font-mono text-xs hover:underline"
          >
            {row.original.invoiceNumber ?? '—'}
          </Link>
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    {
      accessorKey: 'customerName',
      header: 'Cliente',
      cell: ({ row }) =>
        row.original.customerId ? (
          <Link href={`/customers/${row.original.customerId}`} className="hover:underline">
            {row.original.customerName}
          </Link>
        ) : (
          <span className="text-muted-foreground">{row.original.customerName}</span>
        ),
    },
    {
      accessorKey: 'amount',
      header: 'Importe',
      cell: ({ row }) =>
        row.original.amount.toLocaleString('es-ES', {
          style: 'currency',
          currency: row.original.currency,
        }),
    },
    {
      accessorKey: 'methodType',
      header: 'Método',
      cell: ({ row }) => METHOD_LABELS[row.original.methodType] ?? row.original.methodType,
    },
    { accessorKey: 'gateway', header: 'Gateway' },
    {
      accessorKey: 'status',
      header: 'Estado',
      cell: ({ row }) => (
        <Badge
          variant={
            row.original.status === 'succeeded'
              ? 'default'
              : row.original.status === 'failed'
                ? 'destructive'
                : 'outline'
          }
        >
          {STATUS_LABELS[row.original.status] ?? row.original.status}
        </Badge>
      ),
    },
  ];

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Pagos</h1>
        <p className="text-sm text-muted-foreground">
          Cobros y reembolsos. La sincronización con Stripe llega vía webhook.
        </p>
      </div>
      {payments.isError && payments.rows.length === 0 ? (
        <SectionError onRetry={() => void payments.refetch()} />
      ) : (
        <DataTable
          rowHref={(p) => (p.invoiceId ? `/invoices/${p.invoiceId}` : null)}
          columns={columns}
          data={payments.rows}
          isLoading={payments.isLoading}
          guide="cobrar"
          emptyText="Aún no hay cobros. Aparecen aquí cuando se cobra una factura (tarjeta, adeudo, efectivo o transferencia)."
          serverSearch={{
            value: searchText,
            onChange: setSearchText,
            placeholder: 'Buscar por factura o inquilino…',
          }}
          loadMore={payments.loadMore}
        />
      )}
    </div>
  );
}
