import { createHash, randomBytes } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  buildSepaMandateDocument,
  isSepaMandateExpired,
  mandateExpiryNotice,
  sepaMandateExpiresOn,
  sepaMandateText,
  type CreatePlatformSepaMandateInput,
  type PlatformSepaMandateDto,
  type PlatformSepaMandateRowDto,
  type PlatformSepaMandateTermsDto,
} from '@storageos/shared';

import { CryptoService } from '../../../common/crypto/crypto.service';
import { formatDateLong, formatEur, todayInTimezone } from '../../../common/format';
import { assertRecoveryWriteAllowed } from '../../../common/recovery/recovery-charge-guard';
import {
  parseStoredDocument,
  renderMandateHtml,
} from '../../../common/sepa-mandate/sepa-mandate-html';
import { SepaMandatePdfService } from '../../../common/sepa-mandate/sepa-mandate-pdf.service';
import { AuditService } from '../../auth/audit.service';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { assertTenantFiscalData } from '../tenant-fiscal-data';

import { PlatformSepaDebitsService } from './platform-sepa-debits.service';

import type { PlatformSepaMandate } from '@storageos/database';

function rand(n = 8): string {
  return randomBytes(n).toString('hex').toUpperCase().slice(0, n);
}

const iso = (d: Date): string => d.toISOString().slice(0, 10);

/** La firma dibujada solo puede ser una imagen PNG o JPEG (nada de SVG). */
const SIGNATURE_IMAGE_RE = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/;

interface RequestMeta {
  ipAddress?: string | null;
  userAgent?: string | null;
}

/**
 * Mandato SEPA por el que un TENANT autoriza a la plataforma a domiciliar su
 * cuota de suscripción en su propia cuenta (el tenant es el deudor). Sin RLS
 * (tabla de plataforma, scopeada por `tenantId` explícito).
 *
 * Autoservicio: el propio tenant da su IBAN y **firma la orden de
 * domiciliación** en su panel (firma dibujada o escrita), con la constancia que
 * exige el contrato de adeudos del banco (4.3) y el preaviso pactado (4.1). El
 * admin solo puede leerlo, descargarlo o cancelarlo; nunca crearlo en su nombre.
 * Los mandatos cancelados, sustituidos o caducados se conservan (con su texto,
 * su firma y su PDF): el deudor puede reclamar un adeudo hasta 13 meses después.
 */
@Injectable()
export class PlatformSepaMandateService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly crypto: CryptoService,
    private readonly pdf: SepaMandatePdfService,
    private readonly audit: AuditService,
    private readonly debits: PlatformSepaDebitsService,
  ) {}

  /** ¿Lleva 36 meses sin adeudos? (aunque la tarea diaria aún no lo haya marcado). */
  private expiredByDate(m: PlatformSepaMandate): boolean {
    return isSepaMandateExpired(
      m.lastCollectedAt ? iso(m.lastCollectedAt) : null,
      iso(m.signedAt),
      iso(todayInTimezone('Europe/Madrid')),
    );
  }

  private toDto(m: PlatformSepaMandate): PlatformSepaMandateDto {
    const status =
      m.status === 'active' && this.expiredByDate(m)
        ? 'expired'
        : (m.status as PlatformSepaMandateDto['status']);
    return {
      id: m.id,
      tenantId: m.tenantId,
      reference: m.reference,
      ibanLast4: m.ibanLast4,
      bic: m.bic,
      signedAt: iso(m.signedAt),
      sequenceType: m.sequenceType as 'FRST' | 'RCUR',
      status,
      lastCollectedAt: m.lastCollectedAt ? iso(m.lastCollectedAt) : null,
      expiresOn: sepaMandateExpiresOn(
        m.lastCollectedAt ? iso(m.lastCollectedAt) : null,
        iso(m.signedAt),
      ),
      signatureStatus: m.signatureStatus as PlatformSepaMandateDto['signatureStatus'],
      // Tenant anonimizado: la prueba se conserva sin enseñarla.
      signedByName: m.evidencePurgeAfter ? null : m.signerName,
      signedAtTimestamp: m.signedAtTs?.toISOString() ?? null,
      createdAt: m.createdAt.toISOString(),
      cancelledAt: m.cancelledAt?.toISOString() ?? null,
      cancelledBy: m.cancelledBy,
      hasDocument: m.signatureStatus === 'signed' && !!m.documentText && !!m.signedAtTs,
      evidenceRetainedUntil:
        m.evidencePurgeAfter && !m.evidencePurgedAt ? iso(m.evidencePurgeAfter) : null,
      evidencePurgedAt: m.evidencePurgedAt?.toISOString() ?? null,
      replaced: !!m.replacedById,
      newAccountRequestedAt: m.newAccountRequestedAt?.toISOString() ?? null,
    };
  }

  async getMandate(tenantId: string): Promise<PlatformSepaMandateDto | null> {
    const row = await this.admin.platformSepaMandate.findFirst({
      where: { tenantId, status: 'active' },
      orderBy: { createdAt: 'desc' },
    });
    return row ? this.toDto(row) : null;
  }

  /** Todos los mandatos del tenant (también cancelados, sustituidos y caducados). */
  async listMandates(tenantId: string): Promise<PlatformSepaMandateDto[]> {
    const rows = await this.admin.platformSepaMandate.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r) => this.toDto(r));
  }

  /** Mandato firmado y vigente (no caducado por 36 meses sin adeudos). */
  async hasActiveMandate(tenantId: string): Promise<boolean> {
    const row = await this.admin.platformSepaMandate.findFirst({
      where: { tenantId, status: 'active', signatureStatus: { in: ['signed', 'external'] } },
    });
    return !!row && !this.expiredByDate(row);
  }

  /**
   * Acreedor (la plataforma) completo y con la domiciliación activada, o null.
   * Con la domiciliación desactivada no se puede firmar: nadie presentaría el
   * adeudo y, con el mandato firmado, la cuota no se reclamaría.
   */
  private async creditor() {
    const s = await this.admin.platformSepaSettings.findFirst();
    if (
      !s?.enabled ||
      !s.creditorIbanEncrypted ||
      !s.creditorName ||
      !s.creditorId ||
      !s.creditorAddress ||
      !s.creditorPostalCode ||
      !s.creditorCity
    ) {
      return null;
    }
    return {
      creditor: {
        name: s.creditorName,
        creditorId: s.creditorId,
        address: s.creditorAddress,
        postalCode: s.creditorPostalCode,
        city: s.creditorCity,
        country: s.creditorCountry,
      },
      prenoticeDays: s.prenoticeDays,
    };
  }

  private pendingDebits(tenantId: string): Promise<number> {
    return this.admin.platformSepaRemittanceItem.count({
      where: { tenantId, itemStatus: 'pending', remittance: { status: 'generated' } },
    });
  }

  /** El adeudo ya anunciado del tenant (si lo hay): importe, fecha y cuenta. */
  private async pendingDebitInfo(
    tenantId: string,
  ): Promise<{ amount: number; collectionDate: string; ibanLast4: string } | null> {
    const item = await this.admin.platformSepaRemittanceItem.findFirst({
      where: { tenantId, itemStatus: 'pending', remittance: { status: 'generated' } },
      include: {
        remittance: { select: { collectionDate: true } },
        mandate: { select: { ibanLast4: true } },
      },
      orderBy: { id: 'desc' },
    });
    return item
      ? {
          amount: item.amount / 100,
          collectionDate: iso(item.remittance.collectionDate),
          ibanLast4: item.mandate.ibanLast4,
        }
      : null;
  }

  /** Lo que muestra el panel del tenant antes de firmar: acreedor, preaviso y sus datos. */
  async terms(tenantId: string): Promise<PlatformSepaMandateTermsDto> {
    const [c, tenant, pending, active] = await Promise.all([
      this.creditor(),
      this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: {
          name: true,
          status: true,
          billingLegalName: true,
          billingAddress: true,
          billingPostalCode: true,
          billingCity: true,
          country: true,
        },
      }),
      this.pendingDebitInfo(tenantId),
      this.admin.platformSepaMandate.findFirst({
        where: { tenantId, status: 'active' },
        orderBy: { createdAt: 'desc' },
        select: { newAccountRequestedAt: true },
      }),
    ]);
    const cancelled = tenant?.status === 'cancelled';
    return {
      available: !!c && !cancelled,
      unavailableReason: cancelled ? 'tenant_cancelled' : !c ? 'disabled' : null,
      pendingDebit: !!pending,
      pendingDebitInfo: pending,
      newAccountRequestedAt: active?.newAccountRequestedAt?.toISOString() ?? null,
      creditor: c?.creditor ?? null,
      prenoticeDays: c?.prenoticeDays ?? 5,
      debtor: {
        name: tenant?.billingLegalName || tenant?.name || '',
        address: tenant?.billingAddress ?? '',
        postalCode: tenant?.billingPostalCode ?? '',
        city: tenant?.billingCity ?? '',
        country: tenant?.country || 'ES',
      },
    };
  }

  /** Alta/reemplazo del mandato, firmado por el tenant (autoservicio). */
  async createMandate(
    tenantId: string,
    userId: string,
    input: CreatePlatformSepaMandateInput,
    meta: RequestMeta = {},
  ): Promise<PlatformSepaMandateDto> {
    assertRecoveryWriteAllowed('crear un mandato SEPA de la plataforma');
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true, status: true },
    });
    if (tenant?.status === 'cancelled') {
      throw new BadRequestException({
        code: 'tenant_cancelled',
        message:
          'Tu cuenta está dada de baja y no se puede domiciliar la cuota. Si quieres volver, contacta con nosotros.',
      });
    }
    const c = await this.creditor();
    if (!c) {
      throw new BadRequestException({
        code: 'platform_sepa_not_available',
        message: 'La domiciliación de la suscripción no está disponible ahora mismo.',
      });
    }
    if (input.method === 'drawn' && !SIGNATURE_IMAGE_RE.test(input.signatureImage ?? '')) {
      throw new BadRequestException({
        code: 'invalid_signature_image',
        message: 'La firma dibujada no es una imagen válida. Vuelve a dibujarla.',
      });
    }
    // Sin razón social, NIF válido y domicilio, la factura saldría sin ellos.
    await assertTenantFiscalData(this.admin, tenantId);
    const signer = await this.admin.user.findUnique({
      where: { id: userId },
      select: { email: true },
    });
    const reference = `MND-${rand(12)}`;
    const now = new Date();
    const date = new Intl.DateTimeFormat('es-ES', {
      dateStyle: 'long',
      timeZone: 'Europe/Madrid',
    }).format(now);
    const debtor = {
      name: input.signerName,
      address: input.address,
      postalCode: input.postalCode,
      city: input.city,
      country: input.country,
    };
    const doc = buildSepaMandateDocument({
      reference,
      creditor: c.creditor,
      debtor,
      iban: input.iban,
      bic: input.bic || null,
      prenoticeDays: c.prenoticeDays,
      place: input.place,
      date,
    });
    const text = sepaMandateText(doc);
    const hash = createHash('sha256').update(`${text}\nIBAN: ${input.iban}`).digest('hex');
    const pendingBefore = await this.pendingDebitInfo(tenantId);
    const { created, replaced } = await this.admin.$transaction(async (tx) => {
      // Una firma a la vez por tenant (dos pestañas o dos personas): sin esto
      // quedaban varios mandatos activos.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`platform-sepa-mandate:${tenantId}`}::text))`;
      // Solo un mandato activo por tenant: el anterior queda sustituido. Un
      // adeudo ya anunciado se cobra todavía con él (se le dice al firmar y
      // queda en el registro): el mandato anterior apunta al nuevo y la
      // confirmación de la remesa lo acepta (no queda huérfano).
      const previous = await tx.platformSepaMandate.findMany({
        where: { tenantId, status: 'active' },
        select: { id: true },
      });
      await tx.platformSepaMandate.updateMany({
        where: { tenantId, status: 'active' },
        data: { status: 'cancelled', cancelledAt: now, cancelledBy: 'tenant' },
      });
      const prev = { count: previous.length };
      const row = await tx.platformSepaMandate.create({
        data: {
          tenantId,
          reference,
          ibanEncrypted: this.crypto.encryptString(input.iban, tenantId),
          ibanLast4: input.iban.slice(-4),
          bic: input.bic || null,
          // El mismo día que dice el documento (hora de España).
          signedAt: todayInTimezone('Europe/Madrid', now),
          // El preaviso que acepta al firmar: lo respetan todas sus remesas.
          prenoticeDays: c.prenoticeDays,
          sequenceType: 'FRST',
          status: 'active',
          signatureStatus: 'signed',
          debtorName: debtor.name,
          debtorAddress: debtor.address,
          debtorPostalCode: debtor.postalCode,
          debtorCity: debtor.city,
          debtorCountry: debtor.country,
          signerName: input.signerName,
          signerUserId: userId,
          signerEmail: signer?.email ?? null,
          signatureMethod: input.method,
          signatureImage: input.method === 'drawn' ? (input.signatureImage ?? null) : null,
          typedSignature: input.method === 'typed' ? (input.typedSignature ?? null) : null,
          documentText: text,
          documentHash: hash,
          signedIp: meta.ipAddress ?? null,
          signedUserAgent: meta.userAgent?.slice(0, 400) ?? null,
          signedAtTs: now,
        },
      });
      if (previous.length > 0) {
        await tx.platformSepaMandate.updateMany({
          where: { id: { in: previous.map((p) => p.id) } },
          data: { replacedById: row.id },
        });
      }
      return { created: row, replaced: prev.count > 0 };
    });
    // En prueba o en solo lectura, firmar es elegir cómo pagar: la cuota pasa a
    // domiciliarse (al vencer la prueba no queda en solo lectura, y desde el
    // solo lectura sale en cuanto se cobre la remesa).
    const switched = await this.admin.tenantSubscription.updateMany({
      where: {
        tenantId,
        billingMode: 'manual',
        stripeSubscriptionId: null,
        status: { in: ['trial', 'expired'] },
        tenant: { billingExempt: false },
      },
      data: { billingMode: 'sepa', billingCycle: 'monthly' },
    });
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      select: { billingMode: true },
    });
    await this.audit.write({
      tenantId,
      userId,
      action: replaced ? 'saas_billing.sepa_mandate_replaced' : 'saas_billing.sepa_mandate_signed',
      entityType: 'PlatformSepaMandate',
      entityId: created.id,
      changes: {
        reference,
        ibanLast4: created.ibanLast4,
        billingModeChangedToSepa: switched.count > 0,
        // El cargo ya anunciado se cobra en la cuenta anterior (lo vio al firmar).
        ...(replaced && pendingBefore
          ? {
              pendingDebitStaysOnPreviousAccount: {
                amount: pendingBefore.amount,
                collectionDate: pendingBefore.collectionDate,
                ibanLast4: pendingBefore.ibanLast4,
              },
            }
          : {}),
      },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
    const notDomiciled = sub?.billingMode !== 'sepa';
    if (replaced) {
      await this.debits.noticeTenant(
        tenantId,
        `Domiciliación cambiada a la cuenta terminada en ${created.ibanLast4}`,
        [
          `Hemos recibido la nueva orden de domiciliación de tu suscripción a TrasterOS: los próximos cargos irán a la cuenta terminada en ${created.ibanLast4}.`,
          ...(pendingBefore
            ? [
                `El cargo de ${formatEur(pendingBefore.amount)} del ${formatDateLong(new Date(`${pendingBefore.collectionDate}T12:00:00Z`))} ya estaba anunciado y se cobrará todavía en la cuenta terminada en ${pendingBefore.ibanLast4}.`,
              ]
            : []),
          'Si no has hecho tú este cambio, escríbenos desde Soporte en tu panel.',
        ],
      );
    }
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'platform_sepa.mandate_signed',
          title: `${tenant?.name ?? 'Un tenant'} ha firmado la domiciliación SEPA${replaced ? ' (cuenta nueva)' : ''}`,
          body: notDomiciled
            ? `Cuenta terminada en ${created.ibanLast4}. Su cuota aún no se domicilia: pásalo a SEPA desde su ficha.`
            : `Cuenta terminada en ${created.ibanLast4}. Su cuota se cobra por domiciliación.`,
          link: `/admin/tenants/${tenantId}?tab=payments`,
        },
      })
      .catch(() => undefined);
    return this.toDto(created);
  }

  /** PDF de un mandato firmado en el panel (el vigente, o uno anterior por su id). */
  async mandatePdf(
    tenantId: string,
    opts: { mandateId?: string; forTenant?: boolean; reason?: string } = {},
  ): Promise<{ filename: string; pdf: Buffer; retained: boolean }> {
    const m = await this.admin.platformSepaMandate.findFirst({
      where: opts.mandateId ? { id: opts.mandateId, tenantId } : { tenantId, status: 'active' },
      orderBy: { createdAt: 'desc' },
    });
    if (m?.evidencePurgedAt) {
      throw new NotFoundException({
        code: 'mandate_evidence_purged',
        message: 'La prueba de este mandato se borró al cumplirse 14 meses desde el último adeudo.',
      });
    }
    if (!m || m.signatureStatus !== 'signed' || !m.documentText || !m.signedAtTs) {
      throw new NotFoundException({
        code: 'mandate_document_not_found',
        message: 'No hay un mandato firmado en la app',
      });
    }
    // Tenant anonimizado: la prueba solo sale con un motivo (una reclamación
    // del adeudo), que queda en el registro de acciones.
    const retained = !!m.evidencePurgeAfter;
    if (retained && (opts.forTenant || !opts.reason || opts.reason.trim().length < 5)) {
      throw new BadRequestException({
        code: 'evidence_reason_required',
        message:
          'El tenant está anonimizado: para descargar la prueba del mandato indica el motivo (por ejemplo, la reclamación del adeudo).',
      });
    }
    const html = renderMandateHtml(parseStoredDocument(m.documentText), {
      signerName: m.signerName ?? '',
      method: m.signatureMethod ?? 'typed',
      signatureImage: m.signatureImage,
      typedSignature: m.typedSignature,
      signedAt: m.signedAtTs,
      ip: m.signedIp,
      userAgent: m.signedUserAgent,
      documentHash: m.documentHash ?? '',
      // El anexo para el acreedor (IBAN completo y cuenta que firmó) solo en la
      // copia del super admin.
      ...(opts.forTenant
        ? {}
        : {
            annex: {
              iban: this.crypto.decryptString(m.ibanEncrypted, tenantId),
              signerAccount:
                m.signerEmail ??
                (m.signerUserId
                  ? ((
                      await this.admin.user.findUnique({
                        where: { id: m.signerUserId },
                        select: { email: true },
                      })
                    )?.email ?? null)
                  : null),
            },
          }),
    });
    return {
      filename: `mandato-${m.reference}.pdf`,
      pdf: await this.pdf.render(html),
      retained,
    };
  }

  /**
   * Cancela el mandato activo del tenant.
   *  - El tenant: si la cuota se cobra por SEPA solo se puede cuando ese cambio
   *    vino de firmar el mandato en la prueba (o en solo lectura) y aún no se ha
   *    domiciliado nada con él: entonces la cuota vuelve al pago manual en la
   *    misma operación. Con un adeudo ya anunciado, no se puede.
   *  - El super admin (`by: 'admin'`): la cuota ya se ha pasado a pago manual;
   *    el adeudo que quedara en una remesa sin confirmar se quita.
   */
  async cancelMandate(
    tenantId: string,
    opts: { by: 'tenant' | 'admin'; userId?: string | null; reason?: string } = { by: 'tenant' },
  ): Promise<void> {
    assertRecoveryWriteAllowed('cancelar el mandato SEPA de la plataforma');
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      select: { billingMode: true, status: true, stripeSubscriptionId: true },
    });
    const mandate = await this.admin.platformSepaMandate.findFirst({
      where: { tenantId, status: 'active' },
      orderBy: { createdAt: 'desc' },
      select: { id: true, sequenceType: true, lastCollectedAt: true, ibanLast4: true },
    });
    if (!mandate) {
      throw new NotFoundException({
        code: 'mandate_not_found',
        message: 'No hay ningún mandato activo',
      });
    }
    let backToManual = false;
    if (opts.by === 'tenant') {
      if ((await this.pendingDebits(tenantId)) > 0) {
        throw new ConflictException({
          code: 'mandate_debit_pending',
          message:
            'Tienes un cargo ya anunciado por domiciliación. Podrás cancelar la domiciliación cuando se cobre.',
        });
      }
      if (sub?.billingMode === 'sepa') {
        const inTrial = sub.status === 'trial' || sub.status === 'expired';
        const used =
          mandate.sequenceType !== 'FRST' ||
          mandate.lastCollectedAt !== null ||
          (await this.admin.platformSepaRemittanceItem.count({
            where: {
              tenantId,
              mandateId: mandate.id,
              itemStatus: { in: ['pending', 'collected', 'bounced'] },
            },
          })) > 0;
        if (!inTrial || used || sub.stripeSubscriptionId) {
          throw new BadRequestException({
            code: 'mode_requires_mandate',
            message:
              'Tu cuota ya se domicilia con este mandato. Para cancelarlo, escríbenos desde Soporte.',
          });
        }
        backToManual = true;
      }
    } else {
      if (sub?.billingMode === 'sepa') {
        throw new BadRequestException({
          code: 'mode_requires_mandate',
          message: 'Pasa antes la cuota a pago manual.',
        });
      }
      await this.debits.removePendingForTenant(
        tenantId,
        'Mandato SEPA cancelado por el administrador',
      );
    }
    const now = new Date();
    await this.admin.$transaction([
      ...(backToManual
        ? [
            this.admin.tenantSubscription.updateMany({
              where: { tenantId, billingMode: 'sepa' },
              data: { billingMode: 'manual' },
            }),
          ]
        : []),
      this.admin.platformSepaMandate.updateMany({
        where: { tenantId, status: 'active' },
        data: { status: 'cancelled', cancelledAt: now, cancelledBy: opts.by },
      }),
    ]);
    if (opts.by === 'tenant') {
      await this.audit.write({
        tenantId,
        userId: opts.userId ?? null,
        action: 'saas_billing.sepa_mandate_cancelled',
        entityType: 'PlatformSepaMandate',
        entityId: mandate.id,
        changes: { ibanLast4: mandate.ibanLast4, backToManual },
        ipAddress: null,
        userAgent: null,
      });
      const tenant = await this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { name: true },
      });
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'platform_sepa.mandate_cancelled',
            title: `${tenant?.name ?? 'Un tenant'} ha cancelado su domiciliación SEPA`,
            body: backToManual
              ? 'Su cuota vuelve al pago manual.'
              : `Cuenta terminada en ${mandate.ibanLast4}.`,
            link: `/admin/tenants/${tenantId}?tab=payments`,
          },
        })
        .catch(() => undefined);
    }
  }

  /**
   * El super admin pide al tenant que firme la domiciliación con otra cuenta
   * (la suya se cerró, el banco devuelve los adeudos…): correo al tenant con
   * el enlace a Configuración → Suscripción y aviso en su panel. La fecha queda
   * en el mandato vigente.
   */
  async requestNewAccount(
    tenantId: string,
    message?: string,
  ): Promise<{ recipients: number; requestedAt: string }> {
    assertRecoveryWriteAllowed('pedir una cuenta nueva para el mandato SEPA');
    const mandate = await this.admin.platformSepaMandate.findFirst({
      where: { tenantId, status: { in: ['active', 'expired', 'cancelled'] } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, ibanLast4: true, status: true },
    });
    if (!mandate) {
      throw new NotFoundException({
        code: 'mandate_not_found',
        message: 'Este tenant no tiene ningún mandato SEPA',
      });
    }
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { status: true, deletedAt: true },
    });
    if (!tenant || tenant.deletedAt || tenant.status === 'cancelled') {
      throw new BadRequestException({
        code: 'tenant_cancelled',
        message: 'El tenant está dado de baja: no se le pide una cuenta nueva.',
      });
    }
    const now = new Date();
    await this.admin.platformSepaMandate.update({
      where: { id: mandate.id },
      data: { newAccountRequestedAt: now },
    });
    const base = (process.env.WEB_BASE_URL ?? '').replace(/\/+$/, '');
    const recipients = await this.debits.noticeTenant(
      tenantId,
      'Necesitamos que domicilies tu suscripción en otra cuenta',
      [
        `No podemos seguir cobrando tu suscripción a TrasterOS en la cuenta terminada en ${mandate.ibanLast4}.`,
        ...(message ? [message] : []),
        `Firma la orden de domiciliación con tu cuenta nueva en Configuración → Suscripción → «Cambiar de cuenta»${base ? `: ${base}/settings/saas-billing` : '.'}`,
        'Si tienes cualquier duda, escríbenos desde Soporte en tu panel.',
      ],
    );
    return { recipients, requestedAt: now.toISOString() };
  }

  /**
   * Aviso 60 días antes de que caduque un mandato sin cobros (36 meses sin
   * adeudos): al tenant (correo) y al super admin (campana y móvil), una vez
   * por fecha de caducidad. Lo hace la tarea diaria.
   */
  async notifyExpiringMandates(now = new Date()): Promise<number> {
    const today = iso(todayInTimezone('Europe/Madrid', now));
    const rows = await this.admin.platformSepaMandate.findMany({
      where: {
        status: 'active',
        signatureStatus: { in: ['signed', 'external'] },
        tenant: { deletedAt: null, status: { not: 'cancelled' } },
      },
      include: { tenant: { select: { name: true } } },
    });
    let notified = 0;
    for (const m of rows) {
      const n = mandateExpiryNotice(
        m.lastCollectedAt ? iso(m.lastCollectedAt) : null,
        iso(m.signedAt),
        today,
      );
      if (!n.due) continue;
      const expiresOn = new Date(`${n.expiresOn}T00:00:00Z`);
      const { count } = await this.admin.platformSepaMandate.updateMany({
        where: {
          id: m.id,
          OR: [{ expiryNotifiedFor: null }, { expiryNotifiedFor: { not: expiresOn } }],
        },
        data: { expiryNotifiedFor: expiresOn },
      });
      if (count === 0) continue;
      notified++;
      const date = formatDateLong(new Date(`${n.expiresOn}T12:00:00Z`));
      await this.debits.noticeTenant(m.tenantId, `Tu orden de domiciliación caduca el ${date}`, [
        `La orden de domiciliación de tu suscripción a TrasterOS (cuenta terminada en ${m.ibanLast4}) caduca el ${date}: un mandato SEPA deja de valer tras 36 meses sin ningún cargo.`,
        'Si quieres seguir pagando por domiciliación, no tienes que hacer nada si antes se te cobra alguna cuota; si no, vuelve a firmarla en Configuración → Suscripción.',
      ]);
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'platform_sepa.mandate_expiring',
            title: `${m.tenant.name}: su mandato SEPA caduca el ${date}`,
            body: `Lleva casi 36 meses sin adeudos (cuenta terminada en ${m.ibanLast4}). Si se le va a domiciliar, preséntale un adeudo antes o pídele que firme otra orden.`,
            link: `/admin/platform-sepa?filter=expiring`,
          },
        })
        .catch(() => undefined);
    }
    return notified;
  }

  /**
   * Lista de mandatos de la pantalla «Cuenta SEPA»: el vigente de cada tenant
   * (o el último, si no tiene ninguno activo), con su modo de cobro.
   */
  async listMandateRows(): Promise<PlatformSepaMandateRowDto[]> {
    const rows = await this.admin.platformSepaMandate.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        tenant: {
          select: {
            name: true,
            slug: true,
            status: true,
            deletedAt: true,
            subscription: { select: { billingMode: true, sepaExcludedAt: true } },
          },
        },
      },
    });
    const pending = await this.admin.platformSepaRemittanceItem.findMany({
      where: { itemStatus: 'pending', remittance: { status: 'generated' } },
      select: {
        tenantId: true,
        amount: true,
        remittanceId: true,
        remittance: { select: { collectionDate: true } },
      },
    });
    const pendingByTenant = new Map(pending.map((p) => [p.tenantId, p]));
    const pendingTenants = new Set(pending.map((p) => p.tenantId));
    const countByTenant = new Map<string, number>();
    for (const r of rows) countByTenant.set(r.tenantId, (countByTenant.get(r.tenantId) ?? 0) + 1);
    const today = iso(todayInTimezone('Europe/Madrid'));
    const seen = new Set<string>();
    const out: PlatformSepaMandateRowDto[] = [];
    // El activo de cada tenant primero; si no tiene, el más reciente.
    const ordered = [
      ...rows.filter((r) => r.status === 'active'),
      ...rows.filter((r) => r.status !== 'active'),
    ];
    for (const r of ordered) {
      if (seen.has(r.tenantId) || r.tenant.deletedAt) continue;
      seen.add(r.tenantId);
      const dto = this.toDto(r);
      const mode = r.tenant.subscription?.billingMode ?? null;
      out.push({
        ...dto,
        tenantName: r.tenant.name,
        tenantSlug: r.tenant.slug,
        billingMode: mode,
        tenantCancelled: r.tenant.status === 'cancelled',
        signedButNotSepa:
          r.tenant.status !== 'cancelled' &&
          dto.status === 'active' &&
          dto.signatureStatus !== 'pending' &&
          mode !== 'sepa',
        pendingDebit: pendingTenants.has(r.tenantId),
        pendingDebitInfo: (() => {
          const p = pendingByTenant.get(r.tenantId);
          return p
            ? {
                amount: p.amount / 100,
                collectionDate: iso(p.remittance.collectionDate),
                remittanceId: p.remittanceId,
              }
            : null;
        })(),
        excludedFromRemittances: !!r.tenant.subscription?.sepaExcludedAt,
        expiresInDays:
          dto.status === 'active'
            ? (() => {
                const n = mandateExpiryNotice(dto.lastCollectedAt, dto.signedAt, today);
                return n.daysLeft <= 60 ? n.daysLeft : null;
              })()
            : null,
        mandateCount: countByTenant.get(r.tenantId) ?? 1,
      });
    }
    return out.sort((a, b) => a.tenantName.localeCompare(b.tenantName, 'es'));
  }
}
