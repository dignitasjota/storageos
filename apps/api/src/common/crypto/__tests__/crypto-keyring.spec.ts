import { envSchema } from '../../../config/env.schema';
import { CryptoService } from '../crypto.service';

import { OLD, OLD_MASTER, TENANT } from './vectors';

const K2 = Buffer.alloc(32, 9).toString('base64');

function service(env: Record<string, string> = {}): CryptoService {
  const all: Record<string, string> = { MASTER_ENCRYPTION_KEY: OLD_MASTER, ...env };
  return new CryptoService({ get: (key: string) => all[key] } as never);
}

describe('CryptoService: anillo de claves', () => {
  it('lee lo cifrado con el formato anterior, con y sin contexto', () => {
    expect(service().decryptString(OLD.withAad, TENANT)).toBe('secreto de antes');
    expect(service().decryptString(OLD.noAad, TENANT)).toBe('sin contexto');
  });

  it('sin variables nuevas sigue escribiendo el formato anterior', () => {
    for (const env of [{}, { ENCRYPTION_KEYS: `k2:${K2}` }, { ENCRYPTION_ACTIVE_KEY: '' }]) {
      expect(service(env).encryptString('x', TENANT).split('.')).toHaveLength(3);
    }
  });

  it('descifra con la clave anterior y cifra con la nueva', () => {
    const ring = service({ ENCRYPTION_KEYS: `k2:${K2}`, ENCRYPTION_ACTIVE_KEY: 'k2' });
    expect(ring.decryptString(OLD.withAad, TENANT)).toBe('secreto de antes');
    expect(ring.isCurrent(OLD.withAad)).toBe(false);

    const moved = ring.reencryptString(OLD.withAad, TENANT);
    expect(moved.startsWith('v2.k2.')).toBe(true);
    expect(ring.decryptString(moved, TENANT)).toBe('secreto de antes');
    expect(() => ring.decryptString(moved, 'otro')).toThrow();

    // Vuelta atrás: con la maestra activa queda como lo lee la versión anterior.
    const back = service({ ENCRYPTION_KEYS: `k2:${K2}` }).reencryptString(moved, TENANT);
    expect(back.split('.')).toHaveLength(3);
    expect(service().decryptString(back, TENANT)).toBe('secreto de antes');
  });

  it('al cambiar de clave no añade ni quita el contexto', () => {
    const ring = service({ ENCRYPTION_KEYS: `k2:${K2}`, ENCRYPTION_ACTIVE_KEY: 'k2' });
    const moved = ring.reencryptString(OLD.noAad, 'contexto-equivocado');
    expect(ring.decryptString(moved)).toBe('sin contexto');
    expect(() => ring.reencryptString(OLD.withAad, 'contexto-equivocado')).toThrow();
  });

  it('rechaza una etiqueta recortada y una clave desconocida', () => {
    const [iv, tag, ct] = OLD.withAad.split('.') as [string, string, string];
    const short = Buffer.from(tag, 'base64url').subarray(0, 4).toString('base64url');
    expect(() => service().decryptString(`${iv}.${short}.${ct}`, TENANT)).toThrow();
    expect(() => service().decryptString(`v2.k9.${iv}.${tag}.${ct}`, TENANT)).toThrow(/k9/);
  });
});

describe('variables de claves', () => {
  const base = {
    DATABASE_URL: 'postgresql://a:b@localhost:5432/x',
    DATABASE_ADMIN_URL: 'postgresql://a:b@localhost:5432/x',
    JWT_ACCESS_SECRET: 'a'.repeat(32),
    JWT_2FA_PENDING_SECRET: 'b'.repeat(32),
    SUPER_ADMIN_JWT_SECRET: 'c'.repeat(32),
    MASTER_ENCRYPTION_KEY: OLD_MASTER,
    MINIO_ACCESS_KEY: 'access',
    MINIO_SECRET_KEY: 'secret',
  };
  const bad = (env: Record<string, string>): string[] => {
    const result = envSchema.safeParse({ ...base, ...env });
    return result.success ? [] : result.error.issues.map((i) => String(i.path[0]));
  };

  it('no son obligatorias y vacías valen', () => {
    expect(bad({})).toEqual([]);
    expect(
      bad({
        ENCRYPTION_KEYS: '',
        ENCRYPTION_ACTIVE_KEY: '',
        LINK_SIGNING_KEYS: '',
        LINK_SIGNING_ACCEPT_MASTER: '',
      }),
    ).toEqual([]);
  });

  it('mal escritas se dicen al arrancar', () => {
    expect(bad({ ENCRYPTION_KEYS: 'sin-id' })).toEqual(['ENCRYPTION_KEYS']);
    expect(bad({ ENCRYPTION_KEYS: `master:${K2}` })).toEqual(['ENCRYPTION_KEYS']);
    expect(bad({ ENCRYPTION_ACTIVE_KEY: 'k2' })).toEqual(['ENCRYPTION_ACTIVE_KEY']);
    expect(bad({ LINK_SIGNING_KEYS: 'corta' })).toEqual(['LINK_SIGNING_KEYS']);
  });
});
