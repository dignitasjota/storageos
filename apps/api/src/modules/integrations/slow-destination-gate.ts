/** A partir de aquí una respuesta se considera lenta (el tope por envío son 10 s). */
export const SLOW_RESPONSE_MS = 5_000;
/** Envíos a la vez hacia un mismo webhook lento. */
export const MAX_RUNNING_PER_SLOW_WEBHOOK = 2;
/** Envíos a la vez hacia todos los webhooks lentos: de los 5 huecos, quedan 2 libres. */
export const MAX_RUNNING_SLOW = 3;
const SLOW_MEMORY_MS = 10 * 60_000;

/**
 * Evita que un servidor colgado acapare la cola de webhooks: un destino que ha
 * respondido lento solo puede ocupar unos pocos huecos del procesador a la vez;
 * lo demás espera. Los destinos que responden bien no tienen límite.
 *
 * En memoria y por proceso: tras reiniciar se vuelve a aprender con el primer envío.
 */
export class SlowDestinationGate {
  private readonly slowUntil = new Map<string, number>();
  private readonly running = new Map<string, number>();
  private total = 0;

  /** Pide hueco. `null` = ahora no; si no, la función que lo libera. */
  enter(webhookId: string, now = Date.now()): (() => void) | null {
    if ((this.slowUntil.get(webhookId) ?? 0) <= now) {
      this.slowUntil.delete(webhookId);
      return () => undefined;
    }
    const mine = this.running.get(webhookId) ?? 0;
    if (mine >= MAX_RUNNING_PER_SLOW_WEBHOOK || this.total >= MAX_RUNNING_SLOW) return null;
    this.running.set(webhookId, mine + 1);
    this.total += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.total -= 1;
      const left = (this.running.get(webhookId) ?? 1) - 1;
      if (left <= 0) this.running.delete(webhookId);
      else this.running.set(webhookId, left);
    };
  }

  /** Anota cuánto ha tardado un envío. */
  report(webhookId: string, elapsedMs: number, now = Date.now()): void {
    if (elapsedMs >= SLOW_RESPONSE_MS) this.slowUntil.set(webhookId, now + SLOW_MEMORY_MS);
    else this.slowUntil.delete(webhookId);
  }
}
