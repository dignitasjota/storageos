import { normalizeIp } from '../../common/security/normalize-ip';

/**
 * Reglas puras de los avisos de cuenta: qué se considera «el mismo dispositivo»
 * o «la misma IP» y qué acciones del panel son delicadas.
 */

const BROWSERS: [RegExp, string][] = [
  [/Edg(e|A|iOS)?\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/SamsungBrowser\//, 'Samsung Internet'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];

const SYSTEMS: [RegExp, string][] = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/Windows/, 'Windows'],
  [/Mac OS X|Macintosh/, 'Mac'],
  [/Linux/, 'Linux'],
];

/**
 * Navegador y sistema, sin versiones: actualizar el navegador no es entrar desde
 * un dispositivo nuevo.
 */
export function deviceLabel(userAgent: string | null | undefined): string {
  const ua = (userAgent ?? '').trim();
  if (!ua) return 'Dispositivo desconocido';
  const browser = BROWSERS.find(([re]) => re.test(ua))?.[1];
  const system = SYSTEMS.find(([re]) => re.test(ua))?.[1];
  if (browser && system) return `${browser} en ${system}`;
  // Un programa (curl, un guion…): su nombre sin la versión.
  return browser ?? system ?? ua.split(/[/ ]/)[0]!.slice(0, 60);
}

/**
 * La IP que se recuerda. En IPv6 los equipos cambian solos la segunda mitad
 * cada poco: se compara la red (/64).
 */
export function networkKey(ip: string): string {
  const normalized = normalizeIp(ip);
  if (!normalized.includes(':')) return normalized;
  const [head = '', tail] = normalized.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups =
    tail === undefined
      ? left
      : [
          ...left,
          ...Array<string>(Math.max(8 - left.length - right.length, 0)).fill('0'),
          ...right,
        ];
  return `${groups.slice(0, 4).join(':')}::/64`;
}

type Changes = Record<string, unknown> | null | undefined;

const at = (value: unknown, key: string): unknown =>
  value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;

/**
 * Acciones de otra persona del panel de las que conviene enterarse. `when`
 * limita la acción a un caso concreto (quitar la 2FA, no ponerla).
 */
const DELICATE: Record<string, { download?: boolean; when?: (changes: Changes) => boolean }> = {
  'admin.tenant.anonymized': {},
  'admin.tenant.anonymize_scheduled': {},
  'admin.tenant.operational_data_reset': {},
  'admin.super_admin.created': {},
  'admin.super_admin.role_changed': {},
  'admin.super_admin.deactivated': {},
  'admin.super_admin.reactivated': {},
  'admin.super_admin.deleted': {},
  'admin.super_admin.updated': { when: (c) => !!at(c, 'email') || !!at(c, 'pendingEmail') },
  'admin.super_admin.owner_changed': {},
  // Quitar la verificación en dos pasos.
  'admin.super_admin.two_factor_reset': {},
  'admin.user.2fa_disabled': {},
  'admin.2fa.disabled': {},
  'admin.sales.rep_two_factor_changed': { when: (c) => at(c, 'required') === false },
  'admin.security_settings.updated': {
    when: (c) => at(at(at(c, 'changed'), 'requireAdminTwoFactor'), 'after') === false,
  },
  // Descargas de datos.
  'admin.tenant.data_exported': { download: true },
  'admin.tenant.data_export_downloaded': { download: true },
  'admin.tenant.sepa_mandate_document_downloaded': { download: true },
  'admin.tenant.sepa_mandate_evidence_viewed': { download: true },
  'admin.platform_sepa.remittance_file_downloaded': { download: true },
  'admin.audit_log.exported': { download: true },
  'admin.email_log.exported': { download: true },
  'admin.announcement.recipients_exported': { download: true },
  'admin.platform.legal_acceptances_exported': { download: true },
  'admin.platform.contact_messages_exported': { download: true },
  'admin.platform_lead.exported': { download: true },
  'admin.platform_invoice.exported': { download: true },
  'admin.platform_invoice.accountant_exported': { download: true },
  'admin.product_update.audience_exported': { download: true },
  'admin.sales.portfolios_exported': { download: true },
  'admin.finance.exported': { download: true },
  'admin.finance.report_downloaded': { download: true },
  'admin.payment_settings.fee_report_exported': { download: true },
};

export const DELICATE_ACTIONS = Object.keys(DELICATE);

/** Acciones que dan o abren un acceso total cuando la cuenta afectada es superadmin. */
const FULL_ACCESS = new Set([
  'admin.super_admin.created',
  'admin.super_admin.role_changed',
  'admin.super_admin.reactivated',
  'admin.super_admin.two_factor_reset',
  'admin.super_admin.updated',
  'admin.super_admin.owner_changed',
]);

/**
 * Alguien gana acceso total, o se abre la puerta de una cuenta que lo tiene.
 * Avisa a todos los superadmins, lo tengan encendido o no, también a quien lo
 * hace: con su sesión robada, crear otra cuenta no puede pasar en silencio.
 */
export function grantsFullAccess(action: string, changes: Changes): boolean {
  return (
    FULL_ACCESS.has(action) &&
    at(changes, 'role') === 'superadmin' &&
    delicateAction(action, changes) !== null
  );
}

/** Null si no es delicada. */
export function delicateAction(action: string, changes: Changes): { download: boolean } | null {
  const rule = DELICATE[action];
  if (!rule || (rule.when && !rule.when(changes))) return null;
  return { download: rule.download ?? false };
}
