/**
 * Seed de desarrollo para TrasterOS.
 *
 * Idempotente: usa `upsert` y `count` para no duplicar datos al reejecutar.
 * Se conecta como admin (`storageos`), por lo que las politicas RLS NO
 * aplican (el owner de las tablas las bypassea).
 *
 * Datos creados:
 *   - 3 planes globales (Free, Starter, Pro).
 *   - 1 tenant demo en estado `trial` (14 dias).
 *   - 1 suscripcion del tenant al plan Starter en estado `trial`.
 *   - 1 usuario owner con password hasheado con argon2id.
 *   - 3 audit logs iniciales (solo si la tabla esta vacia para ese tenant).
 *
 * Credenciales del owner: leidas de variables de entorno con defaults para
 * dev (ver `.env.example`). Sobreescribelas en `.env` si necesitas otras.
 */
import { hash } from '@node-rs/argon2';
import { PrismaClient, type Prisma } from '@prisma/client';

const prisma = new PrismaClient();

const DEMO_OWNER_EMAIL = process.env.DEMO_OWNER_EMAIL ?? 'jota@storageos.local';
const DEMO_OWNER_PASSWORD = process.env.DEMO_OWNER_PASSWORD ?? 'Jota69';
const DEMO_OWNER_NAME = process.env.DEMO_OWNER_NAME ?? 'Jota';
const DEMO_TENANT_NAME = process.env.DEMO_TENANT_NAME ?? 'Demo Storage SL';
const DEMO_TENANT_SLUG = process.env.DEMO_TENANT_SLUG ?? 'demo-storage';
const DEMO_TENANT_BILLING_EMAIL =
  process.env.DEMO_TENANT_BILLING_EMAIL ?? 'billing@demo-storage.local';

const TRIAL_DAYS = 14;

async function seedPlans() {
  const plans: Array<Prisma.SubscriptionPlanCreateInput> = [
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
        'telegram_alerts',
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
        'telegram_alerts',
      ],
    },
  ];

  const created = await Promise.all(
    plans.map((data) =>
      prisma.subscriptionPlan.upsert({
        where: { slug: data.slug },
        // Las de serie (lo mismo que siembra el arranque de producción).
        update: {
          tenantFeatures: data.tenantFeatures as string[],
          seededFeatures: data.tenantFeatures as string[],
        },
        create: { ...data, seededFeatures: data.tenantFeatures as string[] },
      }),
    ),
  );

  console.info(`  Planes: ${created.map((p) => p.slug).join(', ')}`);
  return Object.fromEntries(created.map((p) => [p.slug, p]));
}

async function seedDemoTenant(starterPlanId: string) {
  const now = new Date();
  const trialEndsAt = new Date(now.getTime() + TRIAL_DAYS * 24 * 60 * 60 * 1000);

  const tenant = await prisma.tenant.upsert({
    where: { slug: DEMO_TENANT_SLUG },
    update: {},
    create: {
      name: DEMO_TENANT_NAME,
      slug: DEMO_TENANT_SLUG,
      status: 'trial',
      trialEndsAt,
      billingEmail: DEMO_TENANT_BILLING_EMAIL,
    },
  });

  const subscription = await prisma.tenantSubscription.upsert({
    where: { tenantId: tenant.id },
    update: {},
    create: {
      tenantId: tenant.id,
      planId: starterPlanId,
      status: 'trial',
      currentPeriodStart: now,
      currentPeriodEnd: trialEndsAt,
    },
  });

  const passwordHash = await hash(DEMO_OWNER_PASSWORD);

  const owner = await prisma.user.upsert({
    where: { tenantId_email: { tenantId: tenant.id, email: DEMO_OWNER_EMAIL } },
    update: {},
    create: {
      tenantId: tenant.id,
      email: DEMO_OWNER_EMAIL,
      passwordHash,
      fullName: DEMO_OWNER_NAME,
      role: 'owner',
    },
  });

  console.info(`  Tenant: ${tenant.slug} (${tenant.id})`);
  console.info(`  Suscripcion: trial -> starter`);
  console.info(`  Owner: ${owner.email}`);

  return { tenant, subscription, owner };
}

async function seedAuditLogs(args: {
  tenantId: string;
  ownerId: string;
  subscriptionId: string;
  tenantName: string;
  ownerRole: string;
  planSlug: string;
}) {
  const existing = await prisma.auditLog.count({ where: { tenantId: args.tenantId } });
  if (existing > 0) {
    console.info(`  Audit logs: ${existing} ya presentes, no se anaden mas`);
    return;
  }

  await prisma.auditLog.createMany({
    data: [
      {
        tenantId: args.tenantId,
        userId: args.ownerId,
        action: 'tenant.created',
        entityType: 'Tenant',
        entityId: args.tenantId,
        changes: { name: args.tenantName },
      },
      {
        tenantId: args.tenantId,
        userId: args.ownerId,
        action: 'user.created',
        entityType: 'User',
        entityId: args.ownerId,
        changes: { role: args.ownerRole },
      },
      {
        tenantId: args.tenantId,
        userId: args.ownerId,
        action: 'subscription.started',
        entityType: 'TenantSubscription',
        entityId: args.subscriptionId,
        changes: { plan: args.planSlug, status: 'trial' },
      },
    ],
  });

  console.info('  Audit logs iniciales: 3');
}

/**
 * Catálogo por defecto de add-ons facturables (cada feature premium como
 * add-on vendible). Duplicado del `DEFAULT_SAAS_ADDONS` de `@storageos/shared`
 * (packages/database no depende de shared); mantener en sincronía. Idempotente.
 */
async function seedAddons() {
  const addons: {
    slug: string;
    name: string;
    priceMonthly: number;
    feature: string | null;
    grantsAiQueries?: number;
    grantsWhatsappReplies?: number;
    grantsWebChatReplies?: number;
    grantsUsers?: number;
    planSlugs?: string[];
    maxQuantity?: number;
    isSystem?: boolean;
    amountBands?: unknown;
  }[] = [
    {
      slug: 'addon-extra-units',
      name: 'Trasteros de más',
      priceMonthly: 1,
      feature: null,
      planSlugs: ['basic'],
      isSystem: true,
    },
    {
      slug: 'addon-basic-user',
      name: 'Segundo usuario',
      priceMonthly: 10,
      feature: null,
      grantsUsers: 1,
      planSlugs: ['basic'],
      maxQuantity: 1,
    },
    {
      slug: 'addon-ai-extra',
      name: 'IA ampliada',
      priceMonthly: 15,
      feature: null,
      grantsAiQueries: 500,
    },
    {
      slug: 'addon-whatsapp-replies',
      name: 'Respuestas de WhatsApp ampliadas',
      priceMonthly: 15,
      feature: null,
      grantsWhatsappReplies: 500,
    },
    {
      slug: 'addon-web-chat-replies',
      name: 'Chat de la web ampliado',
      priceMonthly: 15,
      feature: null,
      grantsWebChatReplies: 500,
    },
    { slug: 'addon-ai-assistant', name: 'Asistente IA', priceMonthly: 12, feature: 'ai_assistant' },
    {
      slug: 'addon-sepa',
      name: 'Domiciliación SEPA / GoCardless',
      priceMonthly: 9,
      feature: 'sepa',
    },
    {
      // Suplemento por tramos de clientes domiciliados (ver DEFAULT_SEPA_MANDATE_BANDS en shared).
      slug: 'addon-sepa-mandates',
      name: 'Domiciliaciones adicionales',
      priceMonthly: 0,
      feature: null,
      isSystem: true,
      amountBands: {
        addonPlans: [
          { upTo: 150, amount: 0 },
          { upTo: 200, amount: 6 },
        ],
        includedPlans: [
          { upTo: 500, amount: 0 },
          { upTo: 1000, amount: 15 },
          { upTo: 1500, amount: 25 },
        ],
      },
    },
    {
      slug: 'addon-bank-reconciliation',
      name: 'Conciliación bancaria (N43)',
      priceMonthly: 6,
      feature: 'bank_reconciliation',
    },
    {
      slug: 'addon-access-control',
      name: 'Control de accesos',
      priceMonthly: 15,
      feature: 'access_control',
    },
    {
      slug: 'addon-rent-increases',
      name: 'Subidas de precio a cartera (ECRI)',
      priceMonthly: 10,
      feature: 'rent_increases',
    },
    { slug: 'addon-insurance', name: 'Gestión de seguros', priceMonthly: 6, feature: 'insurance' },
    {
      slug: 'addon-automations',
      name: 'Automatizaciones',
      priceMonthly: 8,
      feature: 'automations',
    },
    {
      slug: 'addon-collections',
      name: 'Gestión de impagos (overlock)',
      priceMonthly: 12,
      feature: 'collections',
    },
    {
      slug: 'addon-custom-domain',
      name: 'Dominio propio (white-label)',
      priceMonthly: 15,
      feature: 'custom_domain',
    },
    {
      slug: 'addon-seo-advanced',
      name: 'SEO Avanzado',
      priceMonthly: 199,
      feature: 'seo_advanced',
    },
  ];
  for (const a of addons) {
    await prisma.subscriptionAddon.upsert({
      where: { slug: a.slug },
      update: {},
      create: {
        slug: a.slug,
        name: a.name,
        priceMonthly: a.priceMonthly,
        feature: a.feature,
        grantsAiQueries: a.grantsAiQueries ?? null,
        grantsWhatsappReplies: a.grantsWhatsappReplies ?? null,
        grantsWebChatReplies: a.grantsWebChatReplies ?? null,
        grantsUsers: a.grantsUsers ?? null,
        planSlugs: a.planSlugs ?? [],
        maxQuantity: a.maxQuantity ?? null,
        isSystem: a.isSystem ?? false,
        ...(a.amountBands ? { amountBands: a.amountBands as Prisma.InputJsonValue } : {}),
      },
    });
  }
  console.info(`  Add-ons: ${addons.length}`);
}

async function main() {
  console.info('Seeding TrasterOS...');

  const plans = await seedPlans();
  if (!plans.starter) {
    throw new Error('Plan "starter" no encontrado tras el upsert');
  }
  await seedAddons();

  const { tenant, subscription, owner } = await seedDemoTenant(plans.starter.id);

  await seedAuditLogs({
    tenantId: tenant.id,
    ownerId: owner.id,
    subscriptionId: subscription.id,
    tenantName: tenant.name,
    ownerRole: owner.role,
    planSlug: plans.starter.slug,
  });

  console.info('\nCredenciales demo:');
  console.info(`  Email:    ${DEMO_OWNER_EMAIL}`);
  console.info(`  Password: ${DEMO_OWNER_PASSWORD}`);
  console.info(`  Tenant:   ${tenant.slug} (${tenant.id})`);
}

main()
  .then(async () => {
    await prisma.$disconnect();
  })
  .catch(async (err) => {
    console.error('Seed error:', err);
    await prisma.$disconnect();
    process.exit(1);
  });
