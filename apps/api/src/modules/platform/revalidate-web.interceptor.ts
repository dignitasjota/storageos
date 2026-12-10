import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mergeMap, type Observable } from 'rxjs';

import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';

/**
 * Tras guardar algo de la web de trasteros.pro, pide a la web que lo publique ya
 * (sin esto tarda lo que dure su caché, 60 s). El secreto es
 * `REVALIDATE_SECRET` o, si no está, `INTERNAL_API_TOKEN`, que la web y el API
 * ya comparten. Sin ninguno, o si la web no contesta, el guardado no falla.
 */
@Injectable()
export class RevalidatePlatformWebInterceptor implements NestInterceptor {
  private readonly logger = new Logger(RevalidatePlatformWebInterceptor.name);

  constructor(private readonly config: ConfigService) {}

  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      mergeMap(async (result: unknown) => {
        await this.revalidate();
        return result;
      }),
    );
  }

  private async revalidate(): Promise<void> {
    const secret =
      this.config.get<string>('REVALIDATE_SECRET') || this.config.get<string>('INTERNAL_API_TOKEN');
    const base = this.config.get<string>('WEB_BASE_URL');
    if (!secret || !base) return;
    try {
      const res = await fetch(`${base.replace(/\/$/, '')}/api/revalidate-web`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'platform', secret }),
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) this.logger.warn(`La web no se ha refrescado al momento (${res.status})`);
    } catch (err) {
      this.logger.warn(`La web no se ha refrescado al momento: ${String(err)}`);
    }
  }
}
