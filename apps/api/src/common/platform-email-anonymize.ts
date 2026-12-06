import { Prisma } from '@storageos/database';

import type { PrismaAdminService } from '../modules/database/prisma-admin.service';

const ANON = '*** ANONIMIZADO ***';

type AdminClient = PrismaAdminService | Prisma.TransactionClient;

/**
 * Vacía correos del historial de la plataforma (`platform_email_logs`):
 * dirección, asunto (lleva nombres: «Nuevo contacto desde tu web: Pepe…»),
 * cuerpos, remitente, respuesta y cabeceras. La fila se conserva para las
 * cifras. Solo con la conexión de administración (la tabla es global).
 */
export async function anonymizePlatformEmails(
  db: AdminClient,
  where: Prisma.PlatformEmailLogWhereInput,
): Promise<number> {
  const res = await db.platformEmailLog.updateMany({
    where,
    data: {
      recipient: ANON,
      subject: ANON,
      bodyText: null,
      bodyHtml: null,
      fromName: null,
      replyTo: null,
      headers: Prisma.DbNull,
      errorMessage: null,
    },
  });
  return res.count;
}

/** Avisos al equipo que nombran a estos inquilinos o contactos (RGPD). */
export function anonymizePlatformEmailsAbout(
  db: AdminClient,
  about: { tenantId: string; customerIds?: string[]; leadIds?: string[] },
): Promise<number> {
  const or: Prisma.PlatformEmailLogWhereInput[] = [];
  if (about.customerIds?.length) or.push({ customerId: { in: about.customerIds } });
  if (about.leadIds?.length) or.push({ leadId: { in: about.leadIds } });
  if (or.length === 0) return Promise.resolve(0);
  return anonymizePlatformEmails(db, { tenantId: about.tenantId, OR: or });
}

/**
 * Correos sin tenant que eran de este (antes de que cada envío dijera el suyo,
 * o los que no lo sabían): invitaciones a sus usuarios y correos a direcciones
 * que solo son de este tenant. Una dirección que también es de otro negocio no
 * se toca (sus correos pueden ser del otro).
 */
export async function untaggedPlatformEmailsOf(
  db: AdminClient,
  tenantId: string,
): Promise<Prisma.PlatformEmailLogWhereInput | null> {
  const [users, invitations, tenant] = await Promise.all([
    db.user.findMany({ where: { tenantId }, select: { email: true } }),
    db.invitation.findMany({ where: { tenantId }, select: { email: true } }),
    db.tenant.findUnique({ where: { id: tenantId }, select: { billingEmail: true } }),
  ]);
  const own = [
    ...new Set(
      [...users.map((u) => u.email), tenant?.billingEmail ?? '']
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  const invited = [
    ...new Set(invitations.map((i) => i.email.trim().toLowerCase()).filter(Boolean)),
  ];
  const all = [...new Set([...own, ...invited])];
  if (all.length === 0) return null;
  const [otherUsers, otherTenants] = await Promise.all([
    db.user.findMany({
      where: { tenantId: { not: tenantId }, email: { in: all, mode: 'insensitive' } },
      select: { email: true },
    }),
    db.tenant.findMany({
      where: { id: { not: tenantId }, billingEmail: { in: all, mode: 'insensitive' } },
      select: { billingEmail: true },
    }),
  ]);
  const shared = new Set(
    [...otherUsers.map((u) => u.email), ...otherTenants.map((t) => t.billingEmail ?? '')].map((e) =>
      e.toLowerCase(),
    ),
  );
  const exclusive = all.filter((e) => !shared.has(e));
  const or: Prisma.PlatformEmailLogWhereInput[] = [];
  if (exclusive.length > 0) or.push({ recipient: { in: exclusive } });
  // Las invitaciones a este negocio, aunque la dirección sea también de otro.
  if (invited.length > 0) or.push({ kind: 'invitation', recipient: { in: invited } });
  return or.length > 0 ? { tenantId: null, OR: or } : null;
}
