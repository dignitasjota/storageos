import { findPack, packExtra, packExtraByTenant, packGrant, packWhere } from '../ai-reply-packs';

type Db = Parameters<typeof packExtraByTenant>[0];

const row = (
  tenantId: string,
  quantity: number,
  grants: Partial<Record<'ai' | 'whatsapp' | 'web', number>>,
) => ({
  tenantId,
  quantity,
  addon: {
    grantsAiQueries: grants.ai ?? null,
    grantsWhatsappReplies: grants.whatsapp ?? null,
    grantsWebChatReplies: grants.web ?? null,
  },
});

function fakeDb(over: { assigned?: unknown[]; owned?: unknown; catalog?: unknown[] }): {
  db: Db;
  calls: { assigned: unknown[]; catalog: unknown[] };
} {
  const calls = { assigned: [] as unknown[], catalog: [] as unknown[] };
  const db = {
    tenantSubscriptionAddon: {
      findMany: (args: unknown) => {
        calls.assigned.push(args);
        return Promise.resolve(over.assigned ?? []);
      },
      findFirst: () => Promise.resolve(over.owned ?? null),
    },
    subscriptionAddon: {
      findMany: (args: unknown) => {
        calls.catalog.push(args);
        return Promise.resolve(over.catalog ?? []);
      },
    },
  } as unknown as Db;
  return { db, calls };
}

describe('paquetes de IA (lo que suma cada extra)', () => {
  it('cada límite lee su columna', () => {
    const addon = { grantsAiQueries: 500, grantsWhatsappReplies: 300, grantsWebChatReplies: null };
    expect(packGrant(addon, 'ai')).toBe(500);
    expect(packGrant(addon, 'whatsapp')).toBe(300);
    expect(packGrant(addon, 'web_chat')).toBe(0);
    expect(packGrant({ grantsWhatsappReplies: -5 }, 'whatsapp')).toBe(0);
    expect(packWhere('ai')).toEqual({ grantsAiQueries: { gt: 0 } });
    expect(packWhere('whatsapp')).toEqual({ grantsWhatsappReplies: { gt: 0 } });
    expect(packWhere('web_chat')).toEqual({ grantsWebChatReplies: { gt: 0 } });
  });

  it('suma unidades × lo que da cada una, solo de los no suspendidos', async () => {
    const { db, calls } = fakeDb({
      assigned: [
        row('t1', 2, { whatsapp: 500 }),
        row('t1', 1, { whatsapp: 100 }),
        row('t2', 3, { whatsapp: 500 }),
      ],
    });
    const by = await packExtraByTenant(db, 'whatsapp', ['t1', 't2', 't3']);
    expect([...by.entries()]).toEqual([
      ['t1', 1100],
      ['t2', 1500],
    ]);
    // Los suspendidos no se piden: dejan de sumar.
    expect(calls.assigned[0]).toMatchObject({
      where: {
        tenantId: { in: ['t1', 't2', 't3'] },
        suspendedAt: null,
        addon: { grantsWhatsappReplies: { gt: 0 } },
      },
    });
    expect(await packExtra(db, 't3', 'whatsapp')).toBe(0);
    // Sin tenants no se consulta nada.
    const empty = fakeDb({});
    expect((await packExtraByTenant(empty.db, 'ai', [])).size).toBe(0);
    expect(empty.calls.assigned).toHaveLength(0);
  });

  it('ofrece el más barato que cabe en su plan; si ya tiene uno, ese con su cantidad', async () => {
    const catalog = [
      {
        id: 'solo-pro',
        slug: 'pack-pro',
        name: 'Solo Pro',
        priceMonthly: 5,
        planSlugs: ['pro'],
        grantsAiQueries: null,
        grantsWhatsappReplies: 200,
        grantsWebChatReplies: null,
      },
      {
        id: 'general',
        slug: 'pack',
        name: 'Paquete',
        priceMonthly: 15,
        planSlugs: [],
        grantsAiQueries: null,
        grantsWhatsappReplies: 500,
        grantsWebChatReplies: null,
      },
    ];
    expect(await findPack(fakeDb({ catalog }).db, 't1', 'whatsapp', 'starter')).toEqual({
      addonId: 'general',
      slug: 'pack',
      name: 'Paquete',
      replies: 500,
      priceMonthly: 15,
      quantity: 0,
      suspended: false,
    });
    expect((await findPack(fakeDb({ catalog }).db, 't1', 'whatsapp', 'pro'))?.slug).toBe(
      'pack-pro',
    );
    const owned = {
      quantity: 3,
      suspendedAt: new Date(),
      addon: { ...catalog[1], priceMonthly: 15 },
    };
    expect(await findPack(fakeDb({ catalog, owned }).db, 't1', 'whatsapp', 'pro')).toMatchObject({
      slug: 'pack',
      quantity: 3,
      suspended: true,
    });
    expect(await findPack(fakeDb({}).db, 't1', 'web_chat', null)).toBeNull();
  });
});
