import { describe, expect, it } from 'vitest';

import { billToParty, CustomerBillToSchema } from './bill-to';

const person = {
  customerType: 'individual' as const,
  firstName: 'Ana',
  lastName: 'Ruiz',
  companyName: null,
  documentType: 'DNI',
  documentNumber: '12345678Z',
  address: 'C/ Mayor 1',
  postalCode: '46001',
  city: 'Valencia',
  country: 'ES',
  billToName: null,
  billToTaxId: null,
  billToAddress: null,
  billToPostalCode: null,
  billToCity: null,
  billToCountry: null,
};

describe('billToParty', () => {
  it('sin datos propios, factura con los de contacto', () => {
    expect(billToParty(person)).toMatchObject({ firstName: 'Ana', documentNumber: '12345678Z' });
  });

  it('con datos propios, factura a la empresa', () => {
    const party = billToParty({
      ...person,
      billToName: 'Ruiz Reformas SL',
      billToTaxId: 'b-12345674',
      billToAddress: 'Polígono 3',
      billToCity: 'Paterna',
    });
    expect(party).toMatchObject({
      customerType: 'business',
      companyName: 'Ruiz Reformas SL',
      documentNumber: 'B12345674',
      address: 'Polígono 3',
      city: 'Paterna',
      postalCode: null,
      country: 'ES',
    });
  });
});

describe('CustomerBillToSchema', () => {
  it('exige un NIF válido en España y lo admite libre fuera', () => {
    expect(CustomerBillToSchema.safeParse({ name: 'X SL', taxId: 'B12345678' }).success).toBe(
      false,
    );
    expect(
      CustomerBillToSchema.safeParse({ name: 'X GmbH', taxId: 'DE123', country: 'de' }).success,
    ).toBe(true);
  });
});
