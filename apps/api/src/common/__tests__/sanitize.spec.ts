import {
  REDACTED,
  sanitizeHeaders,
  sanitizeQuery,
  sanitizeUrl,
  serializeRequestForLog,
  serializeResponseForLog,
} from '../logging/sanitize';

describe('sanitizeUrl', () => {
  it.each([
    [
      '/v1/access/verify?key=dk_abc123&device=HW-1&pin=482913',
      `/v1/access/verify?key=${REDACTED}&device=HW-1&pin=${REDACTED}`,
    ],
    ['/access/verify?qr=tok_xyz', `/access/verify?qr=${REDACTED}`],
    [
      '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=s3cr3t&hub.challenge=42',
      `/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${REDACTED}&hub.challenge=42`,
    ],
    ['/v1/public/move-in/sign/abc.def123', `/v1/public/move-in/sign/${REDACTED}`],
    ['/public/reviews/Zx9_tok', `/public/reviews/${REDACTED}`],
    ['/v1/public/platform-nps/id.sig', `/v1/public/platform-nps/${REDACTED}`],
    ['/v1/public/unsubscribe/u.abc.sig', `/v1/public/unsubscribe/${REDACTED}`],
    ['/nps/id.sig', `/nps/${REDACTED}`],
    ['/v1/invitations/token/inv.secret/accept', `/v1/invitations/token/${REDACTED}/accept`],
    // Peticiones salientes que acaban en las migas de Sentry.
    [
      'https://graph.facebook.com/v25.0/me?fields=id&access_token=EAAB',
      `https://graph.facebook.com/v25.0/me?fields=id&access_token=${REDACTED}`,
    ],
    [
      'https://oauth2.googleapis.com/token?client_secret=x&refresh_token=y',
      `https://oauth2.googleapis.com/token?client_secret=${REDACTED}&refresh_token=${REDACTED}`,
    ],
    [
      'https://api.sistrix.com/domain.kwcount.seo?api_key=abc123&domain=x.es&format=json',
      `https://api.sistrix.com/domain.kwcount.seo?api_key=${REDACTED}&domain=x.es&format=json`,
    ],
    ['/sign/abc.def123/l/en', `/sign/${REDACTED}/l/en`],
    ['/v1/customers?search=ana&cursor=abc', '/v1/customers?search=ana&cursor=abc'],
    ['/health', '/health'],
    // Lo que es público en la web se sigue leyendo en los registros.
    ['/public/landing/mi-negocio/centro', '/public/landing/mi-negocio/centro'],
    ['/v1/public/move-in/book/demo/quote', '/v1/public/move-in/book/demo/quote'],
    ['/v1/public/waitlist/demo/options', '/v1/public/waitlist/demo/options'],
    ['/v1/public/verifactu/declaration/pdf', '/v1/public/verifactu/declaration/pdf'],
    ['/v1/public/invoices/abc.def/pdf', `/v1/public/invoices/${REDACTED}/pdf`],
    ['/sign/annex/abc.def', `/sign/annex/${REDACTED}`],
  ])('%s', (input, expected) => {
    expect(sanitizeUrl(input)).toBe(expected);
  });

  it('respeta undefined', () => {
    expect(sanitizeUrl(undefined)).toBeUndefined();
  });
});

describe('sanitizeQuery / sanitizeHeaders', () => {
  it('enmascara solo las claves sensibles', () => {
    expect(sanitizeQuery({ key: 'x', PIN: '1234', device: 'd1' })).toEqual({
      key: REDACTED,
      PIN: REDACTED,
      device: 'd1',
    });
    expect(
      sanitizeHeaders({ 'x-device-key': 'k', 'X-Camera-Token': 't', 'user-agent': 'ua' }),
    ).toEqual({ 'x-device-key': REDACTED, 'X-Camera-Token': REDACTED, 'user-agent': 'ua' });
    expect(sanitizeHeaders({ 'x-internal-token': 'secreto' })).toEqual({
      'x-internal-token': REDACTED,
    });
  });
});

describe('serializeRequestForLog', () => {
  it('sanea url/query/cabeceras y descarta params (la ruta troceada)', () => {
    const out = serializeRequestForLog({
      id: 1,
      method: 'GET',
      url: '/v1/access/verify?key=dk&pin=1111',
      query: { key: 'dk', pin: '1111' },
      params: { path: ['v1', 'access', 'verify'] },
      headers: { 'x-device-key': 'dk', host: 'api' },
    });
    expect(out).toEqual({
      id: 1,
      method: 'GET',
      url: `/v1/access/verify?key=${REDACTED}&pin=${REDACTED}`,
      query: { key: REDACTED, pin: REDACTED },
      headers: { 'x-device-key': REDACTED, host: 'api' },
    });
  });
});

describe('secretos de Telegram', () => {
  it('tapa el token del bot en la dirección de las llamadas salientes', () => {
    const url = sanitizeUrl('https://api.telegram.org/bot123456789:AAbb-cc_dd/sendMessage');
    expect(url).toBe(`https://api.telegram.org/bot${REDACTED}/sendMessage`);
  });

  it('tapa el secreto del webhook', () => {
    expect(sanitizeHeaders({ 'x-telegram-bot-api-secret-token': 's3cr3t' })).toEqual({
      'x-telegram-bot-api-secret-token': REDACTED,
    });
  });
});

describe('cabeceras con direcciones', () => {
  it('tapa el token del referer y de Location', () => {
    expect(sanitizeHeaders({ referer: 'https://x.test/sepa-mandate/abc.def' })).toEqual({
      referer: `https://x.test/sepa-mandate/${REDACTED}`,
    });
    expect(
      serializeResponseForLog({
        statusCode: 302,
        headers: { location: 'https://files.test/f.pdf?X-Amz-Signature=abc' },
      }),
    ).toEqual({
      statusCode: 302,
      headers: { location: `https://files.test/f.pdf?X-Amz-Signature=${REDACTED}` },
    });
  });
});
