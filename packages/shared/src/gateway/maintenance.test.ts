import { describe, expect, it } from 'vitest';

import {
  GATEWAY_MAINTENANCE_MAX_SLOTS,
  SSH_PUBLIC_KEY_REGEX,
  WIREGUARD_KEY_REGEX,
  maintenanceAddresses,
} from './maintenance';

describe('maintenanceAddresses', () => {
  it('reparte dos direcciones por hueco sin tocar la del hub', () => {
    expect(maintenanceAddresses(0)).toEqual({ gateway: '10.99.0.2', technician: '10.99.0.3' });
    expect(maintenanceAddresses(1)).toEqual({ gateway: '10.99.0.4', technician: '10.99.0.5' });
    expect(maintenanceAddresses(127)).toEqual({ gateway: '10.99.1.0', technician: '10.99.1.1' });
  });

  it('el último hueco cabe en la red y uno más no', () => {
    const last = maintenanceAddresses(GATEWAY_MAINTENANCE_MAX_SLOTS - 1);
    expect(last.technician).toMatch(/^10\.99\.\d+\.\d+$/);
    expect(() => maintenanceAddresses(GATEWAY_MAINTENANCE_MAX_SLOTS)).toThrow();
    expect(() => maintenanceAddresses(-1)).toThrow();
  });
});

describe('claves', () => {
  it('acepta claves WireGuard de 32 bytes y rechaza el resto', () => {
    expect(WIREGUARD_KEY_REGEX.test('YAnz5TF+lXXJte14tji3zlMNq+hd2rYUIgJBgB3fBmk=')).toBe(true);
    expect(WIREGUARD_KEY_REGEX.test('YAnz5TF+lXXJte14tji3zlMNq+hd2rYUIgJBgB3fBml=')).toBe(false);
    expect(WIREGUARD_KEY_REGEX.test('corta=')).toBe(false);
  });

  it('acepta una clave SSH de una línea y rechaza opciones o saltos', () => {
    expect(SSH_PUBLIC_KEY_REGEX.test('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMq jota@mac')).toBe(
      true,
    );
    expect(SSH_PUBLIC_KEY_REGEX.test('command="sh" ssh-ed25519 AAAAC3Nza')).toBe(false);
    expect(SSH_PUBLIC_KEY_REGEX.test('ssh-ed25519 AAAA jota\nssh-ed25519 BBBB')).toBe(false);
  });
});
