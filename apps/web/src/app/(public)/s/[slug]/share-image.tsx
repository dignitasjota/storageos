/* eslint-disable @next/next/no-img-element -- Satori (next/og) pinta con <img>, no con next/image. */
import { promises as dns } from 'node:dns';

import {
  fillLandingTexts,
  isDisallowedIp,
  isIpLiteralHostname,
  parseExternalSiteUrl,
} from '@storageos/shared';
import { ImageResponse } from 'next/og';

import type { PublicLandingDto } from '@storageos/shared';

import { SERVER_API_URL, internalApiHeaders } from '@/lib/server-api';

/**
 * Imagen para redes (Open Graph / Twitter, 1200×630) de la web de un negocio.
 * La sirve `share_image/route.tsx` en una dirección fija (`<web>/share_image`)
 * que usan todas sus páginas: en su dominio propio, sin pasar por la
 * plataforma ni por una redirección (antes era la imagen por convención de
 * Next, con un nombre con sufijo que no se podía enlazar desde otras páginas).
 *
 * `next/og` (Satori) hace un fetch SERVER-SIDE del `<img src>` de abajo para
 * poder embeberlo como píxeles en el PNG — necesita el runtime Node para
 * poder validar por DNS antes (ver `isSafeImageUrl`).
 */
export const SHARE_IMAGE_SIZE = { width: 1200, height: 630 };
const size = SHARE_IMAGE_SIZE;

const API_URL = SERVER_API_URL;

// Fallback consistente con el resto del sitio (plantilla por defecto, onepage,
// /book, /sign, /portal/login) cuando el tenant no ha configurado su color.
const DEFAULT_BRAND_COLOR = '#2563EB';

async function getLanding(slug: string): Promise<PublicLandingDto | null> {
  try {
    const res = await fetch(`${API_URL}/public/landing/${encodeURIComponent(slug)}`, {
      headers: internalApiHeaders(),
      next: { revalidate: 60 },
    });
    if (!res.ok) return null;
    // Con las variables de dato real ya puestas: el titular nunca sale con llaves.
    return fillLandingTexts((await res.json()) as PublicLandingDto);
  } catch {
    return null;
  }
}

/**
 * El logo (`tenants.portal_logo_url`) ya se valida al guardarlo (SSRF:
 * `TenantSettingsService.updateBranding` en el backend), pero esta ruta
 * pública la ejercita cualquiera que visite `/s/[slug]` o cuyo crawler de
 * red social genere la vista previa del enlace — y Satori hace el fetch de
 * `src` server-side, no el navegador del visitante. Se re-valida aquí por
 * DNS (defensa contra rebinding: el dominio pudo resolver a una IP pública
 * al guardarse y a una privada ahora) antes de dejar que Satori lo toque; si
 * no es seguro, se degrada al placeholder en vez de bloquear la imagen
 * entera.
 */
async function isSafeImageUrl(url: string): Promise<boolean> {
  const check = parseExternalSiteUrl(url);
  if (!check.ok) return false;
  if (isIpLiteralHostname(check.hostname)) return !isDisallowedIp(check.hostname);
  try {
    const { address } = await dns.lookup(check.hostname);
    return !isDisallowedIp(address);
  } catch {
    return false;
  }
}

/** Tipos de logo que se incrustan en la imagen (los que se pueden subir). */
const LOGO_TYPES = ['image/png', 'image/jpeg'];
const LOGO_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Descarga el logo nosotros (sin seguir redirecciones: una redirección podría
 * llevar a una dirección interna que no se ha comprobado) y lo pasa a Satori
 * ya incrustado. Cualquier problema → sin logo.
 */
async function logoDataUrl(url: string): Promise<string | null> {
  if (!(await isSafeImageUrl(url))) return null;
  try {
    const res = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const type = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!LOGO_TYPES.includes(type)) return null;
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (declared > LOGO_MAX_BYTES) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > LOGO_MAX_BYTES) return null;
    return `data:${type};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

/** Tipos y tamaño de la imagen para redes que sube el negocio (los que admite la API). */
const OG_TYPES = ['image/png', 'image/jpeg'];
const OG_MAX_BYTES = 5 * 1024 * 1024;

/**
 * La imagen para redes que subió el negocio (SEO web F9), incrustada. La URL la
 * construye nuestra API con una clave de su carpeta en el almacenamiento de la
 * plataforma (no la escribe el negocio), así que no hace falta la comprobación
 * de DNS de los logos pegados. Sin redirecciones, con tiempo y tamaño máximos:
 * cualquier problema → la imagen generada de siempre.
 */
async function uploadedOgDataUrl(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const type = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!OG_TYPES.includes(type)) return null;
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (declared > OG_MAX_BYTES) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > OG_MAX_BYTES) return null;
    return `data:${type};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

function cities(data: PublicLandingDto): string {
  const set = [...new Set(data.facilities.map((f) => f.city).filter(Boolean))] as string[];
  return set.join(', ');
}

// Imagen Open Graph / Twitter (1200x630) por tenant: la que subió el negocio
// o, sin ella, una con su nombre, color y logo (white-label) en vez de la marca de TrasterOS — así el enlace
// compartido en redes/WhatsApp muestra el negocio del tenant, no el nuestro.
export async function renderTenantShareImage(slug: string): Promise<ImageResponse> {
  const data = await getLanding(slug);
  // Imagen elegida por el negocio (Configuración → Marca y SEO), recortada a
  // 1200×630 como hace la de la plataforma. Vale para la portada y para todas
  // las páginas de su web que no tienen una propia.
  const uploaded = data?.ogImageUrl ? await uploadedOgDataUrl(data.ogImageUrl) : null;
  if (uploaded) {
    return new ImageResponse(
      <img
        src={uploaded}
        alt=""
        width={size.width}
        height={size.height}
        style={{ width: '100%', height: '100%', objectFit: 'cover' }}
      />,
      { ...size },
    );
  }
  const brand = data?.brandColor ?? DEFAULT_BRAND_COLOR;
  const name = data?.tenantName ?? 'Trasteros';
  const where = data ? cities(data) : '';
  const headline = data?.webHeadline ?? `Trasteros${where ? ` en ${where}` : ''}`;
  const logoUrl = data?.logoUrl ? await logoDataUrl(data.logoUrl) : null;

  return new ImageResponse(
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        background: `linear-gradient(135deg, ${brand} 0%, #0f172a 100%)`,
        color: '#ffffff',
        padding: '72px',
        fontFamily: 'sans-serif',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '24px' }}>
        {logoUrl ? (
          <img
            src={logoUrl}
            alt=""
            width={90}
            height={90}
            style={{
              borderRadius: '18px',
              background: '#ffffff',
              objectFit: 'contain',
              padding: '8px',
            }}
          />
        ) : (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
              background: '#ffffff',
              borderRadius: '20px',
              padding: '22px 20px',
            }}
          >
            <div
              style={{ width: '70px', height: '10px', borderRadius: '5px', background: brand }}
            />
            <div
              style={{ width: '70px', height: '10px', borderRadius: '5px', background: brand }}
            />
            <div
              style={{ width: '44px', height: '10px', borderRadius: '5px', background: brand }}
            />
          </div>
        )}
        <div style={{ fontSize: '54px', fontWeight: 700, letterSpacing: '-2px' }}>{name}</div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
        <div style={{ fontSize: '58px', fontWeight: 700, lineHeight: 1.15, letterSpacing: '-2px' }}>
          {headline}
        </div>
        <div style={{ fontSize: '30px', color: '#e2e8f0', lineHeight: 1.3 }}>
          Consulta disponibilidad y precios · Reserva online en minutos
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', fontSize: '24px', color: '#cbd5e1' }}>
        <span>Creado con TrasterOS</span>
      </div>
    </div>,
    { ...size },
  );
}
