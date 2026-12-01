import { seoReportMonth } from '../seo-report.service';

describe('seoReportMonth', () => {
  it('el mes anterior al de hoy en la zona del negocio', () => {
    expect(seoReportMonth('Europe/Madrid', new Date('2026-12-03T08:00:00Z'))).toBe('2026-11');
  });

  it('a las 23:30 UTC del 31-12 ya es enero en Madrid: el informe es de diciembre', () => {
    expect(seoReportMonth('Europe/Madrid', new Date('2026-12-31T23:30:00Z'))).toBe('2026-12');
  });

  it('sin zona, Madrid', () => {
    expect(seoReportMonth(null, new Date('2026-07-31T22:30:00Z'))).toBe('2026-07');
  });
});
