import type { TodaySnoozeKind } from '@storageos/shared';

/**
 * «Huella» de un aviso de «Hoy»: cómo estaba cuando se apartó. Si al volver a
 * calcular la bandeja ha empeorado (el cliente vuelve a escribir, sube la
 * deuda, caen más dispositivos…), el aviso sale aunque siga apartado. Los tipos
 * sin huella no cambian: siguen ocultos hasta que vence el apartado.
 */
export type TodayFingerprint = Record<string, string | number | boolean>;

const PRIORITY_RANK: Record<string, number> = { low: 0, normal: 1, high: 2, urgent: 3 };

type Item = Record<string, unknown>;

const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0) || 0);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const time = (v: unknown): number => {
  const t = Date.parse(str(v));
  return Number.isNaN(t) ? 0 : t;
};

/** Huella del aviso tal como sale ahora en la bandeja (null = el tipo no tiene). */
export function todayFingerprintOf(kind: TodaySnoozeKind, item: object): TodayFingerprint | null {
  const i = item as Item;
  switch (kind) {
    case 'ticket':
      return {
        lastTenantMessageAt: str(i.lastTenantMessageAt),
        priority: PRIORITY_RANK[str(i.priority)] ?? 0,
      };
    case 'past_due':
      return {
        owedAmount: num(i.owedAmount),
        owedPeriods: num(i.owedPeriods),
        lastFailureAt: str((i.lastFailure as { failedAt?: string } | undefined)?.failedAt),
      };
    case 'webhook':
      return { failedCount: num(i.failedCount), lastFailedAt: str(i.lastFailedAt) };
    case 'device':
    case 'aeat':
    case 'holded':
    case 'rgpd':
    case 'invoice_data':
      return { count: num(i.count) };
    case 'addon_charge':
      return { nextChargeAt: str(i.nextChargeAt) };
    case 'certificate':
      return { expired: num(i.daysLeft) <= 0 };
    case 'renewal':
      return { overdue: num(i.daysLeft) < 0 };
    case 'payment_failure':
      return { failedAt: str(i.failedAt) };
    case 'inactive':
      return { lastLoginAt: str(i.lastLoginAt) };
    case 'email_health':
      return { ratePct: num(i.ratePct) };
    case 'nps':
      return { score: num(i.score), respondedAt: str(i.respondedAt) };
    default:
      return null;
  }
}

const MORE: Partial<Record<TodaySnoozeKind, string>> = {
  device: 'Hay más dispositivos sin conexión',
  aeat: 'Hay más facturas con problemas en Veri*Factu',
  holded: 'Hay más envíos a Holded para revisar',
  rgpd: 'Hay más solicitudes RGPD fuera de plazo',
  invoice_data: 'Hay más facturas sin NIF o domicilio',
};

/**
 * Motivo por el que un aviso apartado vuelve a salir, o null si sigue igual (o
 * mejor). Sin huella guardada (apartados antiguos o tipos sin huella) no vuelve.
 */
export function todayReappearReason(
  kind: TodaySnoozeKind,
  saved: unknown,
  current: TodayFingerprint | null,
): string | null {
  if (!saved || typeof saved !== 'object' || !current) return null;
  const old = saved as Item;
  switch (kind) {
    case 'ticket':
      if (time(current.lastTenantMessageAt) > time(old.lastTenantMessageAt)) {
        return 'El cliente ha vuelto a escribir';
      }
      return num(current.priority) > num(old.priority) ? 'Ha subido de prioridad' : null;
    case 'past_due':
      if ('lastFailureAt' in old && time(current.lastFailureAt) > time(old.lastFailureAt)) {
        return 'Ha vuelto a fallar un cobro';
      }
      return num(current.owedAmount) > num(old.owedAmount) + 0.005 ||
        num(current.owedPeriods) > num(old.owedPeriods)
        ? 'La deuda ha subido'
        : null;
    case 'webhook':
      return time(current.lastFailedAt) > time(old.lastFailedAt) ||
        num(current.failedCount) > num(old.failedCount)
        ? 'Hay entregas fallidas nuevas'
        : null;
    case 'device':
    case 'aeat':
    case 'holded':
    case 'rgpd':
    case 'invoice_data':
      return num(current.count) > num(old.count) ? (MORE[kind] ?? null) : null;
    case 'addon_charge':
      return time(current.nextChargeAt) > time(old.nextChargeAt) ? 'Toca otro cobro' : null;
    case 'certificate':
      return current.expired === true && old.expired !== true ? 'El certificado ha caducado' : null;
    case 'renewal':
      return current.overdue === true && old.overdue !== true
        ? 'La renovación ya ha vencido'
        : null;
    case 'payment_failure':
      return time(current.failedAt) > time(old.failedAt) ? 'Ha vuelto a fallar un cobro' : null;
    case 'inactive':
      // Entró después de apartarlo y lo ha vuelto a dejar.
      return time(current.lastLoginAt) > time(old.lastLoginAt)
        ? 'Volvió a entrar y lo ha vuelto a dejar'
        : null;
    case 'nps':
      // Vuelve si la nota baja o si el propietario ha vuelto a contestar.
      return num(current.score) < num(old.score) ||
        time(current.respondedAt) > time(old.respondedAt)
        ? 'Ha cambiado su respuesta'
        : null;
    case 'email_health': {
      // Vuelve si la tasa ha subido la mitad o más desde que se apartó.
      const before = num(old.ratePct);
      const now = num(current.ratePct);
      return now > before * 1.5 ? 'La tasa ha empeorado' : null;
    }
    default:
      return null;
  }
}
