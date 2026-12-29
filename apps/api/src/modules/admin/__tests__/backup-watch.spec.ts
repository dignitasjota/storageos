import { backupProblems } from '../backup-watch';

const now = new Date('2027-01-10T12:00:00Z');
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
const ok = (kind: string, hours: number) => ({
  kind,
  lastSuccessAt: hoursAgo(hours),
  lastError: null,
});
const production = { production: true };

describe('aviso de copias atrasadas', () => {
  it('con las dos copias de hoy no avisa', () => {
    expect(backupProblems([ok('database', 2), ok('files', 25)], now, production)).toEqual([]);
  });

  it('avisa pasadas 26 h, con el último error', () => {
    const problems = backupProblems(
      [{ ...ok('database', 27), lastError: 'ha fallado la subida' }, ok('files', 1)],
      now,
      production,
    );
    expect(problems.map((p) => p.id)).toEqual(['backup-database']);
    expect(problems[0]!.message).toContain('ha fallado la subida');
  });

  it('en producción avisa si nunca ha habido copia; en desarrollo no', () => {
    expect(backupProblems([], now, production).map((p) => p.id)).toEqual([
      'backup-database',
      'backup-files',
    ]);
    expect(backupProblems([], now, { production: false })).toEqual([]);
  });

  it('un intento fallido sin éxito previo también avisa', () => {
    const rows = [{ kind: 'database', lastSuccessAt: null, lastError: 'clave caducada' }];
    expect(backupProblems(rows, now, { production: false })).toHaveLength(1);
  });

  it('el plazo se cambia o se apaga con BACKUP_MAX_AGE_HOURS', () => {
    const rows = [ok('database', 30), ok('files', 30)];
    expect(backupProblems(rows, now, { ...production, maxAgeHours: '48' })).toEqual([]);
    expect(backupProblems([], now, { ...production, maxAgeHours: '0' })).toEqual([]);
    expect(backupProblems(rows, now, { ...production, maxAgeHours: '' })).toHaveLength(2);
  });
});
