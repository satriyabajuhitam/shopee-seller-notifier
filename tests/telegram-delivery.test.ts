import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createAlarmsAdapter,
  type AlarmCreateInfo,
  type AlarmInfo,
  type ChromeAlarmsApi,
} from "../src/adapters/chrome-alarms.js";
import { createChromeLocalStorageAdapter } from "../src/adapters/chrome-storage.js";
import { createTelegramDispatcher } from "../src/background/telegram-dispatcher.js";
import { loadDiagnosticLog } from "../src/core/config.js";
import {
  DEFAULT_EXTENSION_CONFIG,
  HealthStatusSchema,
  STORAGE_KEYS,
  type ExtensionConfig,
  type IncomingChatEvent,
  type InstantOrderEvent,
} from "../src/core/contracts.js";
import {
  classifyTelegramFailure,
  redactTelegramSecrets,
  sendTelegramMessage,
  TELEGRAM_MAX_MESSAGE_LENGTH,
  type FetchLike,
} from "../src/core/telegram-client.js";

const TelegramSendBodySchema = z.object({
  chat_id: z.string().optional(),
  text: z.string().optional(),
  parse_mode: z.string().optional(),
  disable_web_page_preview: z.boolean().optional(),
});

const TEST_BOT_TOKEN = "123456789:ABCDEFghijKLMNOpqrstUVwxyz";
const TEST_CHAT_ID = "987654321";
const BASE_NOW_MS = 1_732_680_000_000;

function createFakeStorageArea(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  return {
    store,
    area: {
      async get(keys: string | string[]): Promise<Record<string, unknown>> {
        const keyList = Array.isArray(keys) ? keys : [keys];
        const result: Record<string, unknown> = {};
        for (const key of keyList) {
          if (store.has(key)) {
            result[key] = structuredClone(store.get(key));
          }
        }
        return result;
      },
      async set(items: Record<string, unknown>): Promise<void> {
        for (const [key, value] of Object.entries(items)) {
          store.set(key, structuredClone(value));
        }
      },
      async remove(keys: string | string[]): Promise<void> {
        const keyList = Array.isArray(keys) ? keys : [keys];
        for (const key of keyList) {
          store.delete(key);
        }
      },
    },
  };
}

function createFakeAlarmsApi() {
  const alarms = new Map<string, AlarmInfo>();
  const createdHistory: Array<{ name: string; info: AlarmCreateInfo }> = [];

  const api: ChromeAlarmsApi = {
    async create(name: string, alarmInfo: AlarmCreateInfo): Promise<void> {
      createdHistory.push({ name, info: { ...alarmInfo } });
      const scheduledTime =
        alarmInfo.when ??
        Date.now() + Math.round((alarmInfo.delayInMinutes ?? 0) * 60_000);
      alarms.set(name, {
        name,
        scheduledTime,
        periodInMinutes: alarmInfo.periodInMinutes,
      });
    },
    async clear(name: string): Promise<boolean> {
      return alarms.delete(name);
    },
    async get(name: string): Promise<AlarmInfo | undefined> {
      return alarms.get(name);
    },
    async getAll(): Promise<AlarmInfo[]> {
      return Array.from(alarms.values());
    },
  };

  return { alarms, createdHistory, api };
}

function makeTelegramConfig(
  overrides: Partial<ExtensionConfig> = {},
): ExtensionConfig {
  return {
    ...DEFAULT_EXTENSION_CONFIG,
    monitoringEnabled: true,
    instantOrderEnabled: true,
    incomingChatEnabled: true,
    telegramEnabled: true,
    telegramBotToken: TEST_BOT_TOKEN,
    telegramChatId: TEST_CHAT_ID,
    ...overrides,
  };
}

function makeOrder(
  overrides: Partial<InstantOrderEvent> = {},
): InstantOrderEvent {
  return {
    kind: "instant-order",
    regionId: "seller.shopee.co.id",
    orderSn: "261127D3T4TA0C",
    shippingService: "GoSend Instant",
    pickupSla: "Atur pickup dalam 58m 36d",
    itemSummary: "Kopi Arabika 250g (x2)",
    detectedAtMs: BASE_NOW_MS,
    detectionSource: "network-intercept",
    ...overrides,
  };
}

function makeChat(
  overrides: Partial<IncomingChatEvent> = {},
): IncomingChatEvent {
  return {
    kind: "incoming-chat",
    regionId: "seller.shopee.co.id",
    conversationId: "conv-901",
    messageId: "msg-44",
    buyerName: "budi_shopper",
    unreadCount: 5,
    unreadDelta: 2,
    detectedAtMs: BASE_NOW_MS,
    detectionSource: "network-intercept",
    ...overrides,
  };
}

describe("Telegram Direct Bot API Client, Retry Dispatcher & Fail-Fast Diagnostics", () => {
  it("[TG-01] delivers actionable Instant Order and Incoming Chat Telegram DMs directly with zero buyer PII and updates Health Status healthy", async () => {
    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeTelegramConfig(),
    });
    const fakeAlarms = createFakeAlarmsApi();
    const fetchCalls: Array<{ url: string; method: string; body: string }> = [];

    const fetchImpl: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = typeof init?.body === "string" ? init.body : "";
      fetchCalls.push({ url, method: init?.method ?? "GET", body });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 1001 } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    let currentMs = BASE_NOW_MS;
    const dispatcher = createTelegramDispatcher({
      storage: createChromeLocalStorageAdapter(fakeStorage.area),
      alarms: createAlarmsAdapter(fakeAlarms.api),
      fetchImpl,
      nowMs: () => currentMs,
    });

    const orderResult = await dispatcher.dispatchBatch({
      kind: "instant-order",
      orders: [
        makeOrder({
          itemSummary:
            "Kopi Arabika 250g (x2) Telp: +628123456789 Jl. Sudirman No. 10",
        }),
      ],
    });

    expect(orderResult.outcome).toBe("sent");
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toBe(
      `https://api.telegram.org/bot${TEST_BOT_TOKEN}/sendMessage`,
    );
    expect(fetchCalls[0]?.method).toBe("POST");

    const orderPayload = TelegramSendBodySchema.parse(
      JSON.parse(fetchCalls[0]?.body ?? "{}"),
    );
    expect(orderPayload.chat_id).toBe(TEST_CHAT_ID);
    expect(orderPayload.parse_mode).toBeUndefined();
    expect(orderPayload.text).toContain("🚨 PESANAN INSTANT BARU");
    expect(orderPayload.text).toContain("261127D3T4TA0C");
    expect(orderPayload.text).toContain("GoSend Instant");
    expect(orderPayload.text).toContain("Atur pickup dalam 58m 36d");
    expect(orderPayload.text).toContain("Kopi Arabika 250g (x2)");
    expect(orderPayload.text).toContain("2024-11-27");
    expect(orderPayload.text).toContain(
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    );
    expect(orderPayload.text).not.toContain("+628123456789");
    expect(orderPayload.text).not.toContain("Jl. Sudirman No. 10");

    currentMs += 5_000;
    const chatResult = await dispatcher.dispatchBatch({
      kind: "incoming-chat",
      chats: [makeChat()],
    });

    expect(chatResult.outcome).toBe("sent");
    expect(fetchCalls).toHaveLength(2);
    const chatPayload = TelegramSendBodySchema.parse(
      JSON.parse(fetchCalls[1]?.body ?? "{}"),
    );
    expect(chatPayload.chat_id).toBe(TEST_CHAT_ID);
    expect(chatPayload.text).toContain("💬 CHAT PEMBELI BARU");
    expect(chatPayload.text).toContain("+2 pesan baru");
    expect(chatPayload.text).toContain("budi_shopper");
    expect(chatPayload.text).toContain(
      "https://seller.shopee.co.id/webchat/conversations",
    );

    const health = HealthStatusSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.healthStatus),
    );
    expect(health.telegram).toEqual({
      status: "healthy",
      lastAttemptAtMs: currentMs,
      lastSuccessAtMs: currentMs,
      lastErrorMessage: null,
    });
    expect(fakeAlarms.createdHistory).toHaveLength(0);
    expect(await dispatcher.getPendingJobs()).toEqual([]);
  });

  it("[TG-02] persists bounded exponential backoff retries across network TypeError and HTTP 503 via chrome.alarms and stops permanently after attempt 3", async () => {
    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeTelegramConfig(),
    });
    const fakeAlarms = createFakeAlarmsApi();

    let callCount = 0;
    const fetchImpl: FetchLike = async () => {
      callCount += 1;
      if (callCount === 1) {
        throw new TypeError(
          `Failed to fetch https://api.telegram.org/bot${TEST_BOT_TOKEN}/sendMessage`,
        );
      }
      return new Response("Service Unavailable", { status: 503 });
    };

    let currentMs = BASE_NOW_MS;
    const storage = createChromeLocalStorageAdapter(fakeStorage.area);
    const dispatcher = createTelegramDispatcher({
      storage,
      alarms: createAlarmsAdapter(fakeAlarms.api),
      fetchImpl,
      nowMs: () => currentMs,
    });

    const attempt1 = await dispatcher.dispatchBatch({
      kind: "instant-order",
      orders: [makeOrder()],
    });
    expect(attempt1.outcome).toBe("retry-scheduled");
    expect(callCount).toBe(1);
    expect(fakeAlarms.createdHistory).toHaveLength(1);

    const alarm1 = fakeAlarms.createdHistory[0];
    expect(alarm1).toBeDefined();
    const delay1Ms = (alarm1?.info.when ?? 0) - currentMs;
    expect(delay1Ms).toBeGreaterThan(0);

    const jobsAfter1 = await dispatcher.getPendingJobs();
    expect(jobsAfter1).toHaveLength(1);
    expect(jobsAfter1[0]?.attempt).toBe(2);

    const healthAfter1 = HealthStatusSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.healthStatus),
    );
    expect(healthAfter1.telegram.status).toBe("retrying");
    expect(healthAfter1.telegram.lastErrorMessage).not.toContain(TEST_BOT_TOKEN);

    // Attempt 2 via alarm
    currentMs += delay1Ms;
    const attempt2 = await dispatcher.handleAlarm(alarm1!.name);
    expect(attempt2?.outcome).toBe("retry-scheduled");
    expect(callCount).toBe(2);
    expect(fakeAlarms.createdHistory).toHaveLength(2);

    const alarm2 = fakeAlarms.createdHistory[1];
    expect(alarm2).toBeDefined();
    const delay2Ms = (alarm2?.info.when ?? 0) - currentMs;
    expect(delay2Ms).toBeGreaterThan(delay1Ms);

    const jobsAfter2 = await dispatcher.getPendingJobs();
    expect(jobsAfter2).toHaveLength(1);
    expect(jobsAfter2[0]?.attempt).toBe(3);

    // Attempt 3 via alarm -> permanent stop
    currentMs += delay2Ms;
    const attempt3 = await dispatcher.handleAlarm(alarm2!.name);
    expect(attempt3?.outcome).toBe("failed-permanent");
    expect(callCount).toBe(3);
    expect(fakeAlarms.createdHistory).toHaveLength(2);
    expect(await dispatcher.getPendingJobs()).toEqual([]);

    const healthAfter3 = HealthStatusSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.healthStatus),
    );
    expect(healthAfter3.telegram.status).toBe("error");
    expect(healthAfter3.telegram.lastErrorMessage).toContain("3");
    expect(healthAfter3.telegram.lastErrorMessage).not.toContain(TEST_BOT_TOKEN);

    const logs = await loadDiagnosticLog(storage);
    expect(logs.some((entry) => entry.level === "error" && entry.category === "telegram")).toBe(
      true,
    );
    for (const entry of logs) {
      expect(entry.message).not.toContain(TEST_BOT_TOKEN);
    }

    // Stale 4th alarm triggers nothing
    const staleResult = await dispatcher.handleAlarm(alarm2!.name);
    expect(staleResult).toBeNull();
    expect(callCount).toBe(3);
  });

  it("[EDGE-TG-01] honors Telegram HTTP 429 retry_after duration (>= 18s) while respecting the 3-attempt maximum", async () => {
    const directClassification = classifyTelegramFailure(
      429,
      JSON.stringify({
        ok: false,
        error_code: 429,
        description: "Too Many Requests: retry after 18",
        parameters: { retry_after: 18 },
      }),
      1,
      { botToken: TEST_BOT_TOKEN },
    );

    expect(directClassification.retryable).toBe(true);
    expect(directClassification.retryDelayMs).toBeGreaterThanOrEqual(18_000);

    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeTelegramConfig(),
    });
    const fakeAlarms = createFakeAlarmsApi();
    let callCount = 0;
    const fetchImpl: FetchLike = async () => {
      callCount += 1;
      return new Response(
        JSON.stringify({
          ok: false,
          error_code: 429,
          description: "Too Many Requests: retry after 18",
          parameters: { retry_after: 18 },
        }),
        { status: 429, headers: { "Content-Type": "application/json" } },
      );
    };

    let currentMs = BASE_NOW_MS;
    const dispatcher = createTelegramDispatcher({
      storage: createChromeLocalStorageAdapter(fakeStorage.area),
      alarms: createAlarmsAdapter(fakeAlarms.api),
      fetchImpl,
      nowMs: () => currentMs,
    });

    const res1 = await dispatcher.dispatchBatch({
      kind: "instant-order",
      orders: [makeOrder()],
    });
    expect(res1.outcome).toBe("retry-scheduled");
    const scheduledWhen1 = fakeAlarms.createdHistory[0]?.info.when ?? 0;
    expect(scheduledWhen1 - currentMs).toBeGreaterThanOrEqual(18_000);

    currentMs = scheduledWhen1;
    const res2 = await dispatcher.handleAlarm(fakeAlarms.createdHistory[0]!.name);
    expect(res2?.outcome).toBe("retry-scheduled");
    const scheduledWhen2 = fakeAlarms.createdHistory[1]?.info.when ?? 0;
    expect(scheduledWhen2 - currentMs).toBeGreaterThanOrEqual(18_000);

    currentMs = scheduledWhen2;
    const res3 = await dispatcher.handleAlarm(fakeAlarms.createdHistory[1]!.name);
    expect(res3?.outcome).toBe("failed-permanent");
    expect(callCount).toBe(3);
    expect(fakeAlarms.createdHistory).toHaveLength(2);
  });

  it("[ERR-TG-01] fails fast with zero retry alarms on HTTP 400, 401, and 403 and redacts all Bot Token occurrences", async () => {
    const cases: Array<{
      status: number;
      description: string;
      expectedGuidanceHint: RegExp;
    }> = [
      {
        status: 400,
        description: `Bad Request: chat not found for https://api.telegram.org/bot${TEST_BOT_TOKEN}/sendMessage`,
        expectedGuidanceHint: /chat id|\/start/i,
      },
      {
        status: 401,
        description: `Unauthorized token ${TEST_BOT_TOKEN}`,
        expectedGuidanceHint: /bot token/i,
      },
      {
        status: 403,
        description: `Forbidden: bot was blocked by the user (${TEST_BOT_TOKEN})`,
        expectedGuidanceHint: /\/start|blocked/i,
      },
    ];

    for (const testCase of cases) {
      const fakeStorage = createFakeStorageArea({
        [STORAGE_KEYS.config]: makeTelegramConfig(),
      });
      const fakeAlarms = createFakeAlarmsApi();
      const storage = createChromeLocalStorageAdapter(fakeStorage.area);

      const dispatcher = createTelegramDispatcher({
        storage,
        alarms: createAlarmsAdapter(fakeAlarms.api),
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              ok: false,
              error_code: testCase.status,
              description: testCase.description,
            }),
            { status: testCase.status },
          ),
        nowMs: () => BASE_NOW_MS,
      });

      const result = await dispatcher.dispatchBatch({
        kind: "instant-order",
        orders: [makeOrder()],
      });

      expect(result.outcome).toBe("failed-permanent");
      expect(fakeAlarms.createdHistory).toHaveLength(0);
      expect(await dispatcher.getPendingJobs()).toEqual([]);

      const health = HealthStatusSchema.parse(
        fakeStorage.store.get(STORAGE_KEYS.healthStatus),
      );
      expect(health.telegram.status).toBe("error");
      expect(health.telegram.lastErrorMessage).toMatch(testCase.expectedGuidanceHint);
      expect(health.telegram.lastErrorMessage).toContain("[REDACTED]");
      expect(health.telegram.lastErrorMessage).not.toContain(TEST_BOT_TOKEN);

      const logs = await loadDiagnosticLog(storage);
      expect(logs).toHaveLength(1);
      expect(logs[0]?.level).toBe("error");
      expect(logs[0]?.category).toBe("telegram");
      expect(logs[0]?.message).toMatch(testCase.expectedGuidanceHint);
      expect(logs[0]?.message).toContain("[REDACTED]");
      expect(logs[0]?.message).not.toContain(TEST_BOT_TOKEN);
    }
  });

  it("[ERR-TG-02] avoids JSON parse crashes on HTML HTTP 502 or HTTP 429 omitting retry_after, uses bounded exponential backoff, and redacts Bot Token", async () => {
    const htmlResult = await sendTelegramMessage(
      {
        botToken: TEST_BOT_TOKEN,
        chatId: TEST_CHAT_ID,
        text: "Test alert",
        attempt: 1,
      },
      async () =>
        new Response(
          `<html><body><h1>502 Bad Gateway</h1><p>https://api.telegram.org/bot${TEST_BOT_TOKEN}/sendMessage</p></body></html>`,
          { status: 502, headers: { "Content-Type": "text/html" } },
        ),
    );

    expect(htmlResult.ok).toBe(false);
    if (!htmlResult.ok) {
      expect(htmlResult.redactedUrl).toBe(
        "https://api.telegram.org/bot[REDACTED]/sendMessage",
      );
      expect(htmlResult.classification.retryable).toBe(true);
      expect(htmlResult.classification.retryDelayMs).toBeGreaterThan(0);
      expect(htmlResult.classification.diagnosticMessage).not.toContain(
        TEST_BOT_TOKEN,
      );
    }

    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeTelegramConfig(),
    });
    const fakeAlarms = createFakeAlarmsApi();
    let attempt = 0;
    const dispatcher = createTelegramDispatcher({
      storage: createChromeLocalStorageAdapter(fakeStorage.area),
      alarms: createAlarmsAdapter(fakeAlarms.api),
      fetchImpl: async () => {
        attempt += 1;
        if (attempt === 1) {
          return new Response("<html><body>502 Bad Gateway</body></html>", {
            status: 502,
            headers: { "Content-Type": "text/html" },
          });
        }
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 429,
            description: `Too Many Requests on /bot${TEST_BOT_TOKEN}/sendMessage`,
            parameters: {},
          }),
          { status: 429, headers: { "Content-Type": "application/json" } },
        );
      },
      nowMs: () => BASE_NOW_MS,
    });

    const first = await dispatcher.dispatchBatch({
      kind: "instant-order",
      orders: [makeOrder()],
    });
    expect(first.outcome).toBe("retry-scheduled");
    expect(fakeAlarms.createdHistory).toHaveLength(1);

    const second = await dispatcher.handleAlarm(
      fakeAlarms.createdHistory[0]!.name,
    );
    expect(second?.outcome).toBe("retry-scheduled");
    expect(fakeAlarms.createdHistory).toHaveLength(2);

    const third = await dispatcher.handleAlarm(
      fakeAlarms.createdHistory[1]!.name,
    );
    expect(third?.outcome).toBe("failed-permanent");
    expect(attempt).toBe(3);
    expect(fakeAlarms.createdHistory).toHaveLength(2);

    const health = HealthStatusSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.healthStatus),
    );
    expect(health.telegram.status).toBe("error");
    expect(health.telegram.lastErrorMessage).not.toContain(TEST_BOT_TOKEN);
    expect(health.telegram.lastErrorMessage).toContain("[REDACTED]");
  });

  it("recovers Health Status to healthy and clears persisted job when a scheduled retry succeeds", async () => {
    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeTelegramConfig(),
    });
    const fakeAlarms = createFakeAlarmsApi();
    let attempt = 0;
    let currentMs = BASE_NOW_MS;

    const dispatcher = createTelegramDispatcher({
      storage: createChromeLocalStorageAdapter(fakeStorage.area),
      alarms: createAlarmsAdapter(fakeAlarms.api),
      fetchImpl: async () => {
        attempt += 1;
        if (attempt === 1) {
          return new Response("Gateway Timeout", { status: 504 });
        }
        return new Response(
          JSON.stringify({ ok: true, result: { message_id: 202 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      nowMs: () => currentMs,
    });

    const first = await dispatcher.dispatchBatch({
      kind: "instant-order",
      orders: [makeOrder()],
    });
    expect(first.outcome).toBe("retry-scheduled");
    expect(await dispatcher.getPendingJobs()).toHaveLength(1);

    // Non-Telegram alarms are ignored cleanly
    expect(await dispatcher.handleAlarm("orders-refresh:seller.shopee.co.id")).toBeNull();

    currentMs += 10_000;
    const second = await dispatcher.handleAlarm(fakeAlarms.createdHistory[0]!.name);
    expect(second?.outcome).toBe("sent");
    expect(await dispatcher.getPendingJobs()).toEqual([]);
    expect(fakeAlarms.alarms.size).toBe(0);

    const health = HealthStatusSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.healthStatus),
    );
    expect(health.telegram).toEqual({
      status: "healthy",
      lastAttemptAtMs: currentMs,
      lastSuccessAtMs: currentMs,
      lastErrorMessage: null,
    });
  });

  it("supports sendTestMessage with valid credentials even while telegramEnabled is false and skips when credentials are missing", async () => {
    const emptyStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeTelegramConfig({
        telegramEnabled: false,
        telegramBotToken: "",
        telegramChatId: "",
      }),
    });
    const emptyAlarms = createFakeAlarmsApi();
    let fetchCalled = false;

    const unconfiguredDispatcher = createTelegramDispatcher({
      storage: createChromeLocalStorageAdapter(emptyStorage.area),
      alarms: createAlarmsAdapter(emptyAlarms.api),
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response("ok", { status: 200 });
      },
      nowMs: () => BASE_NOW_MS,
    });

    const skipped = await unconfiguredDispatcher.sendTestMessage();
    expect(skipped).toEqual({ outcome: "skipped", reason: "missing-credentials" });
    expect(fetchCalled).toBe(false);

    const configuredStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeTelegramConfig({ telegramEnabled: false }),
    });
    const configuredAlarms = createFakeAlarmsApi();
    const configuredDispatcher = createTelegramDispatcher({
      storage: createChromeLocalStorageAdapter(configuredStorage.area),
      alarms: createAlarmsAdapter(configuredAlarms.api),
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), {
          status: 200,
        }),
      nowMs: () => BASE_NOW_MS,
    });

    const sent = await configuredDispatcher.sendTestMessage({
      text: "Manual Telegram test",
    });
    expect(sent.outcome).toBe("sent");
  });

  it("redacts Bot Tokens containing regex metacharacters, untrimmed whitespace, multiple occurrences, and bare bot<digits>:<token> without corrupting normal /bot* URLs", async () => {
    const metacharToken = "987654321:ABC+DEF.GHI?JKL$MNO:PQR";
    const untrimmedToken = `  ${metacharToken}  `;
    const sample = [
      `TypeError: Failed to fetch https://api.telegram.org/bot${metacharToken}/sendMessage`,
      `body echoed ${metacharToken} and encoded ${encodeURIComponent(metacharToken)}`,
      `and bare bot${metacharToken}`,
      "unrelated https://example.com/botanical/guide",
    ].join(" | ");

    const redactedWithExplicit = redactTelegramSecrets(sample, untrimmedToken);
    expect(redactedWithExplicit).not.toContain(metacharToken);
    expect(redactedWithExplicit).not.toContain(encodeURIComponent(metacharToken));
    expect(redactedWithExplicit).toContain("https://api.telegram.org/bot[REDACTED]/sendMessage");
    expect(redactedWithExplicit).toContain("https://example.com/botanical/guide");

    // Even when explicit botToken is omitted, URL/bot<digits>:<token> patterns must be redacted without breaking /botanical/guide
    const redactedWithoutExplicit = redactTelegramSecrets(sample);
    expect(redactedWithoutExplicit).not.toContain("ABC+DEF.GHI?JKL$MNO:PQR");
    expect(redactedWithoutExplicit).toContain("https://api.telegram.org/bot[REDACTED]/sendMessage");
    expect(redactedWithoutExplicit).toContain("bot[REDACTED]");
    expect(redactedWithoutExplicit).toContain("https://example.com/botanical/guide");

    const networkErrResult = await sendTelegramMessage(
      {
        botToken: untrimmedToken,
        chatId: TEST_CHAT_ID,
        text: "Metachar test",
        attempt: 1,
      },
      async () => {
        throw new TypeError(
          `Failed to fetch https://api.telegram.org/bot${metacharToken}/sendMessage (${metacharToken})`,
        );
      },
    );
    expect(networkErrResult.ok).toBe(false);
    if (!networkErrResult.ok) {
      expect(networkErrResult.redactedUrl).toBe(
        "https://api.telegram.org/bot[REDACTED]/sendMessage",
      );
      expect(networkErrResult.classification.diagnosticMessage).not.toContain(
        metacharToken,
      );
      expect(networkErrResult.classification.diagnosticMessage).toContain("[REDACTED]");
    }
  });

  it("handles zero, negative, non-numeric, and fractional retry_after values safely without breaking payload description parsing", () => {
    const zeroRetry = classifyTelegramFailure(
      429,
      JSON.stringify({
        ok: false,
        error_code: 429,
        description: "Too Many Requests",
        parameters: { retry_after: 0 },
      }),
      1,
    );
    expect(zeroRetry.retryable).toBe(true);
    expect(zeroRetry.retryAfterSeconds).toBeNull();
    expect(zeroRetry.retryDelayMs).toBe(5_000);

    const negativeRetry = classifyTelegramFailure(
      429,
      JSON.stringify({
        ok: false,
        error_code: 429,
        description: "Too Many Requests",
        parameters: { retry_after: -10 },
      }),
      1,
    );
    expect(negativeRetry.retryAfterSeconds).toBeNull();
    expect(negativeRetry.retryDelayMs).toBe(5_000);

    const nonNumericRetry = classifyTelegramFailure(
      429,
      JSON.stringify({
        ok: false,
        error_code: 429,
        description: "Too Many Requests: custom limit",
        parameters: { retry_after: "not-a-number" },
      }),
      1,
    );
    expect(nonNumericRetry.retryable).toBe(true);
    expect(nonNumericRetry.retryAfterSeconds).toBeNull();
    expect(nonNumericRetry.retryDelayMs).toBe(5_000);
    expect(nonNumericRetry.diagnosticMessage).toContain("Too Many Requests: custom limit");

    const fractionalRetry = classifyTelegramFailure(
      429,
      JSON.stringify({
        ok: false,
        error_code: 429,
        description: "Too Many Requests",
        parameters: { retry_after: 18.2 },
      }),
      1,
    );
    expect(fractionalRetry.retryAfterSeconds).toBe(19);
    expect(fractionalRetry.retryDelayMs).toBe(19_000);
  });

  it("isolates concurrent pending jobs, prevents duplicate concurrent handleAlarm execution, and rolls back on alarm scheduling failure", async () => {
    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeTelegramConfig(),
    });
    const fakeAlarms = createFakeAlarmsApi();
    let fetchCount = 0;

    function createDeferred<T>(): {
      promise: Promise<T>;
      resolve: (value: T) => void;
    } {
      let resolveFn: ((value: T) => void) | undefined;
      const promise = new Promise<T>((resolve) => {
        resolveFn = resolve;
      });
      if (!resolveFn) {
        throw new Error("Promise executor did not run synchronously");
      }
      return { promise, resolve: resolveFn };
    }

    const slowFetchStarted = createDeferred<void>();
    const slowFetchGate = createDeferred<Response>();

    const dispatcher = createTelegramDispatcher({
      storage: createChromeLocalStorageAdapter(fakeStorage.area),
      alarms: createAlarmsAdapter(fakeAlarms.api),
      fetchImpl: async () => {
        fetchCount += 1;
        if (fetchCount <= 2) {
          return new Response("Unavailable", { status: 503 });
        }
        if (fetchCount === 3) {
          slowFetchStarted.resolve();
          return slowFetchGate.promise;
        }
        return new Response(
          JSON.stringify({ ok: true, result: { message_id: 900 } }),
          { status: 200 },
        );
      },
      nowMs: () => BASE_NOW_MS,
    });

    const [resOrder, resChat] = await Promise.all([
      dispatcher.dispatchBatch({ kind: "instant-order", orders: [makeOrder()] }),
      dispatcher.dispatchBatch({ kind: "incoming-chat", chats: [makeChat()] }),
    ]);

    expect(resOrder.outcome).toBe("retry-scheduled");
    expect(resChat.outcome).toBe("retry-scheduled");
    if (resOrder.outcome === "retry-scheduled" && resChat.outcome === "retry-scheduled") {
      expect(resOrder.jobId).not.toBe(resChat.jobId);
      expect(resOrder.alarmName).not.toBe(resChat.alarmName);

      const jobs = await dispatcher.getPendingJobs();
      expect(jobs).toHaveLength(2);

      // Concurrent duplicate handleAlarm for the same alarm must only execute once
      const firstAlarmPromise = dispatcher.handleAlarm(resOrder.alarmName);
      const duplicateAlarmPromise = dispatcher.handleAlarm(resOrder.alarmName);

      await slowFetchStarted.promise;
      expect(await duplicateAlarmPromise).toBeNull();

      slowFetchGate.resolve(
        new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), {
          status: 200,
        }),
      );
      const firstAlarmOutcome = await firstAlarmPromise;
      expect(firstAlarmOutcome?.outcome).toBe("sent");
      expect(fetchCount).toBe(3);

      // Only the chat job remains pending
      const remaining = await dispatcher.getPendingJobs();
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.id).toBe(resChat.jobId);

      // Complete the second job
      const chatAlarmOutcome = await dispatcher.handleAlarm(resChat.alarmName);
      expect(chatAlarmOutcome?.outcome).toBe("sent");
      expect(await dispatcher.getPendingJobs()).toEqual([]);
    }

    // Rollback when alarm creation rejects
    const failingAlarmsDispatcher = createTelegramDispatcher({
      storage: createChromeLocalStorageAdapter(fakeStorage.area),
      alarms: createAlarmsAdapter({
        ...fakeAlarms.api,
        async create(): Promise<void> {
          throw new Error("Alarm quota exceeded");
        },
      }),
      fetchImpl: async () => new Response("Server Error", { status: 503 }),
      nowMs: () => BASE_NOW_MS,
    });

    const rollbackResult = await failingAlarmsDispatcher.dispatchBatch({
      kind: "instant-order",
      orders: [makeOrder({ orderSn: "261127ROLLBACK" })],
    });
    expect(rollbackResult.outcome).toBe("failed-permanent");
    expect(await failingAlarmsDispatcher.getPendingJobs()).toEqual([]);
  });

  it("sends plain text without parse_mode for special characters (<>&*_), bounds oversized text, and exercises chrome-alarms adapter methods", async () => {
    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeTelegramConfig(),
    });
    const fakeAlarms = createFakeAlarmsApi();
    const capturedBodies: string[] = [];

    const dispatcher = createTelegramDispatcher({
      storage: createChromeLocalStorageAdapter(fakeStorage.area),
      alarms: createAlarmsAdapter(fakeAlarms.api),
      fetchImpl: async (_input, init) => {
        capturedBodies.push(typeof init?.body === "string" ? init.body : "");
        return new Response(JSON.stringify({ ok: true, result: { message_id: 12 } }), {
          status: 200,
        });
      },
      nowMs: () => BASE_NOW_MS,
    });

    const specialResult = await dispatcher.dispatchBatch({
      kind: "incoming-chat",
      chats: [makeChat({ buyerName: "Budi <VIP> & *Promo*_2026" })],
    });
    expect(specialResult.outcome).toBe("sent");

    const parsedSpecial = TelegramSendBodySchema.parse(
      JSON.parse(capturedBodies[0] ?? "{}"),
    );
    expect(parsedSpecial.parse_mode).toBeUndefined();
    expect(parsedSpecial.text).toContain("Budi <VIP> & *Promo*_2026");

    const longText = "A".repeat(TELEGRAM_MAX_MESSAGE_LENGTH + 250);
    const longResult = await sendTelegramMessage(
      {
        botToken: TEST_BOT_TOKEN,
        chatId: TEST_CHAT_ID,
        text: longText,
      },
      async (_input, init) => {
        capturedBodies.push(typeof init?.body === "string" ? init.body : "");
        return new Response(JSON.stringify({ ok: true, result: { message_id: 13 } }), {
          status: 200,
        });
      },
    );
    expect(longResult.ok).toBe(true);
    const parsedLong = TelegramSendBodySchema.parse(
      JSON.parse(capturedBodies[1] ?? "{}"),
    );
    expect(parsedLong.text?.length).toBe(TELEGRAM_MAX_MESSAGE_LENGTH);
    expect(parsedLong.text?.endsWith("...")).toBe(true);

    // Exercise chrome-alarms adapter sub-minute delayInMinutes, periodic clamping, get, getAll, clear
    const alarmsAdapter = createAlarmsAdapter(fakeAlarms.api);
    await alarmsAdapter.scheduleInMinutes("sub-min", 0.25);
    await alarmsAdapter.schedulePeriodic("periodic-test", 0.01, 0.5);
    expect(fakeAlarms.createdHistory.some((a) => a.name === "sub-min" && a.info.delayInMinutes === 0.25)).toBe(true);
    expect(fakeAlarms.createdHistory.some((a) => a.name === "periodic-test" && a.info.periodInMinutes === 0.1)).toBe(true);
    expect(await alarmsAdapter.get("sub-min")).toBeDefined();
    expect((await alarmsAdapter.getAll()).length).toBeGreaterThanOrEqual(2);
    expect(await alarmsAdapter.clear("sub-min")).toBe(true);
    expect(await alarmsAdapter.clear("periodic-test")).toBe(true);
  });
});
