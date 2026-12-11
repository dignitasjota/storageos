/**
 * Accesos del soporte de TrasterOS a la cuenta, tal como los ve el propietario:
 * sin quién del equipo fue, su motivo interno ni la IP.
 */
export interface SupportAccessChangeDto {
  id: string;
  action: string;
  entityType: string;
  entityId: string | null;
  createdAt: string;
}

export interface SupportAccessDto {
  id: string;
  startedAt: string;
  /** Cuándo terminó; `null` si sigue abierta. */
  endedAt: string | null;
  /** Hasta cuándo puede durar como mucho. */
  expiresAt: string;
  readOnly: boolean;
  /** Usuario con cuyos permisos entró (si no fue como el propietario). */
  asUserName: string | null;
  /** Lo que quedó en el registro de actividad durante la sesión (las últimas). */
  changes: SupportAccessChangeDto[];
  changesCount: number;
  /** Sesión de antes de que cada cambio guardara su sesión: no hay detalle. */
  withoutDetail: boolean;
}

export interface SupportAccessListDto {
  items: SupportAccessDto[];
  nextCursor: string | null;
}
