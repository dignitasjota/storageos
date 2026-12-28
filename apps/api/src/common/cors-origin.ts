type OriginCallback = (err: Error | null, allow?: boolean) => void;

/**
 * Tope de entradas del caché de hosts. El `Origin` de la request lo controla
 * el cliente por completo (cualquier hostname, no tiene que existir) → sin
 * límite, un atacante que mande muchas requests con un `Origin` distinto
 * cada vez (`https://a1.evil`, `https://a2.evil`, ...) hace crecer el `Map`
 * indefinidamente mientras viva el proceso — agotamiento de memoria lento.
 * 2000 cubre con margen holgado los dominios propios verificados reales de
 * cualquier tenant (hoy, unidades) sin dejar de acotar el peor caso.
 */
export const CORS_ORIGIN_MAX_CACHE_ENTRIES = 2000;

/**
 * Origin de CORS dinámico: permite los orígenes de `ALLOWED_ORIGINS` (panel,
 * landing de plataforma) y, además, cualquier dominio propio de tenant
 * VERIFICADO (white-label). El lookup a BD se cachea en memoria (TTL) para no
 * golpear la base en cada request; un dominio revocado deja de servirse en
 * ≤ TTL. Sin `origin` (curl, same-origin, server-to-server) se permite.
 */
export function createCorsOrigin(
  allowed: string[],
  isVerifiedDomain: (host: string) => Promise<boolean>,
  cacheTtlMs = 5 * 60_000,
): (origin: string | undefined, cb: OriginCallback) => void {
  const allowedSet = new Set(allowed);
  const cache = new Map<string, { allow: boolean; exp: number }>();

  function setCached(host: string, allow: boolean, now: number): void {
    // `Map` conserva el orden de inserción → borrar la primera clave
    // desaloja la más antigua (FIFO). Simple y suficiente: el objetivo es
    // acotar el tamaño, no una política de recencia exacta.
    cache.delete(host); // si ya existía, la re-inserción la manda al final
    if (cache.size >= CORS_ORIGIN_MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(host, { allow, exp: now + cacheTtlMs });
  }

  return (origin, cb) => {
    if (!origin) return cb(null, true);
    if (allowedSet.has(origin)) return cb(null, true);

    let host: string;
    try {
      host = new URL(origin).hostname.toLowerCase();
    } catch {
      return cb(null, false);
    }

    const now = Date.now();
    const cached = cache.get(host);
    if (cached && cached.exp > now) return cb(null, cached.allow);

    isVerifiedDomain(host)
      .then((allow) => {
        setCached(host, allow, now);
        cb(null, allow);
      })
      .catch(() => cb(null, false));
  };
}

/**
 * Comprobación de un host para CORS: la web de un negocio llama al API desde su
 * dominio propio verificado o desde su subdominio `<slug>.<plataforma>` (SEO web
 * D4). Para el subdominio basta con que el negocio exista: si tiene dominio
 * propio, el subdominio redirige y no llega a llamar; si su web no se sirve, la
 * llamada no hace daño (el API comprueba cada recurso por su cuenta).
 */
export function createTenantHostCheck(input: {
  /** Host de la plataforma (`trasteros.pro`), o null si no se conoce. */
  platformHost: string | null;
  /** Identificador del negocio si `host` es su subdominio (`tenantSubdomainOf`). */
  subdomainOf: (host: string, platformHost: string) => string | null;
  isVerifiedCustomDomain: (host: string) => Promise<boolean>;
  tenantSlugExists: (slug: string) => Promise<boolean>;
}): (host: string) => Promise<boolean> {
  return async (host) => {
    const slug = input.platformHost ? input.subdomainOf(host, input.platformHost) : null;
    if (slug) return input.tenantSlugExists(slug);
    return input.isVerifiedCustomDomain(host);
  };
}

/**
 * Rutas que las webs de los negocios (dominio propio o subdominio) llaman desde
 * el navegador: las públicas y las del área de clientes. No usan la cookie del
 * panel.
 */
const TENANT_WEB_PATH = /^(?:\/v1)?\/(?:public|portal)(?:\/|$)/;

export function isTenantWebPath(url: string): boolean {
  return TENANT_WEB_PATH.test(url.split('?')[0] ?? '');
}

interface CorsOptions {
  origin: ReturnType<typeof createCorsOrigin>;
  credentials: true;
}

/**
 * CORS según la ruta: los dominios propios y subdominios de los negocios solo
 * entran en las rutas de `isTenantWebPath`; el resto del API (panel, super
 * admin) solo admite los orígenes del panel. Con `protect: false`, los negocios
 * entran en todas las rutas (comportamiento anterior).
 */
export function createCorsDelegate(input: {
  panelOrigins: string[];
  protect: boolean;
  isTenantHost: (host: string) => Promise<boolean>;
}): (req: { url?: string }, cb: (err: Error | null, options: CorsOptions) => void) => void {
  const withTenants: CorsOptions = {
    origin: createCorsOrigin(input.panelOrigins, input.isTenantHost),
    credentials: true,
  };
  const panelOnly: CorsOptions = {
    origin: createCorsOrigin(input.panelOrigins, () => Promise.resolve(false)),
    credentials: true,
  };
  return (req, cb) =>
    cb(null, !input.protect || isTenantWebPath(req.url ?? '') ? withTenants : panelOnly);
}
