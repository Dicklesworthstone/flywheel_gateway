/**
 * URL Security Utility Tests
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { LookupAddress, LookupAllOptions } from "node:dns";
import * as dns from "node:dns/promises";
import {
  assertSafeExternalUrl,
  fetchSafeExternalUrl,
  isPrivateNetworkUrl,
} from "../url-security";

describe("isPrivateNetworkUrl", () => {
  describe("localhost variants", () => {
    test("blocks localhost", () => {
      expect(isPrivateNetworkUrl("http://localhost/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://localhost:8080/api")).toBe(true);
      expect(isPrivateNetworkUrl("https://localhost/api")).toBe(true);
    });

    test("blocks 127.0.0.1", () => {
      expect(isPrivateNetworkUrl("http://127.0.0.1/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://127.0.0.1:3000/api")).toBe(true);
    });

    test("blocks entire 127.0.0.0/8 loopback range", () => {
      expect(isPrivateNetworkUrl("http://127.0.0.2/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://127.1.1.1/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://127.255.255.254/api")).toBe(true);
    });

    test("blocks IPv6 loopback", () => {
      expect(isPrivateNetworkUrl("http://[::1]/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://[::1]:8080/api")).toBe(true);
    });

    test("blocks .localhost subdomains", () => {
      expect(isPrivateNetworkUrl("http://api.localhost/test")).toBe(true);
      expect(isPrivateNetworkUrl("http://foo.bar.localhost/test")).toBe(true);
    });
  });

  describe("private IPv4 ranges", () => {
    test("blocks 10.x.x.x (10.0.0.0/8)", () => {
      expect(isPrivateNetworkUrl("http://10.0.0.1/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://10.255.255.255/api")).toBe(true);
    });

    test("blocks 172.16-31.x.x (172.16.0.0/12)", () => {
      expect(isPrivateNetworkUrl("http://172.16.0.1/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://172.31.255.255/api")).toBe(true);
      // Should NOT block 172.15.x.x or 172.32.x.x
      expect(isPrivateNetworkUrl("http://172.15.0.1/api")).toBe(false);
      expect(isPrivateNetworkUrl("http://172.32.0.1/api")).toBe(false);
    });

    test("blocks 192.168.x.x (192.168.0.0/16)", () => {
      expect(isPrivateNetworkUrl("http://192.168.0.1/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://192.168.255.255/api")).toBe(true);
    });

    test("blocks 169.254.x.x (link-local)", () => {
      expect(isPrivateNetworkUrl("http://169.254.169.254/latest")).toBe(true);
      expect(isPrivateNetworkUrl("http://169.254.0.1/api")).toBe(true);
    });

    test("blocks 0.0.0.0", () => {
      expect(isPrivateNetworkUrl("http://0.0.0.0/api")).toBe(true);
    });

    test("blocks the benchmarking range and embedded IPv4 at its boundaries", () => {
      expect(isPrivateNetworkUrl("http://198.18.0.0/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://198.18.255.255/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://198.19.0.0/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://198.19.255.255/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://198.17.255.255/api")).toBe(false);
      expect(isPrivateNetworkUrl("http://198.20.0.0/api")).toBe(false);
      expect(isPrivateNetworkUrl("http://[::ffff:198.18.0.0]/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://[64:ff9b::198.19.255.255]/api")).toBe(
        true,
      );
    });
  });

  describe("canonical IPv6 destinations", () => {
    test.each([
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "0:0:0:0:0:ffff:7f00:1",
      "::ffff:169.254.169.254",
      "::ffff:c0a8:101",
      "::127.0.0.1",
      "::ffff:0:127.0.0.1",
      "64:ff9b::127.0.0.1",
      "64:ff9b:1::a00:1",
      "fd00::1",
      "fe80::1",
      "fec0::1",
      "ff02::1",
      "2001:db8::1",
    ])("blocks private embedded and reserved address %s", (address) => {
      expect(isPrivateNetworkUrl(`http://[${address}]/metadata`)).toBe(true);
    });

    test.each([
      "::ffff:8.8.8.8",
      "::ffff:808:808",
      "64:ff9b::8.8.8.8",
      "2001:4860:4860::8888",
      "2606:4700:4700::1111",
    ])("preserves public IPv6 destination %s", (address) => {
      expect(isPrivateNetworkUrl(`https://[${address}]/webhook`)).toBe(false);
    });
  });

  describe("cloud metadata endpoints", () => {
    test("blocks metadata.google.internal", () => {
      expect(
        isPrivateNetworkUrl("http://metadata.google.internal/computeMetadata"),
      ).toBe(true);
    });

    test("blocks generic metadata hostname", () => {
      expect(isPrivateNetworkUrl("http://metadata/api")).toBe(true);
    });

    test("blocks .internal hostnames", () => {
      expect(isPrivateNetworkUrl("http://service.internal/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://foo.bar.internal/api")).toBe(true);
    });
  });

  describe("public URLs", () => {
    test("allows external public URLs", () => {
      expect(isPrivateNetworkUrl("https://api.example.com/webhook")).toBe(
        false,
      );
      expect(
        isPrivateNetworkUrl("https://hooks.slack.com/services/T00/B00"),
      ).toBe(false);
      expect(isPrivateNetworkUrl("https://api.github.com/repos")).toBe(false);
      expect(isPrivateNetworkUrl("http://8.8.8.8/api")).toBe(false);
    });

    test("allows public IP addresses", () => {
      expect(isPrivateNetworkUrl("http://1.2.3.4/api")).toBe(false);
      expect(isPrivateNetworkUrl("http://9.9.9.9/api")).toBe(false);
    });
  });

  describe("trailing-dot FQDN normalization", () => {
    test("blocks localhost with trailing dot", () => {
      expect(isPrivateNetworkUrl("http://localhost./api")).toBe(true);
      expect(isPrivateNetworkUrl("http://localhost.:8080/api")).toBe(true);
    });

    test("blocks private IPs with trailing dot", () => {
      expect(isPrivateNetworkUrl("http://127.0.0.1./api")).toBe(true);
      expect(isPrivateNetworkUrl("http://10.0.0.1./api")).toBe(true);
      expect(isPrivateNetworkUrl("http://192.168.1.1./api")).toBe(true);
    });

    test("blocks metadata endpoints with trailing dot", () => {
      expect(isPrivateNetworkUrl("http://metadata.google.internal./api")).toBe(
        true,
      );
      expect(isPrivateNetworkUrl("http://service.internal./api")).toBe(true);
    });

    test("allows public URLs with trailing dot", () => {
      expect(isPrivateNetworkUrl("https://example.com./api")).toBe(false);
      expect(isPrivateNetworkUrl("https://api.github.com./webhook")).toBe(
        false,
      );
    });
  });

  describe("edge cases", () => {
    test.each([
      "file:///etc/passwd",
      "data:text/plain,local-data",
      "ftp://example.com/file",
      "s3://example-bucket/object",
      "blob:https://example.com/id",
      "ws://example.com/socket",
    ])("rejects non-HTTP(S) URL %s", (url) => {
      expect(isPrivateNetworkUrl(url)).toBe(true);
    });
    test("blocks documentation/test ranges (TEST-NET)", () => {
      expect(isPrivateNetworkUrl("http://192.0.2.1/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://198.51.100.1/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://203.0.113.1/api")).toBe(true);
    });

    test("returns true for invalid URLs", () => {
      expect(isPrivateNetworkUrl("not-a-url")).toBe(true);
      expect(isPrivateNetworkUrl("")).toBe(true);
    });

    test("handles URLs with credentials", () => {
      expect(isPrivateNetworkUrl("http://user:pass@localhost/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://user:pass@example.com/api")).toBe(
        false,
      );
    });

    test("handles URLs with ports", () => {
      expect(isPrivateNetworkUrl("http://192.168.1.1:8080/api")).toBe(true);
      expect(isPrivateNetworkUrl("http://example.com:8080/api")).toBe(false);
    });
  });
});

describe("assertSafeExternalUrl", () => {
  test("throws for private network URLs", () => {
    expect(() =>
      assertSafeExternalUrl("http://localhost/api", "webhook"),
    ).toThrow(/webhook URL blocked/i);
    expect(() =>
      assertSafeExternalUrl("http://10.0.0.1/api", "notification"),
    ).toThrow(/notification URL blocked/i);
  });

  test("does not throw for public URLs", () => {
    expect(() =>
      assertSafeExternalUrl("https://api.example.com/webhook", "webhook"),
    ).not.toThrow();
  });
});

// Narrow the overloaded runtime APIs to the signatures used by the transport.
// These aliases still refer to the original objects, so spies intercept real calls.
const resolver: {
  lookup: (
    hostname: string,
    options: LookupAllOptions,
  ) => Promise<LookupAddress[]>;
} = dns;
const transportTarget: {
  fetch: (
    input: string | URL | Request,
    options?: BunFetchRequestInit,
  ) => Promise<Response>;
} = globalThis;

describe("fetchSafeExternalUrl", () => {
  let lookup: ReturnType<typeof spyOn<typeof resolver, "lookup">>;
  let transport: ReturnType<typeof spyOn<typeof transportTarget, "fetch">>;

  beforeEach(() => {
    lookup = spyOn(resolver, "lookup").mockResolvedValue([
      { address: "93.184.216.34", family: 4 },
    ]);
    transport = spyOn(transportTarget, "fetch").mockResolvedValue(
      new Response("accepted", { status: 202 }),
    );
  });

  afterEach(() => {
    transport.mockRestore();
    lookup.mockRestore();
  });

  test("pins the checked address while retaining Host, TLS identity, headers and body", async () => {
    const response = await fetchSafeExternalUrl(
      "https://receiver.example.com:8443/path?kind=alert",
      {
        method: "POST",
        headers: {
          Host: "untrusted.invalid",
          Authorization: "Bearer test-token",
        },
        body: "payload",
      },
    );
    expect(response.status).toBe(202);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith("receiver.example.com", {
      all: true,
      verbatim: true,
    });
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, options] = transport.mock.calls[0]!;
    expect(url).toBe("https://93.184.216.34:8443/path?kind=alert");
    const headers = new Headers(options?.headers);
    expect(headers.get("host")).toBe("receiver.example.com:8443");
    expect(headers.get("authorization")).toBe("Bearer test-token");
    expect(options?.body).toBe("payload");
    expect(options?.tls).toEqual({
      serverName: "receiver.example.com",
      rejectUnauthorized: true,
    });
    expect(options?.redirect).toBe("manual");
  });

  test.each([
    "file:///etc/passwd",
    "http://[::ffff:127.0.0.1]/private",
    "http://169.254.169.254/latest/meta-data/",
    "https://user:password@receiver.example.com/webhook",
  ])("blocks unsafe literal %s before DNS or transport", async (url) => {
    await expect(fetchSafeExternalUrl(url)).rejects.toThrow(/blocked/);
    expect(lookup).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  test.each([
    { addresses: [{ address: "127.0.0.1", family: 4 }] },
    { addresses: [{ address: "::ffff:169.254.169.254", family: 6 }] },
    {
      addresses: [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.1", family: 4 },
      ],
    },
    { addresses: [{ address: "fd00::1", family: 6 }] },
    { addresses: [] },
  ])("rejects private, mixed, or empty DNS answers", async ({ addresses }) => {
    lookup.mockResolvedValue([...addresses]);
    await expect(
      fetchSafeExternalUrl("https://receiver.example.com/webhook"),
    ).rejects.toThrow(/DNS resolved/);
    expect(transport).not.toHaveBeenCalled();
  });

  test("fails closed on DNS failure without a hostname retry", async () => {
    lookup.mockRejectedValue(new Error("DNS lookup failed"));
    await expect(
      fetchSafeExternalUrl("https://receiver.example.com/webhook"),
    ).rejects.toThrow(/DNS lookup failed/);
    expect(transport).not.toHaveBeenCalled();
  });

  test("supports a public IPv6 answer and literal without resolving the literal again", async () => {
    lookup.mockResolvedValue([{ address: "2606:4700:4700::1111", family: 6 }]);
    await fetchSafeExternalUrl("https://receiver.example.com/webhook");
    expect(transport.mock.calls[0]?.[0]).toBe(
      "https://[2606:4700:4700::1111]/webhook",
    );
    await fetchSafeExternalUrl("https://[2606:4700:4700::1111]/webhook");
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  test.each([
    301, 302, 303, 307, 308,
  ])("rejects %i redirects without contacting the next destination", async (status) => {
    transport.mockResolvedValue(
      new Response(null, {
        status,
        headers: { Location: "http://127.0.0.1/private" },
      }),
    );
    await expect(
      fetchSafeExternalUrl("https://receiver.example.com/webhook", {
        method: "POST",
        body: "secret-payload",
      }),
    ).rejects.toThrow(/redirects are not allowed/);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  test("bounds DNS lookup by the caller's abort signal", async () => {
    const resolution = Promise.withResolvers<LookupAddress[]>();
    lookup.mockImplementation(() => resolution.promise);
    const controller = new AbortController();
    const request = fetchSafeExternalUrl(
      "https://receiver.example.com/webhook",
      { signal: controller.signal },
    );
    controller.abort(new Error("Request deadline reached"));
    await expect(request).rejects.toThrow("Request deadline reached");
    resolution.resolve([{ address: "93.184.216.34", family: 4 }]);
    await Promise.resolve();
    expect(transport).not.toHaveBeenCalled();
  });

  test("does not resolve or send an already cancelled request", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      fetchSafeExternalUrl("https://receiver.example.com/webhook", {
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(lookup).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  test("rejects ambient proxies that could undo address pinning", async () => {
    const previous = process.env["HTTPS_PROXY"];
    process.env["HTTPS_PROXY"] = "http://proxy.invalid:8080";
    try {
      await expect(
        fetchSafeExternalUrl("https://receiver.example.com/webhook"),
      ).rejects.toThrow(/direct connection/);
      expect(lookup).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env["HTTPS_PROXY"];
      else process.env["HTTPS_PROXY"] = previous;
    }
  });

  test("native HTTP transport never follows a redirect to a private receiver", async () => {
    transport.mockRestore();
    const nativeFetch = globalThis.fetch;
    let privateRequests = 0;
    const receiver = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request): Response {
        if (new URL(request.url).pathname === "/private") {
          privateRequests++;
          return new Response("private data");
        }
        return Response.redirect(new URL("/private", receiver.url));
      },
    });
    transport = spyOn(transportTarget, "fetch").mockImplementation(
      (input, options) => {
        // Map the already checked public address to a local test receiver only
        // at the transport boundary. Native fetch still enforces redirect mode.
        expect(String(input)).toBe("http://93.184.216.34/start");
        return nativeFetch(new URL("/start", receiver.url), options);
      },
    );
    try {
      await expect(
        fetchSafeExternalUrl("http://receiver.example.com/start", {
          method: "POST",
          body: "private payload",
        }),
      ).rejects.toThrow(/redirects are not allowed/);
      expect(privateRequests).toBe(0);
      expect(transport).toHaveBeenCalledTimes(1);
    } finally {
      await receiver.stop(true);
    }
  });

  test("native HTTPS verifies the original hostname when dialing a checked address", async () => {
    // Public, test-only key/certificate for the local receiver. Never used by
    // the application; trusting it below must not disable hostname validation.
    const key = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgpHrwlRfaRuaYPnw6
qOibzML7PbLwbp3L2ygzVwFNM/ShRANCAASufg5RIEnzH2R6VQj77BS5sWdKZdzn
RdKunPRG0NvTdnnuBWMeKql8r+q7lnz484LqYa+hJLh/3GqV7WuS55ht
-----END PRIVATE KEY-----`;
    const certificate = `-----BEGIN CERTIFICATE-----
MIIBtDCCAVqgAwIBAgIUTYP/FIMVywaSl1RoWduLQyMq+lEwCgYIKoZIzj0EAwIw
HzEdMBsGA1UEAwwUcmVjZWl2ZXIuZXhhbXBsZS5jb20wHhcNMjYxMjAyMjI0MTIx
WhcNMzYxMTI5MjI0MTIxWjAfMR0wGwYDVQQDDBRyZWNlaXZlci5leGFtcGxlLmNv
bTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABK5+DlEgSfMfZHpVCPvsFLmxZ0pl
3OdF0q6c9EbQ29N2ee4FYx4qqXyv6ruWfPjzguphr6EkuH/capXta5LnmG2jdDBy
MB0GA1UdDgQWBBQ668DARhrjKjQUCIQIyPPSSfGlVTAfBgNVHSMEGDAWgBQ668DA
RhrjKjQUCIQIyPPSSfGlVTAPBgNVHRMBAf8EBTADAQH/MB8GA1UdEQQYMBaCFHJl
Y2VpdmVyLmV4YW1wbGUuY29tMAoGCCqGSM49BAMCA0gAMEUCIQDxbymnnDemdtoy
KjZ3B0dATB5jtbTh3mkQ/RhtergKHwIgF1aRSLAEORkUVWbGWVJSve2U7kmEmagL
Lk4hu7UuxGs=
-----END CERTIFICATE-----`;
    transport.mockRestore();
    const nativeFetch = globalThis.fetch;
    const receiver = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { key, cert: certificate },
      fetch: (request) => new Response(request.headers.get("Host")),
    });
    transport = spyOn(transportTarget, "fetch").mockImplementation(
      (input, options) => {
        expect(String(input)).toBe("https://93.184.216.34/webhook");
        return nativeFetch(new URL("/webhook", receiver.url), {
          ...options,
          tls: { ...options?.tls, ca: certificate },
        });
      },
    );
    try {
      const response = await fetchSafeExternalUrl(
        "https://receiver.example.com/webhook",
      );
      expect(await response.text()).toBe("receiver.example.com");
      await expect(
        fetchSafeExternalUrl("https://different.example.com/webhook"),
      ).rejects.toThrow();
    } finally {
      await receiver.stop(true);
    }
  });
});
