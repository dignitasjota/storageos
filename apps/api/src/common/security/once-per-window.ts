/**
 * «Como mucho una vez cada N segundos por clave». Sirve para que lo que se
 * repite sin límite (peticiones frenadas, intentos de alguien ya bloqueado) no
 * escriba una fila en la base por petición.
 *
 * En memoria y por proceso, con un tope de claves: un barrido con miles de IP
 * distintas no hace crecer el mapa sin fin.
 */
export class OncePerWindow {
  private readonly entries = new Map<string, { until: number; skipped: number }>();

  constructor(
    private readonly windowMs = 60_000,
    private readonly maxKeys = 5000,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * `null` si ya se anotó en esta ventana. Si toca anotarlo, devuelve cuántas
   * veces se ha omitido desde la anterior.
   */
  take(key: string): { skipped: number } | null {
    const t = this.now();
    const entry = this.entries.get(key);
    if (entry && entry.until > t) {
      entry.skipped += 1;
      return null;
    }
    this.entries.delete(key);
    if (this.entries.size >= this.maxKeys) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { until: t + this.windowMs, skipped: 0 });
    return { skipped: entry?.skipped ?? 0 };
  }
}
