'use client';

import { parseAiLimitInput, type WhatsappAiMode } from '@storageos/shared';
import { Loader2, MessageCircle } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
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
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import {
  useAdminTenantWhatsappAi,
  useUpdateAdminTenantWhatsappAi,
} from '@/lib/admin/whatsapp-ai-hooks';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

/** IA del asistente de WhatsApp del tenant: modo, límite y uso del mes. */
export function WhatsappAiCard({ tenantId }: { tenantId: string }) {
  const canEdit = useIsSuperadmin();
  const ask = useConfirm();
  const data = useAdminTenantWhatsappAi(tenantId);
  const update = useUpdateAdminTenantWhatsappAi(tenantId);
  /** Lo escrito y sin guardar; null = lo guardado (un refresco no lo pisa). */
  const [draftMode, setDraftMode] = useState<WhatsappAiMode | null>(null);
  const [draftLimit, setDraftLimit] = useState<string | null>(null);

  if (data.isError && !data.data) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <MessageCircle className="size-4" />
            WhatsApp
          </CardTitle>
        </CardHeader>
        <CardContent>
          <AdminError
            message="No se pudo cargar la IA de WhatsApp del tenant."
            onRetry={() => void data.refetch()}
          />
        </CardContent>
      </Card>
    );
  }
  const d = data.data;
  // Con la función (aunque aún no haya conectado el número) o con el número.
  if (!d || (!d.configured && !d.hasFeature)) return null;

  const savedLimit = d.aiMonthlyLimit != null ? String(d.aiMonthlyLimit) : '';
  const mode = draftMode ?? d.aiMode;
  const limit = draftLimit ?? savedLimit;
  const parsedLimit = parseAiLimitInput(limit, 100_000);
  const limitInvalid = !parsedLimit.ok;
  const limitValue = parsedLimit.ok ? parsedLimit.value : null;

  const own = d.usage.ownRepliesThisMonth;
  const summary =
    d.aiMode === 'own'
      ? `este mes: ${own} respuestas con su propia clave.`
      : `este mes: ${d.usage.platformRepliesThisMonth}${
          d.usage.limit === null ? ' (sin tope)' : ` de ${d.usage.limit}`
        } respuestas con la IA de TrasterOS${
          d.usage.extra > 0 ? ` (${d.usage.extra} de paquetes)` : ''
        }${
          d.usage.limitSource === 'tenant'
            ? ', con límite propio'
            : d.usage.limitSource === 'plan'
              ? ', con el límite de su plan'
              : ''
        }${own > 0 ? ` y ${own} con la suya` : ''}.`;

  async function save() {
    if (limitValue === 0 && d?.aiMonthlyLimit !== 0) {
      const ok = await ask({
        title: '¿Bloquear la IA de TrasterOS a este tenant?',
        description:
          'Con 0 respuestas al mes su asistente solo responderá con su clave propia o con los paquetes de respuestas que tenga. Para usar el límite de su plan o el general, deja el campo vacío.',
        confirmLabel: 'Guardar con 0',
        destructive: true,
      });
      if (!ok) return;
    }
    try {
      await update.mutateAsync({ aiMode: mode, aiMonthlyLimit: limitValue });
      setDraftMode(null);
      setDraftLimit(null);
      toast.success('IA de WhatsApp del tenant guardada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <MessageCircle className="size-4" />
          WhatsApp
          {d.assistantEnabled ? (
            <Badge variant="outline">Asistente activo</Badge>
          ) : (
            <Badge variant="secondary">Asistente apagado</Badge>
          )}
        </CardTitle>
        <CardDescription>
          {d.configured ? (d.displayPhone ?? 'Número sin comprobar') : 'Sin número conectado'} ·{' '}
          {summary}
          {d.ownKeyConfigured ? ' Tiene su propia clave.' : ' No tiene clave propia.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>IA del asistente</Label>
            <Select value={mode} onValueChange={(v) => setDraftMode(v as WhatsappAiMode)}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="platform">IA de TrasterOS (con límite)</SelectItem>
                <SelectItem value="own">Su propia clave (siempre)</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="wa-tenant-limit">Respuestas al mes con la IA de TrasterOS</Label>
            <Input
              id="wa-tenant-limit"
              inputMode="numeric"
              value={limit}
              onChange={(e) => setDraftLimit(e.target.value)}
              placeholder="El general"
              aria-invalid={limitInvalid}
              className="text-base sm:text-sm"
            />
            <p className="text-xs text-muted-foreground">
              Vacío = el de su plan o el general; 0 = bloqueado. Los paquetes de respuestas que
              tenga contratados se suman.
            </p>
            {limitInvalid && (
              <p className="text-xs text-destructive">Escribe un número entero entre 0 y 100000.</p>
            )}
          </div>
        </div>
        {mode === 'own' && !d.ownKeyConfigured && (
          <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
            Este tenant no tiene clave propia: con este modo su asistente no responderá hasta que la
            ponga.
          </p>
        )}
        {mode === 'platform' && !d.platformAiAvailable && (
          <p className="rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
            La IA de WhatsApp de la plataforma está apagada o incompleta
            {d.ownKeyConfigured ? ': ahora responde con su clave.' : ': su asistente no responde.'}
          </p>
        )}
        <Button onClick={() => void save()} disabled={update.isPending || !canEdit || limitInvalid}>
          {update.isPending && <Loader2 className="mr-2 size-4 animate-spin" />}
          Guardar
        </Button>
        {!canEdit && (
          <p className="text-xs text-muted-foreground">Solo un super admin puede cambiarlo.</p>
        )}
        {d.history.length > 0 && (
          <div className="space-y-1 border-t pt-3 text-xs text-muted-foreground">
            <p className="font-medium text-foreground">Últimos cambios</p>
            <ul className="space-y-1">
              {d.history.map((h) => (
                <li key={h.at}>
                  {formatDateTime(h.at)}
                  {h.by ? ` · ${h.by}` : ''}
                  {h.aiMode ? ` · ${h.aiMode === 'own' ? 'su clave' : 'IA de TrasterOS'}` : ''}
                  {h.aiMonthlyLimit !== undefined
                    ? ` · límite ${h.aiMonthlyLimit === null ? 'general' : h.aiMonthlyLimit}`
                    : ''}
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
