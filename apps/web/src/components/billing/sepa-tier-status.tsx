import { Landmark } from 'lucide-react';

import type { SepaMandateTierStatusDto } from '@storageos/shared';

import { formatDate, formatEur } from '@/lib/format';

/**
 * Domiciliación SEPA por tramos de clientes domiciliados: la línea «X clientes
 * domiciliados · tramo hasta N · próximo cambio a partir de N+1», lo que paga
 * por ella, si le sale mejor el Pro y la nota de los tramos. En `compact`, solo
 * la línea (Remesas SEPA).
 */
export function SepaTierStatus({
  status,
  compact = false,
  /** Lo ve el super admin (textos en tercera persona). */
  admin = false,
}: {
  status: SepaMandateTierStatusDto;
  compact?: boolean;
  admin?: boolean;
}) {
  const { tier } = status;
  const pays =
    status.group === 'addon'
      ? `${formatEur(status.sepaPrice + status.supplementMonthly)}/mes por la domiciliación`
      : status.supplementMonthly > 0
        ? `+${formatEur(status.supplementMonthly)}/mes por las domiciliaciones`
        : 'domiciliación incluida en el plan';
  const future =
    !status.applies && status.appliesFrom && new Date(status.appliesFrom).getTime() > Date.now();
  if (compact) {
    return (
      <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
        <Landmark className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        <span>
          {status.summary}
          {status.applies ? ` · ${pays}` : ''}. No se cobra nada por remesa ni por recibo.
        </span>
      </p>
    );
  }
  return (
    <div className="space-y-1.5 rounded-md border p-3 text-sm">
      <p className="flex items-center gap-1.5 font-medium">
        <Landmark className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        Domiciliación SEPA
      </p>
      <p>{status.summary}</p>
      {status.applies ? (
        <p className="text-muted-foreground">
          {admin ? 'Paga' : 'Pagas'} {pays}
          {tier.over && status.group === 'included' ? ' (último tramo: precio a medida).' : '.'}
        </p>
      ) : (
        <p className="text-muted-foreground">
          {future
            ? `Los tramos se ${admin ? 'le' : 'te'} aplicarán desde el ${formatDate(status.appliesFrom)}; hasta entonces sigue el precio de siempre.`
            : `${admin ? 'Conserva' : 'Conservas'} el precio de siempre: los tramos no se ${admin ? 'le' : 'te'} aplican.`}
        </p>
      )}
      {status.proSuggestion && (
        <p className="text-sky-700 dark:text-sky-300">
          Con {admin ? 'su' : 'tu'} volumen {admin ? 'le' : 'te'} sale mejor el plan{' '}
          {status.proSuggestion.planName}: {formatEur(status.proSuggestion.monthly)}/mes con la
          domiciliación incluida, frente a {formatEur(status.proSuggestion.currentMonthly)} de{' '}
          {admin ? 'su' : 'tu'} plan con la domiciliación.
        </p>
      )}
      <p className="text-xs text-muted-foreground">{status.note}</p>
    </div>
  );
}
