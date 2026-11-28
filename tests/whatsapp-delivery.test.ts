import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createAlarmsAdapter,
  type AlarmCreateInfo,
  type AlarmInfo,
  type ChromeAlarmsApi,
} from "../src/adapters/chrome-alarms.js";
import {
  createWhatsAppGatewayPermissionsAdapter,
  type ChromePermissionsApi,
} from "../src/adapters/chrome-permissions.js";
import { createChromeLocalStorageAdapter } from "../src/adapters/chrome-storage.js";
import {
  createWhatsAppDispatcher,
  PendingWhatsAppJobSchema,
  WHATSAPP_RETRY_ALARM_PREFIX,
  type PendingWhatsAppJob,
} from "../src/background/whatsapp-dispatcher.js";
import { decideAlertDispatch } from "../src/core/alert-policy.js";
import { loadDiagnosticLog } from "../src/core/config.js";
import {
  createDefaultHealthStatus,
  DEFAULT_EXTENSION_CONFIG,
  HealthStatusSchema,
  LABELED_PII_PATTERN,
  STORAGE_KEYS,
  type ExtensionConfig,
  type HealthStatus,
  type InstantOrderEvent,
  type SameDayOrderEvent,
} from "../src/core/contracts.js";
import type { FetchLike } from "../src/core/whatsapp-client.js";

const WhatsAppSendBodySchema = z.object({
  phone: z.string(),
  message: z.string(),
});

const BASE_NOW_MS = 1_732_680_000_000;
const TEST_GATEWAY_URL = "https://gateway.example.com";
const TEST_GATEWAY_ORIGIN_PATTERN = "https://gateway.example.com/*";
const TEST_USERNAME = "admin";
const TEST_PASSWORD = "secret-pass-123";
const TEST_TARGET_GROUP = "120363000000000000@g.us";
const TEST_BASIC_TOKEN = Buffer.from(
  `${TEST_USERNAME}:${TEST_PASSWORD}`,
  "utf8",
).toString("base64");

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

function createFakeStorageArea(
  initial: Record<string, unknown> = {},
  options: { delayGetMs?: number; delaySetMs?: number } = {},
) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const wait = async (ms: number | undefined): Promise<void> => {
    if (ms && ms > 0) {
      await new Promise((resolve) => setTimeout(resolve, ms));
    }
  };

  return {
    store,
    area: {
      async get(keys: string | string[]): Promise<Record<string, unknown>> {
        await wait(options.delayGetMs);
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
        await wait(options.delaySetMs);
        for (const [key, value] of Object.entries(items)) {
          store.set(key, structuredClone(value));
        }
      },
      async remove(keys: string | string[]): Promise<void> {
        await wait(options.delaySetMs);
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
  const clearedHistory: string[] = [];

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
      clearedHistory.push(name);
      return alarms.delete(name);
    },
    async get(name: string): Promise<AlarmInfo | undefined> {
      return alarms.get(name);
    },
    async getAll(): Promise<AlarmInfo[]> {
      return Array.from(alarms.values());
    },
  };

  return { alarms, createdHistory, clearedHistory, api };
}

function createFakePermissionsApi(
  initialOrigins: string[] = [TEST_GATEWAY_ORIGIN_PATTERN],
) {
  const grantedOrigins = new Set<string>(initialOrigins);
  const containsCalls: string[][] = [];

  const api: ChromePermissionsApi = {
    async request(permissions: { origins: string[] }): Promise<boolean> {
      for (const origin of permissions.origins) {
        grantedOrigins.add(origin);
      }
      return true;
    },
    async contains(permissions: { origins: string[] }): Promise<boolean> {
      containsCalls.push([...permissions.origins]);
      return permissions.origins.every((origin) => grantedOrigins.has(origin));
    },
    async getAll(): Promise<{ origins?: string[] }> {
      return { origins: Array.from(grantedOrigins) };
    },
  };

  return { grantedOrigins, containsCalls, api };
}

function makeWhatsAppConfig(
  overrides: Partial<ExtensionConfig> = {},
): ExtensionConfig {
  return {
    ...DEFAULT_EXTENSION_CONFIG,
    monitoringEnabled: true,
    instantOrderEnabled: true,
    sameDayEnabled: true,
    whatsappEnabled: true,
    whatsappGatewayUrl: TEST_GATEWAY_URL,
    whatsappUsername: TEST_USERNAME,
    whatsappPassword: TEST_PASSWORD,
    whatsappTargetPhone: TEST_TARGET_GROUP,
    ...overrides,
  };
}

function makeInstantOrder(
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

function makeSameDayOrder(
  overrides: Partial<SameDayOrderEvent> = {},
): SameDayOrderEvent {
  return {
    kind: "same-day-order",
    regionId: "seller.shopee.co.id",
    orderSn: "261127SD0001",
    shippingService: "SPX Same Day",
    pickupSla: "Atur pickup sebelum 15:00",
    itemSummary: "Matcha Latte 1L (x1)",
    detectedAtMs: BASE_NOW_MS,
    detectionSource: "network-intercept",
    ...overrides,
  };
}

function readHeadersMap(headersInit: RequestInit["headers"]): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headersInit) {
    return result;
  }
  if (headersInit instanceof Headers) {
    headersInit.forEach((value, key) => {
      result[key] = value;
    });
    return result;
  }
  if (Array.isArray(headersInit)) {
    for (const [key, value] of headersInit) {
      result[key] = value;
    }
    return result;
  }
  for (const [key, value] of Object.entries(headersInit)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

function assertNoSecretsOrLabeledPiiLeak(text: string): void {
  expect(text).not.toContain(TEST_PASSWORD);
  expect(text).not.toContain(`${TEST_USERNAME}:${TEST_PASSWORD}`);
  expect(text).not.toContain(TEST_BASIC_TOKEN);
  expect(text).not.toContain(`Authorization: Basic ${TEST_BASIC_TOKEN}`);
  expect(text.replace(LABELED_PII_PATTERN, "")).toBe(text);
}

describe("Background WhatsApp Dispatcher, Bounded Retry & Host Permission Pre-Flight", () => {
  it("[WA-01] delivers Instant and Same Day Alert Batches and single-attempt sendTestMessage (even when disabled) while preserving Telegram health", async () => {
    const seededHealth: HealthStatus = {
      ...createDefaultHealthStatus(true),
      ordersTabOpen: true,
      sessionState: "authenticated",
      lastCheckAtMs: BASE_NOW_MS - 1_000,
      telegram: {
        status: "healthy",
        lastAttemptAtMs: BASE_NOW_MS - 5_000,
        lastSuccessAtMs: BASE_NOW_MS - 5_000,
        lastErrorMessage: null,
      },
    };

    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeWhatsAppConfig({
        whatsappGatewayUrl: "https://gateway.example.com:8443/api/",
      }),
      [STORAGE_KEYS.healthStatus]: seededHealth,
    });
    const fakeAlarms = createFakeAlarmsApi();
    const fakePerms = createFakePermissionsApi([TEST_GATEWAY_ORIGIN_PATTERN]);

    const fetchCalls: Array<{
      url: string;
      method: string | undefined;
      headers: Record<string, string>;
      body: string;
    }> = [];

    const fetchImpl: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      fetchCalls.push({
        url,
        method: init?.method,
        headers: readHeadersMap(init?.headers),
        body: typeof init?.body === "string" ? init.body : "",
      });
      return new Response(
        JSON.stringify({
          code: "SUCCESS",
          results: { message_id: `wa-msg-${fetchCalls.length}` },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    let currentMs = BASE_NOW_MS;
    const storage = createChromeLocalStorageAdapter(fakeStorage.area);
    const dispatcher = createWhatsAppDispatcher({
      storage,
      alarms: createAlarmsAdapter(fakeAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl,
      nowMs: () => currentMs,
    });

    const config = makeWhatsAppConfig({
      whatsappGatewayUrl: "https://gateway.example.com:8443/api/",
    });
    const decision = decideAlertDispatch(
      [makeInstantOrder(), makeSameDayOrder()],
      { windowFocused: true, activeTabKind: "orders", nowMs: currentMs },
      config,
    );
    expect(decision.whatsapp).toHaveLength(2);

    const instantResult = await dispatcher.dispatchPlan(decision.whatsapp[0]!);
    expect(instantResult).toEqual({
      outcome: "sent",
      attempt: 1,
      messageId: "wa-msg-1",
      redactedUrl: "https://gateway.example.com:8443/api/send/message",
    });

    currentMs += 2_000;
    const batchResults = await dispatcher.dispatchPlans([decision.whatsapp[1]!]);
    expect(batchResults).toHaveLength(1);
    expect(batchResults[0]?.outcome).toBe("sent");

    expect(fakePerms.containsCalls).toEqual([
      [TEST_GATEWAY_ORIGIN_PATTERN],
      [TEST_GATEWAY_ORIGIN_PATTERN],
    ]);
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[0]?.url).toBe(
      "https://gateway.example.com:8443/api/send/message",
    );
    expect(fetchCalls[0]?.method).toBe("POST");
    expect(fetchCalls[0]?.headers["Content-Type"]).toBe("application/json");
    expect(fetchCalls[0]?.headers.Authorization).toBe(`Basic ${TEST_BASIC_TOKEN}`);

    const firstPayload = WhatsAppSendBodySchema.parse(
      JSON.parse(fetchCalls[0]?.body ?? "{}"),
    );
    expect(firstPayload.phone).toBe(TEST_TARGET_GROUP);
    expect(firstPayload.message).toContain("🚨 ORDER INSTANT BARU");
    expect(firstPayload.message).toContain("- No. Pesanan: 261127D3T4TA0C");

    const secondPayload = WhatsAppSendBodySchema.parse(
      JSON.parse(fetchCalls[1]?.body ?? "{}"),
    );
    expect(secondPayload.phone).toBe(TEST_TARGET_GROUP);
    expect(secondPayload.message).toContain("📦 ORDER SAME DAY");
    expect(secondPayload.message).toContain("- No. Pesanan: 261127SD0001");

    const healthAfterOrder = HealthStatusSchema.parse(
      await storage.get(STORAGE_KEYS.healthStatus),
    );
    expect(healthAfterOrder.whatsapp).toEqual({
      status: "healthy",
      lastAttemptAtMs: BASE_NOW_MS + 2_000,
      lastSuccessAtMs: BASE_NOW_MS + 2_000,
      lastErrorMessage: null,
    });
    expect(healthAfterOrder.telegram).toEqual(seededHealth.telegram);
    expect(healthAfterOrder.ordersTabOpen).toBe(true);
    expect(healthAfterOrder.sessionState).toBe("authenticated");

    // sendTestMessage succeeds even when whatsappEnabled is false and schedules are outside window
    await storage.set(
      STORAGE_KEYS.config,
      makeWhatsAppConfig({
        whatsappEnabled: false,
        instantScheduleEnabled: true,
        instantScheduleStartTime: "00:00",
        instantScheduleEndTime: "00:01",
      }),
    );
    currentMs += 3_000;
    const testResult = await dispatcher.sendTestMessage();
    expect(testResult.outcome).toBe("sent");
    expect(fetchCalls).toHaveLength(3);

    // sendTestMessage must execute single-attempt (attemptMax: 1) with zero retries on 503
    const failingTestDispatcher = createWhatsAppDispatcher({
      storage,
      alarms: createAlarmsAdapter(fakeAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: async () => new Response("Gateway down", { status: 503 }),
      nowMs: () => currentMs,
    });
    const failedTest = await failingTestDispatcher.sendTestMessage();
    expect(failedTest.outcome).toBe("failed-permanent");
    if (failedTest.outcome === "failed-permanent") {
      expect(failedTest.attempt).toBe(1);
      expect(failedTest.exhausted).toBe(true);
    }
    expect(fakeAlarms.alarms.size).toBe(0);
    expect(await failingTestDispatcher.getPendingJobs()).toEqual([]);
  });

  it("[WA-03] retries transient TypeError, HTTP 503, and HTTP 429 Retry-After across Service Worker restarts up to 3 attempts and records redacted exhaustion", async () => {
    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeWhatsAppConfig(),
    });
    const fakeAlarms = createFakeAlarmsApi();
    const fakePerms = createFakePermissionsApi([TEST_GATEWAY_ORIGIN_PATTERN]);
    const storage = createChromeLocalStorageAdapter(fakeStorage.area);

    let attemptCall = 0;
    let currentMs = BASE_NOW_MS;

    const createFetch = (): FetchLike => async () => {
      attemptCall += 1;
      if (attemptCall === 1) {
        throw new TypeError(`Failed to fetch https://${TEST_USERNAME}:${TEST_PASSWORD}@gateway.example.com`);
      }
      if (attemptCall === 2) {
        return new Response(
          `Service Unavailable for Authorization: Basic ${TEST_BASIC_TOKEN}`,
          { status: 503 },
        );
      }
      return new Response(
        JSON.stringify({
          error: `Exhausted with password ${TEST_PASSWORD} (${TEST_USERNAME}:${TEST_PASSWORD})`,
        }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      );
    };

    const dispatcherBeforeRestart = createWhatsAppDispatcher({
      storage,
      alarms: createAlarmsAdapter(fakeAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: createFetch(),
      nowMs: () => currentMs,
    });

    const plan = decideAlertDispatch(
      [makeInstantOrder()],
      { windowFocused: false, activeTabKind: "none", nowMs: currentMs },
      makeWhatsAppConfig(),
    ).whatsapp[0]!;

    // Attempt 1 -> network TypeError -> schedule retry #2 in 5_000ms
    const res1 = await dispatcherBeforeRestart.dispatchPlan(plan);
    expect(res1.outcome).toBe("retry-scheduled");
    if (res1.outcome !== "retry-scheduled") {
      return;
    }
    expect(res1.attempt).toBe(1);
    expect(res1.nextAttempt).toBe(2);
    expect(res1.alarmName.startsWith(WHATSAPP_RETRY_ALARM_PREFIX)).toBe(true);
    expect(res1.retryDelayMs).toBe(5_000);
    expect(fakeAlarms.alarms.get(res1.alarmName)?.scheduledTime).toBe(
      BASE_NOW_MS + 5_000,
    );

    const healthAfter1 = HealthStatusSchema.parse(
      await storage.get(STORAGE_KEYS.healthStatus),
    );
    expect(healthAfter1.whatsapp.status).toBe("retrying");
    assertNoSecretsOrLabeledPiiLeak(healthAfter1.whatsapp.lastErrorMessage ?? "");

    // Simulate Service Worker restart with fresh dispatcher instance reading persisted storage
    currentMs += 5_000;
    const dispatcherAfterRestart1 = createWhatsAppDispatcher({
      storage,
      alarms: createAlarmsAdapter(fakeAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: createFetch(),
      nowMs: () => currentMs,
    });

    const res2 = await dispatcherAfterRestart1.handleAlarm(res1.alarmName);
    expect(res2?.outcome).toBe("retry-scheduled");
    if (res2?.outcome === "retry-scheduled") {
      expect(res2.attempt).toBe(2);
      expect(res2.nextAttempt).toBe(3);
      expect(res2.retryDelayMs).toBe(10_000);
      expect(fakeAlarms.alarms.get(res1.alarmName)?.scheduledTime).toBe(
        BASE_NOW_MS + 15_000,
      );
    }
    const healthAfter2 = HealthStatusSchema.parse(
      await storage.get(STORAGE_KEYS.healthStatus),
    );
    expect(healthAfter2.whatsapp.status).toBe("retrying");
    assertNoSecretsOrLabeledPiiLeak(healthAfter2.whatsapp.lastErrorMessage ?? "");

    // Simulate second Service Worker restart for attempt 3 -> exhausted permanent failure
    currentMs += 10_000;
    const dispatcherAfterRestart2 = createWhatsAppDispatcher({
      storage,
      alarms: createAlarmsAdapter(fakeAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: createFetch(),
      nowMs: () => currentMs,
    });

    const res3 = await dispatcherAfterRestart2.handleAlarm(res1.alarmName);
    expect(res3?.outcome).toBe("failed-permanent");
    if (res3?.outcome === "failed-permanent") {
      expect(res3.attempt).toBe(3);
      expect(res3.exhausted).toBe(true);
      assertNoSecretsOrLabeledPiiLeak(res3.diagnosticMessage);
    }
    expect(attemptCall).toBe(3);
    expect(await dispatcherAfterRestart2.getPendingJobs()).toEqual([]);
    expect(fakeAlarms.alarms.size).toBe(0);

    const healthAfterExhausted = HealthStatusSchema.parse(
      await storage.get(STORAGE_KEYS.healthStatus),
    );
    expect(healthAfterExhausted.whatsapp.status).toBe("error");
    assertNoSecretsOrLabeledPiiLeak(
      healthAfterExhausted.whatsapp.lastErrorMessage ?? "",
    );

    const diagLog = await loadDiagnosticLog(storage);
    expect(diagLog.some((entry) => entry.category === "whatsapp" && entry.level === "error")).toBe(true);
    for (const entry of diagLog) {
      assertNoSecretsOrLabeledPiiLeak(entry.message);
    }

    // Verify HTTP 429 Retry-After seconds scheduling + recovery to healthy on retry success
    let rateLimitCalls = 0;
    const rateLimitDispatcher = createWhatsAppDispatcher({
      storage,
      alarms: createAlarmsAdapter(fakeAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: async () => {
        rateLimitCalls += 1;
        if (rateLimitCalls === 1) {
          return new Response(JSON.stringify({ error: "Too many requests" }), {
            status: 429,
            headers: { "Retry-After": "25" },
          });
        }
        return new Response(JSON.stringify({ message_id: "recovered-1" }), {
          status: 200,
        });
      },
      nowMs: () => currentMs,
    });

    const rateLimitRes = await rateLimitDispatcher.dispatchPlan(plan);
    expect(rateLimitRes.outcome).toBe("retry-scheduled");
    if (rateLimitRes.outcome === "retry-scheduled") {
      expect(rateLimitRes.retryDelayMs).toBeGreaterThanOrEqual(25_000);
      expect(fakeAlarms.alarms.get(rateLimitRes.alarmName)?.scheduledTime).toBe(
        currentMs + rateLimitRes.retryDelayMs,
      );
      currentMs += rateLimitRes.retryDelayMs;
      const recoveredRes = await rateLimitDispatcher.handleAlarm(
        rateLimitRes.alarmName,
      );
      expect(recoveredRes?.outcome).toBe("sent");
    }
    const recoveredHealth = HealthStatusSchema.parse(
      await storage.get(STORAGE_KEYS.healthStatus),
    );
    expect(recoveredHealth.whatsapp.status).toBe("healthy");
    expect(recoveredHealth.whatsapp.lastErrorMessage).toBeNull();
    expect(recoveredHealth.whatsapp.lastSuccessAtMs).toBe(currentMs);
  });

  it("[EDGE-WA-02] deduplicates concurrent handleAlarm calls and cancels pending retries with zero network requests if WhatsApp is disabled or credentials are cleared", async () => {
    const alarmName = `${WHATSAPP_RETRY_ALARM_PREFIX}wa-1`;
    const seededJob: PendingWhatsAppJob = {
      id: "wa-1",
      alarmName,
      eventKind: "instant-order",
      regionId: "seller.shopee.co.id",
      text: "🚨 ORDER INSTANT BARU\n- No. Pesanan: 261127D3T4TA0C\n- Kurir: GoSend Instant",
      attempt: 2,
      maxAttempts: 3,
      createdAtMs: BASE_NOW_MS,
      nextAttemptAtMs: BASE_NOW_MS + 5_000,
      lastErrorMessage: "Previous transient error",
    };

    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeWhatsAppConfig(),
      [STORAGE_KEYS.pendingWhatsAppJobs]: [seededJob],
    });
    const fakeAlarms = createFakeAlarmsApi();
    await fakeAlarms.api.create(alarmName, { when: BASE_NOW_MS + 5_000 });
    const fakePerms = createFakePermissionsApi([TEST_GATEWAY_ORIGIN_PATTERN]);
    const storage = createChromeLocalStorageAdapter(fakeStorage.area);

    const fetchStarted = createDeferred<void>();
    const fetchGate = createDeferred<Response>();
    let fetchCount = 0;

    const dispatcher = createWhatsAppDispatcher({
      storage,
      alarms: createAlarmsAdapter(fakeAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: async () => {
        fetchCount += 1;
        fetchStarted.resolve();
        return fetchGate.promise;
      },
      nowMs: () => BASE_NOW_MS + 5_000,
    });

    const firstCall = dispatcher.handleAlarm(alarmName);
    const duplicateCall = dispatcher.handleAlarm(alarmName);

    await fetchStarted.promise;
    expect(await duplicateCall).toBeNull();

    fetchGate.resolve(
      new Response(JSON.stringify({ message_id: "dedup-ok" }), { status: 200 }),
    );
    const firstResult = await firstCall;
    expect(firstResult?.outcome).toBe("sent");
    expect(fetchCount).toBe(1);
    expect(await dispatcher.getPendingJobs()).toEqual([]);

    // Non-matching alarm prefix returns null cleanly
    expect(await dispatcher.handleAlarm("telegram-retry:tg-1")).toBeNull();

    // Disabling whatsappEnabled cancels pending job & clears alarm with zero fetch calls
    const jobDisabled: PendingWhatsAppJob = { ...seededJob, id: "wa-disabled", alarmName: `${WHATSAPP_RETRY_ALARM_PREFIX}wa-disabled` };
    await storage.set(STORAGE_KEYS.pendingWhatsAppJobs, [jobDisabled]);
    await fakeAlarms.api.create(jobDisabled.alarmName, { when: BASE_NOW_MS + 5_000 });
    await storage.set(
      STORAGE_KEYS.config,
      makeWhatsAppConfig({ whatsappEnabled: false }),
    );

    let zeroFetchCalls = 0;
    const cancelDispatcher = createWhatsAppDispatcher({
      storage,
      alarms: createAlarmsAdapter(fakeAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: async () => {
        zeroFetchCalls += 1;
        return new Response("unexpected", { status: 200 });
      },
      nowMs: () => BASE_NOW_MS + 5_000,
    });

    const disabledRes = await cancelDispatcher.handleAlarm(jobDisabled.alarmName);
    expect(disabledRes).toEqual({ outcome: "skipped", reason: "disabled" });
    expect(zeroFetchCalls).toBe(0);
    expect(await cancelDispatcher.getPendingJobs()).toEqual([]);
    expect(fakeAlarms.alarms.has(jobDisabled.alarmName)).toBe(false);

    // Clearing credentials (whatsappGatewayUrl / whatsappTargetPhone) cancels pending job with zero fetch calls
    const jobCleared: PendingWhatsAppJob = { ...seededJob, id: "wa-cleared", alarmName: `${WHATSAPP_RETRY_ALARM_PREFIX}wa-cleared` };
    await storage.set(STORAGE_KEYS.pendingWhatsAppJobs, [jobCleared]);
    await fakeAlarms.api.create(jobCleared.alarmName, { when: BASE_NOW_MS + 5_000 });
    await storage.set(
      STORAGE_KEYS.config,
      makeWhatsAppConfig({
        whatsappEnabled: true,
        whatsappGatewayUrl: "",
        whatsappTargetPhone: "",
      }),
    );

    const clearedRes = await cancelDispatcher.handleAlarm(jobCleared.alarmName);
    expect(clearedRes).toEqual({
      outcome: "skipped",
      reason: "missing-credentials",
    });
    expect(zeroFetchCalls).toBe(0);
    expect(await cancelDispatcher.getPendingJobs()).toEqual([]);
    expect(fakeAlarms.alarms.has(jobCleared.alarmName)).toBe(false);
    const unconfiguredHealth = HealthStatusSchema.parse(
      await storage.get(STORAGE_KEYS.healthStatus),
    );
    expect(unconfiguredHealth.whatsapp.status).toBe("unconfigured");
  });

  it("[EDGE-WA-03] prunes corrupted pendingWhatsAppJobs via PendingWhatsAppJobSchema, fails fast when host permission is revoked mid-retry, and serializes concurrent storage mutations", async () => {
    const alarmName = `${WHATSAPP_RETRY_ALARM_PREFIX}wa-2`;
    const validJob: PendingWhatsAppJob = {
      id: "wa-2",
      alarmName,
      eventKind: "same-day-order",
      regionId: "seller.shopee.co.id",
      text: "📦 ORDER SAME DAY\n- No. Pesanan: 261127SD0001\n- Kurir: SPX Same Day",
      attempt: 2,
      maxAttempts: 3,
      createdAtMs: BASE_NOW_MS,
      nextAttemptAtMs: BASE_NOW_MS + 5_000,
      lastErrorMessage: "Previous 503",
    };

    expect(PendingWhatsAppJobSchema.safeParse(validJob).success).toBe(true);
    expect(
      PendingWhatsAppJobSchema.safeParse({
        ...validJob,
        attempt: 99,
      }).success,
    ).toBe(false);

    const seededHealth: HealthStatus = {
      ...createDefaultHealthStatus(true),
      ordersTabOpen: true,
      sessionState: "authenticated",
      lastCheckAtMs: BASE_NOW_MS,
      telegram: {
        status: "healthy",
        lastAttemptAtMs: BASE_NOW_MS - 2_000,
        lastSuccessAtMs: BASE_NOW_MS - 2_000,
        lastErrorMessage: null,
      },
    };

    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeWhatsAppConfig(),
      [STORAGE_KEYS.healthStatus]: seededHealth,
      [STORAGE_KEYS.pendingWhatsAppJobs]: [
        validJob,
        { id: "corrupt-attempt", alarmName: "whatsapp-retry:bad", attempt: 99 },
        "not-an-object",
        null,
      ],
    });
    const fakeAlarms = createFakeAlarmsApi();
    await fakeAlarms.api.create(alarmName, { when: BASE_NOW_MS + 5_000 });
    const fakePerms = createFakePermissionsApi([TEST_GATEWAY_ORIGIN_PATTERN]);
    const storage = createChromeLocalStorageAdapter(fakeStorage.area);

    let fetchCount = 0;
    const dispatcher = createWhatsAppDispatcher({
      storage,
      alarms: createAlarmsAdapter(fakeAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response("Server Error", { status: 503 });
      },
      nowMs: () => BASE_NOW_MS + 5_000,
    });

    // Pruning check preserves validJob and drops corrupted entries
    const prunedJobs = await dispatcher.getPendingJobs();
    expect(prunedJobs).toEqual([validJob]);
    expect(await storage.get(STORAGE_KEYS.pendingWhatsAppJobs)).toEqual([validJob]);

    // Revoke host permission before retry alarm fires -> zero fetch, job removed, status: "error"
    fakePerms.grantedOrigins.delete(TEST_GATEWAY_ORIGIN_PATTERN);
    const revokedRes = await dispatcher.handleAlarm(alarmName);
    expect(revokedRes?.outcome).toBe("failed-permanent");
    expect(fetchCount).toBe(0);
    expect(await dispatcher.getPendingJobs()).toEqual([]);
    expect(fakeAlarms.alarms.has(alarmName)).toBe(false);

    const healthAfterRevoke = HealthStatusSchema.parse(
      await storage.get(STORAGE_KEYS.healthStatus),
    );
    expect(healthAfterRevoke.whatsapp.status).toBe("error");
    expect(healthAfterRevoke.whatsapp.lastErrorMessage?.toLowerCase()).toContain(
      "permission",
    );
    expect(healthAfterRevoke.whatsapp.lastErrorMessage?.toLowerCase()).toContain(
      "options",
    );
    assertNoSecretsOrLabeledPiiLeak(
      healthAfterRevoke.whatsapp.lastErrorMessage ?? "",
    );
    expect(healthAfterRevoke.telegram).toEqual(seededHealth.telegram);

    // Concurrent storage read-modify-write serialization with delayed storage area
    fakePerms.grantedOrigins.add(TEST_GATEWAY_ORIGIN_PATTERN);
    const delayedStorageArea = createFakeStorageArea(
      {
        [STORAGE_KEYS.config]: makeWhatsAppConfig(),
        [STORAGE_KEYS.healthStatus]: seededHealth,
      },
      { delayGetMs: 10, delaySetMs: 10 },
    );
    const delayedStorage = createChromeLocalStorageAdapter(delayedStorageArea.area);
    const concurrentAlarms = createFakeAlarmsApi();
    const concurrentDispatcher = createWhatsAppDispatcher({
      storage: delayedStorage,
      alarms: createAlarmsAdapter(concurrentAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: async () => new Response("Unavailable", { status: 503 }),
      nowMs: () => BASE_NOW_MS,
    });

    const plan1 = decideAlertDispatch(
      [makeInstantOrder({ orderSn: "261127CONC01" })],
      { windowFocused: false, activeTabKind: "none", nowMs: BASE_NOW_MS },
      makeWhatsAppConfig(),
    ).whatsapp[0]!;
    const plan2 = decideAlertDispatch(
      [makeSameDayOrder({ orderSn: "261127CONC02" })],
      { windowFocused: false, activeTabKind: "none", nowMs: BASE_NOW_MS },
      makeWhatsAppConfig(),
    ).whatsapp[0]!;
    const plan3 = decideAlertDispatch(
      [makeInstantOrder({ orderSn: "261127CONC03" })],
      { windowFocused: false, activeTabKind: "none", nowMs: BASE_NOW_MS },
      makeWhatsAppConfig(),
    ).whatsapp[0]!;

    const concurrentResults = await Promise.all([
      concurrentDispatcher.dispatchPlan(plan1),
      concurrentDispatcher.dispatchPlan(plan2),
      concurrentDispatcher.dispatchPlan(plan3),
    ]);

    for (const res of concurrentResults) {
      expect(res.outcome).toBe("retry-scheduled");
    }
    const persistedJobs = await concurrentDispatcher.getPendingJobs();
    expect(persistedJobs).toHaveLength(3);
    expect(new Set(persistedJobs.map((job) => job.id)).size).toBe(3);

    const concurrentDiagLog = await loadDiagnosticLog(delayedStorage);
    expect(
      concurrentDiagLog.filter((entry) => entry.category === "whatsapp"),
    ).toHaveLength(3);
  });

  it("[ERR-WA-02] fails fast before fetch when host permission is missing and on permanent HTTP 400/401/403/404 with secret-redacted diagnostics", async () => {
    const seededHealth: HealthStatus = {
      ...createDefaultHealthStatus(true),
      ordersTabOpen: false,
      sessionState: "authenticated",
      lastCheckAtMs: BASE_NOW_MS,
      telegram: {
        status: "healthy",
        lastAttemptAtMs: BASE_NOW_MS - 1_000,
        lastSuccessAtMs: BASE_NOW_MS - 1_000,
        lastErrorMessage: null,
      },
    };

    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeWhatsAppConfig({
        whatsappGatewayUrl: "https://gateway.example.com:8443/api",
      }),
      [STORAGE_KEYS.healthStatus]: seededHealth,
    });
    const fakeAlarms = createFakeAlarmsApi();
    const fakePerms = createFakePermissionsApi([]); // No permission granted!
    const storage = createChromeLocalStorageAdapter(fakeStorage.area);

    let fetchCalls = 0;
    const missingPermDispatcher = createWhatsAppDispatcher({
      storage,
      alarms: createAlarmsAdapter(fakeAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response("Should not be called", { status: 200 });
      },
      nowMs: () => BASE_NOW_MS,
    });

    const plan = decideAlertDispatch(
      [makeInstantOrder()],
      { windowFocused: false, activeTabKind: "none", nowMs: BASE_NOW_MS },
      makeWhatsAppConfig(),
    ).whatsapp[0]!;

    const missingPermRes = await missingPermDispatcher.dispatchPlan(plan);
    expect(missingPermRes.outcome).toBe("failed-permanent");
    expect(fetchCalls).toBe(0);
    expect(fakeAlarms.alarms.size).toBe(0);
    expect(fakePerms.containsCalls).toEqual([[TEST_GATEWAY_ORIGIN_PATTERN]]);

    if (missingPermRes.outcome === "failed-permanent") {
      expect(missingPermRes.exhausted).toBe(false);
      expect(missingPermRes.diagnosticMessage.toLowerCase()).toContain("options");
      assertNoSecretsOrLabeledPiiLeak(missingPermRes.diagnosticMessage);
    }

    const healthMissingPerm = HealthStatusSchema.parse(
      await storage.get(STORAGE_KEYS.healthStatus),
    );
    expect(healthMissingPerm.whatsapp.status).toBe("error");
    expect(healthMissingPerm.whatsapp.lastErrorMessage?.toLowerCase()).toContain(
      "options",
    );
    assertNoSecretsOrLabeledPiiLeak(
      healthMissingPerm.whatsapp.lastErrorMessage ?? "",
    );
    expect(healthMissingPerm.telegram).toEqual(seededHealth.telegram);

    // sendTestMessage also fails fast pre-flight when host permission is missing
    const testMissingPerm = await missingPermDispatcher.sendTestMessage();
    expect(testMissingPerm.outcome).toBe("failed-permanent");
    expect(fetchCalls).toBe(0);

    // Grant permission and verify permanent HTTP 400, 401, 403, 404 fail fast with redacted secrets
    fakePerms.grantedOrigins.add(TEST_GATEWAY_ORIGIN_PATTERN);
    for (const statusCode of [400, 401, 403, 404] as const) {
      const permanentDispatcher = createWhatsAppDispatcher({
        storage,
        alarms: createAlarmsAdapter(fakeAlarms.api),
        permissions: createWhatsAppGatewayPermissionsAdapter({
          permissions: fakePerms.api,
        }),
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              error: `Rejected at https://${TEST_USERNAME}:${TEST_PASSWORD}@gateway.example.com with Authorization: Basic ${TEST_BASIC_TOKEN} and password ${TEST_PASSWORD}`,
            }),
            { status: statusCode, headers: { "Content-Type": "application/json" } },
          ),
        nowMs: () => BASE_NOW_MS,
      });

      const res = await permanentDispatcher.dispatchPlan(plan);
      expect(res.outcome).toBe("failed-permanent");
      if (res.outcome === "failed-permanent") {
        expect(res.exhausted).toBe(false);
        expect(res.classification.statusCode).toBe(statusCode);
        expect(res.classification.retryable).toBe(false);
        assertNoSecretsOrLabeledPiiLeak(res.diagnosticMessage);
        assertNoSecretsOrLabeledPiiLeak(res.classification.diagnosticMessage);
      }
      expect(fakeAlarms.alarms.size).toBe(0);
      expect(await permanentDispatcher.getPendingJobs()).toEqual([]);

      const health = HealthStatusSchema.parse(
        await storage.get(STORAGE_KEYS.healthStatus),
      );
      expect(health.whatsapp.status).toBe("error");
      assertNoSecretsOrLabeledPiiLeak(health.whatsapp.lastErrorMessage ?? "");
      expect(health.telegram).toEqual(seededHealth.telegram);
    }

    const diagEntries = await loadDiagnosticLog(storage);
    expect(diagEntries.length).toBeGreaterThanOrEqual(4);
    for (const entry of diagEntries) {
      assertNoSecretsOrLabeledPiiLeak(entry.message);
    }
  });

  it("[ERR-WA-03] rolls back orphaned pendingWhatsAppJobs entry and records secret-redacted error if alarms.scheduleInMs rejects", async () => {
    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeWhatsAppConfig(),
    });
    const fakeAlarms = createFakeAlarmsApi();
    const fakePerms = createFakePermissionsApi([TEST_GATEWAY_ORIGIN_PATTERN]);
    const storage = createChromeLocalStorageAdapter(fakeStorage.area);

    const dispatcher = createWhatsAppDispatcher({
      storage,
      alarms: createAlarmsAdapter({
        ...fakeAlarms.api,
        async create(): Promise<void> {
          throw new Error(`Alarm quota exceeded for ${TEST_USERNAME}:${TEST_PASSWORD}`);
        },
      }),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: async () =>
        new Response(
          `Gateway 503 with Authorization: Basic ${TEST_BASIC_TOKEN} and ${TEST_PASSWORD}`,
          { status: 503 },
        ),
      nowMs: () => BASE_NOW_MS,
    });

    const plan = decideAlertDispatch(
      [makeInstantOrder()],
      { windowFocused: false, activeTabKind: "none", nowMs: BASE_NOW_MS },
      makeWhatsAppConfig(),
    ).whatsapp[0]!;

    const result = await dispatcher.dispatchPlan(plan);
    expect(result.outcome).toBe("failed-permanent");
    if (result.outcome === "failed-permanent") {
      expect(result.exhausted).toBe(false);
      assertNoSecretsOrLabeledPiiLeak(result.diagnosticMessage);
      expect(result.diagnosticMessage).toContain("Alarm quota exceeded");
    }

    expect(await dispatcher.getPendingJobs()).toEqual([]);
    const health = HealthStatusSchema.parse(
      await storage.get(STORAGE_KEYS.healthStatus),
    );
    expect(health.whatsapp.status).toBe("error");
    assertNoSecretsOrLabeledPiiLeak(health.whatsapp.lastErrorMessage ?? "");

    const diagEntries = await loadDiagnosticLog(storage);
    const errorEntries = diagEntries.filter(
      (entry) => entry.category === "whatsapp" && entry.level === "error",
    );
    expect(errorEntries).toHaveLength(1);
    assertNoSecretsOrLabeledPiiLeak(errorEntries[0]?.message ?? "");
  });

  it("supports dispatchBatch and skips cleanly on disabled, missing-credentials, and empty-message inputs", async () => {
    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeWhatsAppConfig({
        whatsappUsername: "",
        whatsappPassword: "",
      }),
    });
    const fakeAlarms = createFakeAlarmsApi();
    const fakePerms = createFakePermissionsApi([TEST_GATEWAY_ORIGIN_PATTERN]);
    const storage = createChromeLocalStorageAdapter(fakeStorage.area);

    const fetchCalls: Array<{ headers: Record<string, string>; body: string }> = [];
    const dispatcher = createWhatsAppDispatcher({
      storage,
      alarms: createAlarmsAdapter(fakeAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: async (_input, init) => {
        fetchCalls.push({
          headers: readHeadersMap(init?.headers),
          body: typeof init?.body === "string" ? init.body : "",
        });
        return new Response(JSON.stringify({ id: "batch-msg-1" }), { status: 200 });
      },
      nowMs: () => BASE_NOW_MS,
    });

    const batchRes = await dispatcher.dispatchBatch({
      kind: "instant-order",
      orders: [
        makeInstantOrder({ orderSn: "261127BATCH01" }),
        makeInstantOrder({ orderSn: "261127BATCH02" }),
      ],
    });
    expect(batchRes.outcome).toBe("sent");
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.headers.Authorization).toBeUndefined();
    const payload = WhatsAppSendBodySchema.parse(
      JSON.parse(fetchCalls[0]?.body ?? "{}"),
    );
    expect(payload.message).toContain("🚨 ORDER INSTANT BARU (2 order)");

    const emptyRes = await dispatcher.dispatchBatch([]);
    expect(emptyRes).toEqual({ outcome: "skipped", reason: "empty-message" });

    await storage.set(
      STORAGE_KEYS.config,
      makeWhatsAppConfig({ whatsappEnabled: false }),
    );
    const disabledPlan = decideAlertDispatch(
      [makeInstantOrder()],
      { windowFocused: false, activeTabKind: "none", nowMs: BASE_NOW_MS },
      makeWhatsAppConfig(),
    ).whatsapp[0]!;
    expect(await dispatcher.dispatchPlan(disabledPlan)).toEqual({
      outcome: "skipped",
      reason: "disabled",
    });

    await storage.set(
      STORAGE_KEYS.config,
      makeWhatsAppConfig({
        whatsappEnabled: false,
        whatsappGatewayUrl: "",
        whatsappTargetPhone: "",
      }),
    );
    expect(await dispatcher.sendTestMessage()).toEqual({
      outcome: "skipped",
      reason: "missing-credentials",
    });
    const health = HealthStatusSchema.parse(
      await storage.get(STORAGE_KEYS.healthStatus),
    );
    expect(health.whatsapp.status).toBe("unconfigured");
  });

  it("[EDGE-WA-01] honors HTTP 429 RFC HTTP-date and JSON retry_after in alarm scheduling and falls back safely on HTML 502", async () => {
    let currentMs = BASE_NOW_MS;
    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeWhatsAppConfig(),
    });
    const fakeAlarms = createFakeAlarmsApi();
    const fakePerms = createFakePermissionsApi([TEST_GATEWAY_ORIGIN_PATTERN]);
    const storage = createChromeLocalStorageAdapter(fakeStorage.area);

    let callCount = 0;
    const dispatcher = createWhatsAppDispatcher({
      storage,
      alarms: createAlarmsAdapter(fakeAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: async () => {
        callCount += 1;
        if (callCount === 1) {
          const retryDate = new Date(currentMs + 25_000).toUTCString();
          return new Response("Rate limited", {
            status: 429,
            headers: { "Retry-After": retryDate },
          });
        }
        if (callCount === 2) {
          return new Response(
            "<html><body><h1>502 Bad Gateway</h1></body></html>",
            { status: 502, headers: { "Content-Type": "text/html" } },
          );
        }
        return new Response(JSON.stringify({ retry_after: 25 }), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        });
      },
      nowMs: () => currentMs,
    });

    const plan = decideAlertDispatch(
      [makeInstantOrder()],
      { windowFocused: false, activeTabKind: "none", nowMs: currentMs },
      makeWhatsAppConfig(),
    ).whatsapp[0]!;

    const attempt1 = await dispatcher.dispatchPlan(plan);
    expect(attempt1.outcome).toBe("retry-scheduled");
    if (attempt1.outcome !== "retry-scheduled") {
      return;
    }
    expect(attempt1.retryDelayMs).toBeGreaterThanOrEqual(25_000);
    expect(fakeAlarms.alarms.get(attempt1.alarmName)?.scheduledTime).toBe(
      currentMs + attempt1.retryDelayMs,
    );

    currentMs += attempt1.retryDelayMs;
    const attempt2 = await dispatcher.handleAlarm(attempt1.alarmName);
    expect(attempt2?.outcome).toBe("retry-scheduled");
    if (attempt2?.outcome === "retry-scheduled") {
      expect(attempt2.retryDelayMs).toBe(10_000);
      expect(fakeAlarms.alarms.get(attempt1.alarmName)?.scheduledTime).toBe(
        currentMs + 10_000,
      );
      currentMs += attempt2.retryDelayMs;
    }

    const attempt3 = await dispatcher.handleAlarm(attempt1.alarmName);
    expect(attempt3?.outcome).toBe("failed-permanent");
    if (attempt3?.outcome === "failed-permanent") {
      expect(attempt3.exhausted).toBe(true);
      expect(attempt3.classification.retryAfterSeconds).toBe(25);
      assertNoSecretsOrLabeledPiiLeak(attempt3.diagnosticMessage);
    }
    expect(await dispatcher.getPendingJobs()).toEqual([]);
  });

  it("[EDGE-WA-02] / [EDGE-WA-03] / [ERR-WA-01] / [ERR-WA-03] clears retrying health on multi-job disable, handles local HTTP origins, serializes mixed concurrent dispatch+alarm, and rolls back on attempt-2 alarm rejection", async () => {
    const seededHealth: HealthStatus = {
      ...createDefaultHealthStatus(true),
      ordersTabOpen: true,
      sessionState: "authenticated",
      lastCheckAtMs: BASE_NOW_MS,
      telegram: {
        status: "healthy",
        lastAttemptAtMs: BASE_NOW_MS - 1_000,
        lastSuccessAtMs: BASE_NOW_MS - 1_000,
        lastErrorMessage: null,
      },
      whatsapp: {
        status: "retrying",
        lastAttemptAtMs: BASE_NOW_MS - 500,
        lastSuccessAtMs: null,
        lastErrorMessage: "Previous 503",
      },
    };

    const jobA: PendingWhatsAppJob = {
      id: "wa-multi-1",
      alarmName: `${WHATSAPP_RETRY_ALARM_PREFIX}wa-multi-1`,
      eventKind: "instant-order",
      regionId: "seller.shopee.co.id",
      text: "Order A",
      attempt: 2,
      maxAttempts: 3,
      createdAtMs: BASE_NOW_MS - 5_000,
      nextAttemptAtMs: BASE_NOW_MS,
      lastErrorMessage: "Previous 503",
    };
    const jobB: PendingWhatsAppJob = {
      ...jobA,
      id: "wa-multi-2",
      alarmName: `${WHATSAPP_RETRY_ALARM_PREFIX}wa-multi-2`,
      text: "Order B",
    };

    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeWhatsAppConfig({ whatsappEnabled: false }),
      [STORAGE_KEYS.healthStatus]: seededHealth,
      [STORAGE_KEYS.pendingWhatsAppJobs]: [jobA, jobB],
    });
    const fakeAlarms = createFakeAlarmsApi();
    await fakeAlarms.api.create(jobA.alarmName, { when: BASE_NOW_MS });
    await fakeAlarms.api.create(jobB.alarmName, { when: BASE_NOW_MS + 1_000 });
    const fakePerms = createFakePermissionsApi([TEST_GATEWAY_ORIGIN_PATTERN]);
    const storage = createChromeLocalStorageAdapter(fakeStorage.area);

    let fetchCount = 0;
    const dispatcher = createWhatsAppDispatcher({
      storage,
      alarms: createAlarmsAdapter(fakeAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response("unexpected", { status: 200 });
      },
      nowMs: () => BASE_NOW_MS,
    });

    const disableRes = await dispatcher.handleAlarm(jobA.alarmName);
    expect(disableRes).toEqual({ outcome: "skipped", reason: "disabled" });
    expect(fetchCount).toBe(0);
    expect(await dispatcher.getPendingJobs()).toEqual([]);
    expect(fakeAlarms.alarms.has(jobA.alarmName)).toBe(false);
    expect(fakeAlarms.alarms.has(jobB.alarmName)).toBe(false);
    const healthAfterDisable = HealthStatusSchema.parse(
      await storage.get(STORAGE_KEYS.healthStatus),
    );
    expect(healthAfterDisable.whatsapp.status).toBe("idle");
    expect(healthAfterDisable.whatsapp.lastErrorMessage).toBeNull();
    expect(healthAfterDisable.telegram).toEqual(seededHealth.telegram);

    // Non-array corrupted pendingWhatsAppJobs is pruned safely
    await storage.set(STORAGE_KEYS.pendingWhatsAppJobs, { corrupt: true });
    expect(await dispatcher.getPendingJobs()).toEqual([]);
    expect(fakeStorage.store.has(STORAGE_KEYS.pendingWhatsAppJobs)).toBe(false);

    // Local dev http://localhost:3000/send/message strips port for permission check and omits Authorization
    await storage.set(
      STORAGE_KEYS.config,
      makeWhatsAppConfig({
        whatsappEnabled: true,
        whatsappGatewayUrl: "http://localhost:3000/send/message",
        whatsappUsername: "",
        whatsappPassword: "",
      }),
    );
    fakePerms.grantedOrigins.add("http://localhost/*");
    let localUrl = "";
    let localAuth: string | undefined;
    const localDispatcher = createWhatsAppDispatcher({
      storage,
      alarms: createAlarmsAdapter(fakeAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: async (input, init) => {
        localUrl = typeof input === "string" ? input : input.toString();
        localAuth = readHeadersMap(init?.headers).Authorization;
        return new Response(JSON.stringify({ message_id: "local-1" }), {
          status: 200,
        });
      },
      nowMs: () => BASE_NOW_MS,
    });
    const localResult = await localDispatcher.sendTestMessage();
    expect(localResult.outcome).toBe("sent");
    expect(localUrl).toBe("http://localhost:3000/send/message");
    expect(localAuth).toBeUndefined();
    expect(fakePerms.containsCalls.slice(-1)[0]).toEqual(["http://localhost/*"]);

    // Permission check throwing rejects pre-flight cleanly without fetch and redacts configured secrets
    await storage.set(STORAGE_KEYS.config, makeWhatsAppConfig());
    const throwingPermDispatcher = createWhatsAppDispatcher({
      storage,
      alarms: createAlarmsAdapter(fakeAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: {
          ...fakePerms.api,
          async contains(): Promise<boolean> {
            throw new Error(`Permission DB unavailable for ${TEST_USERNAME}:${TEST_PASSWORD}`);
          },
        },
      }),
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response("unexpected", { status: 200 });
      },
      nowMs: () => BASE_NOW_MS,
    });
    const permErrRes = await throwingPermDispatcher.sendTestMessage();
    expect(permErrRes.outcome).toBe("failed-permanent");
    expect(fetchCount).toBe(0);
    if (permErrRes.outcome === "failed-permanent") {
      assertNoSecretsOrLabeledPiiLeak(permErrRes.diagnosticMessage);
    }

    // Non-JSON permanent 401 response redacts all Basic Auth secrets
    const nonJson401Dispatcher = createWhatsAppDispatcher({
      storage,
      alarms: createAlarmsAdapter(fakeAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: async () =>
        new Response(
          `Unauthorized for https://${TEST_USERNAME}:${TEST_PASSWORD}@gateway.example.com Authorization: Basic ${TEST_BASIC_TOKEN}`,
          { status: 401, headers: { "Content-Type": "text/plain" } },
        ),
      nowMs: () => BASE_NOW_MS,
    });
    const plan = decideAlertDispatch(
      [makeInstantOrder()],
      { windowFocused: false, activeTabKind: "none", nowMs: BASE_NOW_MS },
      makeWhatsAppConfig(),
    ).whatsapp[0]!;
    const authFailRes = await nonJson401Dispatcher.dispatchPlan(plan);
    expect(authFailRes.outcome).toBe("failed-permanent");
    if (authFailRes.outcome === "failed-permanent") {
      assertNoSecretsOrLabeledPiiLeak(authFailRes.diagnosticMessage);
    }

    // Concurrent dispatchPlan (503 retry) + handleAlarm (200 success on different job) under delayed storage
    const delayedStorageArea = createFakeStorageArea(
      {
        [STORAGE_KEYS.config]: makeWhatsAppConfig(),
        [STORAGE_KEYS.healthStatus]: seededHealth,
        [STORAGE_KEYS.pendingWhatsAppJobs]: [jobA],
      },
      { delayGetMs: 10, delaySetMs: 10 },
    );
    const delayedStorage = createChromeLocalStorageAdapter(delayedStorageArea.area);
    const mixedAlarms = createFakeAlarmsApi();
    await mixedAlarms.api.create(jobA.alarmName, { when: BASE_NOW_MS });

    const mixedDispatcher = createWhatsAppDispatcher({
      storage: delayedStorage,
      alarms: createAlarmsAdapter(mixedAlarms.api),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: async (_input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (body.includes("Order A")) {
          return new Response(JSON.stringify({ message_id: "alarm-ok" }), {
            status: 200,
          });
        }
        return new Response("Unavailable", { status: 503 });
      },
      nowMs: () => BASE_NOW_MS,
    });
    const [alarmOutcome, newDispatchOutcome] = await Promise.all([
      mixedDispatcher.handleAlarm(jobA.alarmName),
      mixedDispatcher.dispatchPlan(plan),
    ]);
    expect(alarmOutcome?.outcome).toBe("sent");
    expect(newDispatchOutcome.outcome).toBe("retry-scheduled");
    const finalMixedJobs = await mixedDispatcher.getPendingJobs();
    expect(finalMixedJobs).toHaveLength(1);
    expect(finalMixedJobs[0]?.id).not.toBe(jobA.id);

    // Attempt-2 alarm scheduling rejection during handleAlarm rolls back existing job cleanly
    const attempt2RollbackDispatcher = createWhatsAppDispatcher({
      storage: delayedStorage,
      alarms: createAlarmsAdapter({
        ...mixedAlarms.api,
        async create(): Promise<void> {
          throw new Error(`Alarm failure on retry 2 (${TEST_PASSWORD})`);
        },
      }),
      permissions: createWhatsAppGatewayPermissionsAdapter({
        permissions: fakePerms.api,
      }),
      fetchImpl: async () => new Response("Unavailable", { status: 503 }),
      nowMs: () => BASE_NOW_MS + 5_000,
    });
    const rollbackAttempt2 = await attempt2RollbackDispatcher.handleAlarm(
      finalMixedJobs[0]!.alarmName,
    );
    expect(rollbackAttempt2?.outcome).toBe("failed-permanent");
    expect(await attempt2RollbackDispatcher.getPendingJobs()).toEqual([]);
    const rollbackHealth = HealthStatusSchema.parse(
      await delayedStorage.get(STORAGE_KEYS.healthStatus),
    );
    expect(rollbackHealth.whatsapp.status).toBe("error");
    assertNoSecretsOrLabeledPiiLeak(
      rollbackHealth.whatsapp.lastErrorMessage ?? "",
    );
  });
});
