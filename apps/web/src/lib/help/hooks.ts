import {
  codeHelpTopicDtos,
  HELP_TOPICS,
  type HelpTopicDto,
  type ReportHelpMissInput,
} from '@storageos/shared';
import { useMutation, useQuery } from '@tanstack/react-query';

import { apiFetch } from '../auth/api';

/** Las guías que vienen con la aplicación: lo que se enseña si el API falla. */
const FALLBACK: HelpTopicDto[] = codeHelpTopicDtos(HELP_TOPICS);

export const helpTopicsKey = ['help-topics'] as const;

export interface UseHelpTopics {
  /** Las guías (las del código mientras no llegan o si el API falla). */
  topics: HelpTopicDto[];
  /** Aún no se sabe qué guías hay; no se enseña nada que pueda estar oculto. */
  isLoading: boolean;
  /** El API falló y lo que se enseña es solo lo que viene con la aplicación. */
  isFallback: boolean;
  /** Identificadores de las guías que de verdad ve el tenant (null si no se sabe). */
  loadedIds: ReadonlySet<string> | null;
  refetch: () => void;
}

/**
 * Guías de «Cómo funciona» (las del código con lo cambiado desde el panel
 * admin). Mientras cargan no se enseñan las del código (podrían estar
 * ocultas o corregidas); si el API falla, sí, con el aviso de `isFallback`.
 */
export function useHelpTopics(): UseHelpTopics {
  const query = useQuery({
    queryKey: helpTopicsKey,
    queryFn: () => apiFetch<HelpTopicDto[]>('/help-topics'),
    // Un minuto: un cambio del super admin se nota pronto (el API cachea 30 s).
    staleTime: 60_000,
    retry: 1,
  });
  const data = query.data;
  const isFallback = !data && query.isError;
  return {
    topics: data ?? (isFallback ? FALLBACK : []),
    isLoading: !data && !query.isError,
    isFallback,
    loadedIds: data ? new Set(data.map((t) => t.id)) : null,
    refetch: () => void query.refetch(),
  };
}

/**
 * Avisa de lo que no se ha encontrado (búsqueda sin resultado, pantalla sin
 * guía) para que el equipo de TrasterOS sepa qué guía escribir. Nunca falla
 * hacia el usuario.
 */
export function useReportHelpMiss() {
  return useMutation({
    mutationFn: (input: ReportHelpMissInput) =>
      apiFetch<void>('/help-topics/misses', { method: 'POST', json: input }),
    onError: () => undefined,
  });
}
