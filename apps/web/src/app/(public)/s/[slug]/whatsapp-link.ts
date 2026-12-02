/**
 * Enlace `wa.me` a un teléfono del local. WhatsApp exige el número con prefijo
 * de país y sin el «+»: un número español de 9 cifras escrito sin prefijo
 * («600 123 456») abriría el chat con otra persona o con nadie, así que se le
 * pone el 34. Puro: lo usan las plantillas del navegador.
 */
export function whatsAppDigits(phone: string): string | null {
  let digits = phone.trim().replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  else if (digits.startsWith('00')) digits = digits.slice(2);
  else if (/^[6789]\d{8}$/.test(digits)) digits = `34${digits}`;
  digits = digits.replace(/\D/g, '');
  return digits.length >= 8 ? digits : null;
}

export function whatsAppHref(phone: string, message: string): string | null {
  const digits = whatsAppDigits(phone);
  return digits ? `https://wa.me/${digits}?text=${encodeURIComponent(message)}` : null;
}
