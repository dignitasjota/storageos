import { compareVersions } from '../gateway-releases.service';

describe('compareVersions', () => {
  it('compara los números como números', () => {
    expect(compareVersions('1.10.0', '1.9.3')).toBeGreaterThan(0);
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
  });

  it('un sufijo va antes que la versión sin él', () => {
    expect(compareVersions('1.2.0-beta.1', '1.2.0')).toBeLessThan(0);
    expect(compareVersions('1.2.0', '1.2.0-rc.1')).toBeGreaterThan(0);
  });

  it('las partes del sufijo como en semver', () => {
    expect(compareVersions('1.2.0-beta.10', '1.2.0-beta.9')).toBeGreaterThan(0);
    expect(compareVersions('1.2.0-beta.2', '1.2.0-beta.10')).toBeLessThan(0);
    expect(compareVersions('1.2.0-alpha', '1.2.0-beta')).toBeLessThan(0);
    expect(compareVersions('1.2.0-beta', '1.2.0-beta.1')).toBeLessThan(0);
    expect(compareVersions('1.2.0-1', '1.2.0-alpha')).toBeLessThan(0);
    expect(compareVersions('1.2.0-rc.1', '1.2.0-beta.11')).toBeGreaterThan(0);
  });
});
