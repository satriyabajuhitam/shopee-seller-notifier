import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChromeLocalStorageAdapter } from "../src/adapters/chrome-storage.js";
import {
  createChromeNotificationsAdapter,
  type ChromeNotificationsApi,
} from "../src/adapters/chrome-notifications.js";
import {
  createOffscreenAudioController,
  OFFSCREEN_AUDIO_MESSAGE_TYPE,
  OFFSCREEN_DOCUMENT_PATH,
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
  type IncomingChatEvent,
  type InstantOrderEvent,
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

function buildIncomingChat(overrides: Partial<IncomingChatEvent> = {}): IncomingChatEvent {
  return {
    kind: "incoming-chat",
    regionId: "seller.shopee.co.id",
    conversationId: "conv-1001",
    messageId: "msg-9001",
    buyerName: "Budi",
    unreadCount: 2,
    unreadDelta: 1,
    detectedAtMs: 1_700_000_001_000,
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
    const webchatTab: MonitoredTabTarget = {
      tabId: 202,
      windowId: 77,
      regionId: "seller.shopee.co.id",
    };

    const tabNavigator: NotificationTabNavigator = {
      async findMatchingTab(kind, regionId) {
        if (regionId !== "seller.shopee.co.id") {
          return null;
        }
        return kind === "incoming-chat" ? webchatTab : ordersTab;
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
    const chatNotificationId = await router.notifyIncomingChat(buildIncomingChat());

    const orderPayload = fakeNotifications.created.get(orderNotificationId);
    expect(orderPayload).toBeDefined();
    expect(orderPayload?.message).toContain("261127D3T4TA0C");
    expect(orderPayload?.message).toContain("GoSend Instant");
    expect(orderPayload?.message).not.toMatch(/\+62|Jl\./i);

    await router.handleNotificationClick(orderNotificationId);
    expect(focusedTargets).toEqual([ordersTab]);
    expect(openedUrls).toEqual([]);
    expect(fakeNotifications.clearedIds).toContain(orderNotificationId);

    fakeNotifications.emitClick(chatNotificationId);
    await vi.waitFor(() => {
      expect(fakeNotifications.clearedIds).toContain(chatNotificationId);
    });
    expect(focusedTargets).toEqual([ordersTab, webchatTab]);
    expect(openedUrls).toEqual([]);

    unbind();
  });

  it("[NOTIF-02] opens active Seller Region default Orders or Webchat URL in focused window when no Monitored Tab remains", async () => {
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
    const chatNotificationId = await router.notifyIncomingChat(
      buildIncomingChat({ regionId: "seller.shopee.co.id" }),
    );

    await router.handleNotificationClick(orderNotificationId);
    await router.handleNotificationClick(chatNotificationId);

    expect(focusedTargets).toEqual([]);
    expect(openedUrls).toEqual([
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
      "https://seller.shopee.co.id/webchat/conversations",
    ]);
    expect(fakeNotifications.clearedIds).toEqual([orderNotificationId, chatNotificationId]);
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

    await expect(router.handleNotificationClick(notificationId)).resolves.toBeUndefined();
    expect(openedUrls).toEqual([
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    ]);
    expect(fakeNotifications.clearedIds).toEqual([notificationId]);
  });

  it("[AUD-01] ensures a single AUDIO_PLAYBACK offscreen document and plays instant-order vs incoming-chat with configured volume and repeats", async () => {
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
      incomingChatVolume: 60,
      incomingChatRepeats: 1,
    };

    const orderResult = await controller.playForEvent("instant-order", audioConfig);
    const chatResult = await controller.playForEvent("incoming-chat", audioConfig);

    expect(orderResult).toEqual({ ok: true, played: true });
    expect(chatResult).toEqual({ ok: true, played: true });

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
        cue: "incoming-chat",
        volume: 0.6,
        repeatCount: 1,
      },
    ]);

    expect(plays).toEqual([
      { src: `chrome-extension://ext-id/${AUDIO_ASSET_PATHS["instant-order"]}`, volume: 0.9 },
      { src: `chrome-extension://ext-id/${AUDIO_ASSET_PATHS["instant-order"]}`, volume: 0.9 },
      { src: `chrome-extension://ext-id/${AUDIO_ASSET_PATHS["incoming-chat"]}`, volume: 0.6 },
    ]);

    const instantWav = readFileSync(resolve(process.cwd(), "public/audio/instant-order.wav"));
    const chatWav = readFileSync(resolve(process.cwd(), "public/audio/incoming-chat.wav"));
    expect(instantWav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(instantWav.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(chatWav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(chatWav.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(Buffer.compare(instantWav, chatWav)).not.toBe(0);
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

    const audioResult2 = await controllerWithPlaybackFailure.playForEvent(
      "instant-order",
      DEFAULT_EXTENSION_CONFIG,
    );

    expect(audioResult1.ok).toBe(false);
    expect(audioResult1.played).toBe(false);
    expect(audioResult1.error).toContain("Audio device unavailable");

    expect(audioResult2.ok).toBe(false);
    expect(audioResult2.played).toBe(false);
    expect(audioResult2.error).toContain("AudioContext suspended by OS");

    expect(fakeNotifications.created.has(desktopId)).toBe(true);
    expect(telegramDispatch).toHaveBeenCalledTimes(1);
    expect(telegramResult).toEqual({ delivered: true });

    const logEntries = await loadDiagnosticLog(storage);
    expect(logEntries).toHaveLength(2);
    expect(logEntries[0]?.category).toBe("audio");
    expect(logEntries[0]?.level).toBe("error");
    expect(logEntries[0]?.message).toContain("Audio device unavailable");
    expect(logEntries[1]?.category).toBe("audio");
    expect(logEntries[1]?.message).toContain("AudioContext suspended by OS");
  });

  it("[EDGE-AUD-01] shares a single in-flight createDocument lock across concurrent alerts and skips 0% volume cleanly", async () => {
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
      incomingChatVolume: 60,
      incomingChatRepeats: 1,
    };

    const [res1, res2] = await Promise.all([
      controller.playForEvent("instant-order", concurrentConfig),
      controller.playForEvent("incoming-chat", concurrentConfig),
    ]);

    expect(res1).toEqual({ ok: true, played: true });
    expect(res2).toEqual({ ok: true, played: true });
    expect(createDocumentCalls).toBe(1);
    expect(sentCommands).toHaveLength(2);

    const silentResult = await controller.playForEvent("instant-order", {
      ...concurrentConfig,
      instantOrderVolume: 0,
    });
    expect(silentResult).toEqual({ ok: true, played: false, skippedReason: "muted" });
    expect(sentCommands).toHaveLength(2);

    const logEntries = await loadDiagnosticLog(storage);
    expect(logEntries).toEqual([]);
  });

  it("[NOTIF-02] routes encoded notification IDs after Service Worker restart and still clears on fallback failure", async () => {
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

    const swRestartChatId = "ssn:incoming-chat:seller.shopee.com.my:1700000000000:9";
    await freshRouterAfterRestart.handleNotificationClick(swRestartChatId);
    expect(openedUrls).toEqual(["https://seller.shopee.com.my/webchat/conversations"]);
    expect(fakeNotifications.clearedIds).toContain(swRestartChatId);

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
      controller.playCue({ cue: "incoming-chat", volumePercent: 60, repeatCount: 1 }),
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
      cue: "incoming-chat",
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
      cue: "incoming-chat",
      volumePercent: 50,
      repeatCount: 0,
    });
    expect(viaGetContexts).toEqual({ ok: true, played: true });
    expect(getContextsCreateCalls).toBe(0);
    expect(sentCommands[1]).toEqual({
      type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
      cue: "incoming-chat",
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
        cue: "incoming-chat",
        volume: 0.5,
        repeatCount: 1,
      }),
    ]);

    expect(firstResult).toEqual({ ok: false, error: "Simulated decode failure" });
    expect(secondResult).toEqual({ ok: true });
    expect(plays).toEqual([
      { src: `chrome-extension://ext-id/${AUDIO_ASSET_PATHS["incoming-chat"]}`, volume: 0.5 },
    ]);
  });
});
