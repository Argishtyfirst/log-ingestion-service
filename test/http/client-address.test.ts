import { describe, expect, it } from 'vitest';
import { clientAddressKey } from '../../src/http/client-address';

describe('clientAddressKey', () => {
    it.each([
        ['an IPv4 address', '203.0.113.7', '203.0.113.7'],
        ['an IPv4 client on a dual-stack socket', '::ffff:203.0.113.7', '203.0.113.7'],
        ['a full IPv6 address', '2001:0db8:85a3:0001:0000:8a2e:0370:7334', '2001:db8:85a3:1::/64'],
        ['a compressed IPv6 address', '2001:db8:85a3:1::7334', '2001:db8:85a3:1::/64'],
        ['an IPv6 address compressed inside the prefix', '2001:db8::1', '2001:db8:0:0::/64'],
        ['the IPv6 loopback', '::1', '0:0:0:0::/64'],
        ['a link-local address with a zone', 'fe80::1%en0', 'fe80:0:0:0::/64'],
        ['a missing address', undefined, 'unknown'],
        ['something that is not an address', 'not-an-ip', 'not-an-ip'],
    ])('maps %s to its key', (_name, ip, key) => {
        expect(clientAddressKey(ip)).toBe(key);
    });

    it('gives every address in one IPv6 /64 the same key, and a neighbouring /64 another', () => {
        const a = clientAddressKey('2001:db8:85a3:1::1');
        const b = clientAddressKey('2001:db8:85a3:1:ffff:ffff:ffff:ffff');
        const other = clientAddressKey('2001:db8:85a3:2::1');

        expect(a).toBe(b);
        expect(other).not.toBe(a);
    });
});
