import { Logger } from '@nestjs/common';

import {
  type AiCompletion,
  type AiEffort,
  AiProvider,
  AiProviderError,
  type AiRequest,
} from './ai-provider';

import type { PrismaAdminService } from '../database/prisma-admin.service';

/** Clave de la fila de `platform_ai_health` del asistente. */
export const ASSISTANT_AI_HEALTH_KEY = 'assistant';
/** Fallos que no se arreglan solos: sin saldo, clave, permiso o modelo. */
const PERMANENT_STATUSES = [401, 402, 403, 404];
/** Con la IA funcionando, la hora del último éxito no se reescribe más a menudo. */
const OK_EVERY_MS = 5 * 60_000;

/**
 * Anota cómo le va a la IA con la clave de la plataforma (de aquí sale el aviso
 * al super admin, ver `AiDownWatchService`). Nunca rompe una respuesta.
 */
export class AiHealthRecorder {
  private readonly logger = new Logger(AiHealthRecorder.name);

  constructor(private readonly admin: PrismaAdminService) {}

  async succeeded(): Promise<void> {
    await this.safe(async () => {
      await this.admin.platformAiHealth.updateMany({
        where: {
          key: ASSISTANT_AI_HEALTH_KEY,
          OR: [
            { failingSince: { not: null } },
            { lastOkAt: null },
            { lastOkAt: { lt: new Date(Date.now() - OK_EVERY_MS) } },
          ],
        },
        data: { lastOkAt: new Date(), failingSince: null, failureCount: 0, permanent: false },
      });
    });
  }

  async failed(error: AiProviderError): Promise<void> {
    // Que el usuario pulse «Detener» o mande algo demasiado grande no es un fallo.
    if (error.kind === 'aborted' || error.status === 413) return;
    const permanent = PERMANENT_STATUSES.includes(error.status ?? 0);
    const message = describeAiFailure(error);
    await this.safe(async () => {
      await this.admin.$executeRaw`
        INSERT INTO platform_ai_health AS h
          (key, last_error, last_error_at, failing_since, failure_count, permanent)
        VALUES (${ASSISTANT_AI_HEALTH_KEY}, ${message}, now(), now(), 1, ${permanent})
        ON CONFLICT (key) DO UPDATE SET
          last_error = EXCLUDED.last_error,
          last_error_at = now(),
          failing_since = COALESCE(h.failing_since, now()),
          failure_count = h.failure_count + 1,
          permanent = h.permanent OR EXCLUDED.permanent`;
    });
  }

  private async safe(run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (err) {
      this.logger.warn(`Estado de la IA: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** El motivo en palabras, para el aviso. */
export function describeAiFailure(error: AiProviderError): string {
  switch (error.status) {
    case 401:
      return 'La clave de IA no es válida.';
    case 402:
      return 'La cuenta de Anthropic no tiene saldo.';
    case 403:
      return 'La clave de IA no tiene permiso.';
    case 404:
      return 'El modelo no existe o la clave no tiene acceso.';
    case 400:
      return 'Anthropic rechaza las peticiones: revisa el modelo y el saldo.';
    case 429:
      return 'Demasiadas peticiones, o la cuenta no tiene saldo.';
    default:
      if (error.status) return `Anthropic responde con un error ${error.status}.`;
      return error.kind === 'busy'
        ? 'Anthropic no responde a tiempo.'
        : 'No se puede conectar con Anthropic.';
  }
}

/**
 * El provider de la plataforma, anotando si responde. Las claves propias de los
 * tenants (`forKey`) no se vigilan: no son nuestras.
 */
export class MonitoredAiProvider extends AiProvider {
  constructor(
    private readonly inner: AiProvider,
    private readonly health: AiHealthRecorder,
  ) {
    super();
  }

  get available(): boolean {
    return this.inner.available;
  }

  get modelName(): string {
    return this.inner.modelName;
  }

  createMessage(args: AiRequest): Promise<AiCompletion> {
    return this.watch(() => this.inner.createMessage(args));
  }

  override streamMessage(args: AiRequest, onText: (delta: string) => void): Promise<AiCompletion> {
    return this.watch(() => this.inner.streamMessage(args, onText));
  }

  override forKey(
    apiKey: string,
    model: string,
    maxTokens?: number,
    effort?: AiEffort,
  ): AiProvider {
    return this.inner.forKey(apiKey, model, maxTokens, effort);
  }

  override forModel(model: string, maxTokens?: number, effort?: AiEffort): AiProvider {
    return new MonitoredAiProvider(this.inner.forModel(model, maxTokens, effort), this.health);
  }

  private async watch(call: () => Promise<AiCompletion>): Promise<AiCompletion> {
    let completion: AiCompletion;
    try {
      completion = await call();
    } catch (err) {
      if (err instanceof AiProviderError) await this.health.failed(err);
      throw err;
    }
    await this.health.succeeded();
    return completion;
  }
}
