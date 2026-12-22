import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  COMMISSIONING_STEP_LABELS,
  COMMISSIONING_STEPS,
  COMMISSIONING_TEST_CODE_MINUTES,
  type CommissioningDto,
  type CommissioningStepDto,
  type CommissioningStepKey,
  type CommissioningStepStatus,
  GATEWAY_OFFLINE_SECONDS,
  GATEWAY_OPEN_TTL_SECONDS,
} from '@storageos/shared';

import { sanitizeControllerError } from '../../../common/controller-error';
import { CryptoService } from '../../../common/crypto/crypto.service';
import { assertFacilityAllowed, type FacilityScope } from '../../../common/facility-scope';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { PrismaService } from '../../database/prisma.service';
import { AccessCredentialsService } from '../access-credentials.service';

import { compareVersions } from './gateway-releases.service';
import { GatewaySignalService } from './gateway-signal.service';

import type { RequestMeta } from '../../auth/auth.service';
import type { Prisma } from '@storageos/database';

/** Lo que guarda el asistente en `gateways.commissioning`. */
interface CommissioningState {
  startedAt: string;
  controllerId: string;
  deviceId: string;
  door: number;
  openOrderId?: string;
  credentialId?: string;
  /** El instalador ha confirmado a mano que el código entró. */
  entryConfirmedAt?: string;
  completedAt?: string;
  summary?: string;
}

const ORDER_FAILURE: Record<string, string> = {
  failed: 'La controladora no lo ha aceptado',
  expired: 'Caducó sin llegar a la controladora: ¿tiene conexión el gateway?',
  unconfirmed: 'Se mandó pero la controladora no ha confirmado',
  superseded: 'Se sustituyó por otra orden',
};

function orderMessage(status: string, error: string | null): string {
  const base = ORDER_FAILURE[status] ?? 'No se ha podido';
  return error ? `${base}: ${sanitizeControllerError(error)}` : base;
}

const step = (
  key: CommissioningStepKey,
  status: CommissioningStepStatus,
  message: string | null,
  extra: Partial<Pick<CommissioningStepDto, 'canRun' | 'canConfirm'>> = {},
): CommissioningStepDto => ({
  key,
  label: COMMISSIONING_STEP_LABELS[key],
  status,
  message,
  canRun: extra.canRun ?? false,
  canConfirm: extra.canConfirm ?? false,
});

/**
 * Asistente de puesta en marcha de un centro: comprueba el gateway, la controladora, abre
 * una puerta, prueba un código y lo retira, con las órdenes que ya existen. El estado se
 * calcula en vivo de las órdenes, no se guarda.
 */
@Injectable()
export class GatewayCommissioningService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly credentials: AccessCredentialsService,
    private readonly signal: GatewaySignalService,
    private readonly admin: PrismaAdminService,
  ) {}

  private async gatewayOrThrow(
    tenantId: string,
    gatewayId: string,
    scope: FacilityScope,
    tx?: Prisma.TransactionClient,
  ) {
    const find = (t: Prisma.TransactionClient) =>
      t.gateway.findFirst({
        where: { id: gatewayId },
        include: {
          facility: { select: { name: true } },
          controllers: {
            orderBy: { createdAt: 'asc' },
            include: {
              doors: { where: { isActive: true }, orderBy: { controllerDoor: 'asc' } },
            },
          },
        },
      });
    const gateway = tx ? await find(tx) : await this.prisma.withTenant(find, tenantId);
    if (!gateway) {
      throw new NotFoundException({ code: 'gateway_not_found', message: 'Gateway no encontrado' });
    }
    assertFacilityAllowed(scope, gateway.facilityId);
    return gateway;
  }

  async get(tenantId: string, gatewayId: string, scope: FacilityScope): Promise<CommissioningDto> {
    const gateway = await this.gatewayOrThrow(tenantId, gatewayId, scope);
    return this.build(tenantId, gateway);
  }

  async start(
    tenantId: string,
    gatewayId: string,
    deviceId: string | undefined,
    scope: FacilityScope,
  ): Promise<CommissioningDto> {
    const gateway = await this.gatewayOrThrow(tenantId, gatewayId, scope);
    const doors = gateway.controllers.flatMap((c) =>
      c.doors.flatMap((d) =>
        d.controllerDoor === null ? [] : [{ controller: c, device: d, door: d.controllerDoor }],
      ),
    );
    const chosen = deviceId ? doors.find((d) => d.device.id === deviceId) : doors[0];
    if (!chosen) {
      throw new BadRequestException({
        code: deviceId ? 'door_not_found' : 'no_doors',
        message: deviceId
          ? 'Esa puerta no es de este centro'
          : 'Este centro no tiene todavía ninguna puerta conectada a una controladora',
      });
    }
    const state: CommissioningState = {
      startedAt: new Date().toISOString(),
      controllerId: chosen.controller.id,
      deviceId: chosen.device.id,
      door: chosen.door,
    };
    // Si quedaba un código de prueba de un intento anterior, se retira.
    await this.dropTestCode(tenantId, gateway.commissioning as CommissioningState | null, {
      userId: null,
      meta: {},
    });
    await this.save(tenantId, gatewayId, state);
    return this.get(tenantId, gatewayId, scope);
  }

  async runStep(
    tenantId: string,
    gatewayId: string,
    key: CommissioningStepKey,
    scope: FacilityScope,
    actor: { userId: string; meta: RequestMeta },
  ): Promise<CommissioningDto> {
    const gateway = await this.gatewayOrThrow(tenantId, gatewayId, scope);
    const state = this.stateOf(gateway);
    const current = await this.build(tenantId, gateway);
    const target = current.steps.find((s) => s.key === key)!;
    if (!target.canRun) {
      throw new ConflictException({
        code: 'step_not_available',
        message: 'Este paso aún no se puede lanzar: termina antes los anteriores',
      });
    }
    if (key === 'open_door') {
      const order = await this.prisma.withTenant(
        (tx) =>
          tx.accessOrder.create({
            data: {
              tenantId,
              controllerId: state.controllerId,
              kind: 'open',
              doors: [state.door],
              expiresAt: new Date(Date.now() + GATEWAY_OPEN_TTL_SECONDS * 1000),
            },
            select: { id: true },
          }),
        tenantId,
      );
      await this.save(tenantId, gatewayId, { ...state, openOrderId: order.id });
      this.signal.wake(tenantId);
    } else if (key === 'test_code') {
      await this.dropTestCode(tenantId, state, actor);
      const created = await this.credentials.createTemporary({
        tenantId,
        userId: actor.userId,
        input: {
          holderName: 'Prueba de puesta en marcha',
          holderKind: 'staff',
          method: 'pin',
          allowedFacilityIds: [gateway.facilityId],
          allowedUnitIds: [],
          allowedHours: { windows: [] },
          bypassCurfew: true,
          expiresAt: new Date(Date.now() + COMMISSIONING_TEST_CODE_MINUTES * 60_000).toISOString(),
        },
        facilityScope: scope ?? null,
        meta: actor.meta,
        source: 'commissioning',
      });
      const { entryConfirmedAt: _drop, ...rest } = state;
      void _drop;
      await this.save(tenantId, gatewayId, { ...rest, credentialId: created.id });
      this.signal.wake(tenantId);
    } else if (key === 'remove_code') {
      await this.dropTestCode(tenantId, state, actor);
      this.signal.wake(tenantId);
    }
    return this.get(tenantId, gatewayId, scope);
  }

  /** Da por entrado a mano el código de prueba (la puerta no lo reporta o no se vio). */
  async confirmEntry(
    tenantId: string,
    gatewayId: string,
    scope: FacilityScope,
  ): Promise<CommissioningDto> {
    const gateway = await this.gatewayOrThrow(tenantId, gatewayId, scope);
    const state = this.stateOf(gateway);
    const current = await this.build(tenantId, gateway);
    if (!current.steps.find((s) => s.key === 'test_code')?.canConfirm) {
      throw new ConflictException({
        code: 'entry_not_confirmable',
        message: 'Aún no se puede confirmar: el código tiene que estar ya en la controladora',
      });
    }
    await this.save(tenantId, gatewayId, { ...state, entryConfirmedAt: new Date().toISOString() });
    return this.get(tenantId, gatewayId, scope);
  }

  /** Cierra el asistente: guarda la fecha en el gateway y deja el resumen. */
  async complete(
    tenantId: string,
    gatewayId: string,
    scope: FacilityScope,
  ): Promise<CommissioningDto> {
    const gateway = await this.gatewayOrThrow(tenantId, gatewayId, scope);
    const state = this.stateOf(gateway);
    const current = await this.build(tenantId, gateway);
    if (current.steps.some((s) => s.status !== 'ok')) {
      throw new ConflictException({
        code: 'commissioning_incomplete',
        message: 'Faltan pasos por completar',
      });
    }
    const now = new Date();
    const summary = this.summaryOf(current, now);
    await this.prisma.withTenant(
      (tx) =>
        tx.gateway.update({
          where: { id: gatewayId },
          data: {
            commissionedAt: now,
            commissioning: { ...state, completedAt: now.toISOString(), summary },
          },
        }),
      tenantId,
    );
    return this.get(tenantId, gatewayId, scope);
  }

  // ── interno ──────────────────────────────────────────────────────────────

  private stateOf(gateway: { commissioning: unknown }): CommissioningState {
    const state = gateway.commissioning as CommissioningState | null;
    if (!state?.controllerId || state.completedAt) {
      throw new ConflictException({
        code: 'commissioning_not_started',
        message: 'Empieza la puesta en marcha primero',
      });
    }
    return state;
  }

  private save(tenantId: string, gatewayId: string, state: CommissioningState) {
    return this.prisma.withTenant(
      (tx) =>
        tx.gateway.update({
          where: { id: gatewayId },
          data: { commissioning: state as unknown as Prisma.InputJsonValue },
        }),
      tenantId,
    );
  }

  /** Revoca el código de prueba si sigue vivo. */
  private async dropTestCode(
    tenantId: string,
    state: CommissioningState | null,
    actor: { userId: string | null; meta: RequestMeta },
  ): Promise<void> {
    const credentialId = state?.credentialId;
    if (!credentialId) return;
    const credential = await this.prisma.withTenant(
      (tx) =>
        tx.accessCredential.findFirst({
          where: { id: credentialId },
          select: { status: true },
        }),
      tenantId,
    );
    if (!credential || credential.status === 'revoked') return;
    await this.credentials
      .revoke({
        tenantId,
        userId: actor.userId,
        id: credentialId,
        meta: actor.meta,
      })
      .catch(() => undefined);
  }

  /** El resumen que se descarga al terminar. */
  private summaryOf(c: CommissioningDto, at: Date): string {
    const when = at.toLocaleString('es-ES', { timeZone: 'Europe/Madrid' });
    const lines = [
      `Puesta en marcha de ${c.facilityName}`,
      `Terminada el ${when}`,
      c.controller ? `Controladora probada: ${c.controller.name}` : null,
      c.door ? `Puerta probada: ${c.door.name} (puerta ${c.door.door})` : null,
      '',
      ...c.steps.map((s) => `[OK] ${s.label}${s.message ? ` — ${s.message}` : ''}`),
    ];
    return lines.filter((l): l is string => l !== null).join('\n');
  }

  private async build(
    tenantId: string,
    gateway: Awaited<ReturnType<GatewayCommissioningService['gatewayOrThrow']>>,
  ): Promise<CommissioningDto> {
    const state = gateway.commissioning as CommissioningState | null;
    const active = !!state?.controllerId && !state.completedAt;
    const doors = gateway.controllers.flatMap((c) =>
      c.doors.flatMap((d) =>
        d.controllerDoor === null
          ? []
          : [{ deviceId: d.id, name: d.name, controllerId: c.id, controllerName: c.name }],
      ),
    );
    const base = {
      gatewayId: gateway.id,
      facilityName: gateway.facility.name,
      startedAt: state?.startedAt ?? null,
      commissionedAt: gateway.commissionedAt?.toISOString() ?? null,
      doors,
    };
    if (!active || !state) {
      const done = !!state?.completedAt;
      return {
        ...base,
        state: done ? 'done' : 'idle',
        controller: null,
        door: null,
        steps: COMMISSIONING_STEPS.map((k) => step(k, 'pending', null)),
        testCode: null,
        summary: done ? (state?.summary ?? null) : null,
      };
    }

    const controller = gateway.controllers.find((c) => c.id === state.controllerId) ?? null;
    const device = controller?.doors.find((d) => d.id === state.deviceId) ?? null;
    const openOrderId = state.openOrderId;
    const [latest, openOrder, credential] = await Promise.all([
      this.latestStable(gateway.arch),
      openOrderId
        ? this.prisma.withTenant(
            (tx) =>
              tx.accessOrder.findFirst({
                where: { id: openOrderId },
                select: { status: true, error: true },
              }),
            tenantId,
          )
        : null,
      state.credentialId ? this.loadCredential(tenantId, state.credentialId) : null,
    ]);

    const steps: CommissioningStepDto[] = [];

    // 1) El gateway está conectado y con una versión reciente.
    const seen = gateway.lastSeenAt?.getTime() ?? 0;
    const online = !!gateway.publicKey && Date.now() - seen < GATEWAY_OFFLINE_SECONDS * 1000;
    if (!gateway.publicKey) {
      steps.push(
        step('connection', 'failed', 'Aún no se ha dado de alta el equipo del centro.', {
          canRun: true,
        }),
      );
    } else if (!online) {
      steps.push(
        step(
          'connection',
          'failed',
          'El gateway no ha hablado con TrasterOS hace un momento. Comprueba que está encendido y con internet.',
          { canRun: true },
        ),
      );
    } else if (!gateway.version) {
      steps.push(
        step('connection', 'failed', 'El gateway no ha dicho qué versión lleva.', { canRun: true }),
      );
    } else {
      const behind = latest && compareVersions(latest, gateway.version) > 0;
      steps.push(
        step(
          'connection',
          'ok',
          behind
            ? `Conectado con la ${gateway.version}. Hay una más nueva (${latest}): se instalará de madrugada.`
            : `Conectado con la ${gateway.version}.`,
          { canRun: true },
        ),
      );
    }

    // 2) La controladora responde.
    const connected = steps[0]!.status === 'ok';
    if (!connected) {
      steps.push(step('controller', 'blocked', 'Primero tiene que estar conectado el gateway.'));
    } else if (!controller) {
      steps.push(step('controller', 'failed', 'La controladora ya no está en este centro.'));
    } else if (controller.isOnline) {
      const detail = [controller.model, controller.firmware].filter(Boolean).join(' · ');
      steps.push(
        step(
          'controller',
          'ok',
          detail ? `${controller.name} responde (${detail}).` : `${controller.name} responde.`,
          {
            canRun: true,
          },
        ),
      );
    } else {
      steps.push(
        step(
          'controller',
          'failed',
          sanitizeControllerError(controller.lastError) ?? `${controller.name} no responde.`,
          { canRun: true },
        ),
      );
    }

    // 3) La puerta abre.
    const ready = steps[1]!.status === 'ok';
    if (!ready) {
      steps.push(step('open_door', 'blocked', 'Antes tiene que responder la controladora.'));
    } else if (!openOrder) {
      steps.push(
        step(
          'open_door',
          'pending',
          `Pulsa «Abrir» y la puerta ${device?.name ?? ''} se abrirá de verdad. Ponte delante.`,
          { canRun: true },
        ),
      );
    } else if (openOrder.status === 'applied') {
      steps.push(
        step('open_door', 'ok', `${device?.name ?? 'La puerta'} ha abierto.`, { canRun: true }),
      );
    } else if (openOrder.status === 'pending' || openOrder.status === 'delivered') {
      steps.push(step('open_door', 'running', 'Esperando a que la puerta abra…'));
    } else {
      steps.push(
        step('open_door', 'failed', orderMessage(openOrder.status, openOrder.error), {
          canRun: true,
        }),
      );
    }

    // 4) Un código de prueba entra.
    const opened = steps[2]!.status === 'ok';
    let testCode: CommissioningDto['testCode'] = null;
    if (!opened) {
      steps.push(step('test_code', 'blocked', 'Antes tiene que abrir la puerta.'));
    } else if (!credential) {
      steps.push(
        step(
          'test_code',
          'pending',
          `Se crea un código de prueba de ${COMMISSIONING_TEST_CODE_MINUTES} minutos para este centro.`,
          { canRun: true },
        ),
      );
    } else {
      const expired = credential.expiresAt && credential.expiresAt.getTime() < Date.now();
      if (credential.status === 'revoked' && !state.entryConfirmedAt && !credential.entered) {
        steps.push(
          step('test_code', 'failed', 'El código de prueba se ha retirado antes de usarlo.', {
            canRun: true,
          }),
        );
      } else if (credential.put?.status === 'failed') {
        steps.push(
          step('test_code', 'failed', orderMessage('failed', credential.put.error), {
            canRun: true,
          }),
        );
      } else if (credential.entered || state.entryConfirmedAt) {
        steps.push(
          step(
            'test_code',
            'ok',
            credential.entered
              ? 'La puerta ha dejado entrar con el código de prueba.'
              : 'Confirmado a mano: el código de prueba entró.',
            { canRun: true },
          ),
        );
      } else if (expired) {
        steps.push(
          step('test_code', 'failed', 'El código de prueba ha caducado sin usarse.', {
            canRun: true,
          }),
        );
      } else if (credential.put?.status === 'applied') {
        steps.push(
          step(
            'test_code',
            'running',
            'El código ya está en la controladora. Teclea en la puerta el número y el PIN de abajo y comprueba que abre.',
            { canRun: true, canConfirm: true },
          ),
        );
      } else {
        steps.push(
          step('test_code', 'running', 'Esperando a que el código llegue a la controladora…', {
            canRun: true,
          }),
        );
      }
      if (credential.pin && credential.expiresAt && credential.status !== 'revoked') {
        testCode = {
          pin: credential.pin,
          keypadNumber: credential.keypadNumber,
          expiresAt: credential.expiresAt.toISOString(),
        };
      }
    }

    // 5) El código de prueba se retira.
    const entered = steps[3]!.status === 'ok';
    if (!entered) {
      steps.push(step('remove_code', 'blocked', 'Antes tiene que entrar el código de prueba.'));
    } else if (credential?.status === 'active' || credential?.status === 'suspended') {
      steps.push(
        step(
          'remove_code',
          'pending',
          'Pulsa «Retirar» para quitar el código de la controladora.',
          {
            canRun: true,
          },
        ),
      );
    } else if (credential?.remove?.status === 'applied') {
      steps.push(step('remove_code', 'ok', 'El código de prueba ya no está en la controladora.'));
    } else if (credential?.remove?.status === 'failed') {
      steps.push(
        step('remove_code', 'failed', orderMessage('failed', credential.remove.error), {
          canRun: true,
        }),
      );
    } else if (
      credential?.remove &&
      ['expired', 'unconfirmed'].includes(credential.remove.status)
    ) {
      steps.push(
        step(
          'remove_code',
          'failed',
          orderMessage(credential.remove.status, credential.remove.error),
          {
            canRun: true,
          },
        ),
      );
    } else {
      steps.push(
        step('remove_code', 'running', 'Esperando a que la controladora quite el código…'),
      );
    }
    // «Retirar» solo vale mientras el código sigue vivo; si ya se retiró y falló, se
    // reintenta recreando la orden con la resincronización de la controladora.
    return {
      ...base,
      state: 'running',
      controller: controller ? { id: controller.id, name: controller.name } : null,
      door: device ? { deviceId: device.id, name: device.name, door: state.door } : null,
      steps,
      testCode,
      summary: null,
    };
  }

  /** La última versión estable publicada para esa arquitectura. */
  private async latestStable(arch: string | null): Promise<string | null> {
    if (!arch) return null;
    const releases = await this.admin.gatewayRelease.findMany({
      where: {
        uploadedAt: { not: null },
        channel: 'stable',
        pausedAt: null,
        files: { some: { arch } },
      },
      select: { version: true },
    });
    return releases.map((r) => r.version).sort((a, b) => compareVersions(b, a))[0] ?? null;
  }

  private async loadCredential(tenantId: string, id: string) {
    const row = await this.prisma.withTenant(async (tx) => {
      const [credential, keypad, put, remove, entry] = await Promise.all([
        tx.accessCredential.findFirst({
          where: { id },
          select: { status: true, expiresAt: true, secretEncrypted: true },
        }),
        tx.accessKeypadNumber.findFirst({ where: { credentialId: id }, select: { number: true } }),
        tx.accessOrder.findFirst({
          where: { credentialId: id, kind: 'put' },
          orderBy: { createdAt: 'desc' },
          select: { status: true, error: true },
        }),
        tx.accessOrder.findFirst({
          where: { credentialId: id, kind: 'remove' },
          orderBy: { createdAt: 'desc' },
          select: { status: true, error: true },
        }),
        tx.accessLog.findFirst({
          where: { credentialId: id, result: 'allowed' },
          select: { id: true },
        }),
      ]);
      return { credential, keypad, put, remove, entry };
    }, tenantId);
    if (!row.credential) return null;
    return {
      status: row.credential.status as string,
      expiresAt: row.credential.expiresAt,
      pin: row.credential.secretEncrypted
        ? this.crypto.decryptString(row.credential.secretEncrypted, tenantId)
        : null,
      keypadNumber: row.keypad?.number ?? null,
      put: row.put,
      remove: row.remove,
      entered: !!row.entry,
    };
  }
}
