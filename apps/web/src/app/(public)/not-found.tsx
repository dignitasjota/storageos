import { headers } from 'next/headers';

import {
  isNeutralRequest,
  PlatformNotFoundMain,
  TenantFacingNotFound,
} from '@/components/public/not-found-content';

/**
 * 404 de las páginas públicas cuando una página llama a `notFound()` (una
 * entrada del blog o una funcionalidad que no existe, un local, una landing…).
 *
 * Sin esta frontera dentro del layout público, Next no podía pintar la 404 de
 * la raíz en el servidor y respondía con un HTML vacío
 * (`<html id="__next_error__">`, sin `lang` ni `<h1>`) que se pintaba después
 * con JavaScript (SEO rev. 2). Las rutas que no casan con ninguna siguen en
 * `app/not-found.tsx`.
 *
 * Va dentro del layout público: en trasteros.pro ya pone cabecera y pie; en la
 * web de un negocio, la 404 lleva los de su plantilla.
 */
export default async function PublicNotFound() {
  const h = await headers();
  if (isNeutralRequest(h)) return <TenantFacingNotFound headers={h} />;
  return <PlatformNotFoundMain />;
}
