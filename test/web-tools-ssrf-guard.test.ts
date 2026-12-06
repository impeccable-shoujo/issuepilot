/** Tests for the SSRF guard: URL validation, private-range blocking, DNS-based checks. */

import { describe, expect, it, vi } from "vitest";
import { assertSafeUrl, isPrivateAddress, pinnedLookup } from "../src/web-tools/ssrf-guard.ts";

vi.mock("node:dns/promises", () => ({
	lookup: vi.fn(async (hostname: string) => {
		if (hostname === "internal.example.com") {
			return [
				{ address: "10.0.0.5", family: 4 },
				{ address: "93.184.216.34", family: 4 },
			];
		}
		if (hostname === "metadata.example.com") {
			return [{ address: "169.254.169.254", family: 4 }];
		}
		if (hostname === "v6private.example.com") {
			return [{ address: "fd12::1", family: 6 }];
		}
		return [{ address: "93.184.216.34", family: 4 }];
	}),
}));

describe("isPrivateAddress", () => {
	it("blocks private and reserved IPv4 ranges", () => {
		expect(isPrivateAddress("127.0.0.1")).toBe(true);
		expect(isPrivateAddress("10.0.0.5")).toBe(true);
		expect(isPrivateAddress("172.16.0.1")).toBe(true);
		expect(isPrivateAddress("172.31.255.255")).toBe(true);
		expect(isPrivateAddress("192.168.1.1")).toBe(true);
		expect(isPrivateAddress("169.254.169.254")).toBe(true);
		expect(isPrivateAddress("0.0.0.0")).toBe(true);
		expect(isPrivateAddress("100.64.0.1")).toBe(true);
		// Reserved / documentation / multicast / benchmarking ranges.
		expect(isPrivateAddress("192.0.0.1")).toBe(true);
		expect(isPrivateAddress("198.18.0.1")).toBe(true);
		expect(isPrivateAddress("224.0.0.1")).toBe(true);
		expect(isPrivateAddress("240.0.0.1")).toBe(true);
	});

	it("allows public IPv4 addresses", () => {
		expect(isPrivateAddress("93.184.216.34")).toBe(false);
		expect(isPrivateAddress("8.8.8.8")).toBe(false);
		expect(isPrivateAddress("172.32.0.1")).toBe(false);
	});

	it("blocks private IPv6 and IPv4-mapped IPv6", () => {
		expect(isPrivateAddress("::")).toBe(true);
		expect(isPrivateAddress("::1")).toBe(true);
		expect(isPrivateAddress("fe80::1")).toBe(true);
		expect(isPrivateAddress("fc00::1")).toBe(true);
		expect(isPrivateAddress("fd12::1")).toBe(true);
		expect(isPrivateAddress("ff02::1")).toBe(true);
		expect(isPrivateAddress("::ffff:127.0.0.1")).toBe(true);
		expect(isPrivateAddress("::FFFF:10.0.0.5")).toBe(true);
		// The URL parser normalizes a mapped literal to this hex form, so it must
		// be judged as the embedded IPv4 address.
		expect(isPrivateAddress("::ffff:7f00:1")).toBe(true);
		expect(isPrivateAddress("::ffff:c0a8:101")).toBe(true);
		expect(isPrivateAddress("::ffff:a00:5")).toBe(true);
		// NAT64 (64:ff9b::/96) embeds an IPv4 address too.
		expect(isPrivateAddress("64:ff9b::7f00:1")).toBe(true);
		expect(isPrivateAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
		expect(isPrivateAddress("::ffff:5db8:d822")).toBe(false);
		expect(isPrivateAddress("64:ff9b::808:808")).toBe(false);
	});

	it("returns false for malformed addresses", () => {
		expect(isPrivateAddress("not-an-ip")).toBe(false);
	});
});

describe("assertSafeUrl", () => {
	it("rejects invalid URLs", async () => {
		await expect(assertSafeUrl("not a url")).rejects.toThrow("Invalid URL");
	});

	it("rejects non-http protocols", async () => {
		await expect(assertSafeUrl("ftp://example.com/")).rejects.toThrow("only http and https");
		await expect(assertSafeUrl("file:///etc/passwd")).rejects.toThrow("only http and https");
	});

	it("rejects localhost and empty hostnames", async () => {
		await expect(assertSafeUrl("http://localhost/x")).rejects.toThrow("localhost");
		await expect(assertSafeUrl("http://sub.localhost/x")).rejects.toThrow("localhost");
	});

	it("rejects private IP literals without DNS round trips", async () => {
		await expect(assertSafeUrl("http://127.0.0.1/x")).rejects.toThrow("private or reserved");
		await expect(assertSafeUrl("http://10.0.0.5/")).rejects.toThrow("private or reserved");
		await expect(assertSafeUrl("http://[::1]/")).rejects.toThrow("private or reserved");
		await expect(
			assertSafeUrl("http://169.254.169.254/latest/meta-data/"),
		).rejects.toThrow("169.254.169.254");
		// What the URL parser actually hands to the guard for a mapped literal:
		// [::ffff:127.0.0.1] becomes ::ffff:7f00:1, not the dotted form.
		await expect(assertSafeUrl("http://[::ffff:127.0.0.1]/")).rejects.toThrow("private or reserved");
		await expect(assertSafeUrl("http://[::ffff:192.168.1.1]/")).rejects.toThrow("private or reserved");
		await expect(assertSafeUrl("http://[::]/")).rejects.toThrow("private or reserved");
		await expect(assertSafeUrl("http://[64:ff9b::7f00:1]/")).rejects.toThrow("private or reserved");
	});

	it("allows a public IPv4-mapped literal", async () => {
		const target = await assertSafeUrl("http://[::ffff:93.184.216.34]/page");
		expect(target.addresses).toEqual([{ address: "::ffff:5db8:d822", family: 6 }]);
	});

	it("rejects public-looking domains that resolve to private addresses", async () => {
		await expect(assertSafeUrl("http://internal.example.com/x")).rejects.toThrow(
			"resolves to a private or reserved address (10.0.0.5)",
		);
		await expect(assertSafeUrl("http://metadata.example.com/latest/meta-data/")).rejects.toThrow(
			"169.254.169.254",
		);
		await expect(assertSafeUrl("http://v6private.example.com/")).rejects.toThrow("fd12::1");
	});

	it("returns the parsed URL with the resolved addresses for public sites", async () => {
		const target = await assertSafeUrl("https://example.com/page");
		expect(target.url.hostname).toBe("example.com");
		expect(target.addresses).toEqual([{ address: "93.184.216.34", family: 4 }]);
	});

	it("pins IP literals as the address set without DNS", async () => {
		const target = await assertSafeUrl("http://93.184.216.34/page");
		expect(target.addresses).toEqual([{ address: "93.184.216.34", family: 4 }]);
	});
});

describe("pinnedLookup", () => {
	it("answers every lookup with the pinned addresses, whatever hostname it is asked for", async () => {
		const lookup = pinnedLookup([{ address: "93.184.216.34", family: 4 }]);
		await new Promise<void>((resolve) => {
			// Simulated rebinding: after validation, DNS now maps the name to a
			// different address — the pinned lookup must ignore it.
			lookup("attacker.example.com", {}, (err, result) => {
				expect(err).toBeNull();
				expect(result).toEqual([{ address: "93.184.216.34", family: 4 }]);
				resolve();
			});
		});
	});
});
