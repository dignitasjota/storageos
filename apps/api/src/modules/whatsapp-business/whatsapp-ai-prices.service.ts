import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { WhatsappModelPriceSchema, type WhatsappModelPriceDto } from '@storageos/shared';

import { setCustomAiPrices } from '../../common/ai-pricing';
import { PrismaAdminService } from '../database/prisma-admin.service';

/** Otra réplica o el worker se enteran de un cambio como mucho un minuto tarde. */
const REFRESH_MS = 60_000;

/** Los precios escritos a mano que hay guardados (jsonb), validados. */
export function modelPricesOf(value: unknown): WhatsappModelPriceDto[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((v) => {
    const p = WhatsappModelPriceSchema.safeParse(v);
    if (!p.success) return [];
    const { model, inputPerMTokUsd, outputPerMTokUsd } = p.data;
    return inputPerMTokUsd === null || outputPerMTokUsd === null
      ? []
      : [{ model, inputPerMTokUsd, outputPerMTokUsd }];
  });
}

/**
 * Lleva a `ai-pricing` los precios por millón de tokens que el super admin ha
 * escrito para modelos sin precio conocido, para que Uso, Finanzas y los avisos
 * de gasto valoren igual que la página de IA de WhatsApp.
 */
@Injectable()
export class WhatsappAiPricesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WhatsappAiPricesService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly admin: PrismaAdminService) {}

  async onModuleInit(): Promise<void> {
    await this.refresh();
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async refresh(): Promise<void> {
    try {
      const row = await this.admin.platformWhatsappAiSettings.findFirst({
        select: { modelPrices: true },
      });
      setCustomAiPrices(modelPricesOf(row?.modelPrices));
    } catch (err) {
      this.logger.warn(`precios de IA: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
