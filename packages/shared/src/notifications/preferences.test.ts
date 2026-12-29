import { describe, expect, it } from 'vitest';

import { STAFF_PUSH_TYPES } from '../push';

import {
  NOTICE_GROUP_INFO,
  NOTICE_GROUPS,
  noticeGroupOf,
  resolveNoticePrefs,
  wantsNotice,
} from './preferences';

/** El resumen del día tiene su propio interruptor: no entra en ningún grupo. */
const WITHOUT_GROUP = ['today.daily_summary'];

describe('preferencias de avisos del equipo', () => {
  it('todo aviso que llega al móvil está en un grupo y solo en uno', () => {
    const grouped = NOTICE_GROUPS.flatMap((g) => NOTICE_GROUP_INFO[g].types);
    expect(new Set(grouped).size).toBe(grouped.length);
    expect(Object.keys(STAFF_PUSH_TYPES).sort()).toEqual([...grouped, ...WITHOUT_GROUP].sort());
  });

  it('sin elegir nada llega lo de siempre y no lo nuevo', () => {
    const prefs = resolveNoticePrefs({}, 'push');
    expect(prefs.leads).toBe(true);
    expect(prefs.messages).toBe(true);
    expect(prefs.contracts_signed).toBe(false);
    expect(prefs.payments).toBe(false);
    expect(prefs.billing).toBe(false);
  });

  it('respeta lo elegido e ignora valores raros', () => {
    const raw = { push: { leads: false, payments: true, messages: 'no' } };
    const prefs = resolveNoticePrefs(raw, 'push');
    expect(prefs).toMatchObject({ leads: false, payments: true, messages: true });
  });

  it('un grupo con permiso no llega a quien no lo tiene, aunque lo active', () => {
    const raw = { push: { payments: true } };
    expect(wantsNotice(raw, 'push', 'invoice.paid', ['invoices:read'])).toBe(true);
    expect(wantsNotice(raw, 'push', 'invoice.paid', [])).toBe(false);
  });

  it('un rol a medida sin el permiso no recibe lo que no puede abrir', () => {
    expect(wantsNotice({}, 'push', 'collections.case_opened', ['collections:read'])).toBe(true);
    expect(wantsNotice({}, 'push', 'collections.case_opened', [])).toBe(false);
    expect(wantsNotice({}, 'telegram', 'whatsapp.message', ['customers:read'])).toBe(false);
    // Lo que te asignan te llega siempre.
    expect(wantsNotice({}, 'push', 'task.assigned', [])).toBe(true);
  });

  it('los cobros sin colocar le llegan al propietario, y nada más de facturación', () => {
    const perms = ['invoices:read'];
    for (const channel of ['push', 'telegram'] as const) {
      for (const type of [
        'redsys.notice_mismatch',
        'redsys.overpayment_needs_review',
        'redsys.approved_after_denial',
      ]) {
        expect(wantsNotice({}, channel, type, perms, true)).toBe(true);
        expect(wantsNotice({}, channel, type, perms)).toBe(false);
      }
      for (const type of NOTICE_GROUP_INFO.billing.types) {
        expect(wantsNotice({}, channel, type, perms, true)).toBe(false);
      }
    }
  });

  it('quien ya eligió en «Problemas de facturación» sigue igual hasta que elija en el nuevo', () => {
    const type = 'redsys.notice_mismatch';
    const perms = ['invoices:read'];
    expect(wantsNotice({ push: { billing: false } }, 'push', type, perms, true)).toBe(false);
    expect(wantsNotice({ push: { billing: true } }, 'push', type, perms)).toBe(true);
    // Lo elegido en un canal no cambia el otro.
    expect(wantsNotice({ push: { billing: false } }, 'telegram', type, perms, true)).toBe(true);
    const both = { push: { billing: false, unplaced_payments: true } };
    expect(wantsNotice(both, 'push', type, perms)).toBe(true);
  });

  it('lo que no tiene grupo llega siempre', () => {
    expect(noticeGroupOf('today.daily_summary')).toBeNull();
    expect(wantsNotice({}, 'push', 'today.daily_summary', [])).toBe(true);
  });
});
