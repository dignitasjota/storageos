import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { BREVO_API_BASE } from './providers/brevo.provider';

import type { Env } from '../../config/env.schema';
import type { BrevoUnblockResult } from '@storageos/shared';

/**
 * Direcciones que se han «desbloqueado» en modo simulado (pruebas): las
 * pruebas e2e comprueban que el desbloqueo llegó a Brevo sin salir a la red.
 */
export const stubBrevoUnblocked: string[] = [];

/**
 * Contactos bloqueados de la cuenta transaccional de Brevo (API v3
 * `DELETE /smtp/blockedContacts/{email}`). Brevo bloquea por su cuenta una
 * dirección que rebota del todo o marca spam: quitar el bloqueo solo de
 * nuestra lista dejaría que Brevo siguiera rechazando los correos a esa
 * dirección sin avisar.
 *
 * En `NODE_ENV=test` (o `BREVO_DOMAINS_MODE=stub`) no sale a la red: una
 * dirección que empieza por `notblocked` responde que no estaba bloqueada y
 * una que empieza por `brevofail` falla.
 */
@Injectable()
export class BrevoBlockedContactsClient {
  private readonly logger = new Logger(BrevoBlockedContactsClient.name);

  constructor(private readonly config: ConfigService<Env, true>) {}

  private get stub(): boolean {
    return process.env.NODE_ENV === 'test' || process.env.BREVO_DOMAINS_MODE === 'stub';
  }

  async unblock(email: string): Promise<BrevoUnblockResult> {
    const address = email.trim().toLowerCase();
    if (this.stub) {
      if (address.startsWith('brevofail')) return 'failed';
      if (address.startsWith('notblocked')) return 'not_blocked';
      stubBrevoUnblocked.push(address);
      return 'removed';
    }
    const apiKey = this.config.get('BREVO_API_KEY', { infer: true });
    if (!apiKey) return 'not_configured';
    try {
      const res = await fetch(
        `${BREVO_API_BASE}/smtp/blockedContacts/${encodeURIComponent(address)}`,
        {
          method: 'DELETE',
          headers: { 'api-key': apiKey, accept: 'application/json' },
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (res.ok) return 'removed';
      // Brevo responde 404 si la dirección no estaba en su lista de bloqueo.
      if (res.status === 404) return 'not_blocked';
      const err = (await res.json().catch(() => null)) as { message?: string } | null;
      this.logger.warn(`Brevo DELETE blockedContacts → ${res.status}: ${err?.message ?? ''}`);
      return 'failed';
    } catch (err) {
      this.logger.warn(
        `Brevo DELETE blockedContacts sin respuesta: ${err instanceof Error ? err.message : err}`,
      );
      return 'failed';
    }
  }
}
