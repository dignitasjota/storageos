/**
 * Borrado de las fotos faciales guardadas. El alta facial está cerrada (ningún
 * equipo lee caras) y una foto de cara es un dato biométrico: se borran del
 * almacén y sus credenciales quedan revocadas. Lo ejecuta el dueño con
 * `scripts/delete-face-photos.ts`; ni las migraciones ni el arranque lo hacen.
 */
import type { FilesService } from '../files/files.service';
import type { PrismaClient } from '@storageos/database';

const FACE_KEY = /^([^/]+)\/customers\/[^/]+\/face\/[^/]+$/;

export interface FacePhotoReport {
  /** Fotos borradas (o las que se borrarían, sin `apply`). */
  photos: string[];
  /** Credenciales faciales revocadas o sin foto ya (o las que lo serían). */
  credentials: { id: string; tenantId: string; status: string }[];
  failed: { key: string; error: string }[];
}

export async function deleteFacePhotos(
  db: PrismaClient,
  files: FilesService,
  options: { apply: boolean; tenantId?: string },
): Promise<FacePhotoReport> {
  const { apply, tenantId } = options;
  const rows = await db.accessCredential.findMany({
    where: {
      ...(tenantId ? { tenantId } : {}),
      OR: [{ method: 'face' }, { facePhotoKey: { not: null } }],
    },
    select: { id: true, tenantId: true, status: true, facePhotoKey: true },
    orderBy: { createdAt: 'asc' },
  });

  // Las que apunta la base de datos y las que hayan quedado sueltas en el almacén.
  const keys = new Set(rows.flatMap((r) => (r.facePhotoKey ? [r.facePhotoKey] : [])));
  for await (const object of files.listObjects('uploads')) {
    const match = FACE_KEY.exec(object.key);
    if (match && (!tenantId || match[1] === tenantId)) keys.add(object.key);
  }

  const report: FacePhotoReport = { photos: [], credentials: [], failed: [] };
  const kept = new Set<string>();
  for (const key of [...keys].sort()) {
    if (apply) {
      try {
        await files.deleteObjectStrict('uploads', key);
      } catch (err) {
        kept.add(key);
        report.failed.push({ key, error: err instanceof Error ? err.message : String(err) });
        continue;
      }
    }
    report.photos.push(key);
  }

  for (const row of rows) {
    const revoke = row.status !== 'revoked';
    // Si su foto no se pudo borrar, conserva la clave para la siguiente pasada.
    const forget = row.facePhotoKey !== null && !kept.has(row.facePhotoKey);
    if (!revoke && !forget) continue;
    if (apply) {
      await db.$transaction([
        db.accessCredential.update({
          where: { id: row.id, tenantId: row.tenantId },
          data: {
            ...(revoke ? { status: 'revoked', revokedAt: new Date() } : {}),
            ...(forget ? { facePhotoKey: null } : {}),
          },
        }),
        db.auditLog.create({
          data: {
            tenantId: row.tenantId,
            action: 'access.face_photo_deleted',
            entityType: 'AccessCredential',
            entityId: row.id,
          },
        }),
      ]);
    }
    report.credentials.push({ id: row.id, tenantId: row.tenantId, status: row.status });
  }
  return report;
}
