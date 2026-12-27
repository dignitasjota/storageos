import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';

import {
  REFRESH_REUSE_GRACE_MAX_FORKS,
  REFRESH_REUSE_GRACE_MS,
  SessionsService,
} from '../sessions.service';
import { TokensService } from '../tokens.service';

import type { Env } from '../../../config/env.schema';
import type { PrismaService } from '../../database/prisma.service';
import type { SecurityEventsService } from '../../security-events/security-events.service';
import type { Session } from '@storageos/database';

const TEST_JWT_SECRET = 'session-unit-test-secret-xxxxxxxxxxxxxxxxxxxxxx';
const REFRESH_TTL = 60;
const TENANT_A = '019e3d20-aaaa-7c2f-bf37-6511065b9fc5';
const TENANT_B = '019e3d20-bbbb-7c2f-bf37-6511065b9fc5';
const USER_ID = '019e3d20-cccc-7c2f-bf37-6511065b9fc5';
const SESSION_ID = '019e3d20-dddd-7c2f-bf37-6511065b9fc5';

function buildConfig() {
  return {
    get: (key: string) => {
      if (key === 'JWT_ACCESS_SECRET') return TEST_JWT_SECRET;
      if (key === 'JWT_ACCESS_TTL_SECONDS') return 60;
      if (key === 'JWT_REFRESH_TTL_SECONDS') return REFRESH_TTL;
      throw new Error(`Unexpected config key: ${key}`);
    },
  } as unknown as ConfigService<Env, true>;
}

interface TxMock {
  user: { updateMany: jest.Mock; findUnique: jest.Mock };
  pushSubscription: { deleteMany: jest.Mock };
  telegramChat: { deleteMany: jest.Mock };
  session: {
    create: jest.Mock;
    findUnique: jest.Mock;
    update: jest.Mock;
    updateMany: jest.Mock;
    count: jest.Mock;
    findMany: jest.Mock;
    findFirst: jest.Mock;
  };
}

function buildPrismaMock(tx: TxMock) {
  return {
    withTenant: jest
      .fn()
      .mockImplementation(async (fn: (tx: TxMock) => unknown, _tenantId: string) => fn(tx)),
  } as unknown as PrismaService;
}

function buildTx(): TxMock {
  return {
    user: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue({ email: 'a@b.es', tenant: { slug: 'demo' } }),
    },
    pushSubscription: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    telegramChat: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    session: {
      create: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      count: jest.fn().mockResolvedValue(1),
      // Sesiones emitidas a partir de la presentada (ninguna por defecto).
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
  };
}

function buildSession(overrides: Partial<Session> = {}): Session {
  const now = new Date();
  return {
    id: SESSION_ID,
    tenantId: TENANT_A,
    userId: USER_ID,
    refreshTokenHash: 'placeholder-hash',
    userAgent: null,
    ipAddress: null,
    expiresAt: new Date(now.getTime() + REFRESH_TTL * 1000),
    lastUsedAt: now,
    revokedAt: null,
    revokedReason: null,
    rotatedFromId: null,
    familyId: null,
    appActiveAt: null,
    installedApp: false,
    createdAt: now,
    ...overrides,
  };
}

describe('SessionsService', () => {
  let tokens: TokensService;
  let tx: TxMock;
  let prisma: PrismaService;
  let securityEvents: SecurityEventsService;
  let svc: SessionsService;

  beforeEach(() => {
    tokens = new TokensService(new JwtService({}), buildConfig());
    tx = buildTx();
    prisma = buildPrismaMock(tx);
    securityEvents = {
      record: jest.fn().mockResolvedValue(undefined),
    } as unknown as SecurityEventsService;
    svc = new SessionsService(prisma, tokens, buildConfig(), securityEvents);
  });

  describe('createForLogin', () => {
    it('crea una sesion y devuelve el refresh con formato tenantId.sessionId.secret', async () => {
      tx.session.create.mockImplementation(async ({ data }) =>
        buildSession({
          tenantId: data.tenantId,
          userId: data.userId,
          refreshTokenHash: data.refreshTokenHash,
        }),
      );

      const result = await svc.createForLogin({
        tenantId: TENANT_A,
        userId: USER_ID,
        userAgent: 'jest',
        ipAddress: '127.0.0.1',
      });

      expect(tx.session.create).toHaveBeenCalledTimes(1);
      const createArgs = tx.session.create.mock.calls[0][0].data;
      expect(createArgs.tenantId).toBe(TENANT_A);
      expect(createArgs.userId).toBe(USER_ID);
      expect(createArgs.userAgent).toBe('jest');
      expect(createArgs.ipAddress).toBe('127.0.0.1');
      expect(typeof createArgs.refreshTokenHash).toBe('string');
      expect(createArgs.refreshTokenHash.startsWith('$argon2id$')).toBe(true);

      const parts = result.refreshToken.split('.');
      expect(parts).toHaveLength(3);
      expect(parts[0]).toBe(TENANT_A);
      expect(parts[1]).toBe(SESSION_ID);
      expect(parts[2]?.length).toBeGreaterThan(40);
    });
  });

  describe('rotate', () => {
    it('rota correctamente: la revocación CAS (updateMany where revokedAt:null) gana y crea otra con rotatedFromId', async () => {
      const { secret, secretHash } = await tokens.generateRefreshSecret();
      const session = buildSession({ refreshTokenHash: secretHash });
      tx.session.findUnique.mockResolvedValue(session);
      tx.session.updateMany.mockResolvedValue({ count: 1 });
      tx.session.create.mockImplementation(async ({ data }) =>
        buildSession({
          id: '019e3d20-eeee-7c2f-bf37-6511065b9fc5',
          refreshTokenHash: data.refreshTokenHash,
          rotatedFromId: data.rotatedFromId ?? null,
        }),
      );

      const refreshToken = tokens.formatRefreshToken(TENANT_A, SESSION_ID, secret);
      const result = await svc.rotate({ refreshToken });

      expect(tx.session.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: SESSION_ID, revokedAt: null },
          data: expect.objectContaining({ revokedReason: 'rotated' }),
        }),
      );
      expect(tx.session.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            rotatedFromId: SESSION_ID,
            userId: USER_ID,
            familyId: SESSION_ID,
          }),
        }),
      );
      expect(result.userId).toBe(USER_ID);
      expect(result.tenantId).toBe(TENANT_A);
      expect(result.refreshToken.split('.')).toHaveLength(3);
    });

    it('condición de carrera: si el CAS pierde (count:0) y la relectura muestra un cierre a mano, 401 sin crear otra sesión ni cerrar las demás', async () => {
      const { secret, secretHash } = await tokens.generateRefreshSecret();
      // La lectura ve la sesión TODAVÍA activa (revokedAt: null) — simula la
      // ventana de la carrera: se cerró desde otro dispositivo justo antes.
      const session = buildSession({ refreshTokenHash: secretHash });
      tx.session.findUnique.mockResolvedValueOnce(session).mockResolvedValueOnce(
        buildSession({
          refreshTokenHash: secretHash,
          revokedAt: new Date(),
          revokedReason: 'logout',
        }),
      );
      tx.session.updateMany.mockResolvedValueOnce({ count: 0 });

      const refreshToken = tokens.formatRefreshToken(TENANT_A, SESSION_ID, secret);
      await expect(svc.rotate({ refreshToken })).rejects.toBeInstanceOf(UnauthorizedException);

      expect(tx.session.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.session.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: SESSION_ID, revokedAt: null },
          data: expect.objectContaining({ revokedReason: 'rotated' }),
        }),
      );
      // Nunca se crea una segunda sesión a partir del mismo uso del token.
      expect(tx.session.create).not.toHaveBeenCalled();
      expect(securityEvents.record).not.toHaveBeenCalled();
    });

    it('una sesión cerrada desde otro dispositivo o al cambiar la contraseña da 401 sin cerrar las demás', async () => {
      const { secret, secretHash } = await tokens.generateRefreshSecret();
      for (const reason of ['logout', 'logout_all', 'refresh_reuse']) {
        tx.session.findUnique.mockResolvedValueOnce(
          buildSession({
            refreshTokenHash: secretHash,
            revokedAt: new Date(Date.now() - 3_600_000),
            revokedReason: reason,
          }),
        );
        const refreshToken = tokens.formatRefreshToken(TENANT_A, SESSION_ID, secret);
        await expect(svc.rotate({ refreshToken })).rejects.toBeInstanceOf(UnauthorizedException);
      }
      expect(tx.session.updateMany).not.toHaveBeenCalled();
      expect(securityEvents.record).not.toHaveBeenCalled();
    });

    it('rechaza un refresh con secret incorrecto sin revocar nada', async () => {
      const { secretHash } = await tokens.generateRefreshSecret();
      const session = buildSession({ refreshTokenHash: secretHash });
      tx.session.findUnique.mockResolvedValue(session);

      const refreshToken = tokens.formatRefreshToken(TENANT_A, SESSION_ID, 'wrong-secret');
      await expect(svc.rotate({ refreshToken })).rejects.toBeInstanceOf(UnauthorizedException);
      expect(tx.session.updateMany).not.toHaveBeenCalled();
      expect(tx.session.update).not.toHaveBeenCalled();
      expect(tx.session.create).not.toHaveBeenCalled();
    });

    it('revoca TODAS las sesiones del user si el refresh es de una sesion ya revocada (paranoid)', async () => {
      const { secret, secretHash } = await tokens.generateRefreshSecret();
      const session = buildSession({
        refreshTokenHash: secretHash,
        // Rotada hace más que el margen de gracia → reuso real.
        revokedAt: new Date(Date.now() - REFRESH_REUSE_GRACE_MS - 5_000),
        revokedReason: 'rotated',
      });
      tx.session.findUnique.mockResolvedValue(session);
      tx.session.updateMany.mockResolvedValueOnce({ count: 3 });

      const refreshToken = tokens.formatRefreshToken(TENANT_A, SESSION_ID, secret);
      await expect(svc.rotate({ refreshToken })).rejects.toBeInstanceOf(UnauthorizedException);
      expect(tx.session.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: USER_ID, revokedAt: null },
          data: expect.objectContaining({ revokedReason: 'refresh_reuse' }),
        }),
      );
      expect(tx.session.create).not.toHaveBeenCalled();
    });

    it('respuesta perdida: la heredera no se usó y es el mismo navegador → se sustituye sin revoke-all', async () => {
      const { secret, secretHash } = await tokens.generateRefreshSecret();
      const session = buildSession({
        refreshTokenHash: secretHash,
        revokedAt: new Date(Date.now() - REFRESH_REUSE_GRACE_MS - 3_600_000),
        revokedReason: 'rotated',
        userAgent: 'Mobile Safari',
      });
      tx.session.findUnique.mockResolvedValue(session);
      tx.session.findMany.mockResolvedValue([{ id: 'heir', revokedAt: null, revokedReason: null }]);
      tx.session.updateMany.mockResolvedValueOnce({ count: 1 });
      tx.session.create.mockResolvedValue(buildSession({ id: 'replacement' }));

      const refreshToken = tokens.formatRefreshToken(TENANT_A, SESSION_ID, secret);
      const result = await svc.rotate({ refreshToken, userAgent: 'Mobile Safari' });
      expect(result.session.id).toBe('replacement');
      expect(tx.session.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: { in: ['heir'] }, revokedAt: null },
          data: expect.objectContaining({ revokedReason: 'lost_response' }),
        }),
      );
    });

    describe('margen de gracia (carreras benignas del navegador)', () => {
      async function rotatedSession(overrides: Partial<Session> = {}) {
        const { secret, secretHash } = await tokens.generateRefreshSecret();
        const session = buildSession({
          refreshTokenHash: secretHash,
          revokedAt: new Date(Date.now() - 2_000),
          revokedReason: 'rotated',
          userAgent: 'Mozilla/5.0 test',
          ...overrides,
        });
        tx.session.findUnique.mockResolvedValue(session);
        return tokens.formatRefreshToken(TENANT_A, SESSION_ID, secret);
      }

      it('token rotado hace 2 s desde el mismo navegador → sesión hermana, sin revoke-all', async () => {
        const refreshToken = await rotatedSession();
        tx.session.create.mockImplementation(async ({ data }) =>
          buildSession({ ...data, id: 'fork-id' }),
        );

        const result = await svc.rotate({ refreshToken, userAgent: 'Mozilla/5.0 test' });

        expect(result.session.id).toBe('fork-id');
        expect(tx.session.create).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ rotatedFromId: SESSION_ID }) }),
        );
        expect(tx.session.updateMany).not.toHaveBeenCalled();
        expect(securityEvents.record).not.toHaveBeenCalled();
      });

      it('mismo token pero OTRO navegador (user-agent distinto) → reuso real, revoke-all', async () => {
        const refreshToken = await rotatedSession();
        tx.session.updateMany.mockResolvedValue({ count: 2 });

        await expect(svc.rotate({ refreshToken, userAgent: 'curl/8.0' })).rejects.toBeInstanceOf(
          UnauthorizedException,
        );
        expect(tx.session.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ revokedReason: 'refresh_reuse' }),
          }),
        );
        expect(tx.session.create).not.toHaveBeenCalled();
      });

      it('sesión cerrada por logout (no rotada) → revoke-all aunque sea reciente', async () => {
        const refreshToken = await rotatedSession({ revokedReason: 'logout' });
        tx.session.updateMany.mockResolvedValue({ count: 1 });

        await expect(
          svc.rotate({ refreshToken, userAgent: 'Mozilla/5.0 test' }),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        expect(tx.session.create).not.toHaveBeenCalled();
      });

      it('tope de hermanas agotado → 401 SIN revocar el resto de sesiones', async () => {
        const refreshToken = await rotatedSession();
        tx.session.count.mockResolvedValue(1 + REFRESH_REUSE_GRACE_MAX_FORKS);

        await expect(
          svc.rotate({ refreshToken, userAgent: 'Mozilla/5.0 test' }),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        expect(tx.session.create).not.toHaveBeenCalled();
        expect(tx.session.updateMany).not.toHaveBeenCalled();
      });
    });

    it('una sesión caducada sin rotar da 401 sin cerrar las demás', async () => {
      const { secret, secretHash } = await tokens.generateRefreshSecret();
      const session = buildSession({
        refreshTokenHash: secretHash,
        expiresAt: new Date(Date.now() - 60_000),
      });
      tx.session.findUnique.mockResolvedValue(session);

      const refreshToken = tokens.formatRefreshToken(TENANT_A, SESSION_ID, secret);
      await expect(svc.rotate({ refreshToken })).rejects.toBeInstanceOf(UnauthorizedException);
      expect(tx.session.updateMany).not.toHaveBeenCalled();
    });

    it('revoca TODAS si reaparece un token caducado que ya había rotado', async () => {
      const { secret, secretHash } = await tokens.generateRefreshSecret();
      const session = buildSession({
        refreshTokenHash: secretHash,
        expiresAt: new Date(Date.now() - 60_000),
        revokedAt: new Date(Date.now() - 120_000),
        revokedReason: 'rotated',
      });
      tx.session.findUnique.mockResolvedValue(session);
      tx.session.updateMany.mockResolvedValue({ count: 2 });

      const refreshToken = tokens.formatRefreshToken(TENANT_A, SESSION_ID, secret);
      await expect(svc.rotate({ refreshToken })).rejects.toBeInstanceOf(UnauthorizedException);
      expect(tx.session.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ revokedReason: 'refresh_reuse' }),
        }),
      );
    });

    it('rechaza si la sesion existe pero pertenece a otro tenant', async () => {
      const { secret, secretHash } = await tokens.generateRefreshSecret();
      const session = buildSession({ refreshTokenHash: secretHash, tenantId: TENANT_B });
      tx.session.findUnique.mockResolvedValue(session);

      const refreshToken = tokens.formatRefreshToken(TENANT_A, SESSION_ID, secret);
      await expect(svc.rotate({ refreshToken })).rejects.toBeInstanceOf(UnauthorizedException);
      expect(tx.session.update).not.toHaveBeenCalled();
    });

    it('rechaza si el formato del refresh es invalido', async () => {
      await expect(svc.rotate({ refreshToken: 'no-dots' })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(tx.session.findUnique).not.toHaveBeenCalled();
    });

    it('rechaza si la sesion no existe', async () => {
      tx.session.findUnique.mockResolvedValue(null);
      const refreshToken = tokens.formatRefreshToken(TENANT_A, SESSION_ID, 'doesnt-matter');
      await expect(svc.rotate({ refreshToken })).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('revoke', () => {
    it('cierra las filas vivas de la familia de la sesion', async () => {
      tx.session.findFirst.mockResolvedValue({ id: SESSION_ID, userId: USER_ID, familyId: 'root' });
      tx.session.updateMany.mockResolvedValue({ count: 1 });
      await svc.revoke({ tenantId: TENANT_A, sessionId: SESSION_ID });
      expect(tx.session.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            userId: USER_ID,
            revokedAt: null,
            OR: [{ familyId: 'root' }, { id: 'root', familyId: null }],
          },
          data: expect.objectContaining({ revokedReason: 'logout' }),
        }),
      );
    });

    it('no cierra nada si la sesion no es del usuario indicado', async () => {
      await svc.revoke({ tenantId: TENANT_A, sessionId: SESSION_ID, userId: USER_ID });
      expect(tx.session.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: SESSION_ID, userId: USER_ID } }),
      );
      expect(tx.session.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('revokeAllForUser', () => {
    it('desconecta el móvil y Telegram, salvo que solo cambien sus permisos', async () => {
      tx.session.updateMany.mockResolvedValue({ count: 1 });
      await svc.revokeAllForUser({ tenantId: TENANT_A, userId: USER_ID, keepDevices: true });
      expect(tx.pushSubscription.deleteMany).not.toHaveBeenCalled();
      expect(tx.telegramChat.deleteMany).not.toHaveBeenCalled();

      await svc.revokeAllForUser({ tenantId: TENANT_A, userId: USER_ID });
      expect(tx.pushSubscription.deleteMany).toHaveBeenCalledWith({ where: { userId: USER_ID } });
      expect(tx.telegramChat.deleteMany).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    });

    it('devuelve el numero de sesiones revocadas', async () => {
      tx.session.updateMany.mockResolvedValue({ count: 4 });
      const count = await svc.revokeAllForUser({ tenantId: TENANT_A, userId: USER_ID });
      expect(count).toBe(4);
      // Los access tokens ya emitidos dejan de valer.
      expect(tx.user.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: USER_ID } }),
      );
      expect(tx.session.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: USER_ID, revokedAt: null },
          data: expect.objectContaining({ revokedReason: 'logout_all' }),
        }),
      );
    });
  });
});
