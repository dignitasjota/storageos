import { randomBytes } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';

import { CryptoService } from '../../../common/crypto/crypto.service';
import { formatDateLong, formatEur } from '../../../common/format';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { EmailService } from '../../email/email.service';
import { buildPain008, type Pain008Transaction } from '../../sepa/sepa-pain008';

import type { Prisma } from '@storageos/database';
import type { PlatformSepaInstallmentDto } from '@storageos/shared';

/** AAD fijo para el IBAN del acreedor de plataforma (sin scope de tenant). */
export const CREDITOR_AAD = 'platform-sepa-settings';
/** El fichero guardado lleva los IBAN completos: se guarda cifrado. */
const XML_AAD = 'platform-sepa-remittance-xml';
const XML_PREFIX = 'enc:';

type Db = PrismaAdminService | Prisma.TransactionClient;

export function newRemittanceMessageId(): string {
  const rand = randomBytes(6).toString('hex').toUpperCase().slice(0, 6);
  return `REM-SAAS-${Date.now().toString(36).toUpperCase()}-${rand}`;
}

/** Texto del concepto del adeudo (RmtInf). */
export function debitConcept(periodCovered: Date, periods: number): string {
  const from = periodCovered.toISOString().slice(0, 10);
  return periods > 1
    ? `Suscripcion TrasterOS ${periods} cuotas desde ${from}`
    : `Suscripcion TrasterOS ${from}`;
}

export function parseInstallments(raw: unknown): PlatformSepaInstallmentDto[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
    .map((r) => ({
      date: String(r.date ?? ''),
      amount: Number(r.amount ?? 0),
      discount: Number(r.discount ?? 0),
    }));
}

/**
 * Adeudos de las remesas SEPA de la plataforma que aún no se han cobrado: el
 * fichero (cifrado), quitarlos cuando el tenant se da de baja, cambia de forma
 * de pago o de cuenta, y los avisos que eso lleva. Sin dependencias del resto
 * de la facturación para que lo puedan usar `BillingSaasService` y el mandato.
 */
@Injectable()
export class PlatformSepaDebitsService {
  private readonly logger = new Logger(PlatformSepaDebitsService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly crypto: CryptoService,
    private readonly email: EmailService,
  ) {}

  encryptXml(xml: string): string {
    return `${XML_PREFIX}${this.crypto.encryptString(xml, XML_AAD)}`;
  }

  /** El fichero guardado (las remesas antiguas se guardaron sin cifrar). */
  decryptXml(stored: string): string {
    return stored.startsWith(XML_PREFIX)
      ? this.crypto.decryptString(stored.slice(XML_PREFIX.length), XML_AAD)
      : stored;
  }

  /**
   * Genera el fichero con los adeudos pendientes de una remesa. Descifra todo
   * antes de devolver nada: si falla, no se escribe a medias.
   */
  async buildXml(
    db: Db,
    remittance: { messageId: string; collectionDate: Date },
    itemIds: string[],
  ): Promise<{ xml: string; count: number; totalCents: number }> {
    const settings = await db.platformSepaSettings.findFirst();
    if (!settings?.creditorIbanEncrypted) throw new Error('platform_sepa_not_configured');
    const items = await db.platformSepaRemittanceItem.findMany({
      where: { id: { in: itemIds } },
      include: {
        mandate: true,
        tenant: { select: { name: true } },
      },
      orderBy: { id: 'asc' },
    });
    const txs: Pain008Transaction[] = items.map((i) => ({
      endToEndId: i.endToEndId,
      amountCents: i.amount,
      mandateReference: i.mandate.reference,
      mandateSignedDate: i.mandate.signedAt.toISOString().slice(0, 10),
      sequenceType: i.sequenceType as 'FRST' | 'RCUR',
      // El titular que firmó el mandato (antes, el nombre comercial del tenant).
      debtorName: i.mandate.debtorName || i.tenant.name,
      debtorIban: this.crypto.decryptString(i.mandate.ibanEncrypted, i.tenantId),
      debtorBic: i.mandate.bic,
      remittanceInfo: debitConcept(i.periodCovered, i.periods),
    }));
    const xml = buildPain008({
      messageId: remittance.messageId,
      creditor: {
        name: settings.creditorName,
        creditorId: settings.creditorId,
        iban: this.crypto.decryptString(settings.creditorIbanEncrypted, CREDITOR_AAD),
        bic: settings.creditorBic,
      },
      collectionDate: remittance.collectionDate.toISOString().slice(0, 10),
      transactions: txs,
    });
    return {
      xml,
      count: items.length,
      totalCents: items.reduce((s, i) => s + i.amount, 0),
    };
  }

  /**
   * Quita los adeudos pendientes de un tenant de las remesas sin confirmar
   * (baja, cambio de forma de pago, pago por otra vía, mandato cancelado). Con
   * `fromPeriod`, solo los de cuotas desde esa fecha. Cada remesa afectada se
   * regenera (otro identificador de fichero) y el super admin recibe el aviso:
   * si ya subió el fichero al banco, tiene que anular ese adeudo allí.
   */
  async removePendingForTenant(
    tenantId: string,
    reason: string,
    opts: { fromPeriod?: Date; notifyTenant?: boolean } = {},
  ): Promise<number> {
    const items = await this.admin.platformSepaRemittanceItem.findMany({
      where: {
        tenantId,
        itemStatus: 'pending',
        remittance: { status: 'generated' },
        ...(opts.fromPeriod ? { periodCovered: { gte: opts.fromPeriod } } : {}),
      },
      select: { id: true },
    });
    let removed = 0;
    for (const i of items) {
      if (await this.removeItem(i.id, reason, { notifyTenant: opts.notifyTenant ?? true })) {
        removed++;
      }
    }
    return removed;
  }

  /**
   * Quita un adeudo de una remesa sin confirmar y regenera su fichero. Devuelve
   * false si ya no estaba pendiente (otro lo quitó o se confirmó).
   */
  async removeItem(
    itemId: string,
    reason: string,
    opts: { notifyTenant?: boolean } = {},
  ): Promise<boolean> {
    const result = await this.admin.$transaction(
      async (tx) => {
        const row = await tx.platformSepaRemittanceItem.findUnique({
          where: { id: itemId },
          include: { remittance: true, tenant: { select: { name: true } } },
        });
        if (!row || row.itemStatus !== 'pending' || row.remittance.status !== 'generated') {
          return null;
        }
        // La remesa queda bloqueada: dos quitas a la vez no se pisan el fichero.
        await tx.$queryRaw`SELECT id FROM platform_sepa_remittances WHERE id = ${row.remittanceId}::uuid FOR UPDATE`;
        const claimed = await tx.platformSepaRemittanceItem.updateMany({
          where: { id: itemId, itemStatus: 'pending' },
          data: { itemStatus: 'cancelled', removedReason: reason.slice(0, 300) },
        });
        if (claimed.count === 0) return null;
        const left = await tx.platformSepaRemittanceItem.findMany({
          where: { remittanceId: row.remittanceId, itemStatus: 'pending' },
          select: { id: true },
        });
        const now = new Date();
        if (left.length === 0) {
          // Sin adeudos, la remesa ya no tiene nada que presentar.
          await tx.platformSepaRemittance.update({
            where: { id: row.remittanceId },
            data: { status: 'cancelled', itemCount: 0, totalAmount: 0, fileChangedAt: now },
          });
          return { row, emptied: true };
        }
        const messageId = newRemittanceMessageId();
        const { xml, count, totalCents } = await this.buildXml(
          tx,
          { messageId, collectionDate: row.remittance.collectionDate },
          left.map((l) => l.id),
        );
        await tx.platformSepaRemittance.update({
          where: { id: row.remittanceId },
          data: {
            messageId,
            xml: this.encryptXml(xml),
            itemCount: count,
            totalAmount: totalCents,
            fileChangedAt: now,
          },
        });
        return { row, emptied: false };
      },
      { timeout: 20_000 },
    );
    if (!result) return false;
    const { row, emptied } = result;
    const amount = formatEur(row.amount / 100);
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'platform_sepa.item_removed',
          title: `Adeudo quitado de la remesa «${row.remittance.name}»: ${row.tenant.name} (${amount})`,
          body: `${reason}. ${
            emptied
              ? 'La remesa se ha quedado sin adeudos y se ha cancelado.'
              : 'El fichero se ha generado de nuevo sin ese adeudo.'
          } Si ya lo subiste al banco, anula allí el adeudo ${row.endToEndId}.`,
          link: `/admin/platform-sepa/remittances?id=${row.remittanceId}`,
        },
      })
      .catch(() => undefined);
    if (opts.notifyTenant) {
      await this.noticeTenant(row.tenantId, `Ya no se cargará ${amount} en tu cuenta`, [
        `El cargo de ${amount} del ${formatDateLong(new Date(`${row.remittance.collectionDate.toISOString().slice(0, 10)}T12:00:00Z`))} por tu suscripción a TrasterOS que te anunciamos no se va a hacer.`,
        `Motivo: ${reason}.`,
      ]);
    }
    return true;
  }

  /** Destinatarios de los avisos del adeudo: email de facturación y propietarios. */
  async recipients(tenantId: string): Promise<string[]> {
    const [tenant, owners] = await Promise.all([
      this.admin.tenant.findUnique({ where: { id: tenantId }, select: { billingEmail: true } }),
      this.admin.user.findMany({
        where: { tenantId, role: 'owner', isActive: true, emailVerifiedAt: { not: null } },
        select: { email: true },
      }),
    ]);
    const all = [tenant?.billingEmail ?? '', ...owners.map((o) => o.email)]
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    return [...new Set(all)];
  }

  /** Envía un aviso de la domiciliación; devuelve las direcciones a las que salió. */
  async send(
    to: string[],
    subject: string,
    lines: string[],
    tenantId?: string,
    kind: 'sepa_prenotice' | 'payment_pending' = 'sepa_prenotice',
  ): Promise<string[]> {
    const delivered: string[] = [];
    for (const email of to) {
      const res = await this.email.sendRendered({
        to: email,
        kind,
        ...(tenantId ? { aboutTenantId: tenantId } : {}),
        subject,
        html: lines.map((l) => `<p>${escapeHtml(l)}</p>`).join(''),
        text: lines.join('\n\n'),
      });
      if (!res.suppressed) delivered.push(email);
    }
    return delivered;
  }

  /**
   * Correo a los emails de «Alertas al admin» sobre la domiciliación (remesa
   * preparada, último día para subirla, mandatos que caducan). Best-effort.
   */
  async noticeAdmins(subject: string, lines: string[]): Promise<number> {
    try {
      const s = await this.admin.platformAlertSettings.findFirst({ select: { alertEmail: true } });
      const to = [
        ...new Set(
          (s?.alertEmail ?? '')
            .split(',')
            .map((e) => e.trim().toLowerCase())
            .filter(Boolean),
        ),
      ];
      let sent = 0;
      for (const email of to) {
        const res = await this.email.sendRendered({
          to: email,
          kind: 'admin_alert',
          aboutTenantId: null,
          subject,
          html: lines.map((l) => `<p>${escapeHtml(l)}</p>`).join(''),
          text: lines.join('\n\n'),
        });
        if (!res.suppressed) sent++;
      }
      return sent;
    } catch (err) {
      this.logger.warn(
        `[platform-sepa] aviso por correo al admin falló: ${err instanceof Error ? err.message : err}`,
      );
      return 0;
    }
  }

  /** Correo al tenant sobre su domiciliación (best-effort). */
  async noticeTenant(tenantId: string, subject: string, lines: string[]): Promise<number> {
    try {
      // Todos son avisos sobre el cobro de la cuota (no preavisos de un adeudo) y
      // dicen de qué tenant son (Correos enviados y su historial).
      return (
        await this.send(
          await this.recipients(tenantId),
          subject,
          lines,
          tenantId,
          'payment_pending',
        )
      ).length;
    } catch (err) {
      this.logger.warn(
        `[platform-sepa] aviso al tenant ${tenantId} falló: ${err instanceof Error ? err.message : err}`,
      );
      return 0;
    }
  }
}

export function escapeHtml(v: string): string {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
