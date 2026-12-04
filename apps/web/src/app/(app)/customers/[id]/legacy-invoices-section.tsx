'use client';

import {
  LEGACY_INVOICE_STATUS_LABELS,
  type LegacyInvoiceDto,
  type LegacyInvoiceStatus,
} from '@storageos/shared';
import Link from 'next/link';

import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useHasPermission } from '@/lib/auth/hooks';
import { formatDate, formatEur } from '@/lib/format';
import { useCustomerLegacyInvoices } from '@/lib/legacy-invoices/hooks';

const STATUS_VARIANT: Record<LegacyInvoiceStatus, 'secondary' | 'outline' | 'destructive'> = {
  paid: 'secondary',
  pending: 'destructive',
  cancelled: 'outline',
};

function StatusBadge({ status }: { status: LegacyInvoiceStatus }) {
  return <Badge variant={STATUS_VARIANT[status]}>{LEGACY_INVOICE_STATUS_LABELS[status]}</Badge>;
}

function where(i: LegacyInvoiceDto) {
  if (i.contractId) {
    return (
      <Link href={`/contracts/${i.contractId}`} className="hover:underline">
        {i.contractNumber ?? i.unitLabel ?? 'Contrato'}
      </Link>
    );
  }
  return i.unitLabel ?? <span className="text-muted-foreground">—</span>;
}

/**
 * Facturas del sistema anterior del inquilino (histórico importado). Solo
 * consulta: no suman a la deuda ni a lo pagado de arriba.
 */
export function LegacyInvoicesSection({ customerId }: { customerId: string }) {
  const canRead = useHasPermission('invoices:read');
  const q = useCustomerLegacyInvoices(customerId, canRead);
  const data = q.data;
  if (!data || data.items.length === 0) return null;
  const { summary } = data;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-medium">
          Facturas del sistema anterior
          <Badge variant="outline">{summary.sourceSystems.join(', ')}</Badge>
        </h3>
        <p className="text-xs text-muted-foreground">
          {summary.count} {summary.count === 1 ? 'factura' : 'facturas'} · cobrado{' '}
          {formatEur(summary.paid)}
          {summary.pending > 0 && ` · quedaron pendientes ${formatEur(summary.pending)}`}
        </p>
      </div>
      <p className="text-xs text-muted-foreground">
        Solo para consultar: no suman a la deuda ni a lo pagado. Lo que quedara por cobrar va en los
        saldos pendientes importados.
      </p>
      <div className="hidden overflow-x-auto rounded-md border lg:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Factura</TableHead>
              <TableHead>Fecha</TableHead>
              <TableHead>Concepto</TableHead>
              <TableHead>Contrato · Trastero</TableHead>
              <TableHead className="text-right">Total</TableHead>
              <TableHead className="text-right">Cobrado</TableHead>
              <TableHead>Estado</TableHead>
              <TableHead>Pago</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.items.map((i) => (
              <TableRow key={i.id}>
                <TableCell>
                  <span className="font-medium">{i.number}</span>
                  <Badge variant="outline" className="ml-2 text-[10px]">
                    Sistema anterior
                  </Badge>
                </TableCell>
                <TableCell className="text-sm">{formatDate(i.issueDate)}</TableCell>
                <TableCell className="max-w-[16rem] truncate text-sm text-muted-foreground">
                  {i.concept ?? '—'}
                </TableCell>
                <TableCell className="text-sm">{where(i)}</TableCell>
                <TableCell className="text-right tabular-nums">{formatEur(i.total)}</TableCell>
                <TableCell className="text-right tabular-nums">{formatEur(i.amountPaid)}</TableCell>
                <TableCell>
                  <StatusBadge status={i.status} />
                  {i.balanceInvoiceId && (
                    <Link
                      href={`/invoices/${i.balanceInvoiceId}`}
                      className="ml-2 text-xs underline"
                    >
                      Ver saldo
                    </Link>
                  )}
                </TableCell>
                <TableCell className="text-sm">{i.paidAt ? formatDate(i.paidAt) : '—'}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="space-y-2 lg:hidden">
        {data.items.map((i) => (
          <div key={i.id} className="rounded-md border p-3 text-sm">
            <div className="flex items-start justify-between gap-2">
              <span className="font-medium">{i.number}</span>
              <div className="flex items-center gap-2">
                <span className="font-medium tabular-nums">{formatEur(i.total)}</span>
                <StatusBadge status={i.status} />
              </div>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
              <Badge variant="outline">Sistema anterior</Badge>
              <span className="text-muted-foreground">{formatDate(i.issueDate)}</span>
              {i.concept && <span className="text-muted-foreground">{i.concept}</span>}
            </div>
            <p className="mt-1 text-muted-foreground">
              Cobrado {formatEur(i.amountPaid)}
              {i.paidAt ? ` el ${formatDate(i.paidAt)}` : ''}
            </p>
            {(i.contractId || i.unitLabel) && <p className="mt-1">{where(i)}</p>}
            {i.balanceInvoiceId && (
              <Link
                href={`/invoices/${i.balanceInvoiceId}`}
                className="mt-1 block text-xs underline"
              >
                Ver el saldo pendiente
              </Link>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Nota informativa para el estado de cuenta: lo que quedó pendiente en el
 * sistema anterior, sin sumarlo a la deuda.
 */
export function LegacyInvoicesAccountNote({
  customerId,
  onGoTo,
}: {
  customerId: string;
  onGoTo: (tab: string) => void;
}) {
  const canRead = useHasPermission('invoices:read');
  const q = useCustomerLegacyInvoices(customerId, canRead);
  const s = q.data?.summary;
  if (!s || s.count === 0) return null;
  return (
    <p className="text-xs text-muted-foreground">
      Sistema anterior: {s.count} {s.count === 1 ? 'factura' : 'facturas'}
      {s.pending > 0
        ? `; quedaron pendientes ${formatEur(s.pending)} (informativo, no suma a la deuda)`
        : ''}
      .{' '}
      <button type="button" className="underline" onClick={() => onGoTo('history')}>
        Ver
      </button>
    </p>
  );
}
