'use client';

import { unknownSeoVariables } from '@storageos/shared';

/**
 * Aviso bajo un texto con variables de dato real: lo que parece una variable y
 * no lo es (`{precio}`, `{promo}`…) se queda tal cual, con las llaves, en la web.
 */
export function UnknownVariablesWarning({ texts }: { texts: (string | null | undefined)[] }) {
  const unknown = [...new Set(texts.flatMap((t) => unknownSeoVariables(t)))];
  if (unknown.length === 0) return null;
  return (
    <p className="text-xs text-amber-600">
      {unknown.length === 1 ? 'Esta variable no existe' : 'Estas variables no existen'} y se verá
      tal cual en la web: {unknown.join(', ')}. Revisa cómo se escriben en la lista de abajo.
    </p>
  );
}
