import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';

import { WORKERS_ENABLED_IN_API } from '../../config/workers-enabled';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { QUEUE_BILLING } from '../queues/queues.module';

import { AccessAlertsService } from './access-alerts.service';
import { AccessCredentialsController } from './access-credentials.controller';
import { AccessCredentialsService } from './access-credentials.service';
import { AccessDebtCutsService } from './access-debt-cuts.service';
import { AccessDevicesController } from './access-devices.controller';
import { AccessDevicesService } from './access-devices.service';
import { AccessDoorController } from './access-door.controller';
import { AccessIntegrationsService } from './access-integrations.service';
import { AccessLogsController } from './access-logs.controller';
import { AccessRateLimitService } from './access-rate-limit.service';
import { AccessRevocationsController } from './access-revocations.controller';
import { AccessRevocationsService } from './access-revocations.service';
import { AccessSweepCron } from './access-sweep.cron';
import { AccessToolsController } from './access-tools.controller';
import { AccessVerifyController } from './access-verify.controller';
import { AccessVerifyService } from './access-verify.service';
import { DahuaReconcileCron } from './dahua-reconcile.cron';
import { DahuaSyncService } from './dahua-sync.service';
import { GatewayAgentController } from './gateway/gateway-agent.controller';
import { GatewayAgentService } from './gateway/gateway-agent.service';
import { GatewayOrdersService } from './gateway/gateway-orders.service';
import { GatewaySignalService } from './gateway/gateway-signal.service';
import { DahuaLockProvider } from './providers/dahua-lock.provider';
import { DahuaSyncProvider } from './providers/dahua-sync.provider';
import { GatewayLockProvider } from './providers/gateway-lock.provider';
import { HttpLockProvider } from './providers/http-lock.provider';
import { LockProviderRegistry } from './providers/lock-provider.registry';
import { MqttLockProvider } from './providers/mqtt-lock.provider';
import { StubLockProvider } from './providers/stub-lock.provider';
import { StubSyncProvider } from './providers/stub-sync.provider';
import { SyncProviderRegistry } from './providers/sync-provider.registry';

@Module({
  // La cola de billing solo se registra para obtener su conexión ioredis
  // (`queue.client`) — el rate-limit de accesos guarda sus contadores en Redis.
  imports: [AuthModule, NotificationsModule, BullModule.registerQueue({ name: QUEUE_BILLING })],
  controllers: [
    AccessCredentialsController,
    AccessDevicesController,
    AccessVerifyController,
    AccessLogsController,
    AccessDoorController,
    AccessToolsController,
    AccessRevocationsController,
    GatewayAgentController,
  ],
  providers: [
    AccessCredentialsService,
    AccessDevicesService,
    AccessVerifyService,
    AccessRateLimitService,
    AccessAlertsService,
    AccessIntegrationsService,
    AccessDebtCutsService,
    AccessRevocationsService,
    // Todos los adapters de cerradura; el registry elige por-device (o por env).
    StubLockProvider,
    MqttLockProvider,
    HttpLockProvider,
    DahuaLockProvider,
    GatewayLockProvider,
    LockProviderRegistry,
    // TrasterOS Gateway: órdenes y lo que pregunta el equipo de cada centro.
    GatewaySignalService,
    GatewayOrdersService,
    GatewayAgentService,
    // Sincronización de credenciales (Patrón B) + reconciliación de logs.
    StubSyncProvider,
    DahuaSyncProvider,
    SyncProviderRegistry,
    DahuaSyncService,
    ...(WORKERS_ENABLED_IN_API ? [DahuaReconcileCron, AccessSweepCron] : []),
  ],
  exports: [
    AccessCredentialsService,
    AccessIntegrationsService,
    AccessVerifyService,
    DahuaSyncService,
    GatewaySignalService,
  ],
})
export class AccessModule {}
