import { BadRequestException } from '@nestjs/common';
import { missingFiscalData } from '@storageos/shared';

import type { PrismaAdminService } from '../database/prisma-admin.service';

/** Lo que le falta a un tenant para que su factura de suscripción salga completa. */
export async function tenantFiscalDataMissing(
  admin: PrismaAdminService,
  tenantId: string,
): Promise<string[]> {
  const t = await admin.tenant.findUnique({
    where: { id: tenantId },
    select: {
      billingLegalName: true,
      taxId: true,
      billingAddress: true,
      billingCity: true,
      billingPostalCode: true,
      country: true,
    },
  });
  if (!t) return [];
  return missingFiscalData({
    name: t.billingLegalName,
    taxId: t.taxId,
    address: t.billingAddress,
    city: t.billingCity,
    postalCode: t.billingPostalCode,
    country: t.country,
  });
}

/**
 * Antes del primer pago de la suscripción (Stripe Checkout, tarjeta o Bizum
 * con Redsys y la orden de domiciliación SEPA) el tenant tiene que tener
 * razón social, NIF válido y domicilio: si no, su factura saldría sin ellos.
 * Los e2e que prueban otra cosa lo saltan con `E2E_SKIP_READINESS`.
 */
export async function assertTenantFiscalData(
  admin: PrismaAdminService,
  tenantId: string,
): Promise<void> {
  if (process.env.NODE_ENV === 'test' && process.env.E2E_SKIP_READINESS === 'true') return;
  const missing = await tenantFiscalDataMissing(admin, tenantId);
  if (missing.length > 0) {
    throw new BadRequestException({
      code: 'billing_details_required',
      message: `Antes de pagar, completa los datos de facturación: ${missing.join(', ')}.`,
      details: { missing },
    });
  }
}
