import { delicateAction, deviceLabel, networkKey } from '../account-notices.rules';

describe('avisos de cuenta: reglas', () => {
  it('el dispositivo es navegador y sistema, sin versiones', () => {
    const chrome = (v: number) =>
      `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`;
    expect(deviceLabel(chrome(130))).toBe('Chrome en Mac');
    expect(deviceLabel(chrome(131))).toBe(deviceLabel(chrome(130)));
    expect(
      deviceLabel(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari en iPhone');
    expect(deviceLabel('curl/8.7.1')).toBe('curl');
    expect(deviceLabel(undefined)).toBe('Dispositivo desconocido');
  });

  it('en IPv6 se compara la red; la IPv4, entera', () => {
    expect(networkKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(networkKey('2001:0DB8:0001:0002::1')).toBe('2001:db8:1:2::/64');
    expect(networkKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(networkKey('::ffff:198.51.100.7')).toBe('198.51.100.7');
    expect(networkKey('198.51.100.7')).toBe('198.51.100.7');
  });

  it('solo es delicado quitar la verificación en dos pasos, no ponerla', () => {
    const policy = (after: boolean) => ({
      changed: { requireAdminTwoFactor: { before: !after, after } },
    });
    expect(delicateAction('admin.security_settings.updated', policy(false))).not.toBeNull();
    expect(delicateAction('admin.security_settings.updated', policy(true))).toBeNull();
    expect(delicateAction('admin.sales.rep_two_factor_changed', { required: true })).toBeNull();
    expect(delicateAction('admin.tenant.anonymized', null)).toEqual({ download: false });
    expect(delicateAction('admin.finance.exported', null)).toEqual({ download: true });
    expect(delicateAction('admin.login.success', null)).toBeNull();
  });
});
