import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PrismaService } from '../database/prisma.service';
import { SecurityEventsService } from '../security-events/security-events.service';

import { familyWhere, sessionFamily } from './session-family';
import { TokensService } from './tokens.service';

import type { Env } from '../../config/env.schema';
import type { Prisma, Session } from '@storageos/database';

export interface CreateSessionArgs {
  tenantId: string;
  userId: string;
  userAgent?: string | undefined;
  ipAddress?: string | undefined;
  /** Desde la app instalada en el móvil: sesión larga. */
  installedApp?: boolean | undefined;
}

export interface RotateSessionArgs {
  refreshToken: string;
  userAgent?: string | undefined;
  ipAddress?: string | undefined;
  /** Desde la app instalada en el móvil: la sesión nueva pasa a ser larga. */
  installedApp?: boolean | undefined;
}

export interface RotateResult {
  session: Session;
  refreshToken: string;
  tenantId: string;
  userId: string;
}

export type RevocationReason =
  | 'logout'
  | 'logout_all'
  | 'rotated'
  | 'refresh_reuse'
  | 'lost_response';

/**
 * Margen de gracia para reutilizar un refresh RECIÉN rotado. Sin él, la
 * política paranoid expulsaba a usuarios legítimos (revocando TODAS sus
 * sesiones, en todos sus dispositivos) en carreras normales del navegador:
 *  - una recarga/navegación que aborta un `/auth/refresh` en vuelo: el
 *    servidor rotó la sesión pero el `Set-Cookie` nuevo no llegó a guardarse,
 *    así que la página siguiente reenvía el token ya rotado;
 *  - varias pestañas que arrancan a la vez con la misma cookie.
 * Mismo patrón que el "reuse interval" de Auth0 / "grace period" de Okta.
 */
export const REFRESH_REUSE_GRACE_MS = 30_000;
/** Máximo de sesiones hermanas emitidas por gracia a partir de un mismo token. */
export const REFRESH_REUSE_GRACE_MAX_FORKS = 3;

/**
 * Motivos de cierre que implican que ese token ya se usó para emitir otro: si
 * vuelve a aparecer fuera de la gracia es un reuso real. El resto (cerrada a
 * mano, al cambiar la contraseña, ya castigada) solo da 401.
 */
const REUSE_SENSITIVE_REASONS = new Set<string>(['rotated', 'lost_response']);

/**
 * Gestiona el ciclo de vida de las sesiones de refresh.
 *
 *   - `createForLogin`: tras un login exitoso, emite refresh + crea fila.
 *   - `rotate`: valida un refresh recibido y, si todo va bien, marca la
 *     sesion como rotada y emite otra (apuntando a la anterior). Si el
 *     refresh es reusado (sesion revocada o rotada o expirada) revocamos
 *     **todas** las sesiones del usuario -- politica paranoid contra robo
 *     de token. Excepción: token rotado hace ≤ REFRESH_REUSE_GRACE_MS desde
 *     el mismo user-agent (carrera benigna del navegador) → sesión hermana.
 *   - `revoke`: logout simple, revoca la sesion actual (y su familia).
 *   - `revokeAllForUser`: logout global.
 */
/**
 * Quien tenía la sesión podría seguir enterándose de todo por el móvil o por
 * Telegram: al cerrar las sesiones se desconectan también. El dispositivo que
 * sigue dentro vuelve a darse de alta solo al abrir el panel.
 */
export async function disconnectNoticeDevices(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  await tx.pushSubscription.deleteMany({ where: { userId } });
  await tx.telegramChat.deleteMany({ where: { userId } });
}

@Injectable()
export class SessionsService {
  private readonly logger = new Logger(SessionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokensService,
    private readonly config: ConfigService<Env, true>,
    private readonly securityEvents: SecurityEventsService,
  ) {}

  async createForLogin(
    args: CreateSessionArgs,
  ): Promise<{ session: Session; refreshToken: string }> {
    const { secret, secretHash } = await this.tokens.generateRefreshSecret();
    const installedApp = args.installedApp === true;
    const expiresAt = this.computeExpiresAt(installedApp);

    const session = await this.prisma.withTenant(
      (tx) =>
        tx.session.create({
          data: {
            tenantId: args.tenantId,
            userId: args.userId,
            refreshTokenHash: secretHash,
            userAgent: args.userAgent ?? null,
            ipAddress: args.ipAddress ?? null,
            expiresAt,
            installedApp,
          },
        }),
      args.tenantId,
    );

    return {
      session,
      refreshToken: this.tokens.formatRefreshToken(args.tenantId, session.id, secret),
    };
  }

  async rotate(args: RotateSessionArgs): Promise<RotateResult> {
    const parsed = this.tokens.parseRefreshToken(args.refreshToken);
    if (!parsed) {
      throw new UnauthorizedException('Refresh invalido');
    }
    const { tenantId, sessionId, secret } = parsed;

    // 1) Lectura: buscar la sesion en su propia transaccion. Si lanzamos
    //    despues, no arrastramos rollback de updates posteriores.
    const session = await this.prisma.withTenant(
      (tx) => tx.session.findUnique({ where: { id: sessionId } }),
      tenantId,
    );
    if (!session || session.tenantId !== tenantId) {
      throw new UnauthorizedException('Refresh invalido');
    }

    // 2) Verificacion del secret (puro, sin BD).
    const secretMatches = await this.tokens.verifyRefreshSecret(secret, session.refreshTokenHash);
    if (!secretMatches) {
      this.logger.warn(`Secret invalido para sesion ${sessionId}`);
      throw new UnauthorizedException('Refresh invalido');
    }

    const now = new Date();
    const isExpired = session.expiresAt.getTime() <= now.getTime();

    if (isExpired) {
      // Caducada sin haber rotado (p. ej. la cookie dura más que la sesión):
      // no hay indicio de robo, así que no se cierran las demás.
      if (session.revokedReason === 'rotated' || session.revokedReason === 'lost_response') {
        await this.revokeAllAndFlagReuse(session, tenantId, args, 'expired_session');
      }
      throw new UnauthorizedException('Refresh invalido');
    }

    // Sesión ya revocada: reuso del token. Solo se perdona si es una
    // rotación reciente desde el mismo navegador (ver REFRESH_REUSE_GRACE_MS).
    if (session.revokedAt) {
      return this.rotateWithinGraceOrRevoke(session, tenantId, args);
    }

    // 3) Rotacion atomica con compare-and-swap: el `updateMany` solo tiene
    //    efecto si la sesion SIGUE `revokedAt: null` en el instante exacto
    //    del UPDATE (no en el instante de la lectura del paso 1). Cierra la
    //    condicion de carrera TOCTOU entre la lectura y la escritura: dos
    //    requests concurrentes con el MISMO refresh token válido hacían cada
    //    una su propia lectura+escritura en transacciones separadas, y un
    //    `update` sin condicion (no `updateMany` filtrado) tenia exito para
    //    AMBAS, generando dos sesiones nuevas a partir de un solo uso del
    //    token sin disparar nunca la deteccion de reuso. El `WHERE
    //    revokedAt IS NULL` hace que Postgres serialice las dos escrituras a
    //    nivel de fila: la que llega segunda ve `revokedAt` ya puesto por la
    //    primera y su `count` sale en 0 -> mismo camino que "ya revocada".
    const { secret: newSecret, secretHash: newHash } = await this.tokens.generateRefreshSecret();
    const installedApp = session.installedApp || args.installedApp === true;
    const newExpiresAt = this.computeExpiresAt(installedApp);

    const newSession = await this.prisma.withTenant(async (tx) => {
      const claimed = await tx.session.updateMany({
        where: { id: session.id, revokedAt: null },
        data: { revokedAt: now, revokedReason: 'rotated' },
      });
      if (claimed.count === 0) return null;
      return tx.session.create({
        data: {
          tenantId,
          userId: session.userId,
          refreshTokenHash: newHash,
          userAgent: args.userAgent ?? null,
          ipAddress: args.ipAddress ?? null,
          expiresAt: newExpiresAt,
          installedApp,
          rotatedFromId: session.id,
          familyId: sessionFamily(session),
          appActiveAt: await this.inheritedActivity(tx, session),
        },
      });
    }, tenantId);

    if (!newSession) {
      // Perdió la carrera contra otra rotación del MISMO token (o ya estaba
      // revocada): se relee para decidir entre gracia y reuso real.
      const current = await this.prisma.withTenant(
        (tx) => tx.session.findUnique({ where: { id: session.id } }),
        tenantId,
      );
      return this.rotateWithinGraceOrRevoke(current ?? session, tenantId, args);
    }

    return {
      session: newSession,
      refreshToken: this.tokens.formatRefreshToken(tenantId, newSession.id, newSecret),
      tenantId,
      userId: session.userId,
    };
  }

  /**
   * Un token ya revocado se ha vuelto a presentar. Si fue ROTADO hace menos de
   * `REFRESH_REUSE_GRACE_MS`, desde el mismo user-agent y sin agotar el tope de
   * hermanas, es una carrera benigna del navegador: se emite una sesión
   * hermana (mismo `rotatedFromId`). Si se agotó el tope, 401 sin castigar al
   * resto de sesiones. En cualquier otro caso (revocada por logout, rotada
   * hace rato, otro navegador) es un reuso real → revoke-all paranoid.
   */
  private async rotateWithinGraceOrRevoke(
    session: Session,
    tenantId: string,
    args: RotateSessionArgs,
  ): Promise<RotateResult> {
    // Cerrada a mano (desde otro dispositivo, al cambiar la contraseña…) o ya
    // castigada por un reuso: no rotó, así que el dispositivo que la presenta
    // solo tiene que volver a entrar. No se cierran las demás.
    if (session.revokedReason && !REUSE_SENSITIVE_REASONS.has(session.revokedReason)) {
      throw new UnauthorizedException('Refresh invalido');
    }
    const now = Date.now();
    const withinGrace =
      session.revokedReason === 'rotated' &&
      session.revokedAt !== null &&
      now - session.revokedAt.getTime() <= REFRESH_REUSE_GRACE_MS &&
      (session.userAgent ?? null) === (args.userAgent ?? null);

    if (!withinGrace) {
      const recovered = await this.recoverLostResponse(session, tenantId, args);
      if (recovered) return recovered;
      await this.revokeAllAndFlagReuse(session, tenantId, args, 'revoked_session');
      throw new UnauthorizedException('Refresh invalido');
    }

    const { secret, secretHash } = await this.tokens.generateRefreshSecret();
    const forked = await this.prisma.withTenant(async (tx) => {
      const siblings = await tx.session.count({ where: { rotatedFromId: session.id } });
      if (siblings >= 1 + REFRESH_REUSE_GRACE_MAX_FORKS) return null;
      return tx.session.create({
        data: {
          tenantId,
          userId: session.userId,
          refreshTokenHash: secretHash,
          userAgent: args.userAgent ?? null,
          ipAddress: args.ipAddress ?? null,
          expiresAt: this.computeExpiresAt(session.installedApp || args.installedApp === true),
          installedApp: session.installedApp || args.installedApp === true,
          rotatedFromId: session.id,
          familyId: sessionFamily(session),
          appActiveAt: await this.inheritedActivity(tx, session),
        },
      });
    }, tenantId);

    if (!forked) {
      this.logger.warn(`Tope de gracia agotado para la sesion ${session.id}; 401 sin revoke-all`);
      throw new UnauthorizedException('Refresh invalido');
    }
    this.logger.log(
      `Reuso de refresh dentro de gracia en sesion ${session.id}; sesion hermana emitida`,
    );
    return {
      session: forked,
      refreshToken: this.tokens.formatRefreshToken(tenantId, forked.id, secret),
      tenantId,
      userId: session.userId,
    };
  }

  /** Revoca TODAS las sesiones del usuario (política paranoid) + registra el evento de seguridad. */
  private async revokeAllAndFlagReuse(
    session: Session,
    tenantId: string,
    args: RotateSessionArgs,
    reason: 'expired_session' | 'revoked_session',
  ): Promise<void> {
    const now = new Date();
    const revokedCount = await this.prisma.withTenant(
      (tx) =>
        tx.session.updateMany({
          where: { userId: session.userId, revokedAt: null },
          data: { revokedAt: now, revokedReason: 'refresh_reuse' },
        }),
      tenantId,
    );
    this.logger.warn(
      `Reuso de refresh detectado en sesion ${session.id} (user ${session.userId}); revocadas ${revokedCount.count} sesiones`,
    );
    // El token ya está castigado: si vuelve a aparecer, es un 401 sin más (ni
    // otro evento ni otro cierre de sesiones cada vez que lo repitan).
    const owner = await this.prisma.withTenant(async (tx) => {
      await tx.session.updateMany({
        where: { id: session.id },
        data: { revokedReason: 'refresh_reuse' },
      });
      // Con el email y el negocio: sin ellos no se sabe de quién es ni se avisa.
      return tx.user.findUnique({
        where: { id: session.userId },
        select: { email: true, tenant: { select: { slug: true } } },
      });
    }, tenantId);
    await this.securityEvents.record({
      eventType: 'refresh_token_reuse',
      emailAttempted: owner?.email ?? null,
      tenantSlugAttempted: owner?.tenant.slug ?? null,
      ipAddress: args.ipAddress,
      userAgent: args.userAgent,
      reason,
      rawMetadata: {
        tenantId,
        sessionId: session.id,
        userId: session.userId,
        revokedSessionsCount: revokedCount.count,
      },
    });
  }

  /**
   * Cierra la sesión indicada con todas las de su mismo inicio de sesión (su
   * token de acceso deja de valer al momento). Con `userId`, solo si es suya.
   */
  async revoke(args: {
    tenantId: string;
    sessionId: string;
    userId?: string;
    reason?: RevocationReason;
  }): Promise<void> {
    await this.prisma.withTenant(async (tx) => {
      const target = await tx.session.findFirst({
        where: { id: args.sessionId, ...(args.userId ? { userId: args.userId } : {}) },
        select: { id: true, userId: true, familyId: true },
      });
      if (!target) return;
      await tx.session.updateMany({
        where: { userId: target.userId, revokedAt: null, ...familyWhere(sessionFamily(target)) },
        data: { revokedAt: new Date(), revokedReason: args.reason ?? 'logout' },
      });
    }, args.tenantId);
  }

  /** Sesiones abiertas del usuario (las que aún se pueden renovar). */
  async listActive(tenantId: string, userId: string): Promise<Session[]> {
    return this.prisma.withTenant(
      (tx) =>
        tx.session.findMany({
          where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
          orderBy: { lastUsedAt: 'desc' },
          take: 50,
        }),
      tenantId,
    );
  }

  /** Cierra una sesión del propio usuario; false si no era suya o ya estaba cerrada. */
  async revokeOwn(args: {
    tenantId: string;
    userId: string;
    sessionId: string;
    /** La sesión desde la que se pide: no se cierra al quitar una copia suya. */
    keepSessionId?: string | null;
    keepFamilyId?: string | null;
  }): Promise<boolean> {
    return this.prisma.withTenant(async (tx) => {
      const target = await tx.session.findFirst({
        where: { id: args.sessionId, userId: args.userId, revokedAt: null },
        select: { id: true, familyId: true },
      });
      if (!target) return false;
      const family = sessionFamily(target);
      // Otra fila de la familia propia (dos pestañas renovando a la vez): solo esa.
      const onlyThatRow = family === args.keepFamilyId && target.id !== args.keepSessionId;
      const res = await tx.session.updateMany({
        where: {
          userId: args.userId,
          revokedAt: null,
          ...(onlyThatRow ? { id: target.id } : familyWhere(family)),
        },
        data: { revokedAt: new Date(), revokedReason: 'logout' },
      });
      return res.count > 0;
    }, args.tenantId);
  }

  /** Cierra todas las sesiones del usuario menos la actual. */
  async revokeOthers(args: {
    tenantId: string;
    userId: string;
    /** La de la cookie. */
    keepSessionId: string | null;
    /** La del token de acceso: vale cuando la petición no trae cookie. */
    keepFamilyId?: string | null;
  }): Promise<number> {
    return this.prisma.withTenant(async (tx) => {
      const live = await tx.session.findMany({
        where: { userId: args.userId, revokedAt: null },
        select: { id: true, familyId: true },
      });
      const cookieIsLive = live.some((s) => s.id === args.keepSessionId);
      const ids = live
        .filter((s) =>
          cookieIsLive || !args.keepFamilyId
            ? s.id !== args.keepSessionId
            : sessionFamily(s) !== args.keepFamilyId,
        )
        .map((s) => s.id);
      const revoked = await tx.session.updateMany({
        where: { id: { in: ids }, userId: args.userId, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'logout_all' },
      });
      await disconnectNoticeDevices(tx, args.userId);
      return revoked.count;
    }, args.tenantId);
  }

  async revokeAllForUser(args: {
    tenantId: string;
    userId: string;
    reason?: RevocationReason;
    /** Solo cambian sus permisos: el móvil y Telegram siguen conectados. */
    keepDevices?: boolean;
  }): Promise<number> {
    const now = new Date();
    const result = await this.prisma.withTenant(async (tx) => {
      const revoked = await tx.session.updateMany({
        where: { userId: args.userId, revokedAt: null },
        data: {
          revokedAt: now,
          revokedReason: args.reason ?? 'logout_all',
        },
      });
      // El access token dura 15 minutos y no lleva la sesión: sin esta fecha
      // seguiría valiendo hasta caducar (la comprueba `JwtStrategy`).
      await tx.user.updateMany({ where: { id: args.userId }, data: { tokensValidAfter: now } });
      if (!args.keepDevices) await disconnectNoticeDevices(tx, args.userId);
      return revoked;
    }, args.tenantId);
    return result.count;
  }

  /**
   * Respuesta perdida: el servidor rotó la sesión pero la cookie nueva no llegó
   * al navegador (en el móvil pasa mucho: iOS congela la app instalada a mitad
   * de la petición). La siguiente apertura presenta el token anterior pasados
   * los 30 s de gracia. Si la sesión que se emitió a partir de él NO se ha
   * llegado a usar (sigue sin rotar) y la petición viene del mismo navegador,
   * nadie más tiene ese token: se sustituye por una nueva en vez de cerrar
   * todas las sesiones. Si la heredera ya se usó, es un reuso real (otro tiene
   * el token) y se mantiene la política paranoid.
   */
  private async recoverLostResponse(
    session: Session,
    tenantId: string,
    args: RotateSessionArgs,
  ): Promise<RotateResult | null> {
    if (session.revokedReason !== 'rotated') return null;
    if ((session.userAgent ?? null) !== (args.userAgent ?? null)) return null;
    const { secret, secretHash } = await this.tokens.generateRefreshSecret();
    const replacement = await this.prisma.withTenant(async (tx) => {
      const heirs = await tx.session.findMany({
        where: { rotatedFromId: session.id },
        select: { id: true, revokedAt: true, revokedReason: true },
      });
      if (heirs.length === 0) return null;
      // Alguna heredera ya se renovó o se cerró: el token anterior lo tiene otro.
      if (heirs.some((h) => h.revokedAt !== null && h.revokedReason !== 'lost_response')) {
        return null;
      }
      const live = heirs.filter((h) => h.revokedAt === null).map((h) => h.id);
      // Compare-and-swap: si otra petición acaba de usar una heredera, no se sustituye.
      const claimed = await tx.session.updateMany({
        where: { id: { in: live }, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'lost_response' },
      });
      if (claimed.count !== live.length) return null;
      return tx.session.create({
        data: {
          tenantId,
          userId: session.userId,
          refreshTokenHash: secretHash,
          userAgent: args.userAgent ?? null,
          ipAddress: args.ipAddress ?? null,
          expiresAt: this.computeExpiresAt(session.installedApp || args.installedApp === true),
          installedApp: session.installedApp || args.installedApp === true,
          rotatedFromId: session.id,
          familyId: sessionFamily(session),
          appActiveAt: await this.inheritedActivity(tx, session),
        },
      });
    }, tenantId);
    if (!replacement) return null;
    this.logger.log(
      `Respuesta de refresh perdida en la sesion ${session.id}; sesion sustituida sin revoke-all`,
    );
    return {
      session: replacement,
      refreshToken: this.tokens.formatRefreshToken(tenantId, replacement.id, secret),
      tenantId,
      userId: session.userId,
    };
  }

  /**
   * La última actividad de la app pasa a la sesión nueva: renovar no la pone a
   * cero, o el bloqueo por inactividad no serviría de nada.
   */
  private async inheritedActivity(
    tx: Prisma.TransactionClient,
    session: Session,
  ): Promise<Date | null> {
    const latest = await tx.session.findFirst({
      where: {
        userId: session.userId,
        appActiveAt: { not: null },
        ...familyWhere(sessionFamily(session)),
      },
      orderBy: { appActiveAt: 'desc' },
      select: { appActiveAt: true },
    });
    return latest?.appActiveAt ?? null;
  }

  /** 7 días en el navegador; 90 en la app instalada en el móvil (por defecto). */
  private computeExpiresAt(installedApp = false): Date {
    const ttl = installedApp
      ? this.config.get('JWT_REFRESH_APP_TTL_SECONDS', { infer: true })
      : this.config.get('JWT_REFRESH_TTL_SECONDS', { infer: true });
    return new Date(Date.now() + ttl * 1000);
  }
}
