import { parseInlineLinks } from '@storageos/shared';
import Link from 'next/link';
import { Fragment } from 'react';

/**
 * Texto de una página de la web de TrasterOS con sus enlaces internos
 * (`[texto](/ruta)`, SEO web M8). Lo que no es un enlace interno sale tal cual.
 */
export function LinkedText({ text }: { text: string }) {
  return (
    <>
      {parseInlineLinks(text).map((seg, i) =>
        seg.href ? (
          <Link
            key={i}
            href={seg.href}
            className="font-medium text-primary underline-offset-4 hover:underline"
          >
            {seg.text}
          </Link>
        ) : (
          <Fragment key={i}>{seg.text}</Fragment>
        ),
      )}
    </>
  );
}
