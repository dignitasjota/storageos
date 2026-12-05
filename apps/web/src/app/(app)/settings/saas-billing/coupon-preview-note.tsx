'use client';

import { Loader2 } from 'lucide-react';

import { ApiError } from '@/lib/auth/api';
import { formatEur } from '@/lib/format';
import { useSaasCouponPreview } from '@/lib/saas-billing/hooks';

/**
 * Lo que pagará con el cupón escrito, antes de pulsar «Aplicar» (mejora 2):
 * su próxima cuota del plan sin y con el descuento, cuánto dura y si
 * sustituye al que ya tiene. Si no lo puede canjear, el motivo.
 */
export function CouponPreviewNote({ code }: { code: string | undefined }) {
  const preview = useSaasCouponPreview(code);
  if (!code || code.trim().length < 2) return null;
  if (preview.isFetching) {
    return <Loader2 className="size-4 animate-spin text-muted-foreground" />;
  }
  if (preview.isError) {
    const message =
      preview.error instanceof ApiError ? preview.error.body.message : 'No se puede comprobar.';
    return <p className="text-xs text-destructive">{message}</p>;
  }
  const p = preview.data;
  if (!p) return null;
  if (p.alreadyAssigned) {
    return <p className="text-xs text-muted-foreground">Ya tienes este cupón.</p>;
  }
  const period = p.cycle === 'yearly' ? 'al año' : 'al mes';
  return (
    <p className="text-xs">
      Con este cupón, la cuota de tu plan pasa de{' '}
      <span className="line-through">{formatEur(p.before)}</span> a{' '}
      <span className="font-medium">{formatEur(p.after)}</span> {period}
      {p.months == null
        ? ', para siempre'
        : ` durante ${p.months} ${p.months === 1 ? 'mes' : 'meses'}`}
      .{p.replaces ? ` Sustituye a tu cupón ${p.replaces}.` : ''}
    </p>
  );
}
