import { ASSISTANT_AI_HEALTH_KEY } from '../ai/monitored-ai-provider';

import type { PrismaAdminService } from '../database/prisma-admin.service';
import type { AdminTodayAiDownDto } from '@storageos/shared';

/** Fallos pasajeros seguidos antes de dar una IA por caída (como en WhatsApp). */
export const AI_FAILURES_BEFORE_DOWN = 3;

export const AI_LABELS: Record<AdminTodayAiDownDto['key'], string> = {
  assistant: 'El Asistente IA no responde',
  whatsapp: 'La IA de WhatsApp no responde',
};

/** Falla el proveedor principal de WhatsApp, pero las conversaciones se contestan. */
export const WHATSAPP_ON_BACKUP_LABEL = 'La IA de WhatsApp falla, pero responde el respaldo';

export interface AiState {
  down: AdminTodayAiDownDto[];
  /** Cuándo respondió bien por última vez cada una. */
  lastOkAt: Record<AdminTodayAiDownDto['key'], Date | null>;
}

/**
 * Cómo están las dos IA de la plataforma: la del asistente
 * (`platform_ai_health`) y la del asistente de WhatsApp, cuyo estado ya lleva
 * su módulo.
 */
export async function loadAiState(admin: PrismaAdminService): Promise<AiState> {
  const [assistant, whatsapp] = await Promise.all([
    admin.platformAiHealth.findUnique({ where: { key: ASSISTANT_AI_HEALTH_KEY } }),
    admin.platformWhatsappAiSettings.findFirst(),
  ]);
  const down: AdminTodayAiDownDto[] = [];
  if (
    assistant?.failingSince &&
    (assistant.permanent || assistant.failureCount >= AI_FAILURES_BEFORE_DOWN)
  ) {
    down.push({
      key: 'assistant',
      label: AI_LABELS.assistant,
      since: assistant.failingSince.toISOString(),
      error: assistant.lastError,
      href: '/admin/ai',
      onBackup: false,
    });
  }
  if (
    whatsapp?.enabled &&
    whatsapp.failingSince &&
    (whatsapp.failureCount >= AI_FAILURES_BEFORE_DOWN ||
      // Su módulo ya avisó de este episodio (un fallo de clave avisa al primero).
      (whatsapp.failureNotifiedAt && whatsapp.failureNotifiedAt >= whatsapp.failingSince))
  ) {
    const onBackup = isBackupAnswering(whatsapp, whatsapp.failingSince);
    down.push({
      key: 'whatsapp',
      label: onBackup ? WHATSAPP_ON_BACKUP_LABEL : AI_LABELS.whatsapp,
      onBackup,
      since: whatsapp.failingSince.toISOString(),
      error: whatsapp.lastError,
      href: '/admin/whatsapp-ai',
    });
  }
  return {
    down,
    lastOkAt: { assistant: assistant?.lastOkAt ?? null, whatsapp: whatsapp?.lastOkAt ?? null },
  };
}

/**
 * ¿Contesta el respaldo mientras falla el principal? Tiene que estar
 * configurado, no haberse dado por caído y, si su último intento falló, haber
 * respondido alguna vez desde que empezó el problema.
 */
function isBackupAnswering(
  row: {
    backupEnabled: boolean;
    backupApiKeyEncrypted: string | null;
    backupModel: string;
    backupLastOkAt: Date | null;
    backupFailingSince: Date | null;
    backupFailureCount: number;
    backupFailureNotifiedAt: Date | null;
  },
  primaryFailingSince: Date,
): boolean {
  if (!row.backupEnabled || !row.backupApiKeyEncrypted || !row.backupModel) return false;
  if (!row.backupFailingSince) return true;
  const givenUp =
    row.backupFailureCount >= AI_FAILURES_BEFORE_DOWN ||
    (!!row.backupFailureNotifiedAt && row.backupFailureNotifiedAt >= row.backupFailingSince);
  return !givenUp && !!row.backupLastOkAt && row.backupLastOkAt >= primaryFailingSince;
}
