'use client';

import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { RedsysSettingsForm } from '@/components/payments/redsys-settings-form';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useAdminPlatformRedsysSettings, useUpdatePlatformRedsysSettings } from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';

export default function PlatformRedsysPage() {
  const canEdit = useIsSuperadmin();
  const settings = useAdminPlatformRedsysSettings();
  const update = useUpdatePlatformRedsysSettings();
  const ask = useConfirm();
  const autoChargeTenants = settings.data?.autoChargeTenants ?? 0;

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">TPV Redsys</h1>
        <p className="text-sm text-muted-foreground">
          Tu TPV virtual para que los tenants paguen la suscripción con tarjeta o Bizum.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Datos del TPV virtual</CardTitle>
          <CardDescription>
            Te los da el banco al contratar el TPV (código de comercio de 9 cifras, terminal y clave
            SHA-256 del panel de Redsys, de 32 caracteres). Sirven para cualquier banco que use
            Redsys.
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
                    ? '1 tenant se cobra solo con su tarjeta guardada.'
                    : `${autoChargeTenants} tenants se cobran solos con su tarjeta guardada.`}{' '}
                  Si apagas el TPV o el pago por referencia, dejan de cobrarse hasta que lo vuelvas
                  a activar.
                </p>
              ) : null}
              <RedsysSettingsForm
                // Al guardar se vuelve a rellenar con lo guardado.
                key={settings.dataUpdatedAt}
                data={settings.data}
                readOnly={!canEdit}
                cardOnFileHint="El tenant puede guardar su tarjeta al pagar y la suscripción se cobra sola cada mes (hasta 3 intentos si la rechaza el banco). Actívalo solo si tu banco ha habilitado el «pago por referencia» (COF) en el TPV."
                saving={update.isPending}
                onSave={async (input) => {
                  const current = settings.data;
                  const wasCharging = !!current?.enabled && !!current.cardOnFileEnabled;
                  const willCharge = input.enabled && input.cardOnFileEnabled;
                  if (autoChargeTenants > 0 && wasCharging && !willCharge) {
                    const ok = await ask({
                      title: 'Parar el cobro automático',
                      description: `${autoChargeTenants === 1 ? '1 tenant se cobra' : `${autoChargeTenants} tenants se cobran`} solo con su tarjeta guardada. Con el ${input.enabled ? 'pago por referencia' : 'TPV'} apagado no se les cobrará: siguen viendo su tarjeta y pueden pagar a mano o quitarla. Te avisaremos cada día mientras sigan así.`,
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
                    toast.error(err instanceof ApiError ? err.body.message : 'Error al guardar');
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
            Suscripción «Pagar con tarjeta» y, si lo activas, «Pagar con Bizum». Pueden pagar uno o
            varios meses de una vez: el pago extiende el periodo, emite la factura y, si había
            impago, la cuenta vuelve a estar al día.
          </p>
          <p>
            Con el pago por referencia activo pueden marcar «Guardar la tarjeta y cobrar cada mes»:
            la suscripción pasa a «Tarjeta (Redsys)» y se cobra sola el día que vence (a las 06:00,
            hora de España). Si el banco la rechaza se reintenta a los 2 días, hasta 3 veces;
            después te llega un aviso y el tenant queda con el pago pendiente.
          </p>
          <p>
            Si un cobro automático se queda 48 horas sin respuesta del banco, te avisamos y lo
            resuelves en «Hoy» («Se cobró» o «No se cobró»): nunca se vuelve a cobrar a ciegas. Una
            devolución o un contracargo hechos en el panel del banco se registran en la ficha del
            tenant (Pagos → «Registrar devolución»).
          </p>
          <p>
            En el TPV la notificación online debe estar en «HTTP» (síncrona). La dirección de aviso
            la manda la aplicación en cada pago: no hace falta configurarla en el banco.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
