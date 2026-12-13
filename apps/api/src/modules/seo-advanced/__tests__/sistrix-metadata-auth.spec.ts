import { metadataOf } from '../sistrix/sistrix-mcp.gateway';

describe('metadataOf (SISTRIX)', () => {
  it('deja solo client_secret_post para que el client_id vaya en el cuerpo', () => {
    const out = metadataOf({
      authorizationServerUrl: 'https://api.sistrix.com/mcp',
      resource: 'https://api.sistrix.com/mcp',
      metadata: {
        issuer: 'https://api.sistrix.com/mcp',
        token_endpoint: 'https://api.sistrix.com/mcp/token',
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
      },
    });
    expect(
      (out.metadata as unknown as { token_endpoint_auth_methods_supported: string[] })
        .token_endpoint_auth_methods_supported,
    ).toEqual(['client_secret_post']);
  });

  it('sin metadatos no inventa nada', () => {
    expect(
      metadataOf({ authorizationServerUrl: 'https://x', resource: 'https://x', metadata: null }),
    ).toEqual({});
  });
});
