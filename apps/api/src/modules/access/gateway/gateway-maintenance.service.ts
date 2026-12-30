import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  GATEWAY_MAINTENANCE_HUB_ADDRESS,
  GATEWAY_MAINTENANCE_MAX_SLOTS,
  GATEWAY_MAINTENANCE_NOT_READY_MINUTES,
  GATEWAY_MAINTENANCE_SSH_PORT,
  GATEWAY_MAINTENANCE_SSH_USER,
  maintenanceAddresses,
  type GatewayMaintenanceAgentDto,
  type GatewayMaintenanceClosedInput,
  type GatewayMaintenanceClosedReason,
  type GatewayMaintenanceHubPeerDto,
  type GatewayMaintenanceOpenResultDto,
  type GatewayMaintenanceOverviewDto,
  type GatewayMaintenanceReadyInput,
  type GatewayMaintenanceSessionDto,
} from '@storageos/shared';

import { recoveryBlocksExternal } from '../../../common/recovery/recovery-gate';
import { PrismaAdminService } from '../../database/prisma-admin.service';

import {
  GatewayMaintenanceHub,
  generateWireguardKeyPair,
  MaintenanceHubError,
} from './gateway-maintenance-hub';
import { GatewayWatchService } from './gateway-watch.service';

import type { GatewayIdentity } from './gateway.guard';
import type { Prisma } from '@storageos/database';

type SessionRow = Prisma.GatewayMaintenanceSessionGetPayload<{
  include: { openedBy: { select: { fullName: true } } };
}>;

const HISTORY_SIZE = 20;

/** Cómo entrar: el SSH del túnel escucha en su propio puerto. */
function sshCommand(address: string): string {
  return `ssh -p ${GATEWAY_MAINTENANCE_SSH_PORT} ${GATEWAY_MAINTENANCE_SSH_USER}@${address}`;
}

/** Sesión abierta: sin cerrar y sin vencer. */
function openWhere(now: Date): Prisma.GatewayMaintenanceSessionWhereInput {
  return { closedAt: null, expiresAt: { gt: now } };
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'P2002';
}

/**
 * Mantenimiento a distancia de un gateway: un super admin abre una sesión con motivo y
 * duración; el gateway la ve al preguntar, levanta el túnel WireGuard y su SSH, y avisa;
 * al vencer se cierra en los dos lados. El concentrador (`wg-hub`) solo deja pasar al
 * técnico de una sesión al puerto 2222 (el SSH del túnel) del gateway de esa sesión.
 */
@Injectable()
export class GatewayMaintenanceService {
  private readonly logger = new Logger(GatewayMaintenanceService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly hub: GatewayMaintenanceHub,
    private readonly watch: GatewayWatchService,
  ) {}

  available(): boolean {
    return this.hub.available();
  }

  // ── Lo que pregunta el gateway ────────────────────────────────────────

  async agentSession(gw: GatewayIdentity, now = new Date()): Promise<GatewayMaintenanceAgentDto> {
    const s = await this.admin.gatewayMaintenanceSession.findFirst({
      where: { gatewayId: gw.id, ...openWhere(now) },
    });
    const endpoint = this.hub.endpoint();
    if (!s || !endpoint) return { session: null };
    let hubKey: string;
    try {
      hubKey = await this.hub.publicKey();
    } catch (err) {
      // Un error, no «no hay sesión»: con `null` el gateway cerraría la que tiene abierta;
      // ante un error sigue con lo que tiene.
      this.logger.warn(`mantenimiento: sin clave del hub (${String(err)})`);
      throw this.hubDown(err);
    }
    return {
      session: {
        id: s.id,
        expiresAt: s.expiresAt.toISOString(),
        address: s.gatewayAddress,
        hub: { endpoint, publicKey: hubKey, address: GATEWAY_MAINTENANCE_HUB_ADDRESS },
        technicianAddress: s.technicianAddress,
        sshKeys: [s.sshPublicKey],
      },
    };
  }

  async ready(gw: GatewayIdentity, id: string, input: GatewayMaintenanceReadyInput) {
    const now = new Date();
    const s = await this.admin.gatewayMaintenanceSession.findFirst({
      where: { id, gatewayId: gw.id, ...openWhere(now) },
    });
    if (!s) throw this.notFound();
    const row = await this.admin.gatewayMaintenanceSession.update({
      where: { id: s.id },
      data: {
        gatewayPublicKey: input.publicKey,
        sshHostKey: input.sshHostKey,
        readyAt: s.readyAt ?? now,
      },
    });
    try {
      await this.hub.put(this.peer(row));
    } catch (err) {
      // El repaso del hub la recoge en menos de un minuto.
      this.logger.warn(`mantenimiento ${s.id}: hub sin avisar (${String(err)})`);
    }
    return { ok: true as const };
  }

  async closed(gw: GatewayIdentity, id: string, input: GatewayMaintenanceClosedInput) {
    const reason: GatewayMaintenanceClosedReason =
      input.reason === 'expired'
        ? 'expired'
        : input.reason === 'closed_by_cloud'
          ? 'closed_by_cloud'
          : 'gateway_error';
    const claimed = await this.admin.gatewayMaintenanceSession.updateMany({
      where: { id, gatewayId: gw.id, closedAt: null },
      data: {
        closedAt: new Date(),
        closedReason: reason,
        closeError: input.reason === 'error' ? (input.error ?? 'Sin detalle') : null,
      },
    });
    if (claimed.count > 0) await this.hub.remove(id);
    return { ok: true as const };
  }

  // ── Panel del super admin ─────────────────────────────────────────────

  async overview(tenantId: string, gatewayId: string): Promise<GatewayMaintenanceOverviewDto> {
    await this.gatewayOf(tenantId, gatewayId);
    const now = new Date();
    const rows = await this.admin.gatewayMaintenanceSession.findMany({
      where: { gatewayId },
      include: { openedBy: { select: { fullName: true } } },
      orderBy: { createdAt: 'desc' },
      take: HISTORY_SIZE + 1,
    });
    const current = rows.find((r) => r.closedAt === null && r.expiresAt > now) ?? null;
    return {
      available: this.available(),
      current: current ? this.toDto(current, now) : null,
      history: rows
        .filter((r) => r !== current)
        .slice(0, HISTORY_SIZE)
        .map((r) => this.toDto(r, now)),
    };
  }

  async open(args: {
    tenantId: string;
    gatewayId: string;
    superAdminId: string;
    reason: string;
    durationMinutes: number;
  }): Promise<GatewayMaintenanceOpenResultDto & { gatewayName: string; tenantName: string }> {
    const gateway = await this.gatewayOf(args.tenantId, args.gatewayId);
    if (!gateway.publicKey) {
      throw new BadRequestException({
        code: 'gateway_not_enrolled',
        message: 'Este gateway aún no está dado de alta: no hay equipo al que entrar',
      });
    }
    const opener = await this.admin.superAdmin.findUnique({
      where: { id: args.superAdminId },
      select: { sshPublicKey: true },
    });
    if (!opener?.sshPublicKey) {
      throw new BadRequestException({
        code: 'ssh_key_required',
        message: 'Guarda antes tu clave pública SSH: es con la que entrarás',
      });
    }
    const endpoint = this.hub.endpoint();
    if (!this.available() || !endpoint) {
      throw new ServiceUnavailableException({
        code: 'maintenance_not_configured',
        message: 'El túnel de mantenimiento no está configurado en el servidor',
      });
    }
    let hubKey: string;
    try {
      hubKey = await this.hub.publicKey();
    } catch (err) {
      throw this.hubDown(err);
    }

    const now = new Date();
    // Una vencida que el repaso aún no ha cerrado no debe bloquear una nueva.
    await this.closeExpired(now, args.gatewayId);
    const keys = generateWireguardKeyPair();
    const expiresAt = new Date(now.getTime() + args.durationMinutes * 60_000);
    const row = await this.createWithSlot({
      gatewayId: args.gatewayId,
      tenantId: args.tenantId,
      openedById: args.superAdminId,
      reason: args.reason,
      technicianPublicKey: keys.publicKey,
      sshPublicKey: opener.sshPublicKey,
      expiresAt,
    });
    try {
      await this.hub.put(this.peer(row));
    } catch (err) {
      // Sin hub el técnico no podría entrar: la sesión no llega a existir.
      await this.admin.gatewayMaintenanceSession.delete({ where: { id: row.id } });
      throw this.hubDown(err);
    }

    const wireguardConfig = [
      `# TrasterOS · mantenimiento de ${gateway.name} (${gateway.tenant.name})`,
      `# Vale hasta ${expiresAt.toISOString()}. Después deja de servir.`,
      `# Entrar: ${sshCommand(row.gatewayAddress)}`,
      '[Interface]',
      `PrivateKey = ${keys.privateKey}`,
      `Address = ${row.technicianAddress}/32`,
      '',
      '[Peer]',
      `PublicKey = ${hubKey}`,
      `Endpoint = ${endpoint}`,
      `AllowedIPs = ${row.gatewayAddress}/32`,
      'PersistentKeepalive = 25',
      '',
    ].join('\n');

    return {
      session: this.toDto(row, now),
      wireguardConfig,
      fileName: `trst-${row.id.replace(/-/g, '').slice(-8)}.conf`,
      gatewayName: gateway.name,
      tenantName: gateway.tenant.name,
    };
  }

  async close(tenantId: string, gatewayId: string, sessionId: string): Promise<void> {
    await this.gatewayOf(tenantId, gatewayId);
    const claimed = await this.admin.gatewayMaintenanceSession.updateMany({
      where: { id: sessionId, gatewayId, closedAt: null },
      data: { closedAt: new Date(), closedReason: 'closed_by_admin' },
    });
    if (claimed.count === 0) throw this.notFound();
    await this.hub.remove(sessionId);
  }

  /** Al desconectar un gateway: su mantenimiento abierto deja de valer. */
  async closeForGateway(gatewayId: string): Promise<void> {
    const open = await this.admin.gatewayMaintenanceSession.findMany({
      where: { gatewayId, closedAt: null },
      select: { id: true },
    });
    for (const s of open) {
      const claimed = await this.admin.gatewayMaintenanceSession.updateMany({
        where: { id: s.id, closedAt: null },
        data: { closedAt: new Date(), closedReason: 'gateway_removed' },
      });
      if (claimed.count > 0) await this.hub.remove(s.id);
    }
  }

  // ── Repaso y concentrador ─────────────────────────────────────────────

  /** Cierra las vencidas y avisa de las que no levantan el túnel. */
  async sweep(now = new Date()): Promise<{ expired: number; notReady: number }> {
    if (recoveryBlocksExternal()) return { expired: 0, notReady: 0 };
    const expired = await this.closeExpired(now);
    const limit = new Date(now.getTime() - GATEWAY_MAINTENANCE_NOT_READY_MINUTES * 60_000);
    const stuck = await this.admin.gatewayMaintenanceSession.findMany({
      where: {
        ...openWhere(now),
        readyAt: null,
        notReadyNotifiedAt: null,
        createdAt: { lt: limit },
      },
      select: {
        id: true,
        tenantId: true,
        gateway: { select: { name: true, tenant: { select: { name: true } } } },
      },
    });
    let notReady = 0;
    for (const s of stuck) {
      const claimed = await this.admin.gatewayMaintenanceSession.updateMany({
        where: { id: s.id, notReadyNotifiedAt: null },
        data: { notReadyNotifiedAt: now },
      });
      if (claimed.count === 0) continue;
      notReady += 1;
      await this.watch.superAdmin({
        type: 'gateway.maintenance_not_ready',
        title: `${s.gateway.name} (${s.gateway.tenant.name}) no abre el mantenimiento`,
        body: `Lleva ${GATEWAY_MAINTENANCE_NOT_READY_MINUTES} minutos sin levantar el túnel. Puede estar sin conexión, sin el servicio de mantenimiento o con el puerto UDP bloqueado en su red.`,
        link: `/admin/tenants/${s.tenantId}?tab=gateways`,
      });
    }
    return { expired, notReady };
  }

  /** Lo que el hub debe tener ahora (lo pide cada minuto). */
  async hubPeers(now = new Date()): Promise<GatewayMaintenanceHubPeerDto[]> {
    const rows = await this.admin.gatewayMaintenanceSession.findMany({
      where: openWhere(now),
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => this.peer(r));
  }

  private async closeExpired(now: Date, gatewayId?: string): Promise<number> {
    const due = await this.admin.gatewayMaintenanceSession.findMany({
      where: { closedAt: null, expiresAt: { lte: now }, ...(gatewayId ? { gatewayId } : {}) },
      select: { id: true },
    });
    let closed = 0;
    for (const s of due) {
      const claimed = await this.admin.gatewayMaintenanceSession.updateMany({
        where: { id: s.id, closedAt: null },
        data: { closedAt: now, closedReason: 'expired' },
      });
      if (claimed.count === 0) continue;
      closed += 1;
      await this.hub.remove(s.id);
    }
    return closed;
  }

  private async createWithSlot(data: {
    gatewayId: string;
    tenantId: string;
    openedById: string;
    reason: string;
    technicianPublicKey: string;
    sshPublicKey: string;
    expiresAt: Date;
  }): Promise<SessionRow> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const taken = await this.admin.gatewayMaintenanceSession.findMany({
        where: { closedAt: null },
        select: { slot: true },
      });
      const used = new Set(taken.map((t) => t.slot));
      let slot = 0;
      while (used.has(slot)) slot += 1;
      if (slot >= GATEWAY_MAINTENANCE_MAX_SLOTS) {
        throw new ServiceUnavailableException({
          code: 'maintenance_full',
          message: 'Hay demasiados mantenimientos abiertos a la vez',
        });
      }
      const addr = maintenanceAddresses(slot);
      try {
        return await this.admin.gatewayMaintenanceSession.create({
          data: {
            ...data,
            slot,
            gatewayAddress: addr.gateway,
            technicianAddress: addr.technician,
          },
          include: { openedBy: { select: { fullName: true } } },
        });
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        const open = await this.admin.gatewayMaintenanceSession.count({
          where: { gatewayId: data.gatewayId, closedAt: null },
        });
        if (open > 0) {
          throw new ConflictException({
            code: 'maintenance_already_open',
            message: 'Este gateway ya tiene un mantenimiento abierto',
          });
        }
        // Otro hueco se ocupó a la vez: se prueba con el siguiente libre.
      }
    }
    throw new ConflictException({
      code: 'maintenance_busy',
      message: 'No se pudo reservar el túnel; inténtalo otra vez',
    });
  }

  private async gatewayOf(tenantId: string, gatewayId: string) {
    const gateway = await this.admin.gateway.findFirst({
      where: { id: gatewayId, tenantId },
      select: { id: true, name: true, publicKey: true, tenant: { select: { name: true } } },
    });
    if (!gateway) {
      throw new NotFoundException({ code: 'gateway_not_found', message: 'Gateway no encontrado' });
    }
    return gateway;
  }

  private peer(r: {
    id: string;
    gatewayAddress: string;
    technicianAddress: string;
    technicianPublicKey: string;
    gatewayPublicKey: string | null;
    expiresAt: Date;
  }): GatewayMaintenanceHubPeerDto {
    return {
      sessionId: r.id,
      gatewayAddress: r.gatewayAddress,
      technicianAddress: r.technicianAddress,
      technicianPublicKey: r.technicianPublicKey,
      gatewayPublicKey: r.gatewayPublicKey,
      expiresAt: r.expiresAt.toISOString(),
    };
  }

  private toDto(
    r: Omit<SessionRow, 'openedBy'> & { openedBy?: { fullName: string } | null },
    now: Date,
  ): GatewayMaintenanceSessionDto {
    const closed = r.closedAt !== null || r.expiresAt <= now;
    const state = closed ? 'closed' : r.readyAt ? 'ready' : 'waiting';
    // `ssh-ed25519 AAAA… comentario` → `<dirección> ssh-ed25519 AAAA…`.
    const hostKey = r.sshHostKey?.split(' ').slice(0, 2).join(' ') ?? null;
    return {
      id: r.id,
      gatewayId: r.gatewayId,
      state,
      reason: r.reason,
      openedBy: r.openedBy?.fullName ?? null,
      openedAt: r.createdAt.toISOString(),
      expiresAt: r.expiresAt.toISOString(),
      readyAt: r.readyAt?.toISOString() ?? null,
      closedAt: r.closedAt?.toISOString() ?? (closed ? r.expiresAt.toISOString() : null),
      closedReason:
        (r.closedReason as GatewayMaintenanceClosedReason | null) ?? (closed ? 'expired' : null),
      closeError: r.closeError,
      gatewayAddress: r.gatewayAddress,
      ssh:
        state === 'ready'
          ? {
              command: sshCommand(r.gatewayAddress),
              knownHosts: hostKey
                ? `[${r.gatewayAddress}]:${GATEWAY_MAINTENANCE_SSH_PORT} ${hostKey}`
                : null,
            }
          : null,
    };
  }

  private notFound() {
    return new NotFoundException({
      code: 'maintenance_not_found',
      message: 'No hay un mantenimiento abierto con ese identificador',
    });
  }

  private hubDown(err: unknown) {
    this.logger.warn(`mantenimiento: ${String(err)}`);
    return new ServiceUnavailableException({
      code: 'maintenance_hub_unavailable',
      message: 'El concentrador del túnel no responde. Inténtalo en un momento.',
      details: err instanceof MaintenanceHubError ? { reason: err.message } : undefined,
    });
  }
}
