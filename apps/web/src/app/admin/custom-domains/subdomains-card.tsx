'use client';

import { CheckCircle2, Globe, Loader2, Sparkles, XCircle } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import type {
  AdminSubdomainCheckDto,
  AdminSubdomainSettingsDto,
  AdminTenantSubdomainDto,
} from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  useAdminSubdomains,
  useCheckSubdomain,
  useCheckSubdomainWildcard,
  useSetSubdomainReady,
  useSetSubdomainWildcard,
  useSubdomainSettings,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

/** Hace una hora (o menos) que la prueba del comodín salió bien. */
function recentOkCheck(settings: AdminSubdomainSettingsDto | undefined): boolean {
  const check = settings?.lastCheck;
  if (!check?.ok) return false;
  return Date.now() - new Date(check.checkedAt).getTime() < 60 * 60 * 1000;
}

/**
 * Subdominios comodín (`*.<plataforma>`, §239): un solo certificado y un Proxy
 * Host comodín en el proxy. Activo, todos los subdominios cuentan como listos y
 * desaparecen los pasos de uno en uno. «Probar» pide un subdominio inventado.
 */
function WildcardSection({ isSuperadmin }: { isSuperadmin: boolean }) {
  const settings = useSubdomainSettings();
  const setWildcard = useSetSubdomainWildcard();
  const checkWildcard = useCheckSubdomainWildcard();
  const confirm = useConfirm();
  const data = settings.data;
  const enabled = data?.wildcardEnabled === true;
  const root = data?.platformHost ?? 'trasteros.pro';

  async function runCheck() {
    try {
      const result = await checkWildcard.mutateAsync();
      if (result.ok) toast.success('El comodín responde');
      else toast.error('El comodín aún no responde');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'No se pudo probar el comodín');
    }
  }

  async function toggle() {
    const next = !enabled;
    if (next) {
      const ok = await confirm({
        title: 'Activar los subdominios comodín',
        description: recentOkCheck(data) ? (
          <>
            Todos los subdominios <strong>&lt;identificador&gt;.{root}</strong> pasarán a contar
            como listos: <strong>{root}/s/&lt;identificador&gt;</strong> redirigirá a ellos y los
            pagos volverán a ellos. La última prueba salió bien.
          </>
        ) : (
          <>
            <strong>No hay una prueba correcta en la última hora.</strong> Si el registro DNS, el
            certificado o el Proxy Host comodín no están hechos, las webs de los negocios sin
            dominio propio dejarán de verse (sus direcciones redirigirán a un subdominio sin
            certificado). Pulsa antes «Probar» (§239).
          </>
        ),
        confirmLabel: 'Activar',
        destructive: !recentOkCheck(data),
      });
      if (!ok) return;
    } else {
      const ok = await confirm({
        title: 'Desactivar los subdominios comodín',
        description:
          'Solo los subdominios marcados «Hecho» seguirán contando como listos; el resto volverá a servirse en /s/<identificador> y a salir en la lista de pendientes.',
        confirmLabel: 'Desactivar',
        destructive: true,
      });
      if (!ok) return;
    }
    try {
      await setWildcard.mutateAsync(next);
      toast.success(next ? 'Subdominios comodín activos' : 'Subdominios comodín desactivados');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'No se pudo cambiar el ajuste');
    }
  }

  if (settings.isError) {
    return (
      <AdminError onRetry={() => void settings.refetch()} message="No se pudo cargar el ajuste." />
    );
  }
  if (!data) return <p className="text-sm text-muted-foreground">Cargando…</p>;

  const check = data.lastCheck;
  return (
    <div className="space-y-2 rounded-md border bg-muted/30 p-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-0.5">
          <p className="flex flex-wrap items-center gap-2 font-medium">
            <Sparkles className="size-4 text-slate-500" /> Subdominios comodín
            <span className="font-mono text-xs">*.{root}</span>
            {enabled ? (
              <Badge className="bg-emerald-100 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-950 dark:text-emerald-300">
                Activos
              </Badge>
            ) : (
              <Badge variant="secondary">Desactivados</Badge>
            )}
          </p>
          <p className="text-xs text-muted-foreground">
            {enabled
              ? `Todos los subdominios están listos (activados el ${data.wildcardEnabledAt ? formatDateTime(data.wildcardEnabledAt) : '—'}). No hay pasos manuales por negocio.`
              : 'Con un certificado comodín y un Proxy Host comodín en el proxy, todos los subdominios funcionan a la vez. Pasos en docs/DEPLOYMENT.md §239.'}
          </p>
          {check && (
            <p
              className={`flex items-center gap-1 text-xs ${check.ok ? 'text-emerald-600' : 'text-red-600'}`}
            >
              {check.ok ? <CheckCircle2 className="size-3.5" /> : <XCircle className="size-3.5" />}
              <span>
                Última prueba ({formatDateTime(check.checkedAt)}, {check.host}): {check.detail}
              </span>
            </p>
          )}
        </div>
        <div className="flex shrink-0 gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!isSuperadmin || checkWildcard.isPending}
            title={isSuperadmin ? undefined : 'Solo el superadmin lo prueba'}
            onClick={() => void runCheck()}
          >
            {checkWildcard.isPending ? <Loader2 className="mr-1 size-3.5 animate-spin" /> : null}
            Probar
          </Button>
          <Button
            size="sm"
            variant={enabled ? 'outline' : 'default'}
            disabled={!isSuperadmin || setWildcard.isPending}
            title={isSuperadmin ? undefined : 'Solo el superadmin lo cambia'}
            onClick={() => void toggle()}
          >
            {enabled ? 'Desactivar' : 'Activar'}
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * Subdominios `<slug>.<plataforma>` pendientes de crear en el proxy (SEO web
 * D4). Sin comodín, el certificado se crea a mano en Nginx Proxy Manager
 * (desafío HTTP): aquí se guía el paso, se comprueba que responda y se marca
 * como hecho. Con el comodín activo no hay nada pendiente.
 */
export function SubdomainsCard() {
  const subdomains = useAdminSubdomains();
  const settings = useSubdomainSettings();
  const wildcard = settings.data?.wildcardEnabled === true;
  const ready = useSetSubdomainReady();
  const check = useCheckSubdomain();
  const isSuperadmin = useIsSuperadmin();
  const [results, setResults] = useState<Record<string, AdminSubdomainCheckDto>>({});

  const rows = subdomains.data ?? [];

  async function runCheck(row: AdminTenantSubdomainDto) {
    try {
      const result = await check.mutateAsync(row.tenantId);
      setResults((r) => ({ ...r, [row.tenantId]: result }));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'No se pudo comprobar el subdominio');
    }
  }

  async function markReady(row: AdminTenantSubdomainDto) {
    try {
      await ready.mutateAsync({ tenantId: row.tenantId, ready: true });
      toast.success(`${row.host} marcado como creado`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'No se pudo marcar el subdominio');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Globe className="size-4 text-slate-500" /> Subdominios de la plataforma
          {rows.length > 0 && <Badge variant="secondary">{rows.length} por crear</Badge>}
        </CardTitle>
        <CardDescription>
          Cada negocio tiene su dirección <strong>&lt;identificador&gt;.trasteros.pro</strong>, que
          no se indexa.{' '}
          {wildcard ? (
            <>Con los subdominios comodín activos, todas responden sin hacer nada por negocio.</>
          ) : (
            <>
              Para que responda hay que crear su Proxy Host en Nginx Proxy Manager con su
              certificado (<em>docs/DEPLOYMENT.md §215</em>) o activar los subdominios comodín
              (§239). Cuando responda, pulsa «Hecho».
            </>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        <WildcardSection isSuperadmin={isSuperadmin} />
        {subdomains.isError && (
          <AdminError
            onRetry={() => void subdomains.refetch()}
            message="No se pudo cargar la lista."
          />
        )}
        {!subdomains.isError && subdomains.isLoading && (
          <p className="text-sm text-muted-foreground">Cargando…</p>
        )}
        {!subdomains.isLoading && !subdomains.isError && rows.length === 0 && (
          <p className="text-sm text-muted-foreground">
            {wildcard
              ? 'Ninguno pendiente: el comodín cubre todos los subdominios.'
              : 'No hay subdominios pendientes.'}
          </p>
        )}
        {rows.map((row) => {
          const result = results[row.tenantId];
          return (
            <div
              key={row.tenantId}
              className="flex flex-col gap-2 rounded-md border p-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0 space-y-0.5">
                <p className="font-medium">
                  {row.tenantName} <span className="text-muted-foreground">({row.tenantSlug})</span>
                </p>
                <p className="truncate font-mono text-xs">{row.host}</p>
                <p className="text-xs text-muted-foreground">
                  {row.redirectHost
                    ? `Redirige a ${row.redirectHost} (dominio propio verificado).`
                    : 'Sin dominio propio: aquí se sirve la web del negocio, sin indexar.'}
                </p>
                {result && (
                  <p
                    className={`flex items-center gap-1 text-xs ${result.ok ? 'text-emerald-600' : 'text-red-600'}`}
                  >
                    {result.ok ? (
                      <CheckCircle2 className="size-3.5" />
                    ) : (
                      <XCircle className="size-3.5" />
                    )}
                    {result.detail}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={check.isPending}
                  onClick={() => void runCheck(row)}
                >
                  {check.isPending && check.variables === row.tenantId ? (
                    <Loader2 className="mr-1 size-3.5 animate-spin" />
                  ) : null}
                  Comprobar
                </Button>
                <Button
                  size="sm"
                  disabled={!isSuperadmin || ready.isPending}
                  title={isSuperadmin ? undefined : 'Solo el superadmin lo marca como hecho'}
                  onClick={() => void markReady(row)}
                >
                  Hecho
                </Button>
              </div>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
