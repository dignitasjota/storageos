/**
 * Valores de ejemplo que han estado en el repositorio: son públicos, así que una
 * firma hecha con ellos no prueba que el aviso venga de Stripe.
 */
const PUBLIC_PLACEHOLDERS = new Set([
  'whsec_dummy',
  'whsec_connect_dummy',
  'whsec_xxx',
  'whsec_xxxxxxxx',
]);

/** El secreto de firma si sirve para verificar; `null` si falta o es de ejemplo. */
export function usableWebhookSecret(value: string | undefined): string | null {
  const secret = value?.trim();
  return secret && !PUBLIC_PLACEHOLDERS.has(secret) ? secret : null;
}
