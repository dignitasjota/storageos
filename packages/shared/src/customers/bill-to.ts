import { z } from 'zod';

import { isValidSpanishTaxId, normalizeTaxId } from '../accounting/billing-details';

/**
 * «Facturar a otros datos»: el inquilino contrata con sus datos de contacto,
 * pero sus facturas salen a nombre de otros (normalmente su empresa).
 */
export const CustomerBillToSchema = z
  .object({
    /** Razón social o nombre completo. */
    name: z.string().trim().min(2, 'Escribe la razón social o el nombre').max(200),
    taxId: z.string().trim().min(3, 'Escribe el NIF o CIF').max(40),
    address: z.string().trim().max(300).optional().or(z.literal('')),
    postalCode: z.string().trim().max(20).optional().or(z.literal('')),
    city: z.string().trim().max(120).optional().or(z.literal('')),
    country: z.string().trim().length(2).toUpperCase().default('ES'),
  })
  .refine((v) => v.country !== 'ES' || isValidSpanishTaxId(v.taxId), {
    message: 'El NIF o CIF no es válido',
    path: ['taxId'],
  });
export type CustomerBillToInput = z.infer<typeof CustomerBillToSchema>;

/** `PUT /customers/:id/bill-to`: `null` vuelve a facturar con los datos de contacto. */
export const SetCustomerBillToSchema = z.object({ billTo: CustomerBillToSchema.nullable() });
export type SetCustomerBillToInput = z.infer<typeof SetCustomerBillToSchema>;

export interface CustomerBillToDto {
  name: string;
  taxId: string;
  address: string | null;
  postalCode: string | null;
  city: string | null;
  country: string;
}

/** Los campos de la ficha que identifican a quién se factura. */
export interface BillToSource {
  customerType: 'individual' | 'business';
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
  documentType: string | null;
  documentNumber: string | null;
  address: string | null;
  postalCode: string | null;
  city: string | null;
  country: string | null;
  billToName: string | null;
  billToTaxId: string | null;
  billToAddress: string | null;
  billToPostalCode: string | null;
  billToCity: string | null;
  billToCountry: string | null;
}

export type BillToParty = Omit<
  BillToSource,
  | 'billToName'
  | 'billToTaxId'
  | 'billToAddress'
  | 'billToPostalCode'
  | 'billToCity'
  | 'billToCountry'
>;

/**
 * A quién se factura, con la misma forma que la ficha: los datos de
 * facturación propios si los tiene (como una empresa) y, si no, los de
 * contacto. Lo usan el PDF, Veri*Factu, Holded y los datos congelados al emitir.
 */
export function billToParty<T extends BillToSource>(c: T): BillToParty {
  if (c.billToName && c.billToTaxId) {
    const country = (c.billToCountry ?? c.country ?? 'ES').toUpperCase();
    return {
      customerType: 'business',
      firstName: null,
      lastName: null,
      companyName: c.billToName,
      documentType: 'NIF',
      documentNumber: country === 'ES' ? normalizeTaxId(c.billToTaxId) : c.billToTaxId,
      address: c.billToAddress,
      postalCode: c.billToPostalCode,
      city: c.billToCity,
      country,
    };
  }
  return {
    customerType: c.customerType,
    firstName: c.firstName,
    lastName: c.lastName,
    companyName: c.companyName,
    documentType: c.documentType,
    documentNumber: c.documentNumber,
    address: c.address,
    postalCode: c.postalCode,
    city: c.city,
    country: c.country,
  };
}

export function billToDto(
  c: Pick<
    BillToSource,
    | 'billToName'
    | 'billToTaxId'
    | 'billToAddress'
    | 'billToPostalCode'
    | 'billToCity'
    | 'billToCountry'
    | 'country'
  >,
): CustomerBillToDto | null {
  if (!c.billToName || !c.billToTaxId) return null;
  return {
    name: c.billToName,
    taxId: c.billToTaxId,
    address: c.billToAddress ?? null,
    postalCode: c.billToPostalCode ?? null,
    city: c.billToCity ?? null,
    country: (c.billToCountry ?? c.country ?? 'ES').toUpperCase(),
  };
}
