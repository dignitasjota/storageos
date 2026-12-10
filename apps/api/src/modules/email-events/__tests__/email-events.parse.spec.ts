import {
  isProviderRejection,
  messageIdVariants,
  parseBrevoEvents,
  parseResendEvent,
} from '../email-events.parse';

describe('parseBrevoEvents', () => {
  it('traduce entregas, rebotes (también los temporales) y errores; ignora aperturas', () => {
    const events = parseBrevoEvents([
      {
        event: 'delivered',
        'message-id': '<a@mailin.fr>',
        email: 'x@y.es',
        date: '2026-10-01 10:00:00',
      },
      {
        event: 'hard_bounce',
        'message-id': '<b@mailin.fr>',
        email: 'x@y.es',
        reason: 'mailbox full',
      },
      {
        event: 'error',
        'message-id': '<c@mailin.fr>',
        email: 'x@y.es',
        reason: 'the sender you used no-reply@trasteros.pro is not valid',
      },
      { event: 'opened', 'message-id': '<d@mailin.fr>' },
      { event: 'soft_bounce', 'message-id': '<e@mailin.fr>', reason: 'domain not found' },
      { event: 'delivered' },
    ]);
    expect(events.map((e) => [e.messageId, e.outcome])).toEqual([
      ['<a@mailin.fr>', 'delivered'],
      ['<b@mailin.fr>', 'bounced'],
      ['<c@mailin.fr>', 'failed'],
      ['<e@mailin.fr>', 'soft_bounced'],
    ]);
    expect(events[3]!.reason).toBe('Rebote temporal: domain not found');
    expect(events[1]!.reason).toBe('Rebote permanente: mailbox full');
    expect(events[2]!.reason).toContain('is not valid');
    expect(events[0]!.reason).toBeNull();
    // Un rebote temporal no bloquea la dirección.
    expect(events.map((e) => e.suppressReason)).toEqual([null, 'hard_bounce', null, null]);
  });

  it('queja de spam → complained + supresión comercial', () => {
    const [e] = parseBrevoEvents({ event: 'spam', 'message-id': 'm2', email: 'x@y.es' });
    expect(e).toMatchObject({ outcome: 'complained', suppressReason: 'complaint' });
    expect(e!.reason).toBe('Marcado como spam');
  });

  it('acepta un objeto suelto', () => {
    expect(parseBrevoEvents({ event: 'blocked', 'message-id': 'm1' })).toHaveLength(1);
    expect(parseBrevoEvents(null)).toEqual([]);
  });
});

describe('parseResendEvent', () => {
  it('rebote con motivo y entrega', () => {
    const [b] = parseResendEvent({
      type: 'email.bounced',
      created_at: '2026-10-01T10:00:00Z',
      data: { email_id: 're_1', to: ['x@y.es'], bounce: { message: 'Mailbox does not exist' } },
    });
    expect(b).toMatchObject({ messageId: 're_1', outcome: 'bounced', recipient: 'x@y.es' });
    expect(b!.reason).toBe('Rebote: Mailbox does not exist');
    expect(
      parseResendEvent({ type: 'email.delivered', data: { email_id: 're_2' } })[0]!.outcome,
    ).toBe('delivered');
    expect(parseResendEvent({ type: 'email.opened', data: { email_id: 're_3' } })).toEqual([]);
    expect(b!.suppressReason).toBe('hard_bounce');
  });

  it('rebote temporal no suprime; queja de spam sí (solo comerciales)', () => {
    const [t] = parseResendEvent({
      type: 'email.bounced',
      data: { email_id: 're_4', bounce: { type: 'Transient', message: 'mailbox full' } },
    });
    expect(t).toMatchObject({ outcome: 'soft_bounced', suppressReason: null });
    expect(t!.reason).toBe('Rebote temporal: mailbox full');
    const [c] = parseResendEvent({ type: 'email.complained', data: { email_id: 're_5' } });
    expect(c).toMatchObject({ outcome: 'complained', suppressReason: 'complaint' });
  });

  it('«email.suppressed»: Resend no lo envía porque la tiene bloqueada', () => {
    const [s] = parseResendEvent({
      type: 'email.suppressed',
      data: { email_id: 're_9', to: ['a@x.es'], suppressed: { message: 'on suppression list' } },
    });
    expect(s).toMatchObject({ outcome: 'bounced', suppressReason: 'blocked' });
    expect(s!.reason).toBe('Bloqueado por el proveedor: on suppression list');
  });

  it('un rebote «Undetermined» es temporal; «Permanent» y sin tipo bloquean', () => {
    const [u] = parseResendEvent({
      type: 'email.bounced',
      data: { email_id: 're_6', bounce: { type: 'Undetermined', message: 'unknown' } },
    });
    expect(u).toMatchObject({ outcome: 'soft_bounced', suppressReason: null });
    const [p] = parseResendEvent({
      type: 'email.bounced',
      data: { email_id: 're_7', bounce: { type: 'Permanent', message: 'no such user' } },
    });
    expect(p).toMatchObject({ outcome: 'bounced', suppressReason: 'hard_bounce' });
    const [n] = parseResendEvent({ type: 'email.bounced', data: { email_id: 're_8' } });
    expect(n).toMatchObject({ outcome: 'bounced', suppressReason: 'hard_bounce' });
  });
});

describe('messageIdVariants', () => {
  it('con y sin ángulos', () => {
    expect(messageIdVariants('<a@b>')).toEqual(['<a@b>', 'a@b']);
    expect(messageIdVariants('a@b')).toEqual(['a@b', '<a@b>']);
  });
});

describe('isProviderRejection', () => {
  const failed = (reason: string) => ({ outcome: 'failed' as const, reason });

  it.each([
    'Rechazado por el proveedor: Sending has been rejected because the sender you used a@b.es is not valid. Validate your sender or authenticate your domain',
    'Rechazado por el proveedor: The b.es domain is not verified',
    'Rechazado por el proveedor: reached_daily_quota',
    'Rechazado por el proveedor: You have reached your daily sending limit',
    'Rechazado por el proveedor: invalid_api_key',
  ])('es culpa de quien envía: %s', (reason) => {
    expect(isProviderRejection(failed(reason))).toBe(true);
  });

  it.each([
    'Rechazado por el proveedor: Invalid recipient address',
    'Rechazado por el proveedor: mailbox unavailable',
    'Rechazado por el proveedor: Message considered as spam',
    'Rechazado por el proveedor: recipient domain not valid',
    'Rechazado por el proveedor: something odd happened',
    'Rechazado por el proveedor',
  ])('no se reenvía: %s', (reason) => {
    expect(isProviderRejection(failed(reason))).toBe(false);
  });

  it('nunca un rebote ni una queja, diga lo que diga', () => {
    for (const outcome of ['bounced', 'soft_bounced', 'complained', 'delivered'] as const) {
      expect(isProviderRejection({ outcome, reason: 'domain is not verified' })).toBe(false);
    }
  });
});
