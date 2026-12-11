/**
 * El detalle de una entrada del registro, legible: claves en español, listas y
 * objetos desplegados, y fechas en hora de España. Lo usan la pantalla y el CSV.
 */
import { superAdminAuditLabel } from './audit-labels';

const KEY_LABELS: Record<string, string> = {
  fields: 'Campos enviados',
  values: 'Valores',
  result: 'Resultado',
  params: 'Parámetros',
  target: 'Sobre',
  targetLabel: 'Sobre',
  filters: 'Filtros',
  rows: 'Filas',
  changed: 'Cambios',
  before: 'Antes',
  after: 'Ahora',
  block: 'Bloqueo',
  invoice: 'Factura',
  reason: 'Motivo',
  note: 'Nota',
  from: 'De',
  to: 'A',
  previousPlan: 'Plan anterior',
  newPlan: 'Plan nuevo',
  readOnly: 'Solo lectura',
  expiresAt: 'Caduca',
  effectiveAt: 'Se aplica',
  previousStatus: 'Estado anterior',
  previousBillingMode: 'Cobro anterior',
  restoredBillingMode: 'Cobro recuperado',
  churnReason: 'Motivo de la baja',
  scheduled: 'Tarea programada',
  retained: 'Prueba conservada',
  method: 'Método',
  amount: 'Importe',
  total: 'Total',
  status: 'Estado',
  code: 'Código',
  email: 'Email',
  emails: 'Emails',
  name: 'Nombre',
  enabled: 'Activado',
  isActive: 'Activo',
  role: 'Rol',
  kind: 'Tipo',
  value: 'Valor',
  days: 'Días',
  month: 'Mes',
  slug: 'Identificador',
  id: 'Id',
  attempted: 'Acción intentada',
  route: 'Ruta',
  error: 'Error',
  invalid: 'Datos no válidos',
  fullNumber: 'Número',
  tenantName: 'Tenant',
  customDomain: 'Dominio',
  trialDays: 'Días de prueba',
  recipients: 'Destinatarios',
  emailRecipients: 'Destinatarios',
  jobs: 'Tareas',
  previous: 'Antes',
  previousRole: 'Rol anterior',
  previousOverrides: 'Funciones antes',
  overrides: 'Funciones',
  provider: 'Proveedor',
  fallbackEnabled: 'Proveedor de respaldo',
  senders: 'Remitentes',
  categories: 'Por tipo de correo',
  monthlyLimit: 'Límite mensual',
  webMonthlyLimit: 'Límite mensual del chat web',
  mode: 'Modo',
  requireAdminTwoFactor: 'Verificación en dos pasos obligatoria',
  adminTwoFactorGraceDays: 'Días de plazo',
  alertCooldownMinutes: 'Minutos entre alertas',
  notifyTenantEnabled: 'Avisar al tenant',
  message: 'Mensaje',
  title: 'Título',
  newClients: 'Clientes nuevos',
  newMrr: 'Cuota nueva',
  revenuePct: 'Porcentaje de lo cobrado',
  revenueMonths: 'Meses de porcentaje',
  perSaleAmount: 'Fijo por venta',
  perAddonAmount: 'Fijo por extra',
  guaranteeMonths: 'Meses de garantía',
  saleTiers: 'Tramos',
  targetBonus: 'Bonus por objetivo',
  webIndexing: 'Indexación de la web',
  cityPageForSingleFacility: 'Página de ciudad con un solo local',
  delicateActionNotices: 'Avisos de acciones delicadas',
  delicateActions: 'Avisos de acciones delicadas',
  autoBlockEnabled: 'Bloqueo automático',
  autoBlockThreshold: 'Fallos para bloquear una IP',
  autoBlockHours: 'Horas de bloqueo automático',
  expiresInHours: 'Duración en horas',
};

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Fecha y hora en España, `dd/mm/aaaa, hh:mm:ss`. */
export function formatAuditDate(iso: string): string {
  return new Intl.DateTimeFormat('es-ES', {
    timeZone: 'Europe/Madrid',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date(iso));
}

export function auditKeyLabel(key: string): string {
  return KEY_LABELS[key] ?? key;
}

export function formatAuditValue(value: unknown, key?: string): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'sí' : 'no';
  if (typeof value === 'string') {
    if (key === 'attempted') return superAdminAuditLabel(value);
    if (ISO_DATE_TIME.test(value)) return formatAuditDate(value);
    const day = ISO_DAY.exec(value);
    return day ? `${day[3]}/${day[2]}/${day[1]}` : value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '—';
    const objects = value.some((v) => v !== null && typeof v === 'object');
    return value
      .map((v) => (objects ? `(${formatAuditValue(v)})` : formatAuditValue(v)))
      .join(', ');
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return '—';
    return entries.map(([k, v]) => `${auditKeyLabel(k)}: ${formatAuditValue(v, k)}`).join(' · ');
  }
  return String(value);
}

/** Una línea por dato. */
export function formatAuditChanges(changes: unknown): { label: string; value: string }[] {
  if (!changes || typeof changes !== 'object') return [];
  return Object.entries(changes as Record<string, unknown>).map(([key, value]) => ({
    label: auditKeyLabel(key),
    value: formatAuditValue(value, key),
  }));
}
