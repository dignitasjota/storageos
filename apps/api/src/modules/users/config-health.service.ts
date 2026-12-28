import { Injectable } from '@nestjs/common';
import {
  API_KEY_EXPIRY_NOTICE_DAYS,
  faqQuestionLooksEnglish,
  normalizeTaxId,
  similarAreaPages,
  VERIFACTU_MANDATORY_FROM,
} from '@storageos/shared';

import { formatDateLong, todayInTimezone } from '../../common/format';
import { PrismaService } from '../database/prisma.service';

import type { ConfigHealthItemDto, Permission } from '@storageos/shared';

const DAY = 86_400_000;

/**
 * Permiso que pide la página a la que lleva cada aviso: no se enseña un aviso
 * que lleva a una página que el usuario no puede abrir.
 */
const HREF_PERMISSION: Record<string, Permission> = {
  '/settings/billing': 'billing:configure',
  '/settings/company': 'billing:configure',
  '/settings/payments': 'billing:configure',
  '/settings/billing/verifactu': 'invoices:manage',
  '/settings/domain': 'settings:manage',
  '/settings/email': 'settings:manage',
  '/facilities': 'facilities:manage',
  '/owners': 'facilities:manage',
  '/settings/faq': 'settings:manage',
  '/settings/area-pages': 'settings:manage',
  '/settings/integrations': 'integrations:manage',
};

/**
 * Lo que conviene revisar de la configuración: el certificado de la AEAT que
 * caduca, el dominio o el correo sin verificar, la serie por defecto, los
 * datos fiscales y cómo te pagan.
 */
@Injectable()
export class ConfigHealthService {
  constructor(private readonly prisma: PrismaService) {}

  async check(
    tenantId: string,
    permissions?: readonly Permission[],
  ): Promise<ConfigHealthItemDto[]> {
    const items = await this.collect(tenantId);
    if (!permissions) return items;
    return items.filter((i) => {
      const needed = HREF_PERMISSION[i.href];
      return !needed || permissions.includes(needed);
    });
  }

  private async collect(tenantId: string): Promise<ConfigHealthItemDto[]> {
    const d = await this.prisma.withTenant(async (tx) => {
      const [
        tenant,
        cert,
        emailDomain,
        defaultSeries,
        gateways,
        facilities,
        faqs,
        areaPages,
        apiKeys,
        owners,
      ] = await Promise.all([
        tx.tenant.findUniqueOrThrow({
          where: { id: tenantId },
          select: {
            taxId: true,
            billingLegalName: true,
            billingAddress: true,
            transferIban: true,
            invoicingMode: true,
            verifactuEnabled: true,
            customDomain: true,
            customDomainVerifiedAt: true,
            customDomainPausedVerifiedAt: true,
            customDomainReadyAt: true,
          },
        }),
        tx.tenantAeatCredential.findFirst({
          where: { ownerId: null, revokedAt: null },
          orderBy: { uploadedAt: 'desc' },
          select: { certValidTo: true },
        }),
        tx.tenantEmailDomain.findFirst({ select: { domain: true, status: true } }),
        tx.invoiceSeries.count({ where: { isDefault: true, isActive: true } }),
        Promise.all([
          tx.redsysSettings.count({ where: { enabled: true } }),
          tx.goCardlessSettings.count({ where: { enabled: true } }),
          tx.sepaSettings.count({ where: { enabled: true } }),
          tx.tenantStripeAccount.count({ where: { chargesEnabled: true } }),
        ]),
        tx.facility.findMany({
          where: { isActive: true, deletedAt: null },
          select: {
            name: true,
            latitude: true,
            longitude: true,
            mapsUrl: true,
            openingHours: true,
            preOpening: true,
            openingDate: true,
          },
        }),
        tx.faqEntry.findMany({
          where: { isPublished: true },
          select: { question: true },
        }),
        tx.webAreaPage.findMany({
          where: { isPublished: true },
          select: { name: true, intro: true },
        }),
        // Las rotadas quedan fuera: caducan solas en horas.
        tx.apiKey.findMany({
          where: {
            revokedAt: null,
            rotatedAt: null,
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          },
          select: { name: true, expiresAt: true, createdBy: { select: { isActive: true } } },
        }),
        tx.owner.findMany({
          where: { isActive: true },
          select: { legalName: true, taxId: true },
        }),
      ]);
      return {
        tenant,
        cert,
        emailDomain,
        defaultSeries,
        gateways,
        facilities,
        faqs,
        areaPages,
        apiKeys,
        owners,
      };
    }, tenantId);

    const out: ConfigHealthItemDto[] = [];
    const t = d.tenant;

    if (d.defaultSeries === 0) {
      out.push({
        key: 'no_default_series',
        level: 'error',
        title: 'No hay serie de facturación por defecto',
        detail: 'Sin ella no se emiten las facturas de las reservas ni las mensuales.',
        href: '/settings/billing',
      });
    }
    if (!t.taxId || !t.billingLegalName || !t.billingAddress) {
      out.push({
        key: 'company_data',
        level: 'error',
        title: 'Faltan los datos fiscales de tu empresa',
        detail: 'Razón social, NIF y domicilio salen en cada factura que emites.',
        href: '/settings/company',
      });
    }
    const ownNif = t.taxId ? normalizeTaxId(t.taxId) : null;
    const sameNif = d.owners.find((o) => ownNif !== null && normalizeTaxId(o.taxId) === ownNif);
    if (sameNif) {
      out.push({
        key: 'owner_with_company_tax_id',
        level: 'warning',
        title: `${sameNif.legalName} está como propietario con el NIF de tu empresa`,
        detail:
          'Sus facturas y las tuyas llevan el mismo NIF en numeraciones distintas. Si es tu empresa, quítale los locales y desactívalo: los locales sin propietario facturan a tu nombre.',
        href: '/owners',
      });
    }
    if (t.invoicingMode === 'app') {
      if (!t.verifactuEnabled) {
        const day = (iso: string) => formatDateLong(new Date(`${iso}T12:00:00Z`));
        out.push({
          key: 'verifactu_off',
          level: 'warning',
          title: 'Veri*Factu está sin activar',
          detail: `Tus facturas no se envían a la AEAT. Es obligatorio desde el ${day(VERIFACTU_MANDATORY_FROM.companies)} para las sociedades y desde el ${day(VERIFACTU_MANDATORY_FROM.others)} para los demás: sube tu certificado y actívalo antes.`,
          href: '/settings/billing/verifactu',
        });
      } else if (!d.cert) {
        out.push({
          key: 'aeat_missing',
          level: 'error',
          title: 'No has subido el certificado de la AEAT',
          detail: 'Con Veri*Factu activado, sin certificado no se pueden emitir facturas.',
          href: '/settings/billing/verifactu',
        });
      }
      if (d.cert) {
        const days = Math.ceil((d.cert.certValidTo.getTime() - Date.now()) / DAY);
        if (days <= 30) {
          out.push({
            key: 'aeat_expiring',
            level: days <= 0 ? 'error' : 'warning',
            title:
              days <= 0
                ? 'El certificado de la AEAT ha caducado'
                : `El certificado de la AEAT caduca en ${days} ${days === 1 ? 'día' : 'días'}`,
            detail: 'Renuévalo con la FNMT y súbelo de nuevo para seguir enviando facturas.',
            href: '/settings/billing/verifactu',
          });
        }
      }
    }
    const gateways = d.gateways.reduce((a, b) => a + b, 0);
    if (gateways === 0 && !t.transferIban) {
      out.push({
        key: 'no_payment_method',
        level: 'warning',
        title: 'No has indicado cómo te pagan',
        detail: 'Activa la tarjeta, la domiciliación o pon tu IBAN para transferencias.',
        href: '/settings/payments',
      });
    }
    if (t.customDomain && t.customDomainPausedVerifiedAt) {
      out.push({
        key: 'domain_paused',
        level: 'warning',
        title: `Tu dominio ${t.customDomain} está en pausa`,
        detail:
          'Tu plan ya no incluye el dominio propio: los enlaces usan la dirección de TrasterOS. Se reactiva solo si vuelves a tener la función.',
        href: '/settings/saas-billing',
      });
    } else if (t.customDomain && !t.customDomainVerifiedAt) {
      out.push({
        key: 'domain_pending',
        level: 'warning',
        title: `Tu dominio ${t.customDomain} aún no está activo`,
        detail: t.customDomainReadyAt
          ? 'Ya nos avisaste: lo estamos comprobando.'
          : 'Configura el DNS y avísanos desde «Dominio propio».',
        href: '/settings/domain',
      });
    }
    out.push(...this.localSeoItems(d.facilities, d.faqs, d.areaPages));
    if (d.emailDomain && d.emailDomain.status !== 'verified') {
      out.push({
        key: 'email_domain_pending',
        level: 'warning',
        title: `Los registros DNS de ${d.emailDomain.domain} no están verificados`,
        detail: 'Hasta entonces, tus correos salen con el remitente de TrasterOS.',
        href: '/settings/email',
      });
    }
    out.push(...this.apiKeyItems(d.apiKeys));
    return out;
  }

  private apiKeyItems(
    keys: { name: string; expiresAt: Date | null; createdBy: { isActive: boolean } }[],
  ): ConfigHealthItemDto[] {
    const out: ConfigHealthItemDto[] = [];
    const names = (list: { name: string }[]) => list.map((k) => `«${k.name}»`).join(', ');
    const limit = Date.now() + API_KEY_EXPIRY_NOTICE_DAYS * DAY;
    const expiring = keys.filter((k) => k.expiresAt && k.expiresAt.getTime() <= limit);
    if (expiring.length > 0) {
      out.push({
        key: 'api_keys_expiring',
        level: 'warning',
        title:
          expiring.length === 1
            ? 'Una clave de API caduca pronto'
            : `${expiring.length} claves de API caducan pronto`,
        detail: `Rótalas y cambia la clave en el programa que las usa: ${names(expiring)}.`,
        href: '/settings/integrations',
      });
    }
    const orphaned = keys.filter((k) => !k.createdBy.isActive);
    if (orphaned.length > 0) {
      out.push({
        key: 'api_keys_inactive_creator',
        level: 'warning',
        title:
          orphaned.length === 1
            ? 'Una clave de API la creó alguien que ya no está activo'
            : `${orphaned.length} claves de API las creó alguien que ya no está activo`,
        detail: `Siguen funcionando. Rótalas o revócalas si esa persona pudo quedarse una copia: ${names(orphaned)}.`,
        href: '/settings/integrations',
      });
    }
    return out;
  }

  /**
   * Lo que falta o se contradice en los datos del local y que Google usa para
   * el SEO local: coordenadas, horario, apertura vencida y preguntas en otro
   * idioma.
   */
  private localSeoItems(
    facilities: {
      name: string;
      latitude: unknown;
      longitude: unknown;
      mapsUrl: string | null;
      openingHours: unknown;
      preOpening: boolean;
      openingDate: Date | null;
    }[],
    faqs: { question: string }[],
    areaPages: { name: string; intro: string | null }[],
  ): ConfigHealthItemDto[] {
    const out: ConfigHealthItemDto[] = [];
    const names = (list: { name: string }[]) => list.map((f) => f.name).join(', ');
    const today = todayInTimezone('Europe/Madrid', new Date()).toISOString().slice(0, 10);

    const noCoordinates = facilities.filter((f) => f.latitude == null || f.longitude == null);
    if (noCoordinates.length > 0) {
      out.push({
        key: 'facility_no_coordinates',
        level: 'warning',
        title:
          noCoordinates.length === 1
            ? `El local ${noCoordinates[0]!.name} no tiene coordenadas`
            : `${noCoordinates.length} locales sin coordenadas`,
        detail: `Sin ellas la web no le dice a Google dónde está tu local (${names(noCoordinates)}) y pierdes posiciones en las búsquedas «cerca de mí». Pégalas desde Google Maps en la ficha del local.`,
        href: '/facilities',
      });
    }

    const overdue = facilities.filter(
      (f) => f.preOpening && f.openingDate && f.openingDate.toISOString().slice(0, 10) < today,
    );
    if (overdue.length > 0) {
      out.push({
        key: 'facility_opening_overdue',
        level: 'warning',
        title:
          overdue.length === 1
            ? `El local ${overdue[0]!.name} sigue como «próxima apertura»`
            : `${overdue.length} locales siguen como «próxima apertura»`,
        detail: `Su fecha de apertura ya pasó (${names(overdue)}). Mientras tanto la web enseña «Próxima apertura», no su horario, y se contradice con lo que dicen tus textos. Ponlo como abierto o cambia la fecha.`,
        href: '/facilities',
      });
    }

    const noHours = facilities.filter((f) => {
      if (f.preOpening) return false;
      const hours = f.openingHours;
      return !hours || typeof hours !== 'object' || !Object.values(hours).some(Boolean);
    });
    if (noHours.length > 0) {
      out.push({
        key: 'facility_no_hours',
        level: 'warning',
        title:
          noHours.length === 1
            ? `El local ${noHours[0]!.name} no tiene horario`
            : `${noHours.length} locales sin horario`,
        detail: `Google muestra «abierto ahora» y el horario en tu ficha solo si lo tiene la web (${names(noHours)}). Ponlo en los ajustes del local.`,
        href: '/facilities',
      });
    }

    const english = faqs.filter((f) => faqQuestionLooksEnglish(f.question));
    if (english.length > 0) {
      out.push({
        key: 'faq_other_language',
        level: 'warning',
        title: `${english.length === 1 ? 'Una pregunta' : `${english.length} preguntas`} frecuentes en inglés`,
        detail: `«${english[0]!.question}» está escrita en inglés y sale así en tu web en español. Escríbela en español y deja el inglés en su campo propio.`,
        href: '/settings/faq',
      });
    }
    const similar = similarAreaPages(areaPages);
    if (similar.length > 0) {
      const first = similar[0]!;
      out.push({
        key: 'area_pages_similar',
        level: 'warning',
        title:
          similar.length === 1
            ? `Las páginas de ${first.a} y ${first.b} se parecen demasiado`
            : `${similar.length} parejas de páginas de zona se parecen demasiado`,
        detail:
          'Si solo cambia el nombre del lugar, Google las puede tratar como relleno y no posicionarlas. Cuenta algo propio de cada zona: accesos, distancias reales, polígonos, a quién te sirve.',
        href: '/settings/area-pages',
      });
    }
    return out;
  }
}
