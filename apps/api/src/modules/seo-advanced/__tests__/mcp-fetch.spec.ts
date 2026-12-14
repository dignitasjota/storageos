import { codeExchangeWithRedirectUriFallback } from '../sistrix/mcp-fetch';

describe('Canje del código con SISTRIX: `redirect_uri` con reintento sin él', () => {
  const CALLBACK = 'https://api.trasteros.pro/v1/admin/seo/sistrix/callback';

  /** `responses` se devuelven en orden; la última se repite. */
  const capture = (...responses: { status: number; body: string }[]) => {
    const calls: { url: string; body: string }[] = [];
    const inner = jest.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), body: init?.body ? String(init.body) : '' });
      const r = responses[Math.min(calls.length - 1, responses.length - 1)] ?? {
        status: 200,
        body: '{}',
      };
      return new Response(r.body, { status: r.status });
    });
    return { calls, fetchFn: codeExchangeWithRedirectUriFallback(inner) };
  };

  const exchange = () =>
    new URLSearchParams({
      grant_type: 'authorization_code',
      code: 'abc',
      code_verifier: 'v',
      redirect_uri: CALLBACK,
      resource: 'https://api.sistrix.com/mcp',
    });

  it('envía `redirect_uri` y, si SISTRIX lo acepta, no repite', async () => {
    const { calls, fetchFn } = capture({ status: 200, body: '{"access_token":"t"}' });
    const res = await fetchFn('https://api.sistrix.com/mcp/token', {
      method: 'POST',
      body: exchange(),
    });
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const sent = new URLSearchParams(calls[0]!.body);
    expect(sent.get('redirect_uri')).toBe(CALLBACK);
    expect(sent.get('code')).toBe('abc');
  });

  it('si SISTRIX se queja de `redirect_uri`, repite una vez sin él', async () => {
    const { calls, fetchFn } = capture(
      {
        status: 400,
        body: '{"error":"invalid_grant","error_description":"redirect_uri did not match"}',
      },
      { status: 200, body: '{"access_token":"t"}' },
    );
    const res = await fetchFn('https://api.sistrix.com/mcp/token', {
      method: 'POST',
      body: exchange(),
    });
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(new URLSearchParams(calls[0]!.body).has('redirect_uri')).toBe(true);
    const retry = new URLSearchParams(calls[1]!.body);
    expect(retry.has('redirect_uri')).toBe(false);
    expect(retry.get('code')).toBe('abc');
    expect(retry.get('resource')).toBe('https://api.sistrix.com/mcp');
  });

  it('con otro error no repite y devuelve el error tal cual', async () => {
    const { calls, fetchFn } = capture({
      status: 400,
      body: '{"error":"invalid_grant","error_description":"code expired"}',
    });
    const res = await fetchFn('https://x/token', { method: 'POST', body: exchange() });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('code expired');
    expect(calls).toHaveLength(1);
  });

  it('también si el cuerpo va como texto', async () => {
    const { calls, fetchFn } = capture(
      { status: 400, body: 'redirect_url mismatch' },
      { status: 200, body: '{}' },
    );
    await fetchFn('https://x/token', {
      method: 'POST',
      body: 'grant_type=authorization_code&code=a&redirect_uri=https%3A%2F%2Fapi%2Fcb',
    });
    expect(calls).toHaveLength(2);
    expect(new URLSearchParams(calls[1]!.body).has('redirect_uri')).toBe(false);
  });

  it('la renovación, el registro y el resto pasan sin tocar', async () => {
    const { calls, fetchFn } = capture({ status: 400, body: 'redirect_uri did not match' });
    const refresh = 'grant_type=refresh_token&refresh_token=r&redirect_uri=x';
    await fetchFn('https://x/token', { method: 'POST', body: refresh });
    await fetchFn('https://x/register', { method: 'POST', body: '{"redirect_uris":["x"]}' });
    await fetchFn('https://x/.well-known/oauth-authorization-server');
    expect(calls[0]!.body).toBe(refresh);
    expect(calls[1]!.body).toBe('{"redirect_uris":["x"]}');
    expect(calls).toHaveLength(3);
  });
});
