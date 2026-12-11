import { maskIdentity, type IdentityData } from '../mask-identity';

const TENANT = '11111111-1111-4111-8111-111111111111';
const data: IdentityData = {
  tenantId: TENANT,
  hidden: new Set(['PAA123456', 'B12345674']),
  visible: new Set(['B05691886', '00000000T']),
};
const mask = (value: unknown) => maskIdentity(value, data);

describe('documentos de identidad ocultos al rol soporte', () => {
  it('enmascara los documentos guardados, escritos de cualquier forma', () => {
    expect(mask('PAA123456')).toBe('***3456');
    expect(mask('Pasaporte paa-123456, de Ana')).toBe('Pasaporte ***3456, de Ana');
    expect(mask('Nombre;B12345674;100,00')).toBe('Nombre;***5674;100,00');
    expect(mask('<NIF>ESB12345674</NIF>')).toBe('<NIF>***5674</NIF>');
  });

  it('oculta cualquier DNI o NIE válido aunque ya no esté en ninguna ficha', () => {
    expect(mask('DNI 12345678Z · Calle Mayor')).toBe('DNI ***678Z · Calle Mayor');
    expect(mask('NIE X-1234567-L')).toBe('NIE ***67-L');
    expect(mask('12.345.678 Z')).toBe('***78 Z');
  });

  it('no toca el NIF del negocio ni lo que no es un documento', () => {
    for (const text of [
      'NIF B05691886',
      'NIF 00000000T',
      'Factura FA/2026/00012 de 12345678 céntimos',
      '2026-12-11T10:00:00.000Z',
      '12345678-1234-4123-8123-123456789012',
    ]) {
      expect(mask(text)).toBe(text);
    }
  });

  it('recorre objetos y listas sin tocar fechas', () => {
    const at = new Date();
    expect(mask({ items: [{ documentNumber: 'PAA123456', at, n: 3 }] })).toEqual({
      items: [{ documentNumber: '***3456', at, n: 3 }],
    });
  });

  it('quita los enlaces a ficheros que identifican a un inquilino', () => {
    const url = (key: string) => `https://files.example/uploads/${TENANT}/${key}?X-Amz-Signature=a`;
    const id = '22222222-2222-4222-8222-222222222222';
    for (const key of [
      `customers/${id}/dni.jpg`,
      `collections/${id}/requirement/a.pdf`,
      `chat/${id}/foto.jpg`,
      `contracts/${id}-${id}.pdf`,
      `contracts/${id}/annexes/${id}.pdf`,
    ]) {
      expect(mask(url(key))).toBe('');
    }
    expect(mask(url(`contracts/${id}/checkin/a.jpg`))).toBe(url(`contracts/${id}/checkin/a.jpg`));
    expect(mask('https://api.example/v1/public/invoices/abcdefghij0123456789/pdf')).toBe(
      'https://api.example/v1/public/invoices/enlace/pdf',
    );
  });
});
