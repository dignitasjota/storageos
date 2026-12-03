import { REDACTED } from '../logging/sanitize';
import { redactSecrets, scrubBreadcrumbData, scrubSentryEvent } from '../logging/sentry-scrub';

describe('scrubSentryEvent', () => {
  it('quita el cuerpo y las cookies y sanea dirección, query y cabeceras', () => {
    const event = scrubSentryEvent({
      request: {
        url: 'https://api.test/v1/public/move-in/sign/abc123?pin=1234',
        query_string: 'pin=1234',
        cookies: { refresh_token: 'x' },
        headers: { authorization: 'Bearer t', 'user-agent': 'UA' },
        data: { iban: 'ES9121000418450200051332', signatureImage: 'data:image/png;base64,AAA' },
      },
    });
    expect(event.request?.data).toBeUndefined();
    expect(event.request?.cookies).toBeUndefined();
    expect(event.request?.url).toBe(
      `https://api.test/v1/public/move-in/sign/${REDACTED}?pin=${REDACTED}`,
    );
    expect(event.request?.query_string).toBe(REDACTED);
    expect(event.request?.headers).toEqual({ authorization: REDACTED, 'user-agent': 'UA' });
    expect(JSON.stringify(event)).not.toContain('ES9121000418450200051332');
  });

  it('tapa campos con nombre de secreto en extra y contexts, sin tocar el resto', () => {
    const event = scrubSentryEvent({
      extra: {
        method: 'PUT',
        body: {
          creditorIban: 'ES91…',
          secretKey: 'sq7Hj',
          password: 'x',
          nested: [{ apiKey: 'k' }],
        },
      },
      contexts: { trace: { span_id: 'abc', trace_id: 'def' }, job: { token: 't' } },
    });
    expect(event.extra).toEqual({
      method: 'PUT',
      body: {
        creditorIban: REDACTED,
        secretKey: REDACTED,
        password: REDACTED,
        nested: [{ apiKey: REDACTED }],
      },
    });
    expect(event.contexts).toEqual({
      trace: { span_id: 'abc', trace_id: 'def' },
      job: { token: REDACTED },
    });
  });

  it('migas: dirección sin secretos y sin query', () => {
    const b = scrubBreadcrumbData({
      data: {
        url: 'https://graph.facebook.com/x?access_token=abc',
        'http.query': 'a=1',
        Ds_Signature: 's',
      },
    });
    expect(b.data).toEqual({
      url: `https://graph.facebook.com/x?access_token=${REDACTED}`,
      'http.query': REDACTED,
      Ds_Signature: REDACTED,
    });
  });

  it('redactSecrets corta a una profundidad fija', () => {
    let deep: Record<string, unknown> = { v: 1 };
    for (let i = 0; i < 10; i++) deep = { a: deep };
    expect(JSON.stringify(redactSecrets(deep))).toContain(REDACTED);
  });
});
