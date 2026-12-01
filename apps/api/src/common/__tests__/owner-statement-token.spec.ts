import {
  buildOwnerStatementToken,
  ownerStatementKey,
  ownerStatementPdfUrl,
  statementIdFromToken,
  verifyOwnerStatementToken,
} from '../owner-statement-token';

const KEY = ownerStatementKey('0'.repeat(64));
const TENANT = '0190a8e6-0000-7000-8000-000000000001';
const OTHER = '0190a8e6-0000-7000-8000-000000000002';
const STATEMENT = '0190a8e6-0000-7000-8000-0000000000aa';

describe('Enlace firmado de la liquidación en PDF', () => {
  it('vale para su liquidación y su negocio', () => {
    const token = buildOwnerStatementToken(KEY, TENANT, STATEMENT);
    expect(statementIdFromToken(token)).toBe(STATEMENT);
    expect(verifyOwnerStatementToken(KEY, token, TENANT)).toBe(true);
  });

  it('no vale para otro negocio, con otra clave ni cambiando la liquidación', () => {
    const token = buildOwnerStatementToken(KEY, TENANT, STATEMENT);
    expect(verifyOwnerStatementToken(KEY, token, OTHER)).toBe(false);
    expect(verifyOwnerStatementToken(ownerStatementKey('1'.repeat(64)), token, TENANT)).toBe(false);
    const changed = token.replace(STATEMENT, '0190a8e6-0000-7000-8000-0000000000bb');
    expect(verifyOwnerStatementToken(KEY, changed, TENANT)).toBe(false);
    // La clave es propia: un enlace de factura no sirve aquí.
    expect(statementIdFromToken('nada')).toBeNull();
  });

  it('la dirección cuelga del API, bajo /v1/public/owner-statements', () => {
    const url = ownerStatementPdfUrl('https://api.trasteros.pro/', KEY, TENANT, STATEMENT);
    expect(
      url.startsWith(`https://api.trasteros.pro/v1/public/owner-statements/${STATEMENT}.`),
    ).toBe(true);
    expect(url.endsWith('/pdf')).toBe(true);
  });
});
