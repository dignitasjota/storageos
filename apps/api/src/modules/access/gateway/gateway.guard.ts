import {
  BadRequestException,
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';

import { PrismaAdminService } from '../../database/prisma-admin.service';

import {
  GATEWAY_CLOCK_SKEW_MS,
  gatewaySigningString,
  verifyGatewaySignature,
} from './gateway-signature';

import type { Request } from 'express';

/** De quién es la petición. Sale siempre de la firma, nunca de lo que envía. */
export interface GatewayIdentity {
  id: string;
  tenantId: string;
  facilityId: string;
  /** La clave con la que firmó: si la desconectan a mitad de una espera, se nota. */
  publicKey: string;
}

type GatewayRequest = Request & { gateway?: GatewayIdentity };

/** Cada cuánto se anota que el gateway sigue vivo. */
const SEEN_EVERY_MS = 20_000;

function unauthorized(): UnauthorizedException {
  return new UnauthorizedException({ code: 'gateway_unauthorized', message: 'No autorizado' });
}

/** Comprueba la hora y la firma, y deja el cuerpo ya leído en `req.body`. */
function checkSignature(req: Request, body: Buffer, publicKey: string): void {
  const timestamp = req.header('x-gateway-time') ?? '';
  const signature = req.header('x-gateway-signature') ?? '';
  if (!/^\d{10}$/.test(timestamp) || !signature) throw unauthorized();
  const ok = verifyGatewaySignature({
    publicKey,
    signature,
    signingString: gatewaySigningString({
      method: req.method,
      path: req.originalUrl,
      timestamp,
      body,
    }),
  });
  if (!ok) throw unauthorized();
  if (Math.abs(Date.now() - Number(timestamp) * 1000) > GATEWAY_CLOCK_SKEW_MS) {
    // Solo a quien firma bien: una Raspberry sin red arranca con la hora mal.
    throw new UnauthorizedException({
      code: 'gateway_clock_skew',
      message: 'La hora del equipo no es correcta',
      details: { serverTime: Math.floor(Date.now() / 1000) },
    });
  }
}

/** El cuerpo llega sin leer (`raw` en `main.ts`): la firma es sobre esos bytes. */
function rawBody(req: Request): Buffer {
  return Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
}

function parseBody(body: Buffer): unknown {
  if (body.length === 0) return {};
  try {
    return JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    throw new BadRequestException({ code: 'invalid_json', message: 'El cuerpo no es JSON' });
  }
}

/** Alta: aún no hay identidad, pero tiene que demostrar que la clave es suya. */
@Injectable()
export class GatewayEnrolGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    const raw = rawBody(req);
    const body = parseBody(raw);
    const publicKey = (body as { publicKey?: unknown } | null)?.publicKey;
    if (typeof publicKey !== 'string') throw unauthorized();
    checkSignature(req, raw, publicKey);
    req.body = body;
    return true;
  }
}

@Injectable()
export class GatewayGuard implements CanActivate {
  constructor(private readonly admin: PrismaAdminService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<GatewayRequest>();
    const id = req.header('x-gateway-id') ?? '';
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw unauthorized();
    const gateway = await this.admin.gateway.findFirst({
      where: {
        id,
        publicKey: { not: null },
        tenant: { deletedAt: null },
        facility: { deletedAt: null },
      },
      select: { id: true, tenantId: true, facilityId: true, publicKey: true, lastSeenAt: true },
    });
    if (!gateway?.publicKey) throw unauthorized();
    const raw = rawBody(req);
    checkSignature(req, raw, gateway.publicKey);
    req.body = parseBody(raw);
    req.gateway = {
      id: gateway.id,
      tenantId: gateway.tenantId,
      facilityId: gateway.facilityId,
      publicKey: gateway.publicKey,
    };
    if (!gateway.lastSeenAt || Date.now() - gateway.lastSeenAt.getTime() > SEEN_EVERY_MS) {
      await this.admin.gateway.updateMany({
        where: { id: gateway.id },
        data: { lastSeenAt: new Date() },
      });
    }
    return true;
  }
}

export const CurrentGateway = createParamDecorator(
  (_data: unknown, context: ExecutionContext): GatewayIdentity => {
    const gateway = context.switchToHttp().getRequest<GatewayRequest>().gateway;
    if (!gateway) throw unauthorized();
    return gateway;
  },
);
