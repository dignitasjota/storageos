/** A partir de aquí una respuesta se considera lenta (el tope por envío son 10 s). */
export const SLOW_RESPONSE_MS = 5_000;
/** Envíos a la vez de un mismo negocio hacia destinos lentos. */
export const MAX_RUNNING_PER_SLOW_TENANT = 2;
/** Envíos a la vez hacia todos los destinos lentos: de los 10 huecos, quedan 4 libres. */
export const MAX_RUNNING_SLOW = 6;
const SLOW_MEMORY_MS = 10 * 60_000;

/**
 * Evita que un servidor colgado acapare la cola de webhooks: los destinos que
 * han respondido lento solo pueden ocupar unos pocos huecos del procesador a la
 * vez, contados por negocio (quien tiene diez webhooks colgados no ocupa más que
 * quien tiene uno). Los destinos que responden bien no tienen límite.
 *
 * En memoria y por proceso: tras reiniciar se vuelve a aprender con el primer envío.
 */
export class SlowDestinationGate {
  private readonly slowUntil = new Map<string, number>();
  private readonly running = new Map<string, number>();
  private total = 0;

  /** Pide hueco. `null` = ahora no; si no, la función que lo libera. */
  enter(webhookId: string, now = Date.now(), tenantId = webhookId): (() => void) | null {
    if ((this.slowUntil.get(webhookId) ?? 0) <= now) {
      this.slowUntil.delete(webhookId);
      return () => undefined;
    }
    const mine = this.running.get(tenantId) ?? 0;
    if (mine >= MAX_RUNNING_PER_SLOW_TENANT || this.total >= MAX_RUNNING_SLOW) return null;
    this.running.set(tenantId, mine + 1);
    this.total += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.total -= 1;
      const left = (this.running.get(tenantId) ?? 1) - 1;
      if (left <= 0) this.running.delete(tenantId);
      else this.running.set(tenantId, left);
    };
  }

  /** Anota cuánto ha tardado un envío. */
  report(webhookId: string, elapsedMs: number, now = Date.now()): void {
    if (elapsedMs >= SLOW_RESPONSE_MS) this.slowUntil.set(webhookId, now + SLOW_MEMORY_MS);
    else this.slowUntil.delete(webhookId);
  }
}
