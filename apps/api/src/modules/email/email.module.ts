import { Global, Module } from '@nestjs/common';

import { WORKERS_ENABLED_IN_API } from '../../config/workers-enabled';
import { BrevoDomainsClient } from '../email-domains/brevo-domains.client';

import { AnnouncementRecipientTracker } from './announcement-recipient-tracker';
import { BrevoBlockedContactsClient } from './brevo-blocked-contacts.client';
import { EmailSendProcessor } from './email-send.processor';
import { EmailSuppressionsService } from './email-suppressions.service';
import { EmailService } from './email.service';
import { PlatformEmailLogService } from './platform-email-log.service';
import { PlatformEmailSettingsService } from './platform-email-settings.service';
import { BrevoEmailProvider } from './providers/brevo.provider';
import { EMAIL_PROVIDER } from './providers/email-provider';
import { ResendEmailProvider } from './providers/resend.provider';
import { RoutingEmailProvider } from './providers/routing.provider';
import { SmtpEmailProvider } from './providers/smtp.provider';
import { SenderDomainStatusService } from './sender-domain-status.service';
import { TenantSenderService } from './tenant-sender.service';

/**
 * EmailModule. Bajo el token `EMAIL_PROVIDER` se expone el enrutador, que en
 * cada envío elige SMTP / Brevo / Resend: el ajuste del panel del super admin
 * manda si el proveedor tiene su clave; si no, la variable `EMAIL_PROVIDER`
 * (smtp/Mailpit en dev y test).
 */
@Global()
@Module({
  providers: [
    SmtpEmailProvider,
    ResendEmailProvider,
    BrevoEmailProvider,
    PlatformEmailSettingsService,
    RoutingEmailProvider,
    { provide: EMAIL_PROVIDER, useExisting: RoutingEmailProvider },
    EmailService,
    EmailSuppressionsService,
    PlatformEmailLogService,
    TenantSenderService,
    AnnouncementRecipientTracker,
    BrevoBlockedContactsClient,
    BrevoDomainsClient,
    SenderDomainStatusService,
    // Solo procesa jobs cuando los workers corren en este proceso (worker en
    // prod; API en dev/test). El `EmailService` sigue disponible siempre.
    ...(WORKERS_ENABLED_IN_API ? [EmailSendProcessor] : []),
  ],
  exports: [
    EmailService,
    EmailSuppressionsService,
    PlatformEmailLogService,
    TenantSenderService,
    PlatformEmailSettingsService,
    BrevoBlockedContactsClient,
    SenderDomainStatusService,
    BrevoDomainsClient,
    EMAIL_PROVIDER,
  ],
})
export class EmailModule {}
