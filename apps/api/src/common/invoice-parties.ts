import { BILL_TO_SELECT, billToParty, type BillToParty } from './bill-to';

import type { Prisma } from '@storageos/database';

/**
 * Emisor y cliente de una factura. Al emitirse se congelan en la propia factura
 * (`issuer_snapshot`, `recipient_snapshot` y `customer_*_snapshot`): el PDF, los
 * libros y las exportaciones no cambian aunque después se editen las fichas. Para
 * cambiar una factura emitida está la rectificativa.
 */

/** Quien emite: el negocio o, en el plan Administrador, el propietario. */
export interface InvoiceIssuerData {
  name: string;
  /** Razón social si difiere del nombre comercial. */
  legalName: string | null;
  taxId: string | null;
  country: string;
  billingEmail: string | null;
  address: string;
  managedBy: string | null;
}

export type InvoiceRecipientData = BillToParty;

/** Una línea «calle, CP ciudad», sin lo que falte. */
function oneLine(street: string | null, postalCode: string | null, city: string | null): string {
  return [street, [postalCode, city].filter(Boolean).join(' ')].filter(Boolean).join(', ');
}

/** El emisor con los datos actuales (borradores y el momento de emitir). */
export async function loadIssuer(
  tx: Prisma.TransactionClient,
  tenantId: string,
  ownerId: string | null,
): Promise<InvoiceIssuerData> {
  const tenant = await tx.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: {
      name: true,
      taxId: true,
      country: true,
      billingEmail: true,
      billingLegalName: true,
      billingAddress: true,
      billingPostalCode: true,
      billingCity: true,
    },
  });
  const owner = ownerId
    ? await tx.owner.findUnique({
        where: { id: ownerId },
        select: {
          legalName: true,
          taxId: true,
          email: true,
          address: true,
          postalCode: true,
          city: true,
        },
      })
    : null;
  if (owner) {
    return {
      name: owner.legalName,
      legalName: null,
      taxId: owner.taxId,
      country: tenant.country,
      billingEmail: owner.email,
      address: oneLine(owner.address, owner.postalCode, owner.city),
      managedBy: tenant.name,
    };
  }
  // Nombre comercial arriba; en «Emisor», la razón social y el domicilio fiscal
  // (obligatorios en la factura, RD 1619/2012 art. 6).
  return {
    name: tenant.name,
    legalName: tenant.billingLegalName,
    taxId: tenant.taxId,
    country: tenant.country,
    billingEmail: tenant.billingEmail,
    address: oneLine(tenant.billingAddress, tenant.billingPostalCode, tenant.billingCity),
    managedBy: null,
  };
}

/**
 * Lo que se guarda en la factura al emitirla. `recipient_snapshot` no lleva el
 * email: no es un dato fiscal y así no sobrevive a un borrado de datos.
 */
export async function frozenParties(
  tx: Prisma.TransactionClient,
  args: { tenantId: string; ownerId: string | null; customerId: string | null },
): Promise<{
  issuerSnapshot: Prisma.InputJsonObject;
  recipientSnapshot?: Prisma.InputJsonObject;
  customerNameSnapshot?: string;
  customerTaxIdSnapshot?: string | null;
  customerAddressSnapshot?: string | null;
}> {
  const issuer = await loadIssuer(tx, args.tenantId, args.ownerId);
  const issuerSnapshot = { ...issuer };
  const row = args.customerId
    ? await tx.customer.findUnique({ where: { id: args.customerId }, select: BILL_TO_SELECT })
    : null;
  if (!row) return { issuerSnapshot };
  // Con «Facturar a otros datos», la factura queda a nombre de esos datos.
  return { issuerSnapshot, ...recipientColumns(billToParty(row)) };
}

/** Las columnas de la factura con los datos congelados del cliente. */
function recipientColumns(c: InvoiceRecipientData) {
  const name =
    c.customerType === 'business'
      ? (c.companyName ?? 'Empresa')
      : [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Cliente';
  const address = oneLine(c.address?.trim() ?? null, c.postalCode, c.city).trim();
  return {
    recipientSnapshot: { ...c },
    customerNameSnapshot: name,
    customerTaxIdSnapshot: c.documentNumber ?? null,
    customerAddressSnapshot: address || null,
  };
}

const ANONYMIZED = '*** ANONIMIZADO ***';

/**
 * El cliente que lleva la subsanación de un registro de Veri*Factu: el de su
 * ficha, ya corregida. La factura guarda esos mismos datos, para que el PDF y
 * los libros digan lo mismo que el registro. Si al cliente se le anonimizó, su
 * ficha ya no sirve: valen los congelados, que no se tocan.
 */
export async function refreezeRecipient(
  tx: Prisma.TransactionClient,
  invoiceId: string,
): Promise<{ recipient: InvoiceRecipientData | null; changed: boolean }> {
  const invoice = await tx.invoice.findUniqueOrThrow({
    where: { id: invoiceId },
    select: {
      customer: { select: BILL_TO_SELECT },
      recipientSnapshot: true,
      customerNameSnapshot: true,
      customerTaxIdSnapshot: true,
      customerAddressSnapshot: true,
    },
  });
  const row = invoice.customer;
  if (!row) return { recipient: null, changed: false };
  const current = billToParty(row);
  const frozen = frozenRecipient(invoice, current);
  if (row.firstName === ANONYMIZED || row.companyName === ANONYMIZED) {
    return { recipient: frozen ?? current, changed: false };
  }
  const next = recipientColumns(current);
  const keys = Object.keys(current) as (keyof InvoiceRecipientData)[];
  const changed =
    !frozen ||
    next.customerNameSnapshot !== invoice.customerNameSnapshot ||
    next.customerTaxIdSnapshot !== invoice.customerTaxIdSnapshot ||
    next.customerAddressSnapshot !== invoice.customerAddressSnapshot ||
    (invoice.recipientSnapshot !== null &&
      keys.some((k) => (frozen[k] ?? null) !== (current[k] ?? null)));
  if (changed) await tx.invoice.update({ where: { id: invoiceId }, data: next });
  return { recipient: current, changed };
}

/** El emisor congelado, o null si la factura no lo tiene (borradores). */
export function frozenIssuer(value: unknown): InvoiceIssuerData | null {
  return value && typeof value === 'object' ? (value as InvoiceIssuerData) : null;
}

/**
 * El cliente congelado. Las facturas anteriores a `recipient_snapshot` tienen
 * el nombre, el NIF y el domicilio (en una línea) en `customer_*_snapshot`; el
 * país y el tipo de documento salen de la ficha.
 */
export function frozenRecipient(
  invoice: {
    recipientSnapshot: unknown;
    customerNameSnapshot: string | null;
    customerTaxIdSnapshot: string | null;
    customerAddressSnapshot: string | null;
  },
  current: InvoiceRecipientData,
): InvoiceRecipientData | null {
  if (invoice.recipientSnapshot && typeof invoice.recipientSnapshot === 'object') {
    return invoice.recipientSnapshot as InvoiceRecipientData;
  }
  if (invoice.customerNameSnapshot === null) return null;
  return {
    customerType: 'business',
    firstName: null,
    lastName: null,
    companyName: invoice.customerNameSnapshot,
    documentType:
      invoice.customerTaxIdSnapshot === current.documentNumber ? current.documentType : null,
    documentNumber: invoice.customerTaxIdSnapshot,
    address: invoice.customerAddressSnapshot,
    postalCode: null,
    city: null,
    country: current.country,
  };
}
