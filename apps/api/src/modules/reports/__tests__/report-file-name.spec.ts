import { reportFileName } from '../report-file-name';

describe('reportFileName', () => {
  it('usa el día del negocio: a las 23:30 UTC del 30-11 ya es 1-12 en Madrid', () => {
    const createdAt = new Date('2026-11-30T23:30:00Z');
    expect(reportFileName('informe', createdAt, 'Europe/Madrid', 'xlsx')).toBe(
      'informe-2026-12-01.xlsx',
    );
    expect(reportFileName('informe', createdAt, 'UTC', 'pdf')).toBe('informe-2026-11-30.pdf');
  });

  it('en verano (22:30 UTC del 31-07) y en otra zona', () => {
    const createdAt = new Date('2026-07-31T22:30:00Z');
    expect(reportFileName('ventas', createdAt, 'Europe/Madrid', 'pdf')).toBe(
      'ventas-2026-08-01.pdf',
    );
    expect(reportFileName('ventas', createdAt, 'Atlantic/Canary', 'pdf')).toBe(
      'ventas-2026-07-31.pdf',
    );
  });

  it('cualquier formato que no sea Excel descarga como PDF', () => {
    expect(reportFileName('x', new Date('2026-01-10T12:00:00Z'), 'Europe/Madrid', 'csv')).toBe(
      'x-2026-01-10.pdf',
    );
  });
});
