'use client';

import {
  ADMIN_WEBHOOK_STATE_LABELS,
  formatSpainDateTime,
  type AdminTenantWebhooksDto,
  type AdminWebhookHealthDto,
  type AdminWebhookState,
} from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';

import { AdminError } from '@/components/admin/admin-error';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useAdminWebhooksHealth } from '@/lib/admin/webhooks';
import { formatCount, plural } from '@/lib/format';

const PROBLEMS: AdminWebhookState[] = ['paused', 'failing', 'stuck'];
const PAGE = 25;

const STATE_TONE: Record<AdminWebhookState, string> = {
  paused: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300',
  failing: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
  stuck: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
  ok: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
  idle: 'bg-muted text-muted-foreground',
};

export function HealthTab() {
  const health = useAdminWebhooksHealth();
  const [onlyProblems, setOnlyProblems] = useState<boolean | null>(null);
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(PAGE);

  if (health.isLoading) {
    return (
      <div className="text-muted-foreground flex h-32 items-center justify-center">
        <Loader2 className="mr-2 size-4 animate-spin" /> Cargando…
      </div>
    );
  }
  if (!health.data) return <AdminError onRetry={() => void health.refetch()} />;

  const { totals, tenants } = health.data;
  const hasProblems = tenants.some((t) => PROBLEMS.includes(t.state));
  // Sin elegir nada: los problemas si los hay; si no, todo.
  const problemsOnly = onlyProblems ?? hasProblems;
  const term = search.trim().toLocaleLowerCase('es');
  const shown = tenants.filter(
    (t) =>
      (!problemsOnly || PROBLEMS.includes(t.state)) &&
      (!term || t.tenantName.toLocaleLowerCase('es').includes(term)),
  );

  return (
    <div className="space-y-4">
      {health.isError && <AdminError onRetry={() => void health.refetch()} />}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi
          label="Webhooks activos"
          value={formatCount(totals.webhooks)}
          hint={`de ${plural(totals.tenants, 'negocio', 'negocios')}`}
        />
        <Kpi
          label="En pausa"
          value={formatCount(totals.paused)}
          hint={`${formatCount(totals.failing)} fallando`}
          danger={totals.paused + totals.failing > 0}
        />
        <Kpi
          label="Pendientes de enviar"
          value={formatCount(totals.pending)}
          hint={`${formatCount(totals.stuck)} atascados más de 1 h`}
          danger={totals.stuck > 0}
        />
        <Kpi
          label="Fallidos en 7 días"
          value={formatCount(totals.failed7d)}
          hint={`${formatCount(totals.delivered7d)} entregados`}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant={problemsOnly ? 'default' : 'outline'}
          aria-pressed={problemsOnly}
          onClick={() => setOnlyProblems(true)}
        >
          Con problemas
        </Button>
        <Button
          size="sm"
          variant={problemsOnly ? 'outline' : 'default'}
          aria-pressed={!problemsOnly}
          onClick={() => setOnlyProblems(false)}
        >
          Todos
        </Button>
        <Input
          className="w-full sm:ml-auto sm:w-64"
          placeholder="Buscar negocio…"
          aria-label="Buscar negocio"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setLimit(PAGE);
          }}
        />
      </div>

      {shown.length === 0 ? (
        <p className="text-muted-foreground text-sm">
          {tenants.length === 0
            ? 'Ningún negocio tiene webhooks activos.'
            : problemsOnly && !term
              ? 'Todos los webhooks funcionan.'
              : 'Ningún negocio con ese filtro.'}
        </p>
      ) : (
        shown.slice(0, limit).map((t) => <TenantCard key={t.tenantId} tenant={t} />)
      )}
      {shown.length > limit && (
        <div className="flex justify-center">
          <Button variant="outline" size="sm" onClick={() => setLimit(limit + PAGE)}>
            Cargar más ({formatCount(shown.length - limit)})
          </Button>
        </div>
      )}
    </div>
  );
}

function TenantCard({ tenant }: { tenant: AdminTenantWebhooksDto }) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">
          <Link href={`/admin/tenants/${tenant.tenantId}`} className="hover:underline">
            {tenant.tenantName}
          </Link>
        </CardTitle>
      </CardHeader>
      <CardContent className="divide-y">
        {tenant.webhooks.map((w) => (
          <WebhookLine key={w.webhookId} webhook={w} />
        ))}
      </CardContent>
    </Card>
  );
}

function WebhookLine({ webhook: w }: { webhook: AdminWebhookHealthDto }) {
  return (
    <div className="space-y-1 py-3 text-sm first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary" className={STATE_TONE[w.state]}>
          {ADMIN_WEBHOOK_STATE_LABELS[w.state]}
        </Badge>
        <span className="font-medium">{w.name}</span>
        <span className="text-muted-foreground break-all text-xs">{w.host}</span>
      </div>
      <p className="text-muted-foreground text-xs">
        Última entrega correcta:{' '}
        {w.lastSuccessAt ? formatSpainDateTime(w.lastSuccessAt) : 'ninguna guardada'} · 7 días:{' '}
        {plural(w.delivered7d, 'entregado', 'entregados')},{' '}
        {plural(w.failed7d, 'fallido', 'fallidos')}
        {w.pending > 0 ? ` · ${plural(w.pending, 'pendiente', 'pendientes')}` : ''}
        {w.stuck > 0 ? ` (${formatCount(w.stuck)} atascados)` : ''}
      </p>
      {w.pausedAt && (
        <p className="text-xs">
          En pausa desde el {formatSpainDateTime(w.pausedAt)}. Se reactiva cuando el negocio envíe
          una prueba que salga bien.
        </p>
      )}
      {!w.pausedAt && w.failingSince && (
        <p className="text-xs">Falla desde el {formatSpainDateTime(w.failingSince)}.</p>
      )}
      {w.state !== 'ok' && w.lastError && (
        <p className="text-destructive break-words text-xs">{w.lastError}</p>
      )}
    </div>
  );
}

function Kpi({
  label,
  value,
  hint,
  danger = false,
}: {
  label: string;
  value: string;
  hint: string;
  danger?: boolean;
}) {
  return (
    <Card className={danger ? 'border-destructive' : ''}>
      <CardContent className="p-4">
        <p className="text-muted-foreground text-xs uppercase tracking-wide">{label}</p>
        <p className={`mt-1 text-2xl font-bold ${danger ? 'text-destructive' : ''}`}>{value}</p>
        <p className="text-muted-foreground text-xs">{hint}</p>
      </CardContent>
    </Card>
  );
}
