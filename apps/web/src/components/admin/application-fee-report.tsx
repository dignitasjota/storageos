'use client';

import { Download, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { downloadApplicationFeeCsv, useApplicationFeeReport } from '@/lib/admin/hooks';
import { formatEur, plural } from '@/lib/format';

const eur = formatEur;
/** «Diciembre de 2026» (solo la primera letra en mayúscula). */
const monthLabel = (key: string) => {
  const label = new Date(`${key}-15T12:00:00Z`).toLocaleDateString('es-ES', {
    month: 'long',
    year: 'numeric',
    timeZone: 'Europe/Madrid',
  });
  return label.charAt(0).toUpperCase() + label.slice(1);
};
/** «dic 26» para las columnas de la tabla por tenant. */
const shortMonth = (key: string) =>
  new Date(`${key}-15T12:00:00Z`).toLocaleDateString('es-ES', {
    month: 'short',
    year: '2-digit',
    timeZone: 'Europe/Madrid',
  });
const pct = (n: number | null) =>
  n == null ? '—' : `${n.toLocaleString('es-ES', { maximumFractionDigits: 2 })} %`;

/**
 * Comisión que se ha quedado la plataforma en los cobros con tarjeta de los
 * tenants, neta de lo devuelto: por mes (hora de España) con lo cobrado y el
 * porcentaje efectivo, y por tenant y mes (mejora 7). Con CSV. Se usa en
 * «Comisión por cobros con tarjeta» y en Finanzas.
 */
export function ApplicationFeeReport({ months = 12 }: { months?: number }) {
  const report = useApplicationFeeReport(months);
  const [exporting, setExporting] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const d = report.data;
  const activeMonths = d ? d.months.filter((m) => m.charges > 0 || m.fee !== 0) : [];
  const tenants = d ? (showAll ? d.tenants : d.tenants.slice(0, 10)) : [];
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2 pb-2">
        <div className="min-w-0">
          <CardTitle className="text-base">
            Comisiones por cobros con tarjeta
            {d ? ` · ${eur(d.total)} en ${plural(months, 'mes', 'meses')}` : ''}
          </CardTitle>
          <p className="text-xs text-muted-foreground">
            Lo que se queda la plataforma: descuenta la comisión devuelta en los reembolsos (también
            los hechos desde el panel de Stripe) y mantiene la de los contracargos. No cuenta el
            negocio propio.
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={!d || (d.total === 0 && d.collected === 0) || exporting}
          onClick={async () => {
            setExporting(true);
            try {
              await downloadApplicationFeeCsv(months);
            } catch {
              toast.error('No se pudo descargar el CSV.');
            } finally {
              setExporting(false);
            }
          }}
        >
          <Download className="mr-1.5 size-4" />
          CSV
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        {report.isError ? (
          <AdminError onRetry={() => void report.refetch()} />
        ) : report.isLoading || !d ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : d.total === 0 && d.collected === 0 ? (
          <p className="text-sm text-muted-foreground">
            Aún no hay cobros con tarjeta de los tenants con comisión.
          </p>
        ) : (
          <>
            <div className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-3">
              <Figure label="Cobrado con tarjeta" value={eur(d.collected)} />
              <Figure label="Comisión neta" value={eur(d.total)} />
              <Figure label="Comisión efectiva" value={pct(d.effectivePct)} />
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="py-1 pr-3 font-normal">Mes</th>
                    <th className="py-1 pr-3 text-right font-normal">Cobros</th>
                    <th className="py-1 pr-3 text-right font-normal">Cobrado</th>
                    <th className="py-1 pr-3 text-right font-normal">Comisión</th>
                    <th className="py-1 text-right font-normal">Efectiva</th>
                  </tr>
                </thead>
                <tbody className="tabular-nums">
                  {[...activeMonths].reverse().map((m) => (
                    <tr key={m.month} className="border-t">
                      <td className="py-1 pr-3 whitespace-nowrap">{monthLabel(m.month)}</td>
                      <td className="py-1 pr-3 text-right">{m.charges}</td>
                      <td className="py-1 pr-3 text-right">{eur(m.collected)}</td>
                      <td className="py-1 pr-3 text-right font-medium">{eur(m.fee)}</td>
                      <td className="py-1 text-right">{pct(m.effectivePct)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {d.tenants.length > 0 && (
              <div>
                <p className="mb-1 text-xs text-muted-foreground">
                  Por tenant y mes (comisión neta)
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="text-left text-xs text-muted-foreground">
                      <tr>
                        <th className="sticky left-0 bg-card py-1 pr-3 font-normal">Tenant</th>
                        {activeMonths.map((m) => (
                          <th
                            key={m.month}
                            className="py-1 pr-3 text-right font-normal whitespace-nowrap"
                          >
                            {shortMonth(m.month)}
                          </th>
                        ))}
                        <th className="py-1 pr-3 text-right font-normal">Total</th>
                        <th className="py-1 text-right font-normal">Efectiva</th>
                      </tr>
                    </thead>
                    <tbody className="tabular-nums">
                      {tenants.map((t) => (
                        <tr key={t.tenantId} className="border-t">
                          <td className="sticky left-0 max-w-[12rem] truncate bg-card py-1 pr-3">
                            <Link href={`/admin/tenants/${t.tenantId}`} className="hover:underline">
                              {t.tenantName}
                            </Link>
                          </td>
                          {activeMonths.map((m) => {
                            const fee = t.byMonth[m.month];
                            return (
                              <td key={m.month} className="py-1 pr-3 text-right">
                                {fee != null ? eur(fee) : '—'}
                              </td>
                            );
                          })}
                          <td className="py-1 pr-3 text-right font-medium">{eur(t.fee)}</td>
                          <td className="py-1 text-right">{pct(t.effectivePct)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {d.tenants.length > 10 && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="mt-1"
                    onClick={() => setShowAll((v) => !v)}
                  >
                    {showAll ? 'Ver solo los 10 primeros' : `Ver los ${d.tenants.length} tenants`}
                  </Button>
                )}
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border p-2">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-base font-semibold tabular-nums">{value}</p>
    </div>
  );
}
