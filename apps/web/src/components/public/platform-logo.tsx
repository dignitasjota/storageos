import Image from 'next/image';

import { logoImageProps } from '@/lib/images/logo';
import { DEFAULT_PLATFORM_ICON } from '@/lib/platform-website';

/**
 * Logo de la web de TrasterOS sobre fondo oscuro o de color: el subido desde el
 * panel admin o, si no hay, el isotipo blanco con el nombre.
 */
export function PlatformLogo({
  logoUrl,
  name = 'TrasterOS',
  className = 'h-8',
  maxWidthClass = 'max-w-[200px]',
  fallbackClassName,
}: {
  logoUrl: string | null;
  name?: string;
  className?: string;
  /** Ancho máximo del logo subido (los anchos con margen se ven pequeños). */
  maxWidthClass?: string;
  /** Alto del isotipo cuando no hay logo subido (por defecto, el de `className`). */
  fallbackClassName?: string;
}) {
  if (logoUrl) {
    return (
      // Redimensionado y en AVIF/WebP: el fichero original puede pesar cientos de KB.
      <Image
        src={logoUrl}
        alt={name}
        width={240}
        height={56}
        loading="eager"
        {...logoImageProps(logoUrl)}
        className={`${className} w-auto ${maxWidthClass} object-contain`}
      />
    );
  }
  return (
    <span className="flex items-center gap-2">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={DEFAULT_PLATFORM_ICON}
        alt=""
        aria-hidden
        className={`${fallbackClassName ?? className} w-auto`}
      />
      <span className="text-lg font-semibold tracking-tight text-white">{name}</span>
    </span>
  );
}
