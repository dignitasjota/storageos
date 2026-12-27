import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  blogCampaign,
  computeProfitability,
  successStoryCampaign,
  successStoryPath,
  renderAdminEmail,
  calculatorGreeting,
  contactSpamReason,
  isDisallowedIp,
  type PlatformContactKind,
  type ProfitabilityInput,
  type ProfitabilityResult,
} from '@storageos/shared';

import {
  buildContactFormToken,
  contactFormKey,
  contactFormTokenState,
} from '../../common/contact-form-token';
import { linkSecrets, type LinkKeys } from '../../common/crypto/link-keys';
import { csvLineCell } from '../../common/csv';
import { emailEquals, insensitiveContains } from '../../common/insensitive-match';
import {
  PLATFORM_LEAD_INBOUND,
  type PlatformLeadInboundEvent,
} from '../../common/platform-lead-events';
import { escapeHtml } from '../../common/tenant-email-layout';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';
import { PlatformService } from '../platform/platform.service';

import type { PlatformContactMessage, PlatformWebsite, Prisma } from '@storageos/database';
import type {
  ReplyContactMessageInput,
  UpdateContactMessageInput,
  PlatformContactMessageDto,
  PlatformContactMessagesPageDto,
  PlatformContactSettingsDto,
  SubmitPlatformContactInput,
  UpdatePlatformContactSettingsInput,
} from '@storageos/shared';

/** Informes de la calculadora que se mandan a una misma dirección en una hora. */
const CALCULATOR_REPORTS_PER_HOUR = 3;

/**
 * Formulario de contacto de la web de TrasterOS: el mensaje se guarda siempre
 * (para no perder ninguno) y se envía al email configurado en el panel admin.
 */
@Injectable()
export class PlatformContactService {
  private readonly logger = new Logger(PlatformContactService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly email: EmailService,
    private readonly platform: PlatformService,
    private readonly events: EventEmitter2,
    private readonly config: ConfigService,
  ) {}

  private async row(): Promise<PlatformWebsite> {
    return (
      (await this.admin.platformWebsite.findFirst()) ??
      (await this.admin.platformWebsite.create({ data: {} }))
    );
  }

  async getSettings(): Promise<PlatformContactSettingsDto> {
    return toSettingsDto(await this.row());
  }

  async updateSettings(
    input: UpdatePlatformContactSettingsInput,
  ): Promise<PlatformContactSettingsDto> {
    const row = await this.row();
    const updated = await this.admin.platformWebsite.update({
      where: { id: row.id },
      data: {
        contactEnabled: input.enabled,
        contactEmail: input.email || null,
        contactTitle: input.title,
        contactSubtitle: input.subtitle,
        contactShowPhone: input.showPhone,
        contactRequirePhone: input.showPhone && input.requirePhone,
        contactShowCompany: input.showCompany,
        contactShowUnits: input.showUnits,
        contactShowProfile: input.showProfile,
      },
    });
    // Enseñar, quitar o cambiar el formulario es un cambio de la portada; el
    // email de destino no se ve (SEO rev. 2, M2).
    await this.platform.syncContentUpdatedAt(row);
    return toSettingsDto(updated);
  }

  /** Sello que la web pide al cargar un formulario (antispam). */
  formToken(): string {
    return buildContactFormToken(this.formKey());
  }

  private formKey(): LinkKeys {
    return contactFormKey(linkSecrets(this.config));
  }

  /**
   * Señales de spam del envío. Los topes por conexión no cuentan con una IP
   * privada: significaría que el proxy no pasa la del visitante y todos
   * compartirían el mismo contador.
   */
  private async spamReason(
    input: SubmitPlatformContactInput,
    ipAddress: string | null,
  ): Promise<string | null> {
    const since = (ms: number) => ({ gt: new Date(Date.now() - ms) });
    const publicIp = ipAddress && !isDisallowedIp(ipAddress) ? ipAddress : null;
    const [previousFromEmail, previousFromIp] = await Promise.all([
      this.admin.platformContactMessage.count({
        where: { email: emailEquals(input.email), createdAt: since(60 * 60 * 1000) },
      }),
      publicIp
        ? this.admin.platformContactMessage.count({
            where: { ipAddress: publicIp, createdAt: since(24 * 60 * 60 * 1000) },
          })
        : Promise.resolve(0),
    ]);
    return contactSpamReason({
      name: input.name,
      message: input.message ?? '',
      company: input.company ?? '',
      token: contactFormTokenState(this.formKey(), input.formToken),
      previousFromEmail,
      previousFromIp,
    });
  }

  /**
   * Un envío de la web: el formulario de contacto, una petición de demo o el
   * informe de la calculadora. Se guarda siempre, avisa al email del panel (si
   * lo hay) y entra en Leads con su origen. La calculadora manda además el
   * informe al visitante, recalculado aquí. Lo que parece spam solo se guarda,
   * apartado, y se puede recuperar desde el panel (`markNotSpam`).
   */
  async submit(input: SubmitPlatformContactInput, ipAddress: string | null): Promise<void> {
    // Un bot que rellena el campo oculto: se le responde igual, sin guardar.
    if (input.hp) return;
    const kind: PlatformContactKind = input.kind ?? 'contact';
    const settings = await this.row();
    if (kind === 'contact' && (!settings.contactEnabled || !settings.contactEmail)) {
      throw new NotFoundException({
        code: 'contact_form_disabled',
        message: 'El formulario de contacto no está disponible',
      });
    }
    // El formulario de contacto pide lo que diga el panel; la demo y la
    // calculadora tienen sus propios campos.
    const clean = (v: string | undefined, show: boolean) => (show && v?.trim() ? v.trim() : null);
    const asked = (flag: boolean) => kind !== 'contact' || flag;
    const phone = clean(input.phone, asked(settings.contactShowPhone));
    if (kind === 'contact' && settings.contactShowPhone && settings.contactRequirePhone && !phone) {
      throw new BadRequestException({ code: 'phone_required', message: 'Indica tu teléfono' });
    }
    // Formulario corto de una entrada del blog: solo de una publicada; el
    // contacto lleva la entrada como campaña y, si la visita no traía primera
    // página, la entrada.
    const post =
      kind === 'blog'
        ? await this.admin.platformBlogPost.findFirst({
            where: { slug: input.postSlug ?? '', isPublished: true },
            select: { slug: true, title: true },
          })
        : null;
    if (kind === 'blog' && !post) {
      throw new NotFoundException({ code: 'post_not_found', message: 'No existe' });
    }
    // Formulario «Quiero algo así para mi centro» de un caso de éxito: solo de
    // uno publicado; el contacto lleva el caso como campaña y como página.
    const story =
      kind === 'success_story'
        ? await this.admin.platformSuccessStory.findFirst({
            where: { slug: input.storySlug ?? '', isPublished: true },
            select: { slug: true, name: true },
          })
        : null;
    if (kind === 'success_story' && !story) {
      throw new NotFoundException({ code: 'story_not_found', message: 'No existe' });
    }
    const calculator =
      kind === 'calculator' && input.calculator
        ? { input: input.calculator, result: computeProfitability(input.calculator) }
        : null;
    const note = input.message?.trim() ?? '';
    const text =
      kind === 'demo'
        ? note || 'Quiere ver una demo de TrasterOS.'
        : post
          ? [
              `Solicitud desde la entrada del blog «${post.title}».`,
              input.acceptsMarketing
                ? 'Acepta recibir novedades y ofertas de TrasterOS.'
                : 'No ha pedido recibir novedades ni ofertas.',
              note,
            ]
              .filter(Boolean)
              .join('\n\n')
          : story
            ? [
                `Solicitud desde el caso de éxito «${story.name}»: quiere algo así para su centro.`,
                note,
              ]
                .filter(Boolean)
                .join('\n\n')
            : calculator
              ? [calculatorSummary(calculator.input, calculator.result), note]
                  .filter(Boolean)
                  .join('\n\n')
              : note;
    const utmSource = input.utmSource?.trim() || (post ? 'blog' : story ? 'casos-de-exito' : null);
    const utmMedium = input.utmMedium?.trim() || (post ? 'cta' : story ? 'form' : null);
    const utmCampaign = post
      ? blogCampaign(post.slug)
      : story
        ? successStoryCampaign(story.slug)
        : input.utmCampaign?.trim() || null;
    const landingPath =
      input.landingPath?.trim() ||
      (post ? `/blog/${post.slug}` : story ? successStoryPath(story.slug) : null);
    const spamReason = await this.spamReason(input, ipAddress);
    const message = await this.admin.platformContactMessage.create({
      data: {
        spamReason,
        name: input.name,
        email: input.email,
        marketingConsentAt: input.acceptsMarketing ? new Date() : null,
        phone,
        company: clean(input.company, asked(settings.contactShowCompany)),
        units: clean(input.units, asked(settings.contactShowUnits)),
        profile: clean(input.profile, asked(settings.contactShowProfile)),
        message: text,
        ipAddress,
        kind,
        // De dónde vino y su primera página (SEO Avanzado cuenta las de Google).
        utmSource,
        utmMedium,
        utmCampaign,
        landingPath,
      },
    });
    if (spamReason) {
      this.logger.log(`[contacto] mensaje ${message.id} apartado como spam: ${spamReason}`);
      return;
    }
    await this.deliver(message, settings, input.salesCode?.trim() || null);
    if (calculator && (await this.canSendReport(message.email))) {
      await this.sendCalculatorReport(message.name, message.email, calculator);
    }
  }

  /**
   * Lo que ocurre con un mensaje que no es spam: correo al buzón del panel,
   * Leads, aviso por chat y notificación.
   */
  private async deliver(
    message: PlatformContactMessage,
    settings: PlatformWebsite,
    salesCode: string | null,
  ): Promise<void> {
    const kind = message.kind as PlatformContactKind;
    if (settings.contactEmail) {
      try {
        const mail = renderContactEmail(message, kind);
        const result = await this.email.sendRendered({
          to: settings.contactEmail,
          subject: mail.subject,
          html: mail.html,
          text: mail.text,
          replyTo: { email: message.email, name: message.name },
          kind: 'web_contact',
          tags: { type: 'platform_contact' },
        });
        if (!result.suppressed) {
          await this.admin.platformContactMessage.update({
            where: { id: message.id },
            data: { emailSent: true },
          });
        }
      } catch (err) {
        // Queda guardado y visible en el panel; no se le devuelve error al visitante.
        this.logger.warn(
          `[contacto] no se pudo enviar el aviso del mensaje ${message.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // El mensaje entra en Leads del panel admin (o se suma al lead que ya hay).
    await this.events
      .emitAsync(PLATFORM_LEAD_INBOUND, {
        contactMessageId: message.id,
        source: kind === 'contact' ? 'web_contact' : kind,
        name: message.name,
        email: message.email,
        phone: message.phone,
        company: message.company,
        units: message.units,
        profile: message.profile,
        message: message.message,
        utmSource: message.utmSource,
        utmMedium: message.utmMedium,
        utmCampaign: message.utmCampaign,
        salesCode,
      } satisfies PlatformLeadInboundEvent)
      .catch((err: unknown) =>
        this.logger.warn(`[contacto] el mensaje ${message.id} no entró en Leads: ${String(err)}`),
      );
    // Aviso por Telegram/Slack (lo escucha el módulo admin, si está activado).
    this.events.emit(PLATFORM_CONTACT_RECEIVED, {
      id: message.id,
      name: message.name,
      email: message.email,
      company: message.company,
      message: message.message,
    } satisfies PlatformContactReceivedEvent);
    await this.platform.notify({
      type: 'platform_contact.received',
      title: `${KIND_TITLES[kind]}: ${message.name}`,
      body: message.message.slice(0, 200),
      link: '/admin/leads',
    });
  }

  /**
   * Como mucho `CALCULATOR_REPORTS_PER_HOUR` informes a la misma dirección: la
   * escribe quien rellena el formulario y sin tope serviría para llenar un
   * buzón ajeno. La solicitud se guarda igual.
   */
  private async canSendReport(email: string): Promise<boolean> {
    const recent = await this.admin.platformContactMessage.count({
      where: {
        kind: 'calculator',
        email: emailEquals(email),
        createdAt: { gt: new Date(Date.now() - 60 * 60 * 1000) },
      },
    });
    // La que se acaba de guardar ya cuenta.
    return recent <= CALCULATOR_REPORTS_PER_HOUR;
  }

  /**
   * El informe de la calculadora para quien la ha usado. Lo que lleva son las
   * cifras calculadas aquí y, si parece un nombre, su nombre: la dirección la
   * escribe el visitante, por eso no puede llevar texto libre ni enlaces suyos.
   */
  private async sendCalculatorReport(
    name: string,
    email: string,
    calc: { input: ProfitabilityInput; result: ProfitabilityResult },
  ): Promise<void> {
    const web = (this.config.get<string>('WEB_BASE_URL') ?? 'https://trasteros.pro').replace(
      /\/$/,
      '',
    );
    const { html, text } = renderAdminEmail(calculatorReportMarkdown(name, calc, web));
    try {
      await this.email.sendRendered({
        to: email,
        subject: 'Tu cálculo de rentabilidad de trasteros',
        html,
        text,
        kind: 'web_contact',
        tags: { type: 'platform_calculator' },
      });
    } catch (err) {
      this.logger.warn(
        `[calculadora] no se pudo enviar el informe: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Recupera un envío apartado como spam: sigue el mismo camino que uno normal
   * (el informe de la calculadora no se reenvía).
   */
  async markNotSpam(id: string): Promise<PlatformContactMessageDto> {
    const { count } = await this.admin.platformContactMessage.updateMany({
      where: { id, spamReason: { not: null } },
      data: { spamReason: null },
    });
    const message = await this.findOrThrow(id);
    if (count > 0) await this.deliver(message, await this.row(), null);
    const row = await this.admin.platformContactMessage.findUniqueOrThrow({
      where: { id },
      include: WITH_ASSIGNEE,
    });
    return toMessageDto(row);
  }

  async listMessages(
    f: { cursor?: string; search?: string; handled?: boolean; spam?: boolean } = {},
  ): Promise<PlatformContactMessagesPageDto> {
    const take = 30;
    const where: Prisma.PlatformContactMessageWhereInput = {
      spamReason: f.spam ? { not: null } : null,
    };
    if (f.handled !== undefined) where.handledAt = f.handled ? { not: null } : null;
    if (f.search) {
      const contains = insensitiveContains(f.search);
      where.OR = [
        { name: contains },
        { email: contains },
        { company: contains },
        { message: contains },
      ];
    }
    const [rows, pending] = await Promise.all([
      this.admin.platformContactMessage.findMany({
        where,
        include: WITH_ASSIGNEE,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: take + 1,
        ...(f.cursor ? { cursor: { id: f.cursor }, skip: 1 } : {}),
      }),
      this.admin.platformContactMessage.count({ where: { handledAt: null, spamReason: null } }),
    ]);
    const page = rows.slice(0, take);
    return {
      items: page.map(toMessageDto),
      nextCursor: rows.length > take ? (page[page.length - 1]?.id ?? null) : null,
      pending,
    };
  }

  async deleteMessage(id: string): Promise<void> {
    const deleted = await this.admin.platformContactMessage.deleteMany({ where: { id } });
    if (deleted.count === 0) {
      throw new NotFoundException({ code: 'message_not_found', message: 'Mensaje no encontrado' });
    }
  }

  async setHandled(id: string, handled: boolean): Promise<PlatformContactMessageDto> {
    const existing = await this.admin.platformContactMessage.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException({ code: 'message_not_found', message: 'Mensaje no encontrado' });
    }
    const row = await this.admin.platformContactMessage.update({
      where: { id },
      data: { handledAt: handled ? new Date() : null },
      include: WITH_ASSIGNEE,
    });
    return toMessageDto(row);
  }

  /** Nota interna y quién lo lleva (un super admin activo). */
  async update(id: string, input: UpdateContactMessageInput): Promise<PlatformContactMessageDto> {
    await this.findOrThrow(id);
    if (input.assignedToId) {
      const admin = await this.admin.superAdmin.findFirst({
        where: { id: input.assignedToId, isActive: true },
        select: { id: true },
      });
      if (!admin) {
        throw new BadRequestException({
          code: 'invalid_assignee',
          message: 'Ese administrador no existe o está desactivado',
        });
      }
    }
    const row = await this.admin.platformContactMessage.update({
      where: { id },
      data: {
        ...(input.note !== undefined ? { note: input.note || null } : {}),
        ...(input.assignedToId !== undefined ? { assignedToId: input.assignedToId } : {}),
      },
      include: WITH_ASSIGNEE,
    });
    return toMessageDto(row);
  }

  /**
   * Responde al visitante desde el panel: sale con el remitente de «Contacto
   * web», queda en «Correos enviados» y el mensaje pasa a atendido.
   */
  async reply(id: string, input: ReplyContactMessageInput): Promise<PlatformContactMessageDto> {
    const msg = await this.findOrThrow(id);
    const settings = await this.row();
    const quote = msg.message
      .split('\n')
      .map((l) => `> ${l}`)
      .join('\n');
    const mail = renderAdminEmail(`${input.body}\n\n---\n\n${quote}`);
    const result = await this.email.sendRendered({
      to: msg.email,
      subject: input.subject,
      html: mail.html,
      text: mail.text,
      ...(settings.contactEmail ? { replyTo: { email: settings.contactEmail } } : {}),
      kind: 'web_contact',
      tags: { type: 'platform_contact_reply' },
    });
    if (result.suppressed) {
      throw new BadRequestException({
        code: 'email_suppressed',
        message: 'Esa dirección está bloqueada (rebotes o quejas): no se le puede escribir',
      });
    }
    const now = new Date();
    const row = await this.admin.platformContactMessage.update({
      where: { id },
      data: {
        repliedAt: now,
        replySubject: input.subject,
        replyBody: input.body,
        handledAt: msg.handledAt ?? now,
      },
      include: WITH_ASSIGNEE,
    });
    return toMessageDto(row);
  }

  /** Todos los mensajes (o los del filtro) en CSV para Excel. */
  async exportCsv(f: { search?: string; handled?: boolean } = {}): Promise<string> {
    const where: Prisma.PlatformContactMessageWhereInput = { spamReason: null };
    if (f.handled !== undefined) where.handledAt = f.handled ? { not: null } : null;
    if (f.search) {
      const contains = insensitiveContains(f.search);
      where.OR = [{ name: contains }, { email: contains }, { company: contains }];
    }
    const rows = await this.admin.platformContactMessage.findMany({
      where,
      include: WITH_ASSIGNEE,
      orderBy: { createdAt: 'desc' },
      take: 5000,
    });
    const cell = csvLineCell;
    const date = (d: Date | null) =>
      d ? d.toLocaleString('es-ES', { timeZone: 'Europe/Madrid' }) : '';
    const header = [
      'Fecha',
      'Nombre',
      'Email',
      'Teléfono',
      'Empresa',
      'Trasteros',
      'Perfil',
      'Mensaje',
      'Atendido',
      'Respondido',
      'Lo lleva',
      'Nota',
    ];
    const lines = rows.map((r) =>
      [
        date(r.createdAt),
        r.name,
        r.email,
        r.phone,
        r.company,
        r.units,
        r.profile,
        r.message,
        date(r.handledAt),
        date(r.repliedAt),
        r.assignedTo?.fullName ?? '',
        r.note,
      ]
        .map(cell)
        .join(';'),
    );
    return `${String.fromCharCode(0xfeff)}${[header.join(';'), ...lines].join('\r\n')}`;
  }

  private async findOrThrow(id: string): Promise<PlatformContactMessage> {
    const row = await this.admin.platformContactMessage.findUnique({ where: { id } });
    if (!row) {
      throw new NotFoundException({ code: 'message_not_found', message: 'Mensaje no encontrado' });
    }
    return row;
  }
}

function toSettingsDto(row: PlatformWebsite): PlatformContactSettingsDto {
  return {
    enabled: row.contactEnabled,
    email: row.contactEmail ?? '',
    title: row.contactTitle,
    subtitle: row.contactSubtitle,
    showPhone: row.contactShowPhone,
    requirePhone: row.contactShowPhone && row.contactRequirePhone,
    showCompany: row.contactShowCompany,
    showUnits: row.contactShowUnits,
    showProfile: row.contactShowProfile,
  };
}

export const PLATFORM_CONTACT_RECEIVED = 'platform.contact_received';

export interface PlatformContactReceivedEvent {
  id: string;
  name: string;
  email: string;
  company: string | null;
  message: string;
}

const WITH_ASSIGNEE = { assignedTo: { select: { fullName: true } } } as const;

function toMessageDto(
  r: PlatformContactMessage & { assignedTo?: { fullName: string } | null },
): PlatformContactMessageDto {
  return {
    id: r.id,
    name: r.name,
    email: r.email,
    phone: r.phone,
    company: r.company,
    units: r.units,
    profile: r.profile,
    message: r.message,
    emailSent: r.emailSent,
    handledAt: r.handledAt?.toISOString() ?? null,
    note: r.note,
    assignedToId: r.assignedToId,
    assignedToName: r.assignedTo?.fullName ?? null,
    repliedAt: r.repliedAt?.toISOString() ?? null,
    replySubject: r.replySubject,
    replyBody: r.replyBody,
    spamReason: r.spamReason,
    createdAt: r.createdAt.toISOString(),
  };
}

/** Correo al equipo con el mensaje (datos del visitante escapados). */
const KIND_TITLES: Record<PlatformContactKind, string> = {
  contact: 'Contacto desde la web',
  demo: 'Petición de demo',
  calculator: 'Calculadora de rentabilidad',
  blog: 'Contacto desde el blog',
  success_story: 'Contacto desde un caso de éxito',
};

const eur = (n: number) =>
  `${n.toLocaleString('es-ES', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} €`;

/** Las cifras de la calculadora en unas líneas (para el lead y el aviso). */
export function calculatorSummary(input: ProfitabilityInput, r: ProfitabilityResult): string {
  return [
    `Calculadora: ${input.units} trasteros a ${eur(input.avgPrice)}/mes con un ${input.occupancyPct} % de ocupación.`,
    `Ingresos ${eur(r.monthlyRevenue)}/mes, gastos ${eur(r.monthlyCosts)}/mes, beneficio ${eur(r.monthlyProfit)}/mes.`,
    r.breakEvenOccupancyPct !== null
      ? `Cubre gastos con un ${r.breakEvenOccupancyPct.toLocaleString('es-ES')} % de ocupación.`
      : 'Ni con el local lleno se cubren los gastos.',
    ...(input.investment > 0
      ? [
          r.paybackMonths !== null
            ? `Recupera ${eur(input.investment)} de inversión en ${r.paybackMonths} meses.`
            : `Con ${eur(input.investment)} de inversión, no se recupera con estas cifras.`,
        ]
      : []),
  ].join('\n');
}

/** El informe que recibe quien usa la calculadora (Markdown del correo de la plataforma). */
export function calculatorReportMarkdown(
  name: string,
  calc: { input: ProfitabilityInput; result: ProfitabilityResult },
  web: string,
): string {
  const { input: i, result: r } = calc;
  return [
    calculatorGreeting(name),
    '',
    'Aquí tienes el cálculo de rentabilidad de tu local de trasteros (importes sin IVA).',
    '',
    `**Tu local:** ${i.units} trasteros a ${eur(i.avgPrice)} al mes, con un ${i.occupancyPct} % de ocupación.`,
    '',
    `- Ingresos: **${eur(r.monthlyRevenue)} al mes** (${eur(r.yearlyRevenue)} al año)`,
    `- Gastos: ${eur(r.monthlyCosts)} al mes`,
    `- Beneficio: **${eur(r.monthlyProfit)} al mes** (${eur(r.yearlyProfit)} al año)`,
    ...(r.marginPct !== null ? [`- Margen: ${r.marginPct.toLocaleString('es-ES')} %`] : []),
    r.breakEvenUnits !== null && r.breakEvenOccupancyPct !== null
      ? `- Cubres gastos con **${r.breakEvenUnits} trasteros alquilados** (${r.breakEvenOccupancyPct.toLocaleString('es-ES')} % de ocupación)`
      : '- Ni con el local lleno se cubren los gastos: revisa precios o costes',
    ...(i.investment > 0
      ? [
          r.paybackMonths !== null
            ? `- Recuperas la inversión de ${eur(i.investment)} en unos **${r.paybackMonths} meses**`
            : `- Con estas cifras no se recupera la inversión de ${eur(i.investment)}`,
        ]
      : []),
    '',
    'Es una estimación: no incluye impuestos sobre el beneficio ni amortizaciones. Para afinarla, consulta con tu asesoría.',
    '',
    'Cada punto de ocupación cuenta. TrasterOS te ayuda a llenar los trasteros con reserva online y web con SEO local, y a cobrarlos sin perseguir a nadie.',
    '',
    `[[boton: Probar TrasterOS 30 días gratis | ${web}/register]]`,
  ].join('\n');
}

export function renderContactEmail(
  m: {
    name: string;
    email: string;
    phone: string | null;
    company: string | null;
    units: string | null;
    profile: string | null;
    message: string;
  },
  kind: PlatformContactKind = 'contact',
): { subject: string; html: string; text: string } {
  const rows: Array<[string, string | null]> = [
    ['Nombre', m.name],
    ['Email', m.email],
    ['Teléfono', m.phone],
    ['Empresa', m.company],
    ['Trasteros', m.units],
    ['Perfil', m.profile],
  ];
  const intro = {
    contact: 'Nuevo mensaje desde el formulario de contacto de la web.',
    demo: 'Alguien pide una demo de TrasterOS desde la web.',
    calculator: 'Alguien ha usado la calculadora de rentabilidad y ha pedido el informe.',
    blog: 'Alguien ha dejado sus datos en una entrada del blog de TrasterOS.',
    success_story: 'Alguien quiere algo así para su centro después de leer un caso de éxito.',
  }[kind];
  const present = rows.filter((r): r is [string, string] => Boolean(r[1]));
  const html = [
    `<p>${escapeHtml(intro)}</p>`,
    '<table style="border-collapse:collapse;font-size:14px">',
    ...present.map(
      ([k, v]) =>
        `<tr><td style="padding:4px 12px 4px 0;color:#64748b">${escapeHtml(k)}</td><td style="padding:4px 0">${escapeHtml(v)}</td></tr>`,
    ),
    '</table>',
    `<p style="white-space:pre-wrap;border-left:3px solid #2563eb;padding-left:12px">${escapeHtml(m.message)}</p>`,
    '<p style="color:#64748b">Responde a este correo para contestarle directamente.</p>',
  ].join('');
  const text = [intro, '', ...present.map(([k, v]) => `${k}: ${v}`), '', m.message].join('\n');
  return { subject: `${KIND_TITLES[kind]}: ${m.name}`, html, text };
}
