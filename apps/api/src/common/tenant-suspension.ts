import type { Prisma } from '@storageos/database';

/**
 * Negocio que no puede actuar (suspendido, de baja, o en solo lectura porque no paga la
 * suscripción): su equipo no puede registrar un cobro ni devolver un acceso, así que no
 * se reclama, ni se cobra, ni se escribe a sus inquilinos. Todo queda en espera y sigue
 * al volver. El acceso físico no se toca.
 */
/** Pasado este tiempo en espera, un correo ya no se envía (se omite). */
export const HELD_COMMUNICATION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export type TenantHold = 'suspended' | 'cancelled' | 'read_only';

interface TenantStatusReader {
  tenant: {
    findUnique(args: {
      where: { id: string };
      select: {
        status: true;
        deletedAt: true;
        billingExempt: true;
        subscription: { select: { status: true } };
      };
    }): Promise<{
      status: string;
      deletedAt: Date | null;
      billingExempt: boolean;
      subscription: { status: string } | null;
    } | null>;
  };
}

/** La misma regla que `TenantStatusGuard` aplica al equipo. `null` = puede actuar. */
export async function tenantHold(
  db: TenantStatusReader,
  tenantId: string,
): Promise<TenantHold | null> {
  const t = await db.tenant.findUnique({
    where: { id: tenantId },
    select: {
      status: true,
      deletedAt: true,
      billingExempt: true,
      subscription: { select: { status: true } },
    },
  });
  if (!t) return null;
  if (t.deletedAt || t.status === 'cancelled') return 'cancelled';
  if (t.status === 'suspended') return 'suspended';
  return t.subscription?.status === 'expired' && !t.billingExempt ? 'read_only' : null;
}

/** Negocios que pueden cobrar y escribir a sus inquilinos (lo contrario de `tenantHold`). */
export const OPERATING_TENANT: Prisma.TenantWhereInput = {
  deletedAt: null,
  status: { in: ['trial', 'active'] },
  OR: [{ billingExempt: true }, { NOT: { subscription: { is: { status: 'expired' } } } }],
};

/**
 * En solo lectura la web y el área de clientes siguen abiertas: lo que responde a algo
 * que ha hecho el propio inquilino (reservar, firmar, pagar, pedir su código) sí sale.
 */
const ANSWERS_TO_CUSTOMER =
  /^(booking\.signing_link|booking_recovery|contract\.withdrawal|access\.|customer_email\.(first_payment_pending|contract_signed|booking_expired|payment_received|move_out_confirmed|keypad_number_changed))/;

export function answersToCustomer(source: string | null | undefined): boolean {
  return !!source && ANSWERS_TO_CUSTOMER.test(source);
}

/** Para otros procesos (WhatsApp): la suspensión y la baja, sin contar el solo lectura. */
export const RELEASABLE_TENANT = {
  deletedAt: null,
  status: { in: ['trial', 'active'] as ('trial' | 'active')[] },
};
