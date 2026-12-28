import { operationDescription, recipientId } from '../verifactu-records.service';

const lines = (...d: string[]) => d.map((description) => ({ description }));

describe('contenido de los registros de Veri*Factu', () => {
  it('la descripción es la de las líneas, en su orden y sin repetir', () => {
    expect(
      operationDescription(
        'F-1',
        lines('Alquiler trastero A-1\n(mayo)', ' ', 'Seguro', 'Seguro', 'Recargo por mora'),
      ),
    ).toBe('Alquiler trastero A-1 (mayo); Seguro; Recargo por mora');
  });

  it('sin texto en las líneas, el número de la factura', () => {
    expect(operationDescription('F-1', lines('', '  '))).toBe('Factura F-1');
    expect(operationDescription('F-1', [])).toBe('Factura F-1');
  });

  it('no pasa de 500 caracteres ni parte un emoji', () => {
    expect(operationDescription('F-1', lines('a'.repeat(500)))).toBe('a'.repeat(500));
    const long = operationDescription('F-1', lines('a'.repeat(498) + '🔒🔒'));
    expect(long).toBe(`${'a'.repeat(498)}…`);
  });

  it('sin documento no hay identificación', () => {
    const base = { documentType: 'DNI', country: 'ES' };
    expect(recipientId(null)).toBeNull();
    expect(recipientId({ ...base, documentNumber: null })).toBeNull();
    expect(recipientId({ ...base, documentNumber: '  ' })).toBeNull();
    expect(recipientId({ ...base, documentNumber: '12345678z' })).toEqual({ taxId: '12345678Z' });
    expect(recipientId({ documentType: 'Pasaporte', documentNumber: 'X1', country: 'gb' })).toEqual(
      { otherId: { country: 'GB', idType: '03', id: 'X1' } },
    );
  });
});
