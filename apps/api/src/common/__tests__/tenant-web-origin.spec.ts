import { tenantBookingUrl } from '../portal-url';
import { tenantPublicUrl, tenantWebOrigin } from '../tenant-web-origin';

const base = {
  slug: 'garcia',
  customDomain: null as string | null,
  customDomainVerifiedAt: null as Date | null,
  subdomainReadyAt: null as Date | null,
};

describe('tenantWebOrigin (vuelta del pago y de la domiciliación)', () => {
  const PLATFORM = 'https://trasteros.pro';

  it('sin origen: la plataforma, el subdominio listo o el dominio propio verificado', () => {
    expect(tenantWebOrigin(PLATFORM, base)).toBe('https://trasteros.pro');
    expect(tenantWebOrigin(PLATFORM, { ...base, subdomainReadyAt: new Date() })).toBe(
      'https://garcia.trasteros.pro',
    );
    expect(
      tenantWebOrigin(PLATFORM, {
        ...base,
        customDomain: 'garcia.es',
        customDomainVerifiedAt: new Date(),
        subdomainReadyAt: new Date(),
      }),
    ).toBe('https://garcia.es');
    // Dominio en pausa (sin verificar): no cuenta.
    expect(tenantWebOrigin(PLATFORM, { ...base, customDomain: 'garcia.es' })).toBe(
      'https://trasteros.pro',
    );
  });

  it('con el comodín activo, el subdominio cuenta como listo sin marcarlo', () => {
    expect(tenantWebOrigin(PLATFORM, { ...base, wildcardSubdomains: true })).toBe(
      'https://garcia.trasteros.pro',
    );
    expect(tenantWebOrigin(PLATFORM, { ...base, wildcardSubdomains: false })).toBe(
      'https://trasteros.pro',
    );
    // El dominio propio verificado sigue mandando.
    expect(
      tenantWebOrigin(PLATFORM, {
        ...base,
        customDomain: 'garcia.es',
        customDomainVerifiedAt: new Date(),
        wildcardSubdomains: true,
      }),
    ).toBe('https://garcia.es');
  });

  it('acepta el origen del navegador solo si es de este negocio', () => {
    const verified = { ...base, customDomain: 'garcia.es', customDomainVerifiedAt: new Date() };
    expect(tenantWebOrigin(PLATFORM, base, 'https://garcia.trasteros.pro')).toBe(
      'https://garcia.trasteros.pro',
    );
    expect(tenantWebOrigin(PLATFORM, base, 'https://trasteros.pro/')).toBe('https://trasteros.pro');
    expect(tenantWebOrigin(PLATFORM, verified, 'https://garcia.es')).toBe('https://garcia.es');
    expect(tenantWebOrigin(PLATFORM, verified, 'https://trasteros.pro')).toBe(
      'https://trasteros.pro',
    );
    // Ajenos: otro negocio, otro dominio, http en el dominio propio, basura.
    expect(tenantWebOrigin(PLATFORM, base, 'https://otro.trasteros.pro')).toBe(
      'https://trasteros.pro',
    );
    expect(tenantWebOrigin(PLATFORM, verified, 'https://evil.example')).toBe('https://garcia.es');
    expect(tenantWebOrigin(PLATFORM, verified, 'http://garcia.es')).toBe('https://garcia.es');
    expect(tenantWebOrigin(PLATFORM, base, 'javascript:alert(1)')).toBe('https://trasteros.pro');
    expect(tenantWebOrigin(PLATFORM, base, 'no es una url')).toBe('https://trasteros.pro');
    expect(tenantWebOrigin(PLATFORM, base, 'https://api.trasteros.pro')).toBe(
      'https://trasteros.pro',
    );
  });

  it('en desarrollo, el subdominio con el puerto y el protocolo de la plataforma', () => {
    expect(tenantWebOrigin('http://localhost:3000', base, 'http://garcia.localhost:3000')).toBe(
      'http://garcia.localhost:3000',
    );
    expect(tenantWebOrigin('http://localhost:3000', base, 'https://garcia.localhost:3000')).toBe(
      'http://localhost:3000',
    );
  });
});

describe('tenantPublicUrl (correos y mensajes que enlazan a la web)', () => {
  const PLATFORM = 'https://trasteros.pro';

  it('la misma dirección que la web: dominio propio, subdominio listo o /s/<slug>', () => {
    expect(tenantPublicUrl(PLATFORM, base, { kind: 'home' })).toBe(
      'https://trasteros.pro/s/garcia',
    );
    expect(
      tenantPublicUrl(PLATFORM, { ...base, subdomainReadyAt: new Date() }, { kind: 'blog' }),
    ).toBe('https://garcia.trasteros.pro/blog');
    // El comodín hace listo cualquier subdominio.
    expect(tenantPublicUrl(PLATFORM, { ...base, wildcardSubdomains: true }, { kind: 'book' })).toBe(
      'https://garcia.trasteros.pro/reservar',
    );
    expect(
      tenantPublicUrl(
        PLATFORM,
        { ...base, customDomain: 'Garcia.es', customDomainVerifiedAt: new Date() },
        { kind: 'legal', doc: 'privacidad' },
      ),
    ).toBe('https://garcia.es/privacidad');
    // `/precios` no existe en la plataforma: la portada.
    expect(tenantPublicUrl(PLATFORM, base, { kind: 'section', section: 'precios' })).toBe(
      'https://trasteros.pro/s/garcia',
    );
  });

  it('la reserva con el local y el tamaño', () => {
    expect(tenantBookingUrl(PLATFORM, base, { facilityId: 'f1', unitTypeId: 't1' })).toBe(
      'https://trasteros.pro/book/garcia?facilityId=f1&unitTypeId=t1',
    );
    expect(
      tenantBookingUrl(
        PLATFORM,
        { ...base, customDomain: 'garcia.es', customDomainVerifiedAt: new Date() },
        { facilityId: 'f1' },
      ),
    ).toBe('https://garcia.es/reservar?facilityId=f1');
  });
});
