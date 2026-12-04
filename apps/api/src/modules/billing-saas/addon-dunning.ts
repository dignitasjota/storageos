import { madridDayIndex, planDunning, type DunningPlan } from './platform-dunning-schedule';

/**
 * Escalado de un extra que se cobra aparte (mejora 6): los mismos pasos que la
 * cuota —recordatorio 1, recordatorio 2 y suspensión del extra— con los mismos
 * días, contando desde que debe el extra. Los recordatorios ya enviados son de
 * la deuda que empieza en `remindersFor`: si cambia (pagó algún mes), vuelve a
 * empezar por el primero.
 */
export interface AddonDunningMarks {
  reminder1At: Date | null;
  reminder2At: Date | null;
  remindersFor: Date | null;
}

export function addonDunningPlan(
  settings: {
    reminder1Days: number;
    reminder2Days: number;
    suspendDays: number;
    enabledAt: Date | null;
  },
  since: Date,
  marks: AddonDunningMarks,
  now: Date,
): DunningPlan {
  const same = !!marks.remindersFor && madridDayIndex(marks.remindersFor) === madridDayIndex(since);
  return planDunning(
    {
      thresholds: settings,
      since,
      enabledAt: settings.enabledAt,
      done: same
        ? {
            ...(marks.reminder1At ? { reminder_1: marks.reminder1At } : {}),
            ...(marks.reminder2At ? { reminder_2: marks.reminder2At } : {}),
          }
        : {},
    },
    now,
  );
}

/** Ya salió hoy (hora de Madrid) un recordatorio de alguno de sus extras. */
export function remindedToday(marks: AddonDunningMarks[], now: Date): boolean {
  const today = madridDayIndex(now);
  return marks.some(
    (m) =>
      (m.reminder1At && madridDayIndex(m.reminder1At) === today) ||
      (m.reminder2At && madridDayIndex(m.reminder2At) === today),
  );
}
