import { EMAIL_HEALTH_METRIC_LABELS } from './email-health';

import type { AdminTodayDto, AdminTodayVisitDto, AdminTodayVisitItemDto } from './types';

/** Secciones de «Hoy» que pueden fallar por separado, con su nombre para el aviso. */
export const ADMIN_TODAY_SECTION_LABELS: Record<string, string> = {
  addonCharges: 'cobros de extras',
  manualRenewalsDue: 'renovaciones manuales',
  staleSuspendedAddons: 'extras suspendidos',
  atRisk: 'pruebas e impagos',
  trialUsage: 'uso de las pruebas',
  followups: 'seguimientos',
  openTickets: 'tickets de soporte',
  failedJobs: 'colas',
  failedWebhooks: 'webhooks',
  aeatIssues: 'Veri*Factu',
  certificatesExpiring: 'certificados de la AEAT',
  holdedReview: 'Holded',
  devicesOffline: 'dispositivos de acceso',
  crons: 'tareas programadas',
  pendingApprovals: 'aprobaciones',
  expiringOverrides: 'cortesías y pruebas gratis',
  kpis: 'cifras',
  activity: 'actividad',
  businessGoals: 'objetivos',
  snoozes: 'avisos apartados',
  newLeads: 'leads nuevos',
  leadFollowupsDue: 'seguimientos de leads',
  staleLeads: 'leads parados',
  trialsExpired: 'pruebas terminadas sin pagar',
  domainsReady: 'dominios propios',
  subdomainsPending: 'subdominios por crear',
  incompleteInvoices: 'facturas sin datos fiscales',
  rgpdOverdue: 'solicitudes RGPD',
  npsNegative: 'respuestas NPS',
  activationStalled: 'pruebas sin arrancar',
  workload: 'reparto del trabajo',
  done: 'lo hecho hoy',
  paymentFailures: 'cobros rechazados',
  redsysUnanswered: 'cobros con tarjeta sin respuesta',
  sepaRemittances: 'remesas SEPA sin confirmar',
  emailHealth: 'salud de la entrega de los correos',
  aiDown: 'estado de la IA',
  inactivePaying: 'clientes que han dejado de entrar',
  monthly: 'cuotas de los tenants',
  responseTargets: 'plazos de respuesta',
  // Solo para el resumen de la última visita.
  pastDue: 'pagos pendientes',
  trialsExpiring: 'pruebas que terminan',
  followupsDue: 'seguimientos',
  assignedLeads: 'leads asignados sin atender',
  failedJobsList: 'colas',
  overdueCrons: 'tareas programadas',
};

export function adminTodaySectionLabel(key: string): string {
  return ADMIN_TODAY_SECTION_LABELS[key] ?? key;
}

/** Lo que entra en el cálculo de urgentes (la bandeja entera o la de «Lo mío»). */
export type AdminTodayUrgencySource = Pick<
  AdminTodayDto,
  | 'pendingApprovals'
  | 'addonCharges'
  | 'pastDue'
  | 'manualRenewalsDue'
  | 'followupsDue'
  | 'openTickets'
  | 'expiringOverrides'
  | 'newLeads'
  | 'assignedLeads'
  | 'paymentFailures'
  | 'redsysUnanswered'
  | 'sepaRemittances'
  | 'leadFollowupsDue'
  | 'staleLeads'
  | 'domainsReady'
  | 'subdomainsPending'
  | 'rgpdOverdue'
  | 'aeatIssues'
  | 'certificatesExpiring'
  | 'holdedReview'
  | 'devicesOffline'
  | 'overdueCrons'
  | 'failedWebhooks'
  | 'failedJobs'
  | 'emailHealth'
  | 'aiDown'
  | 'trialsExpiring'
  | 'trialsExpired'
>;

/** Cómo se llama cada tipo de aviso apartado. */
export const TODAY_SNOOZE_KIND_LABELS: Record<string, string> = {
  addon_charge: 'Cobro de extra',
  past_due: 'Pago pendiente',
  renewal: 'Renovación',
  trial: 'Prueba',
  trial_expired: 'Prueba sin pagar',
  stale_addon: 'Extra suspendido',
  ticket: 'Ticket',
  webhook: 'Webhooks',
  aeat: 'Veri*Factu',
  certificate: 'Certificado',
  holded: 'Holded',
  device: 'Dispositivos',
  cron: 'Tarea programada',
  override: 'Cortesía',
  contact: 'Lead',
  domain: 'Dominio',
  invoice_data: 'Factura sin datos',
  rgpd: 'RGPD',
  nps: 'NPS',
  activation: 'Prueba sin arrancar',
  lead_followup: 'Seguimiento de lead',
  payment_failure: 'Cobro rechazado',
  inactive: 'Cliente inactivo',
  stale_lead: 'Lead parado',
  email_health: 'Correo',
};

/** Fecha (AAAA-MM-DD) en España. */
function spainDay(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * Días de calendario (hora de España) hasta una fecha: 0 = hoy, 1 = mañana,
 * negativo = ya pasó. «Quedan 20 horas» no es «mañana» si vence hoy.
 */
export function spainDaysUntil(date: Date | string, now: Date = new Date()): number {
  const at = typeof date === 'string' ? new Date(date) : date;
  const ms = Date.parse(`${spainDay(at)}T00:00:00Z`) - Date.parse(`${spainDay(now)}T00:00:00Z`);
  return Math.round(ms / 86_400_000);
}

/** Cuándo urge una prueba que termina (días) y una ya terminada (hasta la suspensión). */
export const TRIAL_URGENT_DAYS = 1;
export const EXPIRED_TRIAL_URGENT_DAYS = 3;

/** Un ticket es urgente si su plazo de respuesta vence en menos de estas horas (o ya venció). */
export const TICKET_URGENT_HOURS = 2;

/** Un ticket con prioridad «urgente» lo es siempre; el resto, por su plazo. */
export function isTicketUrgent(t: {
  priority: string;
  dueInHours: number;
  /** Quedan menos de 2 horas LABORABLES (lo calcula el servidor). */
  dueSoon?: boolean | undefined;
}): boolean {
  if (t.priority === 'urgent' || t.dueInHours < 0) return true;
  return t.dueSoon ?? t.dueInHours < TICKET_URGENT_HOURS;
}

/** Un apartado de «Hoy» con cosas urgentes: cuántas y cómo se llaman. */
export interface AdminTodayUrgentLine {
  key: keyof AdminTodayUrgencySource;
  area: 'business' | 'ops';
  count: number;
  singular: string;
  plural: string;
}

/**
 * Lo urgente de «Hoy», apartado por apartado. Es la única fuente: de aquí salen
 * el número de la cabecera, el de las pestañas y las líneas del aviso por chat,
 * así que no pueden decir cosas distintas. Lo que tiene días por delante va a
 * «Esta semana» y no es urgente; un lead ya asignado tampoco, salvo en «Lo mío»
 * de quien lo tiene (`mine`). De los tickets abiertos, los de prioridad urgente
 * y los que vencen en menos de 2 h o ya están fuera de plazo.
 */
export function adminTodayUrgentBreakdown(
  d: AdminTodayUrgencySource,
  options: { mine?: boolean } = {},
): AdminTodayUrgentLine[] {
  const line = (
    area: 'business' | 'ops',
    key: keyof AdminTodayUrgencySource,
    count: number,
    singular: string,
    plural: string,
  ): AdminTodayUrgentLine => ({ area, key, count, singular, plural });
  const jobs = pluralEs(d.failedJobs, 'job fallido', 'jobs fallidos');
  const all = [
    line('ops', 'aiDown', d.aiDown.length, 'IA que no responde', 'IA que no responden'),
    line(
      'business',
      'pendingApprovals',
      d.pendingApprovals.length,
      'solicitud de soporte por aprobar',
      'solicitudes de soporte por aprobar',
    ),
    line(
      'business',
      'openTickets',
      d.openTickets.filter(isTicketUrgent).length,
      'ticket urgente sin responder',
      'tickets urgentes sin responder',
    ),
    line(
      'business',
      'newLeads',
      d.newLeads.filter((l) => !l.assignedToId).length,
      'lead nuevo sin asignar',
      'leads nuevos sin asignar',
    ),
    line(
      'business',
      'assignedLeads',
      options.mine ? d.assignedLeads.length : 0,
      'lead tuyo sin atender',
      'leads tuyos sin atender',
    ),
    line(
      'business',
      'leadFollowupsDue',
      d.leadFollowupsDue.length,
      'seguimiento de leads para hoy',
      'seguimientos de leads para hoy',
    ),
    line(
      'business',
      'staleLeads',
      d.staleLeads.filter((l) => l.highValue).length,
      'lead de alto valor parado',
      'leads de alto valor parados',
    ),
    line(
      'business',
      'trialsExpiring',
      d.trialsExpiring.filter((t) => t.since && spainDaysUntil(t.since) <= TRIAL_URGENT_DAYS)
        .length,
      'prueba que termina',
      'pruebas que terminan',
    ),
    line(
      'business',
      'trialsExpired',
      d.trialsExpired.filter((t) => t.daysLeft <= EXPIRED_TRIAL_URGENT_DAYS).length,
      'prueba sin pagar a punto de suspenderse',
      'pruebas sin pagar a punto de suspenderse',
    ),
    line(
      'business',
      'pastDue',
      d.pastDue.length,
      'tenant con pago pendiente',
      'tenants con pago pendiente',
    ),
    line(
      'business',
      'paymentFailures',
      d.paymentFailures.length,
      'cobro de la suscripción rechazado',
      'cobros de la suscripción rechazados',
    ),
    line(
      'business',
      'redsysUnanswered',
      d.redsysUnanswered.length,
      'cobro con tarjeta sin respuesta del banco',
      'cobros con tarjeta sin respuesta del banco',
    ),
    line(
      'business',
      'sepaRemittances',
      d.sepaRemittances.filter((r) => r.state !== 'waiting').length,
      'remesa SEPA sin confirmar',
      'remesas SEPA sin confirmar',
    ),
    line(
      'business',
      'addonCharges',
      d.addonCharges.length,
      'cobro de extras por registrar',
      'cobros de extras por registrar',
    ),
    line(
      'business',
      'manualRenewalsDue',
      d.manualRenewalsDue.filter((r) => r.daysLeft <= 1).length,
      'renovación manual por vencer',
      'renovaciones manuales por vencer',
    ),
    line(
      'business',
      'expiringOverrides',
      d.expiringOverrides.filter((o) => o.daysLeft <= 1).length,
      'cortesía o prueba gratis que caduca',
      'cortesías o pruebas gratis que caducan',
    ),
    line(
      'business',
      'followupsDue',
      d.followupsDue.length,
      'seguimiento para hoy',
      'seguimientos para hoy',
    ),
    line(
      'business',
      'domainsReady',
      d.domainsReady.length,
      'dominio propio por activar',
      'dominios propios por activar',
    ),
    line(
      'business',
      'rgpdOverdue',
      d.rgpdOverdue.length,
      'tenant con solicitudes RGPD fuera de plazo',
      'tenants con solicitudes RGPD fuera de plazo',
    ),
    line(
      'ops',
      'aeatIssues',
      d.aeatIssues.length,
      'tenant con problemas en Veri*Factu',
      'tenants con problemas en Veri*Factu',
    ),
    line(
      'ops',
      'certificatesExpiring',
      d.certificatesExpiring.filter((c) => c.daysLeft <= 15).length,
      'certificado de la AEAT que caduca',
      'certificados de la AEAT que caducan',
    ),
    line(
      'ops',
      'holdedReview',
      d.holdedReview.length,
      'tenant con envíos de Holded por revisar',
      'tenants con envíos de Holded por revisar',
    ),
    line(
      'ops',
      'devicesOffline',
      d.devicesOffline.length,
      'tenant con dispositivos de acceso sin conexión',
      'tenants con dispositivos de acceso sin conexión',
    ),
    line(
      'ops',
      'overdueCrons',
      d.overdueCrons.length,
      'tarea programada con problemas',
      'tareas programadas con problemas',
    ),
    line(
      'ops',
      'failedWebhooks',
      d.failedWebhooks.length,
      'tenant con webhooks fallidos',
      'tenants con webhooks fallidos',
    ),
    // Las colas cuentan como una sola cosa, con cuántos jobs son.
    line(
      'ops',
      'failedJobs',
      d.failedJobs > 0 ? 1 : 0,
      `aviso de las colas: ${jobs}`,
      `avisos de las colas: ${jobs}`,
    ),
    line(
      'business',
      'subdomainsPending',
      d.subdomainsPending.length,
      'subdominio por crear',
      'subdominios por crear',
    ),
    line(
      'ops',
      'emailHealth',
      d.emailHealth.length,
      'problema en la entrega de los correos',
      'problemas en la entrega de los correos',
    ),
  ];
  return all.filter((l) => l.count > 0);
}

/**
 * Urgentes de «Hoy» por pestaña. La misma cuenta en el servidor (cabecera y
 * contador del menú) y en la web (pestañas), para que siempre cuadren:
 * `business + ops = total`.
 */
export function adminTodayUrgentCounts(
  d: AdminTodayUrgencySource,
  options: { mine?: boolean } = {},
): {
  business: number;
  ops: number;
  total: number;
} {
  const lines = adminTodayUrgentBreakdown(d, options);
  const sum = (area: 'business' | 'ops') =>
    lines.filter((l) => l.area === area).reduce((n, l) => n + l.count, 0);
  const business = sum('business');
  const ops = sum('ops');
  return { business, ops, total: business + ops };
}

/** «1 acción urgente», «3 acciones urgentes». */
export function pluralEs(n: number, singular: string, plural: string): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

/** Un aviso tal como se guarda en la foto de la última visita. */
export interface AdminTodayVisitSnapshotItem extends AdminTodayVisitItemDto {
  reappeared: boolean;
}

/**
 * Los avisos de la bandeja con una clave estable (`tipo:id`), para comparar con
 * la última visita. Las claves usan el mismo tipo que al apartar un aviso, así
 * que lo apartado no se toma por resuelto.
 */
export function adminTodayVisitItems(d: AdminTodayDto): AdminTodayVisitSnapshotItem[] {
  const out: AdminTodayVisitSnapshotItem[] = [];
  const add = (
    section: string,
    key: string,
    label: string,
    href: string,
    reappeared?: boolean,
  ): void => {
    out.push({ key, section, label, href, reappeared: reappeared === true });
  };
  const tenant = (id: string) => `/admin/tenants/${id}`;
  d.pendingApprovals.forEach((a) =>
    add('pendingApprovals', `approval:${a.id}`, `${a.tenantName}: ${a.summary}`, '/admin/today'),
  );
  d.addonCharges.forEach((c) =>
    add(
      'addonCharges',
      `addon_charge:${c.tenantAddonId}`,
      `${c.tenantName} · ${c.addonName}`,
      tenant(c.tenantId),
      c.reappeared,
    ),
  );
  d.pastDue.forEach((t) => add('pastDue', `past_due:${t.id}`, t.name, tenant(t.id), t.reappeared));
  d.paymentFailures.forEach((p) =>
    add(
      'paymentFailures',
      `payment_failure:${p.tenantId}`,
      p.tenantName,
      `${tenant(p.tenantId)}?tab=payments`,
      p.reappeared,
    ),
  );
  d.redsysUnanswered.forEach((r) =>
    add(
      'redsysUnanswered',
      `redsys_unanswered:${r.order}`,
      r.tenantName,
      `${tenant(r.tenantId)}?tab=payments`,
    ),
  );
  d.sepaRemittances
    .filter((r) => r.state !== 'waiting')
    .forEach((r) =>
      add(
        'sepaRemittances',
        `sepa_remittance:${r.id}:${r.state}`,
        r.name,
        `/admin/platform-sepa/remittances?id=${r.id}`,
      ),
    );
  d.manualRenewalsDue.forEach((r) =>
    add(
      'manualRenewalsDue',
      `renewal:${r.tenantId}`,
      r.tenantName,
      tenant(r.tenantId),
      r.reappeared,
    ),
  );
  d.trialsExpiring.forEach((t) =>
    add('trialsExpiring', `trial:${t.id}`, t.name, tenant(t.id), t.reappeared),
  );
  d.trialsExpired.forEach((t) =>
    add(
      'trialsExpired',
      `trial_expired:${t.tenantId}`,
      t.tenantName,
      tenant(t.tenantId),
      t.reappeared,
    ),
  );
  d.followupsDue.forEach((f) =>
    add('followupsDue', `followup:${f.id}`, `${f.tenantName}: ${f.title}`, tenant(f.tenantId)),
  );
  d.openTickets.forEach((t) =>
    add(
      'openTickets',
      `ticket:${t.id}`,
      `${t.tenantName}: ${t.subject}`,
      `/admin/support/${t.id}`,
      t.reappeared,
    ),
  );
  [...d.newLeads, ...d.assignedLeads].forEach((l) =>
    add('newLeads', `contact:${l.id}`, l.name, `/admin/leads?lead=${l.id}`),
  );
  d.leadFollowupsDue.forEach((f) =>
    add(
      'leadFollowupsDue',
      `lead_followup:${f.id}`,
      `${f.leadName}: ${f.title}`,
      `/admin/leads?lead=${f.leadId}`,
    ),
  );
  d.staleLeads.forEach((l) =>
    add('staleLeads', `stale_lead:${l.id}`, l.name, `/admin/leads?lead=${l.id}`),
  );
  d.domainsReady.forEach((x) =>
    add('domainsReady', `domain:${x.tenantId}`, x.tenantName, '/admin/custom-domains'),
  );
  d.subdomainsPending.forEach((x) =>
    add('subdomainsPending', `subdomain:${x.tenantId}`, x.tenantName, '/admin/custom-domains'),
  );
  const issues: [string, string, AdminTodayDto['aeatIssues']][] = [
    ['rgpdOverdue', 'rgpd', d.rgpdOverdue],
    ['incompleteInvoices', 'invoice_data', d.incompleteInvoices],
    ['aeatIssues', 'aeat', d.aeatIssues],
    ['holdedReview', 'holded', d.holdedReview],
    ['devicesOffline', 'device', d.devicesOffline],
  ];
  for (const [section, kind, list] of issues) {
    list.forEach((t) =>
      add(section, `${kind}:${t.tenantId}`, t.tenantName, tenant(t.tenantId), t.reappeared),
    );
  }
  d.certificatesExpiring.forEach((c) =>
    add(
      'certificatesExpiring',
      `certificate:${c.id}`,
      c.tenantName,
      tenant(c.tenantId),
      c.reappeared,
    ),
  );
  d.overdueCrons.forEach((c) => add('overdueCrons', `cron:${c.name}`, c.name, '/admin/queues'));
  d.failedWebhooks.forEach((w) =>
    add('failedWebhooks', `webhook:${w.tenantId}`, w.tenantName, tenant(w.tenantId), w.reappeared),
  );
  d.aiDown.forEach((a) => add('aiDown', `ai_down:${a.key}`, a.label, a.href));
  d.emailHealth.forEach((h) =>
    add(
      'emailHealth',
      `email_health:${h.key}`,
      `${h.label}: ${EMAIL_HEALTH_METRIC_LABELS[h.metric]}`,
      '/admin/email-log?tab=health',
      h.reappeared,
    ),
  );
  d.failedJobsList.forEach((j) =>
    add('failedJobsList', `job:${j.queue}:${j.id}`, `${j.queue} · ${j.name}`, '/admin/queues'),
  );
  d.inactivePaying.forEach((t) =>
    add('inactivePaying', `inactive:${t.tenantId}`, t.tenantName, tenant(t.tenantId), t.reappeared),
  );
  d.activationStalled.forEach((a) =>
    add('activationStalled', `activation:${a.tenantId}`, a.tenantName, tenant(a.tenantId)),
  );
  d.npsNegative.forEach((n) => add('npsNegative', `nps:${n.id}`, n.tenantName, tenant(n.tenantId)));
  d.expiringOverrides.forEach((o) =>
    add(
      'expiringOverrides',
      `override:${o.tenantId}-${o.feature}`,
      o.tenantName,
      tenant(o.tenantId),
    ),
  );
  d.staleSuspendedAddons.forEach((a) =>
    add(
      'staleSuspendedAddons',
      `stale_addon:${a.tenantAddonId}`,
      `${a.tenantName} · ${a.addonName}`,
      tenant(a.tenantId),
    ),
  );
  return out;
}

/** Cuántos de cada lista enseña el resumen de la última visita. */
const VISIT_LIST_MAX = 20;
/** Por debajo de este rato desde la última visita, el resumen no sale. */
export const ADMIN_TODAY_VISIT_MIN_HOURS = 1;

/**
 * Compara la bandeja de ahora con la foto de la última visita: lo nuevo, lo
 * resuelto (lo que ya no sale y no está apartado) y lo que ha empeorado (los
 * apartados que han vuelto a salir desde entonces).
 */
export function adminTodayVisitSummary(
  previous: { seenAt: Date; items: AdminTodayVisitSnapshotItem[] } | null,
  current: AdminTodayVisitSnapshotItem[],
  snoozedKeys: ReadonlySet<string>,
  now: Date,
): AdminTodayVisitDto {
  if (!previous) {
    return {
      previousVisitAt: null,
      show: false,
      newCount: 0,
      resolvedCount: 0,
      worseCount: 0,
      newItems: [],
      resolvedItems: [],
      worseItems: [],
    };
  }
  const strip = ({ key, section, label, href }: AdminTodayVisitSnapshotItem) => ({
    key,
    section,
    label,
    href,
  });
  const before = new Map(previous.items.map((i) => [i.key, i]));
  const nowKeys = new Set(current.map((i) => i.key));
  // Un aviso apartado que vuelve a salir ha empeorado, no es nuevo.
  const worse = current.filter((i) => i.reappeared && before.get(i.key)?.reappeared !== true);
  const worseKeys = new Set(worse.map((i) => i.key));
  const added = current.filter((i) => !before.has(i.key) && !worseKeys.has(i.key));
  const resolved = previous.items.filter((i) => !nowKeys.has(i.key) && !snoozedKeys.has(i.key));
  const hours = (now.getTime() - previous.seenAt.getTime()) / 3_600_000;
  return {
    previousVisitAt: previous.seenAt.toISOString(),
    show: hours >= ADMIN_TODAY_VISIT_MIN_HOURS,
    newCount: added.length,
    resolvedCount: resolved.length,
    worseCount: worse.length,
    newItems: added.slice(0, VISIT_LIST_MAX).map(strip),
    resolvedItems: resolved.slice(0, VISIT_LIST_MAX).map(strip),
    worseItems: worse.slice(0, VISIT_LIST_MAX).map(strip),
  };
}

/** Lo de un tenant junto, aunque salga en apartados distintos. */
export interface AdminTodayTenantGroup {
  tenantId: string;
  tenantName: string;
  items: AdminTodayVisitItemDto[];
}

/** La bandeja agrupada por tenant: los que más cosas tienen, primero. */
export function adminTodayByTenant(d: AdminTodayDto): AdminTodayTenantGroup[] {
  const owner = new Map<string, { tenantId: string; tenantName: string }>();
  const set = (key: string, tenantId: string, tenantName: string) =>
    owner.set(key, { tenantId, tenantName });
  d.pendingApprovals.forEach((a) => set(`approval:${a.id}`, a.tenantId, a.tenantName));
  d.addonCharges.forEach((c) => set(`addon_charge:${c.tenantAddonId}`, c.tenantId, c.tenantName));
  d.pastDue.forEach((t) => set(`past_due:${t.id}`, t.id, t.name));
  d.trialsExpiring.forEach((t) => set(`trial:${t.id}`, t.id, t.name));
  d.trialsExpired.forEach((t) => set(`trial_expired:${t.tenantId}`, t.tenantId, t.tenantName));
  d.paymentFailures.forEach((t) => set(`payment_failure:${t.tenantId}`, t.tenantId, t.tenantName));
  d.redsysUnanswered.forEach((r) => set(`redsys_unanswered:${r.order}`, r.tenantId, r.tenantName));
  d.manualRenewalsDue.forEach((r) => set(`renewal:${r.tenantId}`, r.tenantId, r.tenantName));
  d.followupsDue.forEach((f) => set(`followup:${f.id}`, f.tenantId, f.tenantName ?? '—'));
  d.openTickets.forEach((t) => set(`ticket:${t.id}`, t.tenantId, t.tenantName));
  d.domainsReady.forEach((x) => set(`domain:${x.tenantId}`, x.tenantId, x.tenantName));
  d.subdomainsPending.forEach((x) => set(`subdomain:${x.tenantId}`, x.tenantId, x.tenantName));
  const issues = [
    ['rgpd', d.rgpdOverdue],
    ['invoice_data', d.incompleteInvoices],
    ['aeat', d.aeatIssues],
    ['holded', d.holdedReview],
    ['device', d.devicesOffline],
  ] as const;
  for (const [kind, list] of issues) {
    list.forEach((t) => set(`${kind}:${t.tenantId}`, t.tenantId, t.tenantName));
  }
  d.certificatesExpiring.forEach((c) => set(`certificate:${c.id}`, c.tenantId, c.tenantName));
  d.failedWebhooks.forEach((w) => set(`webhook:${w.tenantId}`, w.tenantId, w.tenantName));
  d.inactivePaying.forEach((t) => set(`inactive:${t.tenantId}`, t.tenantId, t.tenantName));
  d.activationStalled.forEach((a) => set(`activation:${a.tenantId}`, a.tenantId, a.tenantName));
  d.npsNegative.forEach((n) => set(`nps:${n.id}`, n.tenantId, n.tenantName));
  d.expiringOverrides.forEach((o) =>
    set(`override:${o.tenantId}-${o.feature}`, o.tenantId, o.tenantName),
  );
  d.staleSuspendedAddons.forEach((a) =>
    set(`stale_addon:${a.tenantAddonId}`, a.tenantId, a.tenantName),
  );

  const groups = new Map<string, AdminTodayTenantGroup>();
  for (const { key, section, label, href } of adminTodayVisitItems(d)) {
    const who = owner.get(key);
    if (!who) continue;
    const group = groups.get(who.tenantId) ?? { ...who, items: [] };
    group.items.push({ key, section, label, href });
    groups.set(who.tenantId, group);
  }
  return [...groups.values()].sort(
    (a, b) => b.items.length - a.items.length || a.tenantName.localeCompare(b.tenantName),
  );
}
