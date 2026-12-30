import {
  isRecoveryWriteAllowed,
  recoveryReadOnlyEnabled,
  recoveryReadOnlyGuard,
} from '../recovery-mode';

function run(method: string, path: string) {
  const req = { method, path } as never;
  const res = {
    setHeader: jest.fn(),
    status: jest.fn().mockReturnThis(),
    json: jest.fn(),
  };
  const next = jest.fn();
  recoveryReadOnlyGuard(req, res as never, next);
  return { res, next };
}

describe('RECOVERY_READ_ONLY', () => {
  describe('interpretación de la variable (fail-closed)', () => {
    it('ausente, vacía o "false" = desactivado', () => {
      expect(recoveryReadOnlyEnabled({})).toBe(false);
      expect(recoveryReadOnlyEnabled({ RECOVERY_READ_ONLY: '' })).toBe(false);
      expect(recoveryReadOnlyEnabled({ RECOVERY_READ_ONLY: 'false' })).toBe(false);
    });

    it('"true" o cualquier valor distinto de "false" = activo', () => {
      expect(recoveryReadOnlyEnabled({ RECOVERY_READ_ONLY: 'true' })).toBe(true);
      expect(recoveryReadOnlyEnabled({ RECOVERY_READ_ONLY: 'yes' })).toBe(true);
    });
  });

  describe('qué se permite', () => {
    it.each([
      ['GET', '/v1/customers'],
      ['HEAD', '/v1/invoices'],
      ['OPTIONS', '/v1/anything'],
      ['GET', '/s/guardalo'],
      ['POST', '/v1/auth/login'],
      ['POST', '/auth/refresh'],
      ['POST', '/v1/admin/auth/login'],
      ['POST', '/admin/auth/2fa/challenge'],
    ])('%s %s pasa', (method, path) => {
      expect(isRecoveryWriteAllowed(method, path)).toBe(true);
    });
  });

  describe('qué se bloquea (503 y sin llamar al siguiente handler)', () => {
    it.each([
      ['POST', '/webhooks/stripe'],
      ['POST', '/v1/webhooks/redsys'],
      ['POST', '/v1/public/move-in/book/guardalo'],
      ['POST', '/v1/customers'],
      ['PATCH', '/v1/contracts/1'],
      ['DELETE', '/v1/customers/1'],
      ['POST', '/v1/admin/tenants/1/saas-payments/manual'],
      ['POST', '/v1/admin/auth/password/forgot'],
      ['POST', '/v1/auth/register'],
      ['POST', '/v1/auth/password/forgot'],
      ['POST', '/v1/access/devices/1/open'],
      ['POST', '/v1/access/verify'],
      ['POST', '/gateway/heartbeat'],
    ])('%s %s responde 503 recovery_read_only', (method, path) => {
      const { res, next } = run(method, path);
      expect(next).not.toHaveBeenCalled();
      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '3600');
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'recovery_read_only' }),
      );
    });

    it('no se deja pasar una ruta de login con sufijo', () => {
      expect(isRecoveryWriteAllowed('POST', '/v1/auth/login/extra')).toBe(false);
      expect(isRecoveryWriteAllowed('POST', '/v1/auth/loginx')).toBe(false);
    });
  });
});
