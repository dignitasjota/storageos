import { describe, expect, it } from 'vitest';

import { DEFAULT_SAAS_ADDONS } from '../admin/default-addons';
import { UpdatePlatformWhatsappAiSchema } from '../whatsapp';

import {
  aiPackHref,
  aiPackOffer,
  aiPackWorthOffering,
  type AiReplyPackDto,
  effectiveAiMonthlyLimit,
  parseAiLimitInput,
  parseAiPlanLimits,
  UpdatePlatformAiSettingsSchema,
} from './limits';

describe('límites del asistente IA: 0 bloquea y vacío es sin tope', () => {
  it('lee un campo sin convertir lo mal escrito en 0', () => {
    expect(parseAiLimitInput('')).toEqual({ ok: true, value: null });
    expect(parseAiLimitInput('  ')).toEqual({ ok: true, value: null });
    expect(parseAiLimitInput('0')).toEqual({ ok: true, value: 0 });
    expect(parseAiLimitInput(' 300 ')).toEqual({ ok: true, value: 300 });
    for (const bad of ['-1', 'abc', '2,5', '1e3']) {
      expect(parseAiLimitInput(bad)).toEqual({ ok: false });
    }
    expect(parseAiLimitInput('1001', 1000)).toEqual({ ok: false });
  });

  it('el propio manda sobre el del plan y este sobre el general; los extras suman', () => {
    const base = { planLimits: { pro: 500 }, planSlug: 'pro', general: 300 };
    expect(effectiveAiMonthlyLimit({ ...base, tenantLimit: null })).toBe(500);
    expect(effectiveAiMonthlyLimit({ ...base, tenantLimit: 10, extra: 500 })).toBe(510);
    expect(effectiveAiMonthlyLimit({ ...base, tenantLimit: 0 })).toBe(0);
    expect(effectiveAiMonthlyLimit({ ...base, tenantLimit: null, planSlug: 'basic' })).toBe(300);
    expect(
      effectiveAiMonthlyLimit({ ...base, tenantLimit: null, planSlug: 'basic', general: null }),
    ).toBeNull();
  });

  it('el API admite vacío (null) y 0, y exige una clave entera', () => {
    const ok = UpdatePlatformAiSettingsSchema.parse({
      monthlyQueryLimit: null,
      webVisitorDailyLimit: 0,
      apiKey: '',
    });
    expect(ok).toMatchObject({ monthlyQueryLimit: null, webVisitorDailyLimit: 0 });
    expect(UpdatePlatformAiSettingsSchema.safeParse({ apiKey: 'sk-ant-corta' }).success).toBe(
      false,
    );
  });
});

describe('paquetes de IA: suman al límite como «IA ampliada»', () => {
  const pack: AiReplyPackDto = {
    addonId: 'a1',
    slug: 'addon-whatsapp-replies',
    name: 'Respuestas de WhatsApp ampliadas',
    replies: 500,
    priceMonthly: 15,
    quantity: 0,
    suspended: false,
  };

  it('sin tope no cambian nada; con 0, el negocio tiene justo lo comprado', () => {
    const base = { planLimits: { basic: 0 }, planSlug: 'starter', general: 300 };
    // Propio, de su plan o general, más los paquetes.
    expect(effectiveAiMonthlyLimit({ ...base, tenantLimit: null, extra: 1000 })).toBe(1300);
    expect(effectiveAiMonthlyLimit({ ...base, tenantLimit: 50, extra: 500 })).toBe(550);
    // 0 = bloqueado… salvo lo que compre.
    expect(effectiveAiMonthlyLimit({ ...base, tenantLimit: 0, extra: 0 })).toBe(0);
    expect(effectiveAiMonthlyLimit({ ...base, tenantLimit: 0, extra: 500 })).toBe(500);
    expect(
      effectiveAiMonthlyLimit({ ...base, tenantLimit: null, planSlug: 'basic', extra: 500 }),
    ).toBe(500);
    // Vacío = sin tope: el paquete no lo convierte en un límite.
    expect(
      effectiveAiMonthlyLimit({ ...base, tenantLimit: null, general: null, extra: 500 }),
    ).toBeNull();
  });

  it('lee los límites por plan guardados y descarta lo que no es un entero desde 0', () => {
    expect(parseAiPlanLimits({ pro: 500, basic: 0, raro: -1, texto: '9', medio: 2.5 })).toEqual({
      pro: 500,
      basic: 0,
    });
    expect(parseAiPlanLimits(null)).toEqual({});
    expect(parseAiPlanLimits([1, 2])).toEqual({});
    expect(UpdatePlatformWhatsappAiSchema.safeParse({ planLimits: { pro: 0 } }).success).toBe(true);
    expect(UpdatePlatformWhatsappAiSchema.safeParse({ planLimits: { pro: -1 } }).success).toBe(
      false,
    );
  });

  it('se ofrece desde el 80 % y nunca sin tope', () => {
    expect(aiPackWorthOffering(79, 100)).toBe(false);
    expect(aiPackWorthOffering(80, 100)).toBe(true);
    expect(aiPackWorthOffering(100, 100)).toBe(true);
    expect(aiPackWorthOffering(0, 0)).toBe(true);
    expect(aiPackWorthOffering(10_000, null)).toBe(false);
  });

  it('lleva a contratarlo en Suscripción; con uno ya contratado, a soporte; suspendido, a nada', () => {
    expect(aiPackHref(pack)).toBe('/settings/saas-billing?extra=addon-whatsapp-replies#extras');
    const fresh = aiPackOffer(pack);
    expect(fresh?.href).toBe(aiPackHref(pack));
    expect(fresh?.text).toContain('«Respuestas de WhatsApp ampliadas» (+500 respuestas al mes)');
    const owned = aiPackOffer({ ...pack, quantity: 2 }, 'consultas');
    expect(owned?.href).toBe('/support');
    expect(owned?.text).toContain('+1000 consultas al mes');
    expect(aiPackOffer({ ...pack, quantity: 1, suspended: true })).toBeNull();
  });

  it('el catálogo de serie trae un paquete para WhatsApp y otro para el chat de la web', () => {
    const whatsapp = DEFAULT_SAAS_ADDONS.filter((a) => (a.grantsWhatsappReplies ?? 0) > 0);
    const web = DEFAULT_SAAS_ADDONS.filter((a) => (a.grantsWebChatReplies ?? 0) > 0);
    expect(whatsapp.map((a) => [a.slug, a.grantsWhatsappReplies, a.priceMonthly])).toEqual([
      ['addon-whatsapp-replies', 500, 15],
    ]);
    expect(web.map((a) => [a.slug, a.grantsWebChatReplies, a.priceMonthly])).toEqual([
      ['addon-web-chat-replies', 500, 15],
    ]);
    // No activan ninguna función ni tienen tope de unidades.
    for (const a of [...whatsapp, ...web]) {
      expect(a.feature).toBeNull();
      expect(a.maxQuantity).toBeUndefined();
    }
  });
});
