'use client';

import { FilePlus2, History, Loader2, Trash2, Upload } from 'lucide-react';
import Link from 'next/link';
import { toast } from 'sonner';

import type { LegacyInvoiceBatchDto } from '@storageos/shared';

import { Can } from '@/components/auth/can';
import { useConfirm } from '@/components/confirm-provider';
import { SectionError } from '@/components/dashboard/section-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ApiError } from '@/lib/auth/api';
import { useCompanyWide, useHasPermission } from '@/lib/auth/hooks';
import { formatDate, formatDateTime, formatEur } from '@/lib/format';
import {
  useCreateLegacyBatchBalances,
  useLegacyInvoiceBatches,
  useUndoLegacyInvoiceBatch,
} from '@/lib/legacy-invoices/hooks';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function period(b: LegacyInvoiceBatchDto): string {
  if (!b.firstIssueDate) return '—';
  if (b.firstIssueDate === b.lastIssueDate) return formatDate(b.firstIssueDate);
  return `${formatDate(b.firstIssueDate)} – ${formatDate(b.lastIssueDate)}`;
}

/**
 * Importaciones del histórico de facturación de otro programa: qué se importó,
 * cuándo y quién, y deshacer una entera.
 */
export default function LegacyInvoicesPage() {
  const companyWide = useCompanyWide();
  const batches = useLegacyInvoiceBatches(companyWide);
  const undo = useUndoLegacyInvoiceBatch();
  const canUndo = useHasPermission('imports:manage');
  const canCharge = useHasPermission('invoices:manage');
  const createBalances = useCreateLegacyBatchBalances();
  const ask = useConfirm();

  /** Pendientes del lote que aún no tienen su saldo. */
  const withoutBalance = (b: LegacyInvoiceBatchDto) =>
    Math.max(0, b.pendingCount - b.withBalanceCount);

  async function doCreateBalances(b: LegacyInvoiceBatchDto) {
    const n = withoutBalance(b);
    const ok = await ask({
      title: '¿Crear los saldos pendientes?',
      description: `Las ${plural(n, 'factura pendiente', 'facturas pendientes')} de esta importación sin saldo pasan a ser deuda que se cobra aquí (Deudores, área de clientes), en pausa: sin recordatorios ni remesas SEPA hasta que los actives. Si alguna ya tiene su saldo importado aparte, solo se enlaza.`,
      confirmLabel: 'Crear saldos',
    });
    if (!ok) return;
    try {
      const res = await createBalances.mutateAsync(b.id);
      const parts = [`${plural(res.created, 'saldo creado', 'saldos creados')}`];
      if (res.linked > 0) parts.push(`${res.linked} enlazados`);
      if (res.failed.length > 0) parts.push(`${res.failed.length} sin crear`);
      toast.success(parts.join(' · '));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se han podido crear.');
    }
  }

  async function doUndo(b: LegacyInvoiceBatchDto) {
    const ok = await ask({
      title: '¿Deshacer esta importación?',
      description: `Se borran sus ${plural(b.invoiceCount, 'factura', 'facturas')} del histórico (${b.sourceSystem}). Las facturas y los cobros de TrasterOS no cambian.`,
      confirmLabel: 'Deshacer',
      destructive: true,
    });
    if (!ok) return;
    try {
      const res = await undo.mutateAsync(b.id);
      toast.success(
        `Importación deshecha: ${plural(res.deleted, 'factura', 'facturas')} borradas.`,
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido deshacer.');
    }
  }

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Histórico de facturación</h1>
          <p className="max-w-3xl text-sm text-muted-foreground">
            Las facturas de tu programa anterior, para consultarlas en la ficha de cada inquilino y
            que ellos las vean en su área de clientes. Solo se consultan: no suman a la deuda, ni a
            lo facturado, ni a los libros de IVA.
          </p>
        </div>
        {companyWide && (
          <Can permission="imports:manage">
            <Button asChild>
              <Link href="/legacy-invoices/import">
                <Upload className="mr-1 h-4 w-4" /> Importar
              </Link>
            </Button>
          </Can>
        )}
      </div>

      {!companyWide ? (
        <Card className="border-dashed">
          <CardContent className="py-8 text-center text-sm text-muted-foreground">
            El histórico es de todo el negocio: lo importa y lo gestiona quien ve todos los locales.
            Las facturas de cada inquilino se ven en su ficha.
          </CardContent>
        </Card>
      ) : batches.isLoading ? (
        <div className="flex justify-center py-12">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      ) : batches.isError ? (
        <SectionError onRetry={() => void batches.refetch()} />
      ) : (batches.data ?? []).length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center gap-2 py-10 text-center text-sm text-muted-foreground">
            <History className="size-6" />
            Aún no has importado facturas de otro programa.
          </CardContent>
        </Card>
      ) : (
        <>
          <div className="hidden overflow-x-auto rounded-md border md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Importación</TableHead>
                  <TableHead>Programa</TableHead>
                  <TableHead>Facturas</TableHead>
                  <TableHead>Periodo</TableHead>
                  <TableHead className="text-right">Total</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {(batches.data ?? []).map((b) => (
                  <TableRow key={b.id}>
                    <TableCell className="text-sm">
                      <span className="font-medium">{formatDateTime(b.createdAt)}</span>
                      <span className="block text-xs text-muted-foreground">
                        {[b.fileName, b.createdByName].filter(Boolean).join(' · ') || '—'}
                      </span>
                    </TableCell>
                    <TableCell className="text-sm">{b.sourceSystem}</TableCell>
                    <TableCell className="text-sm">
                      {plural(b.invoiceCount, 'factura', 'facturas')} ·{' '}
                      {plural(b.customerCount, 'inquilino', 'inquilinos')}
                      {b.pendingCount > 0 && (
                        <Badge variant="outline" className="ml-2">
                          {plural(b.pendingCount, 'pendiente', 'pendientes')}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-sm">{period(b)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatEur(b.total)}</TableCell>
                    <TableCell className="space-x-1 text-right">
                      {canUndo && canCharge && withoutBalance(b) > 0 && (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={createBalances.isPending}
                          onClick={() => void doCreateBalances(b)}
                        >
                          <FilePlus2 className="mr-1 h-4 w-4" /> Crear saldos
                        </Button>
                      )}
                      {canUndo && (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={undo.isPending || b.withBalanceCount > 0}
                          title={
                            b.withBalanceCount > 0
                              ? 'Tiene saldos pendientes creados: anúlalos antes'
                              : undefined
                          }
                          onClick={() => void doUndo(b)}
                        >
                          <Trash2 className="mr-1 h-4 w-4" /> Deshacer
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <div className="space-y-2 md:hidden">
            {(batches.data ?? []).map((b) => (
              <div key={b.id} className="space-y-1 rounded-md border p-3 text-sm">
                <div className="flex items-start justify-between gap-2">
                  <span className="font-medium">{formatDateTime(b.createdAt)}</span>
                  <span className="tabular-nums">{formatEur(b.total)}</span>
                </div>
                <p className="text-muted-foreground">
                  {b.sourceSystem} · {plural(b.invoiceCount, 'factura', 'facturas')} ·{' '}
                  {plural(b.customerCount, 'inquilino', 'inquilinos')}
                </p>
                <p className="text-muted-foreground">{period(b)}</p>
                {canUndo && canCharge && withoutBalance(b) > 0 && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="mr-2"
                    disabled={createBalances.isPending}
                    onClick={() => void doCreateBalances(b)}
                  >
                    <FilePlus2 className="mr-1 h-4 w-4" /> Crear saldos
                  </Button>
                )}
                {canUndo && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={undo.isPending || b.withBalanceCount > 0}
                    onClick={() => void doUndo(b)}
                  >
                    <Trash2 className="mr-1 h-4 w-4" /> Deshacer
                  </Button>
                )}
                {b.withBalanceCount > 0 && (
                  <p className="text-xs text-muted-foreground">
                    Tiene saldos pendientes creados: anúlalos antes de deshacerla.
                  </p>
                )}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
