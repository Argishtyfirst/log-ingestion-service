import { isIPv6 } from 'node:net';

const IPV4_MAPPED = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

/**
 * The key a per-address limit is charged to: the IPv4 address, or the /64 prefix of an IPv6 address.
 * One network usually holds a whole /64, so limiting single IPv6 addresses would be trivial to dodge.
 */
export function clientAddressKey(ip: string | undefined): string {
    if (!ip) return 'unknown';

    // A dual-stack socket reports an IPv4 client as ::ffff:a.b.c.d.
    const mapped = IPV4_MAPPED.exec(ip);
    if (mapped) return mapped[1];

    const address = ip.split('%')[0];
    if (!isIPv6(address)) return ip;

    const [head, tail] = address.split('::');
    const headGroups = head ? head.split(':') : [];
    const tailGroups = tail ? tail.split(':') : [];
    const groups =
        tail === undefined
            ? headGroups
            : [...headGroups, ...Array<string>(8 - headGroups.length - tailGroups.length).fill('0'), ...tailGroups];

    const prefix = groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16));
    return `${prefix.join(':')}::/64`;
}
