'use client';

import {
  formatSpainDateTime,
  SECURITY_EVENT_LABELS,
  spainDayRange,
  securityReasonLabel,
  type SecurityEventTypeValue,
} from '@storageos/shared';
import { ChevronDown, ChevronRight, Download, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Fragment, Suspense, useEffect, useState } from 'react';
import { toast } from 'sonner';

import type { SecurityEventDto } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { BlockButton } from '@/components/admin/security/block-button';
import { EventDetail } from '@/components/admin/security/event-detail';
import { EventGroups } from '@/components/admin/security/event-groups';
import { detailOf, EventTypeBadge } from '@/components/admin/security/event-parts';
import { OptionalDateSelect } from '@/components/optional-date-select';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { adminFetchAllPages, EXPORT_MAX_ROWS } from '@/lib/admin/api';
import { useAdminSecurityEvents } from '@/lib/admin/hooks';
import { downloadCsv } from '@/lib/csv';
import { useDebouncedSearch } from '@/lib/pagination';

const EVENT_TYPES = Object.keys(SECURITY_EVENT_LABELS) as SecurityEventTypeValue[];

const VIEWS = [
  { value: 'lista', label: 'Uno a uno' },
  { value: 'ip', label: 'Por IP' },
  { value: 'email', label: 'Por email' },
] as const;
type View = (typeof VIEWS)[number]['value'];

/** Solo se filtra con una IP completa: el API compara la dirección exacta. */
function isIp(value: string): boolean {
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(value)) {
    return value.split('.').every((n) => Number(n) <= 255);
  }
  if (!value.includes(':') || !/^[0-9a-f:.]+$/i.test(value)) return false;
  try {
    new URL(`http://[${value}]`);
    return true;
  } catch {
    return false;
  }
}

export default function AdminSecurityEventsPage() {
  return (
    <Suspense>
      <SecurityEvents />
    </Suspense>
  );
}

/**
 * Eventos de seguridad de toda la plataforma. Admite `?ip=`, `?email=` y
 * `?vista=ip|email`: es donde caen los enlaces de las alertas.
 */
function SecurityEvents() {
  const search = useSearchParams();
  const urlIp = search.get('ip') ?? '';
  const urlEmail = search.get('email') ?? '';
  const urlView = search.get('vista');
  const [view, setView] = useState<View>('lista');
  const [eventType, setEventType] = useState<SecurityEventTypeValue | undefined>();
  const [emailInput, emailAttempted, setEmailInput] = useDebouncedSearch();
  const [ipInput, ipAddress, setIpInput] = useDebouncedSearch();
  const [exporting, setExporting] = useState(false);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [cursor, setCursor] = useState<string | undefined>();
  const [cursorStack, setCursorStack] = useState<Array<string | undefined>>([undefined]);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    setIpInput(urlIp);
    setEmailInput(urlEmail);
    setCursor(undefined);
    setCursorStack([undefined]);
  }, [urlIp, urlEmail, setIpInput, setEmailInput]);

  useEffect(() => {
    setView(urlView === 'ip' || urlView === 'email' ? urlView : 'lista');
  }, [urlView]);

  const baseFilters: Record<string, string> = {
    ...(eventType ? { eventType } : {}),
    ...(emailAttempted ? { emailAttempted } : {}),
    ...(isIp(ipAddress) ? { ipAddress } : {}),
    ...spainDayRange(fromDate, toDate),
  };
  const filters = { ...baseFilters, ...(cursor ? { cursor } : {}), limit: 50 };
  const incompleteIp = ipAddress !== '' && !isIp(ipAddress);

  const events = useAdminSecurityEvents(filters);
  // El negocio de lo que traía el enlace, si todos los eventos son del mismo.
  const linkedTenants = new Map(
    (urlIp || urlEmail ? (events.data?.items ?? []) : [])
      .filter((ev) => ev.tenantId)
      .map((ev) => [ev.tenantId!, ev.tenantName]),
  );

  function resetCursor() {
    setCursor(undefined);
    setCursorStack([undefined]);
  }

  function onNextPage() {
    if (!events.data?.nextCursor) return;
    setCursorStack((s) => [...s, events.data!.nextCursor!]);
    setCursor(events.data.nextCursor);
  }

  function onPrevPage() {
    setCursorStack((s) => {
      if (s.length <= 1) return s;
      const next = s.slice(0, -1);
      const top = next[next.length - 1];
      setCursor(top);
      return next;
    });
  }

  async function exportCsv() {
    setExporting(true);
    try {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(baseFilters)) params.set(key, value);
      const { items, truncated } = await adminFetchAllPages<SecurityEventDto>(
        '/admin/security-events',
        params,
      );
      writeCsv(items);
      if (truncated) toast.warning(`Exportadas solo las ${EXPORT_MAX_ROWS} filas más recientes.`);
    } catch {
      toast.error('No se ha podido exportar.');
    } finally {
      setExporting(false);
    }
  }

  function writeCsv(items: SecurityEventDto[]) {
    const rows: (string | number)[][] = [
      ['Fecha (España)', 'Tipo', 'Email', 'Negocio', 'IP', 'Motivo', 'Detalle'],
    ];
    for (const ev of items) {
      rows.push([
        formatSpainDateTime(ev.occurredAt),
        SECURITY_EVENT_LABELS[ev.eventType] ?? ev.eventType,
        ev.emailAttempted ?? '',
        ev.tenantName ?? ev.tenantSlugAttempted ?? '',
        ev.ipAddress ?? '',
        ev.reason ? securityReasonLabel(ev.reason) : '',
        detailOf(ev),
      ]);
    }
    downloadCsv('eventos-seguridad.csv', rows);
  }

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Eventos de seguridad</h1>
          <p className="text-sm text-muted-foreground">
            Entradas fallidas (panel admin, equipos y área de clientes), límites de peticiones,
            bloqueos y sesiones sospechosas. Horas de España.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={exportCsv} disabled={exporting}>
          <Download className="mr-1 size-4" /> Exportar CSV
        </Button>
      </div>

      {(urlIp || urlEmail) && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 bg-card p-3">
          <span className="min-w-0 break-all text-sm">
            Eventos de <code className="font-mono">{urlIp || urlEmail}</code>
          </span>
          <BlockButton
            kind={urlIp ? 'ip' : 'email'}
            value={urlIp || urlEmail}
            label={urlIp ? 'Bloquear la IP' : 'Bloquear el email'}
          />
          {[...linkedTenants].slice(0, 3).map(([id, name]) => (
            <Button key={id} variant="outline" size="sm" asChild>
              <Link href={`/admin/tenants/${id}`}>Ver negocio: {name}</Link>
            </Button>
          ))}
          <Button variant="ghost" size="sm" asChild>
            <Link href="/admin/security-events">Ver todo</Link>
          </Button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 rounded-md border bg-card p-4 md:grid-cols-3">
        <div className="space-y-1">
          <Label className="text-xs">Tipo de evento</Label>
          <Select
            value={eventType ?? 'all'}
            onValueChange={(v) => {
              setEventType(v === 'all' ? undefined : (v as SecurityEventTypeValue));
              resetCursor();
            }}
          >
            <SelectTrigger aria-label="Tipo de evento">
              <SelectValue placeholder="Todos" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todos</SelectItem>
              {EVENT_TYPES.map((t) => (
                <SelectItem key={t} value={t}>
                  {SECURITY_EVENT_LABELS[t]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label className="text-xs">Email intentado</Label>
          <Input
            aria-label="Email intentado"
            value={emailInput}
            onChange={(e) => {
              setEmailInput(e.target.value);
              resetCursor();
            }}
            placeholder="Parte del email"
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs">IP exacta</Label>
          <Input
            aria-label="IP exacta"
            value={ipInput}
            onChange={(e) => {
              setIpInput(e.target.value);
              resetCursor();
            }}
            placeholder="203.0.113.42"
          />
          {incompleteIp && (
            <p className="text-xs text-amber-600 dark:text-amber-400">
              IP incompleta: todavía no se filtra por ella.
            </p>
          )}
        </div>
        <div className="space-y-1">
          <Label className="text-xs">Desde</Label>
          <OptionalDateSelect
            value={fromDate}
            onChange={(v) => {
              setFromDate(v);
              resetCursor();
            }}
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs">Hasta (incluido)</Label>
          <OptionalDateSelect
            value={toDate}
            onChange={(v) => {
              setToDate(v);
              resetCursor();
            }}
          />
        </div>
      </div>

      <div className="flex flex-wrap gap-2" role="group" aria-label="Cómo ver los eventos">
        {VIEWS.map((v) => (
          <Button
            key={v.value}
            size="sm"
            variant={view === v.value ? 'default' : 'outline'}
            aria-pressed={view === v.value}
            onClick={() => setView(v.value)}
          >
            {v.label}
          </Button>
        ))}
      </div>

      {view !== 'lista' ? (
        <EventGroups by={view} filters={baseFilters} />
      ) : events.isError ? (
        <AdminError
          message="No se pudieron cargar los eventos."
          onRetry={() => void events.refetch()}
        />
      ) : !events.data ? (
        <div className="flex h-[40vh] items-center justify-center">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      ) : events.data.items.length === 0 ? (
        <div className="rounded-md border bg-card px-4 py-12 text-center text-sm text-muted-foreground">
          No hay eventos con los filtros seleccionados.
        </div>
      ) : (
        <div className="overflow-hidden rounded-md border bg-card">
          <ul className="divide-y md:hidden">
            {events.data.items.map((ev) => (
              <li key={ev.id} className="space-y-2 p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <EventTypeBadge type={ev.eventType} />
                  <span className="text-xs text-muted-foreground">
                    {formatSpainDateTime(ev.occurredAt)}
                  </span>
                </div>
                {ev.emailAttempted && <p className="break-all">{ev.emailAttempted}</p>}
                {ev.ipAddress && <p className="break-all font-mono text-xs">{ev.ipAddress}</p>}
                {ev.reason && (
                  <p className="text-xs text-muted-foreground">{securityReasonLabel(ev.reason)}</p>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  {ev.ipAddress && (
                    <BlockButton kind="ip" value={ev.ipAddress} label="Bloquear IP" />
                  )}
                  {ev.emailAttempted && (
                    <BlockButton kind="email" value={ev.emailAttempted} label="Bloquear email" />
                  )}
                  {ev.tenantId && (
                    <Button variant="outline" size="sm" asChild>
                      <Link href={`/admin/tenants/${ev.tenantId}`}>Ver negocio</Link>
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-expanded={open === ev.id}
                    onClick={() => setOpen(open === ev.id ? null : ev.id)}
                  >
                    {open === ev.id ? 'Ocultar' : 'Detalle'}
                  </Button>
                </div>
                {open === ev.id && <EventDetail id={ev.id} />}
              </li>
            ))}
          </ul>
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-sm">
              <thead className="bg-muted/40 text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 text-left font-medium">Fecha</th>
                  <th className="px-3 py-2 text-left font-medium">Tipo</th>
                  <th className="px-3 py-2 text-left font-medium">Email</th>
                  <th className="px-3 py-2 text-left font-medium">Negocio</th>
                  <th className="px-3 py-2 text-left font-medium">IP</th>
                  <th className="px-3 py-2 text-left font-medium">Motivo</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {events.data.items.map((ev) => (
                  <Fragment key={ev.id}>
                    <tr className="hover:bg-accent/30">
                      <td className="whitespace-nowrap px-3 py-2 text-xs text-muted-foreground">
                        <button
                          type="button"
                          className="flex items-center gap-1"
                          aria-expanded={open === ev.id}
                          aria-label={`Detalle del evento del ${formatSpainDateTime(ev.occurredAt)}`}
                          onClick={() => setOpen(open === ev.id ? null : ev.id)}
                        >
                          {open === ev.id ? (
                            <ChevronDown className="size-3" />
                          ) : (
                            <ChevronRight className="size-3" />
                          )}
                          {formatSpainDateTime(ev.occurredAt)}
                        </button>
                      </td>
                      <td className="px-3 py-2">
                        <EventTypeBadge type={ev.eventType} />
                      </td>
                      <td className="px-3 py-2">
                        {ev.emailAttempted ? (
                          <span className="flex items-center gap-1">
                            <span className="max-w-[240px] truncate" title={ev.emailAttempted}>
                              {ev.emailAttempted}
                            </span>
                            <BlockButton kind="email" value={ev.emailAttempted} />
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {ev.tenantId ? (
                          <Link
                            href={`/admin/tenants/${ev.tenantId}`}
                            className="text-primary hover:underline"
                          >
                            {ev.tenantName}
                          </Link>
                        ) : (
                          (ev.tenantSlugAttempted ?? '—')
                        )}
                      </td>
                      <td className="px-3 py-2 font-mono text-xs">
                        {ev.ipAddress ? (
                          <span className="flex items-center gap-1">
                            {ev.ipAddress}
                            <BlockButton kind="ip" value={ev.ipAddress} />
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="px-3 py-2 text-xs text-muted-foreground">
                        {securityReasonLabel(ev.reason)}
                      </td>
                    </tr>
                    {open === ev.id && (
                      <tr className="bg-muted/20">
                        <td colSpan={6} className="px-3 py-2">
                          <EventDetail id={ev.id} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex items-center justify-between border-t bg-muted/20 px-3 py-2 text-xs">
            <span className="text-muted-foreground">
              {events.data.items.length === 1
                ? '1 evento en esta página'
                : `${events.data.items.length} eventos en esta página`}
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={onPrevPage}
                disabled={cursorStack.length <= 1}
              >
                Anterior
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={onNextPage}
                disabled={!events.data.nextCursor}
              >
                Siguiente
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
