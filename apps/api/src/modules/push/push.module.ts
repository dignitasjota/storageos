import { Module } from '@nestjs/common';

import { NoticeHoldModule } from '../notice-hold/notice-hold.module';

import { NoticePrefsController } from './notice-prefs.controller';
import { NoticePrefsService } from './notice-prefs.service';
import { PushStaffController } from './push-staff.controller';
import { PushService } from './push.service';
import { SuperAdminPushCron } from './super-admin-push.cron';
import { SuperAdminPushService } from './super-admin-push.service';

/**
 * Notificaciones Web Push para el inquilino y para el equipo. Registra los
 * listeners de eventos (`@OnEvent`) que avisan al inquilino de sus facturas.
 * `PushService` se exporta para que `PortalModule` exponga los endpoints de
 * suscripción del inquilino y `NotificationsModule` avise al equipo; los del
 * equipo están en `PushStaffController` (`/me/push`). El push del super admin
 * (`SuperAdminPushService`) lo expone `AdminModule`.
 */
@Module({
  imports: [NoticeHoldModule],
  controllers: [PushStaffController, NoticePrefsController],
  providers: [
    PushService,
    NoticePrefsService,
    SuperAdminPushService,
    // Sin gatear: corre en el API y en el worker (cada aviso se reclama en BD,
    // así que sale una sola vez). Los avisos de que el worker está caído no
    // pueden depender de él.
    SuperAdminPushCron,
  ],
  exports: [PushService, SuperAdminPushService],
})
export class PushModule {}
