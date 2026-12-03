'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import type { PlatformSepaMandateRowDto, PlatformSepaSettingsDto } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { downloadSepaMandatePdf } from '@/components/admin/sepa-mandate-history';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  useAdminPlatformSepaMandates,
  useAdminPlatformSepaSettings,
  useReincludePlatformSepaTenant,
  useSetBillingMode,
  useUpdatePlatformSepaSettings,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDate } from '@/lib/format';

const MODE: Record<string, string> = {
  sepa: 'Domiciliación',
  manual: 'Pago manual',
  stripe: 'Stripe',
  redsys: 'Tarjeta (Redsys)',
};

export default function PlatformSepaPage() {
  const settings = useAdminPlatformSepaSettings();

  return (
    <div className="mx-auto max-w-4xl space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Cuenta SEPA (BBVA)</h1>
        <p className="text-sm text-muted-foreground">
          Cuenta de la plataforma en la que se domicilia la cuota de los tenants que pagan por
          domiciliación. Una sola cuenta para todos. No es la de cada tenant para cobrar a sus
          inquilinos.
        </p>
      </div>
      {settings.isError ? (
        <AdminError onRetry={() => void settings.refetch()} />
      ) : !settings.data ? (
        <p className="py-8 text-center text-sm text-muted-foreground">Cargando…</p>
      ) : (
        <>
          <SettingsCard s={settings.data} />
          <MandatesCard />
        </>
      )}
      <Link href="/admin/platform-sepa/remittances" className="text-sm text-primary underline">
        Ver remesas SEPA →
      </Link>
    </div>
  );
}

function SettingsCard({ s }: { s: PlatformSepaSettingsDto }) {
  const canEdit = useIsSuperadmin();
  const confirm = useConfirm();
  const update = useUpdatePlatformSepaSettings();

  const [creditorName, setCreditorName] = useState(s.creditorName);
  const [creditorId, setCreditorId] = useState(s.creditorId);
  const [creditorIban, setCreditorIban] = useState('');
  const [creditorBic, setCreditorBic] = useState(s.creditorBic ?? '');
  const [creditorAddress, setCreditorAddress] = useState(s.creditorAddress ?? '');
  const [creditorPostalCode, setCreditorPostalCode] = useState(s.creditorPostalCode ?? '');
  const [creditorCity, setCreditorCity] = useState(s.creditorCity ?? '');
  const [prenoticeDays, setPrenoticeDays] = useState(String(s.prenoticeDays));
  const [autoPrepare, setAutoPrepare] = useState(s.autoPrepare);

  const addressMissing =
    !creditorAddress.trim() || !creditorPostalCode.trim() || !creditorCity.trim();

  async function save(enabled: boolean) {
    if (!creditorName.trim() || !creditorId.trim()) {
      toast.error('Indica el nombre y el identificador del acreedor.');
      return;
    }
    if ((!s.configured || s.ibanUnreadable) && !creditorIban.trim()) {
      toast.error('Indica el IBAN de la cuenta.');
      return;
    }
    const days = Number(prenoticeDays);
    if (!Number.isInteger(days) || days < 1 || days > 30) {
      toast.error('El preaviso tiene que ser de 1 a 30 días.');
      return;
    }
    if (enabled && addressMissing) {
      toast.error('Para activar la domiciliación falta el domicilio del acreedor.');
      return;
    }
    if (creditorIban.trim() && s.configured) {
      const ok = await confirm({
        title: 'Cambiar la cuenta de cobro',
        description:
          'Los próximos adeudos se cobrarán en la cuenta nueva. Es también la cuenta que se da a los tenants para las transferencias. Los demás super admins recibirán un aviso.',
        confirmLabel: 'Cambiar la cuenta',
      });
      if (!ok) return;
    }
    if (enabled && !s.enabled) {
      const ok = await confirm({
        title: 'Activar la domiciliación',
        description:
          'Los tenants podrán firmar la orden de domiciliación desde su panel y sus cuotas entrarán en las remesas.',
        confirmLabel: 'Activar',
      });
      if (!ok) return;
    }
    let confirmDisable = false;
    if (!enabled && s.enabled) {
      const names = s.sepaTenants.map((t) => t.tenantName);
      const ok = await confirm({
        title: 'Desactivar la domiciliación',
        description:
          names.length > 0
            ? `${names.length === 1 ? 'Este tenant paga' : `Estos ${names.length} tenants pagan`} por domiciliación y ${names.length === 1 ? 'pasará' : 'pasarán'} a pago manual, con un correo: ${names.slice(0, 12).join(', ')}${names.length > 12 ? '…' : ''}. Nadie más podrá firmar la orden hasta que la vuelvas a activar.`
            : 'Nadie podrá firmar la orden de domiciliación hasta que la vuelvas a activar.',
        confirmLabel: 'Desactivar',
        destructive: true,
      });
      if (!ok) return;
      confirmDisable = true;
    }
    try {
      await update.mutateAsync({
        creditorName,
        creditorId,
        // El IBAN solo se envía si se reescribe; si no, se conserva el actual.
        ...(creditorIban.trim() ? { creditorIban: creditorIban.trim() } : {}),
        creditorBic,
        enabled,
        creditorAddress: creditorAddress.trim(),
        creditorPostalCode: creditorPostalCode.trim(),
        creditorCity: creditorCity.trim(),
        prenoticeDays: days,
        autoPrepare,
        ...(confirmDisable ? { confirmDisable: true } : {}),
      });
      setCreditorIban('');
      toast.success('Cuenta SEPA guardada.');
    } catch (err) {
      toast.error(
        err instanceof ApiError
          ? err.body.message
          : 'No se ha podido guardar. Revisa la conexión y vuelve a intentarlo.',
      );
    }
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <CardTitle>Acreedor de la plataforma</CardTitle>
          <Badge variant={s.enabled ? 'default' : 'outline'}>
            {s.enabled ? 'Activada' : 'Desactivada'}
          </Badge>
        </div>
        <CardDescription>
          El IBAN se guarda cifrado.
          {s.configured && s.creditorIbanLast4 && ` Cuenta actual: ····${s.creditorIbanLast4}.`} Es
          también la cuenta que se da a los tenants para pagar por transferencia.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!canEdit && (
          <p className="rounded-md border bg-muted/40 p-2 text-xs text-muted-foreground">
            Solo lectura: los cambios los hace un superadmin.
          </p>
        )}
        {s.ibanUnreadable && (
          <p className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-xs text-destructive">
            El IBAN guardado no se puede leer (¿ha cambiado la clave de cifrado?). Vuelve a
            escribirlo para poder generar remesas.
          </p>
        )}
        <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
          <Fact label="Pagan por domiciliación" value={s.sepaTenants.length} />
          <Fact label="Cuotas esperando remesa" value={s.awaitingRemittance} />
          <Fact label="Adeudos en remesas sin confirmar" value={s.pendingDebits} />
          <Fact label="Mandatos firmados vigentes" value={s.lockingMandates} />
        </dl>
        <fieldset disabled={!canEdit} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="sepa-name">Nombre del acreedor</Label>
            <Input
              id="sepa-name"
              value={creditorName}
              maxLength={140}
              onChange={(e) => setCreditorName(e.target.value)}
              placeholder="TrasterOS SL"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="sepa-id">Identificador del acreedor</Label>
            <Input
              id="sepa-id"
              value={creditorId}
              maxLength={35}
              onChange={(e) => setCreditorId(e.target.value)}
              placeholder="ES97ZZZB12345678"
            />
            {s.lockingMandates > 0 && (
              <p className="text-xs text-muted-foreground">
                No se puede cambiar: aparece en {s.lockingMandates}{' '}
                {s.lockingMandates === 1 ? 'mandato firmado' : 'mandatos firmados'}.
              </p>
            )}
          </div>
          <div className="space-y-1">
            <Label htmlFor="sepa-iban">
              IBAN {s.configured && !s.ibanUnreadable && '(escríbelo solo para cambiarlo)'}
            </Label>
            <Input
              id="sepa-iban"
              value={creditorIban}
              maxLength={42}
              autoComplete="off"
              onChange={(e) => setCreditorIban(e.target.value)}
              placeholder={
                s.configured ? `····${s.creditorIbanLast4}` : 'ES91 2100 0418 4502 0005 1332'
              }
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="sepa-bic">BIC (opcional)</Label>
            <Input
              id="sepa-bic"
              value={creditorBic}
              maxLength={11}
              onChange={(e) => setCreditorBic(e.target.value.toUpperCase())}
              placeholder="BBVAESMMXXX"
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor="sepa-address">Domicilio del acreedor</Label>
            <Input
              id="sepa-address"
              value={creditorAddress}
              maxLength={140}
              onChange={(e) => setCreditorAddress(e.target.value)}
              placeholder="Calle y número"
            />
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label htmlFor="sepa-postal" className="sr-only">
                  Código postal
                </Label>
                <Input
                  id="sepa-postal"
                  value={creditorPostalCode}
                  maxLength={16}
                  onChange={(e) => setCreditorPostalCode(e.target.value)}
                  placeholder="Código postal"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="sepa-city" className="sr-only">
                  Ciudad
                </Label>
                <Input
                  id="sepa-city"
                  value={creditorCity}
                  maxLength={70}
                  onChange={(e) => setCreditorCity(e.target.value)}
                  placeholder="Ciudad"
                />
              </div>
            </div>
            <p
              className={
                addressMissing
                  ? 'text-xs text-amber-700 dark:text-amber-400'
                  : 'text-xs text-muted-foreground'
              }
            >
              Sale en la orden de domiciliación que firman los tenants: sin domicilio no se puede
              activar.
            </p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="sepa-prenotice">Preaviso de cada cargo (días)</Label>
            <Input
              id="sepa-prenotice"
              inputMode="numeric"
              value={prenoticeDays}
              maxLength={2}
              onChange={(e) => setPrenoticeDays(e.target.value.replace(/\D/g, ''))}
            />
            <p className="text-xs text-muted-foreground">
              De 1 a 30. Queda pactado en el mandato que firma cada tenant; cambiarlo no afecta a
              los ya firmados.
            </p>
          </div>
          <label className="flex items-start gap-2 text-sm sm:col-span-2">
            <input
              type="checkbox"
              className="mt-1"
              checked={autoPrepare}
              onChange={(e) => setAutoPrepare(e.target.checked)}
            />
            <span>
              Preparar la remesa automáticamente
              <span className="block text-xs text-muted-foreground">
                Cada mañana, si hay cuotas que domiciliar, se genera la remesa con la primera fecha
                que respeta el preaviso y se avisa a los tenants. Queda sin confirmar: te llega un
                aviso para descargar el fichero y subirlo al banco.
              </span>
            </span>
          </label>
        </fieldset>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => void save(s.enabled)} disabled={update.isPending || !canEdit}>
            Guardar
          </Button>
          <Button
            variant={s.enabled ? 'destructive' : 'outline'}
            onClick={() => void save(!s.enabled)}
            disabled={update.isPending || !canEdit}
          >
            {s.enabled ? 'Desactivar' : 'Activar'}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function Fact({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-md border p-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-base font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

/** Mandatos de los tenants: quién ha firmado, con qué cuenta y si domicilia. */
function MandatesCard() {
  const canEdit = useIsSuperadmin();
  const confirm = useConfirm();
  const mandates = useAdminPlatformSepaMandates();
  const setMode = useSetBillingMode();
  const reinclude = useReincludePlatformSepaTenant();
  const [filter, setFilter] = useState<'all' | 'signed_manual' | 'excluded'>('all');
  useEffect(() => {
    const f = new URLSearchParams(window.location.search).get('filter');
    if (f === 'signed_manual' || f === 'excluded') setFilter(f);
  }, []);

  const rows = (mandates.data ?? []).filter((r) =>
    filter === 'signed_manual'
      ? r.signedButNotSepa
      : filter === 'excluded'
        ? r.excludedFromRemittances
        : true,
  );

  async function toSepa(r: PlatformSepaMandateRowDto) {
    const ok = await confirm({
      title: `Domiciliar la cuota de ${r.tenantName}`,
      description: `Su cuota se cobrará por domiciliación en la cuenta ····${r.ibanLast4}.`,
      confirmLabel: 'Pasar a domiciliación',
    });
    if (!ok) return;
    try {
      await setMode.mutateAsync({ id: r.tenantId, mode: 'sepa' });
      toast.success('Cuota domiciliada.');
      void mandates.refetch();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo.');
    }
  }

  async function back(r: PlatformSepaMandateRowDto) {
    try {
      await reinclude.mutateAsync(r.tenantId);
      toast.success('Vuelve a entrar en las remesas.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo.');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Mandatos de los tenants</CardTitle>
        <CardDescription>
          El vigente de cada tenant (o el último, si ya no tiene ninguno). El historial completo y
          los PDF de los anteriores están en la ficha de cada tenant.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap gap-2 text-xs">
          {(
            [
              ['all', 'Todos'],
              ['signed_manual', 'Firmado y aún en pago manual'],
              ['excluded', 'Fuera de las remesas'],
            ] as const
          ).map(([key, label]) => (
            <Button
              key={key}
              size="sm"
              variant={filter === key ? 'default' : 'outline'}
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {label}
            </Button>
          ))}
        </div>
        {mandates.isError ? (
          <AdminError onRetry={() => void mandates.refetch()} />
        ) : mandates.isLoading ? (
          <p className="py-4 text-center text-sm text-muted-foreground">Cargando…</p>
        ) : rows.length === 0 ? (
          <p className="py-4 text-center text-sm text-muted-foreground">No hay mandatos.</p>
        ) : (
          <ul className="divide-y rounded-md border">
            {rows.map((r) => (
              <li key={r.id} className="flex flex-wrap items-start justify-between gap-2 p-3">
                <div className="min-w-0 space-y-1 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      href={`/admin/tenants/${r.tenantId}?tab=payments`}
                      className="font-medium hover:underline"
                    >
                      {r.tenantName}
                    </Link>
                    <Badge variant={r.status === 'active' ? 'default' : 'outline'}>
                      {r.status === 'active'
                        ? r.signatureStatus === 'pending'
                          ? 'Sin firmar'
                          : 'Vigente'
                        : r.status === 'expired'
                          ? 'Caducado'
                          : 'Cancelado'}
                    </Badge>
                    {r.pendingDebit && <Badge variant="secondary">Adeudo en remesa</Badge>}
                    {r.excludedFromRemittances && (
                      <Badge variant="destructive">Fuera de las remesas</Badge>
                    )}
                    {r.tenantCancelled && <Badge variant="outline">Dado de baja</Badge>}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    ····{r.ibanLast4} · {r.sequenceType === 'FRST' ? 'primer adeudo' : 'recurrente'}{' '}
                    · firmado el {formatDate(r.signedAt)}
                    {r.lastCollectedAt ? ` · último adeudo ${formatDate(r.lastCollectedAt)}` : ''}
                    {r.status === 'active' ? ` · caduca el ${formatDate(r.expiresOn)}` : ''} ·{' '}
                    {MODE[r.billingMode ?? ''] ?? 'Sin suscripción'}
                  </p>
                </div>
                <div className="flex flex-wrap gap-1">
                  {canEdit && r.hasDocument && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void downloadSepaMandatePdf(r.tenantId, r)}
                    >
                      PDF
                    </Button>
                  )}
                  {canEdit && r.signedButNotSepa && (
                    <Button size="sm" variant="outline" onClick={() => void toSepa(r)}>
                      Pasar a domiciliación
                    </Button>
                  )}
                  {canEdit && r.excludedFromRemittances && (
                    <Button size="sm" variant="outline" onClick={() => void back(r)}>
                      Volver a incluir
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
