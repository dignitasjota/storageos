import { Injectable, Logger } from '@nestjs/common';

import { PrismaAdminService } from '../../database/prisma-admin.service';

import { PlatformSepaDebitsService } from './platform-sepa-debits.service';

/**
 * Meses que se conserva la prueba de un adeudo SEPA: el deudor puede pedir a su
 * banco la devolución de un adeudo autorizado hasta 8 semanas después del cargo
 * y de uno no autorizado hasta 13 meses (Reglamento 260/2012 y Ley de
 * Servicios de Pago). Un mes de margen.
 */
export const PLATFORM_SEPA_EVIDENCE_MONTHS = 14;

export interface PlatformSepaRetentionResult {
  /** Mandatos de tenants anonimizados cuya prueba se ha borrado. */
  mandatesPurged: number;
  /** Ficheros de remesas borrados (14 meses después del cargo). */
  xmlPurged: number;
  /** Ficheros antiguos que seguían en claro y se han cifrado. */
  xmlEncrypted: number;
}

/**
 * Retención de los datos personales de la domiciliación SEPA de la plataforma:
 *  - La prueba del mandato de un tenant anonimizado (texto firmado, huella,
 *    firma, evidencia, IBAN cifrado, titular y destinatarios de los preavisos)
 *    se guarda sin enseñarla hasta `evidence_purge_after` y luego se borra.
 *  - El fichero de cada remesa (IBAN completo y nombre de cada deudor) se
 *    borra a los 14 meses de la fecha de cargo; los generados antes de que se
 *    guardaran cifrados se cifran en la primera pasada.
 * Lo llama la tarea diaria `platform-sepa.evidence-purge` (04:40 de España).
 */
@Injectable()
export class PlatformSepaRetentionService {
  private readonly logger = new Logger(PlatformSepaRetentionService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly debits: PlatformSepaDebitsService,
  ) {}

  async run(now: Date = new Date()): Promise<PlatformSepaRetentionResult> {
    const mandatesPurged = await this.purgeMandates(now);
    const xmlPurged = await this.purgeOldFiles(now);
    const xmlEncrypted = await this.encryptPlainFiles();
    if (mandatesPurged + xmlPurged + xmlEncrypted > 0) {
      this.logger.log(
        `Retención SEPA: ${mandatesPurged} pruebas de mandato borradas, ${xmlPurged} ficheros borrados, ${xmlEncrypted} cifrados`,
      );
    }
    return { mandatesPurged, xmlPurged, xmlEncrypted };
  }

  private async purgeMandates(now: Date): Promise<number> {
    const due = await this.admin.platformSepaMandate.findMany({
      where: { evidencePurgeAfter: { lte: now }, evidencePurgedAt: null },
      select: { id: true },
    });
    if (due.length === 0) return 0;
    const ids = due.map((m) => m.id);
    await this.admin.$transaction([
      this.admin.platformSepaMandate.updateMany({
        where: { id: { in: ids } },
        data: {
          evidencePurgedAt: now,
          ibanEncrypted: '',
          bic: null,
          debtorName: null,
          debtorAddress: null,
          debtorPostalCode: null,
          debtorCity: null,
          signerName: null,
          signerEmail: null,
          signerUserId: null,
          signatureImage: null,
          typedSignature: null,
          documentText: null,
          signedIp: null,
          signedUserAgent: null,
        },
      }),
      // A quién se mandó cada preaviso (emails del equipo del tenant).
      this.admin.platformSepaRemittanceItem.updateMany({
        where: { mandateId: { in: ids }, prenoticeRecipients: { not: null } },
        data: { prenoticeRecipients: null },
      }),
    ]);
    return ids.length;
  }

  private async purgeOldFiles(now: Date): Promise<number> {
    const limit = new Date(now);
    limit.setUTCMonth(limit.getUTCMonth() - PLATFORM_SEPA_EVIDENCE_MONTHS);
    const res = await this.admin.platformSepaRemittance.updateMany({
      where: { collectionDate: { lt: limit }, xml: { not: null } },
      data: { xml: null, xmlPurgedAt: now },
    });
    return res.count;
  }

  /** Los ficheros generados antes de guardarse cifrados (prefijo `enc:`). */
  private async encryptPlainFiles(): Promise<number> {
    const plain = await this.admin.platformSepaRemittance.findMany({
      where: { xml: { not: null }, NOT: { xml: { startsWith: 'enc:' } } },
      select: { id: true, xml: true },
      take: 200,
    });
    let done = 0;
    for (const r of plain) {
      if (!r.xml) continue;
      const res = await this.admin.platformSepaRemittance.updateMany({
        // Solo si nadie lo ha cambiado entretanto (sin pisar una regeneración).
        where: { id: r.id, xml: r.xml },
        data: { xml: this.debits.encryptXml(r.xml) },
      });
      done += res.count;
    }
    return done;
  }
}
