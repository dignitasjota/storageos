/**
 * Sesión de impersonación del soporte de TrasterOS en el panel del tenant.
 *
 * El panel admin deja el token en `localStorage` (mismo origen) con un código
 * de un solo uso y abre `/dashboard?impersonation=<código>`. La pestaña nueva
 * lo recoge solo si el código coincide (otra pestaña del panel que arranque en
 * ese momento no se lo queda), lo borra de `localStorage` y lo guarda en
 * `sessionStorage`: vale para esa pestaña, sobrevive a recargar y no se
 * comparte con otras. Nunca se usa la cookie de refresh: una pestaña de soporte
 * sigue siéndolo aunque la sesión caduque, y se despide en vez de pasar a la
 * cuenta que tenga abierta el navegador.
 */
export const IMPERSONATION_HANDOFF_KEY = 'storageos:impersonation';
export const IMPERSONATION_URL_PARAM = 'impersonation';
/** Sesión de esta pestaña (sessionStorage). */
const SESSION_KEY = 'storageos.impersonation';
/** Esta pestaña fue de soporte y ya terminó (sessionStorage). */
const ENDED_KEY = 'storageos.impersonation.ended';
/** Esta pestaña es de la cuenta propia (sessionStorage). */
const OWN_TAB_KEY = 'storageos.ownTab';
/** Sesiones de soporte abiertas en este navegador, sin el token (localStorage). */
const OPEN_KEY = 'storageos:support-sessions';
const HANDOFF_TIMEOUT_MS = 120_000;
/** La marca del middleware dura más que la sesión para poder despedirse al recargar. */
const MARKER_GRACE_MS = 12 * 3600_000;

export interface ImpersonationSession {
  /** Código de la sesión en este navegador. */
  id?: string;
  accessToken: string;
  tenantName: string;
  tenantSlug: string;
  /** Epoch ms. */
  expiresAt: number;
  readOnly: boolean;
}

interface Handoff extends ImpersonationSession {
  nonce: string;
}

interface OpenSession {
  id: string;
  tenantName: string;
  expiresAt: number;
}

function parse<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function valid(s: ImpersonationSession | null): s is ImpersonationSession {
  return !!s && typeof s.accessToken === 'string' && s.expiresAt > Date.now();
}

/** Sesiones de soporte que siguen abiertas en este navegador. */
export function openSupportSessions(): OpenSession[] {
  if (typeof window === 'undefined') return [];
  try {
    const all = parse<OpenSession[]>(window.localStorage.getItem(OPEN_KEY)) ?? [];
    return all.filter((s) => s.expiresAt > Date.now());
  } catch {
    return [];
  }
}

function saveOpenSessions(sessions: OpenSession[]): void {
  if (sessions.length === 0) window.localStorage.removeItem(OPEN_KEY);
  else window.localStorage.setItem(OPEN_KEY, JSON.stringify(sessions));
}

/** Sesión de impersonación en vigor de esta pestaña (o null). */
export function getImpersonation(): ImpersonationSession | null {
  if (typeof window === 'undefined') return null;
  try {
    const s = parse<ImpersonationSession>(window.sessionStorage.getItem(SESSION_KEY));
    return valid(s) ? s : null;
  } catch {
    // Almacenamiento bloqueado: sin impersonación.
    return null;
  }
}

/** La pestaña es de soporte: con la sesión en vigor, caducada o ya cerrada. */
export function isSupportTab(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return (
      !!window.sessionStorage.getItem(SESSION_KEY) ||
      !!window.sessionStorage.getItem(ENDED_KEY) ||
      new URLSearchParams(window.location.search).has(IMPERSONATION_URL_PARAM)
    );
  } catch {
    return false;
  }
}

/** Quien usa la pestaña ha entrado con su cuenta: deja de ser de soporte. */
export function rememberOwnTab(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(SESSION_KEY);
    window.sessionStorage.removeItem(ENDED_KEY);
    window.sessionStorage.setItem(OWN_TAB_KEY, '1');
  } catch {
    // nada
  }
}

/**
 * Pestaña recién abierta mientras hay una sesión de soporte en el navegador: no
 * es de esa sesión, y hay que decirlo antes de enseñar otra cuenta.
 */
export function pendingSupportWarning(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    if (window.sessionStorage.getItem(OWN_TAB_KEY)) return null;
  } catch {
    return null;
  }
  const open = openSupportSessions();
  if (open.length === 0) return null;
  return open.map((s) => s.tenantName).join(', ');
}

export type ImpersonationClaim =
  | { status: 'active'; session: ImpersonationSession }
  | { status: 'ended' }
  | { status: 'none' };

/**
 * Recoge la sesión que dejó el panel admin si la URL trae su código, y si no,
 * mira la que ya tenía esta pestaña.
 */
export function claimImpersonation(): ImpersonationClaim {
  if (typeof window === 'undefined') return { status: 'none' };
  try {
    const url = new URL(window.location.href);
    const nonce = url.searchParams.get(IMPERSONATION_URL_PARAM);
    if (nonce) {
      url.searchParams.delete(IMPERSONATION_URL_PARAM);
      window.history.replaceState(null, '', url.pathname + url.search + url.hash);
      const handoff = parse<Handoff>(window.localStorage.getItem(IMPERSONATION_HANDOFF_KEY));
      if (handoff && handoff.nonce === nonce) {
        window.localStorage.removeItem(IMPERSONATION_HANDOFF_KEY);
        if (valid(handoff)) {
          const session: ImpersonationSession = {
            id: nonce,
            accessToken: handoff.accessToken,
            tenantName: handoff.tenantName,
            tenantSlug: handoff.tenantSlug,
            expiresAt: handoff.expiresAt,
            readOnly: handoff.readOnly === true,
          };
          window.sessionStorage.removeItem(OWN_TAB_KEY);
          window.sessionStorage.removeItem(ENDED_KEY);
          window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
          saveOpenSessions([
            ...openSupportSessions(),
            { id: nonce, tenantName: session.tenantName, expiresAt: session.expiresAt },
          ]);
          setMarkerCookie();
          return { status: 'active', session };
        }
      }
      // El enlace ya se usó o ha caducado: no se pasa a otra cuenta.
      if (!getImpersonation()) {
        window.sessionStorage.setItem(ENDED_KEY, '1');
        return { status: 'ended' };
      }
    }
    const session = getImpersonation();
    if (session) return { status: 'active', session };
    return isSupportTab() ? { status: 'ended' } : { status: 'none' };
  } catch {
    // Sin almacenamiento no hay impersonación.
    return { status: 'none' };
  }
}

/** Termina la impersonación en esta pestaña (sigue marcada como de soporte). */
export function endImpersonation(): void {
  if (typeof window === 'undefined') return;
  try {
    const s = parse<ImpersonationSession>(window.sessionStorage.getItem(SESSION_KEY));
    window.sessionStorage.removeItem(SESSION_KEY);
    window.sessionStorage.setItem(ENDED_KEY, '1');
    saveOpenSessions(openSupportSessions().filter((o) => o.id !== s?.id));
  } catch {
    // nada
  }
  setMarkerCookie();
}

/**
 * Marca para el middleware (que manda al login sin cookie de sesión). No lleva
 * el token ni da acceso a nada: solo deja cargar la página. Es común a todas las
 * pestañas, así que solo se quita cuando no queda ninguna sesión abierta.
 */
const MARKER_COOKIE = 'storageos_impersonation';
function setMarkerCookie(): void {
  const open = openSupportSessions();
  const maxAge =
    open.length === 0
      ? 0
      : Math.floor(
          (Math.max(...open.map((s) => s.expiresAt)) - Date.now() + MARKER_GRACE_MS) / 1000,
        );
  document.cookie = `${MARKER_COOKIE}=${maxAge ? '1' : ''}; Path=/; Max-Age=${maxAge}; SameSite=Lax`;
}

/** Fin de la sesión: borra el token y lleva a la página de despedida. */
export function leaveImpersonation(): void {
  endImpersonation();
  if (typeof window === 'undefined') return;
  window.location.replace('/impersonation-ended');
}

export interface ImpersonationTab {
  /**
   * Manda la sesión a la pestaña reservada. Si el navegador no dejó abrirla,
   * devuelve la dirección para abrirla con un enlace.
   */
  open(session: {
    accessToken: string;
    tenantName: string;
    tenantSlug: string;
    expiresIn: number;
    readOnly: boolean;
  }): string | null;
  cancel(): void;
}

/**
 * Reserva la pestaña del panel del tenant. Hay que llamarla **en el clic**,
 * antes de pedir la sesión: Safari y los móviles bloquean las ventanas que se
 * abren después de una petición.
 */
export function reserveImpersonationTab(): ImpersonationTab {
  const tab = window.open('about:blank', '_blank');
  return {
    open(session) {
      const nonce = crypto.randomUUID();
      window.localStorage.setItem(
        IMPERSONATION_HANDOFF_KEY,
        JSON.stringify({
          accessToken: session.accessToken,
          tenantName: session.tenantName,
          tenantSlug: session.tenantSlug,
          expiresAt: Date.now() + session.expiresIn * 1000,
          readOnly: session.readOnly,
          nonce,
        } satisfies Handoff),
      );
      // Si nadie lo recoge, el token no se queda guardado.
      window.setTimeout(() => {
        const raw = window.localStorage.getItem(IMPERSONATION_HANDOFF_KEY);
        if (raw?.includes(nonce)) window.localStorage.removeItem(IMPERSONATION_HANDOFF_KEY);
      }, HANDOFF_TIMEOUT_MS);
      const url = `/dashboard?${IMPERSONATION_URL_PARAM}=${nonce}`;
      if (!tab || tab.closed) return url;
      tab.opener = null;
      tab.location.href = url;
      return null;
    },
    cancel() {
      tab?.close();
    },
  };
}
