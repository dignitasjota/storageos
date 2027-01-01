import { create } from 'zustand';

interface AuthState {
  /** Access token JWT en memoria (RAM). Se pierde al recargar la pagina,
   *  y se recupera via /auth/refresh con la cookie httpOnly. */
  accessToken: string | null;
  /** `true` mientras se intenta recuperar el access token al cargar la app. */
  isBootstrapping: boolean;
  /** La sesión se ha perdido con la aplicación abierta (no se ha cerrado a propósito). */
  sessionLost: boolean;

  setAccessToken: (token: string | null) => void;
  setBootstrapping: (value: boolean) => void;
  clear: () => void;
  /** Ya no se puede renovar la sesión. */
  expire: () => void;
}

export const useAuthStore = create<AuthState>((set) => ({
  accessToken: null,
  isBootstrapping: true,
  sessionLost: false,
  setAccessToken: (token) => set({ accessToken: token, sessionLost: false }),
  setBootstrapping: (value) => set({ isBootstrapping: value }),
  clear: () => set({ accessToken: null, sessionLost: false }),
  expire: () => set((s) => ({ accessToken: null, sessionLost: s.accessToken !== null })),
}));
