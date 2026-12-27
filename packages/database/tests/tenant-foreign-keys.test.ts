import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createPrismaClient } from '../src/prisma-client';

/**
 * Claves ajenas compuestas `(tenant_id, x_id)`: ni con el cliente
 * administrador puede una fila apuntar a un registro de otro tenant.
 */

const admin = createPrismaClient();
const SLUGS = ['tenant-fk-a', 'tenant-fk-b'];

interface Fixture {
  tenantId: string;
  facilityId: string;
  unitId: string;
  customerId: string;
  contractId: string;
  invoiceId: string;
  paymentId: string;
  credentialId: string;
  deviceId: string;
  cameraId: string;
}

let a: Fixture;
let b: Fixture;

async function createFixture(slug: string): Promise<Fixture> {
  const tenant = await admin.tenant.create({ data: { name: slug, slug } });
  const tenantId = tenant.id;
  const facility = await admin.facility.create({ data: { tenantId, name: 'Local' } });
  const unitType = await admin.unitType.create({
    data: { tenantId, name: 'Pequeño', defaultPriceMonthly: 10 },
  });
  const floor = await admin.facilityFloor.create({
    data: { facilityId: facility.id, name: 'Baja' },
  });
  const unit = await admin.unit.create({
    data: {
      tenantId,
      facilityId: facility.id,
      floorId: floor.id,
      unitTypeId: unitType.id,
      code: slug,
      widthM: 1,
      depthM: 1,
      heightM: 2,
      basePriceMonthly: 10,
    },
  });
  const customer = await admin.customer.create({ data: { tenantId, firstName: 'Ana' } });
  const contract = await admin.contract.create({
    data: {
      tenantId,
      contractNumber: 'C-1',
      customerId: customer.id,
      unitId: unit.id,
      startDate: new Date('2027-01-01'),
      priceMonthly: 10,
    },
  });
  const series = await admin.invoiceSeries.create({
    data: { tenantId, name: 'General', code: 'A', prefix: 'FA' },
  });
  const invoice = await admin.invoice.create({
    data: {
      tenantId,
      seriesId: series.id,
      sequenceNumber: 0,
      invoiceNumber: 'DRAFT-1',
      customerId: customer.id,
      contractId: contract.id,
    },
  });
  const payment = await admin.payment.create({
    data: {
      tenantId,
      invoiceId: invoice.id,
      customerId: customer.id,
      amount: 1,
      methodType: 'cash',
    },
  });
  const credential = await admin.accessCredential.create({
    data: { tenantId, customerId: customer.id, method: 'pin', secretHash: 'x' },
  });
  const device = await admin.accessDevice.create({
    data: {
      tenantId,
      facilityId: facility.id,
      name: 'Puerta',
      type: 'door',
      hardwareId: `${slug}-d`,
      apiKeyHash: 'x',
    },
  });
  const camera = await admin.cameraDevice.create({
    data: {
      tenantId,
      facilityId: facility.id,
      name: 'Cámara',
      ingestTokenHash: `${slug}-token`,
      ingestTokenPreview: 'x',
    },
  });
  return {
    tenantId,
    facilityId: facility.id,
    unitId: unit.id,
    customerId: customer.id,
    contractId: contract.id,
    invoiceId: invoice.id,
    paymentId: payment.id,
    credentialId: credential.id,
    deviceId: device.id,
    cameraId: camera.id,
  };
}

async function cleanup(): Promise<void> {
  const where = { tenant: { slug: { in: SLUGS } } };
  await admin.payment.deleteMany({ where });
  await admin.invoice.deleteMany({ where });
  await admin.contract.deleteMany({ where });
  await admin.accessCredential.deleteMany({ where });
  await admin.accessDevice.deleteMany({ where });
  await admin.cameraDevice.deleteMany({ where });
  await admin.unit.deleteMany({ where });
  await admin.facilityFloor.deleteMany({ where: { facility: where } });
  await admin.facility.deleteMany({ where });
  await admin.unitType.deleteMany({ where });
  await admin.customer.deleteMany({ where });
  await admin.invoiceSeries.deleteMany({ where });
  await admin.tenant.deleteMany({ where: { slug: { in: SLUGS } } });
}

beforeAll(async () => {
  await cleanup();
  a = await createFixture(SLUGS[0]!);
  b = await createFixture(SLUGS[1]!);
});

afterAll(async () => {
  await cleanup();
  await admin.$disconnect();
});

describe('claves ajenas con tenant', () => {
  const cases: [string, string, () => string, () => string][] = [
    ['contracts', 'unit_id', () => a.contractId, () => b.unitId],
    ['contracts', 'customer_id', () => a.contractId, () => b.customerId],
    ['invoices', 'customer_id', () => a.invoiceId, () => b.customerId],
    ['invoices', 'contract_id', () => a.invoiceId, () => b.contractId],
    ['payments', 'invoice_id', () => a.paymentId, () => b.invoiceId],
    ['access_credentials', 'customer_id', () => a.credentialId, () => b.customerId],
    ['access_devices', 'facility_id', () => a.deviceId, () => b.facilityId],
    ['camera_devices', 'facility_id', () => a.cameraId, () => b.facilityId],
    ['units', 'facility_id', () => a.unitId, () => b.facilityId],
  ];

  it.each(cases)('%s.%s no admite un registro de otro tenant', async (table, column, id, other) => {
    await expect(
      admin.$executeRawUnsafe(
        `UPDATE ${table} SET ${column} = $1::uuid WHERE id = $2::uuid`,
        other(),
        id(),
      ),
    ).rejects.toThrow(`${table}_${column}_tenant_fkey`);
  });

  it('todas existen, validadas y sin incumplimientos', async () => {
    const rows = await admin.$queryRaw<{ status: string; mismatched: bigint }[]>`
      SELECT status, mismatched FROM tenant_fk_check()
    `;
    expect(rows).toHaveLength(cases.length);
    for (const row of rows) expect(row).toEqual({ status: 'validada', mismatched: 0n });
  });

  it('una fila incoherente anterior deja la clave sin validar sin fallar', async () => {
    const rollback = new Error('rollback');
    await expect(
      admin.$transaction(async (tx) => {
        const name = 'camera_devices_facility_id_tenant_fkey';
        await tx.$executeRawUnsafe(`ALTER TABLE camera_devices DROP CONSTRAINT ${name}`);
        await tx.$executeRawUnsafe(
          'UPDATE camera_devices SET facility_id = $1::uuid WHERE id = $2::uuid',
          b.facilityId,
          a.cameraId,
        );
        await tx.$executeRawUnsafe('SELECT tenant_fk_add()::text');
        await tx.$executeRawUnsafe('SELECT tenant_fk_validate()::text');
        const [row] = await tx.$queryRawUnsafe<
          { status: string; mismatched: bigint; sample_ids: string }[]
        >(
          `SELECT status, mismatched, sample_ids FROM tenant_fk_check() WHERE constraint_name = '${name}'`,
        );
        expect(row).toEqual({ status: 'sin validar', mismatched: 1n, sample_ids: a.cameraId });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it('borrar el padre vacía la referencia sin tocar tenant_id', async () => {
    await admin.invoice.delete({ where: { id: a.invoiceId } });
    const payment = await admin.payment.findUniqueOrThrow({ where: { id: a.paymentId } });
    expect(payment).toMatchObject({ invoiceId: null, tenantId: a.tenantId });

    await admin.invoice.update({ where: { id: b.invoiceId }, data: { customerId: null } });
    await admin.contract.delete({ where: { id: b.contractId } });
    const invoice = await admin.invoice.findUniqueOrThrow({ where: { id: b.invoiceId } });
    expect(invoice).toMatchObject({ contractId: null, tenantId: b.tenantId });
  });
});
