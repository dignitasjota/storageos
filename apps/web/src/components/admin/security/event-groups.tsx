'use client';

import { formatSpainDateTime, type SecurityEventGroupBy } from '@storageos/shared';
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react';
import { useState } from 'react';

import { BlockButton } from './block-button';
import { EventTypeBadge, MiniEventList, PeopleList, TenantLink } from './event-parts';

import type { SecurityEventGroupDto } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { Button } from '@/components/ui/button';
import {
  useSecurityEventGroupDetail,
  useSecurityEventGroups,
  type SecurityEventFilters,
} from '@/lib/admin/security-hooks';

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

/** Una fila por IP o por email, que se despliega. */
export function EventGroups({
  by,
  filters,
}: {
  by: SecurityEventGroupBy;
  filters: SecurityEventFilters;
}) {
  const groups = useSecurityEventGroups(by, filters);
  const [open, setOpen] = useState<string | null>(null);

  if (groups.isError) {
    return (
      <AdminError
        message="No se pudieron cargar los eventos."
        onRetry={() => void groups.refetch()}
      />
    );
  }
  if (!groups.data) {
    return (
      <div className="flex h-[40vh] items-center justify-center">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }
  const items = groups.data.pages.flatMap((p) => p.items);
  if (items.length === 0) {
    return (
      <div className="rounded-md border bg-card px-4 py-12 text-center text-sm text-muted-foreground">
        No hay eventos con los filtros seleccionados.
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <ul className="space-y-2">
        {items.map((group) => (
          <li key={group.key} className="rounded-md border bg-card">
            <div className="flex flex-wrap items-start justify-between gap-2 p-3">
              <button
                type="button"
                className="flex min-w-0 flex-1 items-start gap-2 text-left"
                aria-expanded={open === group.key}
                onClick={() => setOpen(open === group.key ? null : group.key)}
              >
                {open === group.key ? (
                  <ChevronDown className="mt-1 size-4 shrink-0" />
                ) : (
                  <ChevronRight className="mt-1 size-4 shrink-0" />
                )}
                <span className="min-w-0 space-y-1">
                  <span className="block break-all font-mono text-sm">{group.key}</span>
                  <span className="block text-xs text-muted-foreground">
                    {summaryOf(by, group)}
                  </span>
                  <span className="flex flex-wrap gap-1">
                    {group.types.map((t) => (
                      <EventTypeBadge key={t.eventType} type={t.eventType} count={t.count} />
                    ))}
                  </span>
                </span>
              </button>
              <BlockButton kind={by} value={group.key} label="Bloquear" />
            </div>
            {open === group.key && (
              <div className="border-t p-3">
                <GroupDetail by={by} groupKey={group.key} filters={filters} />
              </div>
            )}
          </li>
        ))}
      </ul>
      {groups.hasNextPage && (
        <Button
          variant="outline"
          size="sm"
          disabled={groups.isFetchingNextPage}
          onClick={() => void groups.fetchNextPage()}
        >
          Cargar más
        </Button>
      )}
    </div>
  );
}

function summaryOf(by: SecurityEventGroupBy, g: SecurityEventGroupDto): string {
  const against =
    by === 'ip'
      ? g.distinctEmails > 0
        ? ` contra ${plural(g.distinctEmails, 'email', 'emails')}`
        : ''
      : g.distinctIps > 0
        ? ` desde ${plural(g.distinctIps, 'IP', 'IP')}`
        : '';
  const tenants =
    g.distinctTenants > 0 ? ` de ${plural(g.distinctTenants, 'negocio', 'negocios')}` : '';
  const when =
    g.firstAt === g.lastAt
      ? formatSpainDateTime(g.lastAt)
      : `entre el ${formatSpainDateTime(g.firstAt)} y el ${formatSpainDateTime(g.lastAt)}`;
  return `${plural(g.count, 'evento', 'eventos')}${against}${tenants}, ${when}`;
}

function GroupDetail({
  by,
  groupKey,
  filters,
}: {
  by: SecurityEventGroupBy;
  groupKey: string;
  filters: SecurityEventFilters;
}) {
  const detail = useSecurityEventGroupDetail(by, groupKey, filters);
  if (detail.isError) {
    return (
      <AdminError message="No se pudo cargar el detalle." onRetry={() => void detail.refetch()} />
    );
  }
  if (!detail.data) return <Loader2 className="size-4 animate-spin text-muted-foreground" />;
  const { tenants, people, browsers, related, events, total } = detail.data;
  return (
    <div className="space-y-3 text-xs">
      {tenants.length > 0 && (
        <p className="flex flex-wrap gap-x-3">
          <span className="font-medium">Negocios:</span>
          {tenants.map((t) => (
            <TenantLink key={t.id} id={t.id} name={t.name} />
          ))}
        </p>
      )}
      <div>
        <p className="font-medium">Cuentas</p>
        <PeopleList people={people} />
      </div>
      {related.length > 0 && (
        <div>
          <p className="font-medium">
            {by === 'ip' ? 'Emails que probó' : 'IP desde las que llegó'}
          </p>
          <ul>
            {related.map((r) => (
              <li key={r.value} className="flex flex-wrap items-center gap-1">
                <span className="break-all">{r.value}</span>
                <span className="text-muted-foreground">×{r.count}</span>
                <BlockButton kind={by === 'ip' ? 'email' : 'ip'} value={r.value} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {browsers.length > 0 && (
        <div>
          <p className="font-medium">Navegadores</p>
          <ul>
            {browsers.map((b) => (
              <li key={b.userAgent} className="break-all">
                {b.userAgent} <span className="text-muted-foreground">×{b.count}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="space-y-1">
        <p className="font-medium">
          {total > events.length ? `Los ${events.length} últimos de ${total}` : 'Eventos'}
        </p>
        <MiniEventList events={events} />
      </div>
    </div>
  );
}
