import { WhatsappAiLimitsService } from '../whatsapp-ai-limits.service';

import type { PrismaAdminService } from '../../database/prisma-admin.service';

interface TenantRow {
  id: string;
  whatsappAiMode: string;
  whatsappAiMonthlyLimit: number | null;
  subscription: { plan: { slug: string } } | null;
}

function service(opts: {
  settings: { monthlyReplyLimit: number | null; planLimits: unknown } | null;
  tenants: TenantRow[];
  /** Unidades de un paquete de 500 respuestas, sin suspender, por tenant. */
  packs?: Record<string, number>;
}): WhatsappAiLimitsService {
  const admin = {
    platformWhatsappAiSettings: { findFirst: () => Promise.resolve(opts.settings) },
    tenant: {
      findMany: ({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(opts.tenants.filter((t) => where.id.in.includes(t.id))),
    },
    tenantSubscriptionAddon: {
      findMany: () =>
        Promise.resolve(
          Object.entries(opts.packs ?? {}).map(([tenantId, quantity]) => ({
            tenantId,
            quantity,
            addon: {
              grantsAiQueries: null,
              grantsWhatsappReplies: 500,
              grantsWebChatReplies: null,
            },
          })),
        ),
    },
  } as unknown as PrismaAdminService;
  return new WhatsappAiLimitsService(admin);
}

const tenant = (id: string, over: Partial<TenantRow> = {}): TenantRow => ({
  id,
  whatsappAiMode: 'platform',
  whatsappAiMonthlyLimit: null,
  subscription: { plan: { slug: 'starter' } },
  ...over,
});

describe('WhatsappAiLimitsService', () => {
  it('propio, o de su plan, o general; y encima los paquetes', async () => {
    const limits = await service({
      settings: { monthlyReplyLimit: 300, planLimits: { pro: 1000, basic: 0 } },
      tenants: [
        tenant('general'),
        tenant('plan', { subscription: { plan: { slug: 'pro' } } }),
        tenant('propio', { whatsappAiMonthlyLimit: 50, subscription: { plan: { slug: 'pro' } } }),
        tenant('con-paquete'),
        tenant('bloqueado', { subscription: { plan: { slug: 'basic' } } }),
        tenant('bloqueado-con-paquete', { whatsappAiMonthlyLimit: 0 }),
        tenant('sin-plan', { subscription: null, whatsappAiMode: 'own' }),
      ],
      packs: { 'con-paquete': 2, 'bloqueado-con-paquete': 1 },
    }).forTenants([
      'general',
      'plan',
      'propio',
      'con-paquete',
      'bloqueado',
      'bloqueado-con-paquete',
      'sin-plan',
      'no-existe',
    ]);

    expect(limits.get('general')).toMatchObject({ limit: 300, extra: 0, source: 'general' });
    expect(limits.get('plan')).toMatchObject({ limit: 1000, source: 'plan', planSlug: 'pro' });
    expect(limits.get('propio')).toMatchObject({ limit: 50, source: 'tenant' });
    expect(limits.get('con-paquete')).toMatchObject({ limit: 1300, extra: 1000 });
    // 0 = bloqueado… salvo lo que haya comprado.
    expect(limits.get('bloqueado')).toMatchObject({ limit: 0, source: 'plan' });
    expect(limits.get('bloqueado-con-paquete')).toMatchObject({ limit: 500, source: 'tenant' });
    expect(limits.get('sin-plan')).toMatchObject({ mode: 'own', planSlug: null, limit: 300 });
    expect(limits.has('no-existe')).toBe(false);
  });

  it('sin tope general, un paquete no lo convierte en límite ni se ofrece', async () => {
    const svc = service({
      settings: { monthlyReplyLimit: null, planLimits: null },
      tenants: [tenant('t1')],
      packs: { t1: 1 },
    });
    const limit = await svc.forTenant('t1');
    expect(limit).toMatchObject({ limit: null, extra: 500, source: 'general' });
    expect(await svc.packFor('t1', limit)).toBeNull();
  });

  it('sin ajustes guardados aplica 300; con su clave propia no se ofrece paquete', async () => {
    const svc = service({
      settings: null,
      tenants: [tenant('t1', { whatsappAiMode: 'own' })],
    });
    const limit = await svc.forTenant('t1');
    expect(limit?.limit).toBe(300);
    expect(await svc.packFor('t1', limit)).toBeNull();
    expect(await svc.forTenant('otro')).toBeNull();
    expect((await svc.forTenants([])).size).toBe(0);
  });
});
