import { Controller, Get, NotFoundException, Param, StreamableFile } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';

import { linkSecrets } from '../../common/crypto/link-keys';
import { Public } from '../../common/decorators/public.decorator';
import {
  ownerStatementKey,
  statementIdFromToken,
  verifyOwnerStatementToken,
} from '../../common/owner-statement-token';
import { PrismaAdminService } from '../database/prisma-admin.service';

import {
  OwnerStatementDocumentsService,
  ownerStatementFileName,
} from './owner-statement-documents.service';
import { OwnerStatementsService } from './owner-statements.service';

import type { Env } from '../../config/env.schema';

/**
 * Descarga del PDF de una liquidación desde el enlace del correo, sin iniciar
 * sesión. El enlace va firmado (no se puede fabricar para otra liquidación ni
 * para otro negocio); el PDF se genera al pedirlo con la foto guardada.
 */
@Public()
@Controller('public/owner-statements')
export class OwnerStatementDownloadController {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly statements: OwnerStatementsService,
    private readonly documents: OwnerStatementDocumentsService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  @Get(':token/pdf')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async download(@Param('token') token: string): Promise<StreamableFile> {
    const gone = new NotFoundException({
      code: 'statement_not_found',
      message: 'Esta liquidación no existe o ya no está disponible',
    });
    const id = statementIdFromToken(token);
    const row = id
      ? await this.admin.ownerStatement.findFirst({
          where: { id },
          select: { id: true, tenantId: true, ownerId: true },
        })
      : null;
    const key = ownerStatementKey(linkSecrets(this.config));
    if (!row || !verifyOwnerStatementToken(key, token, row.tenantId)) throw gone;
    const s = await this.statements.findSaved(row.tenantId, row.ownerId, row.id);
    const pdf = await this.documents.pdf(row.tenantId, s);
    return new StreamableFile(pdf, {
      type: 'application/pdf',
      disposition: `inline; filename="${ownerStatementFileName(s, 'pdf')}"`,
    });
  }
}
