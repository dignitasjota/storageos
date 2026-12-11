import { BlockList, isIPv4, isIPv6 } from 'node:net';

import { normalizeIp } from './normalize-ip';

const INTERNAL = new BlockList();
INTERNAL.addSubnet('0.0.0.0', 8);
INTERNAL.addSubnet('10.0.0.0', 8);
INTERNAL.addSubnet('100.64.0.0', 10);
INTERNAL.addSubnet('127.0.0.0', 8);
INTERNAL.addSubnet('169.254.0.0', 16);
INTERNAL.addSubnet('172.16.0.0', 12);
INTERNAL.addSubnet('192.168.0.0', 16);
INTERNAL.addAddress('::', 'ipv6');
INTERNAL.addAddress('::1', 'ipv6');
INTERNAL.addSubnet('fc00::', 7, 'ipv6');
INTERNAL.addSubnet('fe80::', 10, 'ipv6');

/**
 * ¿Es una IP de fuera? Una interna (el proxy, la red de Docker, una VPN) puede
 * ser por la que llega todo el mundo: bloquearla dejaría fuera a todos.
 */
export function isPublicIp(value: string): boolean {
  const ip = normalizeIp(value);
  if (isIPv4(ip)) return !INTERNAL.check(ip);
  if (isIPv6(ip)) return !INTERNAL.check(ip, 'ipv6');
  return false;
}
