/**
 * Los datos de un trabajo de una cola pueden llevar destinatarios, cuerpos de
 * correo y enlaces con código que dan acceso. Se enseña lo que sirve para
 * diagnosticar (identificadores y tipos); el resto va tapado.
 */
const SAFE_KEY =
  /^(id|kind|category|trigger|entityType|type|attempt|deferrals|createdAt|refresh|periodStart|periodEnd|daysOverdue)$|Id$/;
export const HIDDEN = '(oculto)';

export function maskJobData(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  return Object.fromEntries(
    Object.entries(data as Record<string, unknown>).map(([key, value]) => {
      if (value === null || typeof value === 'boolean') return [key, value];
      const plain = typeof value === 'string' || typeof value === 'number';
      return [key, plain && SAFE_KEY.test(key) ? value : HIDDEN];
    }),
  );
}

/** El motivo de un fallo sin direcciones de correo ni enlaces. */
export function maskReason(reason: string): string {
  return reason
    .replace(/https?:\/\/[^\s"'<>)]+/gi, '(enlace)')
    .replace(/[^\s"'<>(),;:]+@[^\s"'<>(),;:]+\.[a-z]{2,}/gi, '(email)');
}
