import { claimAlert } from '../modules/admin/alert-state';

import type { PrismaAdminService } from '../modules/database/prisma-admin.service';

/** Días que se guarda un dominio pedido y sin verificar antes de cederlo a otro. */
export const UNVERIFIED_DOMAIN_HOLD_DAYS = 7;

const CLAIM_LABELS = {
  email_domain: 'su dominio de correo',
  custom_domain: 'su dominio web',
  whatsapp_number: 'su número de WhatsApp',
  ga4_property: 'su propiedad de Google Analytics',
  tax_id: 'su NIF',
  owner_tax_id: 'el NIF de un propietario',
};

export type ClaimKind = keyof typeof CLAIM_LABELS;

/**
 * Un negocio ha pedido un valor que ya tiene otra cuenta. A él solo se le dice
 * que no puede usarlo; el super admin recibe el detalle (una vez al día por
 * negocio y valor) para resolverlo. No lanza: nunca cambia la respuesta.
 */
export async function notifyClaimConflict(
  admin: PrismaAdminService,
  args: {
    tenantId: string;
    kind: ClaimKind;
    value: string;
    /** Ya lo tenía guardado: no se le bloquea nada, solo se avisa. */
    existing?: boolean;
  },
): Promise<void> {
  const { tenantId, kind, value, existing } = args;
  try {
    const identifier = `${existing ? 'existing:' : ''}${kind}:${tenantId}:${value}`;
    if (!(await claimAlert(admin, 'claim_conflict', identifier, 24 * 60))) return;
    const tenant = await admin.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true },
    });
    await admin.superAdminNotification.create({
      data: {
        type: 'tenant.claim_conflict',
        title: existing
          ? `${tenant?.name ?? 'Un negocio'} comparte ${CLAIM_LABELS[kind]} con otra cuenta`
          : `${tenant?.name ?? 'Un negocio'} no puede usar ${CLAIM_LABELS[kind]}`,
        body: existing
          ? `${value} está en más de una cuenta. No se ha bloqueado nada: revisa cuál debe usarlo.`
          : `Ha pedido ${value}, que ya está en otra cuenta. Si es suyo, revisa quién lo tiene.`,
        link: `/admin/tenants/${tenantId}`,
      },
    });
  } catch {
    // Solo es un aviso.
  }
}
