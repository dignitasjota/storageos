import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { todayInTimezone } from '../../common/format';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { PlatformAlertsService } from './platform-alerts.service';
import { runOnceADay } from './run-once-a-day';

/** Horas de margen tras la elegida para mandar el aviso del día si no salió. */
export const DAILY_RECOVERY_HOURS = 4;

/**
 * ¿Toca el aviso diario a esta hora? Desde la elegida y unas horas más: así no
 * se pierde si el API se reiniciaba, el proveedor fallaba o la hora no existe
 * ese día (cambio de hora de marzo).
 */
export function isDailyAlertHour(hour: number, dailyHour: number): boolean {
  return hour >= dailyHour && hour <= dailyHour + DAILY_RECOVERY_HOURS;
}

/**
 * Evalúa las alertas de plataforma y envía el aviso diario a la hora elegida
 * (hora de España; 07:00 por defecto). Corre cada hora.
 */
@Injectable()
export class PlatformAlertsCron {
  private readonly logger = new Logger(PlatformAlertsCron.name);

  constructor(
    private readonly alerts: PlatformAlertsService,
    private readonly admin: PrismaAdminService,
  ) {}

  @Cron('0 * * * *', { name: 'platform-alerts.daily', timeZone: 'Europe/Madrid' })
  async run(): Promise<void> {
    await this.tick(new Date());
  }

  async tick(now: Date): Promise<void> {
    try {
      const settings = await this.alerts.getSettings();
      const hour = Number(
        new Intl.DateTimeFormat('en-GB', {
          timeZone: 'Europe/Madrid',
          hour: '2-digit',
          hourCycle: 'h23',
        }).format(now),
      );
      if (!isDailyAlertHour(hour, settings.dailyHour)) return;
      // El día es el de España, no el UTC (a la 01:00 aún es «ayer» en UTC).
      const day = todayInTimezone('Europe/Madrid', now);
      await runOnceADay(this.admin, 'platform-alerts.daily', day, async () => {
        const res = await this.alerts.evaluateAndNotify();
        return res.reason !== 'delivery_failed';
      });
    } catch (err) {
      this.logger.error(`platform-alerts.daily fallo: ${(err as Error).message}`);
    }
  }
}
