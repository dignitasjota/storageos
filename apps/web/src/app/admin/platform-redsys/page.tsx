'use client';

import { Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { RedsysActivity } from './activity';

import type { RedsysSettingsDto, UpdateRedsysSettingsInput } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { RedsysSettingsForm } from '@/components/payments/redsys-settings-form';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  useAdminPlatformRedsysSettings,
  useTestPlatformRedsys,
  useUpdatePlatformRedsysSettings,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';

type Tab = 'activity' | 'settings';

/** «Ana, Luis y 3 más» con los tenants que se cobran solos. */
function tenantNames(data: RedsysSettingsDto): string {
  const list = data.autoChargeTenantList ?? [];
  const total = data.autoChargeTenants ?? list.length;
  const shown = list.slice(0, 8).map((t) => t.name);
  const rest = total - shown.length;
  if (shown.length === 0) return '';
  if (rest > 0) return `${shown.join(', ')} y ${rest} más`;
  if (shown.length === 1) return shown[0]!;
  return `${shown.slice(0, -1).join(', ')} y ${shown[shown.length - 1]}`;
}

/**
 * Lo que va a pasar al guardar con tenants en cobro automático: apagar el TPV
 * o el pago por referencia los para; cambiar de comercio o de entorno deja sus
 * tarjetas guardadas sin valer (son de ese comercio). Null si no hay nada.
 */
function saveWarning(
  current: RedsysSettingsDto,
  input: UpdateRedsysSettingsInput,
): { title: string; description: string } | null {
  const count = current.autoChargeTenants ?? 0;
  if (count === 0) return null;
  const who = count === 1 ? '1 tenant se cobra solo' : `${count} tenants se cobran solos`;
  const names = tenantNames(current);
  const list = names ? ` (${names})` : '';
  const wasCharging = current.enabled && current.cardOnFileEnabled;
  const willCharge = input.enabled && input.cardOnFileEnabled;
  if (wasCharging && !willCharge) {
    return {
      title: 'Parar el cobro automático',
      description: `${who} con su tarjeta guardada${list}. Con el ${input.enabled ? 'pago por referencia' : 'TPV'} apagado no se les cobrará: siguen viendo su tarjeta y pueden pagar a mano o quitarla. Te avisaremos cada día mientras sigan así.`,
    };
  }
  const otherMerchant =
    input.merchantCode.trim() !== current.merchantCode.trim() ||
    Number(input.terminal) !== Number(current.terminal);
  const otherEnvironment = input.environment !== current.environment;
  if (willCharge && current.merchantCode && (otherMerchant || otherEnvironment)) {
    return {
      title: otherEnvironment ? 'Cambiar de entorno' : 'Cambiar de comercio',
      description: `${who} con su tarjeta guardada${list}. Las tarjetas guardadas son del comercio y el entorno actuales: con ${otherEnvironment ? 'otro entorno' : 'otro comercio o terminal'}, sus próximos cobros fallarán y tendrán que volver a pagar marcando «Guardar la tarjeta».`,
    };
  }
  return null;
}

export default function PlatformRedsysPage() {
  const canEdit = useIsSuperadmin();
  const settings = useAdminPlatformRedsysSettings();
  const update = useUpdatePlatformRedsysSettings();
  const testTpv = useTestPlatformRedsys();
  const ask = useConfirm();
  const autoChargeTenants = settings.data?.autoChargeTenants ?? 0;
  const [tab, setTab] = useState<Tab>('activity');

  // La pestaña en la dirección (`?tab=settings`), para poder enlazarla.
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    if (t === 'settings' || t === 'activity') setTab(t);
  }, []);
  function changeTab(value: string) {
    const next = value === 'settings' ? 'settings' : 'activity';
    setTab(next);
    const url = new URL(window.location.href);
    if (next === 'activity') url.searchParams.delete('tab');
    else url.searchParams.set('tab', next);
    window.history.replaceState(null, '', url.toString());
  }

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">TPV Redsys</h1>
        <p className="text-sm text-muted-foreground">
          Tu TPV virtual para que los tenants paguen la suscripción con tarjeta o Bizum.
        </p>
      </div>

      <Tabs value={tab} onValueChange={changeTab} className="w-full">
        <TabsList>
          <TabsTrigger value="activity">Actividad</TabsTrigger>
          <TabsTrigger value="settings">Configuración</TabsTrigger>
        </TabsList>
        <TabsContent value="activity" className="mt-4">
          <RedsysActivity />
        </TabsContent>
        <TabsContent value="settings" className="mt-4 space-y-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Datos del TPV virtual</CardTitle>
              <CardDescription>
                Te los da el banco al contratar el TPV (código de comercio de 9 cifras, terminal y
                clave SHA-256 del panel de Redsys, de 32 caracteres). Sirven para cualquier banco
                que use Redsys.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {settings.isPending ? (
                <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" aria-hidden />
                  Cargando el TPV…
                </div>
              ) : settings.isError || !settings.data ? (
                <AdminError
                  message="No se pudo cargar el TPV."
                  onRetry={() => void settings.refetch()}
                />
              ) : (
                <>
                  {autoChargeTenants > 0 ? (
                    <p className="mb-3 rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200">
                      {autoChargeTenants === 1
                        ? '1 tenant se cobra solo con su tarjeta guardada'
                        : `${autoChargeTenants} tenants se cobran solos con su tarjeta guardada`}
                      {tenantNames(settings.data) ? ` (${tenantNames(settings.data)})` : ''}. Si
                      apagas el TPV o el pago por referencia, dejan de cobrarse hasta que lo vuelvas
                      a activar; si cambias de comercio o de entorno, sus tarjetas guardadas dejan
                      de valer.
                    </p>
                  ) : null}
                  <RedsysSettingsForm
                    // Al guardar se vuelve a rellenar con lo guardado.
                    key={settings.dataUpdatedAt}
                    data={settings.data}
                    readOnly={!canEdit}
                    cardOnFileHint="El tenant puede guardar su tarjeta al pagar y la suscripción se cobra sola cada mes (hasta 3 intentos si la rechaza el banco). Actívalo solo si tu banco ha habilitado el «pago por referencia» (COF) en el TPV."
                    saving={update.isPending}
                    onTest={async (input) => {
                      try {
                        return await testTpv.mutateAsync(input);
                      } catch (err) {
                        toast.error(
                          err instanceof ApiError ? err.body.message : 'No se pudo probar el TPV',
                        );
                        return null;
                      }
                    }}
                    onSave={async (input) => {
                      const warning = settings.data ? saveWarning(settings.data, input) : null;
                      if (warning) {
                        const ok = await ask({
                          ...warning,
                          confirmLabel: 'Guardar igualmente',
                          destructive: true,
                        });
                        if (!ok) return false;
                      }
                      try {
                        await update.mutateAsync(input);
                        toast.success('TPV guardado.');
                        return true;
                      } catch (err) {
                        toast.error(
                          err instanceof ApiError ? err.body.message : 'Error al guardar',
                        );
                        return false;
                      }
                    }}
                  />
                </>
              )}
              {!canEdit ? (
                <p className="mt-3 text-xs text-muted-foreground">
                  Solo un super admin puede cambiar el TPV.
                </p>
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Cómo funciona</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm text-muted-foreground">
              <p>
                Los tenants que pagan a mano (sin Stripe ni domiciliación SEPA) ven en Ajustes →
                Suscripción «Pagar con tarjeta» y, si lo activas, «Pagar con Bizum». Pueden pagar
                uno o varios meses de una vez: el pago extiende el periodo, emite la factura y, si
                había impago, la cuenta vuelve a estar al día.
              </p>
              <p>
                Con el pago por referencia activo pueden marcar «Guardar la tarjeta y cobrar cada
                mes»: la suscripción pasa a «Tarjeta (Redsys)» y se cobra sola el día que vence (a
                las 06:00, hora de España). Si el banco la rechaza se reintenta a los 2 días, hasta
                3 veces; después te llega un aviso y el tenant queda con el pago pendiente.
              </p>
              <p>
                Al tenant le avisamos por correo al primer rechazo de cada cuota (con el motivo y el
                día del reintento) y 30 días antes de que caduque su tarjeta guardada (y al
                caducar). Esos avisos se apagan en{' '}
                <Link href="/admin/platform-dunning" className="underline">
                  Recordatorios de impago
                </Link>
                .
              </p>
              <p>
                Si un cobro automático se queda 48 horas sin respuesta del banco, te avisamos y lo
                resuelves en «Hoy» («Se cobró» o «No se cobró»): nunca se vuelve a cobrar a ciegas.
                Una devolución o un contracargo hechos en el panel del banco se registran en la
                ficha del tenant (Pagos → «Registrar devolución»).
              </p>
              <p>
                En el TPV la notificación online debe estar en «HTTP» (síncrona). La dirección de
                aviso la manda la aplicación en cada pago: no hace falta configurarla en el banco.
              </p>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
