import { Prisma } from '@storageos/database';

/**
 * Datos personales de un tenant anonimizado que quedaban en el registro del
 * super admin (emails de usuarios, nombres, motivos escritos a mano). La entrada
 * se conserva —qué se hizo, quién y cuándo— sin esos textos.
 */
const PERSONAL_KEY =
  /^(from|to|reason|note|notes|message|subject|body|content|title|label|targetLabel|name|iban|domain|customDomain|owners?|recipients?|address)$|email|phone|taxId|fullName|firstName|lastName|companyName|contactName|tenantName|tenantAddress|legalName/i;
const REDACTED = '(anonimizado)';

/** Los números, las fechas y los sí/no se quedan; los textos personales, no. */
export function redactPersonalData(value: unknown, personal = false): unknown {
  if (typeof value === 'string') return personal || value.includes('@') ? REDACTED : value;
  if (Array.isArray(value)) return value.map((v) => redactPersonalData(v, personal));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        redactPersonalData(v, personal || PERSONAL_KEY.test(k)),
      ]),
    );
  }
  return value;
}

export async function anonymizeSuperAdminAuditTx(
  tx: Prisma.TransactionClient,
  tenantId: string,
): Promise<void> {
  // También las de su lead del panel admin, que no llevan el tenant.
  const lead = await tx.platformLead.findUnique({ where: { tenantId }, select: { id: true } });
  const ids = lead ? [tenantId, lead.id] : [tenantId];
  const rows = await tx.superAdminAuditLog.findMany({
    where: { OR: [{ targetTenantId: tenantId }, { targetId: { in: ids } }] },
    select: { id: true, changes: true },
  });
  for (const row of rows) {
    if (row.changes === null) continue;
    const clean = redactPersonalData(row.changes);
    if (JSON.stringify(clean) === JSON.stringify(row.changes)) continue;
    await tx.superAdminAuditLog.update({
      where: { id: row.id },
      data: { changes: clean as Prisma.InputJsonValue },
    });
  }
}
