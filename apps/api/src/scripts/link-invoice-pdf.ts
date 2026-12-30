/**
 * Vuelve a vincular el PDF ya guardado de facturas concretas cuyo `pdf_url` está
 * a NULL. NO genera, sube ni borra objetos: solo escribe `invoices.pdf_url`.
 *
 * Uso, dentro del contenedor de la API (simulacro salvo con --apply):
 *   node dist/scripts/link-invoice-pdf.js entrada.json [--apply]
 *
 * entrada.json: [{ "tenantId", "invoiceId", "invoiceNumber", "sha256" }]
 *   - `sha256`: el de la copia guardada antes de empezar.
 *   - `reviewedWithoutQr: true`: alguien abrió el PDF y comprobó que no lleva el
 *     QR tributario ni la leyenda VERI*FACTU. Obligatorio si el PDF es anterior a
 *     la migración que los retiró (`verifactu_toggle`).
 *
 * Se niega ante cualquier diferencia. Repetirlo no cambia nada.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { PrismaClient } from '@storageos/database';

import { envSchema, type Env } from '../config/env.schema';
import { invoicePdfKey } from '../modules/billing/invoice-pdf.service';
import { FilesService } from '../modules/files/files.service';

export interface LinkInvoicePdfInput {
  tenantId: string;
  invoiceId: string;
  invoiceNumber: string;
  sha256: string;
  reviewedWithoutQr?: boolean;
}

export interface LinkInvoicePdfDeps {
  /** Conexión de administración (salta RLS). */
  prisma: Pick<PrismaClient, '$transaction' | '$queryRaw'>;
  files: Pick<FilesService, 'buildPublicUrl'>;
  /** Lee el objeto del bucket de facturas; null si no existe. */
  readObject: (key: string) => Promise<{ body: Buffer; lastModified: Date | null } | null>;
}

export type LinkInvoicePdfResult =
  | { ok: true; outcome: 'would_link' | 'linked' | 'already_linked'; key: string; url: string }
  | { ok: false; reason: string };

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const NOT_ISSUED = new Set(['draft', 'cancelled']);
/** Migración que retiró el QR simulado y vació `pdf_url`. */
const QR_REMOVAL_MIGRATION = '20270102100000_verifactu_toggle';

export async function linkInvoicePdf(
  deps: LinkInvoicePdfDeps,
  input: LinkInvoicePdfInput,
  apply: boolean,
): Promise<LinkInvoicePdfResult> {
  const no = (reason: string): LinkInvoicePdfResult => ({ ok: false, reason });
  if (!UUID.test(input.tenantId) || !UUID.test(input.invoiceId))
    return no('identificador no válido');
  if (!/^[0-9a-f]{64}$/i.test(input.sha256)) return no('sha256 no válido');

  const rows = await deps.prisma.$queryRaw<
    { invoice_number: string; status: string; pdf_url: string | null; hash: string | null }[]
  >`SELECT invoice_number, status::text AS status, pdf_url, hash FROM invoices
    WHERE id = ${input.invoiceId}::uuid AND tenant_id = ${input.tenantId}::uuid
      AND deleted_at IS NULL`;
  const row = rows[0];
  if (!row) return no('la factura no existe en ese negocio');
  if (row.invoice_number !== input.invoiceNumber) return no('el número de factura no coincide');
  if (NOT_ISSUED.has(row.status)) return no(`la factura está en estado ${row.status}`);

  const key = invoicePdfKey(input.tenantId, input.invoiceId, row.invoice_number);
  const url = deps.files.buildPublicUrl('invoices', key);
  if (row.pdf_url !== null && row.pdf_url !== url) return no('ya tiene otro PDF vinculado');

  // El prefijo público tiene que ser el que ya usan las demás facturas.
  const prefix = deps.files.buildPublicUrl('invoices', '');
  const others = await deps.prisma.$queryRaw<{ pdf_url: string }[]>`
    SELECT pdf_url FROM invoices
    WHERE tenant_id = ${input.tenantId}::uuid AND id <> ${input.invoiceId}::uuid
      AND pdf_url IS NOT NULL ORDER BY created_at DESC LIMIT 1`;
  if (others[0] && !others[0].pdf_url.startsWith(prefix)) {
    return no('la dirección pública no coincide con la de otra factura del negocio');
  }

  const object = await deps.readObject(key);
  if (!object) return no('el PDF no está en el almacén');
  const { body, lastModified } = object;
  if (
    body.subarray(0, 5).toString('latin1') !== '%PDF-' ||
    !body.subarray(-1024).toString('latin1').includes('%%EOF')
  ) {
    return no('el fichero no es un PDF completo');
  }
  if (createHash('sha256').update(body).digest('hex') !== input.sha256.toLowerCase()) {
    return no('el SHA256 no coincide con el de la copia');
  }
  if (row.pdf_url === url) return { ok: true, outcome: 'already_linked', key, url };

  if (!row.hash && !input.reviewedWithoutQr) {
    const applied = await deps.prisma.$queryRaw<{ finished_at: Date | null }[]>`
      SELECT finished_at FROM _prisma_migrations
      WHERE migration_name = ${QR_REMOVAL_MIGRATION} AND finished_at IS NOT NULL LIMIT 1`;
    const at = applied[0]?.finished_at;
    if (!at || !lastModified || lastModified <= at) {
      return no('puede llevar el QR tributario simulado: ábrelo y confirma con reviewedWithoutQr');
    }
  }
  if (!apply) return { ok: true, outcome: 'would_link', key, url };

  return deps.prisma.$transaction(async (tx) => {
    const others = () => tx.$queryRaw<{ rest: string }[]>`
      SELECT (to_jsonb(i) - 'pdf_url')::text AS rest FROM invoices i
      WHERE id = ${input.invoiceId}::uuid AND tenant_id = ${input.tenantId}::uuid`;
    await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${input.invoiceId}::uuid FOR UPDATE`;
    const before = (await others())[0]?.rest;
    const updated = await tx.$executeRaw`
      UPDATE invoices SET pdf_url = ${url}
      WHERE id = ${input.invoiceId}::uuid AND tenant_id = ${input.tenantId}::uuid
        AND invoice_number = ${input.invoiceNumber} AND pdf_url IS NULL AND deleted_at IS NULL`;
    if (updated !== 1) throw new Error(`se esperaba 1 fila y cambiaron ${updated}; se deshace`);
    if (before === undefined || (await others())[0]?.rest !== before) {
      throw new Error('cambió algo más que pdf_url; se deshace');
    }
    return { ok: true as const, outcome: 'linked' as const, key, url };
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  const unknown = args.filter((a) => a.startsWith('--') && a !== '--apply');
  if (!file || unknown.length > 0) {
    console.error('Uso: node dist/scripts/link-invoice-pdf.js entrada.json [--apply]');
    process.exit(2);
  }
  const apply = args.includes('--apply');
  const items = JSON.parse(readFileSync(file, 'utf8')) as LinkInvoicePdfInput[];
  if (!Array.isArray(items) || items.length === 0 || items.length > 20) {
    throw new Error('la entrada tiene que ser una lista de 1 a 20 facturas');
  }
  // La misma configuración (y valores por defecto) que la API.
  const env = envSchema.parse(process.env);
  const s3 = new S3Client({
    region: 'us-east-1',
    endpoint: `${env.MINIO_USE_SSL ? 'https' : 'http'}://${env.MINIO_ENDPOINT}:${env.MINIO_PORT}`,
    credentials: { accessKeyId: env.MINIO_ACCESS_KEY, secretAccessKey: env.MINIO_SECRET_KEY },
    forcePathStyle: true,
  });
  const files = new FilesService({ get: (name: keyof Env) => env[name] } as never);
  const prisma = new PrismaClient({ datasourceUrl: env.DATABASE_ADMIN_URL });
  const deps: LinkInvoicePdfDeps = {
    prisma,
    files,
    readObject: async (key) => {
      try {
        const res = await s3.send(
          new GetObjectCommand({ Bucket: env.MINIO_BUCKET_INVOICES, Key: key }),
        );
        const body = Buffer.from((await res.Body?.transformToByteArray()) ?? []);
        return { body, lastModified: res.LastModified ?? null };
      } catch (err) {
        if ((err as { name?: string }).name === 'NoSuchKey') return null;
        throw err;
      }
    },
  };
  console.info(apply ? 'Aplicando.' : 'Simulacro: no se escribe nada (usa --apply para aplicar).');
  let failed = 0;
  try {
    for (const item of items) {
      const res = await linkInvoicePdf(deps, item, apply);
      if (!res.ok) failed += 1;
      console.info(
        `${item.invoiceNumber}: ${res.ok ? `${res.outcome} ${res.key}` : `RECHAZADA, ${res.reason}`}`,
      );
    }
  } finally {
    await prisma.$disconnect();
  }
  process.exit(failed > 0 ? 1 : 0);
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  });
}
