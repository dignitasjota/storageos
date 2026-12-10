'use client';

import {
  ADMIN_ALERT_CHANNELS,
  ADMIN_ALERT_CHANNEL_LABELS,
  ADMIN_ALERT_TYPES,
  ADMIN_ALERT_TYPE_INFO,
  type AdminAlertChannel,
} from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';

import { AdminError } from '@/components/admin/admin-error';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { useAlertHistory } from '@/lib/admin/alert-center-hooks';
import { formatDateTime } from '@/lib/format';

/** Los tipos de la tabla más los que solo existen en el historial. */
const KINDS: [string, string][] = [
  ...ADMIN_ALERT_TYPES.map((t): [string, string] => [t, ADMIN_ALERT_TYPE_INFO[t].label]),
  ['seo', 'Avisos de SEO por correo'],
  ['test', 'Prueba'],
  ['other', 'Otro'],
];
const KIND_LABEL: Record<string, string> = Object.fromEntries(KINDS);

const SELECT_CLASS =
  'h-9 rounded-md border border-input bg-background px-2 text-base sm:text-sm max-w-full';

/** Los avisos enviados, con filtros: «¿me avisó o no me avisó?». */
export function HistoryCard() {
  const [kind, setKind] = useState('');
  const [channel, setChannel] = useState('');
  const [failed, setFailed] = useState(false);
  const log = useAlertHistory({ kind, channel, failed });
  const items = log.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <Card className="max-w-3xl">
      <CardHeader>
        <CardTitle className="text-base">Avisos enviados</CardTitle>
        <CardDescription>
          Por email, chat y móvil. Se guardan 180 días (los de seguridad, 90).
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Tipo de aviso"
            value={kind}
            onChange={(e) => setKind(e.target.value)}
            className={SELECT_CLASS}
          >
            <option value="">Todos los avisos</option>
            {KINDS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <select
            aria-label="Canal"
            value={channel}
            onChange={(e) => setChannel(e.target.value)}
            className={SELECT_CLASS}
          >
            <option value="">Todos los canales</option>
            {ADMIN_ALERT_CHANNELS.map((c) => (
              <option key={c} value={c}>
                {ADMIN_ALERT_CHANNEL_LABELS[c]}
              </option>
            ))}
          </select>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={failed} onCheckedChange={(v) => setFailed(v === true)} />
            Solo los fallidos
          </label>
        </div>
        {log.isLoading ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : !log.data ? (
          <AdminError
            onRetry={() => void log.refetch()}
            message="No se ha podido cargar el historial."
          />
        ) : items.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {kind || channel || failed
              ? 'No hay ningún aviso con esos filtros.'
              : 'Todavía no se ha enviado ninguno.'}
          </p>
        ) : (
          <>
            <ul className="divide-y text-sm">
              {items.map((l) => (
                <li key={l.id} className="flex flex-wrap items-start justify-between gap-2 py-2">
                  <div className="min-w-0">
                    <p className="break-words">{l.summary}</p>
                    <p className="text-xs text-muted-foreground">
                      {KIND_LABEL[l.kind] ?? l.kind} ·{' '}
                      {ADMIN_ALERT_CHANNEL_LABELS[l.channel as AdminAlertChannel] ?? l.channel}
                      {l.authorName && ` · lo lanzó ${l.authorName}`}
                      {l.channel === 'email' && l.target && (
                        <>
                          {' · '}
                          <Link
                            href={`/admin/email-log?address=${encodeURIComponent(l.target)}`}
                            className="text-primary hover:underline"
                          >
                            ver sus correos
                          </Link>
                        </>
                      )}
                      {!l.ok && l.error && <span className="text-destructive"> · {l.error}</span>}
                    </p>
                  </div>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {formatDateTime(l.createdAt)}
                    {!l.ok && <span className="ml-1 text-destructive">✕</span>}
                  </span>
                </li>
              ))}
            </ul>
            {log.hasNextPage && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => void log.fetchNextPage()}
                disabled={log.isFetchingNextPage}
              >
                Cargar más
              </Button>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
