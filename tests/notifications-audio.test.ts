import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChromeLocalStorageAdapter } from "../src/adapters/chrome-storage.js";
import {
  createChromeNotificationsAdapter,
  type ChromeNotificationsApi,
} from "../src/adapters/chrome-notifications.js";
import {
  AudioCueSchema,
  createOffscreenAudioController,
  OFFSCREEN_AUDIO_MESSAGE_TYPE,
  OFFSCREEN_DOCUMENT_PATH,
  OffscreenPlayAudioCommandSchema,
  type ChromeOffscreenApi,
  type ChromeRuntimeAudioMessenger,
} from "../src/adapters/chrome-offscreen.js";
import {
  createNotificationRouter,
  type MonitoredTabTarget,
  type NotificationTabNavigator,
} from "../src/background/notification-router.js";
import { loadDiagnosticLog } from "../src/core/config.js";
import {
  DEFAULT_EXTENSION_CONFIG,
  type InstantOrderEvent,
  type SameDayOrderEvent,
  type SellerRegionId,
} from "../src/core/contracts.js";
import {
  AUDIO_ASSET_PATHS,
  createOffscreenAudioPlayer,
  type PlayableAudioElement,
} from "../src/offscreen/audio-player.js";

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
            result[key] = store.get(key);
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

function createFakeNotificationsApi() {
  const clickListeners = new Set<(notificationId: string) => void>();
  const closeListeners = new Set<(notificationId: string, byUser: boolean) => void>();
  const created = new Map<string, chrome.notifications.NotificationOptions<true>>();
  const clearedIds: string[] = [];

  const api: ChromeNotificationsApi = {
    create(notificationId, options, callback) {
      created.set(notificationId, options);
      callback?.(notificationId);
    },
    clear(notificationId, callback) {
      clearedIds.push(notificationId);
      const existed = created.delete(notificationId);
      callback?.(existed);
    },
    onClicked: {
      addListener(listener) {
        clickListeners.add(listener);
      },
      removeListener(listener) {
        clickListeners.delete(listener);
      },
    },
    onClosed: {
      addListener(listener) {
        closeListeners.add(listener);
      },
      removeListener(listener) {
        closeListeners.delete(listener);
      },
    },
  };

  return {
    api,
    created,
    clearedIds,
    emitClick(notificationId: string) {
      for (const listener of clickListeners) {
        listener(notificationId);
      }
    },
  };
}

function buildInstantOrder(overrides: Partial<InstantOrderEvent> = {}): InstantOrderEvent {
  return {
    kind: "instant-order",
    regionId: "seller.shopee.co.id",
    orderSn: "261127D3T4TA0C",
    shippingService: "GoSend Instant",
    pickupSla: "Atur pickup dalam 58m 36d",
    itemSummary: "Kopi Arabika 250g (x2)",
    detectedAtMs: 1_700_000_000_000,
    detectionSource: "network-intercept",
    ...overrides,
  };
}

function buildSameDayOrder(overrides: Partial<SameDayOrderEvent> = {}): SameDayOrderEvent {
  return {
    kind: "same-day-order",
    regionId: "seller.shopee.co.id",
    orderSn: "261127SD0001",
    shippingService: "SPX Same Day",
    pickupSla: "Atur pickup sebelum 15:00",
    itemSummary: "Matcha Latte 1L (x1)",
    detectedAtMs: 1_700_000_050_000,
    detectionSource: "network-intercept",
    ...overrides,
  };
}

function createFakeAudioFactory() {
  const plays: Array<{ src: string; volume: number }> = [];

  function factory(src: string): PlayableAudioElement {
    const endedListeners = new Set<() => void>();
    const instance: PlayableAudioElement = {
      volume: 1,
      currentTime: 0,
      async play() {
        plays.push({ src, volume: instance.volume });
        queueMicrotask(() => {
          for (const listener of endedListeners) {
            listener();
          }
          endedListeners.clear();
        });
      },
      addEventListener(type, listener) {
        if (type === "ended") {
          endedListeners.add(listener);
        }
      },
    };
    return instance;
  }

  return { factory, plays };
}

describe("Desktop Notification Click Router & MV3 Offscreen Audio Player", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("[NOTIF-01] focuses Chrome window, activates matching Monitored Tab, and clears Desktop Notification on click", async () => {
    const fakeNotifications = createFakeNotificationsApi();
    const notificationsAdapter = createChromeNotificationsAdapter(fakeNotifications.api);

    const focusedTargets: MonitoredTabTarget[] = [];
    const openedUrls: string[] = [];

    const ordersTab: MonitoredTabTarget = {
      tabId: 101,
      windowId: 42,
      regionId: "seller.shopee.co.id",
    };

    const tabNavigator: NotificationTabNavigator = {
      async findMatchingTab(_kind, regionId) {
        if (regionId !== "seller.shopee.co.id") {
          return null;
        }
        return ordersTab;
      },
      async focusTab(target) {
        focusedTargets.push(target);
      },
      async openUrlInFocusedWindow(url) {
        openedUrls.push(url);
      },
    };

    const router = createNotificationRouter({
      notifications: notificationsAdapter,
      tabNavigator,
    });
    const unbind = router.bindListeners();

    const orderNotificationId = await router.notifyInstantOrder(buildInstantOrder());

    const orderPayload = fakeNotifications.created.get(orderNotificationId);
    expect(orderPayload).toBeDefined();
    expect(orderPayload?.title).toBe("🚨 PESANAN INSTANT BARU");
    expect(orderPayload?.message).toContain("261127D3T4TA0C");
    expect(orderPayload?.message).toContain("GoSend Instant");
    expect(orderPayload?.message).not.toMatch(/\+62|Jl\./i);

    await router.handleNotificationClick(orderNotificationId);
    expect(focusedTargets).toEqual([ordersTab]);
    expect(openedUrls).toEqual([]);
    expect(fakeNotifications.clearedIds).toContain(orderNotificationId);

    const orderClickEventId = await router.notifyInstantOrder(buildInstantOrder({ orderSn: "261127CLICK2" }));
    fakeNotifications.emitClick(orderClickEventId);
    await vi.waitFor(() => {
      expect(fakeNotifications.clearedIds).toContain(orderClickEventId);
    });
    expect(focusedTargets).toEqual([ordersTab, ordersTab]);
    expect(openedUrls).toEqual([]);

    const sameDayNotificationId = await router.notifySameDayOrder(buildSameDayOrder());
    const sameDayPayload = fakeNotifications.created.get(sameDayNotificationId);
    expect(sameDayPayload?.title).toBe("📦 PESANAN SAME DAY");
    expect(sameDayPayload?.message).toContain("261127SD0001");
    expect(sameDayPayload?.message).toContain("SPX Same Day");
    expect(sameDayPayload?.message).not.toMatch(/\+62|Jl\./i);

    fakeNotifications.emitClick(sameDayNotificationId);
    await vi.waitFor(() => {
      expect(fakeNotifications.clearedIds).toContain(sameDayNotificationId);
    });
    expect(focusedTargets).toEqual([ordersTab, ordersTab, ordersTab]);
    expect(openedUrls).toEqual([]);

    const sameDayBatchId = await router.notifySameDayOrderBatch([
      buildSameDayOrder({ orderSn: "261127SD0001" }),
      buildSameDayOrder({ orderSn: "261127SD0002" }),
    ]);
    expect(sameDayBatchId).not.toBeNull();
    const sameDayBatchPayload = sameDayBatchId
      ? fakeNotifications.created.get(sameDayBatchId)
      : undefined;
    expect(sameDayBatchPayload?.title).toBe("📦 2 PESANAN SAME DAY");
    expect(sameDayBatchPayload?.message).toContain("261127SD0001, 261127SD0002");

    if (sameDayBatchId) {
      await router.handleNotificationClick(sameDayBatchId);
      expect(focusedTargets).toEqual([ordersTab, ordersTab, ordersTab, ordersTab]);
      expect(fakeNotifications.clearedIds).toContain(sameDayBatchId);
    }

    unbind();
  });

  it("[NOTIF-02] opens active Seller Region default Orders URL in focused window when no Monitored Tab remains", async () => {
    const fakeNotifications = createFakeNotificationsApi();
    const notificationsAdapter = createChromeNotificationsAdapter(fakeNotifications.api);
    const openedUrls: string[] = [];
    const focusedTargets: MonitoredTabTarget[] = [];

    const tabNavigator: NotificationTabNavigator = {
      async findMatchingTab() {
        return null;
      },
      async focusTab(target) {
        focusedTargets.push(target);
      },
      async openUrlInFocusedWindow(url) {
        openedUrls.push(url);
      },
    };

    const router = createNotificationRouter({
      notifications: notificationsAdapter,
      tabNavigator,
    });

    const orderNotificationId = await router.notifyInstantOrder(
      buildInstantOrder({ regionId: "seller.shopee.co.id" }),
    );
    const sameDayNotificationId = await router.notifySameDayOrder(
      buildSameDayOrder({ regionId: "seller.shopee.co.id" }),
    );

    await router.handleNotificationClick(orderNotificationId);
    await router.handleNotificationClick(sameDayNotificationId);

    expect(focusedTargets).toEqual([]);
    expect(openedUrls).toEqual([
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    ]);
    expect(fakeNotifications.clearedIds).toEqual([orderNotificationId, sameDayNotificationId]);
  });

  it("[ERR-NOTIF-01] falls back to opening default Seller Region URL and clears notification if tab activation rejects mid-click", async () => {
    const fakeNotifications = createFakeNotificationsApi();
    const notificationsAdapter = createChromeNotificationsAdapter(fakeNotifications.api);
    const openedUrls: string[] = [];

    const tabNavigator: NotificationTabNavigator = {
      async findMatchingTab(_kind, regionId: SellerRegionId) {
        return {
          tabId: 555,
          windowId: 12,
          regionId,
        };
      },
      async focusTab() {
        throw new Error("No tab with id: 555.");
      },
      async openUrlInFocusedWindow(url) {
        openedUrls.push(url);
      },
    };

    const router = createNotificationRouter({
      notifications: notificationsAdapter,
      tabNavigator,
    });

    const notificationId = await router.notifyInstantOrder(buildInstantOrder());
    const sameDayNotificationId = await router.notifySameDayOrder(buildSameDayOrder());

    await expect(router.handleNotificationClick(notificationId)).resolves.toBeUndefined();
    await expect(router.handleNotificationClick(sameDayNotificationId)).resolves.toBeUndefined();
    expect(openedUrls).toEqual([
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    ]);
    expect(fakeNotifications.clearedIds).toEqual([notificationId, sameDayNotificationId]);
  });

  it("[AUD-01] ensures a single AUDIO_PLAYBACK offscreen document and plays instant-order and same-day-order with per-tier volume and repeats", async () => {
    let documentExists = false;
    const createCalls: chrome.offscreen.CreateParameters[] = [];
    const sentCommands: unknown[] = [];

    const offscreenApi: ChromeOffscreenApi = {
      async hasDocument() {
        return documentExists;
      },
      async createDocument(params) {
        createCalls.push(params);
        documentExists = true;
      },
    };

    const { factory, plays } = createFakeAudioFactory();
    const player = createOffscreenAudioPlayer({
      createAudio: factory,
      getAssetUrl: (path) => `chrome-extension://ext-id/${path}`,
      repeatGapMs: 0,
    });

    const runtimeMessenger: ChromeRuntimeAudioMessenger = {
      getURL: (path) => `chrome-extension://ext-id/${path}`,
      async sendMessage(message) {
        sentCommands.push(message);
        return await player.handleMessage(message);
      },
    };

    const controller = createOffscreenAudioController({
      offscreen: offscreenApi,
      runtime: runtimeMessenger,
    });

    const audioConfig = {
      ...DEFAULT_EXTENSION_CONFIG,
      audioAlertsEnabled: true,
      instantOrderVolume: 90,
      instantOrderRepeats: 2,
      sameDayOrderVolume: 70,
      sameDayOrderRepeats: 1,
    };

    const orderResult = await controller.playForEvent("instant-order", audioConfig);
    const sameDayResult = await controller.playForEvent("same-day-order", audioConfig);

    expect(orderResult).toEqual({ ok: true, played: true });
    expect(sameDayResult).toEqual({ ok: true, played: true });

    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]).toMatchObject({
      url: OFFSCREEN_DOCUMENT_PATH,
      reasons: ["AUDIO_PLAYBACK"],
    });
    expect(OFFSCREEN_DOCUMENT_PATH).toContain("offscreen.html");

    expect(sentCommands).toEqual([
      {
        type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
        cue: "instant-order",
        volume: 0.9,
        repeatCount: 2,
      },
      {
        type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
        cue: "same-day-order",
        volume: 0.7,
        repeatCount: 1,
      },
    ]);

    expect(plays).toEqual([
      { src: `chrome-extension://ext-id/${AUDIO_ASSET_PATHS["instant-order"]}`, volume: 0.9 },
      { src: `chrome-extension://ext-id/${AUDIO_ASSET_PATHS["instant-order"]}`, volume: 0.9 },
      { src: `chrome-extension://ext-id/${AUDIO_ASSET_PATHS["same-day-order"]}`, volume: 0.7 },
    ]);

    const instantWav = readFileSync(resolve(process.cwd(), "public/audio/instant-order.wav"));
    const sameDayWav = readFileSync(resolve(process.cwd(), "public/audio/same-day-order.wav"));
    expect(instantWav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(instantWav.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(sameDayWav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(sameDayWav.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(sameDayWav.readUInt16LE(20)).toBe(1);
    expect(sameDayWav.readUInt16LE(22)).toBe(instantWav.readUInt16LE(22));
    expect(sameDayWav.readUInt32LE(24)).toBe(instantWav.readUInt32LE(24));
    expect(sameDayWav.readUInt16LE(34)).toBe(instantWav.readUInt16LE(34));
    expect(sameDayWav.equals(instantWav)).toBe(false);
  });

  it("[ERR-AUD-01] catches and records offscreen creation or playback rejections without blocking Desktop Notification or Telegram DM delivery", async () => {
    const fakeStorage = createFakeStorageArea();
    const storage = createChromeLocalStorageAdapter(fakeStorage.area);

    const failingOffscreenApi: ChromeOffscreenApi = {
      async hasDocument() {
        return false;
      },
      async createDocument() {
        throw new Error("Audio device unavailable");
      },
    };

    const controllerWithCreateFailure = createOffscreenAudioController({
      offscreen: failingOffscreenApi,
      runtime: {
        getURL: (path) => `chrome-extension://ext-id/${path}`,
        async sendMessage() {
          return { ok: true };
        },
      },
      storage,
      nowMs: () => 1_700_000_100_000,
    });

    const controllerWithPlaybackFailure = createOffscreenAudioController({
      offscreen: {
        async hasDocument() {
          return true;
        },
        async createDocument() {},
      },
      runtime: {
        getURL: (path) => `chrome-extension://ext-id/${path}`,
        async sendMessage() {
          return { ok: false, error: "AudioContext suspended by OS" };
        },
      },
      storage,
      nowMs: () => 1_700_000_200_000,
    });

    const fakeNotifications = createFakeNotificationsApi();
    const router = createNotificationRouter({
      notifications: createChromeNotificationsAdapter(fakeNotifications.api),
      tabNavigator: {
        async findMatchingTab() {
          return null;
        },
        async focusTab() {},
        async openUrlInFocusedWindow() {},
      },
    });

    const telegramDispatch = vi.fn(async () => ({ delivered: true }));
    const orderEvent = buildInstantOrder();

    const [audioResult1, desktopId, telegramResult] = await Promise.all([
      controllerWithCreateFailure.playForEvent("instant-order", DEFAULT_EXTENSION_CONFIG),
      router.notifyInstantOrder(orderEvent),
      telegramDispatch(),
    ]);

    const sameDayDesktopId = await router.notifySameDayOrder(buildSameDayOrder());

    const playerWithAudioError = createOffscreenAudioPlayer({
      repeatGapMs: 0,
      getAssetUrl: (path) => `chrome-extension://ext-id/${path}`,
      createAudio: (src) => {
        const errorListeners = new Set<() => void>();
        return {
          volume: 1,
          currentTime: 0,
          async play() {
            queueMicrotask(() => {
              for (const listener of errorListeners) {
                listener();
              }
              errorListeners.clear();
            });
          },
          addEventListener(type, listener) {
            if (type === "error") {
              errorListeners.add(listener);
            }
          },
        };
      },
    });

    const controllerWithSameDayElementError = createOffscreenAudioController({
      offscreen: {
        async hasDocument() {
          return true;
        },
        async createDocument() {},
      },
      runtime: {
        getURL: (path) => `chrome-extension://ext-id/${path}`,
        async sendMessage(message) {
          return await playerWithAudioError.handleMessage(message);
        },
      },
      storage,
      nowMs: () => 1_700_000_250_000,
    });

    const audioResult2 = await controllerWithPlaybackFailure.playForEvent(
      "instant-order",
      DEFAULT_EXTENSION_CONFIG,
    );
    const audioResult3 = await controllerWithSameDayElementError.playForEvent(
      "same-day-order",
      DEFAULT_EXTENSION_CONFIG,
    );

    expect(audioResult1.ok).toBe(false);
    expect(audioResult1.played).toBe(false);
    expect(audioResult1.error).toContain("Audio device unavailable");

    expect(audioResult2.ok).toBe(false);
    expect(audioResult2.played).toBe(false);
    expect(audioResult2.error).toContain("AudioContext suspended by OS");

    expect(audioResult3.ok).toBe(false);
    expect(audioResult3.played).toBe(false);
    expect(audioResult3.error).toContain("same-day-order.wav");

    expect(fakeNotifications.created.has(desktopId)).toBe(true);
    expect(fakeNotifications.created.has(sameDayDesktopId)).toBe(true);
    expect(telegramDispatch).toHaveBeenCalledTimes(1);
    expect(telegramResult).toEqual({ delivered: true });

    const logEntries = await loadDiagnosticLog(storage);
    expect(logEntries).toHaveLength(3);
    expect(logEntries[0]?.category).toBe("audio");
    expect(logEntries[0]?.level).toBe("error");
    expect(logEntries[0]?.message).toContain("Audio device unavailable");
    expect(logEntries[1]?.category).toBe("audio");
    expect(logEntries[1]?.message).toContain("AudioContext suspended by OS");
    expect(logEntries[2]?.category).toBe("audio");
    expect(logEntries[2]?.message).toContain("same-day-order.wav");
  });

  it("[EDGE-AUD-01] shares a single in-flight createDocument lock across concurrent Instant and Same Day alerts and skips 0% volume cleanly", async () => {
    const fakeStorage = createFakeStorageArea();
    const storage = createChromeLocalStorageAdapter(fakeStorage.area);

    let documentExists = false;
    let createDocumentCalls = 0;
    const sentCommands: unknown[] = [];

    const offscreenApi: ChromeOffscreenApi = {
      async hasDocument() {
        await Promise.resolve();
        return documentExists;
      },
      async createDocument() {
        createDocumentCalls += 1;
        if (documentExists) {
          throw new Error("Only a single offscreen document may be created.");
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 15));
        documentExists = true;
      },
    };

    const runtimeMessenger: ChromeRuntimeAudioMessenger = {
      getURL: (path) => `chrome-extension://ext-id/${path}`,
      async sendMessage(message) {
        sentCommands.push(message);
        return { ok: true };
      },
    };

    const controller = createOffscreenAudioController({
      offscreen: offscreenApi,
      runtime: runtimeMessenger,
      storage,
    });

    const concurrentConfig = {
      ...DEFAULT_EXTENSION_CONFIG,
      audioAlertsEnabled: true,
      instantOrderVolume: 90,
      instantOrderRepeats: 2,
      sameDayOrderVolume: 70,
      sameDayOrderRepeats: 1,
    };

    const [res1, res2] = await Promise.all([
      controller.playForEvent("instant-order", concurrentConfig),
      controller.playForEvent("same-day-order", concurrentConfig),
    ]);

    expect(res1).toEqual({ ok: true, played: true });
    expect(res2).toEqual({ ok: true, played: true });
    expect(createDocumentCalls).toBe(1);
    expect(sentCommands).toEqual([
      {
        type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
        cue: "instant-order",
        volume: 0.9,
        repeatCount: 2,
      },
      {
        type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
        cue: "same-day-order",
        volume: 0.7,
        repeatCount: 1,
      },
    ]);

    const silentInstantResult = await controller.playForEvent("instant-order", {
      ...concurrentConfig,
      instantOrderVolume: 0,
    });
    const silentSameDayResult = await controller.playForEvent("same-day-order", {
      ...concurrentConfig,
      sameDayOrderVolume: 0,
    });
    expect(silentInstantResult).toEqual({ ok: true, played: false, skippedReason: "muted" });
    expect(silentSameDayResult).toEqual({ ok: true, played: false, skippedReason: "muted" });
    expect(sentCommands).toHaveLength(2);

    const logEntries = await loadDiagnosticLog(storage);
    expect(logEntries).toEqual([]);
  });

  it("[NOTIF-02] routes encoded Instant and Same Day notification IDs after Service Worker restart and still clears on fallback failure", async () => {
    const fakeStorage = createFakeStorageArea();
    const storage = createChromeLocalStorageAdapter(fakeStorage.area);
    const fakeNotifications = createFakeNotificationsApi();
    const notificationsAdapter = createChromeNotificationsAdapter(fakeNotifications.api);
    const openedUrls: string[] = [];

    const freshRouterAfterRestart = createNotificationRouter({
      notifications: notificationsAdapter,
      storage,
      nowMs: () => 1_700_000_300_000,
      tabNavigator: {
        async findMatchingTab() {
          return null;
        },
        async focusTab() {},
        async openUrlInFocusedWindow(url) {
          openedUrls.push(url);
        },
      },
    });

    const swRestartOrderId = "ssn:instant-order:seller.shopee.com.my:1700000000000:9";
    const swRestartSameDayId = "ssn:same-day-order:seller.shopee.sg:1700000000000:10";
    await freshRouterAfterRestart.handleNotificationClick(swRestartOrderId);
    await freshRouterAfterRestart.handleNotificationClick(swRestartSameDayId);
    expect(openedUrls).toEqual([
      "https://seller.shopee.com.my/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
      "https://seller.shopee.sg/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    ]);
    expect(fakeNotifications.clearedIds).toContain(swRestartOrderId);
    expect(fakeNotifications.clearedIds).toContain(swRestartSameDayId);

    const doubleFailRouter = createNotificationRouter({
      notifications: notificationsAdapter,
      storage,
      nowMs: () => 1_700_000_400_000,
      tabNavigator: {
        async findMatchingTab() {
          return { tabId: 9, windowId: 1, regionId: "seller.shopee.co.id" };
        },
        async focusTab() {
          throw new Error("Tab gone");
        },
        async openUrlInFocusedWindow() {
          throw new Error("Window locked");
        },
      },
    });

    const failNotifId = await doubleFailRouter.notifyInstantOrder(buildInstantOrder());
    await expect(doubleFailRouter.handleNotificationClick(failNotifId)).resolves.toBeUndefined();
    expect(fakeNotifications.clearedIds).toContain(failNotifId);

    const logs = await loadDiagnosticLog(storage);
    expect(logs.map((entry) => entry.category)).toEqual(["tabs", "tabs"]);
    expect(logs[0]?.message).toContain("Tab gone");
    expect(logs[1]?.message).toContain("Window locked");
  });

  it("[EDGE-AUD-01] releases createDocument lock after rejection so subsequent calls retry, respects getContexts, and clamps bounds", async () => {
    let shouldFailCreate = true;
    let createCalls = 0;
    let documentExists = false;
    const sentCommands: unknown[] = [];

    const controller = createOffscreenAudioController({
      offscreen: {
        async hasDocument() {
          return documentExists;
        },
        async createDocument() {
          createCalls += 1;
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
          if (shouldFailCreate) {
            throw new Error("Transient offscreen creation failure");
          }
          documentExists = true;
        },
      },
      runtime: {
        getURL: (path) => `chrome-extension://ext-id/${path}`,
        async sendMessage(message) {
          sentCommands.push(message);
          return { ok: true };
        },
      },
    });

    const [failed1, failed2] = await Promise.all([
      controller.playCue({ cue: "instant-order", volumePercent: 80, repeatCount: 2 }),
      controller.playCue({ cue: "instant-order", volumePercent: 60, repeatCount: 1 }),
    ]);

    expect(failed1.ok).toBe(false);
    expect(failed2.ok).toBe(false);
    expect(createCalls).toBe(1);

    shouldFailCreate = false;
    const recovered = await controller.playCue({
      cue: "instant-order",
      volumePercent: 150,
      repeatCount: 9,
    });
    expect(recovered).toEqual({ ok: true, played: true });
    expect(createCalls).toBe(2);
    expect(sentCommands).toEqual([
      {
        type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
        cue: "instant-order",
        volume: 1,
        repeatCount: 5,
      },
    ]);

    const subThresholdSilent = await controller.playCue({
      cue: "instant-order",
      volumePercent: 0.001,
      repeatCount: 0,
    });
    expect(subThresholdSilent).toEqual({ ok: true, played: false, skippedReason: "muted" });
    expect(sentCommands).toHaveLength(1);

    let getContextsCreateCalls = 0;
    const getContextsController = createOffscreenAudioController({
      offscreen: {
        async createDocument() {
          getContextsCreateCalls += 1;
        },
      },
      runtime: {
        getURL: (path) => `chrome-extension://ext-id/${path}`,
        async getContexts() {
          return [{ contextType: "OFFSCREEN_DOCUMENT", documentUrl: "chrome-extension://ext-id/src/offscreen/offscreen.html" }];
        },
        async sendMessage(message) {
          sentCommands.push(message);
          return { ok: true };
        },
      },
    });

    const viaGetContexts = await getContextsController.playCue({
      cue: "instant-order",
      volumePercent: 50,
      repeatCount: 0,
    });
    expect(viaGetContexts).toEqual({ ok: true, played: true });
    expect(getContextsCreateCalls).toBe(0);
    expect(sentCommands[1]).toEqual({
      type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
      cue: "instant-order",
      volume: 0.5,
      repeatCount: 1,
    });
  });

  it("[AUD-01] offscreen audio player ignores invalid messages and recovers queue after playback failure", async () => {
    let attempt = 0;
    const { factory, plays } = createFakeAudioFactory();

    const player = createOffscreenAudioPlayer({
      repeatGapMs: 0,
      getAssetUrl: (path) => `chrome-extension://ext-id/${path}`,
      createAudio: (src) => {
        attempt += 1;
        if (attempt === 1) {
          return {
            volume: 1,
            currentTime: 0,
            async play() {
              throw new Error("Simulated decode failure");
            },
            addEventListener() {},
          };
        }
        return factory(src);
      },
    });

    await expect(player.handleMessage({ type: "unrelated-message" })).resolves.toBeNull();

    const [firstResult, secondResult] = await Promise.all([
      player.handleMessage({
        type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
        cue: "instant-order",
        volume: 0.8,
        repeatCount: 1,
      }),
      player.handleMessage({
        type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
        cue: "instant-order",
        volume: 0.5,
        repeatCount: 1,
      }),
    ]);

    expect(firstResult).toEqual({ ok: false, error: "Simulated decode failure" });
    expect(secondResult).toEqual({ ok: true });
    expect(plays).toEqual([
      { src: `chrome-extension://ext-id/${AUDIO_ASSET_PATHS["instant-order"]}`, volume: 0.5 },
    ]);
  });

  it("[NOTIF-01][NOTIF-02] scrubs PII in order notifications, handles notifyDesktopPlan and multi-batch Same Day, and ignores legacy incoming-chat IDs", async () => {
    const fakeNotifications = createFakeNotificationsApi();
    const notificationsAdapter = createChromeNotificationsAdapter(fakeNotifications.api);
    const focusedTargets: MonitoredTabTarget[] = [];
    const openedUrls: string[] = [];
    let matchingTab: MonitoredTabTarget | null = {
      tabId: 77,
      windowId: 8,
      regionId: "seller.shopee.co.id",
    };

    const router = createNotificationRouter({
      notifications: notificationsAdapter,
      tabNavigator: {
        async findMatchingTab() {
          return matchingTab;
        },
        async focusTab(target) {
          focusedTargets.push(target);
        },
        async openUrlInFocusedWindow(url) {
          openedUrls.push(url);
        },
      },
    });

    const piiSameDayId = await router.notifySameDayOrder(
      buildSameDayOrder({
        shippingService: "SPX Same Day +6281234567890",
        pickupSla: "Hubungi 081234567890 sebelum 15:00",
        itemSummary: "Kirim ke Jl. Sudirman No. 45 Jakarta",
      }),
    );
    const piiPayload = fakeNotifications.created.get(piiSameDayId);
    expect(piiPayload?.message).toContain("[REDACTED]");
    expect(piiPayload?.message).not.toMatch(/081234567890|\+6281234567890|Jl\. Sudirman/i);

    await expect(router.notifySameDayOrderBatch([])).resolves.toBeNull();
    const singleBatchId = await router.notifySameDayOrderBatch([buildSameDayOrder()]);
    expect(singleBatchId).not.toBeNull();
    if (singleBatchId) {
      expect(fakeNotifications.created.get(singleBatchId)?.title).toBe("📦 PESANAN SAME DAY");
    }

    const largeBatchId = await router.notifySameDayOrderBatch([
      buildSameDayOrder({ orderSn: "SD-1" }),
      buildSameDayOrder({ orderSn: "SD-2" }),
      buildSameDayOrder({ orderSn: "SD-3" }),
      buildSameDayOrder({ orderSn: "SD-4" }),
    ]);
    expect(largeBatchId).not.toBeNull();
    if (largeBatchId) {
      const largePayload = fakeNotifications.created.get(largeBatchId);
      expect(largePayload?.title).toBe("📦 4 PESANAN SAME DAY");
      expect(largePayload?.message).toBe("Orders: SD-1, SD-2, SD-3 (+1 lainnya)");
    }

    const planId = await router.notifyDesktopPlan({
      eventKind: "same-day-order",
      regionId: "seller.shopee.com.my",
      title: "📦 PESANAN SAME DAY",
      message: "261127SD0001 (SPX Same Day)",
      targetUrl:
        "https://seller.shopee.com.my/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
      orderSns: ["261127SD0001"],
    });
    matchingTab = null;
    await router.handleNotificationClick(planId);
    expect(openedUrls).toEqual([
      "https://seller.shopee.com.my/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    ]);
    expect(fakeNotifications.clearedIds).toContain(planId);

    const legacyChatId = "ssn:incoming-chat:seller.shopee.co.id:1700000000000:1";
    await router.handleNotificationClick(legacyChatId);
    expect(focusedTargets).toEqual([]);
    expect(openedUrls).toHaveLength(1);
    expect(fakeNotifications.clearedIds).toContain(legacyChatId);
  });

  it("[AUD-01][EDGE-AUD-01] validates AudioCueSchema/command boundaries, rejects legacy incoming-chat cues, plays multi-repeat same-day-order, and skips disabled alerts", async () => {
    expect(AudioCueSchema.safeParse("instant-order").success).toBe(true);
    expect(AudioCueSchema.safeParse("same-day-order").success).toBe(true);
    expect(AudioCueSchema.safeParse("incoming-chat").success).toBe(false);

    expect(
      OffscreenPlayAudioCommandSchema.safeParse({
        type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
        cue: "same-day-order",
        volume: 0.65,
        repeatCount: 3,
      }).success,
    ).toBe(true);
    expect(
      OffscreenPlayAudioCommandSchema.safeParse({
        type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
        cue: "incoming-chat",
        volume: 0.8,
        repeatCount: 1,
      }).success,
    ).toBe(false);
    expect(
      OffscreenPlayAudioCommandSchema.safeParse({
        type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
        cue: "same-day-order",
        volume: 1.1,
        repeatCount: 1,
      }).success,
    ).toBe(false);

    const { factory, plays } = createFakeAudioFactory();
    const player = createOffscreenAudioPlayer({
      createAudio: factory,
      getAssetUrl: (path) => `chrome-extension://ext-id/${path}`,
      repeatGapMs: 0,
    });

    await expect(
      player.handleMessage({
        type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
        cue: "incoming-chat",
        volume: 0.8,
        repeatCount: 1,
      }),
    ).resolves.toBeNull();

    let documentExists = false;
    let createCalls = 0;
    const controller = createOffscreenAudioController({
      offscreen: {
        async hasDocument() {
          return documentExists;
        },
        async createDocument() {
          createCalls += 1;
          documentExists = true;
        },
      },
      runtime: {
        getURL: (path) => `chrome-extension://ext-id/${path}`,
        async sendMessage(message) {
          return await player.handleMessage(message);
        },
      },
    });

    const disabledResult = await controller.playForEvent("same-day-order", {
      ...DEFAULT_EXTENSION_CONFIG,
      audioAlertsEnabled: false,
      sameDayOrderVolume: 80,
      sameDayOrderRepeats: 3,
    });
    expect(disabledResult).toEqual({ ok: true, played: false, skippedReason: "disabled" });
    expect(createCalls).toBe(0);

    const multiRepeatResult = await controller.playForEvent("same-day-order", {
      ...DEFAULT_EXTENSION_CONFIG,
      audioAlertsEnabled: true,
      sameDayOrderVolume: 65,
      sameDayOrderRepeats: 3,
    });
    expect(multiRepeatResult).toEqual({ ok: true, played: true });
    expect(createCalls).toBe(1);
    expect(plays).toEqual([
      { src: `chrome-extension://ext-id/${AUDIO_ASSET_PATHS["same-day-order"]}`, volume: 0.65 },
      { src: `chrome-extension://ext-id/${AUDIO_ASSET_PATHS["same-day-order"]}`, volume: 0.65 },
      { src: `chrome-extension://ext-id/${AUDIO_ASSET_PATHS["same-day-order"]}`, volume: 0.65 },
    ]);
  });
});
