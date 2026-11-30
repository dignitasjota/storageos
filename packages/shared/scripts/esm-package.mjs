/**
 * Marca la copia ESM (`dist/esm`) para el empaquetador de la web (SEO web M5).
 *
 * El paquete es `"type": "commonjs"` (lo cargan el API y el worker con
 * `require`) y webpack trata como CommonJS puro los `.js` de un paquete así:
 * no aceptaría `export`. Este `package.json` interior, sin `type`, hace que
 * webpack lea la copia ESM como módulo normal, y `sideEffects: false` le deja
 * quitar los módulos que la web no usa.
 */
import { writeFileSync } from 'node:fs';

writeFileSync(
  new URL('../dist/esm/package.json', import.meta.url),
  `${JSON.stringify({ sideEffects: false }, null, 2)}\n`,
);
