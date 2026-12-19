import { Injectable, Logger } from '@nestjs/common';
import {
  GATEWAY_ALERT_LABELS,
  type GatewayAlertInput,
  type GatewayAlertKind,
} from '@storageos/shared';

import { holderNameOf } from '../../../common/pending-access-revocation';
import { claimAlert } from '../../admin/alert-state';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { PrismaService } from '../../database/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';

import type { GatewayIdentity } from './gateway.guard';

/** Un aviso más viejo que esto ya no sirve para actuar. */
const FRESH_MS = 60 * 60_000;
/** Un mismo aviso de una misma puerta no se repite en este plazo (minutos). */
const ALERT_DEDUPE_MINUTES = 10;
/** Entrada indebida: una vez por código y hora. */
const IMPROPER_DEDUPE_MINUTES = 60;

const ALERT_TYPES: Record<GatewayAlertKind, string> = {
  forced: 'access.door_forced',
  held_open: 'access.door_held_open',
  tamper: 'access.door_tamper',
  duress: 'access.door_duress',
};

export type ImproperReason = 'suspended' | 'revoked' | 'expired' | 'unknown';

const IMPROPER_WHAT: Record<ImproperReason, string> = {
  suspended: 'un código suspendido',
  revoked: 'un código dado de baja',
  expired: 'un código caducado',
  unknown: 'un código que TrasterOS no conoce',
};

/** Avisos al equipo de lo que pasa en las puertas. Nunca lanzan. */
@Injectable()
export class GatewayAlertsService {
  private readonly logger = new Logger(GatewayAlertsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Aviso en directo de una puerta (forzada, abierta demasiado tiempo, sabotaje, coacción). */
  async alert(gw: GatewayIdentity, input: GatewayAlertInput): Promise<{ ok: true }> {
    const at = new Date(input.at);
    if (Date.now() - at.getTime() > FRESH_MS) return { ok: true };
    try {
      const found = await this.prisma.withTenant(
        (tx) =>
          tx.accessController.findFirst({
            where: { id: input.controllerId, gatewayId: gw.id },
            select: {
              name: true,
              doors: { select: { controllerDoor: true, name: true } },
              gateway: { select: { facility: { select: { timezone: true, name: true } } } },
            },
          }),
        gw.tenantId,
      );
      if (!found) return { ok: true };
      const claimed = await claimAlert(
        this.admin,
        `gateway.alert.${input.kind}`,
        `${input.controllerId}:${input.door}`,
        ALERT_DEDUPE_MINUTES,
      );
      if (!claimed) return { ok: true };
      const door =
        found.doors.find((d) => d.controllerDoor === input.door)?.name ?? `la puerta ${input.door}`;
      const time = new Intl.DateTimeFormat('es-ES', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: found.gateway.facility.timezone,
      }).format(at);
      const title =
        input.kind === 'tamper'
          ? `${GATEWAY_ALERT_LABELS.tamper}: ${found.name}`
          : `${GATEWAY_ALERT_LABELS[input.kind]}: ${door}`;
      const body: Record<GatewayAlertKind, string> = {
        forced: `${door} se ha abierto sin un código válido (${time}). Revisa las cámaras y el local.`,
        held_open: `${door} lleva demasiado tiempo abierta (${time}). Puede que alguien la haya dejado así.`,
        tamper: `La controladora ${found.name} ha detectado que la han abierto o manipulado (${time}).`,
        duress: `Alguien ha tecleado el código de coacción en ${door} (${time}). Avisa a quien corresponda.`,
      };
      await this.notifications.create(gw.tenantId, {
        type: ALERT_TYPES[input.kind],
        title,
        body: body[input.kind],
        link: '/access/logs',
        facilityId: gw.facilityId,
      });
    } catch (err) {
      this.logger.warn(`[gateway] aviso ${input.kind} no enviado: ${String(err)}`);
    }
    return { ok: true };
  }

  /** Alguien ha entrado con un código que ya no valía. Una vez por código y hora. */
  async improperEntry(
    gw: GatewayIdentity,
    entry: {
      reason: ImproperReason;
      key: string;
      doorName: string;
      at: Date;
      holder: Parameters<typeof holderNameOf>[0] | null;
    },
  ): Promise<void> {
    try {
      if (Date.now() - entry.at.getTime() > FRESH_MS) return;
      if (
        !(await claimAlert(
          this.admin,
          `gateway.improper_entry.${entry.reason}`,
          entry.key,
          IMPROPER_DEDUPE_MINUTES,
        ))
      ) {
        return;
      }
      const who = entry.holder ? holderNameOf(entry.holder) : 'Alguien';
      await this.notifications.create(gw.tenantId, {
        type: 'access.improper_entry',
        title: `Entrada con un código no válido: ${entry.doorName}`,
        body:
          `${who} ha entrado por ${entry.doorName} con ${IMPROPER_WHAT[entry.reason]}. ` +
          'La controladora aún lo tenía. Revisa el registro y, si hace falta, quítalo de la puerta.',
        link: '/access/logs',
        facilityId: gw.facilityId,
      });
    } catch (err) {
      this.logger.warn(`[gateway] entrada indebida no avisada: ${String(err)}`);
    }
  }
}
