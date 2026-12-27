import { createHash } from 'node:crypto';

import { deriveLinkKeys, type LinkKeys, type LinkSecrets } from '../../common/crypto/link-keys';

/**
 * Clave de los enlaces de vista previa del blog de TrasterOS. Se firma con el
 * mismo formato que la vista previa de las landings
 * (`common/marketing/promo-preview-token.ts`), pero con otra clave derivada:
 * un enlace de una landing no abre una entrada del blog ni al revés.
 */
export function platformBlogPreviewKey(secrets: LinkSecrets): LinkKeys {
  return deriveLinkKeys(secrets, (s) =>
    createHash('sha256').update(`platform-blog-preview:v1:${s}`).digest(),
  );
}
