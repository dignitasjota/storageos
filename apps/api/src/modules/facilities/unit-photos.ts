/**
 * Dónde está cada foto de trastero. Las fotos solo se ven en el panel: van al
 * bucket privado (`…/photos/`) y se enseñan con URL firmada. Las subidas antes
 * siguen en el bucket público (`…/images/`) hasta que se copian con
 * `scripts/copy-unit-photos.ts`; la clave dice en cuál está cada una.
 */
import type { FilesService } from '../files/files.service';
import type { PrismaClient } from '@storageos/database';

const PRIVATE_KEY = /\/photos\/([^/]+)$/;
const LEGACY_KEY = /\/images\/([^/]+)$/;

/** Cuánto vale la URL firmada y cada cuánto cambia (el navegador reusa la imagen). */
const URL_SECONDS = 900;
const URL_STEP_MS = 300_000;

export const newUnitPhotoKey = (tenantId: string, unitId: string, name: string): string =>
  `${tenantId}/units/${unitId}/photos/${name}`;

export function isUnitPhotoKey(tenantId: string, unitId: string, key: string): boolean {
  const folder = `${tenantId}/units/${unitId}`;
  return key.startsWith(`${folder}/photos/`) || key.startsWith(`${folder}/images/`);
}

export const unitPhotoBucket = (key: string): 'uploads' | 'public' =>
  PRIVATE_KEY.test(key) ? 'uploads' : 'public';

/** La misma foto conserva su nombre antes y después de copiarla. */
export const unitPhotoName = (key: string): string => key.slice(key.lastIndexOf('/') + 1);

const legacyKeyOf = (key: string): string => key.replace(PRIVATE_KEY, '/images/$1');
const privateKeyOf = (key: string): string => key.replace(LEGACY_KEY, '/photos/$1');

export async function unitPhotoUrl(files: FilesService, key: string): Promise<string> {
  if (unitPhotoBucket(key) === 'public') return files.buildPublicUrl('public', key);
  const signedAt = new Date(Math.floor(Date.now() / URL_STEP_MS) * URL_STEP_MS);
  return files.getPresignedGetUrl('uploads', key, URL_SECONDS, undefined, signedAt);
}

/** Borra las fotos quitadas, también el original público de las ya copiadas. */
export async function deleteUnitPhotos(files: FilesService, keys: string[]): Promise<void> {
  const inPrivate = keys.filter((k) => unitPhotoBucket(k) === 'uploads');
  const inPublic = keys.map(legacyKeyOf);
  if (inPrivate.length > 0) await files.deleteObjects('uploads', inPrivate);
  if (inPublic.length > 0) await files.deleteObjects('public', inPublic);
}

export interface UnitPhotoCopyReport {
  /** Copiadas y apuntadas en la ficha (o las que se harían, sin `apply`). */
  done: string[];
  /** La ficha las menciona pero no están en el almacén: se dejan como están. */
  missing: string[];
  failed: { key: string; error: string }[];
}

/**
 * Pasa al bucket privado las fotos subidas antes (o, con `revert`, las devuelve
 * a como estaban). No borra ningún original y se puede repetir.
 */
export async function copyUnitPhotos(
  db: PrismaClient,
  files: FilesService,
  options: { apply: boolean; revert?: boolean; tenantId?: string },
): Promise<UnitPhotoCopyReport> {
  const report: UnitPhotoCopyReport = { done: [], missing: [], failed: [] };
  const [from, to] = options.revert
    ? (['uploads', 'public'] as const)
    : (['public', 'uploads'] as const);
  let cursor: string | undefined;
  for (;;) {
    const units = await db.unit.findMany({
      where: {
        images: { isEmpty: false },
        ...(options.tenantId ? { tenantId: options.tenantId } : {}),
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      select: { id: true, tenantId: true, images: true },
      orderBy: { id: 'asc' },
      take: 200,
    });
    if (units.length === 0) return report;
    cursor = units[units.length - 1]!.id;
    for (const unit of units) {
      for (const key of unit.images) {
        if (!isUnitPhotoKey(unit.tenantId, unit.id, key) || unitPhotoBucket(key) !== from) {
          continue;
        }
        const target = options.revert ? legacyKeyOf(key) : privateKeyOf(key);
        try {
          const size = await files.objectSize(from, key);
          const copied = await files.objectSize(to, target);
          // Al volver atrás puede que el original público ya no haga falta copiarlo.
          if (size === null && copied === null) {
            report.missing.push(key);
            continue;
          }
          if (options.apply) {
            if (size !== null && copied !== size) {
              await files.copyToBucket({ from, key, to, target });
              if ((await files.objectSize(to, target)) !== size) {
                throw new Error('la copia no coincide en tamaño con el original');
              }
            }
            // En una sola orden: no pisa lo que se cambie en la ficha mientras tanto.
            await db.$executeRaw`
              UPDATE units SET images = array_replace(images, ${key}, ${target})
              WHERE id = ${unit.id}::uuid AND tenant_id = ${unit.tenantId}::uuid`;
          }
          report.done.push(key);
        } catch (err) {
          report.failed.push({ key, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
  }
}
