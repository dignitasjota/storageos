/**
 * Copias de seguridad atrasadas. El servicio `backup` del stack anota cada
 * resultado en `backup_status`; aquí se decide si hay que avisar al super admin.
 */
export interface BackupStatusRow {
  kind: string;
  lastSuccessAt: Date | null;
  lastError: string | null;
}

export interface BackupProblem {
  id: string;
  title: string;
  message: string;
  repeatMinutes: number;
}

const WHAT: Record<'database' | 'files', string> = {
  database: 'la base de datos',
  files: 'los ficheros',
};
const DEFAULT_MAX_AGE_HOURS = 26;
const REPEAT_MINUTES = 24 * 60;

export function backupProblems(
  rows: BackupStatusRow[],
  now: Date,
  env: { maxAgeHours?: string | undefined; production: boolean },
): BackupProblem[] {
  const parsed = Number(env.maxAgeHours?.trim() || DEFAULT_MAX_AGE_HOURS);
  const maxAgeHours = Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MAX_AGE_HOURS;
  // 0 = el dueño copia por otro medio y no quiere el aviso.
  if (maxAgeHours === 0) return [];

  return (['database', 'files'] as const).flatMap((kind) => {
    const row = rows.find((r) => r.kind === kind);
    const last = row?.lastSuccessAt ?? null;
    // Sin ninguna anotación solo se avisa en producción: en desarrollo no hay copias.
    if (!row && !env.production) return [];
    if (last && now.getTime() - last.getTime() <= maxAgeHours * 3_600_000) return [];
    const since = last
      ? `La última copia correcta de ${WHAT[kind]} es del ${spanishDate(last)}.`
      : `No consta ninguna copia correcta de ${WHAT[kind]}.`;
    const why = row?.lastError ? ` Último error: ${row.lastError.slice(0, 160)}` : '';
    return [
      {
        id: `backup-${kind}`,
        title: `No hay copia reciente de ${WHAT[kind]}`,
        message: since + why,
        repeatMinutes: REPEAT_MINUTES,
      },
    ];
  });
}

function spanishDate(date: Date): string {
  return new Intl.DateTimeFormat('es-ES', {
    dateStyle: 'short',
    timeStyle: 'short',
    timeZone: 'Europe/Madrid',
  }).format(date);
}
