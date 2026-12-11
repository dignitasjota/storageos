import type { PrismaAdminService } from '../modules/database/prisma-admin.service';

/**
 * Al anonimizar un negocio, sus emails tampoco se quedan en los eventos de
 * seguridad ni en los bloqueos (dos tablas globales, sin `tenant_id`). Un email
 * que también está en otro negocio o es de un super admin se conserva: no es
 * solo de este. Se llama ANTES de anonimizar las direcciones.
 */
export async function eraseSecurityTracesOfTenant(
  admin: PrismaAdminService,
  tenant: { id: string; slug: string },
): Promise<void> {
  const [users, customers] = await Promise.all([
    admin.user.findMany({ where: { tenantId: tenant.id }, select: { email: true } }),
    admin.customer.findMany({
      where: { tenantId: tenant.id, email: { not: null } },
      select: { email: true },
    }),
  ]);
  const own = [
    ...new Set([...users, ...customers].map((r) => (r.email ?? '').toLowerCase()).filter(Boolean)),
  ];
  let exclusive: string[] = [];
  if (own.length > 0) {
    // Comparación sin mayúsculas en SQL con `lower()`: sin comodines.
    const shared = await admin.$queryRaw<Array<{ email: string }>>`
      SELECT lower(email) AS email FROM users
        WHERE tenant_id <> ${tenant.id}::uuid AND lower(email) = ANY(${own})
      UNION
      SELECT lower(email) FROM customers
        WHERE tenant_id <> ${tenant.id}::uuid AND lower(email) = ANY(${own})
      UNION
      SELECT lower(email) FROM super_admins WHERE lower(email) = ANY(${own})`;
    const kept = new Set(shared.map((s) => s.email));
    exclusive = own.filter((email) => !kept.has(email));
  }
  await admin.securityEvent.deleteMany({
    where: {
      OR: [{ tenantSlugAttempted: tenant.slug }, { emailAttempted: { in: exclusive } }],
    },
  });
  await admin.securityBlock.deleteMany({ where: { kind: 'email', value: { in: exclusive } } });
  await admin.securityBlockHistory.deleteMany({
    where: { kind: 'email', value: { in: exclusive } },
  });
}
