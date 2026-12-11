'use client';

import { parseAiLimitInput, type WhatsappAiTenantRowDto } from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { toast } from 'sonner';

import { count, money } from './shared';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  useAdminWhatsappAiTenants,
  useUpdateWhatsappAiTenantRow,
} from '@/lib/admin/whatsapp-ai-hooks';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

const RECENT_ERROR_MS = 7 * 24 * 3_600_000;

const hasRecentError = (r: WhatsappAiTenantRowDto) =>
  !!r.lastErrorAt && Date.now() - new Date(r.lastErrorAt).getTime() < RECENT_ERROR_MS;

const FILTERS = [
  { value: 'all', label: 'Todos', match: () => true },
  { value: 'limit', label: 'Al límite', match: (r: WhatsappAiTenantRowDto) => r.atLimit },
  { value: 'near', label: 'Cerca del límite', match: (r: WhatsappAiTenantRowDto) => r.nearLimit },
  { value: 'no_ai', label: 'Sin IA', match: (r: WhatsappAiTenantRowDto) => r.withoutAi },
  {
    value: 'own',
    label: 'Con su clave',
    match: (r: WhatsappAiTenantRowDto) => r.ownKeyConfigured || r.aiMode === 'own',
  },
  { value: 'error', label: 'Con errores (7 días)', match: hasRecentError },
] as const;
type Filter = (typeof FILTERS)[number]['value'];

/** Negocios que usan WhatsApp, con su límite editable. */
export function TenantsPanel({ canEdit }: { canEdit: boolean }) {
  const tenants = useAdminWhatsappAiTenants();
  const [filter, setFilter] = useState<Filter>('all');
  const [search, setSearch] = useState('');

  if (tenants.isLoading) {
    return (
      <div className="flex justify-center py-8">
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </div>
    );
  }
  const rows = tenants.data;
  if (!rows) return <AdminError onRetry={() => void tenants.refetch()} />;

  const match = FILTERS.find((f) => f.value === filter)?.match ?? (() => true);
  const term = search.trim().toLowerCase();
  const visible = rows.filter((r) => match(r) && (!term || r.name.toLowerCase().includes(term)));

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <Button
            key={f.value}
            size="sm"
            variant={filter === f.value ? 'default' : 'outline'}
            aria-pressed={filter === f.value}
            onClick={() => setFilter(f.value)}
          >
            {f.label} ({count(rows.filter(f.match).length)})
          </Button>
        ))}
      </div>
      <Input
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder="Buscar por nombre"
        aria-label="Buscar negocio por nombre"
        className="max-w-sm text-base sm:text-sm"
      />
      {visible.length === 0 && (
        <p className="py-6 text-center text-sm text-muted-foreground">
          {rows.length === 0
            ? 'Todavía ningún negocio ha conectado su WhatsApp.'
            : 'Ningún negocio coincide.'}
        </p>
      )}
      {visible.map((r) => (
        <TenantRow key={r.tenantId} row={r} canEdit={canEdit} />
      ))}
    </div>
  );
}

function TenantRow({ row, canEdit }: { row: WhatsappAiTenantRowDto; canEdit: boolean }) {
  const ask = useConfirm();
  const update = useUpdateWhatsappAiTenantRow();
  const saved = row.ownLimit === null ? '' : String(row.ownLimit);
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? saved;
  const parsed = parseAiLimitInput(value, 100_000);
  const id = `wa-limit-${row.tenantId}`;

  async function save() {
    if (!parsed.ok) return;
    if (parsed.value === 0 && row.ownLimit !== 0) {
      const ok = await ask({
        title: `¿Bloquear la IA de TrasterOS a ${row.name}?`,
        description:
          'Con 0 respuestas al mes su asistente solo responderá con su clave propia o con los paquetes de respuestas que tenga. Para usar el límite de su plan o el general, deja el campo vacío.',
        confirmLabel: 'Guardar con 0',
        destructive: true,
      });
      if (!ok) return;
    }
    try {
      await update.mutateAsync({ tenantId: row.tenantId, aiMonthlyLimit: parsed.value });
      setDraft(null);
      toast.success('Límite guardado.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  return (
    <Card>
      <CardContent className="grid gap-3 p-4 lg:grid-cols-[1fr_auto] lg:items-start">
        <div className="min-w-0 space-y-1 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <Link href={`/admin/tenants/${row.tenantId}`} className="font-medium hover:underline">
              {row.name}
            </Link>
            <Badge variant={row.responding ? 'outline' : 'secondary'}>
              {row.responding ? 'Asistente activo' : 'No responde con IA'}
            </Badge>
            <Badge variant="secondary">
              {row.aiMode === 'own' ? 'Su clave' : 'IA de TrasterOS'}
            </Badge>
            {row.atLimit && <Badge variant="destructive">Al límite</Badge>}
            {row.nearLimit && <Badge variant="outline">Cerca del límite</Badge>}
            {row.withoutAi && <Badge variant="destructive">Sin IA</Badge>}
          </div>
          <p className="text-muted-foreground">
            Este mes: {count(row.platformReplies)}
            {row.limit === null ? ' (sin tope)' : ` de ${count(row.limit)}`} con la IA de TrasterOS
            {row.extra > 0 ? ` (${count(row.extra)} de paquetes)` : ''}
            {row.planLimited ? ' · límite de su plan' : ''}
            {row.ownReplies > 0 ? ` y ${count(row.ownReplies)} con su clave` : ''} · coste{' '}
            {money(row.costEur)}
            {row.paysEur !== null ? ` · paga ${money(row.paysEur)} al mes` : ''}
          </p>
          {row.lastError && row.lastErrorAt && (
            <p
              className={
                hasRecentError(row)
                  ? 'break-words text-xs text-destructive'
                  : 'break-words text-xs text-muted-foreground'
              }
            >
              Último error ({formatDateTime(row.lastErrorAt)}): {row.lastError}
            </p>
          )}
        </div>
        <div className="flex items-end gap-2">
          <div className="space-y-1">
            <label htmlFor={id} className="text-xs text-muted-foreground">
              Límite propio al mes
            </label>
            <Input
              id={id}
              inputMode="numeric"
              value={value}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={row.planLimited ? 'El de su plan' : 'El general'}
              disabled={!canEdit}
              aria-invalid={!parsed.ok}
              className="w-32 text-base sm:text-sm"
            />
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void save()}
            disabled={!canEdit || !parsed.ok || value === saved || update.isPending}
          >
            Guardar
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
