'use client';

import {
  formatSpainDateTime,
  WEBHOOK_RETENTION_MAX_DAYS,
  WEBHOOK_RETENTION_MIN_DAYS,
} from '@storageos/shared';
import Link from 'next/link';
import { useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAdminWebhookStorage, useUpdateWebhookRetention } from '@/lib/admin/webhooks';
import { ApiError } from '@/lib/auth/api';
import { formatCount, plural } from '@/lib/format';

function formatBytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  const text = (n: number) => n.toLocaleString('es-ES', { maximumFractionDigits: 1 });
  return mb >= 1024 ? `${text(mb / 1024)} GB` : `${text(mb)} MB`;
}

/** Cuántos días se guardan los envíos (limpieza nocturna). */
export function RetentionCard({ canEdit }: { canEdit: boolean }) {
  const storage = useAdminWebhookStorage();
  const update = useUpdateWebhookRetention();
  const [input, setInput] = useState<string | null>(null);
  const data = storage.data;
  if (!data) return storage.isError ? <AdminError onRetry={() => void storage.refetch()} /> : null;

  const value = input ?? String(data.retentionDays);
  const days = Number(value);
  const invalid =
    !Number.isInteger(days) ||
    days < WEBHOOK_RETENTION_MIN_DAYS ||
    days > WEBHOOK_RETENTION_MAX_DAYS;

  const save = async (retentionDays: number | null) => {
    try {
      await update.mutateAsync({ retentionDays });
      setInput(null);
      toast.success('Plazo guardado. Se aplica en la limpieza de esta noche.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar el plazo.');
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Cuánto se guardan</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <Label htmlFor="retention-days">Días que se guarda cada envío</Label>
            <Input
              id="retention-days"
              className="w-32"
              type="number"
              inputMode="numeric"
              min={WEBHOOK_RETENTION_MIN_DAYS}
              max={WEBHOOK_RETENTION_MAX_DAYS}
              value={value}
              disabled={!canEdit}
              aria-invalid={invalid}
              onChange={(e) => setInput(e.target.value)}
            />
          </div>
          <Button
            disabled={!canEdit || invalid || days === data.retentionDays || update.isPending}
            onClick={() => void save(days)}
          >
            Guardar
          </Button>
          {data.customDays !== null && (
            <Button
              variant="outline"
              disabled={!canEdit || update.isPending}
              onClick={() => void save(null)}
            >
              Volver a {plural(data.serverDays, 'día', 'días')}
            </Button>
          )}
        </div>
        <p className={`text-xs ${invalid ? 'text-destructive' : 'text-muted-foreground'}`}>
          Entre {WEBHOOK_RETENTION_MIN_DAYS} y {formatCount(WEBHOOK_RETENTION_MAX_DAYS)} días. Cada
          negocio ve este plazo en su página de envíos.
          {data.customDays === null ? ' Ahora se usa el configurado en el servidor.' : ''}
        </p>
        {!canEdit && (
          <p className="text-muted-foreground text-xs">Solo un super admin puede cambiarlo.</p>
        )}
      </CardContent>
    </Card>
  );
}

/** Tamaño en disco, negocios con más envíos y las últimas limpiezas. */
export function StorageSection() {
  const { data } = useAdminWebhookStorage();
  if (!data) return null;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle>Quién ocupa más</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <p>
            Los envíos ocupan <strong>{formatBytes(data.tableBytes)}</strong> en disco.
          </p>
          {data.topTenants.length === 0 ? (
            <p className="text-muted-foreground">No hay envíos guardados.</p>
          ) : (
            <ol className="divide-y">
              {data.topTenants.map((t) => (
                <li key={t.tenantId} className="flex justify-between gap-3 py-1.5">
                  <Link href={`/admin/tenants/${t.tenantId}`} className="truncate hover:underline">
                    {t.tenantName}
                  </Link>
                  <span className="text-muted-foreground shrink-0">
                    {plural(t.deliveries, 'envío', 'envíos')}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Últimas limpiezas</CardTitle>
        </CardHeader>
        <CardContent className="text-sm">
          {data.runs.length === 0 ? (
            <p className="text-muted-foreground">Todavía no hay ninguna.</p>
          ) : (
            <ul className="divide-y">
              {data.runs.map((r, i) => (
                <li key={`${r.at}-${i}`} className="py-1.5">
                  <span>
                    {formatSpainDateTime(r.at)} · {r.automatic ? 'nocturna' : 'a mano'}
                  </span>
                  {r.error ? (
                    <span className="text-destructive block break-words">Falló: {r.error}</span>
                  ) : (
                    <span className="text-muted-foreground block">
                      {plural(r.deleted, 'envío borrado', 'envíos borrados')} (de más de{' '}
                      {r.retentionDays} días)
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

const PROVIDER_LABELS = { stripe: 'Stripe', gocardless: 'GoCardless' } as const;

/** Avisos que nos mandan las pasarelas de pago, ya procesados. */
export function IncomingEvents() {
  const { data } = useAdminWebhookStorage();
  if (!data) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Avisos recibidos de las pasarelas</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-muted-foreground">
          Se anotan para no procesar dos veces el mismo y se borran a los 30 días.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          {data.incoming.map((p) => (
            <div key={p.provider} className="rounded-md border p-3">
              <p className="font-medium">{PROVIDER_LABELS[p.provider]}</p>
              <p>
                {formatCount(p.last24h)} en 24 h · {formatCount(p.last7d)} en 7 días ·{' '}
                {formatCount(p.total)} guardados
              </p>
              <p className="text-muted-foreground text-xs">
                {p.lastReceivedAt
                  ? `El último, el ${formatSpainDateTime(p.lastReceivedAt)}`
                  : 'Ninguno todavía'}
              </p>
              {p.unfinished > 0 && (
                <p className="text-destructive text-xs">
                  {plural(p.unfinished, 'aviso sin terminar', 'avisos sin terminar')} de procesar.
                </p>
              )}
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
