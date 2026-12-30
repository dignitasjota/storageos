import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { wildcardSubdomainsActive } from '../../../common/platform-subdomains';
import { assertRecoveryChargeAllowed } from '../../../common/recovery/recovery-charge-guard';
import { tenantWebOrigin } from '../../../common/tenant-web-origin';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { PrismaService } from '../../database/prisma.service';
import { PaymentMethodsService } from '../payment-methods.service';

import { GoCardlessClient } from './gocardless-client';
import { GoCardlessSettingsService } from './gocardless-settings.service';

import type { Env } from '../../../config/env.schema';
import type { RequestMeta } from '../../auth/auth.service';
import type { GoCardlessMandateStartDto, PaymentMethodDto } from '@storageos/shared';

/** Clave de metadata del billing request que lo ata a quien lo inició. */
const METADATA_CUSTOMER_KEY = 'storageos_customer_id';

/**
 * Orquesta el mandato SEPA de GoCardless vía Billing Request Flow:
 *  - `startFlow`: crea el billing request + su flow → URL de autorización.
 *  - `completeFlow`: tras volver el cliente, lee el mandato y lo guarda como
 *    `PaymentMethod` (gateway `gocardless`, type `sepa_debit`).
 *
 * El estado del flujo lo lleva el frontend (billingRequestId); no hace falta
 * tabla. El billing request queda implícitamente acotado al TENANT porque se
 * consulta con SU access token (otro tenant → 404 de GoCardless) — pero eso
 * NO acota al CLIENTE concreto: `billingRequestId` es un identificador que el
 * frontend guarda en `sessionStorage` y manda de vuelta en `completeFlow`, y
 * nada comprobaba que perteneciera al `customerId` de la sesión que lo
 * completa. Como GoCardless persiste la `metadata` que le pasamos al crear el
 * recurso, se usa ESO para atarlo al cliente que lo inició (ver `startFlow`/
 * `completeFlow`) sin necesitar una tabla propia.
 */
@Injectable()
export class GoCardlessMandatesService {
  constructor(
    private readonly settings: GoCardlessSettingsService,
    private readonly client: GoCardlessClient,
    private readonly paymentMethods: PaymentMethodsService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly admin: PrismaAdminService,
  ) {}

  /**
   * Inicia el flujo de autorización del mandato. `returnPath` es la ruta del
   * frontend de retorno. Con `returnWeb` (área de clientes), la vuelta va a la
   * web del negocio, en el origen desde el que lo pidió si es suyo (dominio
   * propio, subdominio o la plataforma): ahí tiene su sesión y lo que guardó
   * el navegador para completarlo. Sin él (panel del equipo), a la plataforma.
   */
  async startFlow(args: {
    tenantId: string;
    customerId: string;
    returnPath: string;
    returnWeb?: { origin?: string | null };
  }): Promise<GoCardlessMandateStartDto> {
    assertRecoveryChargeAllowed('iniciar una autorización de domiciliación de GoCardless');
    const resolved = await this.requireEnabled(args.tenantId);
    await this.requireCustomer(args.tenantId, args.customerId);

    const { id: billingRequestId } = await this.client.createBillingRequest(
      resolved.accessToken,
      resolved.environment,
      { [METADATA_CUSTOMER_KEY]: args.customerId },
    );
    const platformBase = this.config.get('WEB_BASE_URL', { infer: true });
    let webBase = platformBase;
    if (args.returnWeb) {
      const tenant = await this.admin.tenant.findUnique({
        where: { id: args.tenantId },
        select: {
          slug: true,
          customDomain: true,
          customDomainVerifiedAt: true,
          subdomainReadyAt: true,
        },
      });
      if (tenant) {
        webBase = tenantWebOrigin(
          platformBase,
          { ...tenant, wildcardSubdomains: await wildcardSubdomainsActive(this.admin) },
          args.returnWeb.origin,
        );
      }
    }
    const { authorisationUrl } = await this.client.createBillingRequestFlow(
      resolved.accessToken,
      resolved.environment,
      {
        billingRequestId,
        redirectUri: `${webBase}${args.returnPath}`,
        exitUri: `${webBase}${args.returnPath}?cancelled=1`,
      },
    );
    return { authorisationUrl, billingRequestId };
  }

  /** Completa el flujo: verifica el mandato y lo registra como método de pago. */
  async completeFlow(args: {
    tenantId: string;
    userId: string | null;
    customerId: string;
    billingRequestId: string;
    meta: RequestMeta;
  }): Promise<PaymentMethodDto> {
    assertRecoveryChargeAllowed('completar una autorización de domiciliación de GoCardless');
    const resolved = await this.requireEnabled(args.tenantId);
    await this.requireCustomer(args.tenantId, args.customerId);

    const br = await this.client.getBillingRequest(
      resolved.accessToken,
      resolved.environment,
      args.billingRequestId,
    );
    // El billingRequestId es un identificador opaco que el frontend guarda en
    // sessionStorage y manda de vuelta aquí — sin esta comprobación, el
    // Cliente B del mismo tenant podría completar (y quedarse como método de
    // pago propio) un mandato que en realidad inició el Cliente A, si llega a
    // conocer su billingRequestId.
    if (br.metadata[METADATA_CUSTOMER_KEY] !== args.customerId) {
      throw new NotFoundException({
        code: 'billing_request_not_found',
        message: 'Solicitud de domiciliación no encontrada',
      });
    }
    if (br.status !== 'fulfilled' || !br.mandateId) {
      throw new BadRequestException({
        code: 'mandate_not_authorised',
        message: 'El mandato aún no está autorizado',
      });
    }

    const mandate = await this.client.getMandate(
      resolved.accessToken,
      resolved.environment,
      br.mandateId,
    );
    const bankAccountId = br.bankAccountId ?? mandate.bankAccountId;
    let last4: string | null = null;
    let bankName: string | null = null;
    if (bankAccountId) {
      const ba = await this.client.getCustomerBankAccount(
        resolved.accessToken,
        resolved.environment,
        bankAccountId,
      );
      last4 = ba.accountNumberEnding;
      bankName = ba.bankName;
    }

    return this.paymentMethods.registerResolved({
      tenantId: args.tenantId,
      userId: args.userId,
      customerId: args.customerId,
      gateway: 'gocardless',
      type: 'sepa_debit',
      token: mandate.id,
      gatewayCustomerId: br.customerId,
      last4,
      brand: bankName ?? 'SEPA',
      mandateReference: mandate.reference,
      isDefault: true,
      meta: args.meta,
    });
  }

  /** ¿Tiene el tenant GoCardless activado? (para mostrar el botón en el portal). */
  async isEnabled(tenantId: string): Promise<boolean> {
    return (await this.settings.get(tenantId)).enabled;
  }

  private async requireEnabled(tenantId: string) {
    const resolved = await this.settings.getResolved(tenantId);
    if (!resolved?.enabled) {
      throw new BadRequestException({
        code: 'gocardless_not_enabled',
        message: 'GoCardless no está activado en este negocio',
      });
    }
    return resolved;
  }

  private async requireCustomer(tenantId: string, customerId: string): Promise<void> {
    const customer = await this.prisma.withTenant(
      (tx) => tx.customer.findFirst({ where: { id: customerId, deletedAt: null } }),
      tenantId,
    );
    if (!customer) {
      throw new NotFoundException({
        code: 'customer_not_found',
        message: 'Inquilino no encontrado',
      });
    }
  }
}
