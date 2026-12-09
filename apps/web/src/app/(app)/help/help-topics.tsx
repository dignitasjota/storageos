'use client';

import {
  FEATURE_LABELS,
  HELP_EXEMPT_ROUTES,
  HELP_TOPIC_GROUPS,
  helpSearchWords,
  helpStepParts,
  searchHelpTopics,
  toEmbedVideoUrl,
  type HelpTopicDto,
} from '@storageos/shared';
import { Bot, Loader2, PlayCircle, Search } from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';

import { HelpHighlight } from '@/components/help/help-highlight';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useFeatures, useHasFeature, useHasPermission, useMe } from '@/lib/auth/hooks';
import { useHelpTopics, useReportHelpMiss } from '@/lib/help/hooks';
import { PLANS_HREF, useRouteAccess } from '@/lib/navigation/route-access';

/**
 * Baja hasta la guía del ancla (`/help#domiciliacion`). Las guías llegan
 * después de comprobar la sesión y de pedirlas al API (las creadas desde el
 * panel no están en el código), así que se espera a que estén pintadas: se
 * baja en cuanto existe la guía del ancla, una sola vez por ancla. Si la guía
 * no existe (oculta o borrada), no se hace nada.
 */
function useScrollToHash(ready: boolean, topicIds: string) {
  const done = useRef<string | null>(null);
  useEffect(() => {
    if (!ready) return;
    const scroll = () => {
      const id = decodeURIComponent(window.location.hash.slice(1));
      if (!id || done.current === id) return;
      requestAnimationFrame(() => {
        const el = document.getElementById(id);
        if (!el) return;
        done.current = id;
        el.scrollIntoView({ block: 'start' });
      });
    };
    const onHashChange = () => {
      done.current = null;
      scroll();
    };
    scroll();
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [ready, topicIds]);
}

/**
 * La búsqueda vive en la dirección (`/help?q=fianza`): se mantiene al recargar
 * y se puede compartir. Se escribe sin recargar la página y conservando el
 * ancla.
 */
function useSearchInUrl(): [string, (value: string) => void] {
  const searchParams = useSearchParams();
  const fromUrl = searchParams.get('q') ?? '';
  const [search, setSearch] = useState(fromUrl);
  const lastWritten = useRef(fromUrl);

  // Si la dirección cambia desde fuera (otro enlace a `/help?q=…`), manda ella.
  useEffect(() => {
    if (fromUrl !== lastWritten.current) {
      lastWritten.current = fromUrl;
      setSearch(fromUrl);
    }
  }, [fromUrl]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const q = search.trim();
      if (q === lastWritten.current) return;
      lastWritten.current = q;
      const query = q ? `?q=${encodeURIComponent(q)}` : '';
      const url = `${window.location.pathname}${query}${window.location.hash}`;
      window.history.replaceState(window.history.state, '', url);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [search]);

  return [search, setSearch];
}

/** Guías por temas con buscador. */
export function HelpTopics() {
  const [search, setSearch] = useSearchInUrl();
  const { topics: allTopics, isLoading, isFallback, refetch } = useHelpTopics();
  const access = useRouteAccess();
  const me = useMe();
  const features = useFeatures();
  const hasAssistant = useHasFeature('ai_assistant');
  const canUseAssistant = useHasPermission('ai:use');
  const canSeePlans = access(PLANS_HREF).allowed;
  const words = useMemo(() => helpSearchWords(search), [search]);
  const topics = useMemo(() => searchHelpTopics(allTopics, search), [allTopics, search]);
  const knownGroups = HELP_TOPIC_GROUPS as readonly string[];
  const groups = [
    ...HELP_TOPIC_GROUPS.filter((g) => topics.some((t) => t.group === g)),
    ...new Set(topics.map((t) => t.group).filter((g) => !knownGroups.includes(g))),
  ];
  useScrollToHash(!isLoading, allTopics.map((t) => t.id).join(','));
  const question = search.trim();
  const report = useReportHelpMiss();
  const searchParams = useSearchParams();
  const from = searchParams.get('from');
  const [requested, setRequested] = useState(false);
  const noResults = !isLoading && allTopics.length > 0 && topics.length === 0 && !!question;

  // Una búsqueda sin resultado se apunta una vez (cuando se deja de escribir).
  const reported = useRef(new Set<string>());
  useEffect(() => {
    if (!noResults || reported.current.has(question)) return;
    const timer = window.setTimeout(() => {
      reported.current.add(question);
      report.mutate({ kind: 'search', query: question });
    }, 1200);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noResults, question]);

  // Llega desde el «?» de una pantalla sin guía.
  const fromPath = from && /^\/[a-zA-Z0-9/_-]{0,100}$/.test(from) ? from : null;
  const missingGuide =
    fromPath !== null &&
    !isLoading &&
    !HELP_EXEMPT_ROUTES.some(
      (r) =>
        fromPath === r.replace(/\/\[id\]$/, '') ||
        fromPath.startsWith(`${r.replace(/\/\[id\]$/, '')}/`),
    );
  useEffect(() => {
    if (!missingGuide || !fromPath || reported.current.has(`route:${fromPath}`)) return;
    reported.current.add(`route:${fromPath}`);
    report.mutate({ kind: 'route', query: fromPath });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missingGuide, fromPath]);

  return (
    <div className="space-y-6">
      <div className="relative max-w-md">
        <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          type="search"
          aria-label="Buscar en las guías"
          placeholder="Buscar: fianza, remesa, Veri*Factu…"
          className="pl-9"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      {missingGuide && fromPath && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 rounded-md border bg-muted/40 px-3 py-2 text-sm"
        >
          <span>Esta pantalla todavía no tiene guía. Busca arriba lo que quieres hacer</span>
          {requested ? (
            <span className="text-muted-foreground">Gracias, lo hemos apuntado.</span>
          ) : (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setRequested(true);
                report.mutate({ kind: 'route', query: fromPath, requested: true });
              }}
            >
              Pedir una guía de esta pantalla
            </Button>
          )}
        </div>
      )}
      {isFallback && (
        <p
          role="status"
          className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200"
        >
          No se han podido cargar las últimas guías; se enseñan las que vienen con la aplicación.{' '}
          <button type="button" className="underline" onClick={refetch}>
            Reintentar
          </button>
        </p>
      )}
      {isLoading && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
          <Loader2 className="size-4 animate-spin" aria-hidden />
          Cargando las guías…
        </p>
      )}
      {!isLoading && allTopics.length === 0 && (
        <p className="text-sm text-muted-foreground">
          Todavía no hay guías publicadas.{' '}
          <Link href="/support" className="text-primary hover:underline">
            Escríbenos
          </Link>{' '}
          si necesitas ayuda.
        </p>
      )}
      {!isLoading && allTopics.length > 0 && topics.length === 0 && (
        <div className="space-y-3 text-sm text-muted-foreground">
          <p>No hay ninguna guía sobre eso.</p>
          {hasAssistant && canUseAssistant && question ? (
            <div className="flex flex-wrap items-center gap-3">
              <Button asChild size="sm">
                <Link href={`/assistant?q=${encodeURIComponent(question)}`}>
                  <Bot className="size-4" aria-hidden />
                  Preguntar al asistente
                </Link>
              </Button>
              <span>
                o{' '}
                <Link href="/support" className="text-primary hover:underline">
                  pregúntanos
                </Link>
                .
              </span>
            </div>
          ) : (
            <p>
              <Link href="/support" className="text-primary hover:underline">
                Pregúntanos
              </Link>
              .
            </p>
          )}
        </div>
      )}
      {groups.map((group) => (
        <section key={group} className="space-y-3">
          <h2 className="text-lg font-semibold">{group}</h2>
          <div className="grid gap-4 lg:grid-cols-2">
            {topics
              .filter((t) => t.group === group)
              .map((topic) => (
                <HelpTopicCard
                  key={topic.id}
                  topic={topic}
                  words={words}
                  access={access}
                  notInPlan={!!me.data && !!topic.feature && !features.includes(topic.feature)}
                  canSeePlans={canSeePlans}
                />
              ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function HelpTopicCard({
  topic,
  words,
  access,
  notInPlan,
  canSeePlans,
}: {
  topic: HelpTopicDto;
  /** Palabras buscadas (se resaltan). */
  words: string[];
  access: ReturnType<typeof useRouteAccess>;
  /** Lo que explica la guía necesita una función que su plan no incluye. */
  notInPlan: boolean;
  canSeePlans: boolean;
}) {
  // Enlaces a páginas sin permiso: fuera. A funciones de fuera de su plan: avisados.
  const links = topic.links
    .map((l) => ({ ...l, access: access(l.href) }))
    .filter((l) => l.access.allowed);
  const showPlans = notInPlan || links.some((l) => l.access.missingFeature);

  return (
    <Card id={topic.id} className="scroll-mt-20">
      <CardHeader className="pb-2">
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          <span>
            <HelpHighlight text={topic.title} words={words} />
          </span>
          {notInPlan && (
            <Badge variant="outline" className="text-[10px] font-normal text-muted-foreground">
              No incluido en tu plan
            </Badge>
          )}
        </CardTitle>
        <CardDescription>
          <HelpHighlight text={topic.summary} words={words} />
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
          {topic.steps.map((s, i) => (
            <li key={i}>
              <HelpStep step={s} words={words} access={access} />
            </li>
          ))}
        </ol>
        <HelpTopicMedia topic={topic} />
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {links.map((l) =>
            l.access.missingFeature ? (
              <span key={l.href} className="text-muted-foreground">
                {l.label}{' '}
                <span className="text-xs">
                  — {FEATURE_LABELS[l.access.missingFeature]}: no incluido en tu plan
                </span>
              </span>
            ) : (
              <Link key={l.href} href={l.href} className="text-primary hover:underline">
                {l.label}
              </Link>
            ),
          )}
          {showPlans && canSeePlans && (
            <Link href={PLANS_HREF} className="text-primary hover:underline">
              Ver planes y extras
            </Link>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * Un paso de la guía: texto con `**negrita**` y enlaces `[texto](/pantalla)`.
 * Un enlace a una pantalla sin permiso o fuera del plan se queda en texto.
 */
function HelpStep({
  step,
  words,
  access,
}: {
  step: string;
  words: string[];
  access: ReturnType<typeof useRouteAccess>;
}) {
  return (
    <>
      {helpStepParts(step).map((part, i) => {
        if (part.kind === 'bold') {
          return (
            <strong key={i} className="font-semibold text-foreground">
              <HelpHighlight text={part.text} words={words} />
            </strong>
          );
        }
        if (part.kind === 'link') {
          const a = access(part.href);
          return a.allowed && !a.missingFeature ? (
            <Link key={i} href={part.href} className="text-primary hover:underline">
              <HelpHighlight text={part.text} words={words} />
            </Link>
          ) : (
            <span key={i}>
              <HelpHighlight text={part.text} words={words} />
            </span>
          );
        }
        return <HelpHighlight key={i} text={part.text} words={words} />;
      })}
    </>
  );
}

/**
 * Imagen o vídeo de la guía. El vídeo solo se carga al pulsar «Ver vídeo»
 * (para no meter varios reproductores de golpe) y solo si es de YouTube o
 * Vimeo.
 */
function HelpTopicMedia({ topic }: { topic: HelpTopicDto }) {
  const [playing, setPlaying] = useState(false);
  const video =
    topic.videoEmbedUrl && toEmbedVideoUrl(topic.videoEmbedUrl) ? topic.videoEmbedUrl : null;
  if (!topic.imageUrl && !video) return null;

  return (
    <div className="space-y-2">
      {topic.imageUrl && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={topic.imageUrl}
          alt={topic.title}
          loading="lazy"
          className="max-h-72 w-full rounded-md border object-contain"
        />
      )}
      {video &&
        (playing ? (
          <div className="aspect-video w-full overflow-hidden rounded-md border">
            <iframe
              src={video}
              title={`Vídeo: ${topic.title}`}
              className="size-full"
              allow="accelerometer; encrypted-media; gyroscope; picture-in-picture; fullscreen"
              allowFullScreen
              referrerPolicy="strict-origin-when-cross-origin"
            />
          </div>
        ) : (
          <Button type="button" variant="outline" size="sm" onClick={() => setPlaying(true)}>
            <PlayCircle className="size-4" aria-hidden />
            Ver vídeo
          </Button>
        ))}
    </div>
  );
}
