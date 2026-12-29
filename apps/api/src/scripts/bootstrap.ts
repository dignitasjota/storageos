/**
 * Bootstrap de produccion: siembra los datos iniciales que el `pnpm db:seed`
 * crea en dev pero que NO pueden generarse en produccion (la imagen no lleva
 * `tsx` ni los fuentes TS). Es IDEMPOTENTE: se puede correr en cada deploy.
 *
 *   1. Planes de suscripcion (free/starter/pro). El registro de un tenant
 *      exige el plan `starter`; sin el, falla con "Configuracion de planes
 *      incompleta".
 *   2. Super admin inicial — SOLO si se definen las env
 *      `BOOTSTRAP_SUPERADMIN_EMAIL` y `BOOTSTRAP_SUPERADMIN_PASSWORD` (de 8
 *      a 200 caracteres; recomendado, 12 o más). Si la cuenta ya existe NO se toca nada: ni la
 *      contraseña, ni el rol, ni si está activa. Para recuperar una cuenta
 *      bloqueada está `node dist/scripts/rescue-superadmin.js`.
 *
 * Uso:
 *   - Manual:   docker exec <api> node dist/scripts/bootstrap.js
 *   - Compose:  servicio one-shot `bootstrap` (ver docker-compose.portainer.yml)
 *
 * Conecta con el rol admin (DATABASE_ADMIN_URL, bypass RLS) para poder
 * escribir en tablas globales (subscription_plans, super_admins).
 */
import { Prisma, PrismaClient } from '@storageos/database';
import {
  DEFAULT_INVOICE_SERIES,
  DEFAULT_SAAS_ADDONS,
  PLAN_FEATURES,
  mergeSeededPlanFeatures,
} from '@storageos/shared';

import { BUILTIN_TEMPLATES } from '../modules/communications/builtin-templates';

import { ensureGrafanaRole } from './grafana-role';
import { ensureBootstrapSuperAdmin } from './superadmin-bootstrap';

/** Planes de serie (las funciones de cada uno, en `PLAN_FEATURES` de shared). */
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
  },
];

async function main(): Promise<void> {
  const url = process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error('Falta DATABASE_ADMIN_URL (o DATABASE_URL) en el entorno');
  }
  const prisma = new PrismaClient({ datasourceUrl: url });
  try {
    for (const data of PLANS) {
      // Las funciones de serie salen del código (`PLAN_FEATURES`). Manda lo
      // editado en el panel: solo se rellenan si el plan no tiene ninguna y
      // solo se añaden, una vez, las que el código trae nuevas
      // (`mergeSeededPlanFeatures`). Sin cambios no se escribe: cada escritura
      // renueva `updated_at`, el `lastmod` de /precios en el sitemap.
      const code = PLAN_FEATURES[data.slug] ?? [];
      const existing = await prisma.subscriptionPlan.findUnique({
        where: { slug: data.slug },
        select: { tenantFeatures: true, seededFeatures: true },
      });
      if (!existing) {
        await prisma.subscriptionPlan.create({
          data: { ...data, tenantFeatures: [...code], seededFeatures: [...code] },
        });
        continue;
      }
      const next = mergeSeededPlanFeatures(existing, code);
      if (next) await prisma.subscriptionPlan.update({ where: { slug: data.slug }, data: next });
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
          grantsWhatsappReplies: a.grantsWhatsappReplies ?? null,
          grantsWebChatReplies: a.grantsWebChatReplies ?? null,
          grantsUsers: a.grantsUsers ?? null,
          planSlugs: a.planSlugs ?? [],
          maxQuantity: a.maxQuantity ?? null,
          isSystem: a.isSystem ?? false,
          ...(a.amountBands ? { amountBands: a.amountBands } : {}),
        },
      });
      // Tramos de importe fijo (domiciliaciones SEPA): solo si aún no tiene
      // (no se pisan los editados en el panel).
      if (a.amountBands) {
        await prisma.subscriptionAddon.updateMany({
          where: { slug: a.slug, amountBands: { equals: Prisma.DbNull } },
          data: { amountBands: a.amountBands },
        });
      }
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

    // En minúsculas, como llega en el login: con mayúsculas no podría entrar.
    const email = process.env.BOOTSTRAP_SUPERADMIN_EMAIL?.trim().toLowerCase();
    const password = process.env.BOOTSTRAP_SUPERADMIN_PASSWORD;
    if (email && password) {
      await ensureBootstrapSuperAdmin(prisma, {
        email,
        password,
        fullName: process.env.BOOTSTRAP_SUPERADMIN_NAME?.trim() || email,
      });
    } else {
      console.info(
        '[bootstrap] super admin omitido (define BOOTSTRAP_SUPERADMIN_EMAIL y BOOTSTRAP_SUPERADMIN_PASSWORD)',
      );
    }

    // Rol de solo lectura de Grafana (perfil `observability`). Un fallo no
    // detiene el despliegue: solo dejan de cargar los paneles de Postgres.
    const grafanaPassword = process.env.GRAFANA_DB_PASSWORD;
    if (grafanaPassword) {
      try {
        await ensureGrafanaRole(prisma, grafanaPassword);
        console.info('[bootstrap] rol de solo lectura de Grafana OK');
      } catch (err) {
        console.warn('[bootstrap] no se pudo preparar el rol de Grafana:', (err as Error).message);
      }
    }
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error('[bootstrap] error:', err);
    process.exit(1);
  });
}
