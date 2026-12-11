'use client';

import {
  spainDayRange,
  formatAuditChanges,
  formatAuditDate,
  SUPER_ADMIN_AUDIT_GROUPS,
  superAdminAuditLabel,
  superAdminAuditTone,
  type SuperAdminAuditLogDto,
} from '@storageos/shared';
import { Download, Loader2, X } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { adminFetchAllPages, EXPORT_MAX_ROWS } from '@/lib/admin/api';
import { useAdminAuthStore } from '@/lib/admin/auth-store';
import { useAdminAuditLogs, useAdminAuditTenants, useAdminSuperAdmins } from '@/lib/admin/hooks';
import { downloadCsv } from '@/lib/csv';
import { useDebouncedSearch } from '@/lib/pagination';

/** Una línea por dato, en vez del JSON en bruto. */
function ChangesDetail({ changes }: { changes: unknown }) {
  const lines = formatAuditChanges(changes);
  if (lines.length === 0) return <>—</>;
  return (
    <details>
      <summary className="cursor-pointer">
        {lines.length === 1 ? '1 dato' : `${lines.length} datos`}
      </summary>
      <dl className="mt-1 space-y-0.5">
        {lines.map((line, i) => (
          <div key={`${line.label}-${i}`} className="flex flex-wrap gap-x-2">
            <dt className="font-medium">{line.label}:</dt>
            <dd className="min-w-0 break-words">{line.value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

/** Sobre quién o qué se actuó. */
function Subject({ log }: { log: SuperAdminAuditLogDto }) {
  const other = log.targetName && log.targetName !== log.targetTenantName ? log.targetName : null;
  if (!log.targetTenantId && !other) return <span className="text-muted-foreground">—</span>;
  return (
    <div className="flex flex-col">
      {other && <span className="break-words">{other}</span>}
      {log.targetTenantId && (
        <Link
          href={`/admin/tenants/${log.targetTenantId}`}
          className="text-primary underline-offset-2 hover:underline"
        >
          {log.targetTenantName ?? 'Tenant'}
          {log.targetTenantGone ? ' (de baja)' : ''}
        </Link>
      )}
    </div>
  );
}

function Author({ log }: { log: SuperAdminAuditLogDto }) {
  if (!log.superAdminFullName) {
    return <span className="text-xs text-muted-foreground">Sin autor (sistema)</span>;
  }
  return (
    <div className="flex flex-col">
      <span>{log.superAdminFullName}</span>
      <span className="break-all text-xs text-muted-foreground">{log.superAdminEmail}</span>
    </div>
  );
}

/**
 * Registro de acciones del super admin, con filtros por acción, super admin,
 * tenant y días completos en hora de España. Paginación por cursor (50 por
 * defecto). El rol soporte solo ve sus propias acciones.
 */
export default function AdminAuditLogsPage() {
  const isSuperadmin = useAdminAuthStore((s) => s.superAdmin?.role) === 'superadmin';
  const [action, setAction] = useState<string | undefined>();
  const [superAdminId, setSuperAdminId] = useState<string | undefined>();
  const [tenantId, setTenantId] = useState<string | null>(null);
  const [tenantName, setTenantName] = useState('');
  const [tenantInput, tenantQuery, setTenantInput] = useDebouncedSearch();
  const tenantResults = useAdminAuditTenants({ search: tenantId ? '' : tenantQuery });
  // Llegando con `?tenant=`, falta su nombre.
  const linkedTenant = useAdminAuditTenants({
    search: '',
    id: tenantId && !tenantName ? tenantId : null,
  });
  const superAdmins = useAdminSuperAdmins();
  const [exporting, setExporting] = useState(false);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [cursorStack, setCursorStack] = useState<Array<string | undefined>>([undefined]);
  const cursor = cursorStack[cursorStack.length - 1];

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const id = params.get('tenant');
    if (id) setTenantId(id);
    const author = params.get('admin');
    if (author) setSuperAdminId(author);
  }, []);

  const invertedRange = !!fromDate && !!toDate && fromDate > toDate;
  const filters = {
    ...(action ? { action } : {}),
    ...(superAdminId && isSuperadmin ? { superAdminId } : {}),
    ...(tenantId ? { targetTenantId: tenantId } : {}),
    ...(invertedRange ? {} : spainDayRange(fromDate, toDate)),
    ...(cursor ? { cursor } : {}),
    limit: 50,
  };

  const logs = useAdminAuditLogs(filters);
  const items = logs.data?.items ?? [];

  function resetCursor() {
    setCursorStack([undefined]);
  }

  function onNextPage() {
    const next = logs.data?.nextCursor;
    if (next) setCursorStack((s) => [...s, next]);
  }

  function onPrevPage() {
    setCursorStack((s) => (s.length > 1 ? s.slice(0, -1) : s));
  }

  async function exportCsv() {
    setExporting(true);
    try {
      const params = new URLSearchParams({ export: 'true' });
      for (const [key, value] of Object.entries(filters)) {
        if (key !== 'cursor' && key !== 'limit') params.set(key, String(value));
      }
      const { items: rows, truncated } = await adminFetchAllPages<SuperAdminAuditLogDto>(
        '/admin/audit-logs',
        params,
      );
      writeCsv(rows);
      if (truncated) toast.warning(`Exportadas solo las ${EXPORT_MAX_ROWS} filas más recientes.`);
    } catch {
      toast.error('No se ha podido exportar.');
    } finally {
      setExporting(false);
    }
  }

  function writeCsv(entries: SuperAdminAuditLogDto[]) {
    const rows: (string | number)[][] = [
      [
        'Fecha (hora de España)',
        'Acción',
        'Código',
        'Admin',
        'Email',
        'Sobre',
        'Tenant',
        'Id del tenant',
        'Detalle',
        'IP',
      ],
    ];
    for (const l of entries) {
      rows.push([
        formatAuditDate(l.occurredAt),
        superAdminAuditLabel(l.action),
        l.action,
        l.superAdminFullName ?? '',
        l.superAdminEmail ?? '',
        l.targetName ?? '',
        l.targetTenantName ?? '',
        l.targetTenantId ?? '',
        formatAuditChanges(l.changes)
          .map((c) => `${c.label}: ${c.value}`)
          .join(' | '),
        l.ipAddress ?? '',
      ]);
    }
    downloadCsv('registro-de-acciones.csv', rows);
  }

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Registro de acciones</h1>
          <p className="text-sm text-muted-foreground">
            {isSuperadmin
              ? 'Lo que han hecho los super admins: accesos, tenants, cobros, catálogo y plataforma.'
              : 'Lo que has hecho tú en el panel. El registro de todo el equipo solo lo ve un superadmin.'}
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={exportCsv}
          disabled={exporting || invertedRange}
        >
          <Download className="mr-1 size-4" /> Exportar CSV
        </Button>
      </div>

      <div
        className={`grid grid-cols-1 gap-3 rounded-md border bg-card p-4 ${
          isSuperadmin ? 'md:grid-cols-5' : 'md:grid-cols-4'
        }`}
      >
        <div className="space-y-1">
          <Label className="text-xs">Acción</Label>
          <Select
            value={action ?? 'all'}
            onValueChange={(v) => {
              setAction(v === 'all' ? undefined : v);
              resetCursor();
            }}
          >
            <SelectTrigger aria-label="Acción">
              <SelectValue placeholder="Todas" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todas</SelectItem>
              {Object.entries(SUPER_ADMIN_AUDIT_GROUPS).map(([group, actions]) => (
                <SelectGroup key={group}>
                  <SelectLabel>{group}</SelectLabel>
                  {Object.entries(actions)
                    .filter(([, info]) => !info.hidden)
                    .map(([key, info]) => (
                      <SelectItem key={key} value={key}>
                        {info.label}
                      </SelectItem>
                    ))}
                </SelectGroup>
              ))}
            </SelectContent>
          </Select>
        </div>
        {isSuperadmin && (
          <div className="space-y-1">
            <Label className="text-xs">Super admin</Label>
            <Select
              value={superAdminId ?? 'all'}
              onValueChange={(v) => {
                setSuperAdminId(v === 'all' ? undefined : v);
                resetCursor();
              }}
            >
              <SelectTrigger aria-label="Super admin">
                <SelectValue placeholder="Todos" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todos</SelectItem>
                <SelectItem value="none">Sin autor (sistema)</SelectItem>
                {(superAdmins.data ?? []).map((a) => (
                  <SelectItem key={a.id} value={a.id}>
                    {a.fullName}
                    {a.role === 'sales' ? ' (comercial)' : a.role === 'support' ? ' (soporte)' : ''}
                    {a.isActive ? '' : ' · desactivado'}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <div className="relative space-y-1">
          <Label className="text-xs">Tenant</Label>
          {tenantId ? (
            <div className="flex h-9 items-center justify-between gap-2 rounded-md border px-3 text-sm">
              <span className="truncate">
                {tenantName || linkedTenant.data?.[0]?.name || 'Tenant'}
              </span>
              <button
                type="button"
                aria-label="Quitar el tenant"
                onClick={() => {
                  setTenantId(null);
                  setTenantName('');
                  setTenantInput('');
                  resetCursor();
                }}
              >
                <X className="size-4" />
              </button>
            </div>
          ) : (
            <Input
              aria-label="Tenant"
              value={tenantInput}
              onChange={(e) => setTenantInput(e.target.value)}
              placeholder="Buscar por nombre"
            />
          )}
          {!tenantId && (tenantResults.data?.length ?? 0) > 0 && (
            <div className="absolute z-10 mt-1 max-h-56 w-full overflow-auto rounded-md border bg-popover p-1 shadow-md">
              {tenantResults.data?.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className="block w-full truncate rounded px-2 py-1.5 text-left text-sm hover:bg-accent"
                  onClick={() => {
                    setTenantId(t.id);
                    setTenantName(t.name);
                    resetCursor();
                  }}
                >
                  {t.name}{' '}
                  <span className="text-xs text-muted-foreground">
                    {t.slug}
                    {t.gone ? ' · de baja' : ''}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="space-y-1">
          <Label className="text-xs">Desde</Label>
          <Input
            aria-label="Desde"
            type="date"
            value={fromDate}
            onChange={(e) => {
              setFromDate(e.target.value);
              resetCursor();
            }}
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs">Hasta (incluido)</Label>
          <Input
            aria-label="Hasta"
            type="date"
            value={toDate}
            onChange={(e) => {
              setToDate(e.target.value);
              resetCursor();
            }}
          />
        </div>
      </div>

      {invertedRange && (
        <p role="alert" className="text-sm text-destructive">
          La fecha «Desde» es posterior a «Hasta»: no se está filtrando por fechas.
        </p>
      )}

      {logs.isLoading ? (
        <div className="flex h-[40vh] items-center justify-center">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      ) : logs.isError ? (
        <div
          role="alert"
          className="space-y-3 rounded-md border bg-card px-4 py-12 text-center text-sm"
        >
          <p>No se ha podido cargar el registro.</p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              if (cursor) resetCursor();
              else void logs.refetch();
            }}
          >
            {cursor ? 'Volver a la primera página' : 'Reintentar'}
          </Button>
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-md border bg-card px-4 py-12 text-center text-sm text-muted-foreground">
          No hay entradas con los filtros seleccionados.
        </div>
      ) : (
        <div className="overflow-hidden rounded-md border bg-card">
          {/* Móvil: una tarjeta por entrada. */}
          <ul className="divide-y md:hidden">
            {items.map((log) => (
              <li key={log.id} className="space-y-1 p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Badge variant={superAdminAuditTone(log.action)}>
                    {superAdminAuditLabel(log.action)}
                  </Badge>
                  <span className="text-xs text-muted-foreground">
                    {formatAuditDate(log.occurredAt)}
                  </span>
                </div>
                <Subject log={log} />
                <Author log={log} />
                <div className="text-xs text-muted-foreground">
                  {log.ipAddress && <p className="font-mono">{log.ipAddress}</p>}
                  <ChangesDetail changes={log.changes} />
                </div>
              </li>
            ))}
          </ul>
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-sm">
              <thead className="bg-muted/40 text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 text-left font-medium">Fecha (España)</th>
                  <th className="px-3 py-2 text-left font-medium">Acción</th>
                  <th className="px-3 py-2 text-left font-medium">Super admin</th>
                  <th className="px-3 py-2 text-left font-medium">Sobre</th>
                  <th className="px-3 py-2 text-left font-medium">IP</th>
                  <th className="px-3 py-2 text-left font-medium">Detalles</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {items.map((log) => (
                  <tr key={log.id} className="hover:bg-accent/30">
                    <td className="whitespace-nowrap px-3 py-2 text-xs text-muted-foreground">
                      {formatAuditDate(log.occurredAt)}
                    </td>
                    <td className="px-3 py-2">
                      <Badge variant={superAdminAuditTone(log.action)}>
                        {superAdminAuditLabel(log.action)}
                      </Badge>
                    </td>
                    <td className="px-3 py-2">
                      <Author log={log} />
                    </td>
                    <td className="max-w-[220px] px-3 py-2 text-xs">
                      <Subject log={log} />
                    </td>
                    <td className="px-3 py-2 font-mono text-xs">{log.ipAddress ?? '—'}</td>
                    <td className="max-w-[420px] px-3 py-2 text-xs text-muted-foreground">
                      <ChangesDetail changes={log.changes} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/20 px-3 py-2 text-xs">
            <span className="text-muted-foreground">
              {items.length === 1 ? '1 entrada' : `${items.length} entradas`} en esta página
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
                disabled={!logs.data?.nextCursor}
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
