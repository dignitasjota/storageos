import { Module } from '@nestjs/common';

import { AuditLogController } from './audit-log.controller';
import { AuditLogService } from './audit-log.service';
import { SupportAccessController } from './support-access.controller';
import { SupportAccessService } from './support-access.service';

@Module({
  controllers: [AuditLogController, SupportAccessController],
  providers: [AuditLogService, SupportAccessService],
})
export class AuditLogModule {}
