import { ensureDebtor } from '../sales-demo-data';

const today = new Date('2026-12-22T00:00:00Z');
const contract = (
  number: string,
  over: Partial<Parameters<typeof ensureDebtor>[0][number]> = {},
) => ({
  number,
  status: 'active' as const,
  profile: 'good' as const,
  start: new Date('2026-03-01T00:00:00Z'),
  portal: false,
  ...over,
});

describe('ensureDebtor (cuenta demo)', () => {
  it('si no ha tocado ninguno, elige un contrato antiguo que no sea el del portal', () => {
    const list = [
      contract('CT-2026-00002', { portal: true }),
      contract('CT-2026-00003'),
      contract('CT-2026-00004', { start: new Date('2026-12-01T00:00:00Z') }),
      contract('CT-2026-00006', { status: 'ended' }),
      contract('CT-2026-00008'),
      contract('CT-2026-00010'),
    ];
    ensureDebtor(list, today);
    expect(list.filter((c) => c.profile === 'debtor').map((c) => c.number)).toEqual([
      'CT-2026-00008',
    ]);
  });

  it('si ya hay uno con deuda de dos meses, no añade otro', () => {
    const list = [contract('CT-2026-00002'), contract('CT-2026-00004', { profile: 'debtor' })];
    ensureDebtor(list, today);
    expect(list.map((c) => c.profile)).toEqual(['good', 'debtor']);
  });
});
