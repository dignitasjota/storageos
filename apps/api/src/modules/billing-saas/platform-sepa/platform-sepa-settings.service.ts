import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import {
  isValidCreditorId,
  nextAutoPrepareDate,
  normalizeAutoPrepareDays,
} from '@storageos/shared';

import { CryptoService } from '../../../common/crypto/crypto.service';
import { todayInTimezone } from '../../../common/format';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { BillingSaasService } from '../billing-saas.service';

import { CREDITOR_AAD, PlatformSepaDebitsService } from './platform-sepa-debits.service';

import type { PlatformSepaSettingsDto, UpdatePlatformSepaSettingsInput } from '@storageos/shared';

/** Cambios de los ajustes para el registro de acciones (sin secretos). */
export type PlatformSepaSettingsChanges = Record<string, { from: unknown; to: unknown }>;

/**
 * Config del acreedor SEPA de LA PLATAFORMA (la cuenta bancaria de Jota,
 * p.ej. BBVA) usada para domiciliar la cuota de los tenants en modo 'sepa'.
 * Un solo registro (índice único `singleton`).
 */
@Injectable()
export class PlatformSepaSettingsService {
  private readonly logger = new Logger(PlatformSepaSettingsService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly crypto: CryptoService,
    private readonly billingSaas: BillingSaasService,
    private readonly debits: PlatformSepaDebitsService,
  ) {}

  private readIbanLast4(encrypted: string | null | undefined): {
    last4: string | null;
    unreadable: boolean;
  } {
    if (!encrypted) return { last4: null, unreadable: false };
    try {
      return {
        last4: this.crypto.decryptString(encrypted, CREDITOR_AAD).slice(-4),
        unreadable: false,
      };
    } catch (err) {
      this.logger.warn(
        `[platform-sepa] el IBAN del acreedor no se puede descifrar: ${err instanceof Error ? err.message : err}`,
      );
      return { last4: null, unreadable: true };
    }
  }

  /** Tenants con la cuota domiciliada ahora mismo. */
  private async sepaTenants(): Promise<{ tenantId: string; tenantName: string }[]> {
    const subs = await this.admin.tenantSubscription.findMany({
      where: { billingMode: 'sepa', tenant: { deletedAt: null } },
      select: { tenantId: true, tenant: { select: { name: true } } },
      orderBy: { tenant: { name: 'asc' } },
    });
    return subs.map((s) => ({ tenantId: s.tenantId, tenantName: s.tenant.name }));
  }

  /** Mandatos firmados de tenants que siguen siendo clientes. */
  private lockingMandates(): Promise<number> {
    return this.admin.platformSepaMandate.count({
      where: {
        status: 'active',
        signatureStatus: { in: ['signed', 'external'] },
        tenant: { deletedAt: null, status: { not: 'cancelled' } },
      },
    });
  }

  async getSettings(): Promise<PlatformSepaSettingsDto> {
    const row = await this.admin.platformSepaSettings.findFirst();
    const now = new Date();
    const [sepaTenants, lockingMandates, awaiting, pendingDebits] = await Promise.all([
      this.sepaTenants(),
      this.lockingMandates(),
      this.admin.tenantSubscription.count({
        where: {
          billingMode: 'sepa',
          status: { in: ['active', 'past_due'] },
          currentPeriodEnd: { lt: now },
          tenant: { deletedAt: null, status: { not: 'cancelled' }, billingExempt: false },
        },
      }),
      this.admin.platformSepaRemittanceItem.count({
        where: { itemStatus: 'pending', remittance: { status: 'generated' } },
      }),
    ]);
    const iban = this.readIbanLast4(row?.creditorIbanEncrypted);
    return {
      configured: !!row?.creditorIbanEncrypted && !iban.unreadable,
      creditorName: row?.creditorName ?? '',
      creditorId: row?.creditorId ?? '',
      creditorIbanLast4: iban.last4,
      creditorBic: row?.creditorBic ?? null,
      enabled: row?.enabled ?? false,
      creditorAddress: row?.creditorAddress ?? null,
      creditorPostalCode: row?.creditorPostalCode ?? null,
      creditorCity: row?.creditorCity ?? null,
      creditorCountry: row?.creditorCountry ?? 'ES',
      prenoticeDays: row?.prenoticeDays ?? 5,
      autoPrepare: row?.autoPrepare ?? false,
      autoPrepareDays: row?.autoPrepareDays ?? [],
      nextAutoPrepareOn: this.nextAutoPrepare(row),
      ...(iban.unreadable ? { ibanUnreadable: true } : {}),
      sepaTenants,
      lockingMandates,
      awaitingRemittance: awaiting,
      pendingDebits,
    };
  }

  /** Próximo día en que se prepara la remesa automática (hoy si toca hoy y aún no ha pasado). */
  private nextAutoPrepare(
    row: { enabled: boolean; autoPrepare: boolean; autoPrepareDays: number[] } | null,
  ): string | null {
    if (!row?.enabled || !row.autoPrepare) return null;
    const today = todayInTimezone('Europe/Madrid').toISOString().slice(0, 10);
    if (row.autoPrepareDays.length === 0) return today;
    if (row.autoPrepareDays.includes(Number(today.slice(8, 10)))) return today;
    return nextAutoPrepareDate(today, row.autoPrepareDays);
  }

  async updateSettings(
    input: UpdatePlatformSepaSettingsInput,
  ): Promise<{ settings: PlatformSepaSettingsDto; changes: PlatformSepaSettingsChanges }> {
    const existing = await this.admin.platformSepaSettings.findFirst();
    const existingIban = this.readIbanLast4(existing?.creditorIbanEncrypted);
    // El IBAN es opcional al actualizar: si no se reescribe, se conserva el actual.
    if (!input.creditorIban && (!existing?.creditorIbanEncrypted || existingIban.unreadable)) {
      throw new BadRequestException({
        code: 'iban_required',
        message: existingIban.unreadable
          ? 'El IBAN guardado no se puede leer: vuelve a escribirlo.'
          : 'El IBAN del acreedor es obligatorio en la primera configuración',
      });
    }
    const address =
      input.creditorAddress !== undefined ? input.creditorAddress : existing?.creditorAddress;
    const postal =
      input.creditorPostalCode !== undefined
        ? input.creditorPostalCode
        : existing?.creditorPostalCode;
    const city = input.creditorCity !== undefined ? input.creditorCity : existing?.creditorCity;
    // Sin domicilio no hay mandato que firmar: activado no serviría de nada.
    if (input.enabled && (!address || !postal || !city)) {
      throw new BadRequestException({
        code: 'creditor_address_required',
        message:
          'Para activar la domiciliación falta el domicilio del acreedor (dirección, código postal y ciudad): sale en el mandato que firman los tenants.',
      });
    }
    // El identificador va impreso en los mandatos firmados: cambiarlo obligaría
    // a presentar cada adeudo siguiente como una modificación del mandato.
    if (
      existing?.creditorId &&
      existing.creditorId !== input.creditorId &&
      isValidCreditorId(existing.creditorId)
    ) {
      const signed = await this.lockingMandates();
      if (signed > 0) {
        throw new ConflictException({
          code: 'creditor_id_locked',
          message:
            'No puedes cambiar el identificador del acreedor: aparece en los mandatos ya firmados por los tenants.',
          details: { signedMandates: signed },
        });
      }
    }
    // Desactivar con tenants domiciliados: la pantalla los enseña y, al
    // confirmar, pasan a pago manual con un correo.
    const disabling = !!existing?.enabled && input.enabled === false;
    const affected = disabling ? await this.sepaTenants() : [];
    if (affected.length > 0 && !input.confirmDisable) {
      throw new ConflictException({
        code: 'sepa_tenants_affected',
        message: `${affected.length} ${affected.length === 1 ? 'tenant paga' : 'tenants pagan'} por domiciliación: al desactivarla pasarán a pago manual y se les avisará por correo.`,
        details: { tenants: affected },
      });
    }
    const creditorIbanEncrypted = input.creditorIban
      ? this.crypto.encryptString(input.creditorIban, CREDITOR_AAD)
      : existing!.creditorIbanEncrypted;
    const next = {
      creditorName: input.creditorName,
      creditorId: input.creditorId,
      creditorBic: input.creditorBic || null,
      enabled: input.enabled,
      creditorAddress: address || null,
      creditorPostalCode: postal || null,
      creditorCity: city || null,
      creditorCountry: input.creditorCountry || existing?.creditorCountry || 'ES',
      prenoticeDays: input.prenoticeDays ?? existing?.prenoticeDays ?? 5,
      autoPrepare: input.autoPrepare ?? existing?.autoPrepare ?? false,
    };
    const autoPrepareDays = normalizeAutoPrepareDays(
      input.autoPrepareDays ?? existing?.autoPrepareDays ?? [],
    );
    // Lo que cambió (para el registro de acciones; del IBAN solo las 4 últimas).
    const changes: PlatformSepaSettingsChanges = {};
    const before: Record<string, unknown> = existing
      ? {
          creditorName: existing.creditorName,
          creditorId: existing.creditorId,
          creditorBic: existing.creditorBic,
          enabled: existing.enabled,
          creditorAddress: existing.creditorAddress,
          creditorPostalCode: existing.creditorPostalCode,
          creditorCity: existing.creditorCity,
          creditorCountry: existing.creditorCountry,
          prenoticeDays: existing.prenoticeDays,
          autoPrepare: existing.autoPrepare,
        }
      : {};
    for (const [k, v] of Object.entries(next)) {
      if ((before[k] ?? null) !== (v ?? null)) changes[k] = { from: before[k] ?? null, to: v };
    }
    const daysBefore = (existing?.autoPrepareDays ?? []).join(',');
    if (daysBefore !== autoPrepareDays.join(',')) {
      changes.autoPrepareDays = { from: existing?.autoPrepareDays ?? [], to: autoPrepareDays };
    }
    const newLast4 = input.creditorIban ? input.creditorIban.slice(-4) : existingIban.last4;
    if (input.creditorIban && newLast4 !== existingIban.last4) {
      changes.creditorIban = { from: existingIban.last4, to: newLast4 };
    } else if (input.creditorIban && existingIban.unreadable) {
      changes.creditorIban = { from: null, to: newLast4 };
    }
    // Datos que van en el fichero de la remesa (para avisar de las ya generadas).
    const fileChanged = ['creditorName', 'creditorId', 'creditorBic', 'creditorIban'].some(
      (k) => k in changes,
    );
    const data = {
      ...next,
      autoPrepareDays,
      creditorIbanEncrypted,
      ...(fileChanged || !existing ? { creditorChangedAt: new Date() } : {}),
    };
    await this.admin.platformSepaSettings.upsert({
      where: { singleton: true },
      update: data,
      create: { ...data, singleton: true },
    });
    if (changes.creditorIban && existing?.creditorIbanEncrypted) {
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'platform_sepa.creditor_changed',
            title: 'Ha cambiado la cuenta de cobro SEPA de la plataforma',
            body: `Ahora termina en ${changes.creditorIban.to ?? '—'} (antes ${changes.creditorIban.from ?? '—'}). Es también la que se da para las transferencias. Si no lo has hecho tú, revísalo ya.`,
            link: '/admin/platform-sepa',
          },
        })
        .catch(() => undefined);
    }
    if (affected.length > 0) {
      for (const t of affected) {
        try {
          await this.billingSaas.setBillingMode(t.tenantId, 'manual');
        } catch (err) {
          this.logger.warn(
            `[platform-sepa] no se pudo pasar a pago manual a ${t.tenantId}: ${err instanceof Error ? err.message : err}`,
          );
          continue;
        }
        await this.debits.noticeTenant(t.tenantId, 'Tu cuota de TrasterOS ya no se domicilia', [
          'Hemos dejado de cobrar las cuotas por domiciliación bancaria. A partir de ahora tu cuota se paga a mano: con tarjeta o por transferencia, desde Configuración → Suscripción en tu panel.',
          'Tu orden de domiciliación sigue firmada: si volvemos a domiciliar, no tendrás que firmarla otra vez.',
        ]);
      }
      changes.tenantsMovedToManual = { from: affected.length, to: 0 };
    }
    return { settings: await this.getSettings(), changes };
  }
}
