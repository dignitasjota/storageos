'use client';

import { FileSpreadsheet, FileText, Loader2, Receipt, Send } from 'lucide-react';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';

import type { OwnerDto, OwnerStatementDto, OwnerStatementFormat } from '@storageos/shared';

import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ApiError } from '@/lib/auth/api';
import { formatDate } from '@/lib/format';
import {
  downloadOwnerStatement,
  useIssueOwnerFeeInvoice,
  useOwnerStatementPreview,
  useOwnerStatements,
  useSaveOwnerStatement,
} from '@/lib/owners/hooks';

const eur = (n: number) => n.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' });
const pad = (n: number) => String(n).padStart(2, '0');

/** Los últimos 12 meses naturales (el anterior, por defecto). */
function lastMonths(): Array<{ key: string; label: string; from: string; to: string }> {
  const now = new Date();
  return Array.from({ length: 12 }, (_, i) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth() + 1;
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return {
      key: `${y}-${pad(m)}`,
      label: d.toLocaleDateString('es-ES', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
      from: `${y}-${pad(m)}-01`,
      to: `${y}-${pad(m)}-${pad(last)}`,
    };
  });
}

export function OwnerStatementDialog({ owner, onClose }: { owner: OwnerDto; onClose: () => void }) {
  const months = useMemo(lastMonths, []);
  const [key, setKey] = useState(months[1]?.key ?? months[0]!.key);
  const month = months.find((m) => m.key === key) ?? months[0]!;
  const preview = useOwnerStatementPreview(owner.id, month.from, month.to);
  const history = useOwnerStatements(owner.id);
  const save = useSaveOwnerStatement(owner.id);
  const feeInvoice = useIssueOwnerFeeInvoice(owner.id);
  const ask = useConfirm();
  const [downloading, setDownloading] = useState<string | null>(null);
  const s = preview.data;

  async function download(
    format: OwnerStatementFormat,
    statement: Pick<OwnerStatementDto, 'id' | 'periodStart' | 'periodEnd'>,
  ) {
    const key = `${statement.id ?? 'preview'}-${format}`;
    setDownloading(key);
    try {
      await downloadOwnerStatement({
        ownerId: owner.id,
        format,
        statementId: statement.id,
        from: statement.periodStart,
        to: statement.periodEnd,
        ownerName: owner.legalName,
      });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo descargar.');
    } finally {
      setDownloading(null);
    }
  }

  async function issueFeeInvoice(h: OwnerStatementDto) {
    if (!h.id) return;
    const total = h.feeBase + h.feeVat;
    if (
      !(await ask({
        title: `¿Emitir la factura de honorarios de ${eur(total)}?`,
        description: `La emite tu empresa a ${owner.legalName} (${eur(h.feeBase)} + IVA) y queda cobrada: ya está descontada de la liquidación.${owner.email ? ` Le enviaremos el enlace a ${owner.email}.` : ''}`,
        confirmLabel: 'Emitir factura',
      }))
    )
      return;
    try {
      const res = await feeInvoice.mutateAsync({ statementId: h.id, notify: true });
      toast.success(`Factura ${res.feeInvoice?.invoiceNumber ?? ''} emitida.`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo emitir la factura.');
    }
  }

  async function send(sendEmail: boolean) {
    try {
      await save.mutateAsync({ from: month.from, to: month.to, send: sendEmail });
      toast.success(sendEmail ? `Liquidación enviada a ${owner.email}.` : 'Liquidación guardada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  const rows: Array<[string, number]> = s
    ? [
        ['Cobrado', s.collected],
        ...(s.refunded > 0 ? ([['Devuelto', -s.refunded]] as Array<[string, number]>) : []),
        [
          s.feeType === 'fixed' ? 'Honorarios (cuota fija)' : `Honorarios (${s.feeValue} %)`,
          -s.feeBase,
        ],
        ['IVA de los honorarios', -s.feeVat],
        ...(s.expenses > 0
          ? ([['Gastos de sus locales', -s.expenses]] as Array<[string, number]>)
          : []),
      ]
    : [];

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Liquidación · {owner.legalName}</DialogTitle>
          <DialogDescription>
            Lo cobrado de sus contratos, menos tus honorarios con IVA y los gastos de sus locales.
          </DialogDescription>
        </DialogHeader>

        <Select value={key} onValueChange={setKey}>
          <SelectTrigger className="max-w-xs capitalize">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {months.map((m) => (
              <SelectItem key={m.key} value={m.key} className="capitalize">
                {m.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {preview.isLoading || !s ? (
          <div className="flex justify-center py-8">
            <Loader2 className="size-6 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <div className="space-y-4 text-sm">
            <table className="w-full max-w-md">
              <tbody>
                {rows.map(([label, amount]) => (
                  <tr key={label}>
                    <td className="py-1 pr-3 text-muted-foreground">{label}</td>
                    <td className="py-1 text-right tabular-nums">{eur(amount)}</td>
                  </tr>
                ))}
                <tr className="border-t font-semibold">
                  <td className="py-1 pr-3">A transferir</td>
                  <td className="py-1 text-right tabular-nums">{eur(s.net)}</td>
                </tr>
              </tbody>
            </table>
            <p className="text-xs text-muted-foreground">
              {s.withholding > 0 && <>IRPF retenido por los inquilinos: {eur(s.withholding)}. </>}
              {s.pending > 0 && <>Pendiente de cobro hoy: {eur(s.pending)}. </>}
              {s.payments.length} cobros · {s.expenseLines.length} gastos
            </p>
            {s.payments.length > 0 && (
              <div className="rounded-md border">
                {s.payments.map((p, idx) => (
                  <div
                    key={idx}
                    className="flex justify-between gap-2 border-b px-3 py-1.5 last:border-0"
                  >
                    <span className="truncate">
                      {p.date.split('-').reverse().join('/')} · {p.invoiceNumber} · {p.customerName}
                      {p.unitCode ? ` · ${p.unitCode}` : ''}
                    </span>
                    <span className="tabular-nums">{eur(p.amount)}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="ghost"
                size="sm"
                disabled={downloading !== null}
                onClick={() => void download('pdf', s)}
              >
                <FileText className="mr-1 size-4" />
                PDF
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={downloading !== null}
                onClick={() => void download('xlsx', s)}
              >
                <FileSpreadsheet className="mr-1 size-4" />
                Excel
              </Button>
              <Button variant="outline" disabled={save.isPending} onClick={() => void send(false)}>
                Guardar sin enviar
              </Button>
              <Button
                disabled={save.isPending || !owner.email}
                title={owner.email ? undefined : 'Pon el email del propietario'}
                onClick={() => void send(true)}
              >
                {save.isPending ? (
                  <Loader2 className="mr-1 size-4 animate-spin" />
                ) : (
                  <Send className="mr-1 size-4" />
                )}
                Enviar por email
              </Button>
            </div>
          </div>
        )}

        {(history.data ?? []).length > 0 && (
          <div className="space-y-2 border-t pt-3">
            <p className="text-sm font-medium">Enviadas y guardadas</p>
            {(history.data ?? []).map((h) => (
              <div
                key={h.id}
                className="flex flex-wrap items-center justify-between gap-2 border-b pb-2 text-sm last:border-0"
              >
                <span>
                  {h.periodStart.split('-').reverse().join('/')} –{' '}
                  {h.periodEnd.split('-').reverse().join('/')}
                  <span className="ml-2 tabular-nums">{eur(h.net)}</span>
                </span>
                <span className="flex flex-wrap items-center gap-1.5">
                  {h.sentAt ? (
                    <Badge variant="secondary">Enviada {formatDate(h.sentAt)}</Badge>
                  ) : (
                    <Badge variant="outline">Sin enviar</Badge>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-8"
                    aria-label="Descargar en PDF"
                    title="Descargar en PDF"
                    disabled={downloading !== null}
                    onClick={() => void download('pdf', h)}
                  >
                    <FileText className="size-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-8"
                    aria-label="Descargar en Excel"
                    title="Descargar en Excel"
                    disabled={downloading !== null}
                    onClick={() => void download('xlsx', h)}
                  >
                    <FileSpreadsheet className="size-4" />
                  </Button>
                  {h.feeInvoice && !['cancelled', 'rectified'].includes(h.feeInvoice.status) ? (
                    <Link
                      href={`/invoices/${h.feeInvoice.id}`}
                      className="text-xs text-primary hover:underline"
                    >
                      Factura {h.feeInvoice.invoiceNumber}
                    </Link>
                  ) : h.feeBase > 0 ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={feeInvoice.isPending}
                      onClick={() => void issueFeeInvoice(h)}
                    >
                      <Receipt className="mr-1 size-4" />
                      Emitir factura de honorarios
                    </Button>
                  ) : null}
                </span>
              </div>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
