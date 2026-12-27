import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';

import { customerScopeWhere } from '../../common/customer-scope';
import { AuditService } from '../auth/audit.service';
import { PrismaService } from '../database/prisma.service';
import { FilesService } from '../files/files.service';
import { NotificationsService } from '../notifications/notifications.service';

import type { FacilityScope } from '../../common/facility-scope';
import type { RequestMeta } from '../auth/auth.service';
import type { CustomerDocument } from '@storageos/database';
import type {
  CustomerDocumentDto,
  CustomerDocumentUploadDto,
  RegisterCustomerDocumentInput,
  RequestCustomerDocumentUploadInput,
} from '@storageos/shared';

type CustomerDocumentWithUser = CustomerDocument & {
  uploadedBy?: { fullName: string } | null;
};

@Injectable()
export class CustomerDocumentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly files: FilesService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  async list(tenantId: string, customerId: string): Promise<CustomerDocumentDto[]> {
    await this.assertCustomer(tenantId, customerId);
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.customerDocument.findMany({
          where: { customerId },
          orderBy: [{ createdAt: 'desc' }],
          include: { uploadedBy: { select: { fullName: true } } },
        }),
      tenantId,
    );
    return rows.map((r) => this.toDto(r));
  }

  async requestUploadUrl(
    tenantId: string,
    customerId: string,
    input: RequestCustomerDocumentUploadInput,
  ): Promise<CustomerDocumentUploadDto> {
    await this.assertCustomer(tenantId, customerId);
    const key = this.files.buildCustomerDocumentKey(
      tenantId,
      customerId,
      input.mimeType,
      input.fileName,
    );
    const { uploadUrl, expiresIn, formFields } = await this.files.getPresignedUpload({
      bucket: 'uploads',
      key,
      contentType: input.mimeType,
    });
    return {
      uploadUrl,
      formFields,
      publicUrl: this.files.buildPublicUrl('uploads', key),
      expiresIn,
      requiredHeaders: { 'Content-Type': input.mimeType },
      key,
    };
  }

  async register(args: {
    tenantId: string;
    /** `null` cuando el alta la hace el propio inquilino desde el portal. */
    userId: string | null;
    customerId: string;
    input: RegisterCustomerDocumentInput;
    meta: RequestMeta;
  }): Promise<CustomerDocumentDto> {
    await this.assertCustomer(args.tenantId, args.customerId);
    // La URL del documento debe apuntar a la key que emitió `requestUploadUrl`
    // (prefijo `<tenant>/customers/<customer>/`): sin esto, el inquilino podría
    // registrar un `fileUrl` que apunte a otro objeto o a una URL externa.
    const expectedPrefix = this.files.buildPublicUrl(
      'uploads',
      `${args.tenantId}/customers/${args.customerId}/`,
    );
    if (!args.input.fileUrl.startsWith(expectedPrefix)) {
      throw new BadRequestException({
        code: 'invalid_file_url',
        message: 'La URL del documento no es válida',
      });
    }
    // Bytes reales, no solo el Content-Type declarado al pedir la URL.
    const bucketBase = this.files.buildPublicUrl('uploads', '');
    const key = args.input.fileUrl.slice(bucketBase.length);
    await this.files.assertObjectMimeType('uploads', key, [
      'image/jpeg',
      'image/png',
      'image/webp',
      'application/pdf',
    ]);
    const created = await this.prisma.withTenant(
      (tx) =>
        tx.customerDocument.create({
          data: {
            tenantId: args.tenantId,
            customerId: args.customerId,
            type: args.input.type,
            fileUrl: args.input.fileUrl,
            fileName: args.input.fileName,
            mimeType: args.input.mimeType,
            fileSize: args.input.fileSize,
            uploadedByUserId: args.userId,
            ...(args.input.expiresAt ? { expiresAt: new Date(args.input.expiresAt) } : {}),
          },
          include: { uploadedBy: { select: { fullName: true } } },
        }),
      args.tenantId,
    );
    await this.fulfilRequest(args.tenantId, args.customerId, created, args.userId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'customer_document.added',
      entityType: 'CustomerDocument',
      entityId: created.id,
      changes: { customerId: args.customerId, type: args.input.type },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    return this.toDto(created);
  }

  async delete(args: {
    tenantId: string;
    userId: string;
    documentId: string;
    facilityScope?: FacilityScope;
    meta: RequestMeta;
  }): Promise<void> {
    const row = await this.prisma.withTenant(
      (tx) =>
        tx.customerDocument.findFirst({
          where: { id: args.documentId, customer: customerScopeWhere(args.facilityScope) },
        }),
      args.tenantId,
    );
    if (!row) {
      throw new NotFoundException({
        code: 'document_not_found',
        message: 'Documento no encontrado',
      });
    }
    await this.prisma.withTenant(
      (tx) => tx.customerDocument.delete({ where: { id: args.documentId } }),
      args.tenantId,
    );
    // El fichero también: es un DNI o un justificante, no debe quedarse guardado.
    const key = this.files.keyFromPublicUrl('uploads', row.fileUrl);
    if (key) await this.files.deleteObjects('uploads', [key]).catch(() => undefined);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'customer_document.deleted',
      entityType: 'CustomerDocument',
      entityId: args.documentId,
      changes: { customerId: row.customerId },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
  }

  /**
   * El inquilino borra un documento que subió él mismo (por error, o para
   * subir otro). Los que añadió el equipo no los puede borrar.
   */
  async deleteOwn(tenantId: string, customerId: string, documentId: string): Promise<void> {
    await this.assertCustomer(tenantId, customerId);
    const row = await this.prisma.withTenant(
      (tx) => tx.customerDocument.findFirst({ where: { id: documentId, customerId } }),
      tenantId,
    );
    if (!row) {
      throw new NotFoundException({
        code: 'document_not_found',
        message: 'Documento no encontrado',
      });
    }
    if (row.uploadedByUserId) {
      throw new BadRequestException({
        code: 'document_added_by_staff',
        message: 'Este documento lo añadió el equipo: pídeles que lo cambien',
      });
    }
    if (row.type === 'id_front' || row.type === 'id_back') {
      const verified = await this.prisma.withTenant(
        (tx) => tx.customer.count({ where: { id: customerId, kycVerified: true } }),
        tenantId,
      );
      if (verified > 0) {
        throw new BadRequestException({
          code: 'document_verified',
          message: 'Con este documento verificaron tu identidad: pide al equipo que lo cambie',
        });
      }
    }
    await this.prisma.withTenant(async (tx) => {
      // Lo que se le pidió y entregó con este documento vuelve a estar pendiente.
      await tx.customerDocumentRequest.updateMany({
        where: { customerId, documentId, status: 'fulfilled' },
        data: { status: 'pending', documentId: null, fulfilledAt: null },
      });
      await tx.customerDocument.delete({ where: { id: documentId } });
    }, tenantId);
    const key = this.files.keyFromPublicUrl('uploads', row.fileUrl);
    if (key) await this.files.deleteObjects('uploads', [key]).catch(() => undefined);
    await this.audit.write({
      tenantId,
      userId: null,
      action: 'customer_document.deleted_by_customer',
      entityType: 'CustomerDocument',
      entityId: documentId,
      changes: { customerId },
    });
  }

  /**
   * URL temporal (GET firmada) para descargar un documento del inquilino. El
   * bucket `uploads` es privado, así que `fileUrl` no es accesible directamente:
   * hay que firmar una descarga puntual. Valida que el documento es del cliente.
   */
  async getDownloadUrl(
    tenantId: string,
    customerId: string,
    documentId: string,
  ): Promise<{ url: string }> {
    await this.assertCustomer(tenantId, customerId);
    const row = await this.prisma.withTenant(
      (tx) => tx.customerDocument.findFirst({ where: { id: documentId, customerId } }),
      tenantId,
    );
    if (!row) {
      throw new NotFoundException({
        code: 'document_not_found',
        message: 'Documento no encontrado',
      });
    }
    const url = await this.files.presignFromPublicUrl('uploads', row.fileUrl, 300);
    if (!url) {
      throw new NotFoundException({
        code: 'document_not_available',
        message: 'No se pudo generar el enlace de descarga',
      });
    }
    return { url };
  }

  private async assertCustomer(tenantId: string, customerId: string): Promise<void> {
    const c = await this.prisma.withTenant(
      (tx) => tx.customer.findFirst({ where: { id: customerId, deletedAt: null } }),
      tenantId,
    );
    if (!c) {
      throw new NotFoundException({
        code: 'customer_not_found',
        message: 'Inquilino no encontrado',
      });
    }
  }

  /** Lo pendiente de que suba este inquilino, para su área de clientes. */
  async pendingRequests(
    tenantId: string,
    customerId: string,
  ): Promise<{ id: string; type: CustomerDocument['type']; note: string | null }[]> {
    return this.prisma.withTenant(
      (tx) =>
        tx.customerDocumentRequest.findMany({
          where: { customerId, status: 'pending' },
          orderBy: { createdAt: 'asc' },
          select: { id: true, type: true, note: true },
        }),
      tenantId,
    );
  }

  /** Subir lo que se pidió cierra la solicitud; si lo sube él, avisa al equipo. */
  private async fulfilRequest(
    tenantId: string,
    customerId: string,
    document: { id: string; type: CustomerDocument['type'] },
    userId: string | null,
  ): Promise<void> {
    const done = await this.prisma.withTenant(
      (tx) =>
        tx.customerDocumentRequest.updateMany({
          where: { customerId, type: document.type, status: 'pending' },
          data: { status: 'fulfilled', documentId: document.id, fulfilledAt: new Date() },
        }),
      tenantId,
    );
    if (done.count > 0 && userId === null) {
      await this.notifications.create(tenantId, {
        type: 'customer.document_uploaded',
        title: 'Documento recibido',
        body: 'Un inquilino ha subido el documento que le pediste.',
        link: `/customers/${customerId}?tab=documents`,
      });
    }
  }

  private toDto(row: CustomerDocumentWithUser): CustomerDocumentDto {
    return {
      id: row.id,
      customerId: row.customerId,
      type: row.type,
      fileUrl: row.fileUrl,
      fileName: row.fileName,
      mimeType: row.mimeType,
      fileSize: row.fileSize,
      uploadedByUserId: row.uploadedByUserId,
      uploadedByName: row.uploadedBy?.fullName ?? null,
      expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
