'use client';

import { Loader2 } from 'lucide-react';

import { detailOf, MiniEventList, PeopleList, TenantLink } from './event-parts';

import { AdminError } from '@/components/admin/admin-error';
import { useSecurityEventDetail } from '@/lib/admin/security-hooks';

/** Navegador, negocio, cuenta y qué más ha hecho esa IP. */
export function EventDetail({ id }: { id: string }) {
  const detail = useSecurityEventDetail(id);
  if (detail.isError) {
    return (
      <AdminError message="No se pudo cargar el detalle." onRetry={() => void detail.refetch()} />
    );
  }
  if (!detail.data) return <Loader2 className="size-4 animate-spin text-muted-foreground" />;
  const { event, people, sameIp } = detail.data;
  return (
    <div className="space-y-2 text-xs">
      <p className="break-all">{detailOf(event) || 'No se guardó nada más de este evento.'}</p>
      <p>
        Negocio:{' '}
        {event.tenantId ? (
          <TenantLink id={event.tenantId} name={event.tenantName} />
        ) : (
          (event.tenantSlugAttempted ?? 'no consta')
        )}
      </p>
      <div>
        <p className="font-medium">Cuenta</p>
        <PeopleList people={people} />
      </div>
      {event.ipAddress && (
        <div className="space-y-1">
          <p className="font-medium">
            {sameIp.total === 0
              ? 'No hay más eventos de esta IP.'
              : sameIp.total > sameIp.events.length
                ? `Otros eventos de esta IP (los ${sameIp.events.length} últimos de ${sameIp.total})`
                : `Otros eventos de esta IP (${sameIp.total})`}
          </p>
          {sameIp.total > 0 && <MiniEventList events={sameIp.events} />}
        </div>
      )}
    </div>
  );
}
