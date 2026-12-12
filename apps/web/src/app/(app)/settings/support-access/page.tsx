'use client';

import { auditActionLabel, auditEntityHref, type SupportAccessDto } from '@storageos/shared';
import { ChevronDown, ChevronRight, ExternalLink, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';

import { SettingsHeader } from '../settings-header';

import { SectionError } from '@/components/dashboard/section-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { useSupportAccess } from '@/lib/audit/hooks';
import { formatDateTime } from '@/lib/format';

export default function SupportAccessPage() {
  const { data, isLoading, isError, refetch, hasNextPage, fetchNextPage, isFetchingNextPage } =
    useSupportAccess();
  const items = data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <div className="space-y-6">
      <SettingsHeader
        title="Accesos del soporte"
        description="Cada vez que el soporte de TrasterOS ha entrado en tu cuenta, si podía hacer cambios y cuáles quedaron registrados."
      />
      <Card>
        <CardContent className="pt-6 text-sm">
          {isError && items.length === 0 ? (
            <SectionError onRetry={() => void refetch()} />
          ) : isLoading ? (
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          ) : items.length === 0 ? (
            <p className="py-4 text-center text-muted-foreground">
              El soporte no ha entrado en tu cuenta.
            </p>
          ) : (
            <ul className="divide-y">
              {items.map((s) => (
                <Access key={s.id} session={s} />
              ))}
            </ul>
          )}
          {hasNextPage && (
            <div className="pt-3 text-center">
              <Button
                variant="outline"
                size="sm"
                disabled={isFetchingNextPage}
                onClick={() => void fetchNextPage()}
              >
                Ver más
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function Access({ session: s }: { session: SupportAccessDto }) {
  const [open, setOpen] = useState(false);
  const count = s.changesCount;
  return (
    <li className="space-y-1.5 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{formatDateTime(s.startedAt)}</span>
        <Badge variant="outline">{s.readOnly ? 'Solo lectura' : 'Con permiso para cambiar'}</Badge>
        {!s.endedAt && <Badge>Abierto ahora</Badge>}
      </div>
      <p className="text-xs text-muted-foreground">
        {s.endedAt
          ? `Terminó el ${formatDateTime(s.endedAt)}`
          : `Termina como muy tarde el ${formatDateTime(s.expiresAt)}`}
        {s.asUserName ? ` · entró como ${s.asUserName}` : ''}
      </p>
      {count > 0 ? (
        <>
          <button
            type="button"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            className="flex min-h-9 items-center gap-1 text-sm font-medium text-primary"
          >
            {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
            {count === 1 ? '1 cambio registrado' : `${count} cambios registrados`}
          </button>
          {open && (
            <ul className="space-y-1 border-l pl-3">
              {s.changes.map((c) => {
                const href = auditEntityHref(c.entityType, c.entityId);
                return (
                  <li key={c.id} className="flex flex-wrap items-center gap-x-2 text-xs">
                    <span className="text-muted-foreground">{formatDateTime(c.createdAt)}</span>
                    <span>{auditActionLabel(c.action)}</span>
                    {href && (
                      <Link
                        href={href}
                        className="inline-flex items-center gap-1 text-primary hover:underline"
                      >
                        Ver <ExternalLink className="size-3" aria-hidden />
                      </Link>
                    )}
                  </li>
                );
              })}
              {count > s.changes.length && (
                <li className="text-xs text-muted-foreground">
                  Y {count - s.changes.length} más, en Registro de actividad.
                </li>
              )}
            </ul>
          )}
        </>
      ) : (
        <p className="text-xs text-muted-foreground">
          {s.readOnly
            ? 'Solo pudo mirar.'
            : s.withoutDetail
              ? 'De este acceso no se guardó el detalle de los cambios.'
              : 'No consta ningún cambio en el registro.'}
        </p>
      )}
    </li>
  );
}
