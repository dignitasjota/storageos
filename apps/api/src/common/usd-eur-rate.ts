import type { PrismaAdminService } from '../modules/database/prisma-admin.service';

/** El cambio por defecto de `platform_finance_settings.usd_eur_rate`. */
const DEFAULT_USD_EUR = 0.92;

/**
 * Euros por cada dólar, para pasar a euros el coste de la IA. Es uno solo para
 * toda la plataforma: el de Finanzas (Asistente IA, IA de WhatsApp y margen).
 */
export async function loadUsdEurRate(admin: PrismaAdminService): Promise<number> {
  const row = await admin.platformFinanceSettings.findFirst({ select: { usdEurRate: true } });
  return row ? Number(row.usdEurRate) : DEFAULT_USD_EUR;
}
