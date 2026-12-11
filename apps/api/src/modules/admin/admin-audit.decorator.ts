import { SetMetadata } from '@nestjs/common';

export const ADMIN_AUDIT_KEY = 'adminAudit';

export interface AdminAuditMeta {
  action: string;
  targetType?: string;
  /** Guardar también los valores enviados (solo en ajustes sin datos sensibles). */
  values?: boolean;
  /** Guardar lo que respondió el endpoint (p. ej. el resultado de una ejecución). */
  result?: boolean;
  /**
   * Lectura sensible: sin entrada en el registro no se entrega nada. `before`
   * la anota antes de ejecutar (para los endpoints que escriben la respuesta
   * ellos mismos con `@Res()`); `after`, antes de devolverla.
   */
  read?: 'before' | 'after';
  /** Una sola entrada por persona y consulta cada 10 minutos (pantallas que se recargan). */
  once?: boolean;
}

/**
 * Deja rastro en `super_admin_audit_logs` cuando el endpoint responde bien
 * (lo escribe `AdminAuditInterceptor`). Para acciones de configuración de la
 * plataforma que no tienen su propio `audit.record`. Guarda los parámetros de la
 * ruta y solo los nombres de los campos enviados, no sus valores (pueden llevar
 * claves o IBAN), salvo que se pida con `values` en ajustes que no los llevan.
 */
export const AdminAudit = (
  action: string,
  targetType?: string,
  opts: { values?: boolean; result?: boolean } = {},
) =>
  SetMetadata(ADMIN_AUDIT_KEY, {
    action,
    ...(targetType ? { targetType } : {}),
    ...(opts.values ? { values: true } : {}),
    ...(opts.result ? { result: true } : {}),
  } satisfies AdminAuditMeta);

/**
 * Anota quién ha visto o descargado datos sensibles: la acción, sobre quién,
 * con qué filtros y cuántas filas. Si no se puede anotar, el endpoint responde
 * 503 y no entrega nada.
 */
export const AdminAuditRead = (
  action: string,
  targetType?: string,
  opts: { before?: boolean; once?: boolean } = {},
) =>
  SetMetadata(ADMIN_AUDIT_KEY, {
    action,
    ...(targetType ? { targetType } : {}),
    read: opts.before ? 'before' : 'after',
    ...(opts.once ? { once: true } : {}),
  } satisfies AdminAuditMeta);
