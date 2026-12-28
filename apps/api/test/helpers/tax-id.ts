import { isValidSpanishTaxId } from '@storageos/shared';

let next = 0;

/** CIF válido y distinto cada vez: un NIF solo puede emitir desde una cuenta. */
export function uniqueCompanyTaxId(): string {
  for (;;) {
    next += 1;
    const body = String(4_000_000 + next);
    for (let control = 0; control < 10; control += 1) {
      const cif = `B${body}${control}`;
      if (isValidSpanishTaxId(cif)) return cif;
    }
  }
}
