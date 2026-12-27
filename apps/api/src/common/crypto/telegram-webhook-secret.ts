/**
 * El secreto del webhook de Telegram se guardaba en claro (base64url, sin
 * puntos); desde ahora va cifrado y los dos formatos se leen.
 */
export const TELEGRAM_WEBHOOK_AAD = 'platform-telegram-webhook';

export const isSealedSecret = (stored: string): boolean => stored.includes('.');
