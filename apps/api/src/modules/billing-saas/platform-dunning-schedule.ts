import type { SubscriptionDue, SubscriptionOverdue } from './platform-due';
import type { PrismaAdminService } from '../database/prisma-admin.service';

/**
 * Calendario del escalado de impagos (recordatorio 1, recordatorio 2 y
 * suspensión). Una sola definición para el escalado y para lo que enseña el
 * panel («Primer recordatorio el …»).
 *
 * Reglas:
 *  - Los días cuentan desde que debe, pero nunca antes de que se activara el
 *    escalado, de la devolución del adeudo SEPA ni del rearme (reactivación a
 *    mano): un impago antiguo empieza por el primer paso.
 *  - Un paso por día y por tenant: el siguiente necesita el anterior hecho y,
 *    entre los dos, al menos la diferencia de días configurada (mínimo uno).
 *    Aunque los umbrales ya estén superados, nunca salen dos pasos el mismo día.
 *  - Los días son de calendario en hora de Madrid (la tarea diaria corre a las
 *    08:00 de Madrid; unos minutos de diferencia entre días no cuentan).
 */

export type DunningStep = 'reminder_1' | 'reminder_2' | 'suspend';

export const DUNNING_STEPS: readonly DunningStep[] = ['reminder_1', 'reminder_2', 'suspend'];

/** Marcas que comparten la tabla de pasos (no son pasos). */
export const DUNNING_MARK_ALERT = 'alert_past_due';
export const DUNNING_MARK_REARM = 'rearm';
export const DUNNING_MARK_MANUAL = 'manual_reminder';

/** Un cobro de Redsys con reintentos pendientes no se reclama hasta estos días. */
export const REDSYS_RETRY_GRACE_DAYS = 7;

/** «Enviar recordatorio» a mano: no más de uno cada este tiempo. */
export const MANUAL_REMINDER_COOLDOWN_MS = 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
const MADRID_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Madrid',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Día de calendario de Madrid como número (días desde 1970). */
export function madridDayIndex(d: Date): number {
  return Math.round(Date.parse(`${MADRID_DAY.format(d)}T00:00:00Z`) / DAY_MS);
}

/** Un día de calendario como fecha (mediodía UTC: el mismo día en Madrid). */
export function madridDayDate(index: number): Date {
  return new Date(index * DAY_MS + 12 * 60 * 60 * 1000);
}

export interface DunningThresholds {
  reminder1Days: number;
  reminder2Days: number;
  suspendDays: number;
}

export interface DunningPlanInput {
  thresholds: DunningThresholds;
  /** Desde cuándo debe (la primera cuota sin pagar). */
  since: Date;
  /** Cuándo se activó el escalado. */
  enabledAt?: Date | null;
  /** Última devolución del adeudo SEPA. */
  bouncedAt?: Date | null;
  /** Reactivado a mano: el escalado vuelve a empezar. */
  rearmedAt?: Date | null;
  /** Pasos ya dados en este impago y cuándo. */
  done: Partial<Record<DunningStep, Date>>;
  /**
   * Promesa de pago: hasta este día (incluido, columna DATE) no se da ningún
   * paso; después el escalado sigue desde donde iba, un paso por día.
   */
  pausedUntil?: Date | null;
}

export interface DunningPlannedStep {
  step: DunningStep;
  /** Día previsto (o el día en que se hizo). */
  date: Date;
  doneAt: Date | null;
}

export interface DunningPlan {
  /** Desde cuándo cuenta el escalado. */
  start: Date;
  steps: DunningPlannedStep[];
  /** El paso que toca hoy (como mucho uno). */
  next: DunningStep | null;
  /** Día previsto de la suspensión (null si ya se hizo). */
  suspendOn: Date | null;
}

export function planDunning(input: DunningPlanInput, now: Date): DunningPlan {
  const t = input.thresholds;
  const realToday = madridDayIndex(now);
  // Con una promesa de pago, lo pendiente no puede ser antes del día siguiente.
  const pausedDay = input.pausedUntil ? Math.round(input.pausedUntil.getTime() / DAY_MS) + 1 : null;
  const today = pausedDay != null ? Math.max(realToday, pausedDay) : realToday;
  const paused = pausedDay != null && realToday < pausedDay;
  const start = Math.max(
    ...[input.since, input.enabledAt, input.bouncedAt, input.rearmedAt]
      .filter((d): d is Date => d instanceof Date)
      .map(madridDayIndex),
  );
  const day = (d: Date | undefined) => (d ? madridDayIndex(d) : null);
  const gap = (a: number, b: number) => Math.max(1, b - a);

  const r1Done = day(input.done.reminder_1);
  const r1Due = start + t.reminder1Days;
  // Lo que no se ha hecho aún no puede ser antes de hoy.
  const r1Eff = r1Done ?? Math.max(r1Due, today);

  const r2Done = day(input.done.reminder_2);
  const r2Due = Math.max(start + t.reminder2Days, r1Eff + gap(t.reminder1Days, t.reminder2Days));
  const r2Eff = r2Done ?? Math.max(r2Due, today);

  const sDone = day(input.done.suspend);
  const sDue = Math.max(start + t.suspendDays, r2Eff + gap(t.reminder2Days, t.suspendDays));

  let next: DunningStep | null = null;
  if (paused) {
    // Promesa de pago vigente: hoy no toca nada.
  } else if (r1Done == null) {
    if (today >= r1Due) next = 'reminder_1';
  } else if (r2Done == null) {
    if (today >= r2Due) next = 'reminder_2';
  } else if (sDone == null && today >= sDue) {
    next = 'suspend';
  }

  const at = (idx: number) => madridDayDate(idx);
  return {
    start: at(start),
    next,
    suspendOn: sDone == null ? at(Math.max(sDue, today)) : null,
    steps: [
      { step: 'reminder_1', date: at(r1Done ?? r1Eff), doneAt: input.done.reminder_1 ?? null },
      {
        step: 'reminder_2',
        date: at(r2Done ?? Math.max(r2Due, today)),
        doneAt: input.done.reminder_2 ?? null,
      },
      {
        step: 'suspend',
        date: at(sDone ?? Math.max(sDue, today)),
        doneAt: input.done.suspend ?? null,
      },
    ],
  };
}

/**
 * ¿Se está cobrando lo vencido? Con un adeudo SEPA en el banco o esperando
 * remesa con el mandato firmado, o un cobro de Redsys en curso, no se reclama
 * ni se suspende. Los reintentos de Redsys se esperan unos días (si la tarea
 * de cobro no corriera, no se quedaría sin reclamar para siempre).
 */
export function isBeingCollected(o: SubscriptionOverdue): boolean {
  if (!o.collecting) return false;
  // SEPA: se evalúa cuota a cuota. Si alguna es impago (un adeudo devuelto),
  // se reclama aunque otra cuota espere remesa o esté en el banco.
  if (o.collecting === 'sepa_bank' || o.collecting === 'sepa_awaiting_remittance') {
    return o.pendingAmount <= 0;
  }
  if (o.collecting === 'redsys_retrying') return o.days < REDSYS_RETRY_GRACE_DAYS;
  return true;
}

/** Va a dejar de ser cliente: pidió la baja o la baja programada llega antes de la deuda. */
export function isGoingAway(
  sub: { cancelRequestedAt?: Date | null },
  due: SubscriptionDue,
): boolean {
  if (sub.cancelRequestedAt) return true;
  const o = due.overdue;
  return !!(o && due.cancelAt && due.cancelAt.getTime() <= o.since.getTime());
}

/** Se le puede reclamar la cuota: debe, no se está cobrando y no se va. */
export function isClaimable(
  sub: { cancelRequestedAt?: Date | null },
  due: SubscriptionDue,
): boolean {
  const o = due.overdue;
  return !!o && o.pendingAmount > 0 && !isBeingCollected(o) && !isGoingAway(sub, due);
}

export interface DunningState {
  /** Pasos por fin de periodo: `periodEnd ms → step → fecha`. */
  steps: Map<number, Partial<Record<DunningStep, Date>>>;
  /** Rearmes por fin de periodo. */
  rearms: Map<number, Date>;
  /** Último recordatorio (de un paso o a mano), sea del periodo que sea. */
  lastReminderAt: Date | null;
  /** Última devolución de un adeudo SEPA. */
  bouncedAt: Date | null;
}

/** Una promesa de pago (columna DATE) cuyo día aún no ha pasado: hoy no se reclama. */
export function promisePausesOn(until: Date, now: Date): boolean {
  return Math.round(until.getTime() / DAY_MS) >= madridDayIndex(now);
}

export type DunningDecision =
  | { action: 'step'; step: DunningStep; plan: DunningPlan }
  | { action: 'paused'; plan: DunningPlan }
  | { action: 'wait'; plan: DunningPlan };

/**
 * Qué le toca hoy a un tenant (la misma decisión para la tarea diaria y para
 * la vista previa de la pantalla). Null si no se le puede reclamar.
 */
export function decideDunning(args: {
  settings: DunningThresholds & { enabledAt: Date | null };
  sub: { currentPeriodEnd: Date; cancelRequestedAt?: Date | null };
  due: SubscriptionDue;
  state: DunningState | undefined;
  promiseUntil: Date | null;
  now: Date;
}): DunningDecision | null {
  const { settings, sub, due, state, promiseUntil, now } = args;
  if (!isClaimable(sub, due)) return null;
  const plan = dunningPlanFor(settings, sub, due.overdue!, state, now, promiseUntil);
  if (!plan.next) {
    return {
      action: promiseUntil && promisePausesOn(promiseUntil, now) ? 'paused' : 'wait',
      plan,
    };
  }
  // Un recordatorio al día como mucho (también si hoy se envió uno a mano).
  if (
    plan.next !== 'suspend' &&
    state?.lastReminderAt &&
    madridDayIndex(state.lastReminderAt) === madridDayIndex(now)
  ) {
    return { action: 'wait', plan };
  }
  return { action: 'step', step: plan.next, plan };
}

/** Pasos, marcas y devoluciones de varios tenants. */
export async function loadDunningState(
  admin: PrismaAdminService,
  tenantIds: string[],
): Promise<Map<string, DunningState>> {
  const out = new Map<string, DunningState>();
  if (tenantIds.length === 0) return out;
  const [events, bounces] = await Promise.all([
    admin.platformDunningEvent.findMany({ where: { tenantId: { in: tenantIds } } }),
    admin.platformSepaRemittanceItem.groupBy({
      by: ['tenantId'],
      where: { tenantId: { in: tenantIds }, itemStatus: 'bounced', bouncedAt: { not: null } },
      _max: { bouncedAt: true },
    }),
  ]);
  for (const id of tenantIds) {
    out.set(id, { steps: new Map(), rearms: new Map(), lastReminderAt: null, bouncedAt: null });
  }
  for (const e of events) {
    const st = out.get(e.tenantId)!;
    const key = e.periodEnd.getTime();
    if ((DUNNING_STEPS as readonly string[]).includes(e.step)) {
      const steps = st.steps.get(key) ?? {};
      steps[e.step as DunningStep] = e.sentAt;
      st.steps.set(key, steps);
    } else if (e.step === DUNNING_MARK_REARM) {
      st.rearms.set(key, e.sentAt);
    }
    if (e.step === 'reminder_1' || e.step === 'reminder_2' || e.step === DUNNING_MARK_MANUAL) {
      if (!st.lastReminderAt || e.sentAt > st.lastReminderAt) st.lastReminderAt = e.sentAt;
    }
  }
  for (const b of bounces) {
    const st = out.get(b.tenantId);
    if (st && b._max.bouncedAt) st.bouncedAt = b._max.bouncedAt;
  }
  return out;
}

/** El calendario de un tenant con lo cargado por `loadDunningState`. */
export function dunningPlanFor(
  settings: DunningThresholds & { enabledAt: Date | null },
  sub: { currentPeriodEnd: Date },
  overdue: SubscriptionOverdue,
  state: DunningState | undefined,
  now: Date,
  pausedUntil: Date | null = null,
): DunningPlan {
  const key = sub.currentPeriodEnd.getTime();
  const bouncedAt =
    state?.bouncedAt && state.bouncedAt.getTime() > overdue.since.getTime()
      ? state.bouncedAt
      : null;
  return planDunning(
    {
      thresholds: settings,
      since: overdue.since,
      enabledAt: settings.enabledAt,
      bouncedAt,
      rearmedAt: state?.rearms.get(key) ?? null,
      done: state?.steps.get(key) ?? {},
      pausedUntil,
    },
    now,
  );
}

/**
 * El escalado vuelve a empezar en este periodo (reactivación a mano sin
 * perdonar la cuota): se borran sus pasos y cuenta desde hoy.
 */
export async function rearmDunning(
  admin: PrismaAdminService,
  tenantId: string,
  now = new Date(),
): Promise<void> {
  const sub = await admin.tenantSubscription.findUnique({
    where: { tenantId },
    select: { currentPeriodEnd: true },
  });
  if (!sub) return;
  const periodEnd = sub.currentPeriodEnd;
  await admin.platformDunningEvent.deleteMany({
    where: { tenantId, periodEnd, step: { in: [...DUNNING_STEPS] } },
  });
  await admin.platformDunningEvent.upsert({
    where: { tenantId_step_periodEnd: { tenantId, step: DUNNING_MARK_REARM, periodEnd } },
    create: { tenantId, step: DUNNING_MARK_REARM, periodEnd, sentAt: now },
    update: { sentAt: now },
  });
}
