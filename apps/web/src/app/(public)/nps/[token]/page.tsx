'use client';

import { CheckCircle2, Loader2 } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import type { PublicNpsSurveyDto } from '@storageos/shared';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { ApiError, apiFetch } from '@/lib/auth/api';

type Failure = 'invalid' | 'closed' | 'retry';

/** Qué le decimos a quien no pudo cargar o enviar (un fallo pasajero no es un enlace roto). */
function failureOf(err: unknown): Failure {
  if (err instanceof ApiError) {
    if (err.statusCode === 404) return 'invalid';
    if (err.body.code === 'survey_closed') return 'closed';
  }
  return 'retry';
}

/** La nota (0-10) del enlace de un clic del correo, si la trae. */
function quickScore(): number | null {
  if (typeof window === 'undefined') return null;
  const raw = new URLSearchParams(window.location.search).get('s');
  if (raw == null || !/^\d{1,2}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 0 && n <= 10 ? n : null;
}

/** Encuesta de satisfacción de TrasterOS (enlace del correo, sin sesión). */
export default function PlatformNpsPage() {
  const { token } = useParams<{ token: string }>();
  const [info, setInfo] = useState<PublicNpsSurveyDto | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [score, setScore] = useState<number | null>(null);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  // La nota que llega del correo (?s=0..10) se registra al abrir la página.
  const [quick, setQuick] = useState<number | null>(null);
  const quickDone = useRef(false);
  const path = `/public/platform-nps/${encodeURIComponent(token)}`;

  function load() {
    setFailure(null);
    apiFetch<PublicNpsSurveyDto>(path, { requiresAuth: false })
      .then(async (i) => {
        const q = quickScore();
        if (q != null && !quickDone.current && !i.closed) {
          quickDone.current = true;
          try {
            // Se registra desde el navegador, no al abrir el enlace: un antivirus que lo precarga no contesta por nadie.
            i = await apiFetch<PublicNpsSurveyDto>(path, {
              method: 'POST',
              requiresAuth: false,
              json: { score: q },
            });
            setQuick(q);
          } catch {
            // Sin registrar: queda seleccionada y se envía con el botón.
            i = { ...i, score: q };
          }
        }
        setInfo(i);
        if (i.score != null) setScore(i.score);
        // Al cambiar la nota no se pierde lo que ya escribió.
        if (i.comment) setComment(i.comment);
      })
      .catch((err: unknown) => setFailure(failureOf(err)));
  }

  useEffect(load, [path]);

  async function submit() {
    if (score == null) return;
    setBusy(true);
    setSendError(null);
    try {
      setInfo(
        await apiFetch<PublicNpsSurveyDto>(path, {
          method: 'POST',
          requiresAuth: false,
          // Siempre se manda el comentario (vacío = lo borra): lo escrito es lo que queda.
          json: { score, comment: comment.trim() },
        }),
      );
      setDone(true);
    } catch (err) {
      const f = failureOf(err);
      // Lo escrito se conserva: solo un enlace roto o una encuesta cerrada sustituyen el formulario.
      if (f === 'retry') {
        setSendError(
          err instanceof ApiError && err.statusCode === 429
            ? 'Demasiados intentos seguidos. Espera un minuto y vuelve a pulsar «Enviar».'
            : 'No hemos podido guardar tu respuesta. Comprueba tu conexión y vuelve a pulsar «Enviar»: lo que has escrito sigue aquí.',
        );
      } else {
        setFailure(f);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-muted/30">
      <header className="border-b bg-background">
        <div className="mx-auto flex h-14 max-w-xl items-center px-4">
          <span className="text-lg font-semibold tracking-tight">TrasterOS</span>
        </div>
      </header>
      <div className="mx-auto w-full max-w-xl flex-1 px-4 py-8 sm:py-12">
        <Card>
          <CardHeader>
            <CardTitle>Tu opinión sobre TrasterOS</CardTitle>
            {info && !done && !info.closed && (
              <p className="text-sm text-muted-foreground">Respondes por {info.tenantName}.</p>
            )}
          </CardHeader>
          <CardContent className="space-y-5">
            {failure === 'invalid' ? (
              <p className="text-sm text-muted-foreground">
                Este enlace no es válido. Si crees que es un error, escríbenos desde tu panel de
                TrasterOS.
              </p>
            ) : failure === 'closed' ? (
              <p className="text-sm text-muted-foreground">
                Esta encuesta ya está cerrada. ¡Gracias!
              </p>
            ) : failure === 'retry' ? (
              <div className="space-y-3 text-sm">
                <p className="text-muted-foreground">
                  No hemos podido cargar la encuesta. Puede ser un fallo pasajero.
                </p>
                <Button variant="outline" onClick={load}>
                  Reintentar
                </Button>
              </div>
            ) : !info ? (
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            ) : done ? (
              <p className="flex items-center gap-2 text-sm">
                <CheckCircle2 className="size-5 text-emerald-600" /> ¡Gracias! Hemos recibido tu
                respuesta.
              </p>
            ) : info.closed ? (
              <p className="text-sm text-muted-foreground">
                Esta encuesta ya está cerrada. ¡Gracias!
              </p>
            ) : (
              <>
                {quick != null && (
                  <p
                    role="status"
                    className="flex items-center gap-2 rounded-md border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-200"
                  >
                    <CheckCircle2 className="size-4 shrink-0" /> Hemos registrado tu nota: {quick}.
                    Si quieres, cuéntanos por qué o cámbiala.
                  </p>
                )}
                <p className="whitespace-pre-line text-sm">{info.question}</p>
                <div>
                  <div className="grid grid-cols-6 gap-2 sm:grid-cols-11 sm:gap-1">
                    {Array.from({ length: 11 }, (_, n) => (
                      <button
                        key={n}
                        type="button"
                        aria-pressed={score === n}
                        aria-label={`Nota ${n}`}
                        onClick={() => setScore(n)}
                        className={`h-11 min-w-11 rounded-md border text-sm font-medium tabular-nums sm:h-10 sm:min-w-0 ${score === n ? 'border-primary bg-primary text-primary-foreground' : 'hover:bg-muted'}`}
                      >
                        {n}
                      </button>
                    ))}
                  </div>
                  <div className="mt-1 flex justify-between text-xs text-muted-foreground">
                    <span>0 · Nada probable</span>
                    <span>10 · Muy probable</span>
                  </div>
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="nps-comment" className="text-sm font-medium">
                    ¿Qué podríamos mejorar? (opcional)
                  </label>
                  <Textarea
                    id="nps-comment"
                    rows={4}
                    maxLength={2000}
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                  />
                </div>
                {info.answered && (
                  <p className="text-xs text-muted-foreground">
                    Ya respondiste; puedes cambiar tu respuesta.
                  </p>
                )}
                {sendError && (
                  <p role="alert" className="text-sm text-destructive">
                    {sendError}
                  </p>
                )}
                <Button disabled={score == null || busy} onClick={() => void submit()}>
                  {busy ? 'Enviando…' : 'Enviar'}
                </Button>
              </>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
