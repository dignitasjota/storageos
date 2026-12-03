import { describe, expect, it } from 'vitest';

import {
  SIGNATURE_IMAGE_MAX_CHARS,
  SignatureImageSchema,
  isSignatureImageDataUrl,
} from './signature-image';

describe('SignatureImageSchema', () => {
  it('admite PNG y JPEG en base64', () => {
    expect(SignatureImageSchema.safeParse('data:image/png;base64,iVBORw0KGgo=').success).toBe(true);
    expect(SignatureImageSchema.safeParse('data:image/jpeg;base64,/9j/4AAQ').success).toBe(true);
  });

  it('rechaza SVG, direcciones externas y texto con comillas', () => {
    for (const v of [
      'data:image/svg+xml;base64,PHN2Zz4=',
      'https://example.com/firma.png',
      'data:image/png;base64,AAA" onerror="x',
      'data:image/png,iVBOR',
    ]) {
      expect(SignatureImageSchema.safeParse(v).success).toBe(false);
      expect(isSignatureImageDataUrl(v)).toBe(false);
    }
  });

  it('rechaza una firma que pasa del máximo con un mensaje claro', () => {
    const big = `data:image/png;base64,${'A'.repeat(SIGNATURE_IMAGE_MAX_CHARS)}`;
    const r = SignatureImageSchema.safeParse(big);
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.message).toMatch(/ocupa demasiado/);
    expect(isSignatureImageDataUrl(big)).toBe(false);
  });
});
