/**
 * SSRF guard for the web tools: validates URLs before requests and blocks
 * addresses that resolve into private or reserved networks, so the agent cannot
 * be talked into probing internal services or cloud metadata endpoints.
 *
 * Validation and connection use the same DNS result: assertSafeUrl returns the
 * resolved address set, and pinnedLookup feeds it to the HTTP client so a
 * later rebind of the hostname cannot redirect the socket.
 */

import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";

/** Maximum number of redirect hops fetch follows on its own. */
export const MAX_REDIRECTS = 5;

/** A URL that passed the guard, together with the addresses it resolved to. */
export interface SafeTarget {
	url: URL;
	/** Every address the hostname resolved to during validation. */
	addresses: LookupAddress[];
}

// Blocked IPv4 ranges: [network, prefix bits]. Covers loopback, private,
// link-local (including the cloud metadata endpoint 169.254.169.254),
// carrier-grade NAT, and this-host networks.
const IPV4_BLOCKED: readonly (readonly [string, number])[] = [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
];

// Blocked IPv6 ranges: unspecified, loopback, unique local, link-local, multicast.
const IPV6_BLOCKED: readonly (readonly [string, number])[] = [
	["::", 128],
	["::1", 128],
	["fc00::", 7],
	["fe80::", 10],
	["ff00::", 8],
];

const IPV4_BITS = 32n;
const IPV6_BITS = 128n;

// `::ffff:0:0/96` (IPv4-mapped) and `64:ff9b::/96` (NAT64): the low 32 bits are
// an IPv4 address, so the decision must be made on that address. Checked as
// `value >> 32` so the dotted and hex spellings are treated identically.
const IPV4_MAPPED_HIGH = 0xffffn;
const NAT64_HIGH = 0x0064ff9b0000000000000000n;

function parseIPv4(ip: string): bigint | undefined {
	const parts = ip.split(".");
	if (parts.length !== 4) return undefined;
	let value = 0n;
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return undefined;
		const octet = Number(part);
		if (octet > 255) return undefined;
		value = (value << 8n) | BigInt(octet);
	}
	return value;
}

function parseIPv6(ip: string): bigint | undefined {
	const doubleColon = ip.indexOf("::");
	let head: string[];
	let tail: string[];
	if (doubleColon === -1) {
		const groups = ip.split(":");
		if (groups.length !== 8) return undefined;
		head = groups;
		tail = [];
	} else {
		head = ip.slice(0, doubleColon).split(":").filter(Boolean);
		tail = ip.slice(doubleColon + 2).split(":").filter(Boolean);
		if (head.length + tail.length > 7) return undefined;
	}
	let value = 0n;
	for (const group of head) {
		if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return undefined;
		value = (value << 16n) | BigInt(parseInt(group, 16));
	}
	// "::" fills zero groups between head and tail.
	value <<= BigInt(8 - head.length - tail.length) * 16n;
	for (const group of tail) {
		if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return undefined;
		value = (value << 16n) | BigInt(parseInt(group, 16));
	}
	return value;
}

/** The IPv4 address embedded in an IPv4-mapped or NAT64 IPv6 address. */
function embeddedIPv4(value: bigint): bigint | undefined {
	const high = value >> 32n;
	if (high === IPV4_MAPPED_HIGH || high === NAT64_HIGH) return value & 0xffffffffn;
	return undefined;
}

/** True when `ip` falls into a private or reserved network range. */
export function isPrivateAddress(ip: string): boolean {
	// IPv4-mapped IPv6 (::ffff:10.0.0.1) is judged as the embedded IPv4 address.
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
	if (mapped) {
		const v4 = parseIPv4(mapped[1]);
		return v4 !== undefined && isPrivateIPv4(v4);
	}
	if (ip.includes(":")) {
		const value = parseIPv6(ip);
		if (value === undefined) return false;
		// `[::ffff:127.0.0.1]` is normalized by the URL parser to `::ffff:7f00:1`,
		// so the dotted regex above never sees it; decide on the embedded IPv4.
		const v4 = embeddedIPv4(value);
		if (v4 !== undefined) return isPrivateIPv4(v4);
		return isBlocked(value, IPV6_BITS, IPV6_BLOCKED);
	}
	const value = parseIPv4(ip);
	return value !== undefined && isPrivateIPv4(value);
}

function isPrivateIPv4(value: bigint): boolean {
	return isBlocked(value, IPV4_BITS, IPV4_BLOCKED);
}

function isBlocked(value: bigint, bits: bigint, ranges: readonly (readonly [string, number])[]): boolean {
	for (const [network, prefix] of ranges) {
		const base = ipToBigInt(network);
		if (base === undefined) continue;
		const mask = ((1n << BigInt(prefix)) - 1n) << (bits - BigInt(prefix));
		if ((value & mask) === (base & mask)) return true;
	}
	return false;
}

function ipToBigInt(network: string): bigint | undefined {
	return network.includes(":") ? parseIPv6(network) : parseIPv4(network);
}

/**
 * A net-style lookup function that answers with the addresses captured during
 * validation, whatever hostname it is asked for. Fed into the HTTP client's
 * connect options, it pins the connection to the verified address set: after
 * the check, DNS can rebind freely and the socket still opens the same IP.
 */
export function pinnedLookup(addresses: LookupAddress[]) {
	return (_hostname: string, _options: unknown, callback: (err: Error | null, address: LookupAddress[] | string) => void): void => {
		callback(null, addresses);
	};
}

/**
 * Validate a raw URL for fetching: only http/https, a non-empty public host,
 * and every address the hostname resolves to must be outside private networks.
 * Returns the URL plus the resolved addresses so the caller can pin them into
 * the connection (see pinnedLookup). Throws with a message meant to be
 * surfaced to the model.
 */
export async function assertSafeUrl(raw: string): Promise<SafeTarget> {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`Invalid URL: ${raw}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(`Blocked URL: only http and https are allowed, got ${url.protocol}`);
	}
	// IPv6 literals keep their brackets in URL.hostname.
	const hostname = url.hostname.replace(/^\[|\]$/g, "");
	if (!hostname) {
		throw new Error("Blocked URL: empty hostname");
	}
	if (hostname === "localhost" || hostname.endsWith(".localhost")) {
		throw new Error("Blocked URL: localhost is not allowed");
	}
	// IP literals are checked directly so a private literal is blocked even if
	// the resolver is unavailable or lies; the literal itself is the pinned
	// address set, since there is nothing to resolve.
	if (hostname.includes(":") || parseIPv4(hostname) !== undefined) {
		if (isPrivateAddress(hostname)) {
			throw new Error(`Blocked URL: private or reserved address (${hostname})`);
		}
		return { url, addresses: [{ address: hostname, family: hostname.includes(":") ? 6 : 4 }] };
	}

	let addresses: LookupAddress[];
	try {
		addresses = await lookup(hostname, { all: true });
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		throw new Error(`DNS resolution failed for ${hostname}: ${reason}`);
	}
	if (addresses.length === 0) {
		throw new Error(`DNS resolution returned no addresses for ${hostname}`);
	}
	for (const { address } of addresses) {
		if (isPrivateAddress(address)) {
			throw new Error(
				`Blocked URL: ${hostname} resolves to a private or reserved address (${address})`,
			);
		}
	}
	return { url, addresses };
}
