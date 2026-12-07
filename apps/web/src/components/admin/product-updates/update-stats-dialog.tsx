'use client';

import {
  FEATURE_LABELS,
  PRODUCT_UPDATE_EVENT_LABELS,
  PRODUCT_UPDATE_RESULTS_DAYS,
  ProductUpdateEventKindEnum,
  type AdminProductUpdateDto,
} from '@storageos/shared';
import { Loader2 } from 'lucide-react';

import { AdminError } from '@/components/admin/admin-error';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useProductUpdateStats } from '@/lib/admin/product-updates-hooks';
import { formatCount, formatDate, formatPct } from '@/lib/format';

/** Cifras de una novedad: lectores, clics, pruebas y extras contratados. */
export function ProductUpdateStatsDialog({
  update,
  onClose,
}: {
  update: AdminProductUpdateDto;
  onClose: () => void;
}) {
  const stats = useProductUpdateStats(update.id);
  const s = stats.data;
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Cifras de «{update.title}»</DialogTitle>
        </DialogHeader>
        {stats.isError ? (
          <AdminError onRetry={() => void stats.refetch()} />
        ) : !s ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : (
          <div className="space-y-4 text-sm">
            <div className="grid grid-cols-2 gap-2">
              <Box label="Destinatarios posibles" value={formatCount(s.audience)} />
              <Box
                label="Lectores"
                value={`${formatCount(s.readers)}${s.readersPct != null ? ` (${formatPct(s.readersPct, 0)})` : ''}`}
              />
            </div>
            <p className="text-xs text-muted-foreground">
              Destinatarios: usuarios activos y con la cuenta activada de negocios en marcha a los
              que va dirigida (por plan y rol). Lectores: los que han abierto «Novedades» desde que
              se publicó.
            </p>
            <div>
              <p className="mb-1 font-medium">Qué han hecho (usuarios únicos)</p>
              <ul className="space-y-1">
                {ProductUpdateEventKindEnum.options.map((k) => (
                  <li key={k} className="flex justify-between gap-2">
                    <span className="text-muted-foreground">{PRODUCT_UPDATE_EVENT_LABELS[k]}</span>
                    <span className="tabular-nums">{formatCount(s.clicks[k])}</span>
                  </li>
                ))}
                <li className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Les ha sido útil / no</span>
                  <span className="tabular-nums">
                    {formatCount(s.helpfulUp)} / {formatCount(s.helpfulDown)}
                  </span>
                </li>
              </ul>
            </div>
            {s.results ? (
              <div>
                <p className="mb-1 font-medium">
                  {FEATURE_LABELS[s.results.feature]} en los {PRODUCT_UPDATE_RESULTS_DAYS} días
                  siguientes
                </p>
                <ul className="space-y-1">
                  <li className="flex justify-between gap-2">
                    <span className="text-muted-foreground">Negocios que lo probaron</span>
                    <span className="tabular-nums">
                      {formatCount(s.results.trials)}
                      {s.results.trials > 0
                        ? ` (${formatCount(s.results.trialsFromUpdate)} desde la novedad)`
                        : ''}
                    </span>
                  </li>
                  <li className="flex justify-between gap-2">
                    <span className="text-muted-foreground">Negocios que contrataron el extra</span>
                    <span className="tabular-nums">
                      {formatCount(s.results.contracted)}
                      {s.results.contracted > 0
                        ? ` (${formatCount(s.results.contractedFromUpdate)} desde la novedad)`
                        : ''}
                    </span>
                  </li>
                </ul>
                <p className="mt-1 text-xs text-muted-foreground">
                  «Desde la novedad»: alguien del negocio la abrió o pulsó algo en ella antes de
                  probarla o contratarla.{' '}
                  {s.results.open
                    ? `Se sigue contando hasta el ${formatDate(s.results.windowEndsAt)}.`
                    : `Contado hasta el ${formatDate(s.results.windowEndsAt)}.`}
                </p>
              </div>
            ) : update.feature ? (
              <p className="text-xs text-muted-foreground">
                Las pruebas y extras contratados se cuentan cuando se publique.
              </p>
            ) : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Box({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-lg font-semibold tabular-nums">{value}</p>
    </div>
  );
}
