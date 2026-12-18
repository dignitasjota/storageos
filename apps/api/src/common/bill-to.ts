/**
 * A quién se factura un inquilino: sus datos de facturación propios si los
 * tiene («Facturar a otros datos») y, si no, los de contacto. Las consultas
 * piden `BILL_TO_SELECT` y pasan la fila por `billToParty`.
 */
export const BILL_TO_SELECT = {
  customerType: true,
  firstName: true,
  lastName: true,
  companyName: true,
  documentType: true,
  documentNumber: true,
  address: true,
  postalCode: true,
  city: true,
  country: true,
  billToName: true,
  billToTaxId: true,
  billToAddress: true,
  billToPostalCode: true,
  billToCity: true,
  billToCountry: true,
} as const;

export { billToParty, type BillToParty } from '@storageos/shared';
