'use client';

import { buildSepaMandateDocument } from '@storageos/shared';
import { Download, Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { useFiscalDataGate } from './fiscal-data-gate';

import { useConfirm } from '@/components/confirm-provider';
import { SignaturePad } from '@/components/move-in/signature-pad';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ApiError, apiFetchBlob } from '@/lib/auth/api';
import { formatDate, formatDateTime, formatEur } from '@/lib/format';
import {
  useCancelSaasSepaMandate,
  useCreateSaasSepaMandate,
  useSaasSepaMandate,
  useSaasSepaMandateTerms,
  useSaasSepaNextDebit,
} from '@/lib/saas-billing/hooks';

/**
 * Domiciliación de la cuota en la cuenta del tenant. El tenant da su IBAN y
 * firma la orden de domiciliación aquí (dibujando o escribiendo su nombre),
 * con el preaviso pactado. En la prueba (o en solo lectura) firmar pasa la
 * cuota a cobrarse por domiciliación; si no, el cambio lo activa soporte.
 */
export function SepaMandateSection({
  billingMode,
  subscriptionStatus,
  hasStripeSubscription,
}: {
  billingMode: string;
  subscriptionStatus: string;
  hasStripeSubscription: boolean;
}) {
  const ask = useConfirm();
  // Firmar en la prueba o en solo lectura (sin Stripe) pasa la cuota a domiciliación.
  const signingSwitches =
    billingMode === 'manual' &&
    !hasStripeSubscription &&
    (subscriptionStatus === 'trial' || subscriptionStatus === 'expired');
  const mandate = useSaasSepaMandate();
  const m = mandate.data ?? null;
  // Cambiar de cuenta: firmar otra orden que sustituye a la vigente.
  const [changing, setChanging] = useState(false);
  const terms = useSaasSepaMandateTerms(!mandate.isLoading);
  const nextDebit = useSaasSepaNextDebit(billingMode === 'sepa' && !!m);
  const [showBreakdown, setShowBreakdown] = useState(false);
  const createMandate = useCreateSaasSepaMandate();
  const gate = useFiscalDataGate();
  const cancelMandate = useCancelSaasSepaMandate();
  const [iban, setIban] = useState('');
  const [bic, setBic] = useState('');
  const [debtor, setDebtor] = useState({
    signerName: '',
    address: '',
    postalCode: '',
    city: '',
    country: 'ES',
    place: '',
  });
  const [method, setMethod] = useState<'drawn' | 'typed'>('typed');
  const [image, setImage] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const [accept, setAccept] = useState(false);
  const [downloading, setDownloading] = useState(false);

  const t = terms.data;
  useEffect(() => {
    if (!t) return;
    setDebtor((d) => ({
      signerName: d.signerName || t.debtor.name,
      address: d.address || t.debtor.address,
      postalCode: d.postalCode || t.debtor.postalCode,
      city: d.city || t.debtor.city,
      country: d.country || t.debtor.country,
      place: d.place || t.debtor.city,
    }));
  }, [t]);

  if (mandate.isLoading) return null;

  // Domiciliado al firmar en la prueba y aún sin cobrar nada: se puede cancelar
  // (la cuota vuelve al pago manual).
  const cancellableInTrial =
    !!m &&
    billingMode === 'sepa' &&
    !hasStripeSubscription &&
    m.sequenceType === 'FRST' &&
    !m.lastCollectedAt &&
    (subscriptionStatus === 'trial' || subscriptionStatus === 'expired');

  const set = (k: keyof typeof debtor) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setDebtor((d) => ({ ...d, [k]: e.target.value }));

  async function onCreate() {
    // Antes de firmar la orden, los datos de facturación (van en la factura).
    await gate.run(() => createNow());
  }

  async function createNow() {
    if (!iban.trim()) {
      toast.error('Indica el IBAN de tu cuenta.');
      return;
    }
    // Si acaba de completar sus datos de facturación (diálogo previo), se usan
    // para rellenar lo que falte del titular.
    let d = debtor;
    if (!d.signerName.trim() || !d.address.trim() || !d.city.trim()) {
      const fresh = (await terms.refetch()).data;
      if (fresh) {
        d = {
          signerName: d.signerName || fresh.debtor.name,
          address: d.address || fresh.debtor.address,
          postalCode: d.postalCode || fresh.debtor.postalCode,
          city: d.city || fresh.debtor.city,
          country: d.country || fresh.debtor.country,
          place: d.place || fresh.debtor.city,
        };
        setDebtor(d);
      }
    }
    if (!d.signerName.trim() || !d.address.trim() || !d.city.trim()) {
      toast.error('Completa el nombre y el domicilio del titular de la cuenta.');
      return;
    }
    if (method === 'drawn' ? !image : !typed.trim()) {
      toast.error('Falta tu firma.');
      return;
    }
    if (!accept) {
      toast.error('Marca la casilla para autorizar la domiciliación.');
      return;
    }
    try {
      await createMandate.mutateAsync({
        iban: iban.trim(),
        bic: bic.trim(),
        ...d,
        place: d.place.trim() || d.city.trim(),
        method,
        ...(method === 'drawn'
          ? { signatureImage: image ?? '' }
          : { typedSignature: typed.trim() }),
        accept: true,
      });
      setIban('');
      setBic('');
      setChanging(false);
      toast.success(
        changing
          ? 'Cuenta cambiada: los próximos cargos irán a la cuenta nueva.'
          : signingSwitches || billingMode === 'sepa'
            ? 'Orden de domiciliación firmada. A partir de ahora tu cuota se cobra por domiciliación.'
            : 'Orden de domiciliación firmada. Te avisaremos cuando empecemos a cobrar tu cuota por domiciliación.',
      );
    } catch (err) {
      if (gate.handleError(err, () => createNow())) return;
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo firmar el mandato.');
    }
  }

  async function onCancel() {
    if (
      !(await ask({
        title: 'Cancelar el mandato',
        description:
          billingMode === 'sepa'
            ? 'Tu cuota deja de cobrarse por domiciliación y vuelve al pago manual (tarjeta o transferencia).'
            : 'La orden de domiciliación deja de valer.',
        confirmLabel: 'Cancelar el mandato',
        destructive: true,
      }))
    )
      return;
    try {
      await cancelMandate.mutateAsync();
      toast.success(
        billingMode === 'sepa'
          ? 'Mandato cancelado. Tu cuota vuelve al pago manual.'
          : 'Mandato cancelado.',
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  async function download(reference: string) {
    setDownloading(true);
    try {
      const blob = await apiFetchBlob('/settings/saas-billing/sepa-mandate/document');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `mandato-${reference}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      toast.error('No se pudo descargar el mandato.');
    } finally {
      setDownloading(false);
    }
  }

  const preview =
    t?.creditor && iban.trim().length >= 8
      ? buildSepaMandateDocument({
          reference: 'Se asigna al firmar',
          creditor: t.creditor,
          debtor: {
            name: debtor.signerName,
            address: debtor.address,
            postalCode: debtor.postalCode,
            city: debtor.city,
            country: debtor.country,
          },
          iban: iban.replace(/\s+/g, '').toUpperCase(),
          bic: bic.trim() || null,
          prenoticeDays: t.prenoticeDays,
          place: debtor.place || debtor.city,
          date: new Intl.DateTimeFormat('es-ES', { dateStyle: 'long' }).format(new Date()),
        })
      : null;

  return (
    <Card>
      {gate.dialog}
      <CardHeader>
        <CardTitle className="text-base">Domiciliación SEPA (cobro directo)</CardTitle>
        <p className="text-xs text-muted-foreground">
          Autoriza a TrasterOS a domiciliar tu cuota directamente en tu cuenta, sin pasar por
          Stripe.{' '}
          {billingMode === 'sepa'
            ? 'Tu cuota se cobra por domiciliación con este mandato.'
            : signingSwitches
              ? 'Al firmar aquí la orden de domiciliación, tu cuota pasa a cobrarse por domiciliación.'
              : 'Firma aquí la orden de domiciliación; el cambio al cobro por SEPA lo activa nuestro equipo de soporte.'}
        </p>
      </CardHeader>
      <CardContent className="space-y-3">
        {m && !changing ? (
          <div className="space-y-2 text-sm">
            <div className="flex flex-wrap items-center gap-1">
              <span>
                Mandato <span className="font-mono">{m.reference}</span> · IBAN ····
                {m.ibanLast4} · {m.sequenceType === 'FRST' ? 'sin cobros aún' : 'recurrente'}
              </span>
              {m.signatureStatus === 'signed' ? (
                <Badge className="bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">
                  Firmado
                </Badge>
              ) : (
                <Badge variant="outline">Firmado antes de la firma en la app</Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              Caduca el {formatDate(m.expiresOn)} si no se cobra nada antes.
            </p>
            {m.signatureStatus === 'signed' && m.signedAtTimestamp && (
              <p className="text-xs text-muted-foreground">
                Firmado el {formatDateTime(m.signedAtTimestamp)}
                {m.signedByName ? ` · titular de la cuenta: ${m.signedByName}` : ''}.
              </p>
            )}
            {t?.newAccountRequestedAt && (
              <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
                Te hemos pedido el {formatDate(t.newAccountRequestedAt)} que domicilies la cuota en
                otra cuenta: pulsa «Cambiar de cuenta» y firma la orden con la nueva.
              </p>
            )}
            {billingMode === 'sepa' && nextDebit.data && (
              <div className="rounded-md border p-2 text-xs">
                <p className="text-sm">
                  <span className="font-medium">Próximo adeudo:</span>{' '}
                  {formatEur(nextDebit.data.amount)} el {formatDate(nextDebit.data.date)}
                  {nextDebit.data.status === 'scheduled' ? ' (aproximado)' : ''} · cuenta ····
                  {nextDebit.data.ibanLast4}
                </p>
                <p className="text-muted-foreground">
                  {nextDebit.data.status === 'announced'
                    ? 'Ya te hemos enviado el preaviso con la fecha y el importe.'
                    : 'Te enviaremos el preaviso por correo antes del cargo.'}
                  {nextDebit.data.installments.length > 1 &&
                    ` Reúne ${nextDebit.data.installments.length} cuotas: ${nextDebit.data.installments
                      .map((i) => `${formatDate(i.date)} (${formatEur(i.amount)})`)
                      .join(', ')}.`}
                </p>
                {nextDebit.data.breakdown && (
                  <>
                    <button
                      type="button"
                      className="mt-1 text-primary underline underline-offset-2"
                      aria-expanded={showBreakdown}
                      onClick={() => setShowBreakdown((v) => !v)}
                    >
                      {showBreakdown ? 'Ocultar desglose' : 'Ver desglose'}
                    </button>
                    {showBreakdown && (
                      <dl className="mt-1 space-y-0.5">
                        {nextDebit.data.breakdown.lines.map((l) => (
                          <div key={l.label} className="flex justify-between gap-2">
                            <dt className="min-w-0 truncate">{l.label}</dt>
                            <dd className="tabular-nums">{formatEur(l.amount)}</dd>
                          </div>
                        ))}
                        {nextDebit.data.breakdown.couponDiscount > 0 && (
                          <div className="flex justify-between gap-2">
                            <dt>
                              Cupón
                              {nextDebit.data.breakdown.couponCode
                                ? ` ${nextDebit.data.breakdown.couponCode}`
                                : ''}
                            </dt>
                            <dd className="tabular-nums">
                              −{formatEur(nextDebit.data.breakdown.couponDiscount)}
                            </dd>
                          </div>
                        )}
                        {nextDebit.data.breakdown.vatAmount > 0 && (
                          <p className="text-muted-foreground">
                            Incluye {formatEur(nextDebit.data.breakdown.vatAmount)} de IVA (
                            {nextDebit.data.breakdown.vatRate} %).
                          </p>
                        )}
                      </dl>
                    )}
                  </>
                )}
              </div>
            )}
            {t?.pendingDebitInfo && (
              <p className="text-xs text-muted-foreground">
                Tienes un cargo de {formatEur(t.pendingDebitInfo.amount)} ya anunciado para el{' '}
                {formatDate(t.pendingDebitInfo.collectionDate)}: podrás cancelar la domiciliación
                cuando se cobre. Si cambias de cuenta, ese cargo se cobrará en la cuenta ····
                {t.pendingDebitInfo.ibanLast4}.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {m.signatureStatus === 'signed' && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => download(m.reference)}
                  disabled={downloading}
                >
                  <Download className="mr-1 size-4" /> Descargar mandato
                </Button>
              )}
              {t?.available && (
                <Button variant="outline" size="sm" onClick={() => setChanging(true)}>
                  Cambiar de cuenta
                </Button>
              )}
              {billingMode === 'sepa' && !cancellableInTrial ? (
                <p className="text-xs text-muted-foreground">
                  Tu cuota se cobra por SEPA con este mandato. Para dejar de domiciliarla,
                  escríbenos desde Soporte.
                </p>
              ) : (
                !t?.pendingDebit && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={onCancel}
                    disabled={cancelMandate.isPending}
                  >
                    Cancelar mandato
                  </Button>
                )
              )}
            </div>
          </div>
        ) : terms.isLoading ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : !t?.available ? (
          <p className="text-sm text-muted-foreground">
            {t?.unavailableReason === 'tenant_cancelled'
              ? 'Tu cuenta está dada de baja: no se puede domiciliar la cuota. Si quieres volver, contacta con nosotros.'
              : 'La domiciliación de la cuota no está disponible ahora mismo. Si te interesa, escríbenos desde Soporte.'}
          </p>
        ) : (
          <div className="space-y-4">
            {changing && m && (
              <p className="rounded-md border bg-muted/40 p-2 text-xs text-muted-foreground">
                Firma una orden nueva con la cuenta nueva: sustituye a la de la cuenta ····
                {m.ibanLast4}, que deja de valer.{' '}
                {t.pendingDebitInfo &&
                  `El cargo de ${formatEur(t.pendingDebitInfo.amount)} del ${formatDate(t.pendingDebitInfo.collectionDate)}, ya anunciado, se cobrará todavía en la cuenta ····${t.pendingDebitInfo.ibanLast4}; los siguientes, en la nueva. `}
                <button
                  type="button"
                  className="underline underline-offset-2"
                  onClick={() => setChanging(false)}
                >
                  No cambiar
                </button>
              </p>
            )}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="sm-iban">IBAN de tu cuenta</Label>
                <Input
                  id="sm-iban"
                  value={iban}
                  onChange={(e) => setIban(e.target.value)}
                  placeholder="ES91 2100 0418 4502 0005 1332"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="sm-bic">BIC (opcional)</Label>
                <Input
                  id="sm-bic"
                  value={bic}
                  maxLength={11}
                  onChange={(e) => setBic(e.target.value.toUpperCase())}
                  placeholder="BBVAESMMXXX"
                />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="sm-name">Titular de la cuenta</Label>
                <Input id="sm-name" value={debtor.signerName} onChange={set('signerName')} />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="sm-address">Domicilio</Label>
                <Input id="sm-address" value={debtor.address} onChange={set('address')} />
              </div>
              <div className="grid grid-cols-3 gap-2 sm:col-span-2">
                <Input
                  aria-label="Código postal"
                  value={debtor.postalCode}
                  maxLength={16}
                  onChange={set('postalCode')}
                  placeholder="C. P."
                />
                <Input
                  aria-label="Ciudad"
                  value={debtor.city}
                  maxLength={70}
                  onChange={set('city')}
                  placeholder="Ciudad"
                />
                <Input
                  aria-label="País"
                  value={debtor.country}
                  maxLength={2}
                  onChange={set('country')}
                  placeholder="País"
                />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="sm-place">Lugar de la firma</Label>
                <Input id="sm-place" value={debtor.place} maxLength={70} onChange={set('place')} />
              </div>
            </div>

            {preview && (
              <div className="space-y-2 rounded-md border p-3 text-xs">
                <p className="text-sm font-medium">{preview.title}</p>
                <dl className="divide-y">
                  {preview.fields.map((f) => (
                    <div
                      key={f.label}
                      className="grid grid-cols-1 gap-1 py-1 sm:grid-cols-[14rem_1fr]"
                    >
                      <dt className="text-muted-foreground">{f.label}</dt>
                      <dd>{f.value}</dd>
                    </div>
                  ))}
                </dl>
                {preview.clauses.map((c) => (
                  <p key={c} className="text-muted-foreground">
                    {c}
                  </p>
                ))}
              </div>
            )}

            <div className="space-y-2">
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={method === 'typed' ? 'default' : 'outline'}
                  onClick={() => setMethod('typed')}
                >
                  Escribir mi nombre
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={method === 'drawn' ? 'default' : 'outline'}
                  onClick={() => setMethod('drawn')}
                >
                  Dibujar la firma
                </Button>
              </div>
              {method === 'drawn' ? (
                <SignaturePad onChange={setImage} />
              ) : (
                <Input
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  placeholder="Nombre completo de quien firma"
                />
              )}
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5 size-4"
                  checked={accept}
                  onChange={(e) => setAccept(e.target.checked)}
                />
                <span>
                  Soy titular de la cuenta (o estoy autorizado) y autorizo a{' '}
                  {t.creditor?.name ?? 'TrasterOS'} a domiciliar la cuota en las condiciones de esta
                  orden, con un preaviso de {t.prenoticeDays} días de cada cargo.
                </span>
              </label>
              <Button onClick={onCreate} disabled={createMandate.isPending}>
                {createMandate.isPending && <Loader2 className="mr-2 size-4 animate-spin" />}
                Firmar la orden de domiciliación
              </Button>
              <p className="text-xs text-muted-foreground">
                Guardamos tu firma con la fecha, la hora y la conexión desde la que firmas como
                prueba de la autorización.
              </p>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
