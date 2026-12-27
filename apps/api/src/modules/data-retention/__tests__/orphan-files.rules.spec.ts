import { orphanFolderOf, referenceToken } from '../orphan-files.rules';

const T = '00000000-0000-4000-8000-000000000001';
const X = '00000000-0000-4000-8000-000000000002';

describe('limpieza de huérfanos: carpetas y nombres', () => {
  it('solo revisa carpetas de subidas', () => {
    for (const [bucket, key] of [
      ['uploads', `${T}/customers/${X}/${X}.pdf`],
      ['uploads', `${T}/contracts/${X}/checkin/${X}.jpg`],
      ['public', `${T}/logo/${X}.png`],
      ['public', `${T}/${X}/images/${X}.jpg`],
      ['plans', `${T}/${X}/floors/${X}-${X}.png`],
    ] as const) {
      expect([key, orphanFolderOf(bucket, key)?.tenantId]).toEqual([key, T]);
    }
  });

  it('deja fuera lo que genera el servidor y lo que tiene su propia limpieza', () => {
    for (const [bucket, key] of [
      ['uploads', `${T}/contracts/${X}-${X}.pdf`],
      ['uploads', `${T}/contracts/${X}/annexes/${X}.pdf`],
      ['uploads', `${T}/invoices/${X}.pdf`],
      ['uploads', `${T}/cameras/${X}/${X}.jpg`],
      ['uploads', `${T}/expenses/${X}.pdf`],
      ['uploads', `${T}/chat/${X}/${X}.jpg`],
      ['uploads', `releases/1.0.0/arm64`],
      ['public', `platform/blog/images/a/b.jpg`],
    ] as const) {
      expect([key, orphanFolderOf(bucket, key)]).toEqual([key, null]);
    }
  });

  it('busca por el nombre, con su carpeta si el nombre no identifica', () => {
    expect(referenceToken(`${T}/logo/${X}.png`)).toBe(`${X}.png`);
    expect(referenceToken(`${T}/blog/images/a1b2c3d4/trastero.jpg`)).toBe('a1b2c3d4/trastero.jpg');
    expect(referenceToken(`platform/sales-materials/${X}/dossier`)).toBe(`${X}/dossier`);
  });
});
