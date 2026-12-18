import { createHash, timingSafeEqual } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  GATEWAY_VERSION_REGEX,
  gatewayReleaseMessage,
  type GatewayArch,
  type GatewayLatestReleaseDto,
  type GatewayReleaseChannel,
  type GatewayReleaseDto,
  type GatewayReleaseOfferDto,
  type GatewayUpdateChannel,
} from '@storageos/shared';
import { z } from 'zod';

import { PrismaAdminService } from '../../database/prisma-admin.service';
import { FilesService } from '../../files/files.service';

import { verifyGatewaySignature } from './gateway-signature';

import type { Prisma } from '@storageos/database';

/** Tamaño máximo de un binario. */
export const GATEWAY_RELEASE_MAX_BYTES = 64 * 1024 * 1024;
/** Lo que valen las direcciones de subida. */
const UPLOAD_URL_SECONDS = 15 * 60;

const FileSchema = z.object({
  arch: z.enum(['arm64', 'armv7', 'amd64']),
  sha256: z
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{64}$/, 'sha256 no válido')
    .transform((v) => v.toLowerCase()),
  size: z.number().int().min(1).max(GATEWAY_RELEASE_MAX_BYTES),
  signature: z.string().trim().min(40).max(200),
});

/** `POST /gateway-releases` (lo llama la CI del gateway). */
export const CreateGatewayReleaseSchema = z.object({
  version: z.string().trim().regex(GATEWAY_VERSION_REGEX, 'Versión no válida (1.2.3)'),
  notes: z.string().trim().max(4000).optional(),
  files: z
    .array(FileSchema)
    .min(1)
    .max(3)
    .refine((f) => new Set(f.map((x) => x.arch)).size === f.length, 'Arquitectura repetida'),
});
export type CreateGatewayReleaseInput = z.infer<typeof CreateGatewayReleaseSchema>;

type ReleaseWithFiles = Prisma.GatewayReleaseGetPayload<{ include: { files: true } }>;

/** Compara `1.10.0` con `1.9.3`: >0 si a es más nueva. Un sufijo (`-beta`) va antes. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre] = v.split('-', 2) as [string, string | undefined];
    return { nums: core.split('.').map((n) => Number(n) || 0), pre: pre ?? null };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  return x.pre < y.pre ? -1 : 1;
}

/**
 * Versiones del programa del gateway. La CI del gateway las sube firmadas; el super admin
 * las publica para el grupo de pruebas o para todos; cada gateway pregunta en su estado y
 * descarga el binario de su arquitectura.
 */
@Injectable()
export class GatewayReleasesService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly files: FilesService,
    private readonly config: ConfigService,
  ) {}

  /** La CI se identifica con `GATEWAY_RELEASE_TOKEN`. */
  assertReleaseToken(header: string | undefined): void {
    const expected = this.config.get<string>('GATEWAY_RELEASE_TOKEN');
    const given = header?.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const ok =
      !!expected &&
      given.length === expected.length &&
      timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!ok) {
      throw new UnauthorizedException({
        code: 'release_token_invalid',
        message: 'Falta o no vale el token de publicación de versiones',
      });
    }
  }

  private publicKey(): string {
    const key = this.config.get<string>('GATEWAY_RELEASE_PUBLIC_KEY');
    if (!key) {
      throw new BadRequestException({
        code: 'release_key_missing',
        message: 'Falta GATEWAY_RELEASE_PUBLIC_KEY: sin ella no se pueden comprobar las firmas',
      });
    }
    return key;
  }

  private storageKey(version: string, arch: GatewayArch): string {
    return `platform/gateway-releases/${version}/trasteros-gateway-${arch}`;
  }

  /** Paso 1: comprueba las firmas y da las direcciones para subir los binarios. */
  async create(
    input: CreateGatewayReleaseInput,
  ): Promise<{ id: string; uploads: Array<{ arch: GatewayArch; url: string }> }> {
    const key = this.publicKey();
    for (const f of input.files) {
      const ok = verifyGatewaySignature({
        publicKey: key,
        signature: f.signature,
        signingString: gatewayReleaseMessage(input.version, f.arch, f.sha256),
      });
      if (!ok) {
        throw new BadRequestException({
          code: 'invalid_signature',
          message: `La firma del binario ${f.arch} no es válida`,
        });
      }
    }
    const existing = await this.admin.gatewayRelease.findUnique({
      where: { version: input.version },
    });
    if (existing?.uploadedAt) {
      throw new ConflictException({
        code: 'release_exists',
        message: `La versión ${input.version} ya está subida`,
      });
    }
    const release = await this.admin.$transaction(async (tx) => {
      const r = existing
        ? await tx.gatewayRelease.update({
            where: { id: existing.id },
            data: { notes: input.notes ?? null },
          })
        : await tx.gatewayRelease.create({
            data: { version: input.version, notes: input.notes ?? null },
          });
      await tx.gatewayReleaseFile.deleteMany({ where: { releaseId: r.id } });
      await tx.gatewayReleaseFile.createMany({
        data: input.files.map((f) => ({
          releaseId: r.id,
          arch: f.arch,
          storageKey: this.storageKey(input.version, f.arch),
          sha256: f.sha256,
          size: f.size,
          signature: f.signature,
        })),
      });
      return r;
    });
    const uploads = await Promise.all(
      input.files.map(async (f) => ({
        arch: f.arch,
        url: (
          await this.files.getPresignedPutUrl({
            bucket: 'uploads',
            key: this.storageKey(input.version, f.arch),
            contentType: 'application/octet-stream',
            expiresIn: UPLOAD_URL_SECONDS,
          })
        ).uploadUrl,
      })),
    );
    return { id: release.id, uploads };
  }

  /** Paso 3: comprueba que lo subido es lo firmado. */
  async complete(id: string): Promise<GatewayReleaseDto> {
    const release = await this.admin.gatewayRelease.findUnique({
      where: { id },
      include: { files: true },
    });
    if (!release) {
      throw new NotFoundException({ code: 'release_not_found', message: 'Versión no encontrada' });
    }
    if (!release.uploadedAt) {
      for (const f of release.files) {
        const body = await this.files
          .getObject({ bucket: 'uploads', key: f.storageKey })
          .catch(() => null);
        const sha = body ? createHash('sha256').update(body).digest('hex') : null;
        if (!body || body.length !== f.size || sha !== f.sha256) {
          throw new BadRequestException({
            code: 'file_mismatch',
            message: body
              ? `El binario ${f.arch} subido no coincide con el firmado`
              : `Falta subir el binario ${f.arch}`,
          });
        }
      }
      await this.admin.gatewayRelease.update({ where: { id }, data: { uploadedAt: new Date() } });
    }
    return this.detail(id);
  }

  async list(): Promise<GatewayReleaseDto[]> {
    const releases = await this.admin.gatewayRelease.findMany({
      where: { uploadedAt: { not: null } },
      include: { files: true },
    });
    releases.sort((a, b) => compareVersions(b.version, a.version));
    const [installed, gateways] = await Promise.all([
      this.admin.gateway.groupBy({ by: ['version'], _count: { _all: true } }),
      this.admin.gateway.findMany({ select: { failedVersions: true } }),
    ]);
    return releases.map((r) => this.toDto(r, installed, gateways));
  }

  private async detail(id: string): Promise<GatewayReleaseDto> {
    return (await this.list()).find((r) => r.id === id)!;
  }

  private toDto(
    r: ReleaseWithFiles,
    installed: Array<{ version: string | null; _count: { _all: number } }>,
    gateways: Array<{ failedVersions: string[] }>,
  ): GatewayReleaseDto {
    return {
      id: r.id,
      version: r.version,
      notes: r.notes,
      channel: (r.channel as GatewayReleaseChannel | null) ?? null,
      publishedAt: r.publishedAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
      files: r.files
        .map((f) => ({ arch: f.arch as GatewayArch, sha256: f.sha256, size: f.size }))
        .sort((a, b) => a.arch.localeCompare(b.arch)),
      installed: installed.find((i) => i.version === r.version)?._count._all ?? 0,
      failed: gateways.filter((g) => g.failedVersions.includes(r.version)).length,
    };
  }

  /** Publica para pruebas o para todos, o la retira (`null`). */
  async publish(
    id: string,
    channel: GatewayReleaseChannel | null,
    superAdminId: string,
  ): Promise<GatewayReleaseDto> {
    const release = await this.admin.gatewayRelease.findUnique({ where: { id } });
    if (!release?.uploadedAt) {
      throw new NotFoundException({ code: 'release_not_found', message: 'Versión no encontrada' });
    }
    await this.admin.gatewayRelease.update({
      where: { id },
      data: {
        channel,
        publishedAt: channel ? (release.publishedAt ?? new Date()) : null,
        publishedById: channel ? superAdminId : null,
      },
    });
    return this.detail(id);
  }

  /**
   * La versión que le toca a un gateway: la más nueva publicada para su grupo que tenga
   * binario para su arquitectura. No se le ofrece la que ya lleva ni una con la que volvió
   * atrás. Si se retira la versión que lleva, se le ofrece la anterior.
   */
  async offerFor(gw: {
    version: string | null;
    arch: string | null;
    updateChannel: string;
    failedVersions: string[];
  }): Promise<GatewayReleaseOfferDto | null> {
    const channel = gw.updateChannel as GatewayUpdateChannel;
    if (channel === 'paused' || !gw.arch) return null;
    const releases = await this.admin.gatewayRelease.findMany({
      where: {
        uploadedAt: { not: null },
        channel: { in: channel === 'testing' ? ['testing', 'stable'] : ['stable'] },
        files: { some: { arch: gw.arch } },
      },
      include: { files: { where: { arch: gw.arch } } },
    });
    releases.sort((a, b) => compareVersions(b.version, a.version));
    const target = releases[0];
    if (!target || target.version === gw.version || gw.failedVersions.includes(target.version)) {
      return null;
    }
    const file = target.files[0]!;
    return {
      version: target.version,
      sha256: file.sha256,
      size: file.size,
      signature: file.signature,
    };
  }

  /** El binario, para la descarga firmada del gateway. */
  async binary(version: string, arch: string): Promise<Buffer> {
    const file = await this.admin.gatewayReleaseFile.findFirst({
      where: { arch, release: { version, uploadedAt: { not: null }, channel: { not: null } } },
    });
    if (!file) {
      throw new NotFoundException({ code: 'release_not_found', message: 'Versión no encontrada' });
    }
    return this.files.getObject({ bucket: 'uploads', key: file.storageKey });
  }

  /** La última estable, para el script de instalación. */
  async latestStable(arch: string): Promise<GatewayLatestReleaseDto> {
    const offer = await this.offerFor({
      version: null,
      arch,
      updateChannel: 'stable',
      failedVersions: [],
    });
    if (!offer) {
      throw new NotFoundException({
        code: 'release_not_found',
        message: 'No hay ninguna versión publicada para esta arquitectura',
      });
    }
    const url = await this.files.getPresignedGetUrl(
      'uploads',
      this.storageKey(offer.version, arch as GatewayArch),
      15 * 60,
    );
    return { ...offer, url };
  }
}
