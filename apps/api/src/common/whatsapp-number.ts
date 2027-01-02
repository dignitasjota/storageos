/** Número como lo quiere Meta: solo cifras, con el 34 si es uno español sin prefijo. */
export function whatsappId(phone: string | null | undefined): string | null {
  const digits = phone?.replace(/\D/g, '') ?? '';
  if (digits.length < 9) return null;
  return digits.length === 9 ? `34${digits}` : digits;
}
