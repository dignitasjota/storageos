import { describe, expect, it } from 'vitest';

import { moveOutDateFromNotice, noticeDateIssue } from './index';

describe('moveOutDateFromNotice', () => {
  it('el preaviso cuenta desde el aviso, no desde hoy', () => {
    expect(
      moveOutDateFromNotice({ noticeOn: '2026-11-20', noticeDays: 15, endOfMonth: false }),
    ).toBe('2026-12-05');
  });

  it('con la baja a final de mes, se lleva al último día de ese mes', () => {
    expect(
      moveOutDateFromNotice({ noticeOn: '2026-11-20', noticeDays: 15, endOfMonth: true }),
    ).toBe('2026-12-31');
    expect(
      moveOutDateFromNotice({ noticeOn: '2026-11-10', noticeDays: 15, endOfMonth: true }),
    ).toBe('2026-11-30');
  });

  it('un aviso antiguo puede dar una fecha ya pasada', () => {
    expect(
      moveOutDateFromNotice({ noticeOn: '2026-01-31', noticeDays: 15, endOfMonth: false }),
    ).toBe('2026-02-15');
  });
});

describe('noticeDateIssue', () => {
  it('no admite fechas futuras ni anteriores a la firma', () => {
    const base = { today: '2026-12-03', signedOn: '2026-03-01' };
    expect(noticeDateIssue({ ...base, noticeOn: '2026-12-03' })).toBeNull();
    expect(noticeDateIssue({ ...base, noticeOn: '2026-10-01' })).toBeNull();
    expect(noticeDateIssue({ ...base, noticeOn: '2026-12-04' })).toBe('future');
    expect(noticeDateIssue({ ...base, noticeOn: '2026-02-28' })).toBe('before_signature');
    expect(noticeDateIssue({ ...base, signedOn: null, noticeOn: '2020-01-01' })).toBeNull();
  });
});
