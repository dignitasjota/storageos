import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import {
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutBucketPolicyCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import {
  contentDispositionAttachment,
  repairedContentType,
  servedContentType,
  UPLOAD_CONTENT_TYPES,
} from './content-types';

import type { Env } from '../../config/env.schema';

/**
 * Firmas de "magic bytes" de los tipos MIME que aceptan las subidas
 * presignadas de este proyecto. La URL firmada fija la cabecera
 * `Content-Type`, pero no los bytes: `assertObjectMimeType` comprueba los
 * REALES tras la subida, antes de que el "register" correspondiente persista la
 * key en BD.
 */
function isZip(b: Buffer): boolean {
  return b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
}

const MAGIC_BYTE_CHECKS: Record<string, (buf: Buffer) => boolean> = {
  'image/jpeg': (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) =>
    b.length >= 8 &&
    b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/webp': (b) =>
    b.length >= 12 &&
    b.subarray(0, 4).toString('ascii') === 'RIFF' &&
    b.subarray(8, 12).toString('ascii') === 'WEBP',
  'application/pdf': (b) => b.length >= 4 && b.subarray(0, 4).toString('ascii') === '%PDF',
  'image/x-icon': (b) => b.length >= 4 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0,
  // Documentos de Office (pptx, docx, xlsx): son un ZIP.
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': isZip,
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': isZip,
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': isZip,
};

interface PresignArgs {
  bucket: 'plans' | 'uploads' | 'invoices' | 'reports' | 'public';
  key: string;
  contentType: string;
  /** TTL del uploadUrl en segundos. */
  expiresIn?: number;
  /**
   * `false` si quien sube es un programa que puede no mandar la cabecera. El
   * fichero se sirve igualmente con el tipo que diga su key.
   */
  signContentType?: boolean;
}

/**
 * Cliente S3 compatible apuntando a MinIO. Genera URLs firmadas PUT para
 * que el frontend suba archivos directamente al storage sin pasar por la
 * API (ahorra ancho de banda + memoria del backend).
 *
 * Las claves se forman como `<tenantId>/<facilityId>/<floorId>-<uuid>.<ext>`
 * — incluyen el tenant para defensa en profundidad: incluso si alguien
 * acertara una key de otro tenant, las URLs firmadas son distintas.
 */
/** Tamaño máximo de un fichero subido por URL presignada (se valida al registrarlo). */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

@Injectable()
export class FilesService implements OnModuleInit {
  private readonly logger = new Logger(FilesService.name);
  private readonly s3: S3Client;
  /**
   * Cliente SOLO para firmar URLs que usará el navegador. La firma incluye el
   * host: firmar con el endpoint interno (`minio:9000` en Docker) da URLs que el
   * navegador no alcanza (y la CSP bloquea por ser `http:`). Por eso se firma con
   * la URL pública de MinIO (`MINIO_PUBLIC_URL`, servida por el proxy, que
   * reenvía el `Host` original). En local ambas URLs coinciden.
   */
  private readonly presigner: S3Client;
  private readonly publicUrl: string;
  private readonly bucketMap: Record<PresignArgs['bucket'], string>;
  private readonly uploadMethod: 'post' | 'put';

  constructor(config: ConfigService<Env, true>) {
    const endpoint = `${config.get('MINIO_USE_SSL', { infer: true }) ? 'https' : 'http'}://${config.get('MINIO_ENDPOINT', { infer: true })}:${config.get('MINIO_PORT', { infer: true })}`;
    this.s3 = new S3Client({
      region: 'us-east-1', // MinIO ignora region pero el SDK la exige.
      endpoint,
      credentials: {
        accessKeyId: config.get('MINIO_ACCESS_KEY', { infer: true }),
        secretAccessKey: config.get('MINIO_SECRET_KEY', { infer: true }),
      },
      forcePathStyle: true, // MinIO requiere path-style (no virtual-hosted).
    });
    this.publicUrl = config.get('MINIO_PUBLIC_URL', { infer: true }).replace(/\/+$/, '');
    this.presigner = new S3Client({
      region: 'us-east-1',
      endpoint: this.publicUrl,
      credentials: {
        accessKeyId: config.get('MINIO_ACCESS_KEY', { infer: true }),
        secretAccessKey: config.get('MINIO_SECRET_KEY', { infer: true }),
      },
      forcePathStyle: true,
    });
    this.uploadMethod = config.get('UPLOAD_METHOD', { infer: true }) === 'put' ? 'put' : 'post';
    this.bucketMap = {
      uploads: config.get('MINIO_BUCKET_UPLOADS', { infer: true }),
      invoices: config.get('MINIO_BUCKET_INVOICES', { infer: true }),
      plans: config.get('MINIO_BUCKET_PLANS', { infer: true }),
      reports: config.get('MINIO_BUCKET_REPORTS', { infer: true }),
      public: config.get('MINIO_BUCKET_PUBLIC', { infer: true }),
    };
  }

  /**
   * Espacio que ocupa cada tenant: recorre todos los objetos de cada bucket y los
   * agrupa por el primer segmento de la clave (`<tenantId>/…`). Las claves que no
   * empiezan por un UUID se ignoran.
   */
  async usageByTenant(): Promise<
    Map<string, { bytes: number; objects: number; byBucket: Record<string, number> }>
  > {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const result = new Map<
      string,
      { bytes: number; objects: number; byBucket: Record<string, number> }
    >();
    for (const [name, bucket] of Object.entries(this.bucketMap)) {
      let token: string | undefined;
      do {
        const page = await this.s3.send(
          new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token, MaxKeys: 1000 }),
        );
        for (const obj of page.Contents ?? []) {
          const tenantId = obj.Key?.split('/')[0] ?? '';
          if (!uuid.test(tenantId)) continue;
          const size = obj.Size ?? 0;
          const entry = result.get(tenantId) ?? { bytes: 0, objects: 0, byBucket: {} };
          entry.bytes += size;
          entry.objects += 1;
          entry.byBucket[name] = (entry.byBucket[name] ?? 0) + size;
          result.set(tenantId, entry);
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
    }
    return result;
  }

  async onModuleInit(): Promise<void> {
    // Asegura que los buckets existen al arrancar (idempotente). Antes lo hacía
    // además un sidecar `createbuckets` con la imagen `minio/mc`, retirado
    // cuando MinIO dejó de publicar sus imágenes (Docker Hub/quay.io).
    for (const bucket of Object.values(this.bucketMap)) {
      try {
        await this.s3.send(new HeadBucketCommand({ Bucket: bucket }));
      } catch {
        try {
          await this.s3.send(new CreateBucketCommand({ Bucket: bucket }));
          this.logger.log(`Bucket ${bucket} creado`);
        } catch (err) {
          this.logger.warn(`No se pudo crear bucket ${bucket}: ${(err as Error).message}`);
        }
      }
    }
    await this.ensurePublicReadPolicy();
  }

  /**
   * El bucket `public` (fotos de local, portada del blog…) debe ser de lectura
   * anónima: sus URLs se sirven sin firmar en la web pública. Solo GetObject
   * (no ListBucket: nadie puede listar el contenido), equivalente a
   * `mc anonymous set download`. Se reaplica en cada arranque (idempotente);
   * el resto de buckets siguen privados.
   */
  private async ensurePublicReadPolicy(): Promise<void> {
    const bucket = this.bucketMap.public;
    const policy = {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { AWS: ['*'] },
          Action: ['s3:GetObject'],
          Resource: [`arn:aws:s3:::${bucket}/*`],
        },
      ],
    };
    try {
      await this.s3.send(
        new PutBucketPolicyCommand({ Bucket: bucket, Policy: JSON.stringify(policy) }),
      );
    } catch (err) {
      this.logger.warn(
        `No se pudo aplicar la política pública a ${bucket}: ${(err as Error).message}`,
      );
    }
  }

  /** Comprobación de salud de MinIO/S3 (HeadBucket del bucket de uploads). */
  async ping(): Promise<void> {
    await this.s3.send(new HeadBucketCommand({ Bucket: this.bucketMap.uploads }));
  }

  /**
   * URL firmada PUT, sin tope de tamaño: solo para programas propios (la
   * publicación del gateway). Lo que sube el navegador va por
   * `getPresignedUpload`.
   */
  async getPresignedPutUrl(args: PresignArgs): Promise<{ uploadUrl: string; expiresIn: number }> {
    const expiresIn = args.expiresIn ?? 300;
    this.assertUploadType(args.contentType);
    const cmd = new PutObjectCommand({
      Bucket: this.bucketMap[args.bucket],
      Key: args.key,
      ContentType: args.contentType,
    });
    // Sin firmar `content-type`, quien tiene la URL guardaría el fichero con el
    // tipo que quisiera (también `text/html`, y en el bucket público).
    const uploadUrl = await getSignedUrl(this.presigner, cmd, {
      expiresIn,
      ...(args.signContentType === false ? {} : { signableHeaders: new Set(['content-type']) }),
    });
    return { uploadUrl, expiresIn };
  }

  /**
   * Subida desde el navegador con tope real de tamaño: formulario firmado
   * (POST) que el almacén rechaza si el fichero pasa de `maxBytes` o cambia de
   * tipo. Con `UPLOAD_METHOD=put` (vuelta atrás) devuelve la URL PUT de antes,
   * sin tope, y `formFields` a null.
   */
  async getPresignedUpload(
    args: Pick<PresignArgs, 'bucket' | 'key' | 'contentType' | 'expiresIn'> & {
      maxBytes?: number;
    },
  ): Promise<{
    uploadUrl: string;
    expiresIn: number;
    requiredHeaders: Record<string, string>;
    formFields: Record<string, string> | null;
  }> {
    const requiredHeaders = { 'Content-Type': args.contentType };
    if (this.uploadMethod === 'put') {
      return { ...(await this.getPresignedPutUrl(args)), requiredHeaders, formFields: null };
    }
    this.assertUploadType(args.contentType);
    const expiresIn = args.expiresIn ?? 300;
    const { url, fields } = await createPresignedPost(this.presigner, {
      Bucket: this.bucketMap[args.bucket],
      Key: args.key,
      Expires: expiresIn,
      Fields: { ...requiredHeaders },
      Conditions: [
        ['content-length-range', 0, args.maxBytes ?? MAX_UPLOAD_BYTES],
        ['eq', '$Content-Type', args.contentType],
      ],
    });
    return { uploadUrl: url, expiresIn, requiredHeaders, formFields: fields };
  }

  private assertUploadType(contentType: string): void {
    if (UPLOAD_CONTENT_TYPES.has(contentType)) return;
    throw new BadRequestException({
      code: 'invalid_file_type',
      message: 'Ese tipo de fichero no está admitido',
    });
  }

  /** Devuelve la URL publica (no firmada) para servir el objeto. */
  buildPublicUrl(bucket: PresignArgs['bucket'], key: string): string {
    const bucketName = this.bucketMap[bucket];
    return `${this.publicUrl}/${bucketName}/${key}`;
  }

  /**
   * Dada una URL construida con `buildPublicUrl` sobre un bucket PRIVADO (p. ej.
   * el `signed_pdf_url` del contrato), devuelve una URL firmada GET temporal
   * para descargarla. `null` si la URL no corresponde a ese bucket.
   */
  async presignFromPublicUrl(
    bucket: PresignArgs['bucket'],
    publicUrl: string,
    expiresIn = 300,
  ): Promise<string | null> {
    const key = this.keyFromPublicUrl(bucket, publicUrl);
    return key ? this.getPresignedGetUrl(bucket, key, expiresIn) : null;
  }

  /** Key de un objeto a partir de la URL construida con `buildPublicUrl` (null si no es de ese bucket). */
  keyFromPublicUrl(bucket: PresignArgs['bucket'], publicUrl: string): string | null {
    const prefix = `${this.publicUrl}/${this.bucketMap[bucket]}/`;
    return publicUrl.startsWith(prefix) ? publicUrl.slice(prefix.length) : null;
  }

  /**
   * Borra todos los objetos de un bucket que empiezan por `prefix` (salvo los
   * que excluya `keep`). Devuelve cuántos borró.
   */
  async deleteByPrefix(
    bucket: PresignArgs['bucket'],
    prefix: string,
    keep: (key: string) => boolean = () => false,
  ): Promise<number> {
    let token: string | undefined;
    let deleted = 0;
    do {
      const page = await this.s3.send(
        new ListObjectsV2Command({
          Bucket: this.bucketMap[bucket],
          Prefix: prefix,
          ContinuationToken: token,
          MaxKeys: 1000,
        }),
      );
      for (const obj of page.Contents ?? []) {
        if (!obj.Key || keep(obj.Key)) continue;
        await this.deleteObjectQuietly(bucket, obj.Key);
        deleted += 1;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return deleted;
  }

  /** Cuántos objetos y bytes hay bajo un prefijo (sin los que `skip` descarta). */
  async sizeByPrefix(
    bucket: PresignArgs['bucket'],
    prefix: string,
    skip: (key: string) => boolean = () => false,
  ): Promise<{ objects: number; bytes: number }> {
    let token: string | undefined;
    let objects = 0;
    let bytes = 0;
    do {
      const page = await this.s3.send(
        new ListObjectsV2Command({
          Bucket: this.bucketMap[bucket],
          Prefix: prefix,
          ContinuationToken: token,
          MaxKeys: 1000,
        }),
      );
      for (const obj of page.Contents ?? []) {
        if (!obj.Key || skip(obj.Key)) continue;
        objects += 1;
        bytes += obj.Size ?? 0;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return { objects, bytes };
  }

  /**
   * Borra los objetos de un bucket modificados antes de `before` cuya key pasa
   * el filtro (p. ej. las exportaciones de datos ya caducadas). Devuelve cuántos.
   */
  async deleteOlderThan(
    bucket: PresignArgs['bucket'],
    before: Date,
    keyFilter: (key: string) => boolean,
  ): Promise<number> {
    let token: string | undefined;
    let deleted = 0;
    do {
      const page = await this.s3.send(
        new ListObjectsV2Command({
          Bucket: this.bucketMap[bucket],
          ContinuationToken: token,
          MaxKeys: 1000,
        }),
      );
      for (const obj of page.Contents ?? []) {
        if (!obj.Key || !obj.LastModified || obj.LastModified >= before) continue;
        if (!keyFilter(obj.Key)) continue;
        await this.deleteObjectQuietly(bucket, obj.Key);
        deleted += 1;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return deleted;
  }

  /**
   * URL firmada GET para servir un objeto de un bucket PRIVADO (evidencia:
   * fotos de check-out, documentos…). TTL corto; el cliente la usa en un <img>.
   * El tipo lo fija la extensión de la key, no lo que haya guardado el objeto:
   * imágenes, PDF, audio y vídeo se ven en el navegador y el resto se descarga.
   */
  async getPresignedGetUrl(
    bucket: PresignArgs['bucket'],
    key: string,
    expiresIn = 300,
    /** Si se indica, se descarga con ese nombre (no se abre en el navegador). */
    downloadFilename?: string,
    /** Fecha de firma fija: la misma URL durante un rato (el navegador reusa la imagen). */
    signingDate?: Date,
  ): Promise<string> {
    const served = servedContentType(key);
    const cmd = new GetObjectCommand({
      Bucket: this.bucketMap[bucket],
      Key: key,
      ...(downloadFilename
        ? {
            ResponseContentDisposition: contentDispositionAttachment(downloadFilename),
            ResponseContentType: 'application/octet-stream',
          }
        : {
            ResponseContentType: served.contentType,
            ...(served.inline
              ? {}
              : {
                  ResponseContentDisposition: contentDispositionAttachment(
                    key.slice(key.lastIndexOf('/') + 1),
                  ),
                }),
          }),
    });
    return getSignedUrl(this.presigner, cmd, {
      expiresIn,
      ...(signingDate ? { signingDate } : {}),
    });
  }

  /** Genera una key para una foto de inspección de contrato (check-in/check-out). */
  buildInspectionPhotoKey(
    tenantId: string,
    contractId: string,
    kind: string,
    mimeType: string,
  ): string {
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/jpeg' ? 'jpg' : 'webp';
    return `${tenantId}/contracts/${contractId}/${kind}/${randomUUID()}.${ext}`;
  }

  /**
   * Sube bytes al bucket desde el servidor (p. ej. el snapshot de un evento de
   * cámara recibido por la ingesta). Devuelve la key almacenada.
   */
  async putObject(args: {
    bucket: PresignArgs['bucket'];
    key: string;
    body: Buffer;
    contentType: string;
  }): Promise<string> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucketMap[args.bucket],
        Key: args.key,
        Body: args.body,
        ContentType: args.contentType,
      }),
    );
    return args.key;
  }

  /** Descarga un objeto a memoria (bytes). Para procesar server-side. */
  async getObject(args: { bucket: PresignArgs['bucket']; key: string }): Promise<Buffer> {
    const res = await this.s3.send(
      new GetObjectCommand({ Bucket: this.bucketMap[args.bucket], Key: args.key }),
    );
    const bytes = await res.Body!.transformToByteArray();
    return Buffer.from(bytes);
  }

  /** El objeto en flujo, sin cargarlo entero en memoria (binarios grandes). */
  async getObjectStream(args: {
    bucket: PresignArgs['bucket'];
    key: string;
  }): Promise<{ stream: Readable; size: number | null }> {
    const res = await this.s3.send(
      new GetObjectCommand({ Bucket: this.bucketMap[args.bucket], Key: args.key }),
    );
    const body = res.Body;
    if (!body) throw new Error(`objeto vacío: ${args.key}`);
    const stream =
      body instanceof Readable ? body : Readable.from(body as AsyncIterable<Uint8Array>);
    return { stream, size: res.ContentLength ?? null };
  }

  /** Copia un objeto dentro del mismo bucket (p. ej. a su sitio definitivo). */
  async copyObject(bucket: PresignArgs['bucket'], from: string, to: string): Promise<void> {
    const name = this.bucketMap[bucket];
    await this.s3.send(
      new CopyObjectCommand({
        Bucket: name,
        Key: to,
        CopySource: `${name}/${from.split('/').map(encodeURIComponent).join('/')}`,
      }),
    );
  }

  /** Bytes que ocupa el objeto, o `null` si no existe. */
  async objectSize(bucket: PresignArgs['bucket'], key: string): Promise<number | null> {
    try {
      const head = await this.s3.send(
        new HeadObjectCommand({ Bucket: this.bucketMap[bucket], Key: key }),
      );
      return head.ContentLength ?? 0;
    } catch (err) {
      const name = (err as { name?: string })?.name;
      if (name === 'NotFound' || name === 'NoSuchKey') return null;
      throw err;
    }
  }

  /** Copia un objeto a otro bucket, sin tocar el original. */
  async copyToBucket(args: {
    from: PresignArgs['bucket'];
    key: string;
    to: PresignArgs['bucket'];
    target: string;
  }): Promise<void> {
    await this.s3.send(
      new CopyObjectCommand({
        Bucket: this.bucketMap[args.to],
        Key: args.target,
        CopySource: `${this.bucketMap[args.from]}/${args.key.split('/').map(encodeURIComponent).join('/')}`,
      }),
    );
  }

  /**
   * Comprueba que el objeto YA SUBIDO (vía URL presignada) tiene bytes reales
   * de alguno de los `allowedMimeTypes` — defensa contra un `Content-Type`
   * declarado falso al pedir la URL (ver comentario de `MAGIC_BYTE_CHECKS`).
   * Se llama en cada endpoint "register" (el que persiste la key en BD),
   * DESPUÉS de la comprobación de prefijo y ANTES de guardar nada — así un
   * upload con contenido falseado nunca llega a activarse en la app, aunque
   * exista un instante como objeto huérfano en el bucket. Descarga solo los
   * primeros bytes (suficientes para cualquier firma soportada), no el
   * fichero completo. Lanza 400 `invalid_file_content` si no coincide con
   * ninguno.
   *
   * Si el objeto directamente NO EXISTE en el bucket (nunca se llegó a subir
   * nada a esa key — p. ej. el cliente pidió la URL pero abandonó antes de
   * subir), no es el escenario que esto defiende (no hay contenido falseado
   * que validar: sin bytes, no hay nada que servir tampoco) — se deja pasar
   * en vez de reventar con un error de S3 sin relación. El caso real que
   * cierra este check es "hay bytes, y no son del tipo que dicen ser". Con
   * `mustExist`, en cambio, es un 400 `file_not_uploaded`: lo que se registra
   * se va a enseñar y una imagen que no existe saldría rota.
   */
  async assertObjectMimeType(
    bucket: PresignArgs['bucket'],
    key: string,
    allowedMimeTypes: readonly string[],
    maxBytes: number = MAX_UPLOAD_BYTES,
    options: { mustExist?: boolean } = {},
  ): Promise<void> {
    let bytes: Buffer;
    let totalBytes: number | null = null;
    try {
      const res = await this.s3.send(
        new GetObjectCommand({ Bucket: this.bucketMap[bucket], Key: key, Range: 'bytes=0-31' }),
      );
      bytes = Buffer.from(await res.Body!.transformToByteArray());
      // `ContentRange: bytes 0-31/<total>` → tamaño real del objeto subido.
      const total = /\/(\d+)$/.exec(res.ContentRange ?? '')?.[1];
      totalBytes = total ? Number(total) : (res.ContentLength ?? null);
    } catch (err) {
      const code = (err as { name?: string })?.name;
      if (code === 'NoSuchKey' || code === 'NotFound') {
        if (!options.mustExist) return;
        throw new BadRequestException({
          code: 'file_not_uploaded',
          message: 'El fichero no ha llegado a subirse. Inténtalo de nuevo.',
        });
      }
      throw err;
    }
    // El almacén ya corta en 20 MB (formulario firmado); aquí se aplica el tope
    // propio de cada flujo, que suele ser menor. El objeto rechazado se borra.
    if (totalBytes !== null && totalBytes > maxBytes) {
      await this.deleteObjectQuietly(bucket, key);
      throw new BadRequestException({
        code: 'file_too_large',
        message: `El fichero supera el tamaño máximo permitido (${Math.round(maxBytes / 1024 / 1024)} MB)`,
      });
    }
    const matches = allowedMimeTypes.some((mime) => MAGIC_BYTE_CHECKS[mime]?.(bytes));
    if (!matches) {
      await this.deleteObjectQuietly(bucket, key);
      throw new BadRequestException({
        code: 'invalid_file_content',
        message: 'El contenido del fichero no coincide con un tipo permitido',
      });
    }
  }

  /**
   * Revisa el tipo con el que está guardado cada objeto y, con `apply`, lo
   * corrige (copia sobre sí mismo). El bucket público se sirve sin firmar, así
   * que allí manda el tipo guardado. Devuelve lo que había que cambiar.
   */
  async repairContentTypes(options: {
    apply: boolean;
    prefix?: string;
  }): Promise<{ bucket: string; key: string; from: string; to: string }[]> {
    const changes: { bucket: string; key: string; from: string; to: string }[] = [];
    for (const bucket of new Set(Object.values(this.bucketMap))) {
      let token: string | undefined;
      do {
        const page = await this.s3.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: options.prefix,
            ContinuationToken: token,
            MaxKeys: 1000,
          }),
        );
        for (const { Key: key } of page.Contents ?? []) {
          if (!key) continue;
          const head = await this.s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
          const from = head.ContentType ?? '';
          const to = repairedContentType(key, from);
          if (!to) continue;
          if (options.apply) {
            await this.s3.send(
              new CopyObjectCommand({
                Bucket: bucket,
                Key: key,
                CopySource: `${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`,
                ContentType: to,
                MetadataDirective: 'REPLACE',
              }),
            );
          }
          changes.push({ bucket, key, from, to });
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
    }
    return changes;
  }

  /** Objetos de una carpeta subidos antes de esa fecha. */
  async listOlderThan(
    bucket: PresignArgs['bucket'],
    prefix: string,
    before: Date,
  ): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.s3.send(
        new ListObjectsV2Command({
          Bucket: this.bucketMap[bucket],
          Prefix: prefix,
          ContinuationToken: token,
          MaxKeys: 1000,
        }),
      );
      for (const obj of page.Contents ?? []) {
        if (obj.Key && obj.LastModified && obj.LastModified < before) keys.push(obj.Key);
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return keys;
  }

  /** Todos los objetos de un bucket, por tandas. */
  async *listObjects(
    bucket: PresignArgs['bucket'],
  ): AsyncGenerator<{ key: string; size: number; lastModified: Date }> {
    let token: string | undefined;
    do {
      const page = await this.s3.send(
        new ListObjectsV2Command({
          Bucket: this.bucketMap[bucket],
          ContinuationToken: token,
          MaxKeys: 1000,
        }),
      );
      for (const obj of page.Contents ?? []) {
        if (!obj.Key || !obj.LastModified) continue;
        yield { key: obj.Key, size: obj.Size ?? 0, lastModified: obj.LastModified };
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }

  /** Borra objetos (p. ej. archivos de conversaciones anonimizadas); best-effort. */
  async deleteObjects(bucket: PresignArgs['bucket'], keys: string[]): Promise<void> {
    for (const key of keys) await this.deleteObjectQuietly(bucket, key);
  }

  /** Borra un objeto y avisa si no se pudo (cuando hay que garantizar el borrado). */
  async deleteObjectStrict(bucket: PresignArgs['bucket'], key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucketMap[bucket], Key: key }));
  }

  /** Borra un objeto rechazado; best-effort (no enmascara el error original). */
  private async deleteObjectQuietly(bucket: PresignArgs['bucket'], key: string): Promise<void> {
    try {
      await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucketMap[bucket], Key: key }));
    } catch (err) {
      this.logger.warn(`No se pudo borrar el objeto rechazado ${key}: ${String(err)}`);
    }
  }

  /** Key para el snapshot de un evento de cámara (bucket privado `uploads`). */
  buildCameraSnapshotKey(tenantId: string, cameraDeviceId: string, mimeType: string): string {
    const ext = mimeType === 'image/png' ? 'png' : 'jpg';
    return `${tenantId}/cameras/${cameraDeviceId}/${randomUUID()}.${ext}`;
  }

  /** Genera una key unica para un plano de planta. */
  buildFloorPlanKey(
    tenantId: string,
    facilityId: string,
    floorId: string,
    mimeType: string,
  ): string {
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/jpeg' ? 'jpg' : 'webp';
    return `${tenantId}/${facilityId}/floors/${floorId}-${randomUUID()}.${ext}`;
  }

  /** Genera una key unica para una imagen del local (landing pública). */
  buildFacilityImageKey(tenantId: string, facilityId: string, mimeType: string): string {
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/jpeg' ? 'jpg' : 'webp';
    return `${tenantId}/${facilityId}/images/${randomUUID()}.${ext}`;
  }

  /** Genera una key única para la portada de una entrada de blog (landing pública). */
  /**
   * Key de la portada de un post. Con `fileName` (ya limpio), el fichero se
   * llama así y el código aleatorio va en la carpeta: Google ve el nombre.
   */
  buildBlogCoverImageKey(
    tenantId: string,
    postId: string,
    mimeType: string,
    fileName?: string,
  ): string {
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/jpeg' ? 'jpg' : 'webp';
    return fileName
      ? `${tenantId}/blog/${postId}/${randomUUID().slice(0, 8)}/${fileName}.${ext}`
      : `${tenantId}/blog/${postId}/${randomUUID()}.${ext}`;
  }

  /**
   * Key de una imagen del texto del blog (bucket público). No depende del post:
   * se puede subir antes de guardarlo. Al borrar el post no se borra (puede
   * estar copiada en otra entrada).
   */
  buildBlogBodyImageKey(tenantId: string, mimeType: string, fileName?: string): string {
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/jpeg' ? 'jpg' : 'webp';
    return `${tenantId}/blog/images/${randomUUID().slice(0, 8)}/${fileName || randomUUID()}.${ext}`;
  }

  /** Key de la foto principal de una landing de promoción (bucket público). */
  buildPromoLandingImageKey(tenantId: string, landingId: string, mimeType: string): string {
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/jpeg' ? 'jpg' : 'webp';
    return `${tenantId}/promo/${landingId}/${randomUUID()}.${ext}`;
  }

  /** Genera una key para documentos del cliente. */
  buildCustomerDocumentKey(
    tenantId: string,
    customerId: string,
    mimeType: string,
    originalName: string,
  ): string {
    const ext = this.extFromMime(mimeType, originalName);
    return `${tenantId}/customers/${customerId}/${randomUUID()}.${ext}`;
  }

  /** Genera una key para PDFs de contratos. */
  buildContractPdfKey(tenantId: string, contractId: string): string {
    return `${tenantId}/contracts/${contractId}-${randomUUID()}.pdf`;
  }

  private extFromMime(mimeType: string, fallbackName: string): string {
    switch (mimeType) {
      case 'image/png':
        return 'png';
      case 'image/jpeg':
        return 'jpg';
      case 'image/webp':
        return 'webp';
      case 'application/pdf':
        return 'pdf';
      default: {
        const dot = fallbackName.lastIndexOf('.');
        return dot >= 0 ? fallbackName.slice(dot + 1).toLowerCase() : 'bin';
      }
    }
  }
}
