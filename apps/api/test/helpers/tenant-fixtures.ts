import { PrismaClient } from '@storageos/database';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

/**
 * Borra todos los tenants cuyo `slug` empiece por `test-`. Util para
 * dejar la BD limpia antes/despues de una suite. Como las FKs son
 * Restrict, tenemos que ir tabla por tabla en el orden inverso a las
 * dependencias.
 */
export async function cleanupTestTenants(): Promise<void> {
  const admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
  try {
    // El interruptor general de Correos automáticos es global: una suite que lo
    // deja encendido hace que las siguientes reciban la bienvenida en segundo
    // plano y cuenten un correo de más. Quien lo necesite lo enciende.
    await admin.platformAlertSettings.updateMany({ data: { lifecycleEnabled: false } });

    // Fase 11A.1: eventos de seguridad globales. No llevan tenant_id, asi
    // que limpiamos por marcadores `@e2e.local` / `test-` con independencia
    // de los tenants restantes.
    await admin.securityEvent.deleteMany({
      where: {
        OR: [
          { emailAttempted: { contains: '@e2e.local' } },
          { tenantSlugAttempted: { startsWith: 'test-' } },
        ],
      },
    });

    // Leads del panel admin de las pruebas (registros y formularios con
    // emails `@e2e.local`) y los de los tenants de prueba.
    await admin.platformLead.deleteMany({
      where: {
        OR: [{ email: { contains: '@e2e.local' } }, { tenant: { slug: { startsWith: 'test-' } } }],
      },
    });

    const testTenants = await admin.tenant.findMany({
      where: { slug: { startsWith: 'test-' } },
      select: { id: true },
    });
    await deleteTenants(
      admin,
      testTenants.map((t) => t.id),
    );
  } finally {
    await admin.$disconnect();
  }
}

/**
 * Borra solo los tenants de prueba indicados (y lo suyo). Para las suites que
 * no deben tocar los tenants de las demás.
 */
export async function cleanupTenantsById(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
  try {
    const own = await admin.tenant.findMany({
      where: { id: { in: ids }, slug: { startsWith: 'test-' } },
      select: { id: true },
    });
    await deleteTenants(
      admin,
      own.map((t) => t.id),
    );
  } finally {
    await admin.$disconnect();
  }
}

async function deleteTenants(admin: PrismaClient, ids: string[]): Promise<void> {
  if (ids.length === 0) return;

  // Se construye en cada intento: Prisma no repite una consulta ya lanzada.
  const steps = () => [
    // Fase 14A.3: webhooks + api keys (api_keys FK a users ON DELETE
    // RESTRICT, hay que borrar antes de users).
    admin.webhookDelivery.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.webhook.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.apiKey.deleteMany({ where: { tenantId: { in: ids } } }),
    // Fase 8: super admin + support tickets.
    admin.impersonationLog.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.supportTicketMessage.deleteMany({
      where: { ticket: { tenantId: { in: ids } } },
    }),
    admin.supportTicket.deleteMany({ where: { tenantId: { in: ids } } }),
    // Fase 7: accesos.
    admin.accessLog.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.accessDevice.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.accessCredential.deleteMany({ where: { tenantId: { in: ids } } }),
    // Fase 6: operativa, productos, reports.
    admin.reportRun.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.productSaleItem.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.productSale.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.productStock.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.product.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.incidentComment.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.incident.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.taskComment.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.task.deleteMany({ where: { tenantId: { in: ids } } }),
    // Fase 5: comunicaciones, automatizaciones, leads.
    admin.automationRun.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.automationRule.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.communication.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.messageTemplate.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.lead.deleteMany({ where: { tenantId: { in: ids } } }),
    // Fase 10A: credenciales AEAT.
    admin.tenantAeatCredential.deleteMany({ where: { tenantId: { in: ids } } }),
    // Fase 4: facturas, pagos, dunning, rgpd.
    admin.dunningAction.deleteMany({ where: { tenantId: { in: ids } } }),
    // Registros fiscales y pruebas: no caen solos al borrar su fila padre.
    admin.invoiceRefund.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.verifactuRecord.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.contractSignature.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.legalDocAcceptance.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.sepaRemittanceItem.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.sepaMandate.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.cashClosure.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.ownerStatement.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.unitCession.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.payment.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.paymentMethod.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.invoiceItem.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.invoice.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.invoiceSeries.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.pricingRule.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.promotion.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.consent.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.dataSubjectRequest.deleteMany({ where: { tenantId: { in: ids } } }),
    // Fase 3: contratos, reservas y customers.
    admin.contractEvent.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.contract.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.reservation.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.customerDocument.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.customer.deleteMany({ where: { tenantId: { in: ids } } }),
    // Fase 2: tablas que dependen de tenant + units + facilities.
    admin.unitStatusHistory.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.unit.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.facilityFloor.deleteMany({
      where: { facility: { tenantId: { in: ids } } },
    }),
    admin.unitType.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.facility.deleteMany({ where: { tenantId: { in: ids } } }),
    // Fase 1.
    admin.recoveryCode.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.session.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.auditLog.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.invitation.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.tenantSubscription.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.user.deleteMany({ where: { tenantId: { in: ids } } }),
    admin.tenant.deleteMany({ where: { id: { in: ids } } }),
  ];
  for (let attempt = 1; ; attempt++) {
    try {
      await admin.$transaction(steps());
      break;
    } catch (err) {
      // Lo que la app recién cerrada aún hace en segundo plano (un aviso, un
      // correo) puede crear filas de estos tenants mientras se borran: la
      // clave ajena falla y se vuelve a borrar todo.
      const code = (err as { code?: string }).code;
      if (attempt >= 3 || (code !== 'P2003' && code !== 'P2034')) throw err;
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
}

/**
 * Devuelve un slug y email unicos por test, evitando colisiones entre
 * ejecuciones rapidas y entre tests dentro de la misma suite.
 */
export function uniqueTestIds(prefix: string): { slug: string; email: string } {
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return {
    slug: `test-${prefix}-${stamp}`,
    email: `${prefix}-${stamp}@e2e.local`,
  };
}

/**
 * Cambia el plan de un tenant (por slug) al `planSlug` indicado. El registro
 * crea siempre tenants en `starter`; las suites que ejercitan features premium
 * fuera de starter (IA, SEPA, conciliación) lo suben a `pro` para que el
 * `FeatureGuard` (que lee el plan en vivo de la BD) las deje pasar.
 */
export async function setTenantPlan(tenantSlug: string, planSlug: string): Promise<void> {
  const admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
  try {
    const tenant = await admin.tenant.findUnique({ where: { slug: tenantSlug } });
    const plan = await admin.subscriptionPlan.findUnique({ where: { slug: planSlug } });
    if (!tenant || !plan) return;
    await admin.tenantSubscription.update({
      where: { tenantId: tenant.id },
      data: { planId: plan.id },
    });
  } finally {
    await admin.$disconnect();
  }
}

/**
 * Activa Veri*Factu en un tenant (viene apagado): sus facturas llevan huella,
 * QR y se envían a la AEAT (simulada en los tests, `AEAT_MODE=stub`).
 */
export async function enableVerifactu(tenantSlug: string): Promise<void> {
  const admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
  try {
    const now = new Date();
    await admin.tenant.update({
      where: { slug: tenantSlug },
      data: {
        verifactuEnabled: true,
        verifactuEnabledAt: now,
        verifactuInstallation: `${now.toISOString().replace(/[-:T]/g, '').slice(0, 14)}-e2e`,
      },
    });
  } finally {
    await admin.$disconnect();
  }
}

/**
 * Activa/desactiva una feature de un tenant vía override (lo que hace el super
 * admin en `/admin/tenants/:id/features`). Para features que NO están en ningún
 * plan (add-ons como `facial_access`), es la única vía de activarla en tests.
 */
export async function setTenantFeatureOverride(
  tenantSlug: string,
  feature: string,
  enabled: boolean,
): Promise<void> {
  const admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
  try {
    const tenant = await admin.tenant.findUnique({ where: { slug: tenantSlug } });
    if (!tenant) return;
    await admin.tenantFeatureOverride.upsert({
      where: { tenantId_feature: { tenantId: tenant.id, feature } },
      create: { tenantId: tenant.id, feature, enabled },
      update: { enabled },
    });
  } finally {
    await admin.$disconnect();
  }
}

/**
 * Ejecuta código con la conexión de administración (sin RLS) para preparar
 * datos que la API no deja crear tal cual (p. ej. una conexión antigua).
 */
export async function withAdminDb<T>(fn: (db: PrismaClient) => Promise<T>): Promise<T> {
  const admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
  try {
    return await fn(admin);
  } finally {
    await admin.$disconnect();
  }
}

/** Dominio propio verificado del tenant (lo que activa el super admin). */
export async function setVerifiedCustomDomain(tenantSlug: string, domain: string): Promise<void> {
  await withAdminDb(async (db) => {
    const tenant = await db.tenant.update({
      where: { slug: tenantSlug },
      data: { customDomain: domain, customDomainVerifiedAt: new Date() },
    });
    // Con dominio activo el plan tiene que incluir la función: si no, la tarea
    // que sincroniza las pausas lo dejaría en pausa en mitad de la prueba.
    await db.tenantFeatureOverride.upsert({
      where: { tenantId_feature: { tenantId: tenant.id, feature: 'custom_domain' } },
      create: { tenantId: tenant.id, feature: 'custom_domain', enabled: true },
      update: { enabled: true },
    });
  });
}
