import { timingSafeEqual } from 'node:crypto';

import { revalidatePath, revalidateTag } from 'next/cache';
import { NextResponse } from 'next/server';

import { PLATFORM_WEB_TAG } from '@/lib/platform-web-tag';

/**
 * Revalidación on-demand de una web pública: la de un tenant (`slug`) o la de
 * trasteros.pro (`scope: 'platform'`). La API lo llama al guardar cambios (si
 * no, tardaría la ventana de `revalidate` en verse). Protegido con un secreto
 * compartido: `REVALIDATE_SECRET` o `INTERNAL_API_TOKEN` (el mismo en API y web).
 */
export async function POST(req: Request): Promise<NextResponse> {
  const secrets = [process.env.REVALIDATE_SECRET, process.env.INTERNAL_API_TOKEN].filter(
    (s): s is string => !!s,
  );
  if (secrets.length === 0) {
    // Sin secreto configurado, no se admite (evita un endpoint abierto).
    return NextResponse.json({ error: 'not_configured' }, { status: 503 });
  }

  let body: { slug?: unknown; scope?: unknown; secret?: unknown } | null;
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  }

  const given = body?.secret;
  if (typeof given !== 'string' || !secrets.some((s) => sameSecret(s, given))) {
    return NextResponse.json({ error: 'forbidden' }, { status: 401 });
  }
  if (body?.scope === 'platform') {
    revalidateTag(PLATFORM_WEB_TAG);
    return NextResponse.json({ revalidated: true, scope: 'platform' });
  }
  const slug = body?.slug;
  if (typeof slug !== 'string' || slug.length === 0) {
    return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  }

  // `layout` revalida el segmento y todo lo anidado → cubre /s/[slug] y
  // /s/[slug]/[facility] (y el dominio propio, que reescribe a /s/[slug]).
  revalidatePath(`/s/${slug}`, 'layout');
  return NextResponse.json({ revalidated: true, slug });
}

function sameSecret(expected: string, given: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}
