import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';

import { STARTED_CONTRACT_WHERE } from '../../common/pre-opening';
import { assertRecoveryChargeAllowed } from '../../common/recovery/recovery-charge-guard';
import { AccessCredentialsService } from '../access/access-credentials.service';
import { InvoiceSeriesService } from '../billing/invoice-series.service';
import { InvoicesService } from '../billing/invoices.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PaymentsService } from '../payments/payments.service';

import type {
  PortalAccessCredentialDto,
  PortalNightPassDto,
  PortalNightPassInfoDto,
} from '@storageos/shared';

/**
 * Pase nocturno: el inquilino compra desde su portal un código de **un solo
 * uso** que **salta el toque de queda** del local y caduca a la mañana
 * siguiente. Se le **factura** el importe (opt-in por tenant, precio + IVA 21%).
 */
@Injectable()
export class NightPassService {
  private readonly logger = new Logger(NightPassService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly credentials: AccessCredentialsService,
    private readonly invoices: InvoicesService,
    private readonly series: InvoiceSeriesService,
    private readonly payments: PaymentsService,
  ) {}

  async info(tenantId: string, customerId: string): Promise<PortalNightPassInfoDto> {
    const [tenant, facilities] = await Promise.all([
      this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { nightPassEnabled: true, nightPassPrice: true },
      }),
      this.customerFacilities(tenantId, customerId),
    ]);
    return {
      // Sin un trastero en uso, o sin horario de cierre, no hay nada que comprar.
      enabled: (tenant?.nightPassEnabled ?? false) && facilities.length > 0,
      price: Number(tenant?.nightPassPrice ?? 0),
      facilities,
    };
  }

  /**
   * Locales donde el inquilino tiene algún contrato vivo y que cierran de noche
   * (en los demás se entra a cualquier hora: no hay pase que vender).
   */
  private async customerFacilities(
    tenantId: string,
    customerId: string,
  ): Promise<{ id: string; name: string }[]> {
    return this.admin.facility.findMany({
      where: {
        tenantId,
        deletedAt: null,
        accessCurfewEnabled: true,
        accessCurfewStart: { not: null },
        accessCurfewEnd: { not: null },
        units: {
          some: {
            contracts: {
              some: {
                customerId,
                status: { in: ['active', 'ending'] },
                deletedAt: null,
                ...STARTED_CONTRACT_WHERE,
              },
            },
          },
        },
      },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
  }

  /**
   * Local para el que se compra el pase: el indicado (debe ser uno de los del
   * inquilino), o el único que tiene. Con varios y sin elegir → 400.
   * Sin contratos en marcha → null (no se puede comprar).
   */
  private async resolveFacility(
    tenantId: string,
    customerId: string,
    facilityId: string | undefined,
  ): Promise<string | null> {
    const facilities = await this.customerFacilities(tenantId, customerId);
    if (facilityId) {
      if (!facilities.some((f) => f.id === facilityId)) {
        throw new BadRequestException({
          code: 'facility_not_allowed',
          message: 'Solo puedes comprar el pase para un local donde tengas trastero',
        });
      }
      return facilityId;
    }
    if (facilities.length === 1) return facilities[0]!.id;
    if (facilities.length > 1) {
      throw new BadRequestException({
        code: 'facility_required',
        message: 'Elige el local para el que quieres el pase',
      });
    }
    return null;
  }

  /** Historial de pases nocturnos comprados por el inquilino. */
  async history(tenantId: string, customerId: string): Promise<PortalNightPassDto[]> {
    const rows = await this.admin.accessCredential.findMany({
      where: {
        tenantId,
        customerId,
        metadata: { path: ['source'], equals: 'night_pass' },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        status: true,
        usesCount: true,
        expiresAt: true,
        createdAt: true,
        metadata: true,
      },
    });
    const facilityIds = [
      ...new Set(rows.map((r) => this.facilityIdOf(r.metadata)).filter((x): x is string => !!x)),
    ];
    const names = new Map(
      facilityIds.length
        ? (
            await this.admin.facility.findMany({
              where: { tenantId, id: { in: facilityIds } },
              select: { id: true, name: true },
            })
          ).map((f) => [f.id, f.name])
        : [],
    );
    const now = new Date();
    return rows.map((r) => {
      let status: PortalNightPassDto['status'];
      if (r.usesCount >= 1) status = 'used';
      else if (
        r.status === 'revoked' ||
        r.status === 'expired' ||
        (r.expiresAt !== null && r.expiresAt < now)
      ) {
        status = 'expired';
      } else {
        status = 'active';
      }
      return {
        id: r.id,
        status,
        createdAt: r.createdAt.toISOString(),
        expiresAt: r.expiresAt?.toISOString() ?? null,
        facilityName: names.get(this.facilityIdOf(r.metadata) ?? '') ?? null,
      };
    });
  }

  /**
   * Compra un pase nocturno. Decisión de negocio («cobrar en el acto»): el pase
   * es un PIN usable de inmediato, así que si tiene precio se **cobra ya** contra
   * el método de pago por defecto del inquilino; si no hay método o el cobro
   * falla, NO se entrega (se revoca el PIN y se anula la factura).
   *
   * Reglas de dinero:
   *  - Precio 0 (pase gratuito) → se emite sin cobro.
   *  - Precio > 0 sin método cobrable → 400 `no_payment_method` ANTES de emitir
   *    el PIN (no se entrega nada).
   *  - Cobro `succeeded`/`processing` → entrega OK.
   *  - Cobro `failed`/`pending` o error del gateway → se revoca el PIN + se
   *    anula la factura + 402 `payment_failed`.
   */
  private facilityIdOf(metadata: unknown): string | null {
    if (metadata && typeof metadata === 'object' && 'facilityId' in metadata) {
      const v = (metadata as { facilityId?: unknown }).facilityId;
      return typeof v === 'string' ? v : null;
    }
    return null;
  }

  async buy(
    tenantId: string,
    customerId: string,
    requestedFacilityId?: string,
  ): Promise<PortalAccessCredentialDto> {
    // Recuperación: antes de emitir el PIN, la factura o cualquier cobro.
    assertRecoveryChargeAllowed('comprar un pase nocturno');
    const tenant = await this.admin.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant || tenant.deletedAt || !tenant.nightPassEnabled) {
      throw new ConflictException({
        code: 'night_pass_disabled',
        message: 'El pase nocturno no está disponible',
      });
    }
    // Con el acceso cortado por un impago, ese es el motivo que hay que dar.
    if (await this.credentials.isCutForDebt(tenantId, customerId)) {
      throw new ConflictException({
        code: 'access_cut_for_debt',
        message: 'Tu acceso está cortado por un pago pendiente. Págalo para recuperarlo.',
      });
    }
    const price = Number(tenant.nightPassPrice);
    const facilityId = await this.resolveFacility(tenantId, customerId, requestedFacilityId);
    if (!facilityId) {
      throw new ConflictException({
        code: 'no_active_contract',
        message: 'No hay ningún local tuyo con horario de cierre para el que comprar un pase',
      });
    }

    // Pase gratuito: nada que cobrar, se emite directamente.
    if (price <= 0) {
      return this.credentials.createNightPassForCustomer(tenantId, customerId, facilityId);
    }

    // Cobro en el acto: exige método de pago cobrable ANTES de emitir el PIN.
    await this.payments.assertChargeableDefaultMethod(tenantId, customerId);

    const credential = await this.credentials.createNightPassForCustomer(
      tenantId,
      customerId,
      facilityId,
    );

    // Emitir la factura del pase. Si falla (p. ej. sin serie por defecto), no
    // podemos cobrar → revocamos el PIN y avisamos.
    let invoiceId: string;
    try {
      invoiceId = await this.invoiceNightPass(tenantId, customerId, price, facilityId);
    } catch (err) {
      await this.revokeCredential(tenantId, credential.id);
      this.logger.warn(
        `[night-pass] no se pudo facturar tenant=${tenantId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new ConflictException({
        code: 'night_pass_billing_failed',
        message: 'No se pudo emitir la factura del pase. Contacta con tu gestor.',
      });
    }

    // Cobrar en el acto contra el método por defecto.
    let payment;
    try {
      payment = await this.payments.chargeInvoice({
        tenantId,
        userId: null,
        invoiceId,
        input: {},
        meta: {},
      });
    } catch (err) {
      await this.revertNightPass(tenantId, credential.id, invoiceId);
      throw err;
    }
    // succeeded / processing (SEPA/GoCardless liquidan en días) → entregado.
    const delivered = payment.status === 'succeeded' || payment.status === 'processing';
    // Cobro en marcha: el pase se entrega, así que su factura se emite ya.
    if (payment.status === 'processing') {
      await this.invoices
        .issueOnPaymentReceived({ tenantId, invoiceId })
        .catch((err: unknown) =>
          this.logger.error(
            `[night-pass] pase entregado sin factura emitida (${invoiceId}): ${
              err instanceof Error ? err.message : String(err)
            }`,
          ),
        );
    }
    if (!delivered) {
      await this.revertNightPass(tenantId, credential.id, invoiceId);
      throw new HttpException(
        {
          code: 'payment_failed',
          message: 'No se pudo cobrar tu método de pago. El pase no se ha emitido.',
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    return credential;
  }

  /** Prepara la factura del pase (F1, IVA 21 %), que se emite al cobrarse. Lanza si no hay serie. */
  private async invoiceNightPass(
    tenantId: string,
    customerId: string,
    price: number,
    facilityId: string | null,
  ): Promise<string> {
    const series = await this.series.getDefault(tenantId);
    if (!series) {
      throw new ConflictException({
        code: 'default_series_required',
        message: 'No hay serie de facturación por defecto para emitir el pase',
      });
    }
    const due = new Date();
    due.setDate(due.getDate() + 7);
    const invoice = await this.invoices.create({
      tenantId,
      userId: null,
      input: {
        invoiceType: 'F1',
        customerId,
        // El local del pase (cierre de caja por local).
        ...(facilityId ? { facilityId } : {}),
        seriesId: series.id,
        dueDate: due.toISOString().slice(0, 10),
        items: [
          {
            description: 'Pase nocturno (acceso fuera de horario)',
            quantity: 1,
            unitPrice: price,
            taxRate: 21,
          },
        ],
        verifactuMode: 'verifactu',
      },
      meta: {},
      // Se emite al cobrarse: si el cobro falla, se anula sin número.
      issueOnPayment: true,
    });
    // Lo que impediría emitirla (datos fiscales, NIF…) se ve antes de cobrar.
    try {
      await this.invoices.assertCanIssue(tenantId, invoice.id);
    } catch (err) {
      await this.invoices
        .cancel({
          tenantId,
          userId: null,
          invoiceId: invoice.id,
          input: { reason: 'Pase nocturno sin emitir' },
          meta: {},
        })
        .catch(() => undefined);
      throw err;
    }
    return invoice.id;
  }

  /** Revoca el PIN del pase (best-effort, no enmascara el error de cobro). */
  private async revokeCredential(tenantId: string, credentialId: string): Promise<void> {
    try {
      await this.credentials.revoke({ tenantId, userId: null, id: credentialId, meta: {} });
    } catch (err) {
      this.logger.error(
        `[night-pass] no se pudo revocar la credencial ${credentialId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /** Revierte un pase no cobrado: revoca el PIN + anula su factura. */
  private async revertNightPass(
    tenantId: string,
    credentialId: string,
    invoiceId: string,
  ): Promise<void> {
    await this.revokeCredential(tenantId, credentialId);
    try {
      await this.invoices.cancel({
        tenantId,
        userId: null,
        invoiceId,
        input: { reason: 'Pase nocturno no cobrado' },
        meta: {},
      });
    } catch (err) {
      this.logger.error(
        `[night-pass] no se pudo anular la factura ${invoiceId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
