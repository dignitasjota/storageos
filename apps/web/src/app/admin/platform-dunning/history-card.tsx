'use client';

import { DUNNING_HISTORY_STEP_LABELS } from '@storageos/shared';
import { History } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';

import type { DunningHistoryItemDto, DunningHistoryStep } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { useDunningHistory, type DunningHistoryFilters } from '@/lib/admin/dunning-hooks';
import { formatDateTime, formatEur } from '@/lib/format';

const DELIVERY: Record<DunningHistoryItemDto['delivery'], { label: string; cls: string }> = {
  delivered: {
    label: 'Entregado',
    cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
  },
  partial: {
    label: 'Llegó a parte',
    cls: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
  },
  not_delivered: {
    label: 'No llegó',
    cls: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300',
  },
  unknown: { label: 'Sin datos', cls: 'bg-muted text-muted-foreground' },
};

const RECIPIENT_STATUS: Record<string, string> = {
  delivered: 'entregado',
  sent: 'enviado',
  bounced: 'rebotado',
  failed: 'falló',
  suppressed: 'bloqueado',
  unknown: 'sin datos',
};

/** Lo que ha hecho el escalado: cada aviso con su importe, a quién y si le llegó. */
export function DunningHistoryCard() {
  const [step, setStep] = useState<DunningHistoryStep | 'all'>('all');
  const [delivery, setDelivery] = useState<'all' | 'delivered' | 'not_delivered'>('all');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => clearTimeout(t);
  }, [searchInput]);

  const filters: DunningHistoryFilters = {
    ...(step !== 'all' ? { step } : {}),
    ...(delivery !== 'all' ? { delivery } : {}),
    ...(search ? { search } : {}),
  };
  const history = useDunningHistory(filters);
  const items = history.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <History className="size-4" aria-hidden /> Historial de envíos
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          Cada recordatorio y suspensión, con lo que se reclamaba, a quién se envió y si le llegó
          (según «Correos enviados»).
        </p>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="grid gap-2 sm:grid-cols-3">
          <Input
            placeholder="Buscar tenant"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            aria-label="Buscar tenant"
          />
          <Select value={step} onValueChange={(v) => setStep(v as DunningHistoryStep | 'all')}>
            <SelectTrigger aria-label="Paso">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todos los pasos</SelectItem>
              {(Object.keys(DUNNING_HISTORY_STEP_LABELS) as DunningHistoryStep[]).map((s) => (
                <SelectItem key={s} value={s}>
                  {DUNNING_HISTORY_STEP_LABELS[s]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={delivery} onValueChange={(v) => setDelivery(v as typeof delivery)}>
            <SelectTrigger aria-label="Entrega">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todas las entregas</SelectItem>
              <SelectItem value="delivered">Le llegó</SelectItem>
              <SelectItem value="not_delivered">No le llegó</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {history.isError ? (
          <AdminError
            message="No se ha podido cargar el historial."
            onRetry={() => void history.refetch()}
          />
        ) : history.isLoading ? (
          <Skeleton className="h-32 w-full" />
        ) : items.length === 0 ? (
          <p className="py-4 text-center text-sm text-muted-foreground">
            {Object.keys(filters).length ? 'Nada con estos filtros.' : 'Aún no se ha enviado nada.'}
          </p>
        ) : (
          <ul className="divide-y rounded-md border">
            {items.map((i) => (
              <li key={i.id} className="space-y-1 px-3 py-2 text-sm">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="min-w-0">
                    <Link
                      href={`/admin/tenants/${i.tenantId}?tab=payments`}
                      className="font-medium hover:underline"
                    >
                      {i.tenantName}
                    </Link>{' '}
                    <span className="text-muted-foreground">
                      · {DUNNING_HISTORY_STEP_LABELS[i.step]}
                    </span>
                  </span>
                  <span className={`rounded-full px-2 py-0.5 text-xs ${DELIVERY[i.delivery].cls}`}>
                    {DELIVERY[i.delivery].label}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  {formatDateTime(i.sentAt)}
                  {i.amount != null ? ` · ${formatEur(i.amount)}` : ''}
                </p>
                {i.recipients.length > 0 && (
                  <p className="break-all text-xs text-muted-foreground">
                    {i.recipients
                      .map(
                        (r) =>
                          `${r.email} (${RECIPIENT_STATUS[r.status] ?? r.status}${r.error ? `: ${r.error}` : ''})`,
                      )
                      .join(' · ')}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
        {history.hasNextPage && (
          <div className="flex justify-center">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void history.fetchNextPage()}
              disabled={history.isFetchingNextPage}
            >
              {history.isFetchingNextPage ? 'Cargando…' : 'Cargar más'}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
