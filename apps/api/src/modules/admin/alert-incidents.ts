import type { PrismaAdminService } from '../database/prisma-admin.service';
import type { PlatformAlertIncident } from '@storageos/database';

/**
 * Abre un problema (o dice que toca recordarlo). `new`: es la primera vez;
 * `reminder`: sigue abierto y han pasado `reminderMinutes` desde el último
 * aviso (0 = nunca); `null`: ya se avisó. Atómico entre réplicas.
 */
export async function openIncident(
  admin: PrismaAdminService,
  incident: { key: string; alertType: string; title: string },
  reminderMinutes = 0,
): Promise<'new' | 'reminder' | null> {
  const inserted = await admin.platformAlertIncident.createMany({
    data: [incident],
    skipDuplicates: true,
  });
  if (inserted.count > 0) return 'new';
  if (reminderMinutes <= 0) return null;
  const reminded = await admin.platformAlertIncident.updateMany({
    where: {
      key: incident.key,
      lastNotifiedAt: { lt: new Date(Date.now() - reminderMinutes * 60_000) },
    },
    data: { lastNotifiedAt: new Date(), title: incident.title },
  });
  return reminded.count > 0 ? 'reminder' : null;
}

/** Cierra un problema y devuelve cómo era; null si no estaba abierto. */
export async function closeIncident(
  admin: PrismaAdminService,
  key: string,
): Promise<PlatformAlertIncident | null> {
  const row = await admin.platformAlertIncident.findUnique({ where: { key } });
  if (!row) return null;
  // Solo la réplica que lo borra avisa de que se ha resuelto.
  const { count } = await admin.platformAlertIncident.deleteMany({ where: { key } });
  return count > 0 ? row : null;
}

/** «45 min», «3 h 20 min», «2 días y 4 h». */
export function durationText(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest ? `${hours} h ${rest} min` : `${hours} h`;
  }
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  const label = `${days} ${days === 1 ? 'día' : 'días'}`;
  return rest ? `${label} y ${rest} h` : label;
}
