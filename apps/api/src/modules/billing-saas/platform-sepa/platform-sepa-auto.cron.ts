import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { claimDailyCronRun } from '../../../common/cron-claim';
import { PrismaAdminService } from '../../database/prisma-admin.service';

import { PlatformSepaMandateService } from './platform-sepa-mandate.service';
import { PlatformSepaRemittanceService } from './platform-sepa-remittance.service';
import { PlatformSepaRetentionService } from './platform-sepa-retention.service';

/**
 * Cada mañana (07:30, hora de España): caduca los mandatos de 36 meses sin
 * adeudos, salda las cuotas de 0 € (cupón), prepara la remesa sola si está
 * activado (los días elegidos), recuerda el último día para subirla al banco,
 * avisa de las remesas sin confirmar y de los mandatos que caducan en 60 días. Ligero y sin BullMQ: corre en
 * el API, como el escalado.
 */
@Injectable()
export class PlatformSepaAutoCron {
  private readonly logger = new Logger(PlatformSepaAutoCron.name);

  constructor(
    private readonly remittances: PlatformSepaRemittanceService,
    private readonly admin: PrismaAdminService,
    private readonly retention: PlatformSepaRetentionService,
    private readonly mandates: PlatformSepaMandateService,
  ) {}

  @Cron('30 7 * * *', { name: 'platform-sepa.auto-prepare', timeZone: 'Europe/Madrid' })
  async daily(): Promise<void> {
    try {
      if (!(await claimDailyCronRun(this.admin, 'platform-sepa.auto-prepare'))) return;
      await this.remittances.autoPrepare();
    } catch (err) {
      this.logger.error(`Remesa automática falló: ${(err as Error).message}`);
    }
    try {
      // Mandatos sin cobros que caducan en 60 días: aviso al tenant y al admin.
      await this.mandates.notifyExpiringMandates();
    } catch (err) {
      this.logger.error(`Aviso de caducidad de mandatos falló: ${(err as Error).message}`);
    }
  }

  /**
   * Cada madrugada (04:40, hora de España): borra la prueba de los mandatos de
   * tenants anonimizados cuando pasan sus 14 meses y los ficheros de las
   * remesas de hace más de 14 meses (cifra antes los que siguieran en claro).
   */
  @Cron('40 4 * * *', { name: 'platform-sepa.evidence-purge', timeZone: 'Europe/Madrid' })
  async evidencePurge(): Promise<void> {
    try {
      if (!(await claimDailyCronRun(this.admin, 'platform-sepa.evidence-purge'))) return;
      await this.retention.run();
    } catch (err) {
      this.logger.error(`Retención SEPA falló: ${(err as Error).message}`);
    }
  }
}
