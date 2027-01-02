'use client';

import { Eye, Loader2, WifiOff } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type ReactNode, useCallback, useEffect, useState } from 'react';

import { RefreshUnavailableError, performRefresh } from './api';
import {
  claimImpersonation,
  leaveImpersonation,
  pendingSupportWarning,
  rememberOwnTab,
} from './impersonation';
import { useAuthStore } from './store';

import { Button } from '@/components/ui/button';

/** Al login por sesión caducada, volviendo después a la página (con su consulta). */
function expiredLoginUrl(): string {
  if (typeof window === 'undefined') return '/login?reason=expired';
  const here = `${window.location.pathname}${window.location.search}`;
  const params = new URLSearchParams({ reason: 'expired' });
  if (here.startsWith('/') && !here.startsWith('//') && !here.startsWith('/login')) {
    params.set('next', here);
  }
  return `/login?${params.toString()}`;
}

/**
 * Al montarse, dispara una llamada a `/auth/refresh` para recuperar el
 * access token desde la cookie httpOnly. Si funciona, lo guarda en el
 * store en memoria; si no, limpia el store y redirige a `/login`.
 *
 * Se monta dentro del layout `(app)` para que solo aplique cuando el
 * usuario navega a rutas autenticadas.
 *
 * MIENTRAS se rehidrata la sesión (o si ha fallado y aún no se ha
 * completado la redirección) NO montamos los `children`: si lo hiciéramos,
 * toda la app autenticada dispararía sus `useQuery` sin token todavía → una
 * ráfaga de 401 (uno por endpoint) + un refresh por cada uno. Gateando el
 * render, en la carga normal no hay ningún 401 (los children montan ya con
 * token) y en la sesión caducada se ve un loader limpio → login, no un muro
 * de errores en consola.
 */

export function AuthBootstrap({ children }: { children: ReactNode }) {
  const accessToken = useAuthStore((s) => s.accessToken);
  const isBootstrapping = useAuthStore((s) => s.isBootstrapping);
  const setAccessToken = useAuthStore((s) => s.setAccessToken);
  const setBootstrapping = useAuthStore((s) => s.setBootstrapping);
  const sessionLost = useAuthStore((s) => s.sessionLost);
  const router = useRouter();

  // Sin conexión al abrir: la sesión sigue guardada, se reintenta en vez de
  // mandar al login (en el móvil la red tarda en volver al abrir la app).
  const [offline, setOffline] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  // Pestaña nueva con una sesión de soporte abierta en el navegador: antes de
  // entrar en la cuenta propia hay que decir que esta no es la de soporte.
  const [supportElsewhere, setSupportElsewhere] = useState<string | null>(null);
  const enterOwnAccount = () => {
    rememberOwnTab();
    setSupportElsewhere(null);
    retry();
  };

  useEffect(() => {
    let cancelled = false;
    setBootstrapping(true);

    (async () => {
      // Refresh deduplicado (comparte promesa con `apiFetch`): nunca dos
      // `/auth/refresh` en paralelo con la misma cookie.
      // Sesión de soporte abierta desde el panel admin: usa su token tal cual.
      const impersonation = claimImpersonation();
      if (impersonation.status === 'active') {
        setAccessToken(impersonation.session.accessToken);
        setBootstrapping(false);
        return;
      }
      if (impersonation.status === 'ended') {
        setAccessToken(null);
        leaveImpersonation();
        return;
      }
      const warning = pendingSupportWarning();
      if (warning) {
        setSupportElsewhere(warning);
        return;
      }
      try {
        const token = await performRefresh();
        if (cancelled) return;
        setOffline(false);
        if (!token) {
          setAccessToken(null);
          router.replace(expiredLoginUrl());
          return;
        }
        rememberOwnTab();
        setAccessToken(token);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof RefreshUnavailableError) {
          setOffline(true);
          return;
        }
        setAccessToken(null);
        router.replace(expiredLoginUrl());
      } finally {
        if (!cancelled) {
          setBootstrapping(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
    // Se repite solo al reintentar tras quedarse sin conexión.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  // La sesión se ha perdido con el panel abierto: al inicio de sesión (y vuelta
  // a la misma pantalla), en vez de quedarse cargando sin fin.
  useEffect(() => {
    if (sessionLost) router.replace(expiredLoginUrl());
  }, [sessionLost, router]);

  // Sin conexión: reintenta al volver la red y cada 10 s.
  useEffect(() => {
    if (!offline) return;
    window.addEventListener('online', retry);
    const timer = window.setInterval(retry, 10_000);
    return () => {
      window.removeEventListener('online', retry);
      window.clearInterval(timer);
    };
  }, [offline, retry]);

  if (supportElsewhere) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 px-6 text-center">
        <Eye className="size-8 text-violet-600" aria-hidden />
        <p className="font-medium">Esta pestaña no es de la sesión de soporte</p>
        <p className="max-w-sm text-sm text-muted-foreground">
          Hay una sesión de soporte abierta en {supportElsewhere}, pero solo vale en su pestaña.
          Para seguir allí, vuelve a ella. Si continúas aquí entrarás en tu propia cuenta y lo que
          cambies se cambiará en ella.
        </p>
        <Button variant="outline" onClick={enterOwnAccount}>
          Entrar en mi cuenta
        </Button>
      </div>
    );
  }

  if (offline && !accessToken) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 px-6 text-center">
        <WifiOff className="size-8 text-muted-foreground" />
        <p className="font-medium">Sin conexión</p>
        <p className="max-w-xs text-sm text-muted-foreground">
          No se puede conectar con el servidor. Tu sesión sigue abierta: en cuanto vuelva la
          conexión entrarás sin tener que iniciar sesión.
        </p>
        <Button variant="outline" onClick={retry}>
          Reintentar
        </Button>
      </div>
    );
  }

  // Hasta tener sesión rehidratada no montamos la app (evita la ráfaga de 401).
  // Si el refresh falló, `router.replace('/login')` ya está en marcha y este
  // loader se desmonta al navegar.
  if (isBootstrapping || !accessToken) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return <>{children}</>;
}
