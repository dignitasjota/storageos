/**
 * Páginas con un enlace secreto en la dirección: firma del contrato, mandato
 * SEPA, invitación, cambio de contraseña… Con ese enlace se puede firmar o
 * entrar en una cuenta, así que la dirección no debe llegar a Google Analytics
 * ni a los informes. Se cambia el enlace por `enlace`.
 */
export const SECRET_PATH_SOURCE =
  '/(sign/annex|sign|sepa-mandate|review|waitlist-confirm|unsubscribe|baja-novedades|support-rating|nps|invite|reset-password|verify-email/change|verify-email|security/enrolment|admin/reset-password|admin/confirm-email)/[^/?#]+';

/**
 * Parámetros de la dirección que llevan un secreto: `?token=` del área de
 * clientes, `?hold=` del trastero guardado de la lista de espera (con él se
 * reserva ese trastero), `?preview=` de la vista previa de una landing y los
 * `Ds_*` con los que vuelve el TPV de Redsys si el banco tiene activados los
 * «parámetros en las URLs» (`Ds_MerchantParameters` lleva el importe, el
 * pedido, la tarjeta enmascarada y la referencia de la tarjeta guardada).
 */
export const SECRET_QUERY_SOURCE = '([?&](?:token|code|hold|preview|ds_[a-z0-9_]+)=)[^&#]*';

/** Parámetros con los que vuelve el TPV de Redsys (`Ds_Signature`, `Ds_MerchantParameters`…). */
export function isRedsysReturnParam(name: string): boolean {
  return /^ds_[a-z0-9_]+$/i.test(name);
}

/** La dirección sin los enlaces secretos. */
export function redactSecretPaths(url: string): string {
  return url
    .replace(new RegExp(SECRET_PATH_SOURCE, 'g'), '/$1/enlace')
    .replace(new RegExp(SECRET_QUERY_SOURCE, 'gi'), '$1enlace');
}
