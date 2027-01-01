import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { rememberPurchase } from '../analytics/pending-purchase';
import { apiFetch } from '../auth/api';

import type {
  RedsysPayMethod,
  RedsysRedirectDto,
  RedsysSettingsDto,
  RedsysTestResultDto,
  TestRedsysSettingsInput,
  UpdateRedsysSettingsInput,
} from '@storageos/shared';

const redsysKey = ['redsys-settings'] as const;

export function useRedsysSettings(enabled = true) {
  return useQuery({
    queryKey: redsysKey,
    queryFn: () => apiFetch<RedsysSettingsDto>('/settings/redsys'),
    enabled,
  });
}

export function useUpdateRedsysSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateRedsysSettingsInput) =>
      apiFetch<RedsysSettingsDto>('/settings/redsys', { method: 'PUT', json: input }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: redsysKey });
      // «Ahora mismo se cobra con» depende de si Redsys está activo.
      void qc.invalidateQueries({ queryKey: ['stripe-connect'] });
    },
  });
}

/** «Probar TPV»: comprueba los datos con Redsys sin cobrar nada (ni guardarlos). */
export function useTestRedsysSettings() {
  return useMutation({
    mutationFn: (input: TestRedsysSettingsInput) =>
      apiFetch<RedsysTestResultDto>('/settings/redsys/test', { method: 'POST', json: input }),
  });
}

export const REDSYS_RETURN_KEY = 'storageos.redsys.return';

/** Solo en el navegador: el enlace de la reserva no va en la dirección de vuelta. */
function rememberReturn(returnTo?: { tenantSlug: string; path: string }): void {
  try {
    if (returnTo) sessionStorage.setItem(REDSYS_RETURN_KEY, JSON.stringify(returnTo));
    else sessionStorage.removeItem(REDSYS_RETURN_KEY);
  } catch {
    /* sin almacenamiento: se vuelve al área de clientes */
  }
}

/** Redirige el navegador a la pasarela Redsys auto-enviando el formulario firmado. */
export function submitRedsysForm(
  redirect: RedsysRedirectDto,
  /** Página a la que volver desde el banco en esta misma pestaña (la reserva). */
  returnTo?: { tenantSlug: string; path: string },
): void {
  rememberReturn(returnTo);
  rememberPurchase(redirect.purchase);
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = redirect.url;
  const fields: Record<string, string> = {
    Ds_SignatureVersion: redirect.signatureVersion,
    Ds_MerchantParameters: redirect.merchantParameters,
    Ds_Signature: redirect.signature,
  };
  for (const [name, value] of Object.entries(fields)) {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = value;
    form.appendChild(input);
  }
  document.body.appendChild(form);
  form.submit();
}

/** Staff: obtiene el formulario de pago Redsys para una factura (tarjeta o Bizum). */
export async function fetchRedsysRedirect(
  invoiceId: string,
  payMethod?: RedsysPayMethod,
): Promise<RedsysRedirectDto> {
  return apiFetch<RedsysRedirectDto>(`/settings/redsys/invoices/${invoiceId}/redirect`, {
    method: 'POST',
    json: payMethod ? { payMethod } : {},
  });
}

/** Portal (inquilino): formulario de pago Redsys usando el token de portal. */
export async function fetchPortalRedsysRedirect(
  portalToken: string,
  invoiceId: string,
  payMethod?: RedsysPayMethod,
  /** Guardar la tarjeta para cobrar solas las próximas cuotas (pago por referencia). */
  saveCard?: boolean,
  /** «Pagar todo»: otras facturas que se pagan en la misma orden. */
  extraInvoiceIds?: string[],
  /** Solo la cuota que toca de su plan de pago. */
  installment?: boolean,
  /** Idioma de la página de vuelta. */
  locale?: 'es' | 'en',
): Promise<RedsysRedirectDto> {
  return apiFetch<RedsysRedirectDto>(`/portal/me/invoices/${invoiceId}/redsys-redirect`, {
    method: 'POST',
    requiresAuth: false,
    headers: { Authorization: `Bearer ${portalToken}` },
    json: {
      ...(payMethod ? { payMethod } : {}),
      ...(saveCard ? { saveCard: true } : {}),
      ...(extraInvoiceIds?.length ? { extraInvoiceIds } : {}),
      ...(installment ? { installment: true } : {}),
      // El TPV vuelve a esta misma web (dominio propio, subdominio o la
      // plataforma): ahí están el permiso de cookies y la sesión del inquilino.
      ...(typeof window !== 'undefined' ? { returnOrigin: window.location.origin } : {}),
      ...(locale ? { locale } : {}),
    },
  });
}
