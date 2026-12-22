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
import { GatewayAgentController } from './gateway/gateway-agent.controller';
import { GatewayAgentService } from './gateway/gateway-agent.service';
import { GatewayAlertsService } from './gateway/gateway-alerts.service';
import { GatewayCodesService } from './gateway/gateway-codes.service';
import { GatewayCommissioningController } from './gateway/gateway-commissioning.controller';
import { GatewayCommissioningService } from './gateway/gateway-commissioning.service';
import { GatewayInventoryService } from './gateway/gateway-inventory.service';
import { GatewayMaintenanceHub } from './gateway/gateway-maintenance-hub';
import { GatewayMaintenanceInternalController } from './gateway/gateway-maintenance-internal.controller';
import { GatewayMaintenanceService } from './gateway/gateway-maintenance.service';
import { GatewayOrdersService } from './gateway/gateway-orders.service';
import { GatewayReleasesController } from './gateway/gateway-releases.controller';
import { GatewayReleasesService } from './gateway/gateway-releases.service';
import { GatewaySignalService } from './gateway/gateway-signal.service';
import { GatewaySupportService } from './gateway/gateway-support.service';
import { GatewayWatchService } from './gateway/gateway-watch.service';
import { KeypadNumbersService } from './gateway/keypad-numbers.service';
import { GatewayLockProvider } from './providers/gateway-lock.provider';
import { HttpLockProvider } from './providers/http-lock.provider';
import { LockProviderRegistry } from './providers/lock-provider.registry';
import { MqttLockProvider } from './providers/mqtt-lock.provider';
import { StubLockProvider } from './providers/stub-lock.provider';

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
    GatewayCommissioningController,
    GatewayReleasesController,
    GatewayMaintenanceInternalController,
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
    GatewayLockProvider,
    LockProviderRegistry,
    // TrasterOS Gateway: órdenes y lo que pregunta el equipo de cada centro.
    GatewaySignalService,
    GatewayOrdersService,
    GatewayAgentService,
    GatewayCodesService,
    GatewayCommissioningService,
    GatewayInventoryService,
    GatewaySupportService,
    GatewayAlertsService,
    KeypadNumbersService,
    GatewayReleasesService,
    GatewayWatchService,
    GatewayMaintenanceHub,
    GatewayMaintenanceService,
    ...(WORKERS_ENABLED_IN_API ? [AccessSweepCron] : []),
  ],
  exports: [
    GatewayReleasesService,
    GatewayMaintenanceService,
    AccessCredentialsService,
    AccessIntegrationsService,
    AccessVerifyService,
    GatewayCodesService,
    GatewaySignalService,
    GatewaySupportService,
    KeypadNumbersService,
  ],
})
export class AccessModule {}
