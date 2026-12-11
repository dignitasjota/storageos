'use client';

import { parseAiLimitInput } from '@storageos/shared';
import { Bot, Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import type { UpdateTenantAiLimitInput } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useAdminTenantAiUsage, useUpdateAdminTenantAiLimit } from '@/lib/admin/ai-hooks';
import { useAdminTenantFeatures } from '@/lib/admin/hooks';
import { useDraft } from '@/lib/admin/use-draft';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDate, formatCount } from '@/lib/format';

/** Consultas del asistente IA del tenant este mes y su límite propio. */
export function AiUsageCard({ tenantId }: { tenantId: string }) {
  const canEdit = useIsSuperadmin();
  const confirm = useConfirm();
  const features = useAdminTenantFeatures(tenantId);
  const hasAi = features.data?.effective.includes('ai_assistant') ?? false;
  const usage = useAdminTenantAiUsage(tenantId);
  const update = useUpdateAdminTenantAiLimit(tenantId);
  const u = usage.data;
  // El límite propio sin las consultas de los extras (se suman aparte).
  const limit = useDraft(
    u ? (u.customLimit && u.limit !== null ? String(u.limit - u.extra) : '') : undefined,
  );
  const webLimit = useDraft(
    u ? (u.webCustomLimit && u.webLimit !== null ? String(u.webLimit) : '') : undefined,
  );

  if (usage.isError || features.isError) {
    return (
      <AdminError
        message="No se pudo cargar el asistente IA del tenant."
        onRetry={() => {
          void usage.refetch();
          void features.refetch();
        }}
      />
    );
  }
  if (!u || (!hasAi && u.used === 0)) return null;
  const pct =
    u.limit === null
      ? null
      : u.limit > 0
        ? Math.min(100, Math.round((u.used / u.limit) * 100))
        : 100;

  async function send(input: UpdateTenantAiLimitInput, message: string, done?: () => void) {
    try {
      await update.mutateAsync(input);
      done?.();
      toast.success(message);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  async function setMode(mode: 'platform' | 'own') {
    const noKey = mode === 'own' && !u!.ownKeyConfigured;
    const ok = await confirm({
      title: mode === 'own' ? '¿Usar siempre su propia clave?' : '¿Usar la IA de TrasterOS?',
      description:
        mode === 'own'
          ? noKey
            ? 'No tiene ninguna clave guardada: su asistente y el chat de su web dejarán de responder ahora mismo.'
            : 'Su asistente y el chat de su web responderán con su clave, sin límite de TrasterOS.'
          : 'Su asistente y el chat de su web usarán la IA de TrasterOS, con sus límites.',
      confirmLabel: 'Cambiar',
      destructive: noKey,
    });
    if (!ok) return;
    await send(
      { mode },
      mode === 'own' ? 'Ahora usa su propia clave de IA.' : 'Ahora usa la IA de TrasterOS.',
    );
  }

  async function save() {
    // Un número entero o vacío (vacío = el general). «abc» no se guarda como 0.
    const own = parseAiLimitInput(limit.value);
    const web = parseAiLimitInput(webLimit.value);
    if (!own.ok || !web.ok) {
      toast.error('Escribe un número entero desde 0, o déjalo vacío para usar el general.');
      return;
    }
    if (!limit.dirty && !webLimit.dirty) {
      toast.info('No hay cambios que guardar.');
      return;
    }
    const blocked = [
      limit.dirty && own.value === 0 ? 'el asistente' : null,
      webLimit.dirty && web.value === 0 ? 'el chat de su web' : null,
    ].filter(Boolean);
    if (
      blocked.length > 0 &&
      !(await confirm({
        title: 'Un 0 bloquea la función',
        description: `Con 0 se bloquea ${blocked.join(' y ')} de este tenant. Para usar el general, deja el campo vacío.`,
        confirmLabel: 'Bloquear',
        destructive: true,
      }))
    ) {
      return;
    }
    await send(
      {
        ...(limit.dirty ? { monthlyLimit: own.value } : {}),
        ...(webLimit.dirty ? { webMonthlyLimit: web.value } : {}),
      },
      'Límite del asistente guardado.',
      () => {
        limit.reset();
        webLimit.reset();
      },
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Bot className="size-4" />
          Asistente IA
        </CardTitle>
        <CardDescription>
          {u.mode === 'own' ? (
            <>
              Usa siempre su propia clave: {formatCount(u.ownQueries)} consultas este mes.
              {u.used > 0 && ` Además, ${formatCount(u.used)} con la IA de TrasterOS.`}
            </>
          ) : (
            <>
              {u.limit === null
                ? `${formatCount(u.used)} consultas este mes, sin tope`
                : `${formatCount(u.used)} de ${formatCount(u.limit)} consultas este mes`}
              {u.extra > 0 ? ` (${formatCount(u.extra)} de extras)` : ''}
              {u.customLimit ? ', con límite propio' : ''}. Se reinicia el {formatDate(u.resetsOn)}.
              {u.ownQueries > 0 && ` ${formatCount(u.ownQueries)} con su propia clave.`}
              {u.ownKeyConfigured
                ? ' Tiene su propia clave (se usa al gastar el límite).'
                : ' No tiene clave propia.'}{' '}
              Chat de su web:{' '}
              {u.webLimit === null
                ? `${formatCount(u.webUsed)} respuestas, sin tope`
                : `${formatCount(u.webUsed)} de ${formatCount(u.webLimit)} respuestas`}
              {u.webExtra > 0 ? ` (${formatCount(u.webExtra)} de paquetes)` : ''}
              {u.webCustomLimit ? ' (límite propio)' : ''}.
            </>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {u.mode === 'platform' && pct !== null && (
          <div
            className="h-2 overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="Consultas usadas"
          >
            <div
              className={
                pct >= 100
                  ? 'h-full bg-red-500'
                  : pct >= 80
                    ? 'h-full bg-amber-500'
                    : 'h-full bg-primary'
              }
              style={{ width: `${pct}%` }}
            />
          </div>
        )}
        {!canEdit && (
          <p className="text-xs text-muted-foreground">
            Solo un super admin puede cambiar estos ajustes.
          </p>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="ai-tenant-mode">IA que usa</Label>
          <Select
            value={u.mode}
            onValueChange={(v) => void setMode(v as 'platform' | 'own')}
            disabled={update.isPending || !canEdit}
          >
            <SelectTrigger id="ai-tenant-mode" className="w-full sm:w-80">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="platform">La de TrasterOS, con su límite</SelectItem>
              <SelectItem value="own">Siempre su propia clave (sin límite)</SelectItem>
            </SelectContent>
          </Select>
          {u.mode === 'own' && !u.ownKeyConfigured && (
            <p className="text-xs text-red-600">
              No tiene clave: el asistente no responderá hasta que la añada.
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1.5">
            <Label htmlFor="ai-tenant-limit">Límite propio al mes (+ los extras)</Label>
            <Input
              id="ai-tenant-limit"
              inputMode="numeric"
              value={limit.value}
              onChange={(e) => limit.set(e.target.value)}
              placeholder="El general + extras"
              className="w-48 text-base sm:text-sm"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ai-tenant-web-limit">Chat de su web al mes</Label>
            <Input
              id="ai-tenant-web-limit"
              inputMode="numeric"
              value={webLimit.value}
              onChange={(e) => webLimit.set(e.target.value)}
              placeholder="El general"
              className="w-48 text-base sm:text-sm"
            />
          </div>
          <Button onClick={() => void save()} disabled={update.isPending || !canEdit}>
            {update.isPending && <Loader2 className="mr-2 size-4 animate-spin" />}
            Guardar
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">Vacío = el general. 0 = bloqueado.</p>
      </CardContent>
    </Card>
  );
}
