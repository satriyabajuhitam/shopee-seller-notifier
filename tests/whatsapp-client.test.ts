import { describe, expect, it } from "vitest";
import {
  LABELED_PII_PATTERN,
  redactWhatsAppSecrets as redactFromContracts,
  scrubPiiText,
} from "../src/core/contracts.js";
import type { FetchLike } from "../src/core/telegram-client.js";
import {
  buildBasicAuthHeader,
  classifyWhatsAppFailure,
  normalizeWhatsAppGatewayEndpoint,
  redactWhatsAppSecrets,
  sendWhatsAppMessage,
  WHATSAPP_BASE_BACKOFF_MS,
  WHATSAPP_MAX_ATTEMPTS,
} from "../src/core/whatsapp-client.js";

const BASE_NOW_MS = 1_732_680_000_000;

describe("Pure WhatsApp Gateway HTTP Client & Failure Classification", () => {
  it("[WA-01] sends POST <normalizedBaseUrl>/send/message with Basic Auth and JSON { phone, message }, returning typed metadata and redacted URL", async () => {
    const capturedCalls: Array<{
      url: string;
      method: string | undefined;
      headers: Record<string, string>;
      body: unknown;
    }> = [];

    const fetchImpl: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const rawHeaders = init?.headers;
      const headers: Record<string, string> = {};
      if (rawHeaders instanceof Headers) {
        rawHeaders.forEach((value, key) => {
          headers[key] = value;
        });
      } else if (rawHeaders && !Array.isArray(rawHeaders)) {
        for (const [key, value] of Object.entries(rawHeaders)) {
          if (value !== undefined) {
            headers[key] = value;
          }
        }
      }
      const parsedBody: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : null;

      capturedCalls.push({
        url,
        method: init?.method,
        headers,
        body: parsedBody,
      });

      return new Response(
        JSON.stringify({
          code: "SUCCESS",
          message: "Success",
          results: {
            message_id: "3EB0C767D097B7C7C030",
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    };

    const expectedToken = Buffer.from("admin:secret-pass-123", "utf8").toString("base64");
    expect(buildBasicAuthHeader("admin", "secret-pass-123")).toBe(
      `Basic ${expectedToken}`,
    );

    const messageText = [
      "🚨 ORDER INSTANT BARU",
      "- No. Pesanan: 261127D3T4TA0C",
      "- Kurir: GoSend Instant",
      "- Batas Pickup: Atur pickup dalam 58m 36d",
      "- Produk: Kopi Arabika 250g (x2)",
    ].join("\n");

    const result = await sendWhatsAppMessage(
      {
        gatewayUrl: "https://gateway.example.com",
        username: "admin",
        password: "secret-pass-123",
        phone: "120363000000000000@g.us",
        message: messageText,
      },
      fetchImpl,
    );

    expect(capturedCalls).toHaveLength(1);
    const call = capturedCalls[0];
    expect(call?.url).toBe("https://gateway.example.com/send/message");
    expect(call?.method).toBe("POST");
    expect(call?.headers["Content-Type"]).toBe("application/json");
    expect(call?.headers.Authorization).toBe(`Basic ${expectedToken}`);
    expect(call?.body).toEqual({
      phone: "120363000000000000@g.us",
      message: messageText,
    });

    expect(result).toEqual({
      ok: true,
      statusCode: 200,
      messageId: "3EB0C767D097B7C7C030",
      redactedUrl: "https://gateway.example.com/send/message",
    });

    // Non-JSON 204 No Content response still succeeds cleanly with messageId: null
    const noContentResult = await sendWhatsAppMessage(
      {
        gatewayUrl: "https://gateway.example.com/send/message",
        username: "admin",
        password: "secret-pass-123",
        phone: "120363000000000000@g.us",
        message: messageText,
      },
      async () => new Response(null, { status: 204 }),
    );
    expect(noContentResult).toEqual({
      ok: true,
      statusCode: 204,
      messageId: null,
      redactedUrl: "https://gateway.example.com/send/message",
    });
  });

  it("[WA-02] normalizes remote, subpath, trailing-slash, /send/message, and local gateway URLs without duplicating /send/message and omits Authorization when credentials are empty", async () => {
    expect(normalizeWhatsAppGatewayEndpoint("https://gateway.example.com")).toBe(
      "https://gateway.example.com/send/message",
    );
    expect(normalizeWhatsAppGatewayEndpoint("https://gateway.example.com/api///")).toBe(
      "https://gateway.example.com/api/send/message",
    );
    expect(
      normalizeWhatsAppGatewayEndpoint("https://gateway.example.com/api/send/message/"),
    ).toBe("https://gateway.example.com/api/send/message");
    expect(
      normalizeWhatsAppGatewayEndpoint("https://gateway.example.com/send/message"),
    ).toBe("https://gateway.example.com/send/message");
    expect(normalizeWhatsAppGatewayEndpoint("http://localhost:3000")).toBe(
      "http://localhost:3000/send/message",
    );
    expect(
      normalizeWhatsAppGatewayEndpoint("http://127.0.0.1:8080/api/send/message"),
    ).toBe("http://127.0.0.1:8080/api/send/message");
    expect(
      normalizeWhatsAppGatewayEndpoint("https://gateway.example.com:8443/my-send/message"),
    ).toBe("https://gateway.example.com:8443/my-send/message/send/message");

    // Insecure remote and credential-embedded URLs are rejected
    expect(normalizeWhatsAppGatewayEndpoint("http://gateway.example.com")).toBeNull();
    expect(normalizeWhatsAppGatewayEndpoint("http://localhost.evil.com")).toBeNull();
    expect(
      normalizeWhatsAppGatewayEndpoint("https://admin:secret@gateway.example.com"),
    ).toBeNull();
    expect(normalizeWhatsAppGatewayEndpoint("")).toBeNull();

    expect(buildBasicAuthHeader("", "")).toBeNull();
    expect(buildBasicAuthHeader("admin", "")).toBeNull();
    expect(buildBasicAuthHeader("", "secret")).toBeNull();
    expect(buildBasicAuthHeader("   ", "secret")).toBeNull();

    const urlsToTest = [
      {
        input: "https://gateway.example.com/api///",
        expectedUrl: "https://gateway.example.com/api/send/message",
      },
      {
        input: "https://gateway.example.com/api/send/message/",
        expectedUrl: "https://gateway.example.com/api/send/message",
      },
      {
        input: "http://localhost:3000",
        expectedUrl: "http://localhost:3000/send/message",
      },
      {
        input: "http://127.0.0.1:8080/api/send/message",
        expectedUrl: "http://127.0.0.1:8080/api/send/message",
      },
    ];

    for (const { input, expectedUrl } of urlsToTest) {
      let seenUrl = "";
      let seenHeaders: Record<string, string> = {};

      const result = await sendWhatsAppMessage(
        {
          gatewayUrl: input,
          username: "",
          password: "",
          phone: "628123456789",
          message: "Test without auth",
        },
        async (fetchInput, init) => {
          seenUrl = typeof fetchInput === "string" ? fetchInput : fetchInput.toString();
          const hdrs = init?.headers;
          if (hdrs && !(hdrs instanceof Headers) && !Array.isArray(hdrs)) {
            seenHeaders = { ...hdrs };
          }
          return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
        },
      );

      expect(result.ok).toBe(true);
      expect(seenUrl).toBe(expectedUrl);
      expect(seenHeaders["Content-Type"]).toBe("application/json");
      expect(Object.keys(seenHeaders).map((k) => k.toLowerCase())).not.toContain(
        "authorization",
      );
    }
  });

  it("[EDGE-WA-01] honors HTTP 429 Retry-After integer seconds, RFC HTTP-date, and JSON retry_after with max attempts = 3 and safe fallback on HTML 502 or unparseable Retry-After", async () => {
    expect(WHATSAPP_MAX_ATTEMPTS).toBe(3);
    expect(WHATSAPP_BASE_BACKOFF_MS).toBeGreaterThan(0);

    // 1. Integer seconds Retry-After header
    const sec429 = classifyWhatsAppFailure(
      429,
      JSON.stringify({ message: "Too many requests" }),
      1,
      {
        headers: new Headers({ "Retry-After": "25" }),
        requestUrl: "https://gateway.example.com/send/message",
      },
    );
    expect(sec429.kind).toBe("rate-limit");
    expect(sec429.statusCode).toBe(429);
    expect(sec429.retryable).toBe(true);
    expect(sec429.exhausted).toBe(false);
    expect(sec429.retryAfterSeconds).toBe(25);
    expect(sec429.retryDelayMs).toBeGreaterThanOrEqual(25_000);

    // 2. RFC HTTP-date Retry-After header
    const httpDateHeader = new Date(BASE_NOW_MS + 25_000).toUTCString();
    const date429 = classifyWhatsAppFailure(429, "Rate limited", 1, {
      headers: { "retry-after": httpDateHeader },
      nowMs: BASE_NOW_MS,
      requestUrl: "https://gateway.example.com/send/message",
    });
    expect(date429.kind).toBe("rate-limit");
    expect(date429.retryable).toBe(true);
    expect(date429.retryAfterSeconds).toBe(25);
    expect(date429.retryDelayMs).toBeGreaterThanOrEqual(25_000);

    // 3. JSON retry_after hint
    const json429 = classifyWhatsAppFailure(
      429,
      JSON.stringify({ error: "Rate limited", retry_after: 25 }),
      1,
      {
        requestUrl: "https://gateway.example.com/send/message",
      },
    );
    expect(json429.kind).toBe("rate-limit");
    expect(json429.retryable).toBe(true);
    expect(json429.retryAfterSeconds).toBe(25);
    expect(json429.retryDelayMs).toBeGreaterThanOrEqual(25_000);

    // 4. Safe upper bound clamping on extreme Retry-After values
    const clamped429 = classifyWhatsAppFailure(429, "", 1, {
      headers: new Headers({ "Retry-After": "99999999" }),
    });
    expect(clamped429.retryable).toBe(true);
    expect(clamped429.retryAfterSeconds).not.toBeNull();
    expect(clamped429.retryAfterSeconds).toBeLessThanOrEqual(86_400);
    expect(clamped429.retryDelayMs).toBeLessThanOrEqual(86_400_000);

    // 5. Enforces WHATSAPP_MAX_ATTEMPTS = 3 cap
    const attempt2 = classifyWhatsAppFailure(429, "", 2, {
      headers: new Headers({ "Retry-After": "25" }),
    });
    expect(attempt2.retryable).toBe(true);
    expect(attempt2.exhausted).toBe(false);
    expect(attempt2.retryDelayMs).toBe(25_000);

    const attempt3 = classifyWhatsAppFailure(429, "", WHATSAPP_MAX_ATTEMPTS, {
      headers: new Headers({ "Retry-After": "25" }),
    });
    expect(attempt3.retryable).toBe(false);
    expect(attempt3.exhausted).toBe(true);
    expect(attempt3.retryDelayMs).toBeNull();

    // 6. Missing, past, zero, or unparseable Retry-After falls back safely to bounded exponential backoff
    for (const badHeader of [undefined, "not-a-date", "0", "-5", new Date(BASE_NOW_MS - 5_000).toUTCString()]) {
      const fallback = classifyWhatsAppFailure(429, "", 2, {
        headers: badHeader !== undefined ? { "Retry-After": badHeader } : undefined,
        nowMs: BASE_NOW_MS,
      });
      expect(fallback.kind).toBe("rate-limit");
      expect(fallback.retryable).toBe(true);
      expect(fallback.retryAfterSeconds).toBeNull();
      expect(fallback.retryDelayMs).toBe(WHATSAPP_BASE_BACKOFF_MS * 2);
    }

    // 7. HTML HTTP 502 page in sendWhatsAppMessage avoids JSON parse crashes and uses bounded exponential backoff
    const html502Result = await sendWhatsAppMessage(
      {
        gatewayUrl: "https://gateway.example.com",
        phone: "120363000000000000@g.us",
        message: "Test HTML 502",
        attempt: 1,
      },
      async () =>
        new Response("<html><body><h1>502 Bad Gateway</h1></body></html>", {
          status: 502,
          headers: { "Content-Type": "text/html" },
        }),
    );

    expect(html502Result.ok).toBe(false);
    if (!html502Result.ok) {
      expect(html502Result.classification.kind).toBe("server-error");
      expect(html502Result.classification.statusCode).toBe(502);
      expect(html502Result.classification.retryable).toBe(true);
      expect(html502Result.classification.exhausted).toBe(false);
      expect(html502Result.classification.retryDelayMs).toBe(WHATSAPP_BASE_BACKOFF_MS);
      expect(html502Result.classification.diagnosticMessage).toContain(
        "non-JSON HTML gateway response",
      );
    }

    // 8. sendWhatsAppMessage honors Retry-After header from Response on HTTP 429
    const rateLimitResult = await sendWhatsAppMessage(
      {
        gatewayUrl: "https://gateway.example.com",
        phone: "120363000000000000@g.us",
        message: "Test 429",
        attempt: 1,
        nowMs: BASE_NOW_MS,
      },
      async () =>
        new Response(JSON.stringify({ message: "Slow down" }), {
          status: 429,
          headers: { "Retry-After": httpDateHeader },
        }),
    );
    expect(rateLimitResult.ok).toBe(false);
    if (!rateLimitResult.ok) {
      expect(rateLimitResult.classification.kind).toBe("rate-limit");
      expect(rateLimitResult.classification.retryAfterSeconds).toBe(25);
      expect(rateLimitResult.classification.retryDelayMs).toBe(25_000);
    }

    // 9. Network TypeError classifies cleanly as retryable network-error up to maxAttempts
    const networkFailure = await sendWhatsAppMessage(
      {
        gatewayUrl: "https://gateway.example.com",
        phone: "120363000000000000@g.us",
        message: "Test network failure",
        attempt: 1,
      },
      async () => {
        throw new TypeError("Failed to fetch");
      },
    );
    expect(networkFailure.ok).toBe(false);
    if (!networkFailure.ok) {
      expect(networkFailure.classification.kind).toBe("network-error");
      expect(networkFailure.classification.statusCode).toBeNull();
      expect(networkFailure.classification.retryable).toBe(true);
      expect(networkFailure.classification.retryDelayMs).toBe(WHATSAPP_BASE_BACKOFF_MS);
    }
  });

  it("[ERR-WA-01] classifies HTTP 400/401/403/404 as permanent fail-fast with LABELED_PII_PATTERN-safe guidance and redacts all Basic Auth secrets", async () => {
    expect(redactWhatsAppSecrets).toBe(redactFromContracts);

    const password = "secret-pass-123";
    const username = "admin";
    const pair = `${username}:${password}`;
    const base64Creds = Buffer.from(pair, "utf8").toString("base64");
    const leakyPayload = [
      `Authorization: Basic ${base64Creds}`,
      `url=https://${pair}@gateway.example.com/send/message`,
      `creds=${pair}`,
      `raw=${password}`,
    ].join(" | ");

    for (const status of [400, 401, 403, 404] as const) {
      const result = await sendWhatsAppMessage(
        {
          gatewayUrl: "https://gateway.example.com",
          username,
          password,
          phone: "120363000000000000@g.us",
          message: "Order alert",
          attempt: 1,
        },
        async () =>
          new Response(
            JSON.stringify({
              error: `Rejected (${status}): ${leakyPayload}`,
            }),
            { status },
          ),
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        const { classification } = result;
        expect(classification.statusCode).toBe(status);
        expect(classification.retryable).toBe(false);
        expect(classification.exhausted).toBe(false);
        expect(classification.retryDelayMs).toBeNull();

        // Must redact every secret representation
        expect(classification.diagnosticMessage).not.toContain(password);
        expect(classification.diagnosticMessage).not.toContain(pair);
        expect(classification.diagnosticMessage).not.toContain(base64Creds);
        expect(classification.diagnosticMessage).not.toContain("Authorization: Basic");
        expect(classification.diagnosticMessage).toContain("[REDACTED]");

        // Must NOT trigger LABELED_PII_PATTERN (e.g. "whatsapp:" or "phone:")
        expect(LABELED_PII_PATTERN.test(classification.diagnosticMessage)).toBe(false);
        LABELED_PII_PATTERN.lastIndex = 0;

        // Actionable guidance survives scrubPiiText intact
        const scrubbed = scrubPiiText(classification.diagnosticMessage);
        expect(scrubbed).toContain(`HTTP ${status}`);
      }
    }

    // Half-filled Basic Auth credentials fail fast locally with zero fetch calls and full secret redaction
    let fetchCalled = false;
    const halfFilled = await sendWhatsAppMessage(
      {
        gatewayUrl: "https://gateway.example.com",
        username: "",
        password,
        phone: "120363000000000000@g.us",
        message: "Order alert",
      },
      async () => {
        fetchCalled = true;
        return new Response(null, { status: 200 });
      },
    );
    expect(fetchCalled).toBe(false);
    expect(halfFilled.ok).toBe(false);
    if (!halfFilled.ok) {
      expect(halfFilled.classification.retryable).toBe(false);
      expect(halfFilled.classification.statusCode).toBe(400);
      expect(halfFilled.classification.diagnosticMessage).not.toContain(password);
    }

    // Embedded credentials in gatewayUrl fail fast locally without calling fetch and redact redactedUrl
    const embeddedUrlResult = await sendWhatsAppMessage(
      {
        gatewayUrl: `https://${pair}@gateway.example.com`,
        username,
        password,
        phone: "120363000000000000@g.us",
        message: "Order alert",
      },
      async () => {
        fetchCalled = true;
        return new Response(null, { status: 200 });
      },
    );
    expect(fetchCalled).toBe(false);
    expect(embeddedUrlResult.ok).toBe(false);
    if (!embeddedUrlResult.ok) {
      expect(embeddedUrlResult.redactedUrl).not.toContain(password);
      expect(embeddedUrlResult.redactedUrl).not.toContain(pair);
      expect(embeddedUrlResult.redactedUrl).toContain("[REDACTED]");
      expect(embeddedUrlResult.classification.retryable).toBe(false);
      expect(embeddedUrlResult.classification.diagnosticMessage).not.toContain(password);
    }

    // Network error echoing Basic Auth credentials/headers is also fully redacted
    const leakyNetworkErr = await sendWhatsAppMessage(
      {
        gatewayUrl: "https://gateway.example.com",
        username,
        password,
        phone: "120363000000000000@g.us",
        message: "Order alert",
        attempt: 1,
      },
      async () => {
        throw new TypeError(
          `Failed to fetch https://${pair}@gateway.example.com/send/message with Authorization: Basic ${base64Creds}`,
        );
      },
    );
    expect(leakyNetworkErr.ok).toBe(false);
    if (!leakyNetworkErr.ok) {
      expect(leakyNetworkErr.classification.kind).toBe("network-error");
      expect(leakyNetworkErr.classification.diagnosticMessage).not.toContain(password);
      expect(leakyNetworkErr.classification.diagnosticMessage).not.toContain(pair);
      expect(leakyNetworkErr.classification.diagnosticMessage).not.toContain(base64Creds);
      expect(leakyNetworkErr.classification.diagnosticMessage).not.toContain(
        "Authorization: Basic",
      );
      expect(leakyNetworkErr.classification.diagnosticMessage).toContain("[REDACTED]");
    }
  });

  it("handles UTF-8 Basic Auth credentials, case-sensitive HeaderMapLike, boolean-status/nested-error JSON payloads, status 0 network errors, and malformed credentialed URLs", async () => {
    // 1. UTF-8 password encoding and redaction
    const utf8User = "ops-admin";
    const utf8Pass = "pässwörd-🔑";
    const expectedUtf8Auth = `Basic ${Buffer.from(`${utf8User}:${utf8Pass}`, "utf8").toString("base64")}`;
    expect(buildBasicAuthHeader(utf8User, utf8Pass)).toBe(expectedUtf8Auth);

    let capturedAuth: string | undefined;
    const utf8Success = await sendWhatsAppMessage(
      {
        gatewayUrl: "https://gateway.example.com",
        username: utf8User,
        password: utf8Pass,
        phone: "120363000000000000@g.us",
        message: "UTF-8 auth test",
      },
      async (_input, init) => {
        const hdrs = init?.headers;
        if (hdrs && !(hdrs instanceof Headers) && !Array.isArray(hdrs)) {
          capturedAuth = hdrs.Authorization;
        }
        return new Response(
          JSON.stringify({
            status: true,
            results: { message_id: "MSG-UTF8-1" },
          }),
          { status: 200 },
        );
      },
    );
    expect(capturedAuth).toBe(expectedUtf8Auth);
    expect(utf8Success).toEqual({
      ok: true,
      statusCode: 200,
      messageId: "MSG-UTF8-1",
      redactedUrl: "https://gateway.example.com/send/message",
    });

    const redactedUtf8 = redactWhatsAppSecrets(
      `Authorization: ${expectedUtf8Auth} raw=${utf8Pass}`,
      { username: utf8User, password: utf8Pass },
    );
    expect(redactedUtf8).not.toContain(utf8Pass);
    expect(redactedUtf8).not.toContain(expectedUtf8Auth.slice(6));

    // 2. HTTP 429 with boolean status, nested error object, string retry_after, and case-sensitive Map HeaderMapLike
    const mapHeaders = new Map<string, string>([["Retry-After", "18"]]);
    const map429 = classifyWhatsAppFailure(
      429,
      JSON.stringify({
        status: false,
        error: { message: "Too many requests" },
        retry_after: "30",
      }),
      1,
      { headers: mapHeaders },
    );
    expect(map429.kind).toBe("rate-limit");
    expect(map429.retryable).toBe(true);
    expect(map429.retryAfterSeconds).toBe(18);
    expect(map429.retryDelayMs).toBe(18_000);
    expect(map429.diagnosticMessage).toContain("Too many requests");

    const nestedRetryAfter429 = classifyWhatsAppFailure(
      429,
      JSON.stringify({
        status: false,
        error: { message: "Slow down" },
        retry_after: "30",
      }),
      2,
    );
    expect(nestedRetryAfter429.retryAfterSeconds).toBe(30);
    expect(nestedRetryAfter429.retryDelayMs).toBe(30_000);
    expect(nestedRetryAfter429.diagnosticMessage).toContain("Slow down");

    // 3. Status 0 / opaque network error and attempt >= WHATSAPP_MAX_ATTEMPTS exhaustion
    const statusZero = classifyWhatsAppFailure(0, "Connection aborted", 1);
    expect(statusZero.kind).toBe("network-error");
    expect(statusZero.statusCode).toBeNull();
    expect(statusZero.retryable).toBe(true);
    expect(statusZero.retryDelayMs).toBe(WHATSAPP_BASE_BACKOFF_MS);

    const networkExhausted = classifyWhatsAppFailure(
      null,
      "Failed to fetch",
      WHATSAPP_MAX_ATTEMPTS,
    );
    expect(networkExhausted.kind).toBe("network-error");
    expect(networkExhausted.retryable).toBe(false);
    expect(networkExhausted.exhausted).toBe(true);
    expect(networkExhausted.retryDelayMs).toBeNull();

    // 4. Malformed URL with whitespace in embedded password or query secrets never leaks
    const spaceCredUrl = await sendWhatsAppMessage({
      gatewayUrl: "https://other:my secret pass@gateway.example.com?apiKey=topsecret",
      username: "admin",
      password: "different-password",
      phone: "120363000000000000@g.us",
      message: "Should fail locally",
    });
    expect(spaceCredUrl.ok).toBe(false);
    if (!spaceCredUrl.ok) {
      expect(spaceCredUrl.redactedUrl).not.toContain("my secret pass");
      expect(spaceCredUrl.redactedUrl).not.toContain("topsecret");
      expect(spaceCredUrl.classification.diagnosticMessage).not.toContain("my secret pass");
      expect(spaceCredUrl.classification.diagnosticMessage).not.toContain("topsecret");
    }
  });
});
