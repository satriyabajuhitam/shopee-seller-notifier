import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AlarmCreateInfo, AlarmInfo, ChromeAlarmsApi } from "../src/adapters/chrome-alarms.js";
import type { ChromeNotificationsApi } from "../src/adapters/chrome-notifications.js";
import {
  OFFSCREEN_AUDIO_MESSAGE_TYPE,
  type ChromeOffscreenApi,
  type ChromeRuntimeAudioMessenger,
  type OffscreenPlayAudioCommand,
} from "../src/adapters/chrome-offscreen.js";
import type {
  ChromePermissionsApi,
  ChromeScriptingApi,
  RegisteredContentScriptDescriptor,
} from "../src/adapters/chrome-permissions.js";
import type { ChromeStorageLocalArea } from "../src/adapters/chrome-storage.js";
import type {
  ChromeActionApi,
  ChromeTabsApi,
  ChromeWindowsApi,
  TrackedTabInfo,
  TrackedWindowInfo,
} from "../src/adapters/chrome-tabs.js";
import {
  GET_HEALTH_STATUS_MESSAGE_TYPE,
  initServiceWorker,
  PREVIEW_AUDIO_MESSAGE_TYPE,
  RECONCILE_PERMISSIONS_MESSAGE_TYPE,
  TEST_DESKTOP_AUDIO_MESSAGE_TYPE,
  TEST_TELEGRAM_MESSAGE_TYPE,
  TEST_WHATSAPP_MESSAGE_TYPE,
  type ChromeAlarmsEventsApi,
  type ChromeRuntimeLifecycleApi,
  type ChromeStorageChangedArea,
  type ChromeTabsEventsApi,
  type RuntimeMessageSenderInfo,
  type ServiceWorkerDependencies,
} from "../src/background/service-worker.js";
import { WHATSAPP_RETRY_ALARM_PREFIX } from "../src/background/whatsapp-dispatcher.js";
import {
  DOM_FALLBACK_RUNTIME_TYPE,
  INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
  USER_INTERACTION_RUNTIME_TYPE,
} from "../src/content/isolated-bridge.js";
import {
  BRIDGE_PROTOCOL_SOURCE,
  BRIDGE_PROTOCOL_VERSION,
} from "../src/content/main-intercept.js";
import { loadDiagnosticLog } from "../src/core/config.js";
import {
  DEFAULT_EXTENSION_CONFIG,
  HealthStatusSchema,
  STORAGE_KEYS,
  TestWhatsAppResponseSchema,
  type ExtensionConfig,
} from "../src/core/contracts.js";
import { SCHEDULE_BOUNDARY_ALARM_NAME } from "../src/background/tab-refresh-coordinator.js";
import type { FetchLike } from "../src/core/telegram-client.js";

const BASE_NOW_MS = 1_732_680_000_000;
const VALID_BOT_TOKEN = "123456789:ABCDEFghijKLMNOpqrstUVwxyz";
const VALID_CHAT_ID = "987654321";
const VALID_WA_GATEWAY_URL = "https://wa-gateway.secret.example/api";
const VALID_WA_ORIGIN_PATTERN = "https://wa-gateway.secret.example/*";
const VALID_WA_USERNAME = "wa-secret-user";
const VALID_WA_PASSWORD = "wa-secret-password-99";
const VALID_WA_TARGET_PHONE = "120363000000000000@g.us";

interface FetchCallRecord {
  url: string;
  bodyText: string;
  authorizationHeader?: string | null;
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

function makeConfig(overrides: Partial<ExtensionConfig> = {}): ExtensionConfig {
  return {
    ...DEFAULT_EXTENSION_CONFIG,
    telegramEnabled: true,
    telegramBotToken: VALID_BOT_TOKEN,
    telegramChatId: VALID_CHAT_ID,
    ...overrides,
  };
}

function createFakeChromeEnvironment(options: {
  initialStorage?: Record<string, unknown>;
  initialTabs?: TrackedTabInfo[];
  initialWindows?: TrackedWindowInfo[];
  fetchImpl?: FetchLike;
  nowMs?: () => number;
  storageGetDelayMs?: number;
  grantedOrigins?: string[];
} = {}) {
  const nowMs = options.nowMs ?? (() => BASE_NOW_MS);
  const store = new Map<string, unknown>(Object.entries(options.initialStorage ?? {}));
  const storageChangedListeners = new Set<
    (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void
  >();

  const storageLocal: ChromeStorageLocalArea = {
    async get(keys: string | string[]): Promise<Record<string, unknown>> {
      if (options.storageGetDelayMs && options.storageGetDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, options.storageGetDelayMs));
      }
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
      const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
      for (const [key, value] of Object.entries(items)) {
        const oldValue = store.has(key) ? structuredClone(store.get(key)) : undefined;
        const newValue = structuredClone(value);
        store.set(key, newValue);
        changes[key] = { oldValue, newValue };
      }
      for (const listener of storageChangedListeners) {
        listener(changes, "local");
      }
    },
    async remove(keys: string | string[]): Promise<void> {
      const keyList = Array.isArray(keys) ? keys : [keys];
      const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
      for (const key of keyList) {
        if (store.has(key)) {
          const oldValue = structuredClone(store.get(key));
          store.delete(key);
          changes[key] = { oldValue, newValue: undefined };
        }
      }
      if (Object.keys(changes).length > 0) {
        for (const listener of storageChangedListeners) {
          listener(changes, "local");
        }
      }
    },
  };

  const storageOnChanged: ChromeStorageChangedArea = {
    addListener(listener) {
      storageChangedListeners.add(listener);
    },
    removeListener(listener) {
      storageChangedListeners.delete(listener);
    },
  };

  const tabs = new Map<number, TrackedTabInfo>(
    (options.initialTabs ?? []).map((tab) => [tab.id, { ...tab }]),
  );
  const windows = new Map<number, TrackedWindowInfo>(
    (options.initialWindows ?? [{ id: 1, focused: true }]).map((win) => [win.id, { ...win }]),
  );

  const reloadCalls: number[] = [];
  const tabUpdateCalls: Array<{ tabId: number; props: { autoDiscardable?: boolean; active?: boolean } }> = [];
  const windowFocusCalls: number[] = [];
  const createdTabUrls: string[] = [];

  const tabUpdatedListeners = new Set<
    (tabId: number, changeInfo: { url?: string; status?: string }, tab: TrackedTabInfo) => void
  >();
  const tabRemovedListeners = new Set<(tabId: number) => void>();
  const tabCreatedListeners = new Set<(tab: TrackedTabInfo) => void>();
  const tabActivatedListeners = new Set<(activeInfo: { tabId: number; windowId: number }) => void>();

  const tabsApi: ChromeTabsApi & ChromeTabsEventsApi = {
    async query(queryInfo): Promise<TrackedTabInfo[]> {
      const result: TrackedTabInfo[] = [];
      for (const tab of tabs.values()) {
        if (queryInfo.active !== undefined && tab.active !== queryInfo.active) {
          continue;
        }
        if (queryInfo.windowId !== undefined && tab.windowId !== queryInfo.windowId) {
          continue;
        }
        if (queryInfo.url !== undefined) {
          const patterns = Array.isArray(queryInfo.url) ? queryInfo.url : [queryInfo.url];
          const matches = patterns.some((pattern) => {
            const prefix = pattern.endsWith("/*") ? pattern.slice(0, -1) : pattern.replace(/\*+$/, "");
            return tab.url.startsWith(prefix);
          });
          if (!matches) {
            continue;
          }
        }
        result.push({ ...tab });
      }
      return result;
    },
    async get(tabId: number): Promise<TrackedTabInfo | undefined> {
      const tab = tabs.get(tabId);
      return tab ? { ...tab } : undefined;
    },
    async update(tabId, props): Promise<TrackedTabInfo | undefined> {
      tabUpdateCalls.push({ tabId, props: { ...props } });
      const existing = tabs.get(tabId);
      if (!existing) {
        return undefined;
      }
      if (props.active) {
        for (const candidate of tabs.values()) {
          if (candidate.windowId === existing.windowId) {
            candidate.active = candidate.id === tabId;
          }
        }
      }
      if (props.autoDiscardable !== undefined) {
        existing.autoDiscardable = props.autoDiscardable;
      }
      return { ...existing };
    },
    async reload(tabId: number): Promise<void> {
      if (!tabs.has(tabId)) {
        throw new Error(`No tab with id: ${tabId}`);
      }
      reloadCalls.push(tabId);
    },
    async create(createProperties): Promise<TrackedTabInfo | undefined> {
      createdTabUrls.push(createProperties.url);
      const nextId = Math.max(0, ...tabs.keys()) + 1;
      const created: TrackedTabInfo = {
        id: nextId,
        url: createProperties.url,
        windowId: 1,
        active: createProperties.active ?? true,
        autoDiscardable: true,
      };
      tabs.set(nextId, created);
      return { ...created };
    },
    onUpdated: {
      addListener(listener) {
        tabUpdatedListeners.add(listener);
      },
      removeListener(listener) {
        tabUpdatedListeners.delete(listener);
      },
    },
    onRemoved: {
      addListener(listener) {
        tabRemovedListeners.add(listener);
      },
      removeListener(listener) {
        tabRemovedListeners.delete(listener);
      },
    },
    onCreated: {
      addListener(listener) {
        tabCreatedListeners.add(listener);
      },
      removeListener(listener) {
        tabCreatedListeners.delete(listener);
      },
    },
    onActivated: {
      addListener(listener) {
        tabActivatedListeners.add(listener);
      },
      removeListener(listener) {
        tabActivatedListeners.delete(listener);
      },
    },
  };

  const windowsApi: ChromeWindowsApi = {
    async get(windowId: number): Promise<TrackedWindowInfo | undefined> {
      const win = windows.get(windowId);
      return win ? { ...win } : undefined;
    },
    async update(windowId: number, updateInfo: { focused?: boolean }): Promise<TrackedWindowInfo | undefined> {
      if (updateInfo.focused) {
        windowFocusCalls.push(windowId);
      }
      const win = windows.get(windowId);
      if (!win) {
        return undefined;
      }
      if (updateInfo.focused !== undefined) {
        win.focused = updateInfo.focused;
      }
      return { ...win };
    },
  };

  let badgeText = "";
  let badgeColor = "";
  let badgeTitle = "";
  const actionApi: ChromeActionApi = {
    async setBadgeText(details) {
      badgeText = details.text;
    },
    async setBadgeBackgroundColor(details) {
      badgeColor = details.color;
    },
    async setTitle(details) {
      badgeTitle = details.title;
    },
  };

  const alarms = new Map<string, AlarmInfo>();
  const alarmListeners = new Set<(alarm: { name: string }) => void>();
  const alarmsApi: ChromeAlarmsApi & ChromeAlarmsEventsApi = {
    async create(name: string, alarmInfo: AlarmCreateInfo): Promise<void> {
      const scheduledTime =
        alarmInfo.when ?? nowMs() + Math.round((alarmInfo.delayInMinutes ?? 0) * 60_000);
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
    onAlarm: {
      addListener(listener) {
        alarmListeners.add(listener);
      },
      removeListener(listener) {
        alarmListeners.delete(listener);
      },
    },
  };

  const createdNotifications: Array<{ id: string; title: string; message: string }> = [];
  const clearedNotifications: string[] = [];
  const notificationClickListeners = new Set<(notificationId: string) => void>();
  const notificationCloseListeners = new Set<(notificationId: string, byUser: boolean) => void>();

  const notificationsApi: ChromeNotificationsApi = {
    create(notificationId, notifOptions, callback) {
      createdNotifications.push({
        id: notificationId,
        title: notifOptions.title ?? "",
        message: notifOptions.message ?? "",
      });
      callback?.(notificationId);
      return Promise.resolve(notificationId);
    },
    clear(notificationId, callback) {
      clearedNotifications.push(notificationId);
      callback?.(true);
      return Promise.resolve(true);
    },
    onClicked: {
      addListener(listener) {
        notificationClickListeners.add(listener);
      },
      removeListener(listener) {
        notificationClickListeners.delete(listener);
      },
    },
    onClosed: {
      addListener(listener) {
        notificationCloseListeners.add(listener);
      },
      removeListener(listener) {
        notificationCloseListeners.delete(listener);
      },
    },
  };

  let offscreenDocumentOpen = false;
  const offscreenCommands: OffscreenPlayAudioCommand[] = [];
  const offscreenApi: ChromeOffscreenApi = {
    async hasDocument() {
      return offscreenDocumentOpen;
    },
    async createDocument() {
      offscreenDocumentOpen = true;
    },
    async closeDocument() {
      offscreenDocumentOpen = false;
    },
  };

  type RuntimeMessageListener = (
    message: unknown,
    sender: RuntimeMessageSenderInfo,
    sendResponse: (response?: unknown) => void,
  ) => boolean | undefined;

  const runtimeMessageListeners = new Set<RuntimeMessageListener>();
  const runtimeInstalledListeners = new Set<() => void>();
  const runtimeStartupListeners = new Set<() => void>();

  const runtimeApi: ChromeRuntimeAudioMessenger & ChromeRuntimeLifecycleApi = {
    getURL: (path) => `chrome-extension://test-id/${path}`,
    async sendMessage(message: OffscreenPlayAudioCommand) {
      offscreenCommands.push(message);
      return { ok: true };
    },
    async getContexts() {
      return offscreenDocumentOpen
        ? [
            {
              contextType: "OFFSCREEN_DOCUMENT",
              documentUrl: "chrome-extension://test-id/src/offscreen/offscreen.html",
            },
          ]
        : [];
    },
    onMessage: {
      addListener(listener) {
        runtimeMessageListeners.add(listener);
      },
      removeListener(listener) {
        runtimeMessageListeners.delete(listener);
      },
    },
    onInstalled: {
      addListener(listener) {
        runtimeInstalledListeners.add(listener);
      },
      removeListener(listener) {
        runtimeInstalledListeners.delete(listener);
      },
    },
    onStartup: {
      addListener(listener) {
        runtimeStartupListeners.add(listener);
      },
      removeListener(listener) {
        runtimeStartupListeners.delete(listener);
      },
    },
  };

  const grantedOrigins = new Set<string>(
    options.grantedOrigins ?? [
      "https://seller.shopee.co.id/*",
      "https://api.telegram.org/*",
    ],
  );
  const registeredScripts = new Map<string, RegisteredContentScriptDescriptor>();

  const permissionsApi: ChromePermissionsApi = {
    async request({ origins }) {
      for (const origin of origins) {
        grantedOrigins.add(origin);
      }
      return true;
    },
    async contains({ origins }) {
      return origins.every((origin) => grantedOrigins.has(origin));
    },
    async getAll() {
      return { origins: Array.from(grantedOrigins) };
    },
  };

  const scriptingApi: ChromeScriptingApi = {
    async getRegisteredContentScripts(filter) {
      const ids = filter?.ids;
      return Array.from(registeredScripts.values())
        .filter((s) => !ids || ids.includes(s.id))
        .map((s) => ({ id: s.id, matches: s.matches, world: s.world }));
    },
    async registerContentScripts(scripts) {
      for (const script of scripts) {
        registeredScripts.set(script.id, script);
      }
    },
    async unregisterContentScripts(filter) {
      for (const id of filter?.ids ?? []) {
        registeredScripts.delete(id);
      }
    },
  };

  const fetchCalls: FetchCallRecord[] = [];
  const defaultFetch: FetchLike = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const bodyText = typeof init?.body === "string" ? init.body : "";
    const headers = new Headers(init?.headers);
    fetchCalls.push({
      url,
      bodyText,
      authorizationHeader: headers.get("Authorization"),
    });
    return new Response(JSON.stringify({ ok: true, result: { message_id: fetchCalls.length } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const fetchImpl: FetchLike = options.fetchImpl ?? defaultFetch;

  async function dispatchRuntimeMessage(
    message: unknown,
    sender: RuntimeMessageSenderInfo = {},
  ): Promise<{ handled: boolean; response: unknown }> {
    for (const listener of runtimeMessageListeners) {
      let resolved = false;
      let capturedResponse: unknown;
      const responsePromise = new Promise<unknown>((resolve) => {
        const asyncFlag = listener(message, sender, (res) => {
          resolved = true;
          capturedResponse = res;
          resolve(res);
        });
        if (!asyncFlag && !resolved) {
          resolve(undefined);
        }
      });
      const response = await responsePromise;
      if (resolved) {
        return { handled: true, response: capturedResponse ?? response };
      }
    }
    return { handled: false, response: undefined };
  }

  function emitTabUpdated(tabId: number, changeInfo: { url?: string; status?: string }, newUrl?: string): void {
    const existing = tabs.get(tabId) ?? {
      id: tabId,
      url: newUrl ?? changeInfo.url ?? "https://seller.shopee.co.id/",
      windowId: 1,
      active: true,
      autoDiscardable: false,
    };
    const updated: TrackedTabInfo = {
      ...existing,
      url: newUrl ?? changeInfo.url ?? existing.url,
    };
    tabs.set(tabId, updated);
    for (const listener of tabUpdatedListeners) {
      listener(tabId, changeInfo, { ...updated });
    }
  }

  function emitTabRemoved(tabId: number): void {
    tabs.delete(tabId);
    for (const listener of tabRemovedListeners) {
      listener(tabId);
    }
  }

  function emitAlarm(name: string): void {
    for (const listener of alarmListeners) {
      listener({ name });
    }
  }

  function emitNotificationClick(notificationId: string): void {
    for (const listener of notificationClickListeners) {
      listener(notificationId);
    }
  }

  const deps: ServiceWorkerDependencies = {
    storageLocal,
    storageOnChanged,
    tabs: tabsApi,
    windows: windowsApi,
    action: actionApi,
    alarms: alarmsApi,
    notifications: notificationsApi,
    offscreen: offscreenApi,
    runtime: runtimeApi,
    permissions: permissionsApi,
    scripting: scriptingApi,
    fetchImpl,
    nowMs,
    random: () => 0.5,
  };

  return {
    deps,
    store,
    tabs,
    alarms,
    reloadCalls,
    tabUpdateCalls,
    windowFocusCalls,
    createdTabUrls,
    createdNotifications,
    clearedNotifications,
    offscreenCommands,
    fetchCalls,
    getBadge: () => ({ text: badgeText, color: badgeColor, title: badgeTitle }),
    dispatchRuntimeMessage,
    emitTabUpdated,
    emitTabRemoved,
    emitAlarm,
    emitNotificationClick,
    setStorageDirect: (items: Record<string, unknown>) => storageLocal.set(items),
  };
}

describe("Session Expired State Machine & MV3 Service Worker Wiring", () => {
  const handlesToDispose: Array<{ dispose(): void }> = [];

  afterEach(() => {
    while (handlesToDispose.length > 0) {
      handlesToDispose.pop()?.dispose();
    }
  });

  it("[SESS-01] persists expired state, fires one-time Desktop + Telegram Session Expired Alert, sets ! badge, pauses Orders auto-refresh, and updates Popup Health Status on HTTP 401/403 or /account/signin redirect", async () => {
    const env = createFakeChromeEnvironment({
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({ telegramEnabled: true }),
        [STORAGE_KEYS.healthStatus]: {
          monitoringEnabled: true,
          ordersTabOpen: true,
          sessionState: "authenticated",
          lastCheckAtMs: BASE_NOW_MS - 10_000,
          lastRefreshDeferredByIdleGuard: false,
          telegram: {
            status: "idle",
            lastAttemptAtMs: null,
            lastSuccessAtMs: null,
            lastErrorMessage: null,
          },
        },
      },
      initialTabs: [
        {
          id: 101,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: true,
        },
      ],
    });

    const sw = initServiceWorker(env.deps);
    handlesToDispose.push(sw);
    await sw.ready;

    // Orders auto-refresh alarm should initially be scheduled.
    expect(env.alarms.has("orders-refresh:101")).toBe(true);

    // Intercepted HTTP 401 from Monitored Tab triggers Session Expired transition.
    const msgResult = await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
          requestUrl: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 401,
          detectedAtMs: BASE_NOW_MS,
        },
      },
      {
        tab: {
          id: 101,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );
    expect(msgResult.handled).toBe(true);

    const persistedHealth = HealthStatusSchema.parse(env.store.get(STORAGE_KEYS.healthStatus));
    expect(persistedHealth.sessionState).toBe("expired");

    // Badge text becomes "!" and Orders auto-refresh alarms are cleared/paused.
    expect(env.getBadge().text).toBe("!");
    expect(env.alarms.has("orders-refresh:101")).toBe(false);

    // Exactly one Desktop Session Expired Alert + one Telegram DM fired.
    expect(env.createdNotifications).toHaveLength(1);
    expect(env.createdNotifications[0]?.id).toContain(":session-expired:");
    expect(env.fetchCalls).toHaveLength(1);
    expect(env.fetchCalls[0]?.url).toContain("/sendMessage");

    // Popup Health Status query reports sessionState === "expired".
    const statusReply = await env.dispatchRuntimeMessage({ type: GET_HEALTH_STATUS_MESSAGE_TYPE });
    expect(statusReply.handled).toBe(true);
    const statusPayload = z
      .object({
        ok: z.literal(true),
        healthStatus: HealthStatusSchema,
      })
      .parse(statusReply.response);
    expect(statusPayload.healthStatus.sessionState).toBe("expired");
  });

  it("[SESS-01] also triggers one-time Session Expired transition when a Monitored Tab redirects to /account/signin via tabs.onUpdated", async () => {
    const env = createFakeChromeEnvironment({
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({ telegramEnabled: false }),
      },
      initialTabs: [
        {
          id: 102,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: true,
          autoDiscardable: true,
        },
      ],
    });

    const sw = initServiceWorker(env.deps);
    handlesToDispose.push(sw);
    await sw.ready;
    expect(env.alarms.has("orders-refresh:102")).toBe(true);

    env.emitTabUpdated(
      102,
      { url: "https://seller.shopee.co.id/account/signin?next=/portal/sale/order" },
      "https://seller.shopee.co.id/account/signin?next=/portal/sale/order",
    );

    await vi.waitFor(() => {
      const health = HealthStatusSchema.safeParse(env.store.get(STORAGE_KEYS.healthStatus));
      expect(health.success && health.data.sessionState === "expired").toBe(true);
    });

    expect(env.getBadge().text).toBe("!");
    expect(env.alarms.has("orders-refresh:102")).toBe(false);
    expect(env.createdNotifications).toHaveLength(1);
    expect(env.fetchCalls).toHaveLength(0);
  });

  it("[SESS-02] automatically recovers session state to authenticated, clears ! badge, resumes Orders auto-refresh, and records a session-recovery diagnostic entry on authenticated HTTP 200 response", async () => {
    let now = BASE_NOW_MS;
    const env = createFakeChromeEnvironment({
      nowMs: () => now,
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({ telegramEnabled: false, refreshIntervalSeconds: 60 }),
        [STORAGE_KEYS.healthStatus]: {
          monitoringEnabled: true,
          ordersTabOpen: true,
          sessionState: "expired",
          lastCheckAtMs: BASE_NOW_MS - 30_000,
          lastRefreshDeferredByIdleGuard: false,
          telegram: {
            status: "unconfigured",
            lastAttemptAtMs: null,
            lastSuccessAtMs: null,
            lastErrorMessage: null,
          },
        },
      },
      initialTabs: [
        {
          id: 201,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: false,
        },
      ],
    });

    const sw = initServiceWorker(env.deps);
    handlesToDispose.push(sw);
    await sw.ready;

    // Still expired before HTTP 200 arrives.
    expect(env.getBadge().text).toBe("!");
    expect(env.alarms.has("orders-refresh:201")).toBe(false);

    // Seller logs back in -> Monitored Tab emits valid authenticated HTTP 200 response.
    now += 10_000;
    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
          requestUrl: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 200,
          detectedAtMs: now,
          body: { code: 0, data: { order_list: [] } },
        },
      },
      {
        tab: {
          id: 201,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );

    const recoveredHealth = HealthStatusSchema.parse(env.store.get(STORAGE_KEYS.healthStatus));
    expect(recoveredHealth.sessionState).toBe("authenticated");
    expect(env.getBadge().text).toBe("");
    expect(env.alarms.has("orders-refresh:201")).toBe(true);

    const logs = await loadDiagnosticLog({
      get: async (k) => (await env.deps.storageLocal!.get(k))[k],
      set: async (k, v) => env.deps.storageLocal!.set({ [k]: v }),
      remove: async (k) => env.deps.storageLocal!.remove(k),
    });
    expect(logs.some((entry) => entry.category === "session" && /recover/i.test(entry.message))).toBe(
      true,
    );
  });

  it("[EDGE-SESS-01] suppresses duplicate Session Expired Alerts and keeps auto-refresh paused across SW restarts and repeated 401/403 or /account/signin signals", async () => {
    let now = BASE_NOW_MS;
    const env = createFakeChromeEnvironment({
      nowMs: () => now,
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({ telegramEnabled: true }),
      },
      initialTabs: [
        {
          id: 301,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: false,
        },
      ],
    });

    // First SW lifecycle: initial HTTP 403 triggers single Session Expired Alert.
    const firstSw = initServiceWorker(env.deps);
    await firstSw.ready;

    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 403,
          detectedAtMs: now,
        },
      },
      {
        tab: {
          id: 301,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );

    expect(env.createdNotifications).toHaveLength(1);
    expect(env.fetchCalls).toHaveLength(1);
    expect(env.alarms.has("orders-refresh:301")).toBe(false);

    // Simulate MV3 Service Worker termination & restart.
    firstSw.dispose();
    now += 15_000;
    const restartedSw = initServiceWorker(env.deps);
    handlesToDispose.push(restartedSw);
    await restartedSw.ready;

    expect(env.getBadge().text).toBe("!");
    expect(env.alarms.has("orders-refresh:301")).toBe(false);

    // Subsequent 401, /account/signin DOM snapshot, and /account/signin navigation emit zero extra alerts.
    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/product/get_list",
          pageUrl: "https://seller.shopee.co.id/portal/product/list/all",
          status: 401,
          detectedAtMs: now,
        },
      },
      {
        tab: {
          id: 301,
          url: "https://seller.shopee.co.id/portal/product/list/all",
        },
      },
    );

    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: DOM_FALLBACK_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/account/signin",
          pageUrl: "https://seller.shopee.co.id/account/signin",
          detectedAtMs: now,
        },
      },
      {
        tab: {
          id: 301,
          url: "https://seller.shopee.co.id/account/signin",
        },
      },
    );

    env.emitTabUpdated(
      301,
      { url: "https://seller.shopee.co.id/account/signin" },
      "https://seller.shopee.co.id/account/signin",
    );

    await vi.waitFor(() => {
      expect(env.alarms.has("orders-refresh:301")).toBe(false);
    });

    expect(env.createdNotifications).toHaveLength(1);
    expect(env.fetchCalls).toHaveLength(1);
    expect(HealthStatusSchema.parse(env.store.get(STORAGE_KEYS.healthStatus)).sessionState).toBe(
      "expired",
    );
  });

  it("[ERR-SESS-01] preserves ! badge, Orders auto-refresh pause, Health Status warning, and Desktop Session Expired Alert when api.telegram.org is unreachable", async () => {
    const env = createFakeChromeEnvironment({
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({ telegramEnabled: true }),
      },
      initialTabs: [
        {
          id: 401,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: false,
        },
      ],
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch api.telegram.org");
      },
    });

    const sw = initServiceWorker(env.deps);
    handlesToDispose.push(sw);
    await sw.ready;

    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 401,
          detectedAtMs: BASE_NOW_MS,
        },
      },
      {
        tab: {
          id: 401,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );

    // Badge, auto-refresh pause, Health Status warning, and Desktop Alert all succeeded immediately.
    expect(env.getBadge().text).toBe("!");
    expect(env.alarms.has("orders-refresh:401")).toBe(false);
    expect(env.createdNotifications).toHaveLength(1);
    expect(env.createdNotifications[0]?.id).toContain(":session-expired:");

    const persistedHealth = HealthStatusSchema.parse(env.store.get(STORAGE_KEYS.healthStatus));
    expect(persistedHealth.sessionState).toBe("expired");

    // Telegram failure logged independently in diagnostic log without leaking token.
    const logs = await loadDiagnosticLog({
      get: async (k) => (await env.deps.storageLocal!.get(k))[k],
      set: async (k, v) => env.deps.storageLocal!.set({ [k]: v }),
      remove: async (k) => env.deps.storageLocal!.remove(k),
    });
    const telegramLogs = logs.filter((entry) => entry.category === "telegram");
    expect(telegramLogs.length).toBeGreaterThanOrEqual(1);
    expect(telegramLogs.every((entry) => !entry.message.includes(VALID_BOT_TOKEN))).toBe(true);
  });

  it("wires MV3 lifecycle listeners for Test Desktop & Audio, Test Telegram, preview audio, offscreen pass-through, alarms, Idle Guard, notification clicks, tab removal, and storage.onChanged", async () => {
    let now = BASE_NOW_MS;
    const env = createFakeChromeEnvironment({
      nowMs: () => now,
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({
          telegramEnabled: false,
          instantOrderVolume: 75,
          instantOrderRepeats: 2,
          idleGuardSeconds: 30,
          refreshIntervalSeconds: 60,
        }),
      },
      initialTabs: [
        {
          id: 501,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 7,
          active: true,
          autoDiscardable: true,
        },
      ],
      initialWindows: [{ id: 7, focused: true }],
    });

    const sw = initServiceWorker(env.deps);
    handlesToDispose.push(sw);
    await sw.ready;

    // 1. Test Desktop & Audio triggers Desktop + Offscreen Audio only (never Telegram).
    const testDesktopRes = await env.dispatchRuntimeMessage({
      type: TEST_DESKTOP_AUDIO_MESSAGE_TYPE,
    });
    expect(testDesktopRes.handled).toBe(true);
    expect(env.createdNotifications).toHaveLength(1);
    expect(env.offscreenCommands).toEqual([
      {
        type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
        cue: "instant-order",
        volume: 0.75,
        repeatCount: 2,
      },
    ]);
    expect(env.fetchCalls).toHaveLength(0);

    // 2. Preview Audio command plays requested cue.
    const previewRes = await env.dispatchRuntimeMessage({
      type: PREVIEW_AUDIO_MESSAGE_TYPE,
      cue: "instant-order",
      volumePercent: 60,
      repeatCount: 1,
    });
    expect(previewRes.handled).toBe(true);
    expect(env.offscreenCommands).toHaveLength(2);
    expect(env.offscreenCommands[1]).toEqual({
      type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
      cue: "instant-order",
      volume: 0.6,
      repeatCount: 1,
    });

    // 3. Test Telegram sends directly via TelegramDispatcher.
    const testTgRes = await env.dispatchRuntimeMessage({
      type: TEST_TELEGRAM_MESSAGE_TYPE,
    });
    expect(testTgRes.handled).toBe(true);
    expect(env.fetchCalls).toHaveLength(1);
    const tgPayload = z.object({ ok: z.boolean() }).parse(testTgRes.response);
    expect(tgPayload.ok).toBe(true);

    // 4. Offscreen audio message itself must NOT be intercepted by SW runtime.onMessage.
    const offscreenPassthrough = await env.dispatchRuntimeMessage({
      type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
      cue: "instant-order",
      volume: 0.8,
      repeatCount: 2,
    });
    expect(offscreenPassthrough.handled).toBe(false);

    // 5. Notification click focuses matching tab's window and clears notification.
    const notifId = env.createdNotifications[0]!.id;
    env.emitNotificationClick(notifId);
    await vi.waitFor(() => {
      expect(env.clearedNotifications).toContain(notifId);
    });
    expect(env.windowFocusCalls).toContain(7);

    // 6. User interaction + alarm respects Idle Guard, then fires reload once Idle Guard expires.
    now = BASE_NOW_MS + 45_000;
    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: USER_INTERACTION_RUNTIME_TYPE,
        timestampMs: now,
        pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
      },
      {
        tab: {
          id: 501,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );

    now = BASE_NOW_MS + 60_000;
    env.emitAlarm("orders-refresh:501");
    await vi.waitFor(() => {
      const health = HealthStatusSchema.safeParse(env.store.get(STORAGE_KEYS.healthStatus));
      expect(health.success && health.data.lastRefreshDeferredByIdleGuard).toBe(true);
    });
    expect(env.reloadCalls).toHaveLength(0);

    now += 15_000;
    env.emitAlarm("orders-refresh:501");
    await vi.waitFor(() => {
      expect(env.reloadCalls).toEqual([501]);
    });

    // 7. storage.onChanged reacts to monitoringEnabled toggle by pausing alarms.
    await env.setStorageDirect({
      [STORAGE_KEYS.config]: makeConfig({ monitoringEnabled: false }),
    });
    await vi.waitFor(() => {
      expect(env.alarms.has("orders-refresh:501")).toBe(false);
    });

    // 8. tabs.onRemoved updates healthStatus when Orders tab closes.
    await env.setStorageDirect({
      [STORAGE_KEYS.config]: makeConfig({ monitoringEnabled: true }),
    });
    await vi.waitFor(() => {
      expect(env.alarms.has("orders-refresh:501")).toBe(true);
    });

    env.emitTabRemoved(501);
    await vi.waitFor(() => {
      const health = HealthStatusSchema.safeParse(env.store.get(STORAGE_KEYS.healthStatus));
      expect(health.success && health.data.ordersTabOpen === false).toBe(true);
    });
    expect(env.getBadge().text).toBe("!");
  });

  it("recovers session via any authenticated Seller Center HTTP 200 (e.g. shop info) and routes telegram-retry alarms via alarms.onAlarm", async () => {
    let telegramAttempts = 0;
    const env = createFakeChromeEnvironment({
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({ telegramEnabled: true }),
        [STORAGE_KEYS.healthStatus]: {
          monitoringEnabled: true,
          ordersTabOpen: true,
          sessionState: "authenticated",
          lastCheckAtMs: BASE_NOW_MS - 5_000,
          lastRefreshDeferredByIdleGuard: false,
          telegram: {
            status: "idle",
            lastAttemptAtMs: null,
            lastSuccessAtMs: null,
            lastErrorMessage: null,
          },
        },
      },
      initialTabs: [
        {
          id: 601,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: false,
        },
        {
          id: 602,
          url: "https://seller.shopee.co.id/portal/product/list/all",
          windowId: 1,
          active: true,
          autoDiscardable: false,
        },
      ],
      fetchImpl: async () => {
        telegramAttempts += 1;
        if (telegramAttempts === 1) {
          return new Response("Service Unavailable", { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    const sw = initServiceWorker(env.deps);
    handlesToDispose.push(sw);
    await sw.ready;

    // Trigger expiry: attempt 1 gets HTTP 503 and schedules telegram-retry:* alarm.
    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/product/get_list",
          pageUrl: "https://seller.shopee.co.id/portal/product/list/all",
          status: 401,
          detectedAtMs: BASE_NOW_MS,
        },
      },
      {
        tab: {
          id: 602,
          url: "https://seller.shopee.co.id/portal/product/list/all",
        },
      },
    );

    const retryAlarm = Array.from(env.alarms.keys()).find((name) =>
      name.startsWith("telegram-retry:"),
    );
    expect(retryAlarm).toBeDefined();

    // Firing telegram-retry:* alarm retries Telegram delivery and marks Telegram healthy.
    env.emitAlarm(retryAlarm!);
    await vi.waitFor(() => {
      const health = HealthStatusSchema.safeParse(env.store.get(STORAGE_KEYS.healthStatus));
      expect(health.success && health.data.telegram.status === "healthy").toBe(true);
    });
    expect(telegramAttempts).toBe(2);

    // Generic authenticated HTTP 200 response from Seller Center recovers session.
    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/shop/get_info",
          pageUrl: "https://seller.shopee.co.id/portal/product/list/all",
          status: 200,
          detectedAtMs: BASE_NOW_MS + 10_000,
          body: { code: 0, data: { shop_id: 12345 } },
        },
      },
      {
        tab: {
          id: 602,
          url: "https://seller.shopee.co.id/portal/product/list/all",
        },
      },
    );

    const recovered = HealthStatusSchema.parse(env.store.get(STORAGE_KEYS.healthStatus));
    expect(recovered.sessionState).toBe("authenticated");
    expect(env.getBadge().text).toBe("");
    expect(env.alarms.has("orders-refresh:601")).toBe(true);
  });

  it("serializes immediate post-wake signals behind async startup hydration so expired state is neither duplicated nor overwritten", async () => {
    // Case A: Waking from persisted expired state while signals arrive before sw.ready resolves.
    const expiredEnv = createFakeChromeEnvironment({
      storageGetDelayMs: 15,
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({ telegramEnabled: true }),
        [STORAGE_KEYS.healthStatus]: {
          monitoringEnabled: true,
          ordersTabOpen: true,
          sessionState: "expired",
          lastCheckAtMs: BASE_NOW_MS - 5_000,
          lastRefreshDeferredByIdleGuard: false,
          telegram: {
            status: "idle",
            lastAttemptAtMs: null,
            lastSuccessAtMs: null,
            lastErrorMessage: null,
          },
        },
      },
      initialTabs: [
        {
          id: 701,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: false,
        },
      ],
    });

    const swExpired = initServiceWorker(expiredEnv.deps);
    handlesToDispose.push(swExpired);

    // Fire immediately BEFORE awaiting swExpired.ready!
    const earlyMsgPromise = expiredEnv.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 401,
          detectedAtMs: BASE_NOW_MS,
        },
      },
      {
        tab: {
          id: 701,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );
    expiredEnv.emitTabUpdated(
      701,
      { url: "https://seller.shopee.co.id/account/signin?next=/portal/sale/order" },
      "https://seller.shopee.co.id/account/signin?next=/portal/sale/order",
    );

    await swExpired.ready;
    await earlyMsgPromise;

    expect(expiredEnv.createdNotifications).toHaveLength(0);
    expect(expiredEnv.fetchCalls).toHaveLength(0);
    expect(expiredEnv.alarms.has("orders-refresh:701")).toBe(false);
    expect(expiredEnv.getBadge().text).toBe("!");

    // Case B: Waking from authenticated state when /account/signin arrives before sw.ready finishes.
    const authEnv = createFakeChromeEnvironment({
      storageGetDelayMs: 15,
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({ telegramEnabled: false }),
        [STORAGE_KEYS.healthStatus]: {
          monitoringEnabled: true,
          ordersTabOpen: true,
          sessionState: "authenticated",
          lastCheckAtMs: BASE_NOW_MS - 5_000,
          lastRefreshDeferredByIdleGuard: false,
          telegram: {
            status: "unconfigured",
            lastAttemptAtMs: null,
            lastSuccessAtMs: null,
            lastErrorMessage: null,
          },
        },
      },
      initialTabs: [
        {
          id: 702,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: false,
        },
      ],
    });

    const swAuth = initServiceWorker(authEnv.deps);
    handlesToDispose.push(swAuth);

    authEnv.emitTabUpdated(
      702,
      { url: "https://seller.shopee.co.id/account/signin/otp?next=/portal/sale/order" },
      "https://seller.shopee.co.id/account/signin/otp?next=/portal/sale/order",
    );

    await swAuth.ready;
    await vi.waitFor(() => {
      const health = HealthStatusSchema.safeParse(authEnv.store.get(STORAGE_KEYS.healthStatus));
      expect(health.success && health.data.sessionState === "expired").toBe(true);
      expect(authEnv.createdNotifications).toHaveLength(1);
    });
    expect(authEnv.alarms.has("orders-refresh:702")).toBe(false);
    expect(authEnv.getBadge().text).toBe("!");
  });

  it("ignores non-Shopee URLs, static assets, query-param /account/signin false positives, and HTTP 200 login/auth-error responses", async () => {
    const env = createFakeChromeEnvironment({
      grantedOrigins: [
        "https://seller.shopee.co.id/*",
        "https://seller.shopee.sg/*",
        "https://api.telegram.org/*",
      ],
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({
          telegramEnabled: false,
          enabledRegions: ["seller.shopee.co.id", "seller.shopee.sg"],
        }),
        [STORAGE_KEYS.healthStatus]: {
          monitoringEnabled: true,
          ordersTabOpen: true,
          sessionState: "authenticated",
          lastCheckAtMs: BASE_NOW_MS - 5_000,
          lastRefreshDeferredByIdleGuard: false,
          telegram: {
            status: "unconfigured",
            lastAttemptAtMs: null,
            lastSuccessAtMs: null,
            lastErrorMessage: null,
          },
        },
      },
      initialTabs: [
        {
          id: 801,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: false,
        },
      ],
    });

    const sw = initServiceWorker(env.deps);
    handlesToDispose.push(sw);
    await sw.ready;
    expect(env.alarms.has("orders-refresh:801")).toBe(true);

    // Non-Shopee 401, third-party 401 on Shopee page, non-Shopee /account/signin, and ?from=/account/signin query param must NOT expire session.
    const nonExpiringPayloads = [
      {
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://example.com/api/private",
          status: 401,
          detectedAtMs: BASE_NOW_MS,
        },
      },
      {
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://thirdparty-analytics.example.com/collect",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 403,
          detectedAtMs: BASE_NOW_MS,
        },
      },
      {
        type: DOM_FALLBACK_RUNTIME_TYPE,
        payload: {
          url: "https://example.com/account/signin",
          pageUrl: "https://example.com/account/signin",
          detectedAtMs: BASE_NOW_MS,
        },
      },
      {
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?from=/account/signin",
          status: 200,
          detectedAtMs: BASE_NOW_MS,
          body: { code: 0, data: { order_list: [] } },
        },
      },
    ];

    for (const item of nonExpiringPayloads) {
      await env.dispatchRuntimeMessage(
        {
          source: BRIDGE_PROTOCOL_SOURCE,
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          ...item,
        },
        {
          tab: {
            id: 801,
            url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          },
        },
      );
    }

    expect(HealthStatusSchema.parse(env.store.get(STORAGE_KEYS.healthStatus)).sessionState).toBe(
      "authenticated",
    );
    expect(env.createdNotifications).toHaveLength(0);
    expect(env.alarms.has("orders-refresh:801")).toBe(true);

    // Unrelated tab update (e.g., https://google.com) must NOT reset or clear Orders refresh alarm.
    const initialAlarmTime = env.alarms.get("orders-refresh:801")?.scheduledTime;
    env.emitTabUpdated(
      999,
      { url: "https://google.com/search?q=shopee", status: "complete" },
      "https://google.com/search?q=shopee",
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(env.alarms.get("orders-refresh:801")?.scheduledTime).toBe(initialAlarmTime);

    // Cross-region Singapore /account/signin redirect expires session and pauses refresh.
    env.emitTabUpdated(
      802,
      { url: "https://seller.shopee.sg/account/signin/verify?next=/portal/sale/order" },
      "https://seller.shopee.sg/account/signin/verify?next=/portal/sale/order",
    );
    await vi.waitFor(() => {
      expect(HealthStatusSchema.parse(env.store.get(STORAGE_KEYS.healthStatus)).sessionState).toBe(
        "expired",
      );
    });
    expect(env.alarms.has("orders-refresh:801")).toBe(false);

    // Firing an orders-refresh alarm or non-signin Shopee tab update while expired must NOT reload or reschedule.
    env.emitAlarm("orders-refresh:801");
    env.emitTabUpdated(
      801,
      { status: "complete" },
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(env.reloadCalls).toHaveLength(0);
    expect(env.alarms.has("orders-refresh:801")).toBe(false);

    // Non-Shopee 200, static asset 200, /account/signin 200, and JSON error_auth 200 must NOT recover expired session.
    const nonRecoveringPayloads = [
      {
        url: "https://example.com/api/health",
        status: 200,
        body: { ok: true },
      },
      {
        url: "https://seller.shopee.co.id/static/app.bundle.js",
        pageUrl: "https://seller.shopee.co.id/portal/sale/order",
        status: 200,
        body: {},
      },
      {
        url: "https://seller.shopee.co.id/account/signin?next=/portal/sale/order",
        status: 200,
        body: "<html>Sign in</html>",
      },
      {
        url: "https://seller.shopee.co.id/api/v3/order/get_order_list",
        pageUrl: "https://seller.shopee.co.id/portal/sale/order",
        status: 200,
        body: { code: 401, error: "error_auth", message: "not login" },
      },
    ];

    for (const payload of nonRecoveringPayloads) {
      await env.dispatchRuntimeMessage(
        {
          source: BRIDGE_PROTOCOL_SOURCE,
          protocolVersion: BRIDGE_PROTOCOL_VERSION,
          type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
          payload: { ...payload, detectedAtMs: BASE_NOW_MS + 5_000 },
        },
        {
          tab: {
            id: 801,
            url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          },
        },
      );
    }

    expect(HealthStatusSchema.parse(env.store.get(STORAGE_KEYS.healthStatus)).sessionState).toBe(
      "expired",
    );
    expect(env.alarms.has("orders-refresh:801")).toBe(false);
    expect(env.getBadge().text).toBe("!");
  });

  it("[DEDUP-01] resets session Baseline Snapshot when monitoringEnabled toggles off then back on so paused arrivals seed silently without an alert flood", async () => {
    let now = BASE_NOW_MS;
    const env = createFakeChromeEnvironment({
      nowMs: () => now,
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({
          monitoringEnabled: true,
          telegramEnabled: true,
        }),
      },
      initialTabs: [
        {
          id: 901,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: false,
        },
      ],
    });

    const sw = initServiceWorker(env.deps);
    handlesToDispose.push(sw);
    await sw.ready;

    // 1. Initial batch seeds baseline silently.
    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 200,
          detectedAtMs: now,
          body: {
            code: 0,
            data: {
              order_list: [
                {
                  order_sn: "261127INIT001",
                  status: "to_ship",
                  source: "to_process",
                  is_paid: true,
                  shipping_service: "GoSend Instant",
                },
              ],
            },
          },
        },
      },
      {
        tab: {
          id: 901,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );
    expect(env.createdNotifications).toHaveLength(0);
    expect(env.fetchCalls).toHaveLength(0);

    // 2. Pause monitoring -> toggle monitoringEnabled to false.
    now += 5_000;
    await env.setStorageDirect({
      [STORAGE_KEYS.config]: makeConfig({
        monitoringEnabled: false,
        telegramEnabled: true,
      }),
    });
    await vi.waitFor(() => {
      const health = HealthStatusSchema.safeParse(env.store.get(STORAGE_KEYS.healthStatus));
      expect(health.success && health.data.monitoringEnabled === false).toBe(true);
    });

    // 3. Resume monitoring -> toggle monitoringEnabled back to true.
    now += 35_000;
    await env.setStorageDirect({
      [STORAGE_KEYS.config]: makeConfig({
        monitoringEnabled: true,
        telegramEnabled: true,
      }),
    });
    await vi.waitFor(() => {
      const health = HealthStatusSchema.safeParse(env.store.get(STORAGE_KEYS.healthStatus));
      expect(health.success && health.data.monitoringEnabled === true).toBe(true);
    });

    // 4. First observation after resume (orders that arrived while paused) must seed silently.
    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 200,
          detectedAtMs: now,
          body: {
            code: 0,
            data: {
              order_list: [
                {
                  order_sn: "261127INIT001",
                  status: "to_ship",
                  source: "to_process",
                  is_paid: true,
                  shipping_service: "GoSend Instant",
                },
                {
                  order_sn: "261127PAUSED01",
                  status: "to_ship",
                  source: "to_process",
                  is_paid: true,
                  shipping_service: "SPX Instant",
                },
              ],
            },
          },
        },
      },
      {
        tab: {
          id: 901,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );

    expect(env.createdNotifications).toHaveLength(0);
    expect(env.fetchCalls).toHaveLength(0);

    // 5. Subsequent new order after resume alerts normally.
    now += 40_000;
    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 200,
          detectedAtMs: now,
          body: {
            code: 0,
            data: {
              order_list: [
                {
                  order_sn: "261127PAUSED01",
                  status: "to_ship",
                  source: "to_process",
                  is_paid: true,
                  shipping_service: "SPX Instant",
                },
                {
                  order_sn: "261127AFTER01",
                  status: "to_ship",
                  source: "to_process",
                  is_paid: true,
                  shipping_service: "GrabExpress Instant",
                },
              ],
            },
          },
        },
      },
      {
        tab: {
          id: 901,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );

    expect(env.createdNotifications).toHaveLength(1);
    expect(env.fetchCalls).toHaveLength(1);
  });

  it("[SEC-01] rejects mismatched sender.id, unauthenticated bridge senders, and UI commands invoked from tab or non-extension origins", async () => {
    const env = createFakeChromeEnvironment({
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({ telegramEnabled: true }),
      },
      initialTabs: [
        {
          id: 951,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: false,
        },
      ],
    });

    const sw = initServiceWorker(env.deps);
    handlesToDispose.push(sw);
    await sw.ready;

    // 1. Mismatched sender.id is rejected on both UI and bridge commands.
    const badIdUi = await env.dispatchRuntimeMessage(
      { type: TEST_TELEGRAM_MESSAGE_TYPE },
      { id: "evil-extension-id", origin: "chrome-extension://test-id" },
    );
    expect(badIdUi.response).toMatchObject({ ok: false });

    const badIdBridge = await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order",
          status: 401,
          detectedAtMs: BASE_NOW_MS,
        },
      },
      {
        id: "evil-extension-id",
        tab: {
          id: 951,
          url: "https://seller.shopee.co.id/portal/sale/order",
        },
      },
    );
    expect(badIdBridge.response).toMatchObject({ ok: false });

    // 2. Bridge commands without sender.tab or from non-Shopee tab URLs are rejected.
    const noTabBridge = await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order",
          status: 401,
          detectedAtMs: BASE_NOW_MS,
        },
      },
      {},
    );
    expect(noTabBridge.response).toMatchObject({ ok: false });

    const evilTabBridge = await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order",
          status: 401,
          detectedAtMs: BASE_NOW_MS,
        },
      },
      {
        id: "test-id",
        tab: { id: 999, url: "https://evil.example/phish" },
      },
    );
    expect(evilTabBridge.response).toMatchObject({ ok: false });

    // 3. Privileged UI commands sent from any sender.tab (even a Seller Center tab) or non-extension url/origin are rejected.
    const privilegedCommands = [
      { type: GET_HEALTH_STATUS_MESSAGE_TYPE },
      { type: TEST_DESKTOP_AUDIO_MESSAGE_TYPE },
      { type: PREVIEW_AUDIO_MESSAGE_TYPE, cue: "instant-order" as const },
      { type: TEST_TELEGRAM_MESSAGE_TYPE },
      { type: RECONCILE_PERMISSIONS_MESSAGE_TYPE },
    ];

    for (const cmd of privilegedCommands) {
      const fromTabRes = await env.dispatchRuntimeMessage(cmd, {
        id: "test-id",
        tab: {
          id: 951,
          url: "https://seller.shopee.co.id/portal/sale/order",
        },
      });
      expect(fromTabRes.response).toMatchObject({ ok: false });

      const fromEvilUrlRes = await env.dispatchRuntimeMessage(cmd, {
        id: "test-id",
        url: "chrome-extension://test-id-spoof/popup.html",
      });
      expect(fromEvilUrlRes.response).toMatchObject({ ok: false });

      const fromEvilOriginRes = await env.dispatchRuntimeMessage(cmd, {
        id: "test-id",
        origin: "https://seller.shopee.co.id",
      });
      expect(fromEvilOriginRes.response).toMatchObject({ ok: false });
    }

    // Legitimate extension UI origin/URL succeeds (Popup without tab AND Options opened in an extension tab).
    const validUiRes = await env.dispatchRuntimeMessage(
      { type: GET_HEALTH_STATUS_MESSAGE_TYPE },
      {
        id: "test-id",
        url: "chrome-extension://test-id/src/ui/popup/popup.html",
        origin: "chrome-extension://test-id",
      },
    );
    expect(validUiRes.response).toMatchObject({ ok: true });

    const validOptionsTabRes = await env.dispatchRuntimeMessage(
      { type: GET_HEALTH_STATUS_MESSAGE_TYPE },
      {
        id: "test-id",
        tab: {
          id: 123,
          url: "chrome-extension://test-id/src/ui/options/options.html",
        },
        url: "chrome-extension://test-id/src/ui/options/options.html",
        origin: "chrome-extension://test-id",
      },
    );
    expect(validOptionsTabRes.response).toMatchObject({ ok: true });

    const tabWithoutUrlRes = await env.dispatchRuntimeMessage(
      { type: TEST_TELEGRAM_MESSAGE_TYPE },
      {
        id: "test-id",
        tab: { id: 952 },
        url: "chrome-extension://test-id/src/ui/options/options.html",
      },
    );
    expect(tabWithoutUrlRes.response).toMatchObject({ ok: false });

    expect(env.fetchCalls).toHaveLength(0);
    expect(env.createdNotifications).toHaveLength(0);
    expect(env.offscreenCommands).toHaveLength(0);
    expect(HealthStatusSchema.parse(env.store.get(STORAGE_KEYS.healthStatus)).sessionState).not.toBe(
      "expired",
    );
  });

  it("[SEC-02] rejects cross-region spoofed regionId/pageUrl/url payloads from compromised MAIN world and forces senderRegion into eventPipeline", async () => {
    const env = createFakeChromeEnvironment({
      grantedOrigins: [
        "https://seller.shopee.co.id/*",
        "https://seller.shopee.sg/*",
        "https://api.telegram.org/*",
      ],
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({
          telegramEnabled: true,
          enabledRegions: ["seller.shopee.co.id", "seller.shopee.sg"],
        }),
        [`${STORAGE_KEYS.dedupState}:seller.shopee.sg`]: {
          ordersBaselineSeeded: true,
          seenOrders: [],
        },
        [STORAGE_KEYS.healthStatus]: {
          monitoringEnabled: true,
          ordersTabOpen: true,
          sessionState: "authenticated",
          lastCheckAtMs: BASE_NOW_MS - 5_000,
          lastRefreshDeferredByIdleGuard: false,
          telegram: {
            status: "idle",
            lastAttemptAtMs: null,
            lastSuccessAtMs: null,
            lastErrorMessage: null,
          },
        },
      },
      initialTabs: [
        {
          id: 961,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: false,
        },
      ],
    });

    const sw = initServiceWorker(env.deps);
    handlesToDispose.push(sw);
    await sw.ready;

    const idTabSender: RuntimeMessageSenderInfo = {
      id: "test-id",
      url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
      origin: "https://seller.shopee.co.id",
      tab: {
        id: 961,
        url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
      },
    };

    // 1. Spoofed 401 claiming Singapore regionId / pageUrl from an Indonesia tab must be rejected.
    const spoofed401 = await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.sg/api/v3/order/get_order_list",
          requestUrl: "https://seller.shopee.sg/api/v3/order/get_order_list",
          pageUrl: "https://seller.shopee.sg/portal/sale/order",
          regionId: "seller.shopee.sg",
          status: 401,
          detectedAtMs: BASE_NOW_MS,
        },
      },
      idTabSender,
    );
    expect(spoofed401.response).toMatchObject({ ok: false });

    // 2. Spoofed order injection claiming Singapore regionId on relative URL must be rejected.
    const spoofedOrder = await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "/api/v3/order/get_order_list",
          regionId: "seller.shopee.sg",
          status: 200,
          detectedAtMs: BASE_NOW_MS,
          body: {
            code: 0,
            data: {
              order_list: [
                {
                  order_sn: "261127SPOOF01",
                  status: "to_ship",
                  source: "to_process",
                  is_paid: true,
                  shipping_service: "GoSend Instant",
                },
              ],
            },
          },
        },
      },
      idTabSender,
    );
    expect(spoofedOrder.response).toMatchObject({ ok: false });
    expect(env.createdNotifications).toHaveLength(0);
    expect(env.fetchCalls).toHaveLength(0);
    expect(HealthStatusSchema.parse(env.store.get(STORAGE_KEYS.healthStatus)).sessionState).toBe(
      "authenticated",
    );

    // 3. Even when an absolute third-party URL is present without regionId, senderRegion ("seller.shopee.co.id") is forced into eventPipeline (never falling back to untrusted payload fields).
    const thirdPartyRes = await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://thirdparty.example/collect",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order",
          status: 200,
          detectedAtMs: BASE_NOW_MS,
          body: { code: 0 },
        },
      },
      idTabSender,
    );
    expect(thirdPartyRes.response).toMatchObject({
      ok: true,
      result: {
        outcome: "ignored",
        regionId: "seller.shopee.co.id",
      },
    });
  });

  it("plays 'same-day-order' audio previews using explicit settings or Same Day config defaults", async () => {
    const env = createFakeChromeEnvironment({
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({
          instantOrderVolume: 90,
          instantOrderRepeats: 3,
          sameDayOrderVolume: 45,
          sameDayOrderRepeats: 1,
        }),
      },
    });

    const sw = initServiceWorker(env.deps);
    handlesToDispose.push(sw);
    await sw.ready;

    // 1. Omitting volumePercent/repeatCount for same-day-order falls back to Same Day config fields.
    const defaultPreviewRes = await env.dispatchRuntimeMessage({
      type: PREVIEW_AUDIO_MESSAGE_TYPE,
      cue: "same-day-order",
    });
    expect(defaultPreviewRes.handled).toBe(true);
    expect(defaultPreviewRes.response).toMatchObject({ ok: true });

    // 2. Explicit volumePercent/repeatCount override defaults for same-day-order.
    const explicitPreviewRes = await env.dispatchRuntimeMessage({
      type: PREVIEW_AUDIO_MESSAGE_TYPE,
      cue: "same-day-order",
      volumePercent: 70,
      repeatCount: 2,
    });
    expect(explicitPreviewRes.handled).toBe(true);
    expect(explicitPreviewRes.response).toMatchObject({ ok: true });

    expect(env.offscreenCommands).toEqual([
      {
        type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
        cue: "same-day-order",
        volume: 0.45,
        repeatCount: 1,
      },
      {
        type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
        cue: "same-day-order",
        volume: 0.7,
        repeatCount: 2,
      },
    ]);
  });

  it("[HYB-04][HYB-05] arms schedule-boundary wakeup alarm outside active window and reloads + dispatches Same Day Order alerts on wakeup", async () => {
    let now = localTimeMs(2026, 11, 27, 13, 0);
    const env = createFakeChromeEnvironment({
      nowMs: () => now,
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({
          instantOrderEnabled: false,
          sameDayEnabled: true,
          sameDayScheduleEnabled: true,
          sameDayScheduleDays: [0, 1, 2, 3, 4, 5, 6],
          sameDayStartTime: "13:30",
          sameDayEndTime: "14:00",
          sameDayOrderVolume: 75,
          sameDayOrderRepeats: 1,
          telegramEnabled: true,
        }),
        [STORAGE_KEYS.healthStatus]: {
          monitoringEnabled: true,
          ordersTabOpen: true,
          sessionState: "authenticated",
          lastCheckAtMs: localTimeMs(2026, 11, 27, 12, 59),
          lastRefreshDeferredByIdleGuard: false,
          telegram: {
            status: "idle",
            lastAttemptAtMs: null,
            lastSuccessAtMs: null,
            lastErrorMessage: null,
          },
        },
      },
      initialTabs: [
        {
          id: 981,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: true,
        },
      ],
    });

    const sw = initServiceWorker(env.deps);
    handlesToDispose.push(sw);
    await sw.ready;

    // Outside Same Day window at 13:00 -> no refresh alarm, boundary wakeup set for 13:30.
    expect(env.alarms.has("orders-refresh:981")).toBe(false);
    expect(env.alarms.get(SCHEDULE_BOUNDARY_ALARM_NAME)?.scheduledTime).toBe(
      localTimeMs(2026, 11, 27, 13, 30),
    );

    // Advance to 13:30 and fire boundary wakeup alarm.
    now = localTimeMs(2026, 11, 27, 13, 30);
    env.emitAlarm(SCHEDULE_BOUNDARY_ALARM_NAME);
    await vi.waitFor(() => {
      expect(env.reloadCalls).toEqual([981]);
    });
    expect(env.alarms.has("orders-refresh:981")).toBe(true);

    // Reloaded Orders tab intercepts an unprocessed Same Day order -> alerts across Desktop, Audio, Telegram.
    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 200,
          detectedAtMs: now,
          body: {
            code: 0,
            data: {
              order_list: [
                {
                  order_sn: "261127WAKEUP1",
                  status: "to_ship",
                  source: "to_process",
                  is_paid: true,
                  shipping_service: "SPX Same Day",
                  pickup_sla: "Atur pickup sebelum 15:00",
                },
              ],
            },
          },
        },
      },
      {
        tab: {
          id: 981,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );

    expect(env.createdNotifications).toHaveLength(1);
    expect(env.createdNotifications[0]?.title).toContain("ORDER SAME DAY");
    expect(env.offscreenCommands).toEqual([
      {
        type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
        cue: "same-day-order",
        volume: 0.75,
        repeatCount: 1,
      },
    ]);
    expect(env.fetchCalls).toHaveLength(1);
    expect(env.fetchCalls[0]?.bodyText).toContain("ORDER SAME DAY");
    expect(env.fetchCalls[0]?.bodyText).toContain("261127WAKEUP1");
  });

  it("focuses only Orders Monitored Tabs (ignoring ?type=completed tabs) on notification click and rejects protocol-relative cross-region bridge spoofs", async () => {
    const env = createFakeChromeEnvironment({
      grantedOrigins: [
        "https://seller.shopee.co.id/*",
        "https://seller.shopee.sg/*",
        "https://api.telegram.org/*",
      ],
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({
          enabledRegions: ["seller.shopee.co.id", "seller.shopee.sg"],
          telegramEnabled: false,
        }),
      },
      initialTabs: [
        {
          id: 991,
          url: "https://seller.shopee.co.id/portal/sale/order?type=completed",
          windowId: 1,
          active: true,
          autoDiscardable: false,
        },
      ],
    });

    const sw = initServiceWorker(env.deps);
    handlesToDispose.push(sw);
    await sw.ready;

    // Clicking Test Desktop notification while only a ?type=completed tab is open must open the default toship Orders URL instead of focusing ?type=completed.
    await env.dispatchRuntimeMessage({ type: TEST_DESKTOP_AUDIO_MESSAGE_TYPE });
    expect(env.createdNotifications).toHaveLength(1);
    const notifId = env.createdNotifications[0]!.id;
    env.emitNotificationClick(notifId);

    await vi.waitFor(() => {
      expect(env.clearedNotifications).toContain(notifId);
    });
    expect(env.tabUpdateCalls.some((call) => call.tabId === 991 && call.props.active)).toBe(false);
    expect(env.createdTabUrls).toEqual([
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    ]);

    // Protocol-relative cross-region spoof (//seller.shopee.sg/...) from an Indonesia tab must be rejected.
    const protoRelativeSpoof = await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "//seller.shopee.sg/api/v3/order/get_order_list",
          pageUrl: "//seller.shopee.sg/portal/sale/order",
          status: 401,
          detectedAtMs: BASE_NOW_MS,
        },
      },
      {
        id: "test-id",
        url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        origin: "https://seller.shopee.co.id",
        tab: {
          id: 992,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );
    expect(protoRelativeSpoof.response).toMatchObject({ ok: false });
  });

  it("re-arms schedule-boundary alarm and tierSchedules immediately when config changes via storage.onChanged", async () => {
    const now = localTimeMs(2026, 11, 27, 13, 0);
    const env = createFakeChromeEnvironment({
      nowMs: () => now,
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({
          instantOrderEnabled: false,
          sameDayEnabled: true,
          sameDayScheduleEnabled: true,
          sameDayScheduleDays: [0, 1, 2, 3, 4, 5, 6],
          sameDayStartTime: "13:30",
          sameDayEndTime: "14:00",
        }),
      },
      initialTabs: [
        {
          id: 995,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: false,
        },
      ],
    });

    const sw = initServiceWorker(env.deps);
    handlesToDispose.push(sw);
    await sw.ready;

    expect(env.alarms.get(SCHEDULE_BOUNDARY_ALARM_NAME)?.scheduledTime).toBe(
      localTimeMs(2026, 11, 27, 13, 30),
    );

    // Update Same Day Window start time to 13:45 via storage -> boundary alarm and healthStatus.tierSchedules update immediately.
    await env.setStorageDirect({
      [STORAGE_KEYS.config]: makeConfig({
        instantOrderEnabled: false,
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
        sameDayScheduleDays: [0, 1, 2, 3, 4, 5, 6],
        sameDayStartTime: "13:45",
        sameDayEndTime: "14:15",
      }),
    });

    await vi.waitFor(() => {
      expect(env.alarms.get(SCHEDULE_BOUNDARY_ALARM_NAME)?.scheduledTime).toBe(
        localTimeMs(2026, 11, 27, 13, 45),
      );
    });

    const health = HealthStatusSchema.parse(env.store.get(STORAGE_KEYS.healthStatus));
    expect(health.tierSchedules.sameDay.startTime).toBe("13:45");
    expect(health.tierSchedules.sameDay.active).toBe(false);
  });

  it("[HYB-04] keeps Orders refresh alarm active 24/7 and dispatches Same Day alerts outside 13:30-14:00 when sameDayScheduleEnabled is false", async () => {
    const now = localTimeMs(2026, 11, 27, 9, 15);
    const env = createFakeChromeEnvironment({
      nowMs: () => now,
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({
          instantOrderEnabled: false,
          sameDayEnabled: true,
          sameDayScheduleEnabled: false,
          sameDayStartTime: "13:30",
          sameDayEndTime: "14:00",
          telegramEnabled: false,
        }),
      },
      initialTabs: [
        {
          id: 996,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: true,
        },
      ],
    });

    const sw = initServiceWorker(env.deps);
    handlesToDispose.push(sw);
    await sw.ready;

    expect(env.alarms.has("orders-refresh:996")).toBe(true);
    expect(env.alarms.has(SCHEDULE_BOUNDARY_ALARM_NAME)).toBe(false);

    const health = HealthStatusSchema.parse(env.store.get(STORAGE_KEYS.healthStatus));
    expect(health.tierSchedules.instant.mode).toBe("disabled");
    expect(health.tierSchedules.sameDay.mode).toBe("always-on");
    expect(health.tierSchedules.sameDay.active).toBe(true);

    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 200,
          detectedAtMs: now,
          body: {
            code: 0,
            data: {
              order_list: [
                {
                  order_sn: "261127SW247SD",
                  status: "to_ship",
                  source: "to_process",
                  is_paid: true,
                  shipping_service: "GoSend Same Day",
                },
              ],
            },
          },
        },
      },
      {
        tab: {
          id: 996,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );

    expect(env.createdNotifications).toHaveLength(1);
    expect(env.createdNotifications[0]?.title).toContain("ORDER SAME DAY");
  });

  it("[SESS-01][SESS-03][EDGE-SESS-02] delivers one-time Session Expired Alert to WhatsApp Group (alone and with Telegram) and suppresses duplicates across SW restarts until recovery", async () => {
    let now = BASE_NOW_MS;
    const env = createFakeChromeEnvironment({
      nowMs: () => now,
      grantedOrigins: [
        "https://seller.shopee.co.id/*",
        "https://api.telegram.org/*",
        VALID_WA_ORIGIN_PATTERN,
      ],
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({
          telegramEnabled: false,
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
          lastCheckAtMs: BASE_NOW_MS - 10_000,
          lastRefreshDeferredByIdleGuard: false,
          telegram: {
            status: "unconfigured",
            lastAttemptAtMs: null,
            lastSuccessAtMs: null,
            lastErrorMessage: null,
          },
        },
      },
      initialTabs: [
        {
          id: 1001,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: true,
        },
      ],
    });

    const sw1 = initServiceWorker(env.deps);
    await sw1.ready;

    // 1. Auth loss (401) in WhatsApp-only mode fires Desktop + WhatsApp Group Session Expired Alert.
    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 401,
          detectedAtMs: now,
        },
      },
      {
        tab: {
          id: 1001,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );

    expect(env.getBadge().text).toBe("!");
    expect(env.alarms.has("orders-refresh:1001")).toBe(false);
    expect(env.createdNotifications).toHaveLength(1);
    expect(env.fetchCalls).toHaveLength(1);
    expect(env.fetchCalls[0]?.url).toBe(`${VALID_WA_GATEWAY_URL}/send/message`);
    expect(env.fetchCalls[0]?.authorizationHeader).toBe(
      `Basic ${Buffer.from(`${VALID_WA_USERNAME}:${VALID_WA_PASSWORD}`).toString("base64")}`,
    );
    const waPayload = z
      .object({ phone: z.string(), message: z.string() })
      .parse(JSON.parse(env.fetchCalls[0]!.bodyText));
    expect(waPayload.phone).toBe(VALID_WA_TARGET_PHONE);
    expect(waPayload.message).toContain("⚠️ SESI SHOPEE SELLER BERAKHIR");
    expect(waPayload.message).toContain("Indonesia (seller.shopee.co.id)");
    expect(waPayload.message).toContain("Pemantauan dan auto-refresh dijeda sementara.");
    expect(waPayload.message).toContain("https://seller.shopee.co.id/portal/sale/order");

    // 2. Restart SW and emit repeated 403 + /account/signin redirect -> zero duplicate alerts.
    sw1.dispose();
    now += 10_000;
    const sw2 = initServiceWorker(env.deps);
    handlesToDispose.push(sw2);
    await sw2.ready;

    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 403,
          detectedAtMs: now,
        },
      },
      {
        tab: {
          id: 1001,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );
    env.emitTabUpdated(
      1001,
      { url: "https://seller.shopee.co.id/account/signin" },
      "https://seller.shopee.co.id/account/signin",
    );
    await vi.waitFor(() => {
      expect(env.alarms.has("orders-refresh:1001")).toBe(false);
    });

    expect(env.createdNotifications).toHaveLength(1);
    expect(env.fetchCalls).toHaveLength(1);

    // 3. Recover via authenticated HTTP 200 and enable both Telegram + WhatsApp -> next expiry sends both in parallel.
    await env.setStorageDirect({
      [STORAGE_KEYS.config]: makeConfig({
        telegramEnabled: true,
        whatsappEnabled: true,
        whatsappGatewayUrl: VALID_WA_GATEWAY_URL,
        whatsappUsername: VALID_WA_USERNAME,
        whatsappPassword: VALID_WA_PASSWORD,
        whatsappTargetPhone: VALID_WA_TARGET_PHONE,
      }),
    });
    now += 10_000;
    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/shop/get_info",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 200,
          detectedAtMs: now,
          body: { code: 0, data: { shop_id: 1 } },
        },
      },
      {
        tab: {
          id: 1001,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );
    expect(HealthStatusSchema.parse(env.store.get(STORAGE_KEYS.healthStatus)).sessionState).toBe(
      "authenticated",
    );

    now += 10_000;
    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 401,
          detectedAtMs: now,
        },
      },
      {
        tab: {
          id: 1001,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );

    expect(env.createdNotifications).toHaveLength(2);
    expect(env.fetchCalls).toHaveLength(3);
    const recentUrls = env.fetchCalls.slice(1).map((call) => call.url);
    expect(recentUrls.some((url) => url.includes("api.telegram.org"))).toBe(true);
    expect(recentUrls.some((url) => url === `${VALID_WA_GATEWAY_URL}/send/message`)).toBe(true);
  });

  it("[ERR-SESS-02] preserves ! badge, Orders auto-refresh pause, Health Status warning, Desktop Alert, and Telegram DM when WhatsApp Gateway lacks permission or is unreachable", async () => {
    // 1. Missing WhatsApp Gateway host permission during Session Expired Alert
    const noPermEnv = createFakeChromeEnvironment({
      grantedOrigins: [
        "https://seller.shopee.co.id/*",
        "https://api.telegram.org/*",
      ],
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({
          telegramEnabled: true,
          whatsappEnabled: true,
          whatsappGatewayUrl: VALID_WA_GATEWAY_URL,
          whatsappUsername: VALID_WA_USERNAME,
          whatsappPassword: VALID_WA_PASSWORD,
          whatsappTargetPhone: VALID_WA_TARGET_PHONE,
        }),
      },
      initialTabs: [
        {
          id: 1002,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: false,
        },
      ],
    });

    const noPermSw = initServiceWorker(noPermEnv.deps);
    handlesToDispose.push(noPermSw);
    await noPermSw.ready;

    await noPermEnv.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 401,
          detectedAtMs: BASE_NOW_MS,
        },
      },
      {
        tab: {
          id: 1002,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );

    expect(noPermEnv.getBadge().text).toBe("!");
    expect(noPermEnv.alarms.has("orders-refresh:1002")).toBe(false);
    expect(noPermEnv.createdNotifications).toHaveLength(1);
    expect(noPermEnv.createdNotifications[0]?.id).toContain(":session-expired:");
    expect(noPermEnv.fetchCalls).toHaveLength(1);
    expect(noPermEnv.fetchCalls[0]?.url).toContain("api.telegram.org");

    const noPermHealth = HealthStatusSchema.parse(noPermEnv.store.get(STORAGE_KEYS.healthStatus));
    expect(noPermHealth.sessionState).toBe("expired");
    expect(noPermHealth.whatsapp.status).toBe("error");
    expect(noPermHealth.telegram.status).toBe("healthy");

    const noPermLogs = await loadDiagnosticLog({
      get: async (k) => (await noPermEnv.deps.storageLocal!.get(k))[k],
      set: async (k, v) => noPermEnv.deps.storageLocal!.set({ [k]: v }),
      remove: async (k) => noPermEnv.deps.storageLocal!.remove(k),
    });
    const noPermWaLogs = noPermLogs.filter((entry) => entry.category === "whatsapp");
    expect(noPermWaLogs.length).toBeGreaterThanOrEqual(1);
    for (const entry of noPermWaLogs) {
      expect(entry.message).not.toContain(VALID_BOT_TOKEN);
      expect(entry.message).not.toContain(VALID_WA_PASSWORD);
    }

    // 2. Unreachable WhatsApp Gateway (network error) while Telegram succeeds
    const netErrEnv = createFakeChromeEnvironment({
      grantedOrigins: [
        "https://seller.shopee.co.id/*",
        "https://api.telegram.org/*",
        VALID_WA_ORIGIN_PATTERN,
      ],
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({
          telegramEnabled: true,
          whatsappEnabled: true,
          whatsappGatewayUrl: VALID_WA_GATEWAY_URL,
          whatsappUsername: VALID_WA_USERNAME,
          whatsappPassword: VALID_WA_PASSWORD,
          whatsappTargetPhone: VALID_WA_TARGET_PHONE,
        }),
      },
      initialTabs: [
        {
          id: 1003,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: false,
        },
      ],
      fetchImpl: async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(VALID_WA_GATEWAY_URL)) {
          throw new TypeError(`Failed to fetch ${VALID_WA_GATEWAY_URL}/send/message`);
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    const netErrSw = initServiceWorker(netErrEnv.deps);
    handlesToDispose.push(netErrSw);
    await netErrSw.ready;

    await netErrEnv.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 403,
          detectedAtMs: BASE_NOW_MS,
        },
      },
      {
        tab: {
          id: 1003,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );

    expect(netErrEnv.getBadge().text).toBe("!");
    expect(netErrEnv.alarms.has("orders-refresh:1003")).toBe(false);
    expect(netErrEnv.createdNotifications).toHaveLength(1);
    const netErrHealth = HealthStatusSchema.parse(netErrEnv.store.get(STORAGE_KEYS.healthStatus));
    expect(netErrHealth.sessionState).toBe("expired");
    expect(netErrHealth.telegram.status).toBe("healthy");
    expect(netErrHealth.whatsapp.status).toBe("retrying");

    const netErrLogs = await loadDiagnosticLog({
      get: async (k) => (await netErrEnv.deps.storageLocal!.get(k))[k],
      set: async (k, v) => netErrEnv.deps.storageLocal!.set({ [k]: v }),
      remove: async (k) => netErrEnv.deps.storageLocal!.remove(k),
    });
    const netErrWaLogs = netErrLogs.filter((entry) => entry.category === "whatsapp");
    expect(netErrWaLogs.length).toBeGreaterThanOrEqual(1);
    for (const entry of netErrWaLogs) {
      expect(entry.message).not.toContain(VALID_BOT_TOKEN);
      expect(entry.message).not.toContain(VALID_WA_PASSWORD);
    }
  });

  it("[WA-01] exposes whatsappDispatcher, routes whatsapp-retry alarms in onAlarm, handles authorized TEST_WHATSAPP_MESSAGE_TYPE, and rejects unauthorized senders", async () => {
    let waAttempts = 0;
    const env = createFakeChromeEnvironment({
      grantedOrigins: [
        "https://seller.shopee.co.id/*",
        "https://api.telegram.org/*",
        VALID_WA_ORIGIN_PATTERN,
      ],
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({
          telegramEnabled: false,
          whatsappEnabled: true,
          whatsappGatewayUrl: VALID_WA_GATEWAY_URL,
          whatsappUsername: VALID_WA_USERNAME,
          whatsappPassword: VALID_WA_PASSWORD,
          whatsappTargetPhone: VALID_WA_TARGET_PHONE,
        }),
      },
      initialTabs: [
        {
          id: 1004,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: false,
        },
      ],
      fetchImpl: async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const bodyText = typeof init?.body === "string" ? init.body : "";
        const headers = new Headers(init?.headers);
        env.fetchCalls.push({
          url,
          bodyText,
          authorizationHeader: headers.get("Authorization"),
        });
        if (url.startsWith(VALID_WA_GATEWAY_URL)) {
          waAttempts += 1;
          if (waAttempts === 2) {
            return new Response("Gateway busy", { status: 503 });
          }
          return new Response(
            JSON.stringify({ code: "SUCCESS", results: { message_id: `wa-${waAttempts}` } }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    const sw = initServiceWorker(env.deps);
    handlesToDispose.push(sw);
    await sw.ready;

    expect(sw.whatsappDispatcher).toBeDefined();

    // 1. Authorized UI command TEST_WHATSAPP_MESSAGE_TYPE succeeds and returns TestWhatsAppResponse payload.
    const testWaRes = await env.dispatchRuntimeMessage(
      { type: TEST_WHATSAPP_MESSAGE_TYPE },
      {
        id: "test-id",
        url: "chrome-extension://test-id/src/ui/options/options.html",
        origin: "chrome-extension://test-id",
      },
    );
    expect(testWaRes.handled).toBe(true);
    const parsedTestWa = TestWhatsAppResponseSchema.parse(testWaRes.response);
    expect(parsedTestWa.ok).toBe(true);
    expect(parsedTestWa.result?.outcome).toBe("sent");
    expect(waAttempts).toBe(1);

    // 2. Unauthorized senders (external extension ID, content script tab, evil origin) are rejected with zero fetch calls.
    const badIdRes = await env.dispatchRuntimeMessage(
      { type: TEST_WHATSAPP_MESSAGE_TYPE },
      { id: "evil-extension-id", origin: "chrome-extension://test-id" },
    );
    expect(badIdRes.response).toMatchObject({ ok: false });

    const fromTabRes = await env.dispatchRuntimeMessage(
      { type: TEST_WHATSAPP_MESSAGE_TYPE },
      {
        id: "test-id",
        tab: { id: 1004, url: "https://seller.shopee.co.id/portal/sale/order" },
      },
    );
    expect(fromTabRes.response).toMatchObject({ ok: false });

    const evilOriginRes = await env.dispatchRuntimeMessage(
      { type: TEST_WHATSAPP_MESSAGE_TYPE },
      { id: "test-id", origin: "https://seller.shopee.co.id" },
    );
    expect(evilOriginRes.response).toMatchObject({ ok: false });
    expect(waAttempts).toBe(1);

    // 3. Trigger Session Expired Alert -> attempt 2 hits HTTP 503 and schedules whatsapp-retry:* alarm.
    await env.dispatchRuntimeMessage(
      {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 401,
          detectedAtMs: BASE_NOW_MS,
        },
      },
      {
        tab: {
          id: 1004,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        },
      },
    );

    const retryAlarm = Array.from(env.alarms.keys()).find((name) =>
      name.startsWith(WHATSAPP_RETRY_ALARM_PREFIX),
    );
    expect(retryAlarm).toBeDefined();
    expect(waAttempts).toBe(2);

    // 4. Firing whatsapp-retry:* alarm routes to whatsappDispatcher.handleAlarm and marks WhatsApp healthy.
    env.emitAlarm(retryAlarm!);
    await vi.waitFor(() => {
      const health = HealthStatusSchema.safeParse(env.store.get(STORAGE_KEYS.healthStatus));
      expect(health.success && health.data.whatsapp.status === "healthy").toBe(true);
    });
    expect(waAttempts).toBe(3);

    // 5. Missing config on TEST_WHATSAPP_MESSAGE_TYPE returns TestWhatsAppResponse-compatible failure payload.
    await env.setStorageDirect({
      [STORAGE_KEYS.config]: makeConfig({
        telegramEnabled: false,
        whatsappEnabled: false,
        whatsappGatewayUrl: "",
        whatsappUsername: "",
        whatsappPassword: "",
        whatsappTargetPhone: "",
      }),
    });
    const skippedWaRes = await env.dispatchRuntimeMessage(
      { type: TEST_WHATSAPP_MESSAGE_TYPE },
      {
        id: "test-id",
        url: "chrome-extension://test-id/src/ui/options/options.html",
        origin: "chrome-extension://test-id",
      },
    );
    const parsedSkippedWa = TestWhatsAppResponseSchema.parse(skippedWaRes.response);
    expect(parsedSkippedWa.ok).toBe(false);
    expect(parsedSkippedWa.result?.outcome).toBe("skipped");
    expect(parsedSkippedWa.result?.reason).toBe("missing-credentials");

    // 6. Malformed/incomplete sender fields (tab missing url, non-extension url, trailing-slash origin) are rejected cleanly.
    const tabMissingUrlRes = await env.dispatchRuntimeMessage(
      { type: TEST_WHATSAPP_MESSAGE_TYPE },
      { id: "test-id", tab: { id: 1004 } },
    );
    expect(tabMissingUrlRes.response).toMatchObject({ ok: false });

    const nonExtUrlRes = await env.dispatchRuntimeMessage(
      { type: TEST_WHATSAPP_MESSAGE_TYPE },
      { id: "test-id", url: "https://seller.shopee.co.id/portal/sale/order" },
    );
    expect(nonExtUrlRes.response).toMatchObject({ ok: false });

    const trailingSlashOriginRes = await env.dispatchRuntimeMessage(
      { type: TEST_WHATSAPP_MESSAGE_TYPE },
      { id: "test-id", origin: "chrome-extension://test-id/" },
    );
    expect(trailingSlashOriginRes.response).toMatchObject({ ok: false });

    // 7. TEST_WHATSAPP_MESSAGE_TYPE on HTTP 401 and 503 returns TestWhatsAppResponse with secrets redacted and zero retries.
    const basicToken = Buffer.from(`${VALID_WA_USERNAME}:${VALID_WA_PASSWORD}`).toString("base64");
    const errEnv = createFakeChromeEnvironment({
      grantedOrigins: [
        "https://seller.shopee.co.id/*",
        VALID_WA_ORIGIN_PATTERN,
      ],
      initialStorage: {
        [STORAGE_KEYS.config]: makeConfig({
          telegramEnabled: false,
          whatsappEnabled: false,
          whatsappGatewayUrl: VALID_WA_GATEWAY_URL,
          whatsappUsername: VALID_WA_USERNAME,
          whatsappPassword: VALID_WA_PASSWORD,
          whatsappTargetPhone: VALID_WA_TARGET_PHONE,
        }),
      },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: `Auth failed Authorization: Basic ${basicToken} password=${VALID_WA_PASSWORD}`,
          }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        ),
    });
    const errSw = initServiceWorker(errEnv.deps);
    handlesToDispose.push(errSw);
    await errSw.ready;

    const failedTestRes = await errSw.handleRuntimeMessage(
      { type: TEST_WHATSAPP_MESSAGE_TYPE },
      {
        id: "test-id",
        url: "chrome-extension://test-id/src/ui/options/options.html",
        origin: "chrome-extension://test-id",
      },
    );
    const parsedFailedTest = TestWhatsAppResponseSchema.parse(failedTestRes);
    expect(parsedFailedTest.ok).toBe(false);
    expect(parsedFailedTest.result?.outcome).toBe("failed-permanent");
    expect(parsedFailedTest.error).toContain("401");
    expect(parsedFailedTest.error).not.toContain(VALID_WA_PASSWORD);
    expect(parsedFailedTest.error).not.toContain(basicToken);
    expect(errEnv.alarms.size).toBe(0);

    // 8. Thrown storage failure during TEST_WHATSAPP_MESSAGE_TYPE resolves cleanly to secret-redacted TestWhatsAppResponse.
    const brokenStorageSw = initServiceWorker({
      ...errEnv.deps,
      storageLocal: {
        async get() {
          throw new Error(`Storage read error https://admin:${VALID_WA_PASSWORD}@gateway.example/api`);
        },
        async set() {},
        async remove() {},
      },
    });
    handlesToDispose.push(brokenStorageSw);
    await brokenStorageSw.ready;

    const thrownTestRes = await brokenStorageSw.handleRuntimeMessage(
      { type: TEST_WHATSAPP_MESSAGE_TYPE },
      {
        id: "test-id",
        url: "chrome-extension://test-id/src/ui/options/options.html",
        origin: "chrome-extension://test-id",
      },
    );
    const parsedThrownTest = TestWhatsAppResponseSchema.parse(thrownTestRes);
    expect(parsedThrownTest.ok).toBe(false);
    expect(parsedThrownTest.error).toContain("Storage read error");
    expect(parsedThrownTest.error).not.toContain(VALID_WA_PASSWORD);
  });
});
