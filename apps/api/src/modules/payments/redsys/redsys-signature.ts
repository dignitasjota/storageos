import { createCipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Firma Redsys `HMAC_SHA256_V1`:
 *   1. clave derivada = 3DES-CBC(order, claveSecreta) con IV de ceros y sin
 *      padding automático (el order se rellena con ceros a múltiplo de 8).
 *   2. firma = base64( HMAC-SHA256( Ds_MerchantParameters, claveDerivada ) ).
 *
 * Es el algoritmo de las librerías oficiales de Redsys (PHP/Node). La misma
 * función firma la petición y verifica la notificación (cambia el origen del
 * `Ds_MerchantParameters` y la variante base64).
 */

export const REDSYS_ENDPOINTS = {
  test: 'https://sis-t.redsys.es:25443/sis/realizarPago',
  live: 'https://sis.redsys.es/sis/realizarPago',
} as const;

/** API REST de Redsys (operaciones sin redirección: cobro con tarjeta guardada). */
export const REDSYS_REST_ENDPOINTS = {
  test: 'https://sis-t.redsys.es:25443/sis/rest/trataPeticionREST',
  live: 'https://sis.redsys.es/sis/rest/trataPeticionREST',
} as const;

export const REDSYS_SIGNATURE_VERSION = 'HMAC_SHA256_V1';

/**
 * ¿Operación autorizada? Solo un `Ds_Response` de 4 cifras entre 0000 y 0099
 * (antes un aviso firmado sin el código daba 0 —`Number('')`— y contaba como
 * cobrado, igual que `' '`, `'0x10'` o `'1e1'`).
 */
export function isApprovedDsResponse(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string' || !/^\d{4}$/.test(raw)) return false;
  return Number(raw) <= 99;
}

/**
 * Lo que no cuadra entre un aviso aprobado y su orden (importe, comercio,
 * terminal, moneda); null si todo cuadra. Solo se comparan los campos que
 * vienen.
 */
export function notificationMismatch(
  params: Record<string, string>,
  amountCents: number,
  cfg: { merchantCode: string; terminal: string },
): string | null {
  const get = (k: string) => params[k] ?? params[k.toUpperCase()];
  const amount = get('Ds_Amount');
  if (amount !== undefined && amount !== '' && Number(amount) !== amountCents) {
    return `importe ${amount} céntimos frente a ${amountCents}`;
  }
  const merchant = get('Ds_MerchantCode');
  if (merchant && merchant.trim() !== cfg.merchantCode.trim()) return 'otro código de comercio';
  const terminal = get('Ds_Terminal');
  if (terminal && Number(terminal) !== Number(cfg.terminal)) return 'otro terminal';
  const currency = get('Ds_Currency');
  if (currency && currency !== '978') return `moneda ${currency}`;
  return null;
}

/** Número de pedido de Redsys: 4 cifras + 8 alfanuméricos (único por pago). */
export function generateRedsysOrder(): string {
  const numeric = String(Math.floor(1000 + Math.random() * 9000));
  const rest = randomBytes(8).toString('hex').slice(0, 8);
  return `${numeric}${rest}`;
}

function deriveKey(order: string, secretKeyBase64: string): Buffer {
  const key = Buffer.from(secretKeyBase64, 'base64');
  const iv = Buffer.alloc(8, 0);
  const cipher = createCipheriv('des-ede3-cbc', key, iv);
  cipher.setAutoPadding(false);
  const orderBuf = Buffer.from(order, 'utf8');
  const paddedLen = Math.ceil(orderBuf.length / 8) * 8;
  const padded = Buffer.alloc(paddedLen, 0);
  orderBuf.copy(padded);
  return Buffer.concat([cipher.update(padded), cipher.final()]);
}

function hmacBase64(merchantParameters: string, derivedKey: Buffer): string {
  return createHmac('sha256', derivedKey).update(merchantParameters, 'utf8').digest('base64');
}

/** base64 → forma comparable (normaliza url-safe y quita padding). */
function normalizeBase64(s: string): string {
  return s.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
}

/** Codifica el objeto de parámetros como `Ds_MerchantParameters` (base64). */
export function encodeMerchantParameters(params: Record<string, string>): string {
  return Buffer.from(JSON.stringify(params), 'utf8').toString('base64');
}

/** Decodifica `Ds_MerchantParameters` (sin verificar la firma). */
export function decodeMerchantParameters(dsMerchantParameters: string): Record<string, string> {
  const decoded = Buffer.from(normalizeBase64(dsMerchantParameters), 'base64').toString('utf8');
  return JSON.parse(decoded) as Record<string, string>;
}

/** Firma de la petición de pago. */
export function signRequest(
  merchantParametersBase64: string,
  order: string,
  secretKeyBase64: string,
): string {
  return hmacBase64(merchantParametersBase64, deriveKey(order, secretKeyBase64));
}

export interface NotificationVerification {
  valid: boolean;
  params: Record<string, string>;
}

/**
 * Verifica la firma de la notificación servidor-a-servidor de Redsys.
 * `dsMerchantParameters` viene tal cual lo envía el banco (base64/base64url).
 */
export function verifyNotification(
  dsMerchantParameters: string,
  dsSignature: string,
  secretKeyBase64: string,
): NotificationVerification {
  const decoded = Buffer.from(normalizeBase64(dsMerchantParameters), 'base64').toString('utf8');
  const params = JSON.parse(decoded) as Record<string, string>;
  const order = params.Ds_Order ?? params.DS_ORDER ?? '';
  const computed = hmacBase64(dsMerchantParameters, deriveKey(order, secretKeyBase64));
  // Comparación en tiempo constante: `===` sobre strings permite a un
  // atacante remoto (el endpoint es un webhook público) reconstruir la firma
  // válida byte a byte midiendo el tiempo de respuesta (timing attack clásico
  // sobre HMAC), forjando una notificación de "pago confirmado" sin conocer
  // la clave secreta del comercio. Mismo patrón que `verifyGoCardlessSignature`
  // / la verificación de firma de Meta en este proyecto.
  const a = Buffer.from(normalizeBase64(computed));
  const b = Buffer.from(normalizeBase64(dsSignature));
  const valid = a.length === b.length && timingSafeEqual(a, b);
  return { valid, params };
}
