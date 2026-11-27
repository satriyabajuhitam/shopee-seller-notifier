import { describe, expect, it } from "vitest";
import type { ChromeStorageLocalArea } from "../src/adapters/chrome-storage.js";
import { createChromeLocalStorageAdapter } from "../src/adapters/chrome-storage.js";
import type { AudioPlayCueRequest, AudioPlaybackResult } from "../src/adapters/chrome-offscreen.js";
import {
  createEventPipeline,
  type EventPipelineAudioChannel,
  type EventPipelineNotificationChannel,
  type EventPipelineTelegramChannel,
} from "../src/background/event-pipeline.js";
import type { TelegramDispatchResult } from "../src/background/telegram-dispatcher.js";
import type { AlertDispatchContext, TelegramDispatchPlan } from "../src/core/alert-policy.js";
import { loadDiagnosticLog } from "../src/core/config.js";
import {
  DEFAULT_EXTENSION_CONFIG,
  DIAGNOSTIC_LOG_MAX_ENTRIES,
  HealthStatusSchema,
  STORAGE_KEYS,
  type ExtensionConfig,
  type IncomingChatEvent,
  type InstantOrderEvent,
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

function createFakeChannels(onCall?: (channel: string) => void) {
  const desktopOrderBatches: InstantOrderEvent[][] = [];
  const desktopChats: IncomingChatEvent[] = [];
  const audioRequests: AudioPlayCueRequest[] = [];
  const telegramPlans: TelegramDispatchPlan[] = [];

  const notifications: EventPipelineNotificationChannel = {
    async notifyInstantOrderBatch(events: InstantOrderEvent[]): Promise<string | null> {
      onCall?.("desktop");
      desktopOrderBatches.push(events);
      return `notif-order-${desktopOrderBatches.length}`;
    },
    async notifyIncomingChat(event: IncomingChatEvent): Promise<string> {
      onCall?.("desktop");
      desktopChats.push(event);
      return `notif-chat-${desktopChats.length}`;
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

  return {
    notifications,
    audio,
    telegram,
    desktopOrderBatches,
    desktopChats,
    audioRequests,
    telegramPlans,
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

function makeChatEnvelope(
  unreadCount: number,
  options: {
    detectedAtMs?: number;
    regionId?: SellerRegionId;
    buyerName?: string;
    messageId?: string;
  } = {},
) {
  const regionId = options.regionId ?? "seller.shopee.co.id";
  return {
    url: `https://${regionId}/webchat/api/v1/conversations`,
    pageUrl: `https://${regionId}/webchat/conversations`,
    status: 200,
    regionId,
    detectedAtMs: options.detectedAtMs ?? BASE_NOW_MS,
    body: {
      code: 0,
      data: {
        conversations: [
          {
            conversation_id: "conv-101",
            message_id: options.messageId,
            buyer_name: options.buyerName ?? "Andi",
            unread_count: unreadCount,
            sender_type: "buyer",
          },
        ],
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
          baselineUnreadCount: null,
          lastChatAlertAtMs: null,
          lastChatMessageId: null,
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
          baselineUnreadCount: null,
          lastChatAlertAtMs: null,
          lastChatMessageId: null,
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
    expect(channels.desktopChats).toHaveLength(0);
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

  it("coordinates Incoming Chat baseline seeding, Alert Cooldown, active-tab suppression, and Health Status updates", async () => {
    const fakeStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({ chatCooldownSeconds: 30 }),
    });
    const channels = createFakeChannels();
    let now = BASE_NOW_MS;
    let context: AlertDispatchContext = {
      windowFocused: false,
      activeTabKind: "none",
    };

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => now,
      getAlertContext: () => context,
    });

    // Initial unread count 5 seeds baseline silently.
    const seedResult = await pipeline.ingestInterceptedPayload(
      makeChatEnvelope(5, { detectedAtMs: now }),
    );
    expect(seedResult.seededChatBaseline).toBe(true);
    expect(seedResult.alertedChats).toHaveLength(0);

    // Increase to 6 while unfocused -> alerts.
    now += 10_000;
    const alertResult = await pipeline.ingestInterceptedPayload(
      makeChatEnvelope(6, { detectedAtMs: now }),
    );
    expect(alertResult.alertedChats).toHaveLength(1);
    expect(channels.desktopChats).toHaveLength(1);
    expect(channels.audioRequests).toHaveLength(1);
    expect(channels.telegramPlans).toHaveLength(1);

    // Increase to 7 within 30s cooldown -> suppressed by Alert Cooldown.
    now += 10_000;
    const cooldownResult = await pipeline.ingestInterceptedPayload(
      makeChatEnvelope(7, { detectedAtMs: now }),
    );
    expect(cooldownResult.alertedChats).toHaveLength(0);
    expect(channels.desktopChats).toHaveLength(1);

    // Increase to 8 outside cooldown while Webchat tab is active & focused -> suppressed by active-tab policy.
    now += 35_000;
    context = {
      windowFocused: true,
      activeTabKind: "webchat",
      activeTabRegionId: "seller.shopee.co.id",
    };
    const activeTabResult = await pipeline.ingestInterceptedPayload(
      makeChatEnvelope(8, { detectedAtMs: now }),
    );
    expect(activeTabResult.alertedChats).toHaveLength(0);
    expect(channels.desktopChats).toHaveLength(1);

    const health = HealthStatusSchema.parse(fakeStorage.store.get(STORAGE_KEYS.healthStatus));
    expect(health.lastCheckAtMs).toBe(now);
    expect(health.monitoringEnabled).toBe(true);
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
        baselineUnreadCount: null,
        lastChatAlertAtMs: null,
        lastChatMessageId: null,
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
        baselineUnreadCount: null,
        lastChatAlertAtMs: null,
        lastChatMessageId: null,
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
        baselineUnreadCount: null,
        lastChatAlertAtMs: null,
        lastChatMessageId: null,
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

  it("suppresses Incoming Chat via deps.tabs when a focused second window has an active Webchat tab", async () => {
    const fakeStorage = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig({ notifyChatWhenTabActive: false }),
      [STORAGE_KEYS.dedupState]: {
        ordersBaselineSeeded: true,
        seenOrders: [],
        baselineUnreadCount: 2,
        lastChatAlertAtMs: null,
        lastChatMessageId: null,
      },
    });
    const channels = createFakeChannels();

    const pipeline = createEventPipeline({
      storage: fakeStorage.adapter,
      notifications: channels.notifications,
      audio: channels.audio,
      telegram: channels.telegram,
      nowMs: () => BASE_NOW_MS,
      tabs: {
        async queryTabs() {
          return [
            {
              id: 1,
              windowId: 10,
              active: true,
              url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
            },
            {
              id: 2,
              windowId: 20,
              active: true,
              url: "https://seller.shopee.co.id/webchat/conversations",
            },
          ];
        },
        async getWindow(windowId: number) {
          return {
            id: windowId,
            focused: windowId === 20,
          };
        },
      },
    });

    const result = await pipeline.ingestInterceptedPayload(
      makeChatEnvelope(3, { detectedAtMs: BASE_NOW_MS }),
    );

    expect(result.outcome).toBe("processed");
    expect(result.alertedChats).toEqual([]);
    expect(channels.desktopChats).toHaveLength(0);
    expect(channels.audioRequests).toHaveLength(0);
    expect(channels.telegramPlans).toHaveLength(0);
  });

  it("isolates storage read failures cleanly without breaking subsequent region queue execution", async () => {
    let failNextGet = true;
    const base = createFakeStorage({
      [STORAGE_KEYS.config]: makeConfig(),
      [STORAGE_KEYS.dedupState]: {
        ordersBaselineSeeded: true,
        seenOrders: [],
        baselineUnreadCount: null,
        lastChatAlertAtMs: null,
        lastChatMessageId: null,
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
});
