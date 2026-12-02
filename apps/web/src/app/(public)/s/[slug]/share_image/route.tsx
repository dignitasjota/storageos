import { renderTenantShareImage } from '../share-image';

// Satori descarga el logo en el servidor y se comprueba por DNS (runtime Node).
export const runtime = 'nodejs';
// Se rehace como mucho cada hora (la portada cambia poco).
export const revalidate = 3600;

/**
 * Imagen para redes de la web del negocio en una dirección fija:
 * `https://<dominio>/share_image` (o `/s/<slug>/share_image`). El nombre lleva
 * un guion bajo, que ningún local puede tener, así que no choca con ninguna
 * ficha (`/<local>`).
 */
export async function GET(_req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return renderTenantShareImage(slug);
}
