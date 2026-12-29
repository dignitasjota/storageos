import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { phoneKey } from '@storageos/shared';
import {
  type AnonymizePreviewDto,
  type AnonymizePreviewItemDto,
  type CreateDataSubjectRequestInput,
  DATA_SUBJECT_REQUEST_MAX_BACKDATE_DAYS,
  type DataSubjectRequestDto,
  type UpdateDataSubjectRequestInput,
} from '@storageos/shared';

import { todayInTimezone, zonedDayStart, zonedNextDayStart } from '../../common/format';
import { insensitiveEquals } from '../../common/insensitive-match';
import { attachmentKeysOf } from '../../common/message-attachments';
import { subtractAmounts } from '../../common/money';
import { readOpsFiles } from '../../common/ops-files';
import { anonymizePlatformEmailsAbout } from '../../common/platform-email-anonymize';
import { releaseReservedUnit } from '../../common/unit-holds';
import { anonymizeWebhookDeliveriesTx } from '../../common/webhook-anonymize';
import {
  anonymizeWhatsappConversations,
  customerWhatsappWhere,
} from '../../common/whatsapp-anonymize';
import { AuditService } from '../auth/audit.service';
import { DOMAIN_EVENTS, type UnitAvailablePayload } from '../automations/domain-events';
import { addMonthsUtc } from '../billing-saas/platform-due';
import { CommunicationsService } from '../communications/communications.service';
import { ContractsService } from '../contracts/contracts.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';
import { FilesService } from '../files/files.service';
import { assertNoDebitsBeforeAnonymize, debitsBlockingAnonymize } from '../sepa/live-debits';

import type { RequestMeta } from '../auth/auth.service';
import type { DataSubjectRequest, Prisma } from '@storageos/database';

/**
 * Servicio RGPD. Gestiona los derechos del titular de los datos:
 * acceso, rectificacion, supresion, portabilidad, restriccion.
 *
 * SLA legal: 1 mes desde `submitted_at`. El sistema fija `due_at`
 * automaticamente al crear la solicitud.
 *
 * **Supresion**: la legislacion fiscal espanyola (Ley 58/2003 art. 70.3
 * y RD 1619/2012 art. 17 + Verifactu RD 1007/2023) obliga a conservar
 * facturas durante 4-6 anyos. Por tanto el "borrado" anonimiza el
 * customer (nombre, email, telefono, direccion, documento) pero mantiene
 * sus facturas intactas (`invoices.customer_id` queda apuntando a un
 * customer anonimo). La anonimizacion es irreversible.
 */
const ANON = '*** ANONIMIZADO ***';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Claves que nunca salen en la exportación de un inquilino: contraseñas,
 * tokens y secretos (aunque vayan cifrados o con hash). Las huellas de los
 * documentos firmados (`documentHash`, `contentHash`) sí: son su prueba.
 */
const SECRET_KEY_RE =
  /^(portalPasswordHash|portalSessionVersion|secretHash|secretPreview|signatureImage)$|TokenHash$|Encrypted$/;

/** Copia de `value` sin las claves secretas (recorre objetos y listas). */
export function stripSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (value instanceof Date || value === null || typeof value !== 'object') return value;
  // Decimal de Prisma y otros objetos con toJSON: se dejan como están.
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(k)) continue;
    out[k] = stripSecrets(v);
  }
  return out;
}

/** IBAN enmascarado: solo los 4 últimos dígitos. */
function maskedIban(last4: string): string {
  return `**** **** **** **** **** ${last4}`;
}

@Injectable()
export class RgpdService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly files: FilesService,
    private readonly events: EventEmitter2,
    private readonly contracts: ContractsService,
    private readonly communications: CommunicationsService,
    private readonly admin: PrismaAdminService,
  ) {}

  async list(tenantId: string): Promise<DataSubjectRequestDto[]> {
    const { rows, names } = await this.prisma.withTenant(async (tx) => {
      const rows = await tx.dataSubjectRequest.findMany({
        orderBy: [{ submittedAt: 'desc' }],
      });
      const ids = [...new Set(rows.map((r) => r.customerId).filter((x): x is string => !!x))];
      const customers = ids.length
        ? await tx.customer.findMany({
            where: { id: { in: ids } },
            select: { id: true, firstName: true, lastName: true, companyName: true },
          })
        : [];
      const names = new Map(
        customers.map((c) => [
          c.id,
          c.companyName || [c.firstName, c.lastName].filter(Boolean).join(' ') || null,
        ]),
      );
      return { rows, names };
    }, tenantId);
    return rows.map((r) => this.toDto(r, r.customerId ? names.get(r.customerId) : null));
  }

  async create(args: {
    tenantId: string;
    userId: string;
    input: CreateDataSubjectRequestInput;
    meta: RequestMeta;
  }): Promise<DataSubjectRequestDto> {
    const submittedAt = new Date();
    const created = await this.prisma.withTenant(async (tx) => {
      const tz =
        (await tx.tenant.findUnique({ where: { id: args.tenantId }, select: { timezone: true } }))
          ?.timezone ?? 'Europe/Madrid';
      const { receivedAt, dueAt } = requestDates(submittedAt, args.input.receivedAt, tz);
      if (args.input.customerId) {
        const customer = await tx.customer.findFirst({
          where: { id: args.input.customerId },
          select: { id: true },
        });
        if (!customer) {
          throw new NotFoundException({
            code: 'customer_not_found',
            message: 'El inquilino no existe.',
          });
        }
      }
      return tx.dataSubjectRequest.create({
        data: {
          tenantId: args.tenantId,
          ...(args.input.customerId ? { customerId: args.input.customerId } : {}),
          email: args.input.email,
          requestType: args.input.requestType,
          submittedAt,
          receivedAt,
          dueAt,
          notes: args.input.notes?.trim() || null,
          handledByUserId: args.userId,
        },
      });
    }, args.tenantId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'rgpd.request_created',
      entityType: 'DataSubjectRequest',
      entityId: created.id,
      changes: { requestType: args.input.requestType, email: args.input.email },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(created);
  }

  /**
   * Exporta todos los datos personales de un inquilino en un JSON (derecho de
   * acceso y portabilidad). Sin contraseñas, tokens ni secretos; las cuentas
   * bancarias solo con los 4 últimos dígitos. Queda en el registro de actividad.
   */
  async exportCustomerData(
    tenantId: string,
    customerId: string,
    actor?: { userId: string; meta: RequestMeta },
  ): Promise<Record<string, unknown>> {
    const data = await this.prisma.withTenant(async (tx) => {
      const exists = await tx.customer.findFirst({
        where: { id: customerId },
        select: { id: true },
      });
      if (!exists) {
        throw new NotFoundException({
          code: 'customer_not_found',
          message: 'El inquilino no existe.',
        });
      }
      const customer = await tx.customer.findUniqueOrThrow({
        where: { id: customerId },
        include: {
          documents: true,
          contracts: {
            include: {
              events: true,
              // Firmas y condiciones generales aceptadas (con su evidencia).
              signatures: {
                select: {
                  signerName: true,
                  signerEmail: true,
                  method: true,
                  channel: true,
                  documentHash: true,
                  ipAddress: true,
                  userAgent: true,
                  signedAt: true,
                },
              },
              // Anexos (texto, estado y evidencia de la firma).
              annexes: {
                select: {
                  number: true,
                  title: true,
                  status: true,
                  termsText: true,
                  documentHash: true,
                  signerName: true,
                  signatureMethod: true,
                  ipAddress: true,
                  userAgent: true,
                  signedAt: true,
                  cancelledAt: true,
                  createdAt: true,
                },
              },
              legalDocAcceptances: {
                select: {
                  channel: true,
                  ipAddress: true,
                  userAgent: true,
                  acceptedAt: true,
                  version: {
                    select: { title: true, version: true, contentHash: true, content: true },
                  },
                },
              },
            },
          },
          reservations: true,
          // Sin las notas internas del negocio, como el resto de notas internas.
          invoices: { include: { items: true, payments: true }, omit: { internalNotes: true } },
          paymentMethods: { select: { id: true, type: true, brand: true, last4: true } },
          consents: true,
          contacts: true,
          documentRequests: true,
        },
      });
      const whatsappConversations = await tx.whatsappConversation.findMany({
        where: customerWhatsappWhere(customerId, customer.phone),
        select: {
          waId: true,
          contactName: true,
          createdAt: true,
          messages: {
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: { direction: true, sender: true, body: true, createdAt: true },
          },
        },
      });
      const webChatConversations = await tx.webChatConversation.findMany({
        where: webChatConversationsOf(customerId, customer.email),
        select: {
          createdAt: true,
          pagePath: true,
          messages: {
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: { role: true, content: true, createdAt: true },
          },
        },
      });
      const legacyInvoices = await tx.legacyInvoice.findMany({
        where: { customerId },
        orderBy: [{ issueDate: 'asc' }, { number: 'asc' }],
        select: {
          sourceSystem: true,
          number: true,
          issueDate: true,
          dueDate: true,
          concept: true,
          unitLabel: true,
          base: true,
          taxAmount: true,
          total: true,
          amountPaid: true,
          status: true,
          paidAt: true,
        },
      });
      const [messages, communications, credentials, accessLogs, incidents, mandates] =
        await Promise.all([
          // El chat con el equipo (sin las notas internas que el inquilino no ve).
          tx.customerMessage.findMany({
            where: { customerId, isInternal: false },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: {
              senderType: true,
              channel: true,
              body: true,
              attachmentName: true,
              createdAt: true,
            },
          }),
          tx.communication.findMany({
            where: { customerId },
            orderBy: { createdAt: 'asc' },
            select: {
              channel: true,
              status: true,
              recipient: true,
              subject: true,
              bodyText: true,
              source: true,
              sentAt: true,
              createdAt: true,
            },
          }),
          tx.accessCredential.findMany({
            where: { customerId },
            select: {
              method: true,
              status: true,
              label: true,
              holderName: true,
              validFrom: true,
              expiresAt: true,
              activatedAt: true,
              suspendedAt: true,
              revokedAt: true,
              lastUsedAt: true,
              createdAt: true,
            },
          }),
          tx.accessLog.findMany({
            where: { customerId },
            orderBy: { occurredAt: 'desc' },
            take: 2000,
            select: { method: true, result: true, reason: true, occurredAt: true },
          }),
          tx.incident.findMany({
            where: { customerId, deletedAt: null },
            orderBy: { createdAt: 'asc' },
            select: {
              title: true,
              description: true,
              category: true,
              status: true,
              severity: true,
              occurredAt: true,
              resolution: true,
              resolvedAt: true,
              createdAt: true,
            },
          }),
          tx.sepaMandate.findMany({
            where: { customerId },
            select: {
              reference: true,
              ibanLast4: true,
              bic: true,
              status: true,
              signatureStatus: true,
              signedAt: true,
              signerName: true,
              signatureMethod: true,
              debtorName: true,
              debtorAddress: true,
              debtorPostalCode: true,
              debtorCity: true,
              debtorCountry: true,
              documentText: true,
              lastCollectedAt: true,
              createdAt: true,
            },
          }),
        ]);
      return {
        customer,
        chatMessages: messages,
        communications,
        accessCredentials: credentials,
        accessLogs,
        incidents,
        sepaMandates: mandates.map(({ ibanLast4, ...m }) => ({
          ...m,
          iban: maskedIban(ibanLast4),
        })),
        whatsappConversations,
        webChatConversations,
        // Facturas del sistema anterior (histórico importado).
        legacyInvoices,
      };
    }, tenantId);
    if (actor) {
      await this.audit.write({
        tenantId,
        userId: actor.userId,
        action: 'rgpd.customer_exported',
        entityType: 'Customer',
        entityId: customerId,
        ipAddress: actor.meta.ipAddress ?? null,
        userAgent: actor.meta.userAgent ?? null,
      });
    }
    return stripSecrets(data) as Record<string, unknown>;
  }

  /**
   * Anonimiza un customer. Mantiene sus facturas (obligacion fiscal) pero
   * sustituye los datos personales por placeholders.
   *
   * Importante: invoices.customer_id sigue apuntando al mismo row, pero
   * los campos personales del customer quedan vacios (`*** ANONIMIZADO ***`).
   * Esto permite imprimir facturas historicas con `Cliente: *** ANONIMIZADO ***`
   * cumpliendo a la vez derecho al olvido y obligacion fiscal.
   */
  async anonymizeCustomer(args: {
    tenantId: string;
    userId: string;
    customerId: string;
    requestId?: string;
    /** Ya sabe que debe dinero y quiere anonimizarlo igual. */
    confirmDebt?: boolean;
    meta: RequestMeta;
  }): Promise<void> {
    const draftIds = await this.assertCanAnonymize(args);
    // Sus borradores se cancelan (sueltan el trastero que guardaban).
    for (const contractId of draftIds) {
      await this.contracts.cancel({
        tenantId: args.tenantId,
        userId: args.userId,
        contractId,
        input: { reason: 'Inquilino anonimizado (protección de datos)' },
        meta: args.meta,
      });
    }
    const chatAttachmentKeys: string[] = [];
    const freedUnitIds: string[] = [];
    const filesToDelete = await this.prisma.withTenant(async (tx) => {
      const customer = await tx.customer.findUnique({
        where: { id: args.customerId },
      });
      if (!customer) {
        throw new NotFoundException({
          code: 'customer_not_found',
          message: 'El inquilino no existe.',
        });
      }
      const activeContract = await tx.contract.findFirst({
        where: { customerId: args.customerId, status: { in: ['active', 'ending'] } },
      });
      if (activeContract) {
        throw new BadRequestException({
          code: 'has_active_contract',
          message: 'No se puede anonimizar un cliente con contratos activos',
        });
      }
      // Las notas internas de sus facturas (las que salen en ellas se
      // conservan). Antes de bloquear los mandatos: la remesa bloquea primero las
      // facturas y después los mandatos, y al revés habría interbloqueo.
      await tx.invoice.updateMany({
        where: { customerId: args.customerId, internalNotes: { not: null } },
        data: { internalNotes: null },
      });
      // Otra vez, ya con sus mandatos bloqueados: pudo entrar en una remesa.
      await assertNoDebitsBeforeAnonymize(tx, args.customerId);
      // Ficheros de sus documentos (DNI, justificantes…): se borran del almacén.
      const documents = await tx.customerDocument.findMany({
        where: { customerId: args.customerId },
        select: { fileUrl: true },
      });
      const documentKeys = documents
        .map((d) => this.files.keyFromPublicUrl('uploads', d.fileUrl))
        .filter((k): k is string => !!k);
      await tx.customer.update({
        where: { id: args.customerId },
        data: {
          firstName: ANON,
          lastName: '',
          companyName: customer.companyName ? ANON : null,
          email: null,
          phone: null,
          address: null,
          city: null,
          postalCode: null,
          documentNumber: null,
          billToName: null,
          billToTaxId: null,
          billToAddress: null,
          billToPostalCode: null,
          billToCity: null,
          billToCountry: null,
          emergencyContactName: null,
          emergencyContactPhone: null,
          billingEmail: null,
          notes: null,
          tags: [],
          portalAccessEnabled: false,
          portalPasswordHash: null,
          // Cierra las sesiones del área de clientes que siguieran abiertas.
          portalSessionVersion: { increment: 1 },
          referralCode: null,
          deletedAt: new Date(),
        },
      });
      const customerId = args.customerId;
      // Borrar documentos del cliente (no son obligatorios fiscalmente).
      await tx.customerDocument.deleteMany({ where: { customerId } });
      await tx.customerDocumentRequest.deleteMany({ where: { customerId } });
      await tx.customerContact.deleteMany({ where: { customerId } });
      // Trasteros que se le cedieron: sin su nombre ni su teléfono.
      await tx.unitCession.updateMany({
        where: { customerId },
        data: {
          holderName: '*** ANONIMIZADO ***',
          holderPhone: null,
          notes: null,
          depositNotes: null,
        },
      });
      // Sus códigos: el principal y los demás de esas cesiones (por su id).
      const cededIds = (
        await tx.unitCession.findMany({ where: { customerId }, select: { id: true } })
      ).map((c) => c.id);
      await tx.accessCredential.updateMany({
        where: {
          OR: [
            { unitCessions: { some: { customerId } } },
            ...cededIds.map((id) => ({ metadata: { path: ['cessionId'], equals: id } })),
          ],
        },
        // El nombre de un código («Para Ana») también es un dato suyo.
        data: { holderName: '*** ANONIMIZADO ***', label: null },
      });
      // Borrar metodos de pago.
      await tx.paymentMethod.deleteMany({ where: { customerId } });

      // Accesos: revocados y sin secreto, tarjeta ni cara (el PIN no debe abrir
      // nada y la foto es un dato biométrico).
      const faces = await tx.accessCredential.findMany({
        where: { customerId, facePhotoKey: { not: null } },
        select: { facePhotoKey: true },
      });
      await tx.accessCredential.updateMany({
        where: { customerId },
        data: {
          status: 'revoked',
          revokedAt: new Date(),
          secretHash: null,
          secretPreview: null,
          secretEncrypted: null,
          rfidUid: null,
          facePhotoKey: null,
          label: null,
          metadata: {},
        },
      });
      await tx.pushSubscription.deleteMany({ where: { customerId } });

      // Lo que el inquilino escribió o lo que el equipo anotó sobre él.
      // Los adjuntos del chat (fotos, PDF) también se borran.
      const chatFiles = await tx.customerMessage.findMany({
        where: { customerId, attachmentKey: { not: null } },
        select: { attachmentKey: true, extraAttachments: true },
      });
      chatAttachmentKeys.push(...chatFiles.flatMap(attachmentKeysOf));
      await tx.customerMessage.updateMany({
        where: { customerId },
        data: {
          body: ANON,
          attachmentKey: null,
          attachmentMime: null,
          attachmentName: null,
          extraAttachments: [],
        },
      });
      await tx.customerInteraction.updateMany({ where: { customerId }, data: { content: ANON } });
      // Facturas del sistema anterior: se conservan el número, las fechas y los
      // importes; el concepto y el trastero tal como venían, no.
      await tx.legacyInvoice.updateMany({
        where: { customerId },
        data: { concept: null, unitLabel: null },
      });
      // Las personas autorizadas son datos de terceros: se borran.
      await tx.customerAuthorizedPerson.deleteMany({ where: { customerId } });
      await tx.customerFollowup.updateMany({
        where: { customerId },
        data: { title: ANON, note: null },
      });
      await tx.review.updateMany({
        where: { customerId },
        data: { comment: null, ip: null, userAgent: null },
      });
      await tx.unitChangeRequest.updateMany({
        where: { customerId },
        data: { note: ANON, resolutionNote: null },
      });
      await tx.unitRequest.updateMany({
        where: { customerId },
        data: { note: ANON, resolutionNote: null },
      });
      // Citas para retirar los bienes de un impago: sin notas; las pendientes se anulan.
      await tx.delinquencyPickupRequest.updateMany({
        where: { customerId, status: 'pending' },
        data: { status: 'cancelled', resolvedAt: new Date() },
      });
      await tx.delinquencyPickupRequest.updateMany({
        where: { customerId },
        data: { note: null, resolutionNote: null },
      });
      // Las reglas de la conciliación llevan su nombre como en el banco.
      await tx.bankMatchRule.deleteMany({ where: { customerId } });
      await tx.reservation.updateMany({
        where: { customerId },
        data: { notes: null, cancelReason: null },
      });
      // Fuera de la cola: si le tocara, se guardaría un trastero para nadie.
      const held = await tx.waitlistEntry.findMany({
        where: { customerId, status: 'notified', heldUnitId: { not: null } },
        select: { heldUnitId: true },
      });
      await tx.waitlistEntry.updateMany({
        where: { customerId, status: { in: ['waiting', 'notified'] } },
        data: {
          status: 'cancelled',
          holdTokenHash: null,
          interestTokenHash: null,
          preassignedUnitId: null,
        },
      });
      await tx.waitlistEntry.updateMany({
        where: { customerId },
        data: { contactName: ANON, contactEmail: ANON, contactPhone: null, notes: null },
      });
      for (const { heldUnitId } of held) {
        if (
          heldUnitId &&
          (await releaseReservedUnit(tx, {
            tenantId: args.tenantId,
            unitId: heldUnitId,
            userId: args.userId,
            reason: 'Lista de espera: inquilino anonimizado',
          }))
        ) {
          freedUnitIds.push(heldUnitId);
        }
      }

      // Correos y mensajes que se le enviaron (el texto lleva sus datos).
      await tx.communication.updateMany({
        where: { customerId },
        data: {
          recipient: ANON,
          subject: ANON,
          bodyText: ANON,
          bodyHtml: null,
          variables: {},
          secretsEncrypted: null,
          errorMessage: null,
        },
      });
      // Sus conversaciones del chat de la web (nombre, teléfono, DNI de la
      // reserva…): se borran, antes de quitarle el email al contacto.
      await tx.webChatConversation.deleteMany({
        where: webChatConversationsOf(customerId, customer.email),
      });
      // Su ficha de contacto (lead) de antes de ser cliente: la convertida, la
      // de su email o, si no tiene email, la de su teléfono (por sus 9 últimas
      // cifras, como al juntar contactos: «600 555 444» = «+34600555444»).
      {
        const key = customer.email ? null : phoneKey(customer.phone);
        const byPhone = key
          ? await tx.$queryRaw<{ id: string }[]>`
              SELECT id FROM leads
               WHERE right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 9) = ${key}`
          : [];
        const theirLeads = {
          OR: [
            { convertedCustomerId: customerId },
            ...(customer.email ? [{ email: insensitiveEquals(customer.email) }] : []),
            ...(byPhone.length > 0 ? [{ id: { in: byPhone.map((r) => r.id) } }] : []),
          ],
        };
        // Lo enviado por webhook sobre esta persona (también de las fichas que
        // se fusionaron con la suya), antes de quitarle el email al contacto.
        const leads = await tx.lead.findMany({ where: theirLeads, select: { id: true } });
        const merged = await tx.customer.findMany({
          where: { mergedIntoCustomerId: customerId },
          select: { id: true },
        });
        await anonymizeWebhookDeliveriesTx(tx, {
          customerIds: [customerId, ...merged.map((c) => c.id)],
          leadIds: leads.map((l) => l.id),
        });
        await tx.lead.updateMany({
          where: theirLeads,
          data: {
            firstName: ANON,
            lastName: null,
            companyName: null,
            email: null,
            phone: null,
            message: null,
            metadata: {},
            deletedAt: new Date(),
          },
        });
      }

      // Fotos de inspección del trastero (entrada/salida).
      const photos = await tx.contractInspectionPhoto.findMany({
        where: { contract: { customerId } },
        select: { id: true, key: true },
      });
      await tx.contractInspectionPhoto.deleteMany({
        where: { id: { in: photos.map((p) => p.id) } },
      });
      // Fotos de sus incidencias (las que subió y las del equipo).
      const incidents = await tx.incident.findMany({
        where: { customerId, NOT: { photos: { equals: [] } } },
        select: { id: true, photos: true },
      });
      const incidentPhotoKeys = incidents.flatMap((i) => readOpsFiles(i.photos).map((f) => f.key));
      if (incidents.length > 0) {
        await tx.incident.updateMany({
          where: { id: { in: incidents.map((i) => i.id) } },
          data: { photos: [] },
        });
      }
      // Lo que escribió en la conversación de sus incidencias (y sus fotos).
      await tx.incidentComment.updateMany({
        where: { fromCustomer: true, incident: { customerId } },
        data: { body: ANON, attachments: [] },
      });
      // Las que reportó él desde el área de clientes llevan su nombre y su texto;
      // las del equipo conservan el texto (son del local), pero sin su nombre.
      await tx.incident.updateMany({
        where: { customerId, reportedByUserId: null, reportedByExternal: { startsWith: 'Portal' } },
        data: { title: ANON, description: ANON, reportedByExternal: 'Portal' },
      });
      await tx.incident.updateMany({
        where: {
          customerId,
          reportedByExternal: { not: null },
          NOT: { reportedByExternal: 'Portal' },
        },
        data: { reportedByExternal: null },
      });
      // Mandatos SEPA: se dan de baja. Se conservan referencia, fecha y cuenta
      // (cifrada) porque son la prueba ante una reclamación de un adeudo ya
      // cobrado (el banco la admite hasta 13 meses después), igual que la firma
      // del contrato y los preavisos de las remesas.
      await tx.sepaMandate.updateMany({
        where: { customerId, status: 'active' },
        data: { status: 'cancelled' },
      });
      // Firma del contrato y condiciones generales aceptadas: se conservan como
      // prueba (qué se firmó, qué versión, cuándo y por qué canal) sin la IP,
      // el navegador ni el email de quien firmó.
      await tx.contractSignature.updateMany({
        where: { contract: { customerId } },
        data: { ipAddress: null, userAgent: null, signerEmail: null },
      });
      await tx.contractAnnex.updateMany({
        where: { contract: { customerId } },
        data: { ipAddress: null, userAgent: null, sentTo: null },
      });
      // Identificador de Google Analytics de su navegador (reserva desde la web).
      await tx.contract.updateMany({
        where: { customerId, ga4ClientId: { not: null } },
        data: { ga4ClientId: null, ga4SessionId: null },
      });
      await tx.legalDocAcceptance.updateMany({
        where: { customerId },
        data: { ipAddress: null, userAgent: null },
      });
      const fileKeys = [
        ...documentKeys,
        ...faces.map((f) => f.facePhotoKey!),
        ...photos.map((p) => p.key),
        ...incidentPhotoKeys,
      ];
      // Conversaciones de WhatsApp: sin texto ni número.
      const whatsapp = await anonymizeWhatsappConversations(
        tx,
        customerWhatsappWhere(args.customerId, customer.phone),
      );
      if (args.requestId) {
        await tx.dataSubjectRequest.update({
          where: { id: args.requestId },
          data: { status: 'fulfilled', fulfilledAt: new Date() },
        });
      }
      return [...whatsapp.mediaKeys, ...fileKeys];
    }, args.tenantId);
    // Avisos al equipo que lo nombran en el historial de correos de la
    // plataforma (tabla global: con la conexión de administración).
    await anonymizePlatformEmailsAbout(this.admin, {
      tenantId: args.tenantId,
      customerIds: [args.customerId],
    });
    await this.files.deleteObjects('uploads', [...filesToDelete, ...chatAttachmentKeys]);
    // Fotos que subió para una incidencia y no llegó a enviar.
    await this.files
      .deleteByPrefix('uploads', `${args.tenantId}/incidents/portal/${args.customerId}/`)
      .catch(() => undefined);
    for (const unitId of freedUnitIds) {
      this.events.emit(DOMAIN_EVENTS.unit_available, {
        tenantId: args.tenantId,
        unitId,
      } satisfies UnitAvailablePayload);
    }
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'rgpd.customer_anonymized',
      entityType: 'Customer',
      entityId: args.customerId,
      changes: {
        ...(args.requestId ? { requestId: args.requestId } : {}),
        ...(draftIds.length > 0 ? { cancelledDrafts: draftIds.length } : {}),
      },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
  }

  /**
   * Lo mismo que impide borrar a un inquilino: contratos vivos, reservas y deuda
   * (salvo que se confirme); y los adeudos de una remesa sin resolver. Devuelve sus borradores, que se cancelan antes.
   */
  private async assertCanAnonymize(args: {
    tenantId: string;
    customerId: string;
    requestId?: string;
    confirmDebt?: boolean;
  }): Promise<string[]> {
    if (args.requestId !== undefined && !UUID_RE.test(args.requestId)) {
      throw new BadRequestException({
        code: 'invalid_request_id',
        message: 'La solicitud indicada no es válida.',
      });
    }
    return this.prisma.withTenant(async (tx) => {
      const customer = await tx.customer.findFirst({
        where: { id: args.customerId },
        select: { id: true, email: true },
      });
      if (!customer) {
        throw new NotFoundException({
          code: 'customer_not_found',
          message: 'El inquilino no existe.',
        });
      }
      if (args.requestId) {
        const request = await tx.dataSubjectRequest.findFirst({
          where: { id: args.requestId },
          select: { customerId: true, email: true },
        });
        if (!request) {
          throw new NotFoundException({
            code: 'request_not_found',
            message: 'Solicitud no encontrada.',
          });
        }
        const same = request.customerId
          ? request.customerId === args.customerId
          : !!customer.email && request.email.toLowerCase() === customer.email.toLowerCase();
        if (!same) {
          throw new BadRequestException({
            code: 'request_customer_mismatch',
            message: 'La solicitud es de otra persona.',
          });
        }
      }
      const live = await tx.contract.count({
        where: {
          customerId: args.customerId,
          status: { in: ['active', 'ending'] },
          deletedAt: null,
        },
      });
      if (live > 0) {
        throw new BadRequestException({
          code: 'has_active_contract',
          message: 'No se puede anonimizar un cliente con contratos activos',
        });
      }
      const reservations = await tx.reservation.count({
        where: { customerId: args.customerId, status: { in: ['pending', 'confirmed'] } },
      });
      if (reservations > 0) {
        throw new ConflictException({
          code: 'customer_has_reservations',
          message: 'Tiene una reserva en curso: cancélala antes de anonimizarlo.',
        });
      }
      await assertNoDebitsBeforeAnonymize(tx, args.customerId);
      const debt = await tx.invoice.aggregate({
        where: {
          customerId: args.customerId,
          status: { in: ['issued', 'overdue'] },
          deletedAt: null,
        },
        _sum: { total: true, amountPaid: true },
      });
      const pending = subtractAmounts(
        Number(debt._sum.total ?? 0),
        Number(debt._sum.amountPaid ?? 0),
      );
      if (pending > 0 && !args.confirmDebt) {
        throw new ConflictException({
          code: 'customer_has_debt',
          message: 'Tiene facturas pendientes de cobro.',
          details: { amount: pending },
        });
      }
      const drafts = await tx.contract.findMany({
        where: { customerId: args.customerId, status: 'draft', deletedAt: null },
        select: { id: true },
      });
      return drafts.map((d) => d.id);
    }, args.tenantId);
  }

  async updateRequest(args: {
    tenantId: string;
    userId: string;
    id: string;
    input: UpdateDataSubjectRequestInput;
    meta: RequestMeta;
  }): Promise<DataSubjectRequestDto> {
    const row = await this.prisma.withTenant(async (tx) => {
      const current = await tx.dataSubjectRequest.findUnique({ where: { id: args.id } });
      if (!current) {
        throw new NotFoundException({
          message: 'Solicitud no encontrada',
          code: 'request_not_found',
        });
      }
      const closing = args.input.status === 'fulfilled' || args.input.status === 'denied';
      const denying = args.input.status === 'denied';
      const updated = await tx.dataSubjectRequest.update({
        where: { id: args.id },
        data: {
          status: args.input.status,
          handledByUserId: args.userId,
          fulfilledAt: closing ? (current.fulfilledAt ?? new Date()) : null,
          // El motivo solo tiene sentido en una denegada.
          rejectionReason: denying ? (args.input.rejectionReason?.trim() ?? null) : null,
          ...(args.input.notes !== undefined ? { notes: args.input.notes } : {}),
        },
      });
      const tenant =
        denying && current.status !== 'denied'
          ? await tx.tenant.findUnique({
              where: { id: args.tenantId },
              select: { name: true, timezone: true },
            })
          : null;
      return { updated, tenant };
    }, args.tenantId);
    const notified = row.tenant
      ? await this.notifyDenial(args.tenantId, row.updated, row.tenant)
      : false;
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'rgpd.request_updated',
      entityType: 'DataSubjectRequest',
      entityId: args.id,
      changes: {
        status: args.input.status,
        ...(args.input.status === 'denied'
          ? { rejectionReason: row.updated.rejectionReason, notified }
          : {}),
      },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(row.updated);
  }

  /**
   * Comunica al interesado que se deniega su solicitud, por qué y que puede
   * reclamar ante la AEPD. Sale con la marca del negocio (outbox). Devuelve si
   * se ha encolado el correo.
   */
  private async notifyDenial(
    tenantId: string,
    request: DataSubjectRequest,
    tenant: { name: string; timezone: string },
  ): Promise<boolean> {
    if (!request.email.includes('@')) return false;
    const received = request.receivedAt ?? request.submittedAt;
    const day = new Intl.DateTimeFormat('es-ES', {
      timeZone: tenant.timezone,
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(received);
    const bodyText = [
      'Hola:',
      `El ${day} nos pediste ${REQUEST_TYPE_TEXT[request.requestType]}. Hemos revisado tu solicitud y no podemos atenderla.`,
      `Motivo: ${request.rejectionReason ?? ''}`,
      'Si no estás de acuerdo, puedes presentar una reclamación ante la Agencia Española de Protección de Datos (www.aepd.es).',
      `Un saludo,\n${tenant.name}`,
    ].join('\n\n');
    try {
      await this.communications.enqueue({
        tenantId,
        channel: 'email',
        recipient: request.email,
        subject: `Tu solicitud sobre tus datos personales — ${tenant.name}`,
        bodyText,
        ...(request.customerId ? { customerId: request.customerId } : {}),
        source: 'rgpd.request_denied',
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Qué pasará al anonimizar a un inquilino: lo que se borra, lo que se
   * conserva por ley y lo que lo impide o pide confirmación.
   */
  async anonymizePreview(tenantId: string, customerId: string): Promise<AnonymizePreviewDto> {
    return this.prisma.withTenant(async (tx) => {
      const customer = await tx.customer.findFirst({
        where: { id: customerId },
        select: {
          email: true,
          phone: true,
          firstName: true,
          lastName: true,
          companyName: true,
        },
      });
      if (!customer) {
        throw new NotFoundException({
          code: 'customer_not_found',
          message: 'El inquilino no existe.',
        });
      }
      const [
        documents,
        documentRequests,
        contacts,
        authorized,
        paymentMethods,
        credentials,
        messages,
        interactions,
        communications,
        whatsapp,
        webChats,
        photos,
        incidentsWithPhotos,
        waitlist,
        invoices,
        legacyInvoices,
        contracts,
        mandates,
        liveContracts,
        reservations,
        drafts,
        debt,
        debits,
      ] = await Promise.all([
        tx.customerDocument.count({ where: { customerId } }),
        tx.customerDocumentRequest.count({ where: { customerId } }),
        tx.customerContact.count({ where: { customerId } }),
        tx.customerAuthorizedPerson.count({ where: { customerId } }),
        tx.paymentMethod.count({ where: { customerId } }),
        tx.accessCredential.count({ where: { customerId, revokedAt: null } }),
        tx.customerMessage.count({ where: { customerId } }),
        tx.customerInteraction.count({ where: { customerId } }),
        tx.communication.count({ where: { customerId } }),
        tx.whatsappConversation.count({
          where: customerWhatsappWhere(customerId, customer.phone),
        }),
        tx.webChatConversation.count({ where: webChatConversationsOf(customerId, customer.email) }),
        tx.contractInspectionPhoto.count({ where: { contract: { customerId } } }),
        tx.incident.count({ where: { customerId, NOT: { photos: { equals: [] } } } }),
        tx.waitlistEntry.count({
          where: { customerId, status: { in: ['waiting', 'notified'] } },
        }),
        tx.invoice.count({ where: { customerId, deletedAt: null } }),
        tx.legacyInvoice.count({ where: { customerId } }),
        tx.contract.count({ where: { customerId, deletedAt: null } }),
        tx.sepaMandate.count({ where: { customerId } }),
        tx.contract.count({
          where: { customerId, status: { in: ['active', 'ending'] }, deletedAt: null },
        }),
        tx.reservation.count({
          where: { customerId, status: { in: ['pending', 'confirmed'] } },
        }),
        tx.contract.count({ where: { customerId, status: 'draft', deletedAt: null } }),
        tx.invoice.aggregate({
          where: { customerId, status: { in: ['issued', 'overdue'] }, deletedAt: null },
          _sum: { total: true, amountPaid: true },
        }),
        debitsBlockingAnonymize(tx, customerId),
      ]);
      const item = (label: string, count: number, note?: string): AnonymizePreviewItemDto[] =>
        count > 0 ? [{ label, count, ...(note ? { note } : {}) }] : [];
      const deleted: AnonymizePreviewItemDto[] = [
        {
          label: 'Datos personales de la ficha',
          count: null,
          note: 'Nombre, email, teléfono, dirección, documento, contacto de emergencia, notas y etiquetas. También el acceso a su área de clientes.',
        },
        ...item('Documentos subidos', documents, 'Se borran también los ficheros.'),
        ...item('Documentos pedidos', documentRequests),
        ...item('Contactos de la empresa', contacts),
        ...item('Personas autorizadas', authorized),
        ...item('Tarjetas y cuentas guardadas', paymentMethods),
        ...item('Accesos (PIN, tarjetas, cara)', credentials, 'Se revocan: dejan de abrir.'),
        ...item('Mensajes del chat', messages, 'Se vacía el texto y se borran los adjuntos.'),
        ...item('Notas del equipo', interactions),
        ...item('Correos y mensajes enviados', communications, 'Se vacía el texto.'),
        ...item('Conversaciones de WhatsApp', whatsapp),
        ...item('Conversaciones del chat de la web', webChats),
        ...item('Fotos de entrada y salida', photos),
        ...item('Incidencias con fotos', incidentsWithPhotos, 'Se borran las fotos.'),
        ...item('Puestos en la lista de espera', waitlist, 'Se cancelan.'),
      ];
      const kept: AnonymizePreviewItemDto[] = [
        ...item(
          'Facturas',
          invoices,
          'Obligación fiscal: se conservan, con el inquilino como «anonimizado».',
        ),
        ...item(
          'Facturas del sistema anterior',
          legacyInvoices,
          'Se conservan el número, las fechas y los importes; se vacía el concepto.',
        ),
        ...item(
          'Contratos y su firma',
          contracts,
          'Prueba de lo firmado y cuándo, sin la IP ni el navegador.',
        ),
        ...item(
          'Mandatos SEPA',
          mandates,
          'Se dan de baja, pero se conservan como prueba ante una devolución del banco.',
        ),
      ];
      const pending = subtractAmounts(
        Number(debt._sum.total ?? 0),
        Number(debt._sum.amountPaid ?? 0),
      );
      const name =
        customer.companyName ||
        [customer.firstName, customer.lastName].filter(Boolean).join(' ') ||
        'Inquilino';
      return {
        customerName: name,
        deleted,
        kept,
        blockers: {
          liveContracts,
          reservations,
          debt: Math.max(0, pending),
          draftContracts: drafts,
          pendingDebits: debits.pending,
          unappliedDebits: debits.unapplied,
        },
        canAnonymize:
          liveContracts === 0 &&
          reservations === 0 &&
          debits.pending === 0 &&
          debits.unapplied === 0,
      };
    }, tenantId);
  }

  private toDto(row: DataSubjectRequest, customerName?: string | null): DataSubjectRequestDto {
    return {
      id: row.id,
      customerId: row.customerId,
      customerName: customerName ?? null,
      email: row.email,
      requestType: row.requestType,
      status: row.status,
      submittedAt: row.submittedAt.toISOString(),
      dueAt: row.dueAt.toISOString(),
      fulfilledAt: row.fulfilledAt ? row.fulfilledAt.toISOString() : null,
      exportFileUrl: row.exportFileUrl,
      notes: row.notes,
      receivedAt: row.receivedAt ? row.receivedAt.toISOString() : null,
      rejectionReason: row.rejectionReason,
    };
  }
}

/** Lo que pidió, en palabras, para el correo de la denegación. */
const REQUEST_TYPE_TEXT: Record<DataSubjectRequest['requestType'], string> = {
  access: 'acceso a tus datos personales',
  rectification: 'que rectificáramos tus datos personales',
  erasure: 'que borráramos tus datos personales',
  portability: 'una copia de tus datos personales para llevártelos',
  restriction: 'que limitáramos el uso de tus datos personales',
};

/**
 * Día en que llegó la solicitud y plazo para responder (un mes natural, art.
 * 12.3 RGPD). Con fecha de recepción (AAAA-MM-DD en la hora del negocio):
 * no futura, como mucho de hace 30 días, y el plazo acaba al terminar el mismo
 * día del mes siguiente. Sin ella, cuenta desde que se da de alta.
 */
export function requestDates(
  submittedAt: Date,
  received: string | undefined,
  timeZone: string,
): { receivedAt: Date | null; dueAt: Date } {
  if (!received) {
    // 31 de enero → 28/29 de febrero.
    return { receivedAt: null, dueAt: addMonthsUtc(submittedAt, 1) };
  }
  const day = new Date(`${received}T00:00:00Z`);
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== received) {
    throw new BadRequestException({ code: 'invalid_date', message: 'Fecha no válida.' });
  }
  const today = todayInTimezone(timeZone, submittedAt);
  if (day.getTime() > today.getTime()) {
    throw new BadRequestException({
      code: 'received_in_future',
      message: 'La fecha de recepción no puede ser posterior a hoy.',
    });
  }
  const oldest = today.getTime() - DATA_SUBJECT_REQUEST_MAX_BACKDATE_DAYS * 86_400_000;
  if (day.getTime() < oldest) {
    throw new BadRequestException({
      code: 'received_too_old',
      message: `La fecha de recepción puede ser, como mucho, de hace ${DATA_SUBJECT_REQUEST_MAX_BACKDATE_DAYS} días.`,
    });
  }
  const dueDay = addMonthsUtc(day, 1).toISOString().slice(0, 10);
  return {
    receivedAt: zonedDayStart(received, timeZone),
    dueAt: zonedNextDayStart(dueDay, timeZone),
  };
}

/**
 * Conversaciones del chat de la web de un inquilino: las de sus contratos, las
 * de su ficha de contacto y las de cualquier contacto con su email.
 */
function webChatConversationsOf(
  customerId: string,
  email: string | null,
): Prisma.WebChatConversationWhereInput {
  return {
    OR: [
      { contract: { is: { customerId } } },
      { lead: { is: { convertedCustomerId: customerId } } },
      ...(email ? [{ lead: { is: { email: insensitiveEquals(email) } } }] : []),
    ],
  };
}
