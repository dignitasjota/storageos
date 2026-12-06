import { describe, expect, it } from 'vitest';

import { madridWeekStart } from './comms';
import { PLATFORM_EMAIL_KIND_INFO, PLATFORM_EMAIL_KINDS } from './schemas';

describe('madridWeekStart', () => {
  it('un lunes a la 01:30 de España es de esa semana (en UTC aún es domingo)', () => {
    // Lunes 7 de diciembre de 2026, 01:30 en Madrid = domingo 6, 00:30 UTC.
    expect(madridWeekStart(new Date('2026-12-07T00:30:00Z'))).toBe('2026-12-07');
  });

  it('un domingo por la noche es de la semana que empezó el lunes anterior', () => {
    expect(madridWeekStart(new Date('2026-12-06T21:00:00Z'))).toBe('2026-11-30');
  });

  it('en verano (UTC+2) también', () => {
    expect(madridWeekStart(new Date('2026-07-12T22:30:00Z'))).toBe('2026-07-13');
  });
});

describe('tipos de correo de la plataforma', () => {
  it('cada tipo tiene su etiqueta y su categoría (remitente)', () => {
    for (const k of PLATFORM_EMAIL_KINDS) {
      expect(PLATFORM_EMAIL_KIND_INFO[k].label.length).toBeGreaterThan(0);
      expect(PLATFORM_EMAIL_KIND_INFO[k].category).toBeTruthy();
    }
    expect(new Set(PLATFORM_EMAIL_KINDS.map((k) => PLATFORM_EMAIL_KIND_INFO[k].label)).size).toBe(
      PLATFORM_EMAIL_KINDS.length,
    );
  });

  it('los tipos nuevos heredan la categoría con la que salían (mismo remitente)', () => {
    expect(PLATFORM_EMAIL_KIND_INFO.announcement.category).toBe('admin_messages');
    expect(PLATFORM_EMAIL_KIND_INFO.proposal.category).toBe('admin_messages');
    expect(PLATFORM_EMAIL_KIND_INFO.card_notice.category).toBe('billing');
    expect(PLATFORM_EMAIL_KIND_INFO.sales_outreach.category).toBe('web_contact');
    expect(PLATFORM_EMAIL_KIND_INFO.sales_notice.category).toBe('staff_notices');
  });
});
