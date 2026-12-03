import { SetMetadata } from '@nestjs/common';

export const ADMIN_AUDIT_KEY = 'adminAudit';

export interface AdminAuditMeta {
  action: string;
  targetType?: string;
  /** Guardar también los valores enviados (solo en ajustes sin datos sensibles). */
  values?: boolean;
  /** Guardar lo que respondió el endpoint (p. ej. el resultado de una ejecución). */
  result?: boolean;
}

/**
 * Deja rastro en `super_admin_audit_logs` cuando el endpoint responde bien
 * (lo escribe `AdminAuditInterceptor`). Para acciones de configuración de la
 * plataforma que no tienen su propio `audit.record`. Solo guarda los nombres
 * de los campos enviados, no sus valores (pueden llevar claves o IBAN), salvo
 * que se pida con `values` en ajustes que no los llevan.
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
