import { redirectDestination } from '../platform-blog-redirect';

describe('redirectDestination (dirección antigua del blog de TrasterOS)', () => {
  it('redirige a la dirección actual de una entrada publicada', () => {
    expect(
      redirectDestination({
        oldSlug: 'guia-vieja',
        target: { slug: 'guia-nueva', isPublished: true },
      }),
    ).toBe('guia-nueva');
  });

  it('no redirige si la entrada está despublicada (404)', () => {
    expect(
      redirectDestination({
        oldSlug: 'guia-vieja',
        target: { slug: 'guia-nueva', isPublished: false },
      }),
    ).toBeNull();
  });

  it('no redirige si no hay entrada a la que apuntar', () => {
    expect(redirectDestination({ oldSlug: 'guia-vieja', target: null })).toBeNull();
  });

  it('no redirige una dirección a sí misma', () => {
    expect(
      redirectDestination({
        oldSlug: 'guia',
        target: { slug: 'guia', isPublished: true },
      }),
    ).toBeNull();
  });
});
