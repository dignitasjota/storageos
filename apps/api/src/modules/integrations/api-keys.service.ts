import { randomBytes, randomUUID } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import { API_KEY_EXPIRY_NOTICE_DAYS, API_KEY_ROTATION_OVERLAP_HOURS } from '@storageos/shared';

import { formatDateLong } from '../../common/format';
import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';

import { API_KEY_SCOPES, API_KEY_WILDCARD_SCOPE, isKnownApiKeyScope } from './api-key-scopes';

import type { RequestMeta } from '../auth/auth.service';
import type { ApiKey, Prisma } from '@storageos/database';
import type {
  ApiKeyDto,
  ApiKeyScope,
  ApiKeyWithPlaintextDto,
  CreateApiKeyInput,
} from '@storageos/shared';

/**
 * Formato del token: `sk_live_<tenantId>.<idClave>_<secreto>`. El tenant y el
 * id de la clave (32 hex, sin guiones) van en claro para ir directos a su fila:
 * un token falso cuesta como mucho una comprobación argon2. El secreto (32
 * bytes base64url) se guarda con hash argon2id.
 *
 * Las claves antiguas (`sk_live_<tenantId>.<secreto>`) siguen valiendo: se
 * reconocen porque su `keyPrefix` es solo `sk_live_<tenantId>`.
 */
const API_KEY_PREFIX = 'sk_live_';
/** Como mucho se prueban estas claves antiguas por token (argon2 es caro). */
const LEGACY_CANDIDATES = 5;
const KEY_ID_RE = /^([0-9a-f]{32})_(.{10,})$/;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Ni revocada ni caducada. */
function usableKey(now: Date): Prisma.ApiKeyWhereInput {
  return { revokedAt: null, AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }] };
}

function generateSecret(): string {
  return randomBytes(32).toString('base64url');
}

function compactId(id: string): string {
  return id.replace(/-/g, '');
}

function expandId(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function buildPlaintext(tenantId: string, keyId: string, secret: string): string {
  return `${API_KEY_PREFIX}${tenantId}.${compactId(keyId)}_${secret}`;
}

function legacyKeyPrefix(tenantId: string): string {
  return `${API_KEY_PREFIX}${tenantId}`;
}

function buildKeyPrefix(tenantId: string, keyId: string): string {
  return `${legacyKeyPrefix(tenantId)}.${compactId(keyId)}`;
}

/**
 * Parsea un token recibido en `Authorization: Bearer <token>`. Si no
 * cumple el formato, devuelve `null` (NO lanza, para no leakear
 * informacion al cliente; el guard responde 401 generico).
 */
export function parseApiKey(token: string): { tenantId: string; secret: string } | null {
  if (!token.startsWith(API_KEY_PREFIX)) return null;
  const rest = token.slice(API_KEY_PREFIX.length);
  const dotIdx = rest.indexOf('.');
  if (dotIdx === -1) return null;
  const tenantId = rest.slice(0, dotIdx);
  const secret = rest.slice(dotIdx + 1);
  // UUID v7 tiene 36 chars con guiones.
  if (tenantId.length !== 36 || secret.length < 10) return null;
  return { tenantId, secret };
}

export interface ApiKeyVerifyResult {
  tenantId: string;
  apiKeyId: string;
  scopes: string[];
}

@Injectable()
export class ApiKeysService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  async list(tenantId: string): Promise<ApiKeyDto[]> {
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.apiKey.findMany({
          orderBy: [{ createdAt: 'desc' }],
        }),
      tenantId,
    );
    return rows.map((r) => this.toDto(r));
  }

  async create(args: {
    tenantId: string;
    userId: string;
    input: CreateApiKeyInput;
    meta: RequestMeta;
  }): Promise<ApiKeyWithPlaintextDto> {
    const scopes = this.normalizeScopes(args.input.scopes);
    const { data, plaintext } = await this.newKey(args.tenantId, {
      name: args.input.name,
      scopes,
      createdByUserId: args.userId,
      expiresAt: args.input.expiresInDays
        ? new Date(Date.now() + args.input.expiresInDays * DAY_MS)
        : null,
    });
    const created = await this.prisma.withTenant((tx) => tx.apiKey.create({ data }), args.tenantId);
    await this.writeAudit('integration.api_key_created', args, created.id);
    return { ...this.toDto(created), keyPlaintext: plaintext };
  }

  /**
   * Clave nueva con el mismo nombre y permisos; la anterior sigue valiendo 24 h
   * (o menos, si caducaba antes) para cambiarla sin cortar la integración. La
   * nueva dura lo mismo que duraba la anterior, contando desde hoy.
   */
  async rotate(args: {
    tenantId: string;
    userId: string;
    id: string;
    meta: RequestMeta;
  }): Promise<ApiKeyWithPlaintextDto> {
    const old = await this.findOrThrow(args.tenantId, args.id);
    const now = new Date();
    this.assertRotatable(old, now);
    const overlapEnd = new Date(now.getTime() + API_KEY_ROTATION_OVERLAP_HOURS * HOUR_MS);
    const { data, plaintext } = await this.newKey(args.tenantId, {
      name: old.name,
      scopes: old.scopes,
      createdByUserId: args.userId,
      expiresAt: old.expiresAt
        ? new Date(now.getTime() + (old.expiresAt.getTime() - old.createdAt.getTime()))
        : null,
    });
    const created = await this.prisma.withTenant(async (tx) => {
      // Reserva atómica: dos rotaciones a la vez no dejan dos claves nuevas.
      const claimed = await tx.apiKey.updateMany({
        where: { id: old.id, rotatedAt: null, ...usableKey(now) },
        data: {
          rotatedAt: now,
          expiresAt: old.expiresAt && old.expiresAt < overlapEnd ? old.expiresAt : overlapEnd,
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException({
          code: 'api_key_rotated',
          message: 'La clave ha cambiado mientras tanto. Recarga la página.',
        });
      }
      return tx.apiKey.create({ data });
    }, args.tenantId);
    await this.writeAudit('integration.api_key_rotated', args, old.id);
    return { ...this.toDto(created), keyPlaintext: plaintext };
  }

  /**
   * Avisa a quien gestiona las integraciones de las claves que caducan en los
   * próximos días. Una vez por clave.
   */
  async notifyExpiring(now = new Date()): Promise<number> {
    const due: Prisma.ApiKeyWhereInput = {
      revokedAt: null,
      rotatedAt: null,
      expiryNotifiedAt: null,
      expiresAt: { gt: now, lte: new Date(now.getTime() + API_KEY_EXPIRY_NOTICE_DAYS * DAY_MS) },
    };
    const tenants = await this.admin.tenant.findMany({
      where: { deletedAt: null, status: { not: 'cancelled' }, apiKeys: { some: due } },
      select: { id: true },
    });
    let notified = 0;
    for (const { id: tenantId } of tenants) {
      const keys = await this.prisma.withTenant(
        (tx) => tx.apiKey.findMany({ where: due }),
        tenantId,
      );
      for (const key of keys) {
        const claimed = await this.prisma.withTenant(
          (tx) =>
            tx.apiKey.updateMany({
              where: { id: key.id, expiryNotifiedAt: null },
              data: { expiryNotifiedAt: now },
            }),
          tenantId,
        );
        if (claimed.count === 0) continue;
        await this.notifications.createForPermission(tenantId, 'integrations:manage', {
          type: 'api_key.expiring',
          title: `La clave de API «${key.name}» caduca pronto`,
          body: `Deja de funcionar el ${formatDateLong(key.expiresAt!)}. Rótala y cambia la clave en el programa que la usa.`,
          link: '/settings/integrations',
        });
        notified += 1;
      }
    }
    return notified;
  }

  async revoke(args: {
    tenantId: string;
    userId: string;
    id: string;
    meta: RequestMeta;
  }): Promise<ApiKeyDto> {
    await this.findOrThrow(args.tenantId, args.id);
    const updated = await this.prisma.withTenant(
      (tx) =>
        tx.apiKey.update({
          where: { id: args.id },
          data: { revokedAt: new Date() },
        }),
      args.tenantId,
    );
    await this.writeAudit('integration.api_key_revoked', args, args.id);
    return this.toDto(updated);
  }

  /**
   * Verifica un token recibido en `Authorization: Bearer <token>`. Usa el
   * cliente admin (bypass RLS) porque la peticion entrante aun no tiene
   * tenant context. Si OK, actualiza `lastUsedAt` (best-effort, sin
   * bloquear el resultado).
   */
  async verify(token: string): Promise<ApiKeyVerifyResult | null> {
    const parsed = parseApiKey(token);
    if (!parsed) return null;
    const withId = KEY_ID_RE.exec(parsed.secret);
    let secret = parsed.secret;
    const now = new Date();
    let candidates: ApiKey[];
    if (withId) {
      // Clave nueva: una sola fila, una sola comprobación.
      secret = withId[2]!;
      const row = await this.admin.apiKey.findFirst({
        where: { id: expandId(withId[1]!), tenantId: parsed.tenantId, ...usableKey(now) },
      });
      candidates = row ? [row] : [];
    } else {
      // Clave antigua: solo las de formato antiguo y como mucho unas pocas.
      candidates = await this.admin.apiKey.findMany({
        where: {
          tenantId: parsed.tenantId,
          ...usableKey(now),
          keyPrefix: legacyKeyPrefix(parsed.tenantId),
        },
        orderBy: { lastUsedAt: { sort: 'desc', nulls: 'last' } },
        take: LEGACY_CANDIDATES,
      });
    }
    for (const candidate of candidates) {
      try {
        const ok = await argonVerify(candidate.keyHash, secret);
        if (!ok) continue;
        if (!(await this.tenantAllowsApi(candidate.tenantId))) return null;
        // best-effort: si falla, no bloqueamos la auth.
        this.admin.apiKey
          .update({ where: { id: candidate.id }, data: { lastUsedAt: new Date() } })
          .catch(() => undefined);
        return {
          tenantId: candidate.tenantId,
          apiKeyId: candidate.id,
          scopes: candidate.scopes,
        };
      } catch {
        continue;
      }
    }
    return null;
  }

  /**
   * Un negocio borrado o dado de baja ya no se lee por la API. El suspendido o
   * en solo lectura sí: como en el panel, puede consultar (la API solo lee).
   */
  private async tenantAllowsApi(tenantId: string): Promise<boolean> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { deletedAt: true, status: true },
    });
    return !!tenant && !tenant.deletedAt && tenant.status !== 'cancelled';
  }

  private assertRotatable(key: ApiKey, now: Date): void {
    if (key.revokedAt || (key.expiresAt && key.expiresAt <= now)) {
      throw new ConflictException({
        code: 'api_key_inactive',
        message: 'La clave está revocada o caducada: crea una nueva.',
      });
    }
    if (key.rotatedAt) {
      throw new ConflictException({
        code: 'api_key_rotated',
        message: 'Esta clave ya se rotó: rota la nueva.',
      });
    }
  }

  private async newKey(
    tenantId: string,
    args: { name: string; scopes: string[]; createdByUserId: string; expiresAt: Date | null },
  ): Promise<{ data: Prisma.ApiKeyUncheckedCreateInput; plaintext: string }> {
    const id = randomUUID();
    const secret = generateSecret();
    return {
      data: {
        id,
        tenantId,
        ...args,
        keyPrefix: buildKeyPrefix(tenantId, id),
        keyHash: await argonHash(secret),
      },
      plaintext: buildPlaintext(tenantId, id, secret),
    };
  }

  private async findOrThrow(tenantId: string, id: string): Promise<ApiKey> {
    const row = await this.prisma.withTenant(
      (tx) => tx.apiKey.findFirst({ where: { id } }),
      tenantId,
    );
    if (!row) {
      throw new NotFoundException({
        code: 'api_key_not_found',
        message: 'Clave de API no encontrada.',
      });
    }
    return row;
  }

  private async writeAudit(
    action: string,
    args: { tenantId: string; userId: string; meta: RequestMeta },
    entityId: string,
  ): Promise<void> {
    await this.audit.write({
      action,
      tenantId: args.tenantId,
      userId: args.userId,
      entityType: 'ApiKey',
      entityId,
      ...(args.meta.ipAddress ? { ipAddress: args.meta.ipAddress } : {}),
      ...(args.meta.userAgent ? { userAgent: args.meta.userAgent } : {}),
    });
  }

  private toDto(k: ApiKey): ApiKeyDto {
    return {
      id: k.id,
      name: k.name,
      keyPrefix: k.keyPrefix,
      // El backend puede persistir `'*'` (wildcard interno) ademas de los
      // scopes publicos. Lo exponemos tal cual para que la UI pueda
      // distinguir "acceso total" del listado granular.
      scopes: k.scopes as ApiKeyScope[],
      lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
      revokedAt: k.revokedAt?.toISOString() ?? null,
      expiresAt: k.expiresAt?.toISOString() ?? null,
      rotatedAt: k.rotatedAt?.toISOString() ?? null,
      createdAt: k.createdAt.toISOString(),
      createdByUserId: k.createdByUserId,
    };
  }

  /**
   * Normaliza los scopes recibidos del body:
   *   - `undefined` o `[]` -> 400 `scope_required`: una clave nueva tiene que
   *     decir qué puede hacer (las antiguas con `'*'` siguen valiendo).
   *   - array con valores -> valida que cada uno este en `API_KEY_SCOPES`;
   *     si alguno no esta, 400 `invalid_scope`. Si el cliente envia los 5
   *     scopes publicos, comprime a `['*']` para que un endpoint nuevo con
   *     scope futuro siga funcionando sin tener que rotar la key.
   */
  private normalizeScopes(scopes: readonly string[] | undefined): string[] {
    if (!scopes || scopes.length === 0) {
      throw new BadRequestException({
        code: 'scope_required',
        message: 'Marca al menos un permiso para la clave.',
      });
    }
    const unknown = scopes.filter((s) => !isKnownApiKeyScope(s));
    if (unknown.length > 0) {
      throw new BadRequestException({
        code: 'invalid_scope',
        message: `Permiso no reconocido: ${unknown.join(', ')}`,
        invalidScopes: unknown,
        allowedScopes: API_KEY_SCOPES,
      });
    }
    const unique = Array.from(new Set(scopes));
    if (unique.length === API_KEY_SCOPES.length) return [API_KEY_WILDCARD_SCOPE];
    return unique;
  }
}
