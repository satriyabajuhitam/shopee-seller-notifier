import { describe, expect, it } from "vitest";
import type { ChromeStorageLocalArea } from "../src/adapters/chrome-storage.js";
import { createChromeLocalStorageAdapter } from "../src/adapters/chrome-storage.js";
import type { AudioPlayCueRequest, AudioPlaybackResult } from "../src/adapters/chrome-offscreen.js";
import {
  createEventPipeline,
  type EventPipelineAudioChannel,
  type EventPipelineNotificationChannel,
  type EventPipelineTelegramChannel,
  type EventPipelineWhatsAppChannel,
} from "../src/background/event-pipeline.js";
import type { TelegramDispatchResult } from "../src/background/telegram-dispatcher.js";
import type { WhatsAppDispatchResult } from "../src/background/whatsapp-dispatcher.js";
import type {
  TelegramDispatchPlan,
  WhatsAppDispatchPlan,
} from "../src/core/alert-policy.js";
import { loadDiagnosticLog } from "../src/core/config.js";
import {
  DEFAULT_EXTENSION_CONFIG,
  DIAGNOSTIC_LOG_MAX_ENTRIES,
  HealthStatusSchema,
  STORAGE_KEYS,
  type ExtensionConfig,
  type InstantOrderEvent,
  type SameDayOrderEvent,
  type SellerRegionId,
} from "../src/core/contracts.js";
import { DedupStateSchema } from "../src/core/dedup-engine.js";
import {
  DOM_FALLBACK_RUNTIME_TYPE,
  INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
} from "../src/content/isolated-bridge.js";
import {
  BRIDGE_PROTOCOL_SOURCE,
  BRIDGE_PROTOCOL_VERSION,
} from "../src/content/main-intercept.js";

const BASE_NOW_MS = 1_732_680_000_000;
const VALID_BOT_TOKEN = "123456789:ABCDEFghijKLMNOpqrstUVwxyz";
const VALID_CHAT_ID = "987654321";
const VALID_WA_GATEWAY_URL = "https://wa-gateway.secret.example/api";
const VALID_WA_USERNAME = "wa-secret-user";
const VALID_WA_PASSWORD = "wa-secret-password-99";
const VALID_WA_TARGET_PHONE = "120363000000000000@g.us";

interface StorageWriteRecord {
  key: string;
  value: unknown;
}

function createFakeStorage(
  initial: Record<string, unknown> = {},
  options: {
    delayMs?: number;
    failOnKey?: string;
    failMessage?: string;
    onWrite?: (record: StorageWriteRecord) => void;
  } = {},
) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const writes: StorageWriteRecord[] = [];

  const tickDelay = async () => {
    if (options.delayMs && options.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
  };

  const area: ChromeStorageLocalArea = {
    async get(keys: string | string[]): Promise<Record<string, unknown>> {
      await tickDelay();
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
      await tickDelay();
      for (const [key, value] of Object.entries(items)) {
        if (options.failOnKey === key) {
          throw new Error(options.failMessage ?? "QUOTA_BYTES quota exceeded");
        }
        const cloned = structuredClone(value);
        store.set(key, cloned);
        const record: StorageWriteRecord = { key, value: cloned };
        writes.push(record);
        options.onWrite?.(record);
      }
    },
    async remove(keys: string | string[]): Promise<void> {
      await tickDelay();
      const keyList = Array.isArray(keys) ? keys : [keys];
      for (const key of keyList) {
        store.delete(key);
      }
    },
  };

  return {
    store,
    writes,
    adapter: createChromeLocalStorageAdapter(area),
  };
}

function localTimeMs(
  year: number,
  month1Based: number,
  day: number,
  hour: number,
  minute: number,
  second = 0,
): number {
  return new Date(year, month1Based - 1, day, hour, minute, second, 0).getTime();
}

function createFakeChannels(onCall?: (channel: string) => void) {
  const desktopOrderBatches: InstantOrderEvent[][] = [];
  const desktopSameDayOrderBatches: SameDayOrderEvent[][] = [];
  const desktopSessionExpiredRegions: SellerRegionId[] = [];
  const audioRequests: AudioPlayCueRequest[] = [];
  const telegramPlans: TelegramDispatchPlan[] = [];
  const whatsappPlans: WhatsAppDispatchPlan[] = [];

  const notifications: EventPipelineNotificationChannel = {
    async notifyInstantOrderBatch(events: InstantOrderEvent[]): Promise<string | null> {
      onCall?.("desktop");
      desktopOrderBatches.push(events);
      return `notif-order-${desktopOrderBatches.length}`;
    },
    async notifySameDayOrderBatch(events: SameDayOrderEvent[]): Promise<string | null> {
      onCall?.("desktop");
      desktopSameDayOrderBatches.push(events);
      return `notif-sameday-${desktopSameDayOrderBatches.length}`;
    },
    async notifySessionExpired(regionId: SellerRegionId = "seller.shopee.co.id"): Promise<string> {
      onCall?.("desktop-session-expired");
      desktopSessionExpiredRegions.push(regionId);
      return `notif-session-expired-${desktopSessionExpiredRegions.length}`;
    },
  };

  const audio: EventPipelineAudioChannel = {
    async playCue(request: AudioPlayCueRequest): Promise<AudioPlaybackResult> {
      onCall?.("audio");
      audioRequests.push(request);
      return { ok: true, played: true };
    },
  };

  const telegram: EventPipelineTelegramChannel = {
    async dispatchPlans(
      plans: readonly TelegramDispatchPlan[],
    ): Promise<TelegramDispatchResult[]> {
      if (plans.length > 0) {
        onCall?.("telegram");
      }
      telegramPlans.push(...plans);
      return plans.map((_plan, index) => ({
        outcome: "sent",
        attempt: 1,
        messageId: index + 1,
        redactedUrl: "https://api.telegram.org/bot[REDACTED]/sendMessage",
      }));
    },
  };

  const whatsapp: EventPipelineWhatsAppChannel = {
    async dispatchPlans(
      plans: readonly WhatsAppDispatchPlan[],
    ): Promise<WhatsAppDispatchResult[]> {
      if (plans.length > 0) {
        onCall?.("whatsapp");
      }
      whatsappPlans.push(...plans);
      return plans.map((_plan, index) => ({
        outcome: "sent",
        attempt: 1,
        messageId: `wa-msg-${index + 1}`,
        redactedUrl: "https://wa-gateway.secret.example/api/send/message",
      }));
    },
  };

  return {
    notifications,
    audio,
    telegram,
    whatsapp,
    desktopOrderBatches,
    desktopSameDayOrderBatches,
    desktopSessionExpiredRegions,
    audioRequests,
    telegramPlans,
    whatsappPlans,
  };
}

function makeConfig(overrides: Partial<ExtensionConfig> = {}): ExtensionConfig {
  return {
    ...DEFAULT_EXTENSION_CONFIG,
    telegramEnabled: true,
    telegramBotToken: VALID_BOT_TOKEN,
    telegramChatId: VALID_CHAT_ID,
    ...overrides,
  };
}

function makeOrderEnvelope(
  orders: Array<{
    order_sn: string;
    shipping_service?: string;
    pickup_sla?: string;
    item_summary?: string;
  }>,
  options: {
    detectedAtMs?: number;
    regionId?: SellerRegionId;
  } = {},
) {
  const regionId = options.regionId ?? "seller.shopee.co.id";
  return {
    url: `https://${regionId}/api/v3/order/get_order_list?type=toship&source=to_process`,
    pageUrl: `https://${regionId}/portal/sale/order?type=toship&source=to_process`,
    status: 200,
    regionId,
    detectedAtMs: options.detectedAtMs ?? BASE_NOW_MS,
    body: {
      code: 0,
      data: {
        order_list: orders.map((order) => ({
          order_sn: order.order_sn,
          status: "to_ship",
          source: "to_process",
          is_paid: true,
          shipping_service: order.shipping_service ?? "GoSend Instant",
          pickup_sla: order.pickup_sla ?? "Atur pickup dalam 58m 36d",
          item_summary: order.item_summary ?? "Kopi Arabika 250g (x2)",
        })),
      },
    },
  };
}

describe("Event Ingestion Pipeline & Multi-Tab Persistent Dedup Coordination", () => {
  it("[EDGE-HYB-02] serializes concurrent multi-tab messages per Seller Region so a duplicate order alerts only once", async () => {
    const fakeStorage = createFakeStorage(
      {
        [STORAGE_KEYS.config]: makeConfig(),
        [STORAGE_KEYS.dedupState]: {
          ordersBaselineSeeded: true,
          seenOrders: [{ orderSn: "261127OLD0001", recordedAtMs: BASE_NOW_MS - 60_000 }],
        },
      },
      { delayMs: 10 },
    );
    const channels = createFakeChannels();
    let now = BASE_NOW_MS;

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => now,
      getAlertContext: () => ({
        windowFocused: true,
        activeTabKind: "orders",
        activeTabRegionId: "seller.shopee.co.id",
      }),
    });

    const tab1Payload = makeOrderEnvelope(
      [{ order_sn: "261127D3T4TA0C" }],
      { detectedAtMs: BASE_NOW_MS },
    );
    const tab2Payload = makeOrderEnvelope(
      [{ order_sn: "261127D3T4TA0C" }],
      { detectedAtMs: BASE_NOW_MS + 150 },
    );

    now = BASE_NOW_MS + 150;
    const [firstResult, secondResult] = await Promise.all([
      pipeline.ingestInterceptedPayload(tab1Payload),
      pipeline.ingestInterceptedPayload(tab2Payload),
    ]);

    expect(firstResult.outcome).toBe("processed");
    expect(firstResult.alertedOrders).toHaveLength(1);
    expect(firstResult.alertedOrders[0]?.orderSn).toBe("261127D3T4TA0C");

    expect(secondResult.outcome).toBe("processed");
    expect(secondResult.alertedOrders).toHaveLength(0);

    expect(channels.desktopOrderBatches).toHaveLength(1);
    expect(channels.desktopOrderBatches[0]?.map((o) => o.orderSn)).toEqual([
      "261127D3T4TA0C",
    ]);
    expect(channels.audioRequests).toHaveLength(1);
    expect(channels.audioRequests[0]?.cue).toBe("instant-order");
    expect(channels.telegramPlans).toHaveLength(1);
    expect(channels.telegramPlans[0]?.orderSns).toEqual(["261127D3T4TA0C"]);

    const persistedDedup = DedupStateSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.dedupState),
    );
    expect(persistedDedup.seenOrders.map((o) => o.orderSn)).toContain("261127D3T4TA0C");
  });

  it("[DEDUP-02] reloads persisted order_sn state after MV3 Service Worker restart, suppresses seen orders, and persists new orders before emitting", async () => {
    const timeline: string[] = [];
    const fakeStorage = createFakeStorage(
      {
        [STORAGE_KEYS.config]: makeConfig(),
      },
      {
        onWrite(record) {
          if (record.key === STORAGE_KEYS.dedupState) {
            const parsed = DedupStateSchema.safeParse(record.value);
            if (parsed.success) {
              timeline.push(
                `storage:${parsed.data.seenOrders.map((e) => e.orderSn).join(",")}`,
              );
            }
          }
        },
      },
    );

    const channelsBeforeRestart = createFakeChannels((ch) => timeline.push(`emit:${ch}`));
    let now = BASE_NOW_MS;

    // Session 1 before SW termination: seed baseline then alert 261127D3T4TA0C.
    const pipelineBeforeRestart = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channelsBeforeRestart.notifications,
      audio: channelsBeforeRestart.audio,
      telegram: channelsBeforeRestart.telegram,
      nowMs: () => now,
    });

    await pipelineBeforeRestart.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127INIT001" }], { detectedAtMs: now }),
    );
    now += 30_000;
    await pipelineBeforeRestart.ingestInterceptedPayload(
      makeOrderEnvelope(
        [{ order_sn: "261127INIT001" }, { order_sn: "261127D3T4TA0C" }],
        { detectedAtMs: now },
      ),
    );

    expect(channelsBeforeRestart.desktopOrderBatches).toHaveLength(1);
    expect(channelsBeforeRestart.desktopOrderBatches[0]?.map((o) => o.orderSn)).toEqual([
      "261127D3T4TA0C",
    ]);

    // Simulate MV3 Service Worker termination and cold restart with a fresh pipeline instance.
    timeline.length = 0;
    now += 45_000;
    const channelsAfterRestart = createFakeChannels((ch) => timeline.push(`emit:${ch}`));
    const pipelineAfterRestart = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channelsAfterRestart.notifications,
      audio: channelsAfterRestart.audio,
      telegram: channelsAfterRestart.telegram,
      nowMs: () => now,
    });

    const wakeResult = await pipelineAfterRestart.ingestInterceptedPayload(
      makeOrderEnvelope(
        [
          { order_sn: "261127INIT001" },
          { order_sn: "261127D3T4TA0C" },
          { order_sn: "261127NEW99999" },
        ],
        { detectedAtMs: now },
      ),
    );

    expect(wakeResult.outcome).toBe("processed");
    expect(wakeResult.alertedOrders.map((o) => o.orderSn)).toEqual(["261127NEW99999"]);

    expect(channelsAfterRestart.desktopOrderBatches).toHaveLength(1);
    expect(channelsAfterRestart.desktopOrderBatches[0]?.map((o) => o.orderSn)).toEqual([
      "261127NEW99999",
    ]);
    expect(channelsAfterRestart.audioRequests).toHaveLength(1);
    expect(channelsAfterRestart.telegramPlans).toHaveLength(1);
    expect(channelsAfterRestart.telegramPlans[0]?.orderSns).toEqual(["261127NEW99999"]);
    expect(channelsAfterRestart.telegramPlans[0]?.text).not.toContain("261127D3T4TA0C");

    // Write-before-emit ordering: dedupState containing 261127NEW99999 persisted BEFORE any alert emitted.
    const storageIdx = timeline.findIndex((entry) =>
      entry.startsWith("storage:") && entry.includes("261127NEW99999"),
    );
    const firstEmitIdx = timeline.findIndex((entry) => entry.startsWith("emit:"));
    expect(storageIdx).toBeGreaterThanOrEqual(0);
    expect(firstEmitIdx).toBeGreaterThan(storageIdx);
  });

  it("[EDGE-DEDUP-02] serializes concurrent startup observations to commit the first batch as silent Baseline Snapshot with zero false alerts", async () => {
    const fakeStorage = createFakeStorage(
      {
        [STORAGE_KEYS.config]: makeConfig(),
      },
      { delayMs: 15 },
    );
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => BASE_NOW_MS,
    });

    const initialOrders = [
      { order_sn: "261127BASE001" },
      { order_sn: "261127BASE002" },
      { order_sn: "261127BASE003" },
    ];

    const [tab1Result, tab2Result] = await Promise.all([
      pipeline.ingestInterceptedPayload(
        makeOrderEnvelope(initialOrders, { detectedAtMs: BASE_NOW_MS }),
      ),
      pipeline.ingestInterceptedPayload(
        makeOrderEnvelope(initialOrders, { detectedAtMs: BASE_NOW_MS + 40 }),
      ),
    ]);

    expect(tab1Result.outcome).toBe("processed");
    expect(tab1Result.seededOrdersBaseline).toBe(true);
    expect(tab1Result.alertedOrders).toEqual([]);

    expect(tab2Result.outcome).toBe("processed");
    expect(tab2Result.seededOrdersBaseline).toBe(false);
    expect(tab2Result.alertedOrders).toEqual([]);

    expect(channels.desktopOrderBatches).toHaveLength(0);
    expect(channels.audioRequests).toHaveLength(0);
    expect(channels.telegramPlans).toHaveLength(0);

    const persistedDedup = DedupStateSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.dedupState),
    );
    expect(persistedDedup.ordersBaselineSeeded).toBe(true);
    expect(persistedDedup.seenOrders.map((e) => e.orderSn)).toEqual([
      "261127BASE001",
      "261127BASE002",
      "261127BASE003",
    ]);
  });

  it("[ERR-DEDUP-01] aborts Desktop, Audio, and Telegram dispatch and logs a storage error when write-before-emit fails", async () => {
    const fakeStorage = createFakeStorage(
      {
        [STORAGE_KEYS.config]: makeConfig(),
        [STORAGE_KEYS.dedupState]: {
          ordersBaselineSeeded: true,
          seenOrders: [],
        },
      },
      {
        failOnKey: STORAGE_KEYS.dedupState,
        failMessage: "QUOTA_BYTES quota exceeded",
      },
    );
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => BASE_NOW_MS,
    });

    const result = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127FAIL0001" }], { detectedAtMs: BASE_NOW_MS }),
    );

    expect(result.outcome).toBe("storage-error");
    expect(result.alertedOrders).toEqual([]);
    expect(result.errorMessage).toContain("QUOTA_BYTES quota exceeded");

    expect(channels.desktopOrderBatches).toHaveLength(0);
    expect(channels.audioRequests).toHaveLength(0);
    expect(channels.telegramPlans).toHaveLength(0);

    const logs = await loadDiagnosticLog(fakeStorage.adapter);
    expect(logs.some((entry) => entry.level === "error" && entry.category === "dedup")).toBe(
      true,
    );
    expect(
      logs.some((entry) => entry.message.includes("QUOTA_BYTES quota exceeded")),
    ).toBe(true);
  });

  it("[ERR-DEDUP-02] recovers safely from corrupted dedupState in storage, logs recovery, and absorbs next batch as silent Baseline Snapshot", async () => {
    const fakeStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig(),
      [STORAGE_KEYS.dedupState]: { broken: "corrupted-schema" },
    });
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => BASE_NOW_MS,
    });

    const result = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127RECOVER1" }], { detectedAtMs: BASE_NOW_MS }),
    );

    expect(result.outcome).toBe("processed");
    expect(result.seededOrdersBaseline).toBe(true);
    expect(result.alertedOrders).toEqual([]);
    expect(channels.desktopOrderBatches).toHaveLength(0);
    expect(channels.audioRequests).toHaveLength(0);
    expect(channels.telegramPlans).toHaveLength(0);

    const logs = await loadDiagnosticLog(fakeStorage.adapter);
    expect(
      logs.some(
        (entry) =>
          entry.level === "warn" &&
          entry.category === "dedup" &&
          entry.message.includes("Recovered corrupted deduplication state"),
      ),
    ).toBe(true);
  });

  it("ingests DOM fallback snapshots and runtime bridge messages while bounding diagnostic log to 20 entries", async () => {
    const existingLogs = Array.from({ length: 22 }, (_v, idx) => ({
      id: `seed-${idx}`,
      timestampMs: BASE_NOW_MS - (25 - idx) * 1_000,
      level: "info" as const,
      category: "system" as const,
      message: `Seed entry ${idx}`,
    }));

    const fakeStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({
        telegramEnabled: true,
        telegramBotToken: "",
        telegramChatId: "",
      }),
      [STORAGE_KEYS.diagnosticLog]: existingLogs,
      [STORAGE_KEYS.dedupState]: {
        ordersBaselineSeeded: true,
        seenOrders: [],
      },
    });
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => BASE_NOW_MS,
    });

    const domResult = await pipeline.ingestRuntimeMessage({
      source: BRIDGE_PROTOCOL_SOURCE,
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      type: DOM_FALLBACK_RUNTIME_TYPE,
      payload: {
        url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        detectedAtMs: BASE_NOW_MS,
        rows: [
          {
            orderSn: "261127DOM001",
            shippingService: "GrabExpress Instant",
            pickupSla: "Atur pickup dalam 30m",
          },
        ],
      },
    });

    expect(domResult.outcome).toBe("processed");
    expect(domResult.alertedOrders.map((o) => o.orderSn)).toEqual(["261127DOM001"]);
    expect(channels.desktopOrderBatches).toHaveLength(1);
    expect(channels.audioRequests).toHaveLength(1);
    // Telegram missing credentials -> skipped cleanly with diagnostic warning.
    expect(channels.telegramPlans).toHaveLength(0);

    const networkResult = await pipeline.ingestRuntimeMessage({
      source: BRIDGE_PROTOCOL_SOURCE,
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
      payload: makeOrderEnvelope([{ order_sn: "261127DOM001" }], {
        detectedAtMs: BASE_NOW_MS + 1_000,
      }),
    });
    expect(networkResult.alertedOrders).toEqual([]);

    const logs = await loadDiagnosticLog(fakeStorage.adapter);
    expect(logs.length).toBeLessThanOrEqual(DIAGNOSTIC_LOG_MAX_ENTRIES);
  });

  it("isolates individual channel failures and keeps Baseline Snapshots independent across Seller Regions", async () => {
    const fakeStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({
        enabledRegions: ["seller.shopee.co.id", "seller.shopee.com.my"],
      }),
      [STORAGE_KEYS.dedupState]: {
        ordersBaselineSeeded: true,
        seenOrders: [],
      },
    });
    const channels = createFakeChannels();
    const failingAudio: EventPipelineAudioChannel = {
      async playCue(): Promise<AudioPlaybackResult> {
        throw new Error("Audio device unavailable");
      },
    };

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: failingAudio,
      telegram: channels.telegram,
      nowMs: () => BASE_NOW_MS,
    });

    // Indonesia has seeded baseline -> alerts Desktop & Telegram despite Audio throwing.
    // Malaysia has no baseline yet -> seeds silently without alerting.
    const [idResult, myResult] = await Promise.all([
      pipeline.ingestInterceptedPayload(
        makeOrderEnvelope([{ order_sn: "261127ID0001" }], {
          regionId: "seller.shopee.co.id",
          detectedAtMs: BASE_NOW_MS,
        }),
      ),
      pipeline.ingestInterceptedPayload(
        makeOrderEnvelope([{ order_sn: "261127MY0001" }], {
          regionId: "seller.shopee.com.my",
          detectedAtMs: BASE_NOW_MS,
        }),
      ),
    ]);

    expect(idResult.alertedOrders.map((o) => o.orderSn)).toEqual(["261127ID0001"]);
    expect(myResult.seededOrdersBaseline).toBe(true);
    expect(myResult.alertedOrders).toEqual([]);

    expect(channels.desktopOrderBatches).toHaveLength(1);
    expect(channels.telegramPlans).toHaveLength(1);
    expect(channels.telegramPlans[0]?.regionId).toBe("seller.shopee.co.id");

    const logs = await loadDiagnosticLog(fakeStorage.adapter);
    expect(
      logs.some(
        (entry) =>
          entry.level === "error" &&
          entry.category === "audio" &&
          entry.message.includes("Audio device unavailable"),
      ),
    ).toBe(true);
  });

  it("[ERR-ORD-01] prevents malformed JSON payloads from prematurely seeding Orders Baseline Snapshot", async () => {
    const fakeStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig(),
    });
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => BASE_NOW_MS,
    });

    const malformedResult = await pipeline.ingestInterceptedPayload({
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
      pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
      status: 200,
      body: "{truncated-json",
    });

    expect(malformedResult.outcome).toBe("processed");
    expect(malformedResult.seededOrdersBaseline).toBe(false);
    expect(malformedResult.alertedOrders).toEqual([]);
    expect(fakeStorage.store.get(STORAGE_KEYS.dedupState)).toBeUndefined();

    // First valid batch after malformed JSON must still seed silently without alerting.
    const initialBatchResult = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope(
        [{ order_sn: "261127PRE0001" }, { order_sn: "261127PRE0002" }],
        { detectedAtMs: BASE_NOW_MS + 1_000 },
      ),
    );

    expect(initialBatchResult.seededOrdersBaseline).toBe(true);
    expect(initialBatchResult.alertedOrders).toEqual([]);
    expect(channels.desktopOrderBatches).toHaveLength(0);
    expect(channels.audioRequests).toHaveLength(0);
    expect(channels.telegramPlans).toHaveLength(0);
  });

  it("aligns explicit options.regionId on relative-URL payloads and ignores unenabled Seller Regions", async () => {
    const fakeStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({
        enabledRegions: ["seller.shopee.co.id", "seller.shopee.com.my"],
      }),
      [`${STORAGE_KEYS.dedupState}:seller.shopee.com.my`]: {
        ordersBaselineSeeded: true,
        seenOrders: [],
      },
    });
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => BASE_NOW_MS,
    });

    const myResult = await pipeline.ingestInterceptedPayload(
      {
        url: "/api/v3/order/get_order_list?type=toship&source=to_process",
        status: 200,
        detectedAtMs: BASE_NOW_MS,
        body: {
          code: 0,
          data: {
            order_list: [
              {
                order_sn: "261127MYREL01",
                status: "to_ship",
                source: "to_process",
                is_paid: true,
                shipping_service: "GrabExpress Instant",
              },
            ],
          },
        },
      },
      { regionId: "seller.shopee.com.my" },
    );

    expect(myResult.outcome).toBe("processed");
    expect(myResult.regionId).toBe("seller.shopee.com.my");
    expect(myResult.alertedOrders[0]?.regionId).toBe("seller.shopee.com.my");
    expect(channels.telegramPlans).toHaveLength(1);
    expect(channels.telegramPlans[0]?.regionId).toBe("seller.shopee.com.my");
    expect(channels.telegramPlans[0]?.deepLinkUrl).toContain("seller.shopee.com.my");

    // Disabled Singapore region must be ignored without touching storage or firing alerts.
    const sgResult = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127SG0001" }], {
        regionId: "seller.shopee.sg",
        detectedAtMs: BASE_NOW_MS,
      }),
    );

    expect(sgResult.outcome).toBe("ignored");
    expect(sgResult.alertedOrders).toEqual([]);
    expect(fakeStorage.store.has(`${STORAGE_KEYS.dedupState}:seller.shopee.sg`)).toBe(false);
    expect(channels.desktopOrderBatches).toHaveLength(1);
  });

  it("isolates storage read failures cleanly without breaking subsequent region queue execution", async () => {
    let failNextGet = true;
    const base = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig(),
      [STORAGE_KEYS.dedupState]: {
        ordersBaselineSeeded: true,
        seenOrders: [],
      },
    });
    const flakyStorage = {
      async get(key: string): Promise<unknown> {
        if (failNextGet && key === STORAGE_KEYS.config) {
          failNextGet = false;
          throw new Error("Transient storage read error");
        }
        return base.adapter.get(key);
      },
      set: base.adapter.set,
      remove: base.adapter.remove,
    };
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: flakyStorage,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => BASE_NOW_MS,
    });

    const [failedResult, recoveredResult] = await Promise.all([
      pipeline.ingestInterceptedPayload(
        makeOrderEnvelope([{ order_sn: "261127ERR0001" }], { detectedAtMs: BASE_NOW_MS }),
      ),
      pipeline.ingestInterceptedPayload(
        makeOrderEnvelope([{ order_sn: "261127OK0002" }], { detectedAtMs: BASE_NOW_MS + 50 }),
      ),
    ]);

    expect(failedResult.outcome).toBe("storage-error");
    expect(failedResult.errorMessage).toContain("Transient storage read error");
    expect(recoveredResult.outcome).toBe("processed");
    expect(recoveredResult.alertedOrders.map((o) => o.orderSn)).toEqual(["261127OK0002"]);
  });

  it("[DEDUP-01] resets session Baseline Snapshot across pause/resume while retaining seenOrders and re-seeding paused arrivals silently", async () => {
    let now = BASE_NOW_MS;
    const fakeStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({ monitoringEnabled: true }),
    });
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => now,
    });

    const initialSeed = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127PIPE01" }], { detectedAtMs: now }),
    );
    expect(initialSeed.seededOrdersBaseline).toBe(true);
    expect(initialSeed.alertedOrders).toEqual([]);

    // Pause monitoring and observe an incoming payload while paused.
    now += 5_000;
    await fakeStorage.adapter.set(
      STORAGE_KEYS.config,
      makeConfig({ monitoringEnabled: false }),
    );
    const pausedResult = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127PAUSED02" }], { detectedAtMs: now }),
    );
    expect(pausedResult.outcome).toBe("monitoring-disabled");

    const dedupWhilePaused = DedupStateSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.dedupState),
    );
    expect(dedupWhilePaused.ordersBaselineSeeded).toBe(false);
    expect(dedupWhilePaused.seenOrders.map((o) => o.orderSn)).toEqual(["261127PIPE01"]);

    // Resume monitoring: first batch must seed silently without firing alerts.
    now += 10_000;
    await fakeStorage.adapter.set(
      STORAGE_KEYS.config,
      makeConfig({ monitoringEnabled: true }),
    );
    const resumeSeed = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope(
        [{ order_sn: "261127PIPE01" }, { order_sn: "261127PAUSED02" }],
        { detectedAtMs: now },
      ),
    );
    expect(resumeSeed.outcome).toBe("processed");
    expect(resumeSeed.seededOrdersBaseline).toBe(true);
    expect(resumeSeed.alertedOrders).toEqual([]);
    expect(channels.desktopOrderBatches).toHaveLength(0);

    // Subsequent new order after resume alerts normally.
    now += 10_000;
    const postResumeAlert = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope(
        [{ order_sn: "261127PAUSED02" }, { order_sn: "261127LIVE03" }],
        { detectedAtMs: now },
      ),
    );
    expect(postResumeAlert.alertedOrders.map((o) => o.orderSn)).toEqual(["261127LIVE03"]);
    expect(channels.desktopOrderBatches).toHaveLength(1);
  });

  it("[SCHED-02] suppresses Instant Orders off-hours without resetting ordersBaselineSeeded or recording seenOrders, and alerts un-alerted orders on schedule resume", async () => {
    let now = localTimeMs(2026, 11, 27, 18, 10);
    const fakeStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({
        instantOrderEnabled: true,
        instantScheduleEnabled: true,
        instantScheduleDays: [0, 1, 2, 3, 4, 5, 6],
        instantScheduleStartTime: "08:00",
        instantScheduleEndTime: "17:00",
        sameDayEnabled: false,
      }),
      [STORAGE_KEYS.dedupState]: {
        ordersBaselineSeeded: true,
        seenOrders: [{ orderSn: "261127ALERTED1", recordedAtMs: localTimeMs(2026, 11, 27, 10, 0) }],
        seenSameDayOrders: [],
      },
    });
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => now,
    });

    const offHoursResult = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope(
        [{ order_sn: "261127ALERTED1" }, { order_sn: "261127OFFHOUR1" }],
        { detectedAtMs: now },
      ),
    );

    expect(offHoursResult.outcome).toBe("processed");
    expect(offHoursResult.seededOrdersBaseline).toBe(false);
    expect(offHoursResult.alertedOrders).toEqual([]);
    expect(channels.desktopOrderBatches).toHaveLength(0);
    expect(channels.audioRequests).toHaveLength(0);
    expect(channels.telegramPlans).toHaveLength(0);

    const dedupAfterOffHours = DedupStateSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.dedupState),
    );
    expect(dedupAfterOffHours.ordersBaselineSeeded).toBe(true);
    expect(dedupAfterOffHours.seenOrders.map((e) => e.orderSn)).toEqual(["261127ALERTED1"]);

    // Next morning at 08:00 when Instant schedule resumes: un-alerted order alerts once, previously alerted stays suppressed.
    now = localTimeMs(2026, 11, 28, 8, 0);
    const resumeResult = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope(
        [{ order_sn: "261127ALERTED1" }, { order_sn: "261127OFFHOUR1" }],
        { detectedAtMs: now },
      ),
    );

    expect(resumeResult.outcome).toBe("processed");
    expect(resumeResult.seededOrdersBaseline).toBe(false);
    expect(resumeResult.alertedOrders.map((o) => o.orderSn)).toEqual(["261127OFFHOUR1"]);
    expect(channels.desktopOrderBatches).toHaveLength(1);
    expect(channels.desktopOrderBatches[0]?.map((o) => o.orderSn)).toEqual(["261127OFFHOUR1"]);
    expect(channels.audioRequests).toHaveLength(1);
    expect(channels.telegramPlans).toHaveLength(1);
    expect(channels.telegramPlans[0]?.orderSns).toEqual(["261127OFFHOUR1"]);

    const dedupAfterResume = DedupStateSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.dedupState),
    );
    expect(dedupAfterResume.seenOrders.map((e) => e.orderSn)).toEqual([
      "261127ALERTED1",
      "261127OFFHOUR1",
    ]);
  });

  it("[SD-DEDUP-01] suppresses Same Day Orders before window start without recording them and surfaces morning + newly arrived orders once at 13:30", async () => {
    let now = localTimeMs(2026, 11, 27, 10, 0);
    const fakeStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({
        instantOrderEnabled: false,
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
        sameDayScheduleDays: [0, 1, 2, 3, 4, 5, 6],
        sameDayStartTime: "13:30",
        sameDayEndTime: "14:00",
        sameDayOrderVolume: 70,
        sameDayOrderRepeats: 1,
      }),
      [STORAGE_KEYS.dedupState]: {
        ordersBaselineSeeded: true,
        seenOrders: [],
        seenSameDayOrders: [],
      },
    });
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => now,
    });

    const morningResult = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope(
        [
          { order_sn: "261127AM001", shipping_service: "SPX Same Day" },
          { order_sn: "261127AM002", shipping_service: "GoSend Same Day" },
        ],
        { detectedAtMs: now },
      ),
    );

    expect(morningResult.outcome).toBe("processed");
    expect(morningResult.alertedOrders).toEqual([]);
    expect(channels.desktopSameDayOrderBatches).toHaveLength(0);
    expect(channels.audioRequests).toHaveLength(0);
    expect(channels.telegramPlans).toHaveLength(0);

    const dedupAtMorning = DedupStateSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.dedupState),
    );
    expect(dedupAtMorning.seenSameDayOrders).toEqual([]);

    // Same Day Window opens at 13:30 -> all morning + new unprocessed Same Day orders alert once.
    now = localTimeMs(2026, 11, 27, 13, 30);
    const windowOpenResult = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope(
        [
          { order_sn: "261127AM001", shipping_service: "SPX Same Day" },
          { order_sn: "261127AM002", shipping_service: "GoSend Same Day" },
          { order_sn: "261127PM003", shipping_service: "GrabExpress Same Day" },
        ],
        { detectedAtMs: now },
      ),
    );

    expect(windowOpenResult.outcome).toBe("processed");
    expect(windowOpenResult.alertedOrders.map((o) => o.orderSn)).toEqual([
      "261127AM001",
      "261127AM002",
      "261127PM003",
    ]);
    expect(channels.desktopSameDayOrderBatches).toHaveLength(1);
    expect(channels.desktopSameDayOrderBatches[0]?.map((o) => o.orderSn)).toEqual([
      "261127AM001",
      "261127AM002",
      "261127PM003",
    ]);
    expect(channels.audioRequests).toEqual([
      { cue: "same-day-order", volumePercent: 70, repeatCount: 1 },
    ]);
    expect(channels.telegramPlans).toHaveLength(1);
    expect(channels.telegramPlans[0]?.eventKind).toBe("same-day-order");
    expect(channels.telegramPlans[0]?.text).toContain("📦 ORDER SAME DAY");
    expect(channels.telegramPlans[0]?.orderSns).toEqual([
      "261127AM001",
      "261127AM002",
      "261127PM003",
    ]);

    const dedupAtWindow = DedupStateSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.dedupState),
    );
    expect(dedupAtWindow.seenSameDayOrders).toEqual([
      { orderSn: "261127AM001", dateKey: "2026-11-27" },
      { orderSn: "261127AM002", dateKey: "2026-11-27" },
      { orderSn: "261127PM003", dateKey: "2026-11-27" },
    ]);
  });

  it("[SD-DEDUP-02] deduplicates Same Day Orders across MV3 Service Worker restarts within the same local calendar day with write-before-emit ordering", async () => {
    const timeline: string[] = [];
    let now = localTimeMs(2026, 11, 27, 13, 35);
    const fakeStorage = createFakeStorage(
      {
        [STORAGE_KEYS.config]: makeConfig({
          instantOrderEnabled: false,
          sameDayEnabled: true,
          sameDayScheduleEnabled: true,
          sameDayStartTime: "13:30",
          sameDayEndTime: "14:00",
        }),
        [STORAGE_KEYS.dedupState]: {
          ordersBaselineSeeded: true,
          seenOrders: [],
          seenSameDayOrders: [{ orderSn: "261127SD001", dateKey: "2026-11-27" }],
        },
      },
      {
        onWrite(record) {
          if (record.key === STORAGE_KEYS.dedupState) {
            const parsed = DedupStateSchema.safeParse(record.value);
            if (parsed.success) {
              timeline.push(
                `storage:${parsed.data.seenSameDayOrders.map((e) => e.orderSn).join(",")}`,
              );
            }
          }
        },
      },
    );

    const channelsAfterRestart = createFakeChannels((ch) => timeline.push(`emit:${ch}`));
    now = localTimeMs(2026, 11, 27, 13, 42);
    const restartedPipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channelsAfterRestart.notifications,
      audio: channelsAfterRestart.audio,
      telegram: channelsAfterRestart.telegram,
      nowMs: () => now,
    });

    const result = await restartedPipeline.ingestInterceptedPayload(
      makeOrderEnvelope(
        [
          { order_sn: "261127SD001", shipping_service: "SPX Same Day" },
          { order_sn: "261127SD002", shipping_service: "GoSend Same Day" },
        ],
        { detectedAtMs: now },
      ),
    );

    expect(result.outcome).toBe("processed");
    expect(result.alertedOrders.map((o) => o.orderSn)).toEqual(["261127SD002"]);
    expect(channelsAfterRestart.desktopSameDayOrderBatches).toHaveLength(1);
    expect(channelsAfterRestart.desktopSameDayOrderBatches[0]?.map((o) => o.orderSn)).toEqual([
      "261127SD002",
    ]);
    expect(channelsAfterRestart.telegramPlans).toHaveLength(1);
    expect(channelsAfterRestart.telegramPlans[0]?.orderSns).toEqual(["261127SD002"]);

    const storageIdx = timeline.findIndex(
      (entry) => entry.startsWith("storage:") && entry.includes("261127SD002"),
    );
    const firstEmitIdx = timeline.findIndex((entry) => entry.startsWith("emit:"));
    expect(storageIdx).toBeGreaterThanOrEqual(0);
    expect(firstEmitIdx).toBeGreaterThan(storageIdx);
  });

  it("[EDGE-SD-DEDUP-02] isolates Same Day daily dedup from Instant Baseline Snapshot seeding inside the Same Day Window", async () => {
    const now = localTimeMs(2026, 11, 27, 13, 35);
    const fakeStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({
        instantOrderEnabled: true,
        instantScheduleEnabled: false,
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
        sameDayStartTime: "13:30",
        sameDayEndTime: "14:00",
      }),
    });
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => now,
    });

    const result = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope(
        [
          { order_sn: "261127INS1", shipping_service: "GoSend Instant" },
          { order_sn: "261127INS2", shipping_service: "SPX Instant" },
          { order_sn: "261127SD99", shipping_service: "SPX Same Day" },
        ],
        { detectedAtMs: now },
      ),
    );

    expect(result.outcome).toBe("processed");
    expect(result.seededOrdersBaseline).toBe(true);
    expect(result.alertedOrders.map((o) => o.orderSn)).toEqual(["261127SD99"]);
    expect(channels.desktopOrderBatches).toHaveLength(0);
    expect(channels.desktopSameDayOrderBatches).toHaveLength(1);
    expect(channels.desktopSameDayOrderBatches[0]?.map((o) => o.orderSn)).toEqual([
      "261127SD99",
    ]);
    expect(channels.audioRequests).toHaveLength(1);
    expect(channels.audioRequests[0]?.cue).toBe("same-day-order");
    expect(channels.telegramPlans).toHaveLength(1);
    expect(channels.telegramPlans[0]?.eventKind).toBe("same-day-order");
    expect(channels.telegramPlans[0]?.orderSns).toEqual(["261127SD99"]);

    const persisted = DedupStateSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.dedupState),
    );
    expect(persisted.ordersBaselineSeeded).toBe(true);
    expect(persisted.seenOrders.map((e) => e.orderSn)).toEqual([
      "261127INS1",
      "261127INS2",
    ]);
    expect(persisted.seenSameDayOrders).toEqual([
      { orderSn: "261127SD99", dateKey: "2026-11-27" },
    ]);
  });

  it("[EDGE-SD-DEDUP-03] serializes concurrent Same Day Order arrivals across multiple open Monitored Tabs per Seller Region", async () => {
    const now = localTimeMs(2026, 11, 27, 13, 35);
    const fakeStorage = createFakeStorage(
      {
        [STORAGE_KEYS.config]: makeConfig({
          instantOrderEnabled: false,
          sameDayEnabled: true,
          sameDayScheduleEnabled: true,
          sameDayStartTime: "13:30",
          sameDayEndTime: "14:00",
        }),
        [STORAGE_KEYS.dedupState]: {
          ordersBaselineSeeded: true,
          seenOrders: [],
          seenSameDayOrders: [],
        },
      },
      { delayMs: 10 },
    );
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => now,
    });

    const [firstResult, secondResult] = await Promise.all([
      pipeline.ingestInterceptedPayload(
        makeOrderEnvelope([{ order_sn: "261127SDRACE", shipping_service: "SPX Same Day" }], {
          detectedAtMs: now,
        }),
      ),
      pipeline.ingestInterceptedPayload(
        makeOrderEnvelope([{ order_sn: "261127SDRACE", shipping_service: "SPX Same Day" }], {
          detectedAtMs: now + 50,
        }),
      ),
    ]);

    expect(firstResult.outcome).toBe("processed");
    expect(firstResult.alertedOrders.map((o) => o.orderSn)).toEqual(["261127SDRACE"]);
    expect(secondResult.outcome).toBe("processed");
    expect(secondResult.alertedOrders).toEqual([]);

    expect(channels.desktopSameDayOrderBatches).toHaveLength(1);
    expect(channels.audioRequests).toHaveLength(1);
    expect(channels.telegramPlans).toHaveLength(1);
  });

  it("[EDGE-SD-DEDUP-04] handles local calendar day rollover at 00:00 during a cross-midnight Same Day Window (23:30-00:30)", async () => {
    let now = localTimeMs(2026, 11, 27, 23, 45);
    const fakeStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({
        instantOrderEnabled: false,
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
        sameDayScheduleDays: [0, 1, 2, 3, 4, 5, 6],
        sameDayStartTime: "23:30",
        sameDayEndTime: "00:30",
      }),
    });
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => now,
    });

    // 23:45 on 2026-11-27 -> alerts once and records dateKey 2026-11-27.
    const firstDayResult = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127MIDNT1", shipping_service: "SPX Same Day" }], {
        detectedAtMs: now,
      }),
    );
    expect(firstDayResult.alertedOrders.map((o) => o.orderSn)).toEqual(["261127MIDNT1"]);

    // 23:55 on 2026-11-27 -> suppressed.
    now = localTimeMs(2026, 11, 27, 23, 55);
    const sameDayRepeat = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127MIDNT1", shipping_service: "SPX Same Day" }], {
        detectedAtMs: now,
      }),
    );
    expect(sameDayRepeat.alertedOrders).toEqual([]);

    // 00:05 on 2026-11-28 -> prunes 2026-11-27 entry and alerts once under 2026-11-28.
    now = localTimeMs(2026, 11, 28, 0, 5);
    const rolloverResult = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127MIDNT1", shipping_service: "SPX Same Day" }], {
        detectedAtMs: now,
      }),
    );
    expect(rolloverResult.alertedOrders.map((o) => o.orderSn)).toEqual(["261127MIDNT1"]);

    const persistedAfterRollover = DedupStateSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.dedupState),
    );
    expect(persistedAfterRollover.seenSameDayOrders).toEqual([
      { orderSn: "261127MIDNT1", dateKey: "2026-11-28" },
    ]);

    // 00:15 on 2026-11-28 -> suppressed.
    now = localTimeMs(2026, 11, 28, 0, 15);
    const nextDayRepeat = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127MIDNT1", shipping_service: "SPX Same Day" }], {
        detectedAtMs: now,
      }),
    );
    expect(nextDayRepeat.alertedOrders).toEqual([]);
    expect(channels.desktopSameDayOrderBatches).toHaveLength(2);
    expect(channels.telegramPlans).toHaveLength(2);
  });

  it("[ERR-SD-DEDUP-01] aborts Desktop, Audio, and Telegram dispatch and logs a dedup error when write-before-emit persistence fails for Same Day Orders", async () => {
    const now = localTimeMs(2026, 11, 27, 13, 35);
    const fakeStorage = createFakeStorage(
      {
        [STORAGE_KEYS.config]: makeConfig({
          instantOrderEnabled: false,
          sameDayEnabled: true,
          sameDayScheduleEnabled: true,
          sameDayStartTime: "13:30",
          sameDayEndTime: "14:00",
        }),
        [STORAGE_KEYS.dedupState]: {
          ordersBaselineSeeded: true,
          seenOrders: [],
          seenSameDayOrders: [],
        },
      },
      {
        failOnKey: STORAGE_KEYS.dedupState,
        failMessage: "QUOTA_BYTES quota exceeded",
      },
    );
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => now,
    });

    const result = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127SDERR", shipping_service: "SPX Same Day" }], {
        detectedAtMs: now,
      }),
    );

    expect(result.outcome).toBe("storage-error");
    expect(result.alertedOrders).toEqual([]);
    expect(result.errorMessage).toContain("QUOTA_BYTES quota exceeded");
    expect(channels.desktopSameDayOrderBatches).toHaveLength(0);
    expect(channels.audioRequests).toHaveLength(0);
    expect(channels.telegramPlans).toHaveLength(0);

    const logs = await loadDiagnosticLog(fakeStorage.adapter);
    expect(
      logs.some(
        (entry) =>
          entry.level === "error" &&
          entry.category === "dedup" &&
          entry.message.includes("QUOTA_BYTES quota exceeded"),
      ),
    ).toBe(true);
  });

  it("dispatches separate Desktop, Audio, and Telegram Alert Batches when both Instant and Same Day orders arrive in active schedules", async () => {
    const now = localTimeMs(2026, 11, 27, 13, 40);
    const fakeStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({
        instantOrderEnabled: true,
        instantScheduleEnabled: false,
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
        sameDayStartTime: "13:30",
        sameDayEndTime: "14:00",
        instantOrderVolume: 90,
        instantOrderRepeats: 2,
        sameDayOrderVolume: 65,
        sameDayOrderRepeats: 1,
      }),
      [STORAGE_KEYS.dedupState]: {
        ordersBaselineSeeded: true,
        seenOrders: [],
        seenSameDayOrders: [],
      },
    });
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => now,
    });

    const result = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope(
        [
          { order_sn: "261127INSNEW1", shipping_service: "GoSend Instant" },
          { order_sn: "261127SDNEW1", shipping_service: "SPX Same Day" },
        ],
        { detectedAtMs: now },
      ),
    );

    expect(result.outcome).toBe("processed");
    expect(result.alertedOrders.map((o) => o.orderSn)).toEqual([
      "261127INSNEW1",
      "261127SDNEW1",
    ]);
    expect(channels.desktopOrderBatches).toHaveLength(1);
    expect(channels.desktopOrderBatches[0]?.map((o) => o.orderSn)).toEqual(["261127INSNEW1"]);
    expect(channels.desktopSameDayOrderBatches).toHaveLength(1);
    expect(channels.desktopSameDayOrderBatches[0]?.map((o) => o.orderSn)).toEqual([
      "261127SDNEW1",
    ]);
    expect(channels.audioRequests).toEqual([
      { cue: "instant-order", volumePercent: 90, repeatCount: 2 },
      { cue: "same-day-order", volumePercent: 65, repeatCount: 1 },
    ]);
    expect(channels.telegramPlans).toHaveLength(2);
    expect(channels.telegramPlans[0]?.eventKind).toBe("instant-order");
    expect(channels.telegramPlans[0]?.text).toContain("🚨 ORDER INSTANT BARU");
    expect(channels.telegramPlans[1]?.eventKind).toBe("same-day-order");
    expect(channels.telegramPlans[1]?.text).toContain("📦 ORDER SAME DAY");

    const health = HealthStatusSchema.parse(fakeStorage.store.get(STORAGE_KEYS.healthStatus));
    expect(health.tierSchedules.instant.active).toBe(true);
    expect(health.tierSchedules.instant.mode).toBe("always-on");
    expect(health.tierSchedules.sameDay.active).toBe(true);
    expect(health.tierSchedules.sameDay.mode).toBe("in-window");
  });

  it("does not prematurely seed Instant Baseline Snapshot during off-hours or when instantOrderEnabled is false, while Same Day Orders alert normally", async () => {
    let now = localTimeMs(2026, 11, 27, 13, 35);
    const fakeStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({
        instantOrderEnabled: false,
        instantScheduleEnabled: true,
        instantScheduleDays: [0, 1, 2, 3, 4, 5, 6],
        instantScheduleStartTime: "08:00",
        instantScheduleEndTime: "17:00",
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
        sameDayStartTime: "13:30",
        sameDayEndTime: "14:00",
      }),
    });
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => now,
    });

    // Instant disabled: Instant order must NOT seed baseline or record in seenOrders, while Same Day alerts.
    const disabledInstantRes = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope(
        [
          { order_sn: "261127INSOFF1", shipping_service: "GoSend Instant" },
          { order_sn: "261127SDON1", shipping_service: "SPX Same Day" },
        ],
        { detectedAtMs: now },
      ),
    );
    expect(disabledInstantRes.outcome).toBe("processed");
    expect(disabledInstantRes.seededOrdersBaseline).toBe(false);
    expect(disabledInstantRes.alertedOrders.map((o) => o.orderSn)).toEqual(["261127SDON1"]);
    expect(disabledInstantRes.alertedSameDayOrders.map((o) => o.orderSn)).toEqual(["261127SDON1"]);

    const dedupMid = DedupStateSchema.parse(fakeStorage.store.get(STORAGE_KEYS.dedupState));
    expect(dedupMid.ordersBaselineSeeded).toBe(false);
    expect(dedupMid.seenOrders).toEqual([]);
    expect(dedupMid.seenSameDayOrders).toEqual([
      { orderSn: "261127SDON1", dateKey: "2026-11-27" },
    ]);

    const healthMid = HealthStatusSchema.parse(fakeStorage.store.get(STORAGE_KEYS.healthStatus));
    expect(healthMid.tierSchedules.instant.mode).toBe("disabled");
    expect(healthMid.tierSchedules.instant.active).toBe(false);
    expect(healthMid.tierSchedules.sameDay.mode).toBe("in-window");
    expect(healthMid.tierSchedules.sameDay.active).toBe(true);

    // Enable Instant Order inside off-hours (18:10): still must NOT seed baseline prematurely.
    now = localTimeMs(2026, 11, 27, 18, 10);
    await fakeStorage.adapter.set(
      STORAGE_KEYS.config,
      makeConfig({
        instantOrderEnabled: true,
        instantScheduleEnabled: true,
        instantScheduleDays: [0, 1, 2, 3, 4, 5, 6],
        instantScheduleStartTime: "08:00",
        instantScheduleEndTime: "17:00",
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
        sameDayStartTime: "13:30",
        sameDayEndTime: "14:00",
      }),
    );

    const offHoursRes = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope(
        [{ order_sn: "261127INSOFF1", shipping_service: "GoSend Instant" }],
        { detectedAtMs: now },
      ),
    );
    expect(offHoursRes.seededOrdersBaseline).toBe(false);
    expect(offHoursRes.alertedOrders).toEqual([]);
    expect(
      DedupStateSchema.parse(fakeStorage.store.get(STORAGE_KEYS.dedupState)).ordersBaselineSeeded,
    ).toBe(false);

    // When Instant schedule opens at 08:00, historical Instant orders seed silently as Baseline Snapshot.
    now = localTimeMs(2026, 11, 28, 8, 0);
    const morningSeedRes = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope(
        [{ order_sn: "261127INSOFF1", shipping_service: "GoSend Instant" }],
        { detectedAtMs: now },
      ),
    );
    expect(morningSeedRes.seededOrdersBaseline).toBe(true);
    expect(morningSeedRes.alertedOrders).toEqual([]);
  });

  it("aborts Desktop, Audio, and Telegram dispatch for BOTH Instant and Same Day tiers when combined write-before-emit storage.set fails", async () => {
    const now = localTimeMs(2026, 11, 27, 13, 35);
    const fakeStorage = createFakeStorage(
      {
        [STORAGE_KEYS.config]: makeConfig({
          instantOrderEnabled: true,
          instantScheduleEnabled: false,
          sameDayEnabled: true,
          sameDayScheduleEnabled: true,
          sameDayStartTime: "13:30",
          sameDayEndTime: "14:00",
        }),
        [STORAGE_KEYS.dedupState]: {
          ordersBaselineSeeded: true,
          seenOrders: [],
          seenSameDayOrders: [],
        },
      },
      {
        failOnKey: STORAGE_KEYS.dedupState,
        failMessage: "QUOTA_BYTES combined failure",
      },
    );
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => now,
    });

    const result = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope(
        [
          { order_sn: "261127INSFAIL", shipping_service: "GoSend Instant" },
          { order_sn: "261127SDFAIL", shipping_service: "SPX Same Day" },
        ],
        { detectedAtMs: now },
      ),
    );

    expect(result.outcome).toBe("storage-error");
    expect(result.alertedOrders).toEqual([]);
    expect(result.alertedSameDayOrders).toEqual([]);
    expect(channels.desktopOrderBatches).toHaveLength(0);
    expect(channels.desktopSameDayOrderBatches).toHaveLength(0);
    expect(channels.audioRequests).toHaveLength(0);
    expect(channels.telegramPlans).toHaveLength(0);
  });

  it("serializes concurrent mixed Instant + Same Day batches per Seller Region so neither tier duplicates alerts", async () => {
    const now = localTimeMs(2026, 11, 27, 13, 35);
    const fakeStorage = createFakeStorage(
      {
        [STORAGE_KEYS.config]: makeConfig({
          instantOrderEnabled: true,
          instantScheduleEnabled: false,
          sameDayEnabled: true,
          sameDayScheduleEnabled: true,
          sameDayStartTime: "13:30",
          sameDayEndTime: "14:00",
        }),
        [STORAGE_KEYS.dedupState]: {
          ordersBaselineSeeded: true,
          seenOrders: [],
          seenSameDayOrders: [],
        },
      },
      { delayMs: 10 },
    );
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => now,
    });

    const mixedOrders = [
      { order_sn: "261127MIXINS1", shipping_service: "GoSend Instant" },
      { order_sn: "261127MIXSD1", shipping_service: "SPX Same Day" },
    ];

    const [first, second] = await Promise.all([
      pipeline.ingestInterceptedPayload(makeOrderEnvelope(mixedOrders, { detectedAtMs: now })),
      pipeline.ingestInterceptedPayload(makeOrderEnvelope(mixedOrders, { detectedAtMs: now + 30 })),
    ]);

    expect(first.alertedOrders.map((o) => o.orderSn)).toEqual([
      "261127MIXINS1",
      "261127MIXSD1",
    ]);
    expect(first.alertedSameDayOrders.map((o) => o.orderSn)).toEqual(["261127MIXSD1"]);
    expect(second.alertedOrders).toEqual([]);
    expect(second.alertedSameDayOrders).toEqual([]);

    expect(channels.desktopOrderBatches).toHaveLength(1);
    expect(channels.desktopSameDayOrderBatches).toHaveLength(1);
    expect(channels.audioRequests).toHaveLength(2);
    expect(channels.telegramPlans).toHaveLength(2);
  });

  it("[SD-DEDUP-01] alerts unprocessed Same Day Orders 24/7 outside 13:30-14:00 when sameDayScheduleEnabled is false (default) while deduplicating per local calendar day", async () => {
    const now = localTimeMs(2026, 11, 27, 10, 0);
    const fakeStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({
        instantOrderEnabled: false,
        sameDayEnabled: true,
        sameDayScheduleEnabled: false,
        sameDayStartTime: "13:30",
        sameDayEndTime: "14:00",
      }),
    });
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => now,
    });

    const first = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127SD247A", shipping_service: "SPX Same Day" }], {
        detectedAtMs: now,
      }),
    );
    expect(first.outcome).toBe("processed");
    expect(first.alertedSameDayOrders.map((o) => o.orderSn)).toEqual(["261127SD247A"]);
    expect(channels.desktopSameDayOrderBatches).toHaveLength(1);

    const repeat = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127SD247A", shipping_service: "SPX Same Day" }], {
        detectedAtMs: now + 60_000,
      }),
    );
    expect(repeat.alertedSameDayOrders).toEqual([]);
    expect(channels.desktopSameDayOrderBatches).toHaveLength(1);

    const health = HealthStatusSchema.parse(fakeStorage.store.get(STORAGE_KEYS.healthStatus));
    expect(health.tierSchedules.sameDay.mode).toBe("always-on");
    expect(health.tierSchedules.sameDay.active).toBe(true);
  });

  it("fans out qualified Instant and active-window Same Day orders in parallel to WhatsApp Group alongside Desktop, Audio, and Telegram", async () => {
    const now = localTimeMs(2026, 11, 27, 13, 40);
    const fakeStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({
        whatsappEnabled: true,
        whatsappGatewayUrl: VALID_WA_GATEWAY_URL,
        whatsappUsername: VALID_WA_USERNAME,
        whatsappPassword: VALID_WA_PASSWORD,
        whatsappTargetPhone: VALID_WA_TARGET_PHONE,
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
        sameDayStartTime: "13:30",
        sameDayEndTime: "14:00",
      }),
      [STORAGE_KEYS.dedupState]: {
        ordersBaselineSeeded: true,
        seenOrders: [],
        seenSameDayOrders: [],
      },
    });
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      whatsapp: channels.whatsapp,
      nowMs: () => now,
    });

    const result = await pipeline.ingestInterceptedPayload(
      makeOrderEnvelope(
        [
          { order_sn: "261127WAINS01", shipping_service: "GoSend Instant" },
          { order_sn: "261127WASD01", shipping_service: "SPX Same Day" },
        ],
        { detectedAtMs: now },
      ),
    );

    expect(result.outcome).toBe("processed");
    expect(channels.desktopOrderBatches).toHaveLength(1);
    expect(channels.desktopSameDayOrderBatches).toHaveLength(1);
    expect(channels.audioRequests).toHaveLength(2);
    expect(channels.telegramPlans).toHaveLength(2);
    expect(channels.whatsappPlans).toHaveLength(2);
    expect(channels.whatsappPlans[0]).toMatchObject({
      eventKind: "instant-order",
      regionId: "seller.shopee.co.id",
      orderSns: ["261127WAINS01"],
    });
    expect(channels.whatsappPlans[0]?.text).toContain("🚨 ORDER INSTANT BARU");
    expect(channels.whatsappPlans[1]).toMatchObject({
      eventKind: "same-day-order",
      regionId: "seller.shopee.co.id",
      orderSns: ["261127WASD01"],
    });
    expect(channels.whatsappPlans[1]?.text).toContain("📦 ORDER SAME DAY");
  });

  it("[ERR-WA-04] isolates WhatsApp throw and failed-permanent errors from Desktop, Audio, and Telegram via Promise.allSettled with combined secret redaction", async () => {
    const now = localTimeMs(2026, 11, 27, 13, 40);
    const basicToken = Buffer.from(`${VALID_WA_USERNAME}:${VALID_WA_PASSWORD}`).toString("base64");

    // 1. WhatsApp channel throws an error containing Telegram + WhatsApp secrets
    const throwingStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({
        whatsappEnabled: true,
        whatsappGatewayUrl: VALID_WA_GATEWAY_URL,
        whatsappUsername: VALID_WA_USERNAME,
        whatsappPassword: VALID_WA_PASSWORD,
        whatsappTargetPhone: VALID_WA_TARGET_PHONE,
      }),
      [STORAGE_KEYS.dedupState]: {
        ordersBaselineSeeded: true,
        seenOrders: [],
        seenSameDayOrders: [],
      },
    });
    const throwingChannels = createFakeChannels();
    const throwingWhatsApp: EventPipelineWhatsAppChannel = {
      async dispatchPlans(): Promise<WhatsAppDispatchResult[]> {
        throw new Error(
          `Gateway crash at ${VALID_WA_GATEWAY_URL}/send/message user=${VALID_WA_USERNAME} Authorization: Basic ${basicToken} cred=${VALID_WA_USERNAME}:${VALID_WA_PASSWORD} tg=${VALID_BOT_TOKEN}`,
        );
      },
    };

    const throwingPipeline = createEventPipeline({
      storage: throwingStorage.adapter,
      notifications: throwingChannels.notifications,
      audio: throwingChannels.audio,
      telegram: throwingChannels.telegram,
      whatsapp: throwingWhatsApp,
      nowMs: () => now,
    });

    const throwRes = await throwingPipeline.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127WAERR01", shipping_service: "GoSend Instant" }], {
        detectedAtMs: now,
      }),
    );

    expect(throwRes.outcome).toBe("processed");
    expect(throwRes.alertedOrders.map((o) => o.orderSn)).toEqual(["261127WAERR01"]);
    expect(throwingChannels.desktopOrderBatches).toHaveLength(1);
    expect(throwingChannels.audioRequests).toHaveLength(1);
    expect(throwingChannels.telegramPlans).toHaveLength(1);

    const throwLogs = await loadDiagnosticLog(throwingStorage.adapter);
    const waThrowLogs = throwLogs.filter(
      (entry) => entry.level === "error" && entry.category === "whatsapp",
    );
    expect(waThrowLogs.length).toBeGreaterThanOrEqual(1);
    for (const entry of waThrowLogs) {
      expect(entry.message).not.toContain(VALID_BOT_TOKEN);
      expect(entry.message).not.toContain(VALID_WA_USERNAME);
      expect(entry.message).not.toContain(VALID_WA_PASSWORD);
      expect(entry.message).not.toContain(`${VALID_WA_USERNAME}:${VALID_WA_PASSWORD}`);
      expect(entry.message).not.toContain(basicToken);
      expect(entry.message).not.toContain(VALID_WA_GATEWAY_URL);
      expect(entry.message).toContain("[REDACTED]");
    }

    // 2. WhatsApp channel returns failed-permanent on Same Day Order with secrets in diagnosticMessage
    const permStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({
        instantOrderEnabled: false,
        sameDayEnabled: true,
        sameDayScheduleEnabled: false,
        whatsappEnabled: true,
        whatsappGatewayUrl: VALID_WA_GATEWAY_URL,
        whatsappUsername: VALID_WA_USERNAME,
        whatsappPassword: VALID_WA_PASSWORD,
        whatsappTargetPhone: VALID_WA_TARGET_PHONE,
      }),
      [STORAGE_KEYS.dedupState]: {
        ordersBaselineSeeded: true,
        seenOrders: [],
        seenSameDayOrders: [],
      },
    });
    const permChannels = createFakeChannels();
    const permFailWhatsApp: EventPipelineWhatsAppChannel = {
      async dispatchPlans(): Promise<WhatsAppDispatchResult[]> {
        return [
          {
            outcome: "failed-permanent",
            attempt: 3,
            exhausted: true,
            classification: {
              kind: "server-error",
              statusCode: 503,
              retryable: false,
              exhausted: true,
              retryDelayMs: null,
              retryAfterSeconds: null,
              diagnosticMessage: "Exhausted",
            },
            diagnosticMessage: `Exhausted ${VALID_WA_GATEWAY_URL}/send/message auth=${VALID_WA_USERNAME}:${VALID_WA_PASSWORD} tg=${VALID_BOT_TOKEN}`,
          },
        ];
      },
    };

    const permPipeline = createEventPipeline({
      storage: permStorage.adapter,
      notifications: permChannels.notifications,
      audio: permChannels.audio,
      telegram: permChannels.telegram,
      whatsapp: permFailWhatsApp,
      nowMs: () => now,
    });

    const permRes = await permPipeline.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127WAERR02", shipping_service: "SPX Same Day" }], {
        detectedAtMs: now,
      }),
    );

    expect(permRes.outcome).toBe("processed");
    expect(permRes.alertedSameDayOrders.map((o) => o.orderSn)).toEqual(["261127WAERR02"]);
    expect(permChannels.desktopSameDayOrderBatches).toHaveLength(1);
    expect(permChannels.audioRequests).toHaveLength(1);
    expect(permChannels.telegramPlans).toHaveLength(1);

    const permLogs = await loadDiagnosticLog(permStorage.adapter);
    const waPermLogs = permLogs.filter(
      (entry) => entry.level === "error" && entry.category === "whatsapp",
    );
    expect(waPermLogs.length).toBeGreaterThanOrEqual(1);
    for (const entry of waPermLogs) {
      expect(entry.message).not.toContain(VALID_BOT_TOKEN);
      expect(entry.message).not.toContain(VALID_WA_PASSWORD);
      expect(entry.message).not.toContain(`${VALID_WA_USERNAME}:${VALID_WA_PASSWORD}`);
      expect(entry.message).not.toContain(VALID_WA_GATEWAY_URL);
      expect(entry.message).toContain("[REDACTED]");
    }
  });

  it("[SESS-01][SESS-03][EDGE-SESS-02][ERR-SESS-02] fans out one-time Session Expired Alert to WhatsApp Group in parallel, suppresses duplicates across restarts until recovery, and isolates WhatsApp failure", async () => {
    let now = BASE_NOW_MS;
    const fakeStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({
        telegramEnabled: true,
        whatsappEnabled: true,
        whatsappGatewayUrl: VALID_WA_GATEWAY_URL,
        whatsappUsername: VALID_WA_USERNAME,
        whatsappPassword: VALID_WA_PASSWORD,
        whatsappTargetPhone: VALID_WA_TARGET_PHONE,
      }),
      [STORAGE_KEYS.healthStatus]: {
        monitoringEnabled: true,
        ordersTabOpen: true,
        sessionState: "authenticated",
        lastCheckAtMs: BASE_NOW_MS - 1_000,
        lastRefreshDeferredByIdleGuard: false,
        telegram: {
          status: "idle",
          lastAttemptAtMs: null,
          lastSuccessAtMs: null,
          lastErrorMessage: null,
        },
      },
    });
    const channels = createFakeChannels();
    let pauseCalls = 0;
    let resumeCalls = 0;

    const failingWhatsApp: EventPipelineWhatsAppChannel = {
      async dispatchPlans(
        plans: readonly WhatsAppDispatchPlan[],
      ): Promise<WhatsAppDispatchResult[]> {
        channels.whatsappPlans.push(...plans);
        throw new Error(
          `WhatsApp unreachable at ${VALID_WA_GATEWAY_URL} cred=${VALID_WA_USERNAME}:${VALID_WA_PASSWORD} tg=${VALID_BOT_TOKEN}`,
        );
      },
    };

    const sessionCoordinator = {
      async pauseForSessionExpired() {
        pauseCalls += 1;
      },
      async resumeAfterSessionRecovered() {
        resumeCalls += 1;
      },
    };

    const pipeline1 = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      whatsapp: failingWhatsApp,
      sessionCoordinator,
      nowMs: () => now,
    });

    // 1. Auth loss (HTTP 401): Desktop + Telegram succeed, coordinator pauses, WhatsApp attempted & isolated error logged.
    const expiredRes = await pipeline1.ingestInterceptedPayload({
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list",
      pageUrl: "https://seller.shopee.co.id/portal/sale/order",
      status: 401,
      detectedAtMs: now,
    });
    expect(expiredRes.outcome).toBe("session-expired");
    expect(pauseCalls).toBe(1);
    expect(channels.desktopSessionExpiredRegions).toEqual(["seller.shopee.co.id"]);
    expect(channels.telegramPlans).toHaveLength(1);
    expect(channels.whatsappPlans).toHaveLength(1);
    expect(channels.whatsappPlans[0]?.text).toContain("⚠️ SESI SHOPEE SELLER BERAKHIR");
    expect(channels.whatsappPlans[0]?.text).toContain("Indonesia (seller.shopee.co.id)");
    expect(channels.whatsappPlans[0]?.text).toContain("Pemantauan dan auto-refresh dijeda sementara.");
    expect(channels.whatsappPlans[0]?.text).toContain("https://seller.shopee.co.id/portal/sale/order");

    const logsAfterExpiry = await loadDiagnosticLog(fakeStorage.adapter);
    const waExpiryLogs = logsAfterExpiry.filter(
      (entry) => entry.level === "error" && entry.category === "whatsapp",
    );
    expect(waExpiryLogs.length).toBeGreaterThanOrEqual(1);
    for (const entry of waExpiryLogs) {
      expect(entry.message).not.toContain(VALID_BOT_TOKEN);
      expect(entry.message).not.toContain(VALID_WA_PASSWORD);
      expect(entry.message).not.toContain(VALID_WA_GATEWAY_URL);
    }

    // 2. Repeated 403 and pipeline restart while expired must emit ZERO duplicate alerts.
    now += 5_000;
    await pipeline1.ingestInterceptedPayload({
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list",
      pageUrl: "https://seller.shopee.co.id/portal/sale/order",
      status: 403,
      detectedAtMs: now,
    });

    const pipeline2 = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      whatsapp: channels.whatsapp,
      sessionCoordinator,
      nowMs: () => now,
    });
    await pipeline2.reportSessionExpired("seller.shopee.co.id", "tab-redirect-signin");

    expect(channels.desktopSessionExpiredRegions).toHaveLength(1);
    expect(channels.telegramPlans).toHaveLength(1);
    expect(channels.whatsappPlans).toHaveLength(1);

    // 3. Authenticated 200 recovers session; subsequent 401 emits one more alert (WhatsApp-only mode).
    await fakeStorage.adapter.set(
      STORAGE_KEYS.config,
      makeConfig({
        telegramEnabled: false,
        whatsappEnabled: true,
        whatsappGatewayUrl: VALID_WA_GATEWAY_URL,
        whatsappUsername: VALID_WA_USERNAME,
        whatsappPassword: VALID_WA_PASSWORD,
        whatsappTargetPhone: VALID_WA_TARGET_PHONE,
      }),
    );
    now += 5_000;
    await pipeline2.ingestInterceptedPayload(
      makeOrderEnvelope([], { detectedAtMs: now }),
    );
    expect(resumeCalls).toBe(1);
    expect(HealthStatusSchema.parse(fakeStorage.store.get(STORAGE_KEYS.healthStatus)).sessionState).toBe(
      "authenticated",
    );

    now += 5_000;
    await pipeline2.reportSessionExpired("seller.shopee.co.id", "tab-redirect-signin");
    expect(channels.desktopSessionExpiredRegions).toHaveLength(2);
    expect(channels.telegramPlans).toHaveLength(1);
    expect(channels.whatsappPlans).toHaveLength(2);
  });

  it("dispatches WhatsApp-only orders without Telegram, isolates synchronous channel throws, and redacts overlapping/port-bearing/encoded secrets safely with empty strings", async () => {
    const now = localTimeMs(2026, 11, 27, 13, 40);

    // 1. WhatsApp-only order dispatch (Telegram disabled)
    const waOnlyStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({
        telegramEnabled: false,
        telegramBotToken: "",
        telegramChatId: "",
        whatsappEnabled: true,
        whatsappGatewayUrl: VALID_WA_GATEWAY_URL,
        whatsappUsername: VALID_WA_USERNAME,
        whatsappPassword: VALID_WA_PASSWORD,
        whatsappTargetPhone: VALID_WA_TARGET_PHONE,
      }),
      [STORAGE_KEYS.dedupState]: {
        ordersBaselineSeeded: true,
        seenOrders: [],
        seenSameDayOrders: [],
      },
    });
    const waOnlyChannels = createFakeChannels();
    const waOnlyPipeline = createEventPipeline({
      storage: waOnlyStorage.adapter,
      notifications: waOnlyChannels.notifications,
      audio: waOnlyChannels.audio,
      telegram: waOnlyChannels.telegram,
      whatsapp: waOnlyChannels.whatsapp,
      nowMs: () => now,
    });

    const waOnlyResult = await waOnlyPipeline.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127WAONLY1", shipping_service: "GoSend Instant" }], {
        detectedAtMs: now,
      }),
    );
    expect(waOnlyResult.outcome).toBe("processed");
    expect(waOnlyChannels.desktopOrderBatches).toHaveLength(1);
    expect(waOnlyChannels.audioRequests).toHaveLength(1);
    expect(waOnlyChannels.telegramPlans).toHaveLength(0);
    expect(waOnlyChannels.whatsappPlans).toHaveLength(1);
    expect(waOnlyChannels.whatsappPlans[0]?.orderSns).toEqual(["261127WAONLY1"]);

    // 2. Synchronous throw from WhatsApp + overlapping password inside port-bearing gateway URL
    const overlapUrl = "https://my-secret-gw.example:8443/api";
    const overlapUser = "ops user";
    const overlapPass = "my-secret";
    const overlapStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({
        telegramEnabled: true,
        whatsappEnabled: true,
        whatsappGatewayUrl: overlapUrl,
        whatsappUsername: overlapUser,
        whatsappPassword: overlapPass,
        whatsappTargetPhone: VALID_WA_TARGET_PHONE,
      }),
      [STORAGE_KEYS.dedupState]: {
        ordersBaselineSeeded: true,
        seenOrders: [],
        seenSameDayOrders: [],
      },
    });
    const overlapChannels = createFakeChannels();
    const syncThrowWhatsApp: EventPipelineWhatsAppChannel = {
      dispatchPlans(): Promise<WhatsAppDispatchResult[]> {
        throw new Error(
          `ENOTFOUND my-secret-gw.example origin=https://my-secret-gw.example:8443 encoded=${encodeURIComponent(overlapUrl)} user=${encodeURIComponent(overlapUser)} pass=${overlapPass} tg=${VALID_BOT_TOKEN}`,
        );
      },
    };
    const syncThrowSessionChannels = {
      ...overlapChannels.notifications,
      notifySessionExpired(): Promise<string> {
        throw new Error(`Desktop sync crash ${overlapPass}`);
      },
    };

    const syncPipeline = createEventPipeline({
      storage: overlapStorage.adapter,
      notifications: syncThrowSessionChannels,
      audio: overlapChannels.audio,
      telegram: overlapChannels.telegram,
      whatsapp: syncThrowWhatsApp,
      nowMs: () => now,
    });

    const syncOrderRes = await syncPipeline.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127SYNC01", shipping_service: "GoSend Instant" }], {
        detectedAtMs: now,
      }),
    );
    expect(syncOrderRes.outcome).toBe("processed");
    expect(overlapChannels.desktopOrderBatches).toHaveLength(1);
    expect(overlapChannels.audioRequests).toHaveLength(1);
    expect(overlapChannels.telegramPlans).toHaveLength(1);

    // Synchronous throw on notifySessionExpired must not block Telegram/WhatsApp isolation during Session Expired
    await syncPipeline.reportSessionExpired("seller.shopee.co.id", "http-auth-or-signin");
    expect(overlapChannels.telegramPlans).toHaveLength(2);

    const overlapLogs = await loadDiagnosticLog(overlapStorage.adapter);
    const waOverlapLogs = overlapLogs.filter(
      (entry) => entry.level === "error" && entry.category === "whatsapp",
    );
    expect(waOverlapLogs.length).toBeGreaterThanOrEqual(1);
    for (const entry of waOverlapLogs) {
      expect(entry.message).not.toContain("my-secret-gw.example");
      expect(entry.message).not.toContain("8443");
      expect(entry.message).not.toContain(encodeURIComponent(overlapUrl));
      expect(entry.message).not.toContain(encodeURIComponent(overlapUser));
      expect(entry.message).not.toContain(overlapPass);
      expect(entry.message).not.toContain(VALID_BOT_TOKEN);
      expect(entry.message).toContain("[REDACTED]");
    }

    // 3. Empty string secrets ("") never corrupt normal diagnostic messages
    const emptySecretsStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({
        telegramEnabled: false,
        telegramBotToken: "",
        telegramChatId: "",
        whatsappEnabled: true,
        whatsappGatewayUrl: VALID_WA_GATEWAY_URL,
        whatsappUsername: "",
        whatsappPassword: "",
        whatsappTargetPhone: VALID_WA_TARGET_PHONE,
      }),
      [STORAGE_KEYS.dedupState]: {
        ordersBaselineSeeded: true,
        seenOrders: [],
        seenSameDayOrders: [],
      },
    });
    const emptySecretsChannels = createFakeChannels();
    const plainErrWhatsApp: EventPipelineWhatsAppChannel = {
      async dispatchPlans(): Promise<WhatsAppDispatchResult[]> {
        throw new Error("Gateway returned HTTP 500 Internal Server Error");
      },
    };
    const emptyPipeline = createEventPipeline({
      storage: emptySecretsStorage.adapter,
      notifications: emptySecretsChannels.notifications,
      audio: emptySecretsChannels.audio,
      telegram: emptySecretsChannels.telegram,
      whatsapp: plainErrWhatsApp,
      nowMs: () => now,
    });
    await emptyPipeline.ingestInterceptedPayload(
      makeOrderEnvelope([{ order_sn: "261127EMPTY01", shipping_service: "GoSend Instant" }], {
        detectedAtMs: now,
      }),
    );
    const emptyLogs = await loadDiagnosticLog(emptySecretsStorage.adapter);
    const plainEntry = emptyLogs.find(
      (entry) => entry.level === "error" && entry.category === "whatsapp",
    );
    expect(plainEntry?.message).toBe(
      "WhatsApp dispatch failed: Gateway returned HTTP 500 Internal Server Error",
    );
  });
});
