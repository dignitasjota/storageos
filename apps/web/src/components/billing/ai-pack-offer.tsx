'use client';

import { aiPackOffer, aiPackWorthOffering, type AiReplyPackDto } from '@storageos/shared';
import Link from 'next/link';

import { Button } from '@/components/ui/button';
import { useHasPermission } from '@/lib/auth/hooks';
import { formatEur, formatNumber } from '@/lib/format';

/**
 * «Ampliar»: junto a «X de Y respuestas este mes», lleva a contratar el
 * paquete de respuestas en Suscripción (nunca se contrata solo). Discreto
 * mientras hay margen y destacado desde el 80 % del límite. Quien ya tiene el
 * paquete pide más unidades a soporte.
 */
export function AiPackOffer({
  pack,
  used,
  limit,
  unit = 'respuestas',
}: {
  pack: AiReplyPackDto | null;
  used: number;
  limit: number | null;
  unit?: string;
}) {
  const canContract = useHasPermission('billing:configure');
  if (!pack || limit === null) return null;
  const count = (n: number) => formatNumber(n, 0);

  if (pack.suspended) {
    return (
      <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
        Tienes «{pack.name}» suspendido por un pago pendiente: no suma {unit} hasta que se
        regularice.{' '}
        <Link href="/settings/saas-billing#extras" className="font-medium underline">
          Ver en Suscripción
        </Link>
      </p>
    );
  }

  const offer = aiPackOffer(pack, unit);
  if (!offer) return null;
  const owned = pack.quantity > 0;
  const urgent = aiPackWorthOffering(used, limit);
  const text = owned
    ? `Tienes ${count(pack.quantity)} × «${pack.name}» (+${count(pack.replies * pack.quantity)} ${unit} al mes). Para añadir más unidades, escribe a soporte.`
    : `${
        used >= limit && limit > 0
          ? `Has gastado las ${unit} de este mes. `
          : limit === 0
            ? ''
            : urgent
              ? `Te quedan pocas ${unit} este mes. `
              : ''
      }Con «${pack.name}» tienes ${count(pack.replies)} ${unit} más al mes por ${formatEur(pack.priceMonthly)}; puedes contratar varias unidades.`;

  return (
    <div
      className={
        urgent
          ? 'flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200'
          : 'flex flex-wrap items-center justify-between gap-3 rounded-md border p-3 text-xs text-muted-foreground'
      }
    >
      <p className="min-w-0 flex-1">
        {text}
        {!owned && !canContract && ' Lo contrata quien gestiona la suscripción.'}
      </p>
      {(owned || canContract) && (
        <Button asChild size="sm" variant={urgent ? 'default' : 'outline'}>
          <Link href={offer.href}>{owned ? 'Pedir más' : `Ampliar ${unit}`}</Link>
        </Button>
      )}
    </div>
  );
}
