import { describe, expect, it } from 'vitest';

import { formatAuditChanges, formatAuditDate, formatAuditValue } from './audit-format';

describe('detalle del registro de acciones', () => {
  it('las listas de objetos no salen como [object Object] y los null no salen como «null»', () => {
    expect(formatAuditValue([{ name: 'billing', value: null }, { name: 'email' }])).toBe(
      '(Nombre: billing · Valor: —), (Nombre: email)',
    );
    expect(formatAuditValue(null)).toBe('—');
    expect(formatAuditValue(false)).toBe('no');
  });

  it('claves en español y fechas en hora de España', () => {
    expect(formatAuditChanges({ expiresAt: '2026-12-10T23:30:00.000Z', reason: 'prueba' })).toEqual(
      [
        { label: 'Caduca', value: '11/12/2026, 00:30:00' },
        { label: 'Motivo', value: 'prueba' },
      ],
    );
    expect(formatAuditDate('2026-07-01T10:00:00Z')).toBe('01/07/2026, 12:00:00');
    expect(formatAuditValue('2026-07-01')).toBe('01/07/2026');
  });
});
