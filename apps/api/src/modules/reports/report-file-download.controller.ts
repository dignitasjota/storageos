import { Controller, Get, NotFoundException, Param, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';

import { linkSecrets } from '../../common/crypto/link-keys';
import { Public } from '../../common/decorators/public.decorator';
import { readReportFileToken, reportFileKey } from '../../common/report-file-token';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';

import { reportFileName } from './report-file-name';

import type { Env } from '../../config/env.schema';
import type { Response } from 'express';

/**
 * Descarga del informe que llega por correo, sin iniciar sesión: el enlace va
 * firmado, dura lo que el fichero (7 días) y lleva a una dirección de 5 minutos.
 */
@Public()
@Controller('public/report-files')
export class ReportFileDownloadController {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly files: FilesService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  @Get(':token')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async download(@Param('token') token: string, @Res() res: Response): Promise<void> {
    const gone = new NotFoundException({
      code: 'link_expired',
      message: 'Este enlace ha caducado: vuelve a generar el informe en TrasterOS',
    });
    const key = reportFileKey(linkSecrets(this.config));
    const found = readReportFileToken(key, token);
    if (!found) throw gone;
    const run = await this.admin.reportRun.findFirst({
      where: { id: found.runId, tenantId: found.tenantId, status: 'done' },
      select: {
        downloadUrl: true,
        format: true,
        generatorCode: true,
        createdAt: true,
        tenant: { select: { timezone: true } },
      },
    });
    const objectKey = run?.downloadUrl
      ? this.files.keyFromPublicUrl('reports', run.downloadUrl)
      : null;
    if (!run || !objectKey) throw gone;
    const url = await this.files.getPresignedGetUrl(
      'reports',
      objectKey,
      300,
      reportFileName('informe', run.createdAt, run.tenant.timezone, run.format),
    );
    res.redirect(302, url);
  }
}
