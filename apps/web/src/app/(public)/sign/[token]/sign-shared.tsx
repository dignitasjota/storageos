'use client';

import { tenantPaymentMethod } from '@storageos/shared';
import { CheckCircle2, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useState, useRef } from 'react';
import { toast } from 'sonner';

import type {
  ContractSignViewDto,
  PortalChargeResultDto,
  PortalInvoiceDto,
  PortalPaymentOptionsDto,
  RedsysPayMethod,
  SetupIntentResponseDto,
  SignResultDto,
} from '@storageos/shared';

import { FirstPaymentSummary } from '@/app/(public)/s/[slug]/first-payment-summary';
import { FunnelSteps } from '@/app/(public)/s/[slug]/funnel-steps';
import { trackEvent } from '@/app/(public)/s/[slug]/google-analytics';
import { type PublicWebLocale } from '@/app/(public)/s/[slug]/i18n/messages';
import { formatPrice } from '@/app/(public)/s/[slug]/templates';
import { StripeSetupForm } from '@/components/billing/stripe-setup-form';
import { SignaturePad } from '@/components/move-in/signature-pad';
import { DemoCardPayment } from '@/components/payments/demo-card-payment';
import { OfflinePaymentChoice } from '@/components/payments/offline-payment-choice';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { tenantGa4Context } from '@/lib/analytics/ga4-context';
import { trackPurchase } from '@/lib/analytics/tenant-track';
import { ApiError, apiFetch } from '@/lib/auth/api';
import { fetchPortalRedsysRedirect, submitRedsysForm } from '@/lib/payments/redsys';
import { confirmCardPayment } from '@/lib/payments/stripe-confirm';

/**
 * Página de firma de contrato (`/sign/[token]` y `/sign/[token]/l/[locale]`).
 * El marco `TenantWebChrome` lo pone el `page.tsx` (Server Component) — este
 * componente ya no lo envuelve. `initialView`/`initialError` los precarga el
 * servidor (`get-sign-view.ts`) para no repetir el fetch en cliente al montar.
 */
export function SignPageBody({
  token,
  locale,
  initialView = null,
  initialError = null,
}: {
  token: string;
  locale: PublicWebLocale;
  initialView?: ContractSignViewDto | null;
  initialError?: string | null;
}) {
  const t = useTranslations('publicWeb.sign');
  const tFunnel = useTranslations('publicWeb.funnel');
  const [view, setView] = useState<ContractSignViewDto | null>(initialView);
  const [loadError, setLoadError] = useState<string | null>(initialError);
  const [method, setMethod] = useState<'drawn' | 'typed'>('drawn');
  const [drawn, setDrawn] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  // El nombre del inquilino ya viene en la vista precargada en el servidor.
  const [signerName, setSignerName] = useState(initialView?.customerName ?? '');
  const [accept, setAccept] = useState(false);
  // Condiciones generales de contratación: casilla obligatoria antes de pagar.
  const [acceptGeneral, setAcceptGeneral] = useState(false);
  // Empieza dentro del plazo de desistimiento: hay que pedir empezar ya.
  const [immediateStart, setImmediateStart] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<SignResultDto | null>(null);
  const [pending, setPending] = useState<PortalInvoiceDto[]>([]);
  // Vuelve al enlace tras firmar: sesión para pagar lo pendiente.
  const [payToken, setPayToken] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [pendingFailed, setPendingFailed] = useState(false);
  const [changingDeposit, setChangingDeposit] = useState(false);

  async function loadPending(portalToken: string) {
    setPendingFailed(false);
    try {
      const invoices = await apiFetch<PortalInvoiceDto[]>('/portal/me/invoices', {
        requiresAuth: false,
        headers: { Authorization: `Bearer ${portalToken}` },
      });
      // Lo que queda por pagar (también el primer pago, cuya factura se emite al pagarlo).
      setPending(
        invoices.filter(
          (i) => i.status === 'issued' || i.status === 'overdue' || i.status === 'draft',
        ),
      );
    } catch {
      // Sin la lista no se puede ofrecer el pago: se dice y se deja reintentar.
      setPendingFailed(true);
    }
  }

  async function changeDepositMethod(method: 'online' | 'cash') {
    if (view?.depositPaymentMethod === method) return;
    setChangingDeposit(true);
    try {
      setView(
        await apiFetch<ContractSignViewDto>(`/public/move-in/sign/${token}/deposit-method`, {
          method: 'POST',
          requiresAuth: false,
          json: { method },
        }),
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('depositChoiceError'));
    } finally {
      setChangingDeposit(false);
    }
  }

  async function reloadView() {
    try {
      const v = await apiFetch<ContractSignViewDto>(`/public/move-in/sign/${token}`, {
        requiresAuth: false,
      });
      setView(v);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.body.message : t('invalidFallback'));
    }
  }

  async function openPayment() {
    setOpening(true);
    try {
      // Contrato firmado antes de que existiera la casilla: se aceptan ahora.
      if (view && !view.generalTerms.accepted) {
        const accepted = await apiFetch<ContractSignViewDto['generalTerms']>(
          `/public/move-in/sign/${token}/general-terms`,
          {
            method: 'POST',
            requiresAuth: false,
            json: { generalTermsHash: view.generalTerms.hash },
          },
        );
        setView({ ...view, generalTerms: accepted });
      }
      const res = await apiFetch<{ portalToken: string }>(`/public/move-in/sign/${token}/payment`, {
        method: 'POST',
        requiresAuth: false,
      });
      setPayToken(res.portalToken);
      await loadPending(res.portalToken);
    } catch (err) {
      if (err instanceof ApiError && err.body.code === 'general_terms_changed') {
        toast.error(t('generalTermsChanged'));
        setAcceptGeneral(false);
        await reloadView();
      } else {
        toast.error(err instanceof ApiError ? err.body.message : t('paymentStartError'));
      }
    } finally {
      setOpening(false);
    }
  }

  useEffect(() => {
    // Ya resuelto en servidor (caso normal) — no repetir el fetch en cliente.
    if (initialView || initialError) return;
    apiFetch<ContractSignViewDto>(`/public/move-in/sign/${token}`, { requiresAuth: false })
      .then((v) => {
        setView(v);
        setSignerName((n) => n || v.customerName);
      })
      .catch((err) =>
        setLoadError(err instanceof ApiError ? err.body.message : t('invalidFallback')),
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  async function submit() {
    setSubmitting(true);
    // Con «Aceptar todas»: el servidor manda el primer pago a su Google Analytics.
    const ga4 = view ? tenantGa4Context(view.tenantSlug, view.googleAnalyticsId) : undefined;
    try {
      const res = await apiFetch<SignResultDto>(`/public/move-in/sign/${token}`, {
        method: 'POST',
        requiresAuth: false,
        json: {
          signerName,
          method,
          accept: true,
          ...(method === 'drawn' ? { signatureImage: drawn } : { typedSignature: typed }),
          // Lo que ha leído: si el contrato cambió entretanto, no se firma.
          ...(view?.termsHash ? { termsHash: view.termsHash } : {}),
          // Las condiciones generales que ha aceptado con la casilla.
          ...(view ? { generalTermsHash: view.generalTerms.hash } : {}),
          ...(view?.withdrawal.immediateStartRequired ? { immediateStart } : {}),
          ...(ga4 ? { ga4 } : {}),
        },
      });
      trackEvent('contract_signed');
      setResult(res);
      if (res.portalToken) await loadPending(res.portalToken);
    } catch (err) {
      if (err instanceof ApiError && err.body.code === 'terms_changed') {
        toast.error(t('termsChanged'));
        setAccept(false);
        await reloadView();
      } else if (err instanceof ApiError && err.body.code === 'general_terms_changed') {
        toast.error(t('generalTermsChanged'));
        setAcceptGeneral(false);
        await reloadView();
      } else {
        toast.error(err instanceof ApiError ? err.body.message : t('submitError'));
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (loadError) {
    return (
      <Centered>
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle>{t('invalidTitle')}</CardTitle>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground">{loadError}</CardContent>
        </Card>
      </Centered>
    );
  }

  if (!view) {
    return (
      <Centered>
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </Centered>
    );
  }

  const brandColor = view.brandColor ?? undefined;

  if (result || view.alreadySigned) {
    const portalToken = result?.portalToken ?? payToken;
    return (
      <ContentShell>
        <Card className="w-full">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CheckCircle2 className="size-5 text-green-600" /> {t('signedTitle')}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p>
              {result || view.paymentPending
                ? t('signedBody', { contractNumber: view.contractNumber, unitCode: view.unitCode })
                : t('signedDoneBody', { contractNumber: view.contractNumber })}
            </p>
            {view.isTest && (
              <p className="rounded-md border border-amber-200 bg-amber-50 p-3 text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
                Es una prueba: no hay nada que pagar. Un cliente real pagaría aquí la primera
                factura y recibiría su acceso. Ya puedes volver a tu panel.
              </p>
            )}
            {pending.length > 0 && portalToken ? (
              <BookingPayment
                portalToken={portalToken}
                invoice={paymentHead(pending)}
                locale={locale}
                serverConversion={view.serverConversion === true}
                tenantSlug={view.tenantSlug}
                onRefresh={() => void loadPending(portalToken)}
              />
            ) : pendingFailed && portalToken ? (
              <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
                <p>{t('pendingLoadError')}</p>
                <Button variant="outline" onClick={() => void loadPending(portalToken)}>
                  {t('retry')}
                </Button>
              </div>
            ) : !result && view.paymentPending ? (
              <>
                {!view.generalTerms.accepted && (
                  <GeneralTermsCheck
                    checked={acceptGeneral}
                    onChange={setAcceptGeneral}
                    url={view.generalTerms.url}
                  />
                )}
                <Button
                  onClick={() => void openPayment()}
                  disabled={opening || (!view.generalTerms.accepted && !acceptGeneral)}
                  className={brandColor ? 'w-full text-white' : 'w-full'}
                  style={brandColor ? { backgroundColor: brandColor } : undefined}
                >
                  {opening && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                  {t('payPendingButton')}
                </Button>
              </>
            ) : (
              <p className="text-muted-foreground">{t('emailNotice')}</p>
            )}
            {!result && (
              <details className="rounded-md border bg-muted/30 p-3">
                <summary className="cursor-pointer font-medium">{t('viewSignedTerms')}</summary>
                <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap text-xs">
                  {view.termsText}
                </pre>
              </details>
            )}
          </CardContent>
        </Card>
      </ContentShell>
    );
  }

  const canSubmit =
    accept &&
    acceptGeneral &&
    (!view.withdrawal.immediateStartRequired || immediateStart) &&
    signerName.trim().length >= 2 &&
    (method === 'drawn' ? !!drawn : typed.trim().length >= 2);

  return (
    <ContentShell>
      <FunnelSteps
        current={2}
        total={2}
        label={tFunnel('stepSign')}
        stepOfLabel={tFunnel('stepOf', { current: 2, total: 2 })}
      />
      <Card className="w-full">
        <CardHeader>
          <CardTitle>{t('title')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Desglose de precio con IVA ANTES de firmar (evita sorpresa en el
              paso de pago). El alquiler lleva IVA 21%; la fianza es una garantía
              sin IVA. */}
          {view.preOpening && !view.preOpening.startedAt && (
            <p className="rounded-md border border-sky-200 bg-sky-50 p-3 text-sm text-sky-900 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-100">
              {view.preOpening.openingDate
                ? t('preOpeningDate', {
                    date: new Date(`${view.preOpening.openingDate}T12:00:00Z`).toLocaleDateString(
                      locale === 'en' ? 'en-GB' : 'es-ES',
                      { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' },
                    ),
                  })
                : t('preOpeningNoDate')}
            </p>
          )}
          {view.canChooseDepositAtFacility && (
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">{t('depositChoiceTitle')}</legend>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={view.depositPaymentMethod === 'online' ? 'default' : 'outline'}
                  aria-pressed={view.depositPaymentMethod === 'online'}
                  disabled={changingDeposit}
                  onClick={() => void changeDepositMethod('online')}
                >
                  {t('depositChoiceOnline')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={view.depositPaymentMethod === 'cash' ? 'default' : 'outline'}
                  aria-pressed={view.depositPaymentMethod === 'cash'}
                  disabled={changingDeposit}
                  onClick={() => void changeDepositMethod('cash')}
                >
                  {t('depositChoiceFacility')}
                </Button>
              </div>
              {view.depositPaymentMethod === 'cash' && (
                <p className="text-xs text-muted-foreground">{t('depositChoiceHint')}</p>
              )}
            </fieldset>
          )}
          <FirstPaymentSummary quote={view.firstPayment} locale={locale} />
          {view.depositAmount > 0 && view.depositPaymentMethod === 'cash' && (
            <p className="text-xs text-muted-foreground">{t('depositCash')}</p>
          )}

          <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-md border bg-muted/30 p-3 text-xs">
            {view.termsText}
          </pre>

          <div className="space-y-1">
            <Label htmlFor="sign-signer-name">{t('signerNameLabel')}</Label>
            <Input
              id="sign-signer-name"
              autoComplete="name"
              value={signerName}
              onChange={(e) => setSignerName(e.target.value)}
            />
          </div>

          <div className="flex gap-2 text-sm">
            <Button
              type="button"
              variant={method === 'drawn' ? 'default' : 'outline'}
              size="sm"
              onClick={() => setMethod('drawn')}
            >
              {t('drawSignature')}
            </Button>
            <Button
              type="button"
              variant={method === 'typed' ? 'default' : 'outline'}
              size="sm"
              onClick={() => setMethod('typed')}
            >
              {t('typeSignature')}
            </Button>
          </div>

          {method === 'drawn' ? (
            <SignaturePad
              onChange={setDrawn}
              emptyLabel={t('signatureEmpty')}
              filledLabel={t('signatureFilled')}
              clearLabel={t('signatureClear')}
              tooLargeLabel={t('signatureTooLarge')}
            />
          ) : (
            <div className="space-y-1">
              <Label htmlFor="sign-typed">{t('typeSignatureLabel')}</Label>
              <Input id="sign-typed" value={typed} onChange={(e) => setTyped(e.target.value)} />
            </div>
          )}

          <label className="flex items-start gap-2 text-sm">
            <Checkbox checked={accept} onCheckedChange={(v) => setAccept(v === true)} />
            <span>{t('acceptTerms')}</span>
          </label>
          <GeneralTermsCheck
            checked={acceptGeneral}
            onChange={setAcceptGeneral}
            url={view.generalTerms.url}
          />
          {view.withdrawal.immediateStartRequired && (
            <label className="flex items-start gap-2 text-sm">
              <Checkbox
                checked={immediateStart}
                onCheckedChange={(v) => setImmediateStart(v === true)}
                aria-label={t('immediateStartLabel')}
              />
              <span>{t('immediateStart')}</span>
            </label>
          )}
          {view.withdrawal.applies && view.withdrawal.deadline && (
            <p className="text-xs text-muted-foreground">
              {t('withdrawalNotice', {
                date: new Date(`${view.withdrawal.deadline}T12:00:00Z`).toLocaleDateString(
                  locale === 'en' ? 'en-GB' : 'es-ES',
                  { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' },
                ),
              })}
            </p>
          )}

          <Button
            onClick={submit}
            disabled={!canSubmit || submitting}
            className={brandColor ? 'w-full text-white' : 'w-full'}
            style={brandColor ? { backgroundColor: brandColor } : undefined}
          >
            {submitting && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {t('submit')}
          </Button>
        </CardContent>
      </Card>
    </ContentShell>
  );
}

/** Casilla obligatoria de las Condiciones Generales de Contratación (con enlace). */
function GeneralTermsCheck({
  checked,
  onChange,
  url,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  url: string;
}) {
  const t = useTranslations('publicWeb.sign');
  return (
    <label className="flex items-start gap-2 text-sm">
      <Checkbox
        checked={checked}
        onCheckedChange={(v) => onChange(v === true)}
        aria-label={t('acceptGeneralTermsLabel')}
      />
      <span>
        {t.rich('acceptGeneralTerms', {
          link: (chunks) => (
            <a href={url} target="_blank" rel="noreferrer" className="font-medium underline">
              {chunks}
            </a>
          ),
        })}
      </span>
    </label>
  );
}

/**
 * Contenedor centrado del contenido de firma. El marco `TenantWebChrome`
 * (header/footer con la marca del tenant) lo pone el `page.tsx` (Server
 * Component) que envuelve a `SignPageBody` — este solo aporta el ancho
 * máximo y el padding del contenido interno.
 */
function ContentShell({ children }: { children: React.ReactNode }) {
  return <div className="mx-auto w-full max-w-lg px-4 py-10">{children}</div>;
}

/**
 * Pago obligatorio de la 1ª factura tras firmar (reserva online): tarjeta vía
 * Stripe o Redsys. Al pagar, el acceso (PIN) se emite (listener invoice_paid).
 */
function BookingPayment({
  portalToken,
  invoice,
  locale,
  serverConversion,
  onRefresh,
  tenantSlug,
}: {
  portalToken: string;
  invoice: PortalInvoiceDto;
  locale: PublicWebLocale;
  /** El primer pago lo manda el servidor a GA4: aquí no se repite. */
  serverConversion: boolean;
  /** Vuelve a leer lo que queda por pagar. */
  onRefresh: () => void;
  tenantSlug: string;
}) {
  const t = useTranslations('publicWeb.sign');
  const [paid, setPaid] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [setupIntent, setSetupIntent] = useState<SetupIntentResponseDto | null>(null);
  const [busy, setBusy] = useState(false);
  // Qué ofrece el TPV del tenant (Redsys + Bizum). Sin Redsys no se muestra.
  const [redsys, setRedsys] = useState<{
    enabled: boolean;
    bizumEnabled: boolean;
    cardOnFileEnabled: boolean;
  } | null>(null);
  // Pago por referencia: guardar la tarjeta para cobrar solas las próximas cuotas.
  const [saveCard, setSaveCard] = useState(true);

  // Tarjeta por Stripe: desactivada mientras no haya Stripe Connect.
  const [cardPayments, setCardPayments] = useState(false);
  // Cuenta de demostración: tarjeta simulada (no cobra nada).
  const [demoCard, setDemoCard] = useState(false);
  // Transferencia, en el local o domiciliación: solo las que active el negocio.
  const [offline, setOffline] = useState({
    bankTransfer: false,
    payAtFacility: false,
    sepaDebit: false,
  });

  const auth = { Authorization: `Bearer ${portalToken}` };

  useEffect(() => {
    apiFetch<PortalPaymentOptionsDto>('/portal/me/payments/options', {
      requiresAuth: false,
      headers: { Authorization: `Bearer ${portalToken}` },
    })
      .then((o) => {
        setCardPayments(o.cardPayments);
        setDemoCard(!!o.demoCard);
        setOffline({
          bankTransfer: !!o.bankTransfer,
          payAtFacility: !!o.payAtFacility,
          sepaDebit: !!o.sepaDebit,
        });
      })
      .catch(() => setCardPayments(false));
  }, [portalToken]);
  const hasOffline = offline.bankTransfer || offline.payAtFacility || offline.sepaDebit;

  useEffect(() => {
    apiFetch<{
      enabled: boolean;
      bizumEnabled: boolean;
      cardEnabled?: boolean;
      cardOnFileEnabled?: boolean;
    }>('/portal/me/redsys/enabled', {
      requiresAuth: false,
      headers: { Authorization: `Bearer ${portalToken}` },
    })
      // Con la tarjeta por Stripe, Redsys solo ofrece Bizum.
      .then((r) =>
        setRedsys({
          enabled: r.cardEnabled ?? r.enabled,
          bizumEnabled: r.bizumEnabled,
          cardOnFileEnabled: !!r.cardOnFileEnabled,
        }),
      )
      .catch(() => setRedsys(null));
  }, [portalToken]);

  const redirecting = useRef(false);
  useEffect(() => {
    const onShow = () => {
      redirecting.current = false;
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  async function payWithRedsys(payMethod?: RedsysPayMethod) {
    if (redirecting.current) return;
    redirecting.current = true;
    trackEvent('payment_redirect', {
      payment_method: tenantPaymentMethod(payMethod),
      payment_provider: 'redsys',
    });
    try {
      submitRedsysForm(
        await fetchPortalRedsysRedirect(
          portalToken,
          invoice.id,
          payMethod,
          payMethod !== 'bizum' && !!redsys?.cardOnFileEnabled && saveCard,
          undefined,
          undefined,
          locale,
        ),
        { tenantSlug, path: window.location.pathname },
      );
    } catch (err) {
      redirecting.current = false;
      toast.error(err instanceof ApiError ? err.body.message : t('redsysUnavailable'));
    }
  }

  if (paid) {
    return (
      <div className="rounded-md border border-green-200 bg-green-50 p-3 text-green-800 dark:border-green-900 dark:bg-green-950 dark:text-green-200">
        {t('paymentPaid')}
      </div>
    );
  }
  if (processing) {
    return (
      <div className="rounded-md border bg-muted/30 p-3 text-muted-foreground">
        {t('paymentProcessing')}
      </div>
    );
  }

  // La factura cobra también la fianza que va con ella (un solo pago).
  const toPay = invoice.amountPending + invoice.bundledReceiptPending;

  async function startStripe() {
    setBusy(true);
    try {
      const intent = await apiFetch<SetupIntentResponseDto>(
        '/portal/me/payment-methods/setup-intent',
        { method: 'POST', requiresAuth: false, headers: auth },
      );
      setSetupIntent(intent);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : t('paymentStartError'));
    } finally {
      setBusy(false);
    }
  }

  async function onConfirmed(gatewayToken: string) {
    try {
      await chargeWithCard(gatewayToken);
    } catch (err) {
      // No se sabe cómo ha quedado: se avisa y se vuelve a leer lo pendiente.
      toast.error(err instanceof ApiError ? err.body.message : t('paymentFailed'));
      setSetupIntent(null);
      onRefresh();
    }
  }

  async function chargeWithCard(gatewayToken: string) {
    await apiFetch('/portal/me/payment-methods', {
      method: 'POST',
      requiresAuth: false,
      headers: auth,
      json: { gatewayToken, gatewayCustomerId: setupIntent?.customerId },
    });
    trackEvent('add_payment_info', { payment_type: 'card', payment_provider: 'stripe' });
    const result = await apiFetch<PortalChargeResultDto>(
      `/portal/me/invoices/${invoice.id}/charge`,
      { method: 'POST', requiresAuth: false, headers: auth },
    );
    let { status, purchase } = result;
    if (result.authentication) {
      // El banco pide confirmar (3-D Secure): se hace aquí y se mira cómo quedó.
      await confirmCardPayment(result.authentication).catch(() => undefined);
      const synced = await apiFetch<Pick<PortalChargeResultDto, 'status' | 'purchase'>>(
        `/portal/me/payments/${result.paymentId}/sync`,
        { method: 'POST', requiresAuth: false, headers: auth },
      );
      status = synced.status;
      purchase = synced.purchase;
    }
    if (status === 'succeeded') {
      if (purchase && !serverConversion) {
        trackPurchase(purchase.purchase, { method: 'card', provider: 'stripe' });
      }
      setPaid(true);
      toast.success(t('paymentSuccessToast'));
    } else if (status === 'processing') {
      setProcessing(true);
    } else {
      toast.error(t('paymentFailed'));
    }
  }

  return (
    <div className="space-y-3 rounded-md border bg-muted/30 p-3">
      <p className="font-medium">
        {invoice.status === 'draft'
          ? t('firstPaymentPending', { amount: formatPrice(toPay, locale) })
          : t('firstInvoice', {
              number: invoice.invoiceNumber,
              amount: formatPrice(toPay, locale),
            })}
      </p>
      {invoice.bundledReceiptPending > 0 && (
        <p className="text-sm text-muted-foreground">
          {t('paymentBreakdown', {
            rent: formatPrice(invoice.amountPending, locale),
            deposit: formatPrice(invoice.bundledReceiptPending, locale),
          })}
        </p>
      )}
      {setupIntent ? (
        <StripeSetupForm
          clientSecret={setupIntent.clientSecret}
          publishableKey={setupIntent.publishableKey}
          stripeAccount={setupIntent.stripeAccount}
          submitLabel={t('payAmount', { amount: formatPrice(toPay, locale) })}
          onConfirmed={onConfirmed}
        />
      ) : (
        <div className="flex flex-col gap-2">
          {demoCard && (
            <DemoCardPayment
              invoiceId={invoice.id}
              portalToken={portalToken}
              amountLabel={formatPrice(toPay, locale)}
              locale={locale}
              onPaid={() => setPaid(true)}
            />
          )}
          {cardPayments && (
            <Button onClick={startStripe} disabled={busy}>
              {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              {t('payWithCard')}
            </Button>
          )}
          {!cardPayments &&
            !demoCard &&
            redsys &&
            !redsys.enabled &&
            !redsys.bizumEnabled &&
            !hasOffline && <p className="text-sm text-muted-foreground">{t('noOnlinePayment')}</p>}
          {redsys?.bizumEnabled && (
            <Button variant="outline" onClick={() => void payWithRedsys('bizum')}>
              {t('payWithBizum')}
            </Button>
          )}
          {redsys?.enabled && (
            // Con Bizum también activo, este botón fuerza tarjeta para separar métodos.
            <Button
              variant="outline"
              onClick={() => void payWithRedsys(redsys.bizumEnabled ? 'card' : undefined)}
            >
              {t('payWithRedsys')}
            </Button>
          )}
          {redsys?.enabled && redsys.cardOnFileEnabled && (
            <label className="flex items-start gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={saveCard}
                onChange={(e) => setSaveCard(e.target.checked)}
              />
              {t('saveCard')}
            </label>
          )}
          {hasOffline && (
            <div className="pt-2">
              <OfflinePaymentChoice
                invoiceId={invoice.id}
                portalToken={portalToken}
                options={offline}
                locale={locale}
              />
            </div>
          )}
        </div>
      )}
      <p className="text-xs text-muted-foreground">{t('paymentEmailNote')}</p>
    </div>
  );
}

/**
 * Qué se paga en esta página: la factura del alquiler (que cobra su fianza a la
 * vez), no el justificante de fianza suelto, aunque se haya creado después.
 */
function paymentHead(pending: PortalInvoiceDto[]): PortalInvoiceDto {
  return (
    pending.find((i) => i.kind === 'invoice' && i.amountPending > 0) ??
    pending.find((i) => !i.paidWithInvoiceId) ??
    pending[0]!
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex min-h-screen items-center justify-center p-4">{children}</div>;
}
