'use client';

import { CheckCircle2, Loader2, Star } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';

import type { RateByLinkContextDto } from '@storageos/shared';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { apiFetch, ApiError } from '@/lib/auth/api';

/**
 * Valorar un ticket desde el correo. La nota del enlace solo se marca: se
 * envía con el botón (algunos filtros de correo abren los enlaces solos).
 */
export default function SupportRatingPage() {
  const { token } = useParams<{ token: string }>();
  const path = `/public/support-rating/${encodeURIComponent(token)}`;
  const [info, setInfo] = useState<RateByLinkContextDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [score, setScore] = useState(0);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    const wanted = Number(new URLSearchParams(window.location.search).get('score'));
    if (wanted >= 1 && wanted <= 5) setScore(wanted);
    apiFetch<RateByLinkContextDto>(path, { requiresAuth: false })
      .then(setInfo)
      .catch(() => setError('Este enlace no es válido.'));
  }, [path]);

  async function send() {
    setBusy(true);
    try {
      await apiFetch(path, {
        method: 'POST',
        requiresAuth: false,
        json: { score, ...(comment.trim() ? { comment: comment.trim() } : {}) },
      });
      setDone(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.body.message : 'No se pudo enviar.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-1 items-center justify-center bg-muted/30 px-4 py-12">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle className="text-lg">¿Cómo te hemos atendido?</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          {error ? (
            <p className="text-destructive">{error}</p>
          ) : !info ? (
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          ) : done || info.alreadyRated ? (
            <p className="flex items-start gap-2">
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600" />
              Gracias, ya tenemos tu valoración de «{info.subject}».
            </p>
          ) : !info.canRate ? (
            <p>Este ticket todavía no se puede valorar.</p>
          ) : (
            <>
              <p className="text-muted-foreground">Ticket «{info.subject}».</p>
              <div className="flex gap-1" role="radiogroup" aria-label="Nota">
                {[1, 2, 3, 4, 5].map((n) => (
                  <button
                    key={n}
                    type="button"
                    role="radio"
                    aria-checked={score === n}
                    aria-label={`${n} de 5`}
                    onClick={() => setScore(n)}
                    className="rounded p-1"
                  >
                    <Star
                      className={`size-8 ${n <= score ? 'fill-amber-400 text-amber-400' : 'text-muted-foreground'}`}
                    />
                  </button>
                ))}
              </div>
              <Textarea
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                rows={3}
                placeholder="¿Algo que quieras contarnos? (opcional)"
                aria-label="Comentario"
                className="text-base sm:text-sm"
              />
              <Button className="w-full" disabled={!score || busy} onClick={() => void send()}>
                Enviar valoración
              </Button>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
