import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiFetch } from '../auth/api';

import type {
  BillingCycle,
  BillingSessionResponseDto,
  CreateCheckoutSessionInput,
  CreatePlatformSepaMandateInput,
  CreatePortalSessionInput,
  PlatformInvoiceDto,
  PlatformSepaMandateDto,
  PlatformSepaMandateTermsDto,
  PlatformSepaNextDebitDto,
  SelfAssignAddonInput,
  SubscriptionCouponPreviewDto,
  SubscriptionPlanDto,
  TenantBillingDetailsDto,
  TenantBillingDetailsInput,
  TenantSelfAddonsDto,
  TenantQuoteOfferDto,
  TenantSubscriptionDto,
  TenantSubscriptionPaymentDto,
  RedsysPayMethod,
  RedsysRedirectDto,
  TenantRedsysPaymentOptionsDto,
  SelfAddonTrialResultDto,
} from '@storageos/shared';

/**
 * Hooks de la suscripcion SaaS del tenant (NO del facturado a inquilinos).
 * Usados por `/settings/saas-billing`.
 */

export const saasSubscriptionKey = ['saas-billing', 'subscription'] as const;
export const subscriptionPlansKey = ['saas-billing', 'plans'] as const;

export function useSaasSubscription() {
  return useQuery({
    queryKey: saasSubscriptionKey,
    queryFn: () => apiFetch<TenantSubscriptionDto>('/settings/saas-billing'),
  });
}

/**
 * Planes que ve el tenant: los públicos, el suyo (aunque sea oculto) y los de
 * sus propuestas abiertas.
 */
export function useSubscriptionPlans() {
  return useQuery({
    queryKey: subscriptionPlansKey,
    queryFn: () => apiFetch<SubscriptionPlanDto[]>('/settings/saas-billing/plans'),
  });
}

export function useCreateCheckoutSession() {
  return useMutation({
    mutationFn: (input: CreateCheckoutSessionInput) =>
      apiFetch<BillingSessionResponseDto>('/settings/saas-billing/checkout', {
        method: 'POST',
        json: input,
      }),
  });
}

export function useCreatePortalSession() {
  return useMutation({
    mutationFn: (input: CreatePortalSessionInput) =>
      apiFetch<BillingSessionResponseDto>('/settings/saas-billing/portal', {
        method: 'POST',
        json: input,
      }),
  });
}

export function useChangePlan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { planId: string; billingCycle?: BillingCycle; couponCode?: string }) =>
      apiFetch<TenantSubscriptionDto>('/settings/saas-billing/change-plan', {
        method: 'POST',
        json: input,
      }),
    onSuccess: (data) => {
      qc.setQueryData(saasSubscriptionKey, data);
      void qc.invalidateQueries({ queryKey: ['auth', 'me'] }); // features del plan
      // El servidor quita los extras que el plan nuevo ya incluye o no admite.
      void qc.invalidateQueries({ queryKey: ['saas-billing', 'addons'] });
      void qc.invalidateQueries({ queryKey: ['saas-billing', 'redsys'] });
      void qc.invalidateQueries({ queryKey: ['billing-status'] });
    },
  });
}

// --- Propuestas de cuota de TrasterOS: verlas y aceptarlas ---
export const saasQuoteOffersKey = ['saas-billing', 'offers'] as const;

export function useSaasQuoteOffers() {
  return useQuery({
    queryKey: saasQuoteOffersKey,
    queryFn: () => apiFetch<TenantQuoteOfferDto[]>('/settings/saas-billing/offers'),
  });
}

/** Acepta una propuesta: plan, ciclo, extras y cupón quedan en la suscripción. */
export function useAcceptSaasQuoteOffer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (offerId: string) =>
      apiFetch<TenantSubscriptionDto>(`/settings/saas-billing/offers/${offerId}/accept`, {
        method: 'POST',
      }),
    onSuccess: (data) => {
      qc.setQueryData(saasSubscriptionKey, data);
      // Cambian el plan, los extras, el cupón y lo que se cobra (tarjeta, Bizum, domiciliación).
      void qc.invalidateQueries({ queryKey: ['saas-billing'] });
      void qc.invalidateQueries({ queryKey: ['auth', 'me'] });
      void qc.invalidateQueries({ queryKey: ['billing-status'] });
    },
  });
}

/**
 * Aplica un cupón a la suscripción (pague como pague): queda asignado y
 * descuenta sus próximas cuotas.
 */
export function useApplySaasCoupon() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (code: string) =>
      apiFetch<TenantSubscriptionDto>('/settings/saas-billing/coupon', {
        method: 'POST',
        json: { code },
      }),
    onSuccess: (data) => {
      qc.setQueryData(saasSubscriptionKey, data);
      // El importe de «Pagar con tarjeta o Bizum» y de la domiciliación cambian.
      void qc.invalidateQueries({ queryKey: ['saas-billing'] });
      void qc.invalidateQueries({ queryKey: ['billing-status'] });
    },
  });
}

/**
 * Lo que pagaría con un cupón antes de aplicarlo (su próxima cuota sin el
 * cupón y con él). Error 400 con el motivo si no lo puede canjear.
 */
export function useSaasCouponPreview(code: string | undefined) {
  const clean = (code ?? '').trim().toUpperCase();
  return useQuery({
    queryKey: ['saas-billing', 'coupon-preview', clean] as const,
    enabled: clean.length >= 2,
    retry: false,
    staleTime: 30_000,
    queryFn: () =>
      apiFetch<SubscriptionCouponPreviewDto>(
        `/settings/saas-billing/coupon/preview?code=${encodeURIComponent(clean)}`,
      ),
  });
}

// --- Baja con pago manual: pedirla o retirar la petición ---
export function useRequestSaasCancel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { reason?: string }) =>
      apiFetch<TenantSubscriptionDto>('/settings/saas-billing/cancel-request', {
        method: 'POST',
        json: input,
      }),
    onSuccess: (data) => {
      qc.setQueryData(saasSubscriptionKey, data);
    },
  });
}

export function useWithdrawSaasCancel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch<TenantSubscriptionDto>('/settings/saas-billing/cancel-request', {
        method: 'DELETE',
      }),
    onSuccess: (data) => {
      qc.setQueryData(saasSubscriptionKey, data);
    },
  });
}

// --- Facturas de plataforma + historial de pagos (lo que paga el tenant) ---
export function useSaasInvoices() {
  return useQuery({
    queryKey: ['saas-billing', 'invoices'] as const,
    queryFn: () => apiFetch<PlatformInvoiceDto[]>('/settings/saas-billing/invoices'),
  });
}

export function useSaasPayments() {
  return useQuery({
    queryKey: ['saas-billing', 'payments'] as const,
    queryFn: () => apiFetch<TenantSubscriptionPaymentDto[]>('/settings/saas-billing/payments'),
  });
}

/** Devuelve la URL firmada del PDF de una factura (para abrir/descargar). */
export function useSaasInvoicePdf() {
  return useMutation({
    mutationFn: (invoiceId: string) =>
      apiFetch<{ url: string }>(`/settings/saas-billing/invoices/${invoiceId}/pdf`),
  });
}

// --- Add-ons self-service del tenant ---
export function useSelfAddons() {
  return useQuery({
    queryKey: ['saas-billing', 'addons'] as const,
    queryFn: () => apiFetch<TenantSelfAddonsDto>('/settings/saas-billing/addons'),
  });
}

export function useContractAddon() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SelfAssignAddonInput) =>
      apiFetch<TenantSelfAddonsDto>('/settings/saas-billing/addons', {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['saas-billing', 'addons'] });
      // El importe de «Pagar con tarjeta o Bizum» lleva los extras.
      void qc.invalidateQueries({ queryKey: ['saas-billing', 'redsys'] });
      void qc.invalidateQueries({ queryKey: ['auth', 'me'] }); // features pueden cambiar
    },
  });
}

export function useCancelAddon() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (assignmentId: string) =>
      apiFetch<TenantSelfAddonsDto>(`/settings/saas-billing/addons/${assignmentId}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['saas-billing', 'addons'] });
      void qc.invalidateQueries({ queryKey: ['saas-billing', 'redsys'] });
      void qc.invalidateQueries({ queryKey: ['auth', 'me'] });
    },
  });
}

/** Deja sin efecto la baja programada de un extra (sigue con él). */
export function useKeepAddon() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (assignmentId: string) =>
      apiFetch<TenantSelfAddonsDto>(`/settings/saas-billing/addons/${assignmentId}/keep`, {
        method: 'POST',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['saas-billing', 'addons'] });
      void qc.invalidateQueries({ queryKey: ['saas-billing', 'redsys'] });
    },
  });
}

/** Formulario del TPV para pagar lo que debe de un extra con tarjeta o Bizum. */
export function fetchAddonRedsysRedirect(
  assignmentId: string,
  payMethod?: RedsysPayMethod,
): Promise<RedsysRedirectDto> {
  return apiFetch<RedsysRedirectDto>(`/settings/saas-billing/addons/${assignmentId}/redsys`, {
    method: 'POST',
    json: payMethod ? { payMethod } : {},
  });
}

/** Prueba gratis de un extra desde Suscripción (una por extra y negocio). */
export function useSelfAddonTrial() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (addonId: string) =>
      apiFetch<SelfAddonTrialResultDto>(`/settings/saas-billing/addons/${addonId}/trial`, {
        method: 'POST',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['saas-billing'] });
      void qc.invalidateQueries({ queryKey: ['auth', 'me'] });
    },
  });
}

// --- Mandato SEPA (domiciliación directa de la cuota, autoservicio) ---
const sepaMandateKey = ['saas-billing', 'sepa-mandate'] as const;

export function useSaasSepaMandate() {
  return useQuery({
    queryKey: sepaMandateKey,
    queryFn: () =>
      apiFetch<{ mandate: PlatformSepaMandateDto | null }>('/settings/saas-billing/sepa-mandate'),
    select: (data) => data.mandate,
  });
}

/** Acreedor, preaviso y datos del tenant para mostrar la orden antes de firmarla. */
export function useSaasSepaMandateTerms(enabled = true) {
  return useQuery({
    queryKey: [...sepaMandateKey, 'terms'],
    queryFn: () =>
      apiFetch<PlatformSepaMandateTermsDto>('/settings/saas-billing/sepa-mandate/terms'),
    enabled,
  });
}

/** Próximo adeudo de la domiciliación (fecha, importe y desglose). */
export function useSaasSepaNextDebit(enabled = true) {
  return useQuery({
    queryKey: [...sepaMandateKey, 'next-debit'],
    queryFn: () =>
      apiFetch<{ nextDebit: PlatformSepaNextDebitDto | null }>(
        '/settings/saas-billing/sepa-mandate/next-debit',
      ),
    select: (r) => r.nextDebit,
    enabled,
  });
}

export function useCreateSaasSepaMandate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreatePlatformSepaMandateInput) =>
      apiFetch<PlatformSepaMandateDto>('/settings/saas-billing/sepa-mandate', {
        method: 'POST',
        json: input,
      }),
    // Firmar en la prueba pasa la cuota a domiciliación: cambian la suscripción
    // y las opciones de pago con tarjeta.
    onSuccess: () => invalidateAfterMandate(qc),
  });
}

export function useCancelSaasSepaMandate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<void>('/settings/saas-billing/sepa-mandate', { method: 'DELETE' }),
    // Cancelar en la prueba devuelve la cuota al pago manual.
    onSuccess: () => invalidateAfterMandate(qc),
  });
}

function invalidateAfterMandate(qc: ReturnType<typeof useQueryClient>): void {
  void qc.invalidateQueries({ queryKey: sepaMandateKey });
  void qc.invalidateQueries({ queryKey: saasSubscriptionKey });
  void qc.invalidateQueries({ queryKey: ['saas-billing', 'redsys'] });
  void qc.invalidateQueries({ queryKey: ['billing-status'] });
}

const billingDetailsKey = ['saas-billing', 'billing-details'] as const;

/** Datos fiscales del tenant para sus facturas de suscripción. */
export function useSaasBillingDetails() {
  return useQuery({
    queryKey: billingDetailsKey,
    queryFn: () => apiFetch<TenantBillingDetailsDto>('/settings/saas-billing/billing-details'),
  });
}

export function useUpdateSaasBillingDetails() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: TenantBillingDetailsInput) =>
      apiFetch<TenantBillingDetailsDto>('/settings/saas-billing/billing-details', {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: billingDetailsKey }),
  });
}

// ---------------- Pago con tarjeta o Bizum (TPV de la plataforma) ----------------

export function useSaasRedsysOptions() {
  return useQuery({
    queryKey: ['saas-billing', 'redsys'] as const,
    queryFn: () => apiFetch<TenantRedsysPaymentOptionsDto>('/settings/saas-billing/redsys'),
  });
}

/** Formulario firmado para pagar un mes de la suscripción en el TPV. */
export function fetchSaasRedsysRedirect(
  payMethod?: RedsysPayMethod,
  /** Guardar la tarjeta y cobrar sola cada mes (pago por referencia). */
  saveCard?: boolean,
  /** Meses que paga de una vez (si debe varios). */
  months?: number,
): Promise<RedsysRedirectDto> {
  return apiFetch<RedsysRedirectDto>('/settings/saas-billing/redsys/redirect', {
    method: 'POST',
    json: {
      ...(payMethod ? { payMethod } : {}),
      ...(saveCard ? { saveCard: true } : {}),
      ...(months && months > 1 ? { months } : {}),
    },
  });
}

/** Deja de cobrar solo con la tarjeta guardada (vuelve al pago a mano). */
export function useDisableSaasRedsysAutoCharge() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<void>('/settings/saas-billing/redsys/card', { method: 'DELETE' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['saas-billing'] }),
  });
}
