/**
 * Bootstrap de produccion: siembra los datos iniciales que el `pnpm db:seed`
 * crea en dev pero que NO pueden generarse en produccion (la imagen no lleva
 * `tsx` ni los fuentes TS). Es IDEMPOTENTE: se puede correr en cada deploy.
 *
 *   1. Planes de suscripcion (free/starter/pro). El registro de un tenant
 *      exige el plan `starter`; sin el, falla con "Configuracion de planes
 *      incompleta".
 *   2. Super admin inicial — SOLO si se definen las env
 *      `BOOTSTRAP_SUPERADMIN_EMAIL` y `BOOTSTRAP_SUPERADMIN_PASSWORD`. Si el
 *      admin ya existe, NO se le resetea la password (solo se reasegura
 *      role=superadmin + isActive), para no pisar un cambio manual.
 *
 * Uso:
 *   - Manual:   docker exec <api> node dist/scripts/bootstrap.js
 *   - Compose:  servicio one-shot `bootstrap` (ver docker-compose.portainer.yml)
 *
 * Conecta con el rol admin (DATABASE_ADMIN_URL, bypass RLS) para poder
 * escribir en tablas globales (subscription_plans, super_admins).
 */
import { hash as argonHash } from '@node-rs/argon2';
import { type Prisma, PrismaClient } from '@storageos/database';
import { DEFAULT_INVOICE_SERIES, DEFAULT_SAAS_ADDONS } from '@storageos/shared';

import { BUILTIN_TEMPLATES } from '../modules/communications/builtin-templates';

const PLANS: Prisma.SubscriptionPlanCreateInput[] = [
  {
    name: 'Free',
    slug: 'free',
    // Ya no se ofrece: solo para quien aún lo tiene, hasta pasar a Basic.
    isPublic: false,
    priceMonthly: 0,
    priceYearly: 0,
    maxUnits: 10,
    maxFacilities: 1,
    maxUsers: 2,
    features: { support: 'community', branding: false, api: false },
    tenantFeatures: [],
  },
  {
    name: 'Basic',
    slug: 'basic',
    // 1 € por trastero con un mínimo de 19 €: los 19 primeros van en la cuota y
    // el resto se cobra con el extra «Trasteros de más».
    priceMonthly: 19,
    priceYearly: 0,
    maxUnits: 50,
    maxFacilities: 1,
    maxUsers: 1,
    includedUnits: 19,
    features: { support: 'email', branding: false, api: false },
    tenantFeatures: [],
  },
  {
    name: 'Starter',
    slug: 'starter',
    priceMonthly: 79,
    priceYearly: 790,
    maxUnits: 200,
    maxFacilities: 3,
    maxUsers: 10,
    features: { support: 'email', branding: false, api: false },
    tenantFeatures: [
      'rent_increases',
      'insurance',
      'access_control',
      'automations',
      'collections',
      'business_reminders',
    ],
  },
  {
    name: 'Pro',
    slug: 'pro',
    priceMonthly: 149,
    priceYearly: 1490,
    maxUnits: 1000,
    maxFacilities: null,
    maxUsers: null,
    features: { support: 'priority', branding: true, api: true },
    tenantFeatures: [
      'ai_assistant',
      'sepa',
      'bank_reconciliation',
      'rent_increases',
      'insurance',
      'access_control',
      'automations',
      'custom_domain',
      'collections',
      'cameras',
      'branded_panel',
      'business_reminders',
    ],
  },
  {
    name: 'Administrador',
    slug: 'administrador',
    priceMonthly: 349,
    priceYearly: 3490,
    maxUnits: 1500,
    maxFacilities: null,
    maxUsers: null,
    features: { support: 'priority', branding: true, api: true },
    tenantFeatures: [
      'ai_assistant',
      'sepa',
      'bank_reconciliation',
      'rent_increases',
      'insurance',
      'access_control',
      'automations',
      'custom_domain',
      'collections',
      'cameras',
      'branded_panel',
      'multi_owner',
      'business_reminders',
    ],
  },
];

/** ¿Las funciones guardadas son las mismas que las del código (sin mirar el orden)? */
function sameFeatures(saved: unknown, wanted: readonly string[]): boolean {
  if (!Array.isArray(saved) || saved.length !== wanted.length) return false;
  const a = [...saved].map(String).sort();
  const b = [...wanted].sort();
  return a.every((v, i) => v === b[i]);
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error('Falta DATABASE_ADMIN_URL (o DATABASE_URL) en el entorno');
  }
  const prisma = new PrismaClient({ datasourceUrl: url });
  try {
    for (const data of PLANS) {
      // Solo se escribe si cambian las funciones: cada escritura renueva
      // `updated_at`, que es el `lastmod` de /precios en el sitemap, y un
      // despliegue sin cambios no debe mover esa fecha (SEO rev. 2, M2).
      const existing = await prisma.subscriptionPlan.findUnique({
        where: { slug: data.slug },
        select: { tenantFeatures: true },
      });
      if (!existing) {
        await prisma.subscriptionPlan.create({ data });
      } else if (!sameFeatures(existing.tenantFeatures, data.tenantFeatures as string[])) {
        await prisma.subscriptionPlan.update({
          where: { slug: data.slug },
          data: { tenantFeatures: data.tenantFeatures as string[] },
        });
      }
    }
    console.info(`[bootstrap] planes OK: ${PLANS.map((p) => p.slug).join(', ')}`);

    // Catálogo por defecto de add-ons facturables (idempotente por slug; no
    // sobrescribe precios/ediciones posteriores del super admin).
    for (const a of DEFAULT_SAAS_ADDONS) {
      await prisma.subscriptionAddon.upsert({
        where: { slug: a.slug },
        // Lo que no se edita desde el panel (extras de la plataforma) se mantiene al día.
        update: a.isSystem ? { isSystem: true, planSlugs: a.planSlugs ?? [] } : {},
        create: {
          slug: a.slug,
          name: a.name,
          description: a.description,
          priceMonthly: a.priceMonthly,
          feature: a.feature,
          grantsAiQueries: a.grantsAiQueries ?? null,
          grantsUsers: a.grantsUsers ?? null,
          planSlugs: a.planSlugs ?? [],
          maxQuantity: a.maxQuantity ?? null,
          isSystem: a.isSystem ?? false,
        },
      });
    }
    console.info(`[bootstrap] add-ons OK: ${DEFAULT_SAAS_ADDONS.length}`);

    // Backfill de plantillas transaccionales para tenants dados de alta antes de
    // que el registro las sembrara (idempotente: skipDuplicates por el unique
    // (tenant_id, code)). Sin esto, los emails del ciclo de vida caen al
    // fallback en código pero no aparecen en /message-templates para editarlas.
    const tenants = await prisma.tenant.findMany({
      where: { deletedAt: null },
      select: { id: true },
    });
    let seededTemplates = 0;
    for (const t of tenants) {
      const res = await prisma.messageTemplate.createMany({
        data: BUILTIN_TEMPLATES.map((b) => ({
          tenantId: t.id,
          code: b.code,
          kind: b.kind,
          channel: b.channel,
          name: b.name,
          subject: b.subject,
          bodyText: b.bodyText,
          bodyHtml: b.bodyHtml,
          locale: b.locale,
          variables: b.variables,
          metadata: b.trigger ? { trigger: b.trigger } : {},
        })),
        skipDuplicates: true,
      });
      seededTemplates += res.count;
    }
    console.info(
      `[bootstrap] plantillas transaccionales: ${seededTemplates} nuevas en ${tenants.length} tenants`,
    );

    // Serie de facturación por defecto para los tenants que no tienen ninguna
    // (el registro la crea desde 2026-10-22): sin ella no se emite la primera
    // factura de una reserva online.
    const withoutSeries = await prisma.tenant.findMany({
      where: {
        deletedAt: null,
        invoiceSeries: { none: { ownerId: null, isRectification: false } },
      },
      select: { id: true },
    });
    for (const t of withoutSeries) {
      await prisma.invoiceSeries.create({ data: { tenantId: t.id, ...DEFAULT_INVOICE_SERIES } });
    }
    console.info(`[bootstrap] serie por defecto creada en ${withoutSeries.length} tenants`);

    const email = process.env.BOOTSTRAP_SUPERADMIN_EMAIL?.trim();
    const password = process.env.BOOTSTRAP_SUPERADMIN_PASSWORD;
    if (email && password) {
      // @node-rs/argon2 usa Argon2id por defecto (igual que AuthService).
      const passwordHash = await argonHash(password);
      await prisma.superAdmin.upsert({
        where: { email },
        // No reseteamos la password si ya existe (puede haberla cambiado).
        update: { role: 'superadmin', isActive: true },
        create: {
          email,
          passwordHash,
          fullName: process.env.BOOTSTRAP_SUPERADMIN_NAME?.trim() || email,
          role: 'superadmin',
        },
      });
      console.info(`[bootstrap] super admin OK: ${email}`);
    } else {
      console.info(
        '[bootstrap] super admin omitido (define BOOTSTRAP_SUPERADMIN_EMAIL y BOOTSTRAP_SUPERADMIN_PASSWORD)',
      );
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error('[bootstrap] error:', err);
  process.exit(1);
});
