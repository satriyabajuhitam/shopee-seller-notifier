import { describe, expect, it } from "vitest";
import {
  createAlarmsAdapter,
  type AlarmCreateInfo,
  type AlarmInfo,
  type ChromeAlarmsApi,
} from "../src/adapters/chrome-alarms.js";
import { createChromeLocalStorageAdapter } from "../src/adapters/chrome-storage.js";
import {
  createChromeActionBadgeAdapter,
  createChromeTabsAdapter,
  type ChromeActionApi,
  type ChromeTabsApi,
  type ChromeWindowsApi,
  type TrackedTabInfo,
  type TrackedWindowInfo,
} from "../src/adapters/chrome-tabs.js";
import { createTabRefreshCoordinator } from "../src/background/tab-refresh-coordinator.js";
import {
  collectDomFallbackSnapshot,
  installIsolatedBridge,
} from "../src/content/isolated-bridge.js";
import {
  BRIDGE_PROTOCOL_SOURCE,
  BRIDGE_PROTOCOL_VERSION,
  installMainInterceptor,
} from "../src/content/main-intercept.js";
import {
  DEFAULT_EXTENSION_CONFIG,
  HealthStatusSchema,
  STORAGE_KEYS,
  type ExtensionConfig,
} from "../src/core/contracts.js";

interface PostedMessageRecord {
  data: unknown;
  targetOrigin: string;
}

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

function createFakeAlarmsApi(getNowMs: () => number = () => BASE_NOW_MS) {
  const alarms = new Map<string, AlarmInfo>();
  const createdHistory: Array<{ name: string; info: AlarmCreateInfo }> = [];

  const api: ChromeAlarmsApi = {
    async create(name: string, alarmInfo: AlarmCreateInfo): Promise<void> {
      createdHistory.push({ name, info: { ...alarmInfo } });
      const scheduledTime =
        alarmInfo.when ??
        getNowMs() + Math.round((alarmInfo.delayInMinutes ?? 0) * 60_000);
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

function createFakeChromeTabsHarness(options: {
  initialTabs?: TrackedTabInfo[];
  initialWindows?: TrackedWindowInfo[];
  failReloadForTabIds?: number[];
} = {}) {
  const tabs = new Map<number, TrackedTabInfo>(
    (options.initialTabs ?? []).map((tab) => [tab.id, { ...tab }]),
  );
  const windows = new Map<number, TrackedWindowInfo>(
    (options.initialWindows ?? [{ id: 1, focused: true }]).map((win) => [win.id, { ...win }]),
  );
  const failReloadTabIds = new Set<number>(options.failReloadForTabIds ?? []);

  const updateCalls: Array<{
    tabId: number;
    props: { autoDiscardable?: boolean; active?: boolean };
  }> = [];
  const reloadCalls: number[] = [];
  const createCalls: Array<{ url: string; active?: boolean }> = [];
  let badgeText = "";
  let badgeColor = "";
  let badgeTitle = "";

  const tabsApi: ChromeTabsApi = {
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
          const matchesPattern = patterns.some((pattern) => {
            const prefix = pattern.endsWith("/*") ? pattern.slice(0, -1) : pattern.replace(/\*+$/, "");
            return tab.url.startsWith(prefix);
          });
          if (!matchesPattern) {
            continue;
          }
        }
        result.push({ ...tab });
      }
      return result;
    },
    async get(tabId: number): Promise<TrackedTabInfo | undefined> {
      const found = tabs.get(tabId);
      return found ? { ...found } : undefined;
    },
    async update(tabId, props): Promise<TrackedTabInfo | undefined> {
      updateCalls.push({ tabId, props: { ...props } });
      const existing = tabs.get(tabId);
      if (!existing) {
        throw new Error(`No tab with id: ${tabId}`);
      }
      const updated: TrackedTabInfo = {
        ...existing,
        ...(props.autoDiscardable !== undefined
          ? { autoDiscardable: props.autoDiscardable }
          : {}),
        ...(props.active !== undefined ? { active: props.active } : {}),
      };
      tabs.set(tabId, updated);
      return { ...updated };
    },
    async reload(tabId): Promise<void> {
      reloadCalls.push(tabId);
      if (failReloadTabIds.has(tabId) || !tabs.has(tabId)) {
        tabs.delete(tabId);
        throw new Error(`No tab with id: ${tabId}`);
      }
    },
    async create(props): Promise<TrackedTabInfo | undefined> {
      createCalls.push({ ...props });
      const nextId = Math.max(0, ...tabs.keys()) + 1;
      const created: TrackedTabInfo = {
        id: nextId,
        url: props.url,
        windowId: 1,
        active: props.active ?? true,
        autoDiscardable: true,
      };
      tabs.set(nextId, created);
      return { ...created };
    },
  };

  const windowsApi: ChromeWindowsApi = {
    async get(windowId: number): Promise<TrackedWindowInfo | undefined> {
      const found = windows.get(windowId);
      return found ? { ...found } : undefined;
    },
  };

  const actionApi: ChromeActionApi = {
    async setBadgeText(details): Promise<void> {
      badgeText = details.text;
    },
    async setBadgeBackgroundColor(details): Promise<void> {
      badgeColor = details.color;
    },
    async setTitle(details): Promise<void> {
      badgeTitle = details.title;
    },
  };

  return {
    tabs,
    windows,
    failReloadTabIds,
    updateCalls,
    reloadCalls,
    createCalls,
    getBadge: () => ({ text: badgeText, color: badgeColor, title: badgeTitle }),
    tabsApi,
    windowsApi,
    actionApi,
  };
}

function makeMonitoringConfig(overrides: Partial<ExtensionConfig> = {}): ExtensionConfig {
  return {
    ...DEFAULT_EXTENSION_CONFIG,
    monitoringEnabled: true,
    refreshIntervalSeconds: 60,
    idleGuardSeconds: 30,
    ...overrides,
  };
}

function createFakeContentEnvironment(pageUrl: string) {
  const origin = new URL(pageUrl).origin;
  const windowListeners = new Map<string, Set<(event: unknown) => void>>();
  const documentListeners = new Map<string, Set<(event: unknown) => void>>();
  const postedMessages: PostedMessageRecord[] = [];
  const runtimeMessages: unknown[] = [];

  const fakeWindow = {
    location: {
      href: pageUrl,
      origin,
    },
    addEventListener(type: string, listener: (event: unknown) => void): void {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: (event: unknown) => void): void {
      windowListeners.get(type)?.delete(listener);
    },
    postMessage(data: unknown, targetOrigin: string): void {
      postedMessages.push({ data, targetOrigin });
      const listeners = windowListeners.get("message");
      if (!listeners) {
        return;
      }
      const event = {
        data,
        origin: targetOrigin === "*" ? origin : origin,
        source: fakeWindow,
      };
      for (const listener of listeners) {
        listener(event);
      }
    },
    dispatchWindowEvent(type: string, event: unknown): void {
      const listeners = windowListeners.get(type);
      if (!listeners) {
        return;
      }
      for (const listener of listeners) {
        listener(event);
      }
    },
  };

  const fakeDocument = {
    body: null as unknown,
    addEventListener(type: string, listener: (event: unknown) => void): void {
      let set = documentListeners.get(type);
      if (!set) {
        set = new Set();
        documentListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: (event: unknown) => void): void {
      documentListeners.get(type)?.delete(listener);
    },
    dispatchDocumentEvent(type: string, event: unknown): void {
      const listeners = documentListeners.get(type);
      if (!listeners) {
        return;
      }
      for (const listener of listeners) {
        listener(event);
      }
    },
  };

  return {
    origin,
    fakeWindow,
    fakeDocument,
    postedMessages,
    runtimeMessages,
    async sendMessage(message: unknown): Promise<void> {
      runtimeMessages.push(message);
    },
  };
}

describe("Hybrid Content Bridge, Monitored Tab Protection & Idle-Guarded Auto-Refresh", () => {
  it("[HYB-01] clones MAIN-world fetch and XHR HTTP 200 responses without consuming page streams and forwards valid protocol-tagged envelopes through the ISOLATED bridge", async () => {
    const env = createFakeContentEnvironment(
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
    );

    const fetchResponsePayload = {
      code: 0,
      data: {
        orders: [{ order_sn: "261127D3T4TA0C", shipping_carrier: "GoSend Instant" }],
      },
    };
    const xhrResponsePayload = {
      code: 0,
      data: {
        conversations: [{ conversation_id: "conv-1", unread_count: 2 }],
      },
    };

    const originalFetchResponse = new Response(JSON.stringify(fetchResponsePayload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

    const fetchTarget: {
      fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
    } = {
      fetchImpl: async () => originalFetchResponse,
    };

    class FakeXmlHttpRequest {
      public status = 0;
      public responseText = "";
      public response: unknown = "";
      public responseType = "";
      public responseURL = "";
      private readonly listeners = new Map<string, Set<() => void>>();

      addEventListener(type: string, cb: () => void): void {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(cb);
      }

      removeEventListener(type: string, cb: () => void): void {
        this.listeners.get(type)?.delete(cb);
      }

      open(_method: string, url: string | URL): void {
        this.responseURL = String(url);
      }

      send(): void {
        this.status = 200;
        this.responseText = JSON.stringify(xhrResponsePayload);
        this.response = this.responseText;
        for (const cb of this.listeners.get("load") ?? []) {
          cb();
        }
      }
    }

    const bridgeHandle = installIsolatedBridge({
      windowTarget: env.fakeWindow,
      documentTarget: env.fakeDocument,
      sendRuntimeMessage: env.sendMessage,
      nowMs: () => 1_732_680_000_000,
    });

    const interceptorHandle = installMainInterceptor({
      windowTarget: env.fakeWindow,
      getFetch: () => fetchTarget.fetchImpl,
      setFetch: (next) => {
        fetchTarget.fetchImpl = next;
      },
      xhrPrototype: FakeXmlHttpRequest.prototype,
      nowMs: () => 1_732_680_000_000,
    });

    const pageResponse = await fetchTarget.fetchImpl(
      "https://seller.shopee.co.id/api/v3/order/get_order_list",
    );
    expect(pageResponse.bodyUsed).toBe(false);
    const pageBody = await pageResponse.json();
    expect(pageBody).toEqual(fetchResponsePayload);

    // Allow cloned response microtask to postMessage
    await new Promise((resolve) => setTimeout(resolve, 10));

    const xhr = new FakeXmlHttpRequest();
    xhr.open("GET", "https://seller.shopee.co.id/webchat/api/v1.2/conversations");
    xhr.send();
    expect(JSON.parse(xhr.responseText)).toEqual(xhrResponsePayload);

    expect(env.postedMessages).toHaveLength(2);
    expect(env.postedMessages[0]).toEqual({
      targetOrigin: "https://seller.shopee.co.id",
      data: {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        kind: "network-intercept",
        payload: {
          url: "https://seller.shopee.co.id/api/v3/order/get_order_list",
          requestUrl: "https://seller.shopee.co.id/api/v3/order/get_order_list",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 200,
          detectedAtMs: 1_732_680_000_000,
          body: fetchResponsePayload,
        },
      },
    });
    expect(env.postedMessages[1]).toEqual({
      targetOrigin: "https://seller.shopee.co.id",
      data: {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        kind: "network-intercept",
        payload: {
          url: "https://seller.shopee.co.id/webchat/api/v1.2/conversations",
          requestUrl: "https://seller.shopee.co.id/webchat/api/v1.2/conversations",
          pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          status: 200,
          detectedAtMs: 1_732_680_000_000,
          body: xhrResponsePayload,
        },
      },
    });

    expect(env.runtimeMessages).toHaveLength(2);
    expect(env.runtimeMessages[0]).toEqual({
      source: "shopee-seller-notifier",
      protocolVersion: 1,
      type: "intercepted-payload",
      payload: {
        url: "https://seller.shopee.co.id/api/v3/order/get_order_list",
        requestUrl: "https://seller.shopee.co.id/api/v3/order/get_order_list",
        pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
        regionId: "seller.shopee.co.id",
        status: 200,
        detectedAtMs: 1_732_680_000_000,
        body: fetchResponsePayload,
      },
    });

    interceptorHandle.uninstall();
    bridgeHandle.destroy();
  });

  it("[ERR-HYB-01] silently discards window.postMessage payloads lacking the protocol tag, using an invalid protocolVersion, from a non-matching origin, or from an iframe source", async () => {
    const env = createFakeContentEnvironment(
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
    );
    const otherFrameSource = { frameId: "embedded-iframe" };

    const bridgeHandle = installIsolatedBridge({
      windowTarget: env.fakeWindow,
      documentTarget: env.fakeDocument,
      sendRuntimeMessage: env.sendMessage,
      nowMs: () => 1_732_680_000_000,
    });

    // 1. Missing protocol tag (`source`)
    env.fakeWindow.dispatchWindowEvent("message", {
      origin: "https://seller.shopee.co.id",
      source: env.fakeWindow,
      data: {
        protocolVersion: 1,
        kind: "network-intercept",
        payload: { url: "https://seller.shopee.co.id/api/v3/order/get_order_list", status: 200 },
      },
    });

    // 2. Wrong source string
    env.fakeWindow.dispatchWindowEvent("message", {
      origin: "https://seller.shopee.co.id",
      source: env.fakeWindow,
      data: {
        source: "evil-page-script",
        protocolVersion: 1,
        kind: "network-intercept",
        payload: { url: "https://seller.shopee.co.id/api/v3/order/get_order_list", status: 200 },
      },
    });

    // 3. Invalid protocolVersion
    env.fakeWindow.dispatchWindowEvent("message", {
      origin: "https://seller.shopee.co.id",
      source: env.fakeWindow,
      data: {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: 2,
        kind: "network-intercept",
        payload: { url: "https://seller.shopee.co.id/api/v3/order/get_order_list", status: 200 },
      },
    });

    // 4. Non-matching event.origin (cross-origin)
    env.fakeWindow.dispatchWindowEvent("message", {
      origin: "https://attacker.example.com",
      source: env.fakeWindow,
      data: {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        kind: "network-intercept",
        payload: { url: "https://seller.shopee.co.id/api/v3/order/get_order_list", status: 200 },
      },
    });

    // 5. Embedded iframe source mismatch even with matching origin
    env.fakeWindow.dispatchWindowEvent("message", {
      origin: "https://seller.shopee.co.id",
      source: otherFrameSource,
      data: {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        kind: "network-intercept",
        payload: { url: "https://seller.shopee.co.id/api/v3/order/get_order_list", status: 200 },
      },
    });

    expect(env.runtimeMessages).toHaveLength(0);

    bridgeHandle.destroy();
  });

  it("[SEC-02] rejects cross-region spoofed regionId, cross-origin pageUrl, and cross-region request URLs from MAIN world while clamping legitimate payloads to windowTarget.location", async () => {
    const pageUrl =
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process";
    const env = createFakeContentEnvironment(pageUrl);

    const bridgeHandle = installIsolatedBridge({
      windowTarget: env.fakeWindow,
      documentTarget: env.fakeDocument,
      sendRuntimeMessage: env.sendMessage,
      nowMs: () => BASE_NOW_MS,
    });

    // 1. Spoofed regionId targeting another region
    env.fakeWindow.dispatchWindowEvent("message", {
      origin: "https://seller.shopee.co.id",
      source: env.fakeWindow,
      data: {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        kind: "network-intercept",
        payload: {
          url: "/api/v3/order/get_order_list",
          regionId: "seller.shopee.sg",
          status: 401,
          detectedAtMs: BASE_NOW_MS,
        },
      },
    });

    // 2. Spoofed cross-origin pageUrl targeting Singapore Seller Center
    env.fakeWindow.dispatchWindowEvent("message", {
      origin: "https://seller.shopee.co.id",
      source: env.fakeWindow,
      data: {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        kind: "network-intercept",
        payload: {
          url: "/api/v3/order/get_order_list",
          pageUrl: "https://seller.shopee.sg/portal/sale/order",
          status: 401,
          detectedAtMs: BASE_NOW_MS,
        },
      },
    });

    // 3. Spoofed cross-region url / requestUrl
    env.fakeWindow.dispatchWindowEvent("message", {
      origin: "https://seller.shopee.co.id",
      source: env.fakeWindow,
      data: {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        kind: "network-intercept",
        payload: {
          url: "https://seller.shopee.sg/api/v3/order/get_order_list",
          requestUrl: "https://seller.shopee.sg/api/v3/order/get_order_list",
          status: 401,
          detectedAtMs: BASE_NOW_MS,
        },
      },
    });

    expect(env.runtimeMessages).toHaveLength(0);

    // 4. Legitimate relative API payload without regionId/pageUrl gets clamped to windowTarget.location
    env.fakeWindow.dispatchWindowEvent("message", {
      origin: "https://seller.shopee.co.id",
      source: env.fakeWindow,
      data: {
        source: BRIDGE_PROTOCOL_SOURCE,
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        kind: "network-intercept",
        payload: {
          url: "/api/v3/order/get_order_list?type=toship&source=to_process",
          requestUrl: "/api/v3/order/get_order_list?type=toship&source=to_process",
          status: 200,
          detectedAtMs: BASE_NOW_MS,
          body: { code: 0, data: { order_list: [] } },
        },
      },
    });

    expect(env.runtimeMessages).toHaveLength(1);
    expect(env.runtimeMessages[0]).toEqual({
      source: BRIDGE_PROTOCOL_SOURCE,
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      type: "intercepted-payload",
      payload: {
        url: "/api/v3/order/get_order_list?type=toship&source=to_process",
        requestUrl: "/api/v3/order/get_order_list?type=toship&source=to_process",
        pageUrl,
        regionId: "seller.shopee.co.id",
        status: 200,
        detectedAtMs: BASE_NOW_MS,
        body: { code: 0, data: { order_list: [] } },
      },
    });

    bridgeHandle.destroy();
  });

  it("[HYB-02] sets autoDiscardable: false on every open Seller Center tab and schedules a jittered chrome.alarms refresh within [55, 65] seconds targeting only the open Orders tab", async () => {
    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeMonitoringConfig({ refreshIntervalSeconds: 60 }),
    });
    const fakeAlarms = createFakeAlarmsApi(() => BASE_NOW_MS);
    const fakeChrome = createFakeChromeTabsHarness({
      initialTabs: [
        {
          id: 101,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: true,
        },
        {
          id: 102,
          url: "https://seller.shopee.co.id/webchat/conversations",
          windowId: 1,
          active: false,
          autoDiscardable: true,
        },
        {
          id: 103,
          url: "https://example.com/unrelated",
          windowId: 1,
          active: true,
          autoDiscardable: true,
        },
      ],
    });

    const coordinator = createTabRefreshCoordinator({
      storage: createChromeLocalStorageAdapter(fakeStorage.area),
      tabs: createChromeTabsAdapter({
        tabs: fakeChrome.tabsApi,
        windows: fakeChrome.windowsApi,
      }),
      alarms: createAlarmsAdapter(fakeAlarms.api),
      badge: createChromeActionBadgeAdapter(fakeChrome.actionApi),
      nowMs: () => BASE_NOW_MS,
      random: () => 0.25,
    });

    const evaluation = await coordinator.registerAndSchedule();

    expect(fakeChrome.tabs.get(101)?.autoDiscardable).toBe(false);
    expect(fakeChrome.tabs.get(102)?.autoDiscardable).toBe(false);
    expect(fakeChrome.tabs.get(103)?.autoDiscardable).toBe(true);
    expect(fakeChrome.createCalls).toHaveLength(0);

    expect(evaluation.protectedTabIds).toEqual([101, 102]);
    expect(evaluation.trackedOrdersTabIds).toEqual([101]);
    expect(evaluation.scheduledTargetTabId).toBe(101);
    expect(evaluation.missingOrdersTabWarning).toBe(false);

    const alarms = await fakeAlarms.api.getAll();
    expect(alarms).toHaveLength(1);
    const refreshAlarm = alarms[0];
    expect(refreshAlarm).toBeDefined();
    expect(refreshAlarm?.name).toBe("orders-refresh:101");
    const delayMs = (refreshAlarm?.scheduledTime ?? 0) - BASE_NOW_MS;
    expect(delayMs).toBeGreaterThanOrEqual(55_000);
    expect(delayMs).toBeLessThanOrEqual(65_000);

    const storedHealth = HealthStatusSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.healthStatus),
    );
    expect(storedHealth.ordersTabOpen).toBe(true);
    expect(storedHealth.monitoringEnabled).toBe(true);
  });

  it("[HYB-03] defers Orders reload under the 30s Idle Guard when active in a focused window with interaction 12s ago, reschedules after the remaining window, and records deferral in Health Status", async () => {
    let currentNowMs = BASE_NOW_MS;
    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeMonitoringConfig({
        refreshIntervalSeconds: 60,
        idleGuardSeconds: 30,
      }),
    });
    const fakeAlarms = createFakeAlarmsApi(() => currentNowMs);
    const fakeChrome = createFakeChromeTabsHarness({
      initialTabs: [
        {
          id: 201,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: true,
          autoDiscardable: true,
        },
      ],
      initialWindows: [{ id: 1, focused: true }],
    });

    const coordinator = createTabRefreshCoordinator({
      storage: createChromeLocalStorageAdapter(fakeStorage.area),
      tabs: createChromeTabsAdapter({
        tabs: fakeChrome.tabsApi,
        windows: fakeChrome.windowsApi,
      }),
      alarms: createAlarmsAdapter(fakeAlarms.api),
      badge: createChromeActionBadgeAdapter(fakeChrome.actionApi),
      nowMs: () => currentNowMs,
      random: () => 0.5,
    });

    await coordinator.registerAndSchedule();

    // Wire ISOLATED bridge user interaction -> coordinator
    const env = createFakeContentEnvironment(
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
    );
    const bridge = installIsolatedBridge({
      windowTarget: env.fakeWindow,
      documentTarget: env.fakeDocument,
      nowMs: () => currentNowMs,
      sendRuntimeMessage: (msg) => {
        if (msg.type === "user-interaction") {
          coordinator.recordUserInteraction(201, msg.timestampMs);
        }
      },
    });

    // Advance 48s, seller clicks at t+48s, alarm fires 12s later at t+60s
    currentNowMs = BASE_NOW_MS + 48_000;
    env.fakeDocument.dispatchDocumentEvent("click", {});
    expect(coordinator.getLastInteractionAtMs(201)).toBe(BASE_NOW_MS + 48_000);

    currentNowMs = BASE_NOW_MS + 60_000;
    const deferredResult = await coordinator.handleAlarm("orders-refresh:201");

    expect(deferredResult.outcome).toBe("deferred-idle-guard");
    if (deferredResult.outcome === "deferred-idle-guard") {
      expect(deferredResult.tabId).toBe(201);
      expect(deferredResult.remainingIdleGuardMs).toBe(18_000);
      expect(deferredResult.nextCheckAtMs).toBe(currentNowMs + 18_000);
    }
    expect(fakeChrome.reloadCalls).toHaveLength(0);
    expect(fakeChrome.createCalls).toHaveLength(0);

    const deferredAlarm = await fakeAlarms.api.get("orders-refresh:201");
    expect(deferredAlarm?.scheduledTime).toBe(currentNowMs + 18_000);

    const deferredHealth = HealthStatusSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.healthStatus),
    );
    expect(deferredHealth.lastRefreshDeferredByIdleGuard).toBe(true);
    expect(deferredHealth.lastCheckAtMs).toBe(currentNowMs);

    // Advance past remaining 18s window -> next alarm fires and reloads cleanly
    currentNowMs += 18_000;
    const reloadedResult = await coordinator.handleAlarm("orders-refresh:201");
    expect(reloadedResult.outcome).toBe("reloaded");
    expect(fakeChrome.reloadCalls).toEqual([201]);

    const recoveredHealth = HealthStatusSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.healthStatus),
    );
    expect(recoveredHealth.lastRefreshDeferredByIdleGuard).toBe(false);
    expect(recoveredHealth.lastCheckAtMs).toBe(currentNowMs);

    bridge.destroy();
  });

  it("[EDGE-HYB-01] never calls chrome.tabs.create silently when zero Orders tabs are open and surfaces a missing Orders tab warning on badge and Health Status with quick-open URL", async () => {
    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeMonitoringConfig({ monitoringEnabled: true }),
    });
    const fakeAlarms = createFakeAlarmsApi(() => BASE_NOW_MS);
    const fakeChrome = createFakeChromeTabsHarness({
      initialTabs: [
        {
          id: 301,
          url: "https://seller.shopee.co.id/webchat/conversations",
          windowId: 1,
          active: true,
          autoDiscardable: true,
        },
      ],
    });

    const coordinator = createTabRefreshCoordinator({
      storage: createChromeLocalStorageAdapter(fakeStorage.area),
      tabs: createChromeTabsAdapter({
        tabs: fakeChrome.tabsApi,
        windows: fakeChrome.windowsApi,
      }),
      alarms: createAlarmsAdapter(fakeAlarms.api),
      badge: createChromeActionBadgeAdapter(fakeChrome.actionApi),
      nowMs: () => BASE_NOW_MS,
    });

    const evaluation = await coordinator.evaluateHealth();

    expect(fakeChrome.createCalls).toHaveLength(0);
    expect(evaluation.ordersTabOpen).toBe(false);
    expect(evaluation.missingOrdersTabWarning).toBe(true);
    expect(evaluation.quickOpenOrdersUrl).toBe(
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    );
    expect(evaluation.warningMessage).toContain(
      "/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    );
    expect(evaluation.badgeText).toBe("!");
    expect(fakeChrome.getBadge().text).toBe("!");
    expect(await fakeAlarms.api.getAll()).toHaveLength(0);

    const storedHealth = HealthStatusSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.healthStatus),
    );
    expect(storedHealth.monitoringEnabled).toBe(true);
    expect(storedHealth.ordersTabOpen).toBe(false);

    // Also evaluate via registerAndSchedule tick: still never calls chrome.tabs.create
    const tickEvaluation = await coordinator.registerAndSchedule();
    expect(fakeChrome.createCalls).toHaveLength(0);
    expect(tickEvaluation.missingOrdersTabWarning).toBe(true);
  });

  it("[ERR-HYB-02] catches chrome.tabs.reload rejection cleanly when tabId 42 closes mid-refresh, removes it, falls back to another Orders tab or missing-tab warning, and never calls chrome.tabs.create", async () => {
    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeMonitoringConfig({ refreshIntervalSeconds: 60 }),
    });
    const fakeAlarms = createFakeAlarmsApi(() => BASE_NOW_MS);
    const fakeChrome = createFakeChromeTabsHarness({
      initialTabs: [
        {
          id: 42,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: true,
        },
        {
          id: 43,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: true,
        },
      ],
      failReloadForTabIds: [42],
    });

    const coordinator = createTabRefreshCoordinator({
      storage: createChromeLocalStorageAdapter(fakeStorage.area),
      tabs: createChromeTabsAdapter({
        tabs: fakeChrome.tabsApi,
        windows: fakeChrome.windowsApi,
      }),
      alarms: createAlarmsAdapter(fakeAlarms.api),
      badge: createChromeActionBadgeAdapter(fakeChrome.actionApi),
      nowMs: () => BASE_NOW_MS,
      random: () => 0.5,
    });

    await coordinator.registerAndSchedule();
    expect(coordinator.getTrackedOrdersTabIds()).toEqual([42, 43]);

    // Simulate tab 42 closing right as reload executes (reload rejects)
    const fallbackResult = await coordinator.handleAlarm("orders-refresh:42");
    expect(fakeChrome.reloadCalls).toContain(42);
    expect(fakeChrome.createCalls).toHaveLength(0);
    expect(fallbackResult.outcome).toBe("tab-closed-fallback");
    if (fallbackResult.outcome === "tab-closed-fallback") {
      expect(fallbackResult.closedTabId).toBe(42);
      expect(fallbackResult.fallbackTabId).toBe(43);
    }
    expect(coordinator.getTrackedOrdersTabIds()).toEqual([43]);
    expect(await fakeAlarms.api.get("orders-refresh:43")).toBeDefined();

    // Now simulate tab 43 also closing before its alarm fires
    fakeChrome.tabs.delete(43);
    const missingResult = await coordinator.handleAlarm("orders-refresh:43");
    expect(fakeChrome.createCalls).toHaveLength(0);
    expect(missingResult.outcome).toBe("tab-closed-missing-warning");
    if (missingResult.outcome === "tab-closed-missing-warning") {
      expect(missingResult.closedTabId).toBe(43);
      expect(missingResult.evaluation.missingOrdersTabWarning).toBe(true);
      expect(missingResult.evaluation.quickOpenOrdersUrl).toBe(
        "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
      );
    }
    expect(coordinator.getTrackedOrdersTabIds()).toEqual([]);
    expect(fakeChrome.getBadge().text).toBe("!");
    expect(await fakeAlarms.api.getAll()).toHaveLength(0);
  });

  it("handles Request/URL fetch inputs, unread ReadableStream bodies, non-JSON responses, XHR responseTypes (json/arraybuffer), and postMessage failures without disrupting page callers", async () => {
    const env = createFakeContentEnvironment(
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
    );

    const streamPayload = { code: 0, data: { orders: [{ order_sn: "STREAM01" }] } };
    const streamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(streamPayload)));
        controller.close();
      },
    });

    let fetchCount = 0;
    const fetchTarget: {
      fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
    } = {
      fetchImpl: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return new Response(streamBody, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("<html>not json</html>", { status: 200 });
      },
    };

    class RichFakeXhr {
      public status = 0;
      public responseType = "";
      public response: unknown = null;
      public responseURL = "";
      public onload: (() => void) | null = null;
      public onreadystatechange: (() => void) | null = null;
      private readonly listeners = new Map<string, Set<() => void>>();

      get responseText(): string {
        if (this.responseType !== "" && this.responseType !== "text") {
          throw new Error("InvalidStateError: responseText unavailable for non-text responseType");
        }
        return typeof this.response === "string" ? this.response : "";
      }

      addEventListener(type: string, cb: () => void): void {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(cb);
      }

      open(_method: string, url: string | URL): void {
        this.responseURL = String(url);
      }

      send(): void {
        this.status = 200;
        if (this.responseType === "json") {
          this.response = { ok: true, source: "json-xhr" };
        } else if (this.responseType === "arraybuffer") {
          this.response = new ArrayBuffer(4);
        } else {
          this.response = "{broken-json";
        }
        this.onreadystatechange?.();
        this.onload?.();
        for (const cb of this.listeners.get("load") ?? []) {
          cb();
        }
      }
    }

    const throwingWindow = {
      ...env.fakeWindow,
      postMessage(data: unknown, targetOrigin: string): void {
        if (
          typeof data === "object" &&
          data !== null &&
          "payload" in data &&
          typeof data.payload === "object" &&
          data.payload !== null &&
          "url" in data.payload &&
          typeof data.payload.url === "string" &&
          data.payload.url.includes("throw-post")
        ) {
          throw new Error("postMessage blocked");
        }
        env.postedMessages.push({ data, targetOrigin });
        throwingWindow.dispatchWindowEvent("message", {
          data,
          origin: env.origin,
          source: throwingWindow,
        });
      },
    };

    const bridge = installIsolatedBridge({
      windowTarget: throwingWindow,
      documentTarget: env.fakeDocument,
      sendRuntimeMessage: env.sendMessage,
      nowMs: () => BASE_NOW_MS,
    });
    const interceptor = installMainInterceptor({
      windowTarget: throwingWindow,
      getFetch: () => fetchTarget.fetchImpl,
      setFetch: (next) => {
        fetchTarget.fetchImpl = next;
      },
      xhrPrototype: RichFakeXhr.prototype,
      nowMs: () => BASE_NOW_MS,
    });

    // Request object + unread ReadableStream
    const req = new Request("https://seller.shopee.co.id/api/v3/order/get_order_list");
    const res1 = await fetchTarget.fetchImpl(req);
    expect(res1.bodyUsed).toBe(false);
    expect(res1.body).not.toBeNull();
    expect(await res1.json()).toEqual(streamPayload);

    // URL object + non-JSON text + throwing postMessage
    const urlObj = new URL("https://seller.shopee.co.id/api/v3/throw-post");
    const res2 = await fetchTarget.fetchImpl(urlObj);
    expect(await res2.text()).toBe("<html>not json</html>");

    await new Promise((resolve) => setTimeout(resolve, 15));

    // XHR responseType="json" preserves onload/onreadystatechange
    let pageOnLoadCalled = false;
    let pageReadyStateCalled = false;
    const xhrJson = new RichFakeXhr();
    xhrJson.responseType = "json";
    xhrJson.onload = () => {
      pageOnLoadCalled = true;
    };
    xhrJson.onreadystatechange = () => {
      pageReadyStateCalled = true;
    };
    xhrJson.open("GET", "/api/v3/order/detail");
    xhrJson.send();
    expect(pageOnLoadCalled).toBe(true);
    expect(pageReadyStateCalled).toBe(true);

    // XHR responseType="arraybuffer" must NOT access responseText (would throw)
    const xhrBinary = new RichFakeXhr();
    xhrBinary.responseType = "arraybuffer";
    xhrBinary.open("GET", "/api/v3/order/binary");
    expect(() => xhrBinary.send()).not.toThrow();

    // Failed page fetch must return the original rejected promise directly without wrapper unhandled rejections
    const failingPromise = Promise.reject(new TypeError("Failed to fetch"));
    failingPromise.catch(() => {});
    const savedFetch = fetchTarget.fetchImpl;
    interceptor.uninstall();
    const rejectingOriginalFetch = (): Promise<Response> => failingPromise;
    fetchTarget.fetchImpl = rejectingOriginalFetch;
    const rejectInterceptor = installMainInterceptor({
      windowTarget: throwingWindow,
      getFetch: () => fetchTarget.fetchImpl,
      setFetch: (next) => {
        fetchTarget.fetchImpl = next;
      },
      nowMs: () => BASE_NOW_MS,
    });
    const returnedPromise = fetchTarget.fetchImpl(
      "https://seller.shopee.co.id/api/v3/aborted",
    );
    expect(returnedPromise).toBe(failingPromise);
    await expect(returnedPromise).rejects.toThrow("Failed to fetch");
    rejectInterceptor.uninstall();
    fetchTarget.fetchImpl = savedFetch;

    // XHR responseType="text" with invalid JSON must not throw
    const xhrBadJson = new RichFakeXhr();
    xhrBadJson.responseType = "text";
    xhrBadJson.open("GET", "/api/v3/order/text");
    expect(() => xhrBadJson.send()).not.toThrow();

    expect(env.runtimeMessages.length).toBeGreaterThanOrEqual(3);

    interceptor.uninstall();
    bridge.destroy();
  });

  it("attaches DOM MutationObserver after DOMContentLoaded at document_start and throttles Idle Guard interaction forwarding", () => {
    let currentNowMs = BASE_NOW_MS;
    const env = createFakeContentEnvironment(
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
    );
    let observedTarget: unknown = null;
    let triggerMutation: (() => void) | null = null;
    const instantBanner = { textContent: "Pesanan Instant perlu diproses" };

    const docWithDeferredBody = {
      ...env.fakeDocument,
      body: null as unknown,
      querySelector(selector: string) {
        if (selector.includes("instant-banner")) {
          return instantBanner;
        }
        return null;
      },
    };

    const bridge = installIsolatedBridge({
      windowTarget: env.fakeWindow,
      documentTarget: docWithDeferredBody,
      sendRuntimeMessage: env.sendMessage,
      nowMs: () => currentNowMs,
      interactionThrottleMs: 1_000,
      createMutationObserver: (cb) => {
        triggerMutation = cb;
        return {
          observe(target: unknown) {
            observedTarget = target;
          },
          disconnect() {},
        };
      },
    });

    // At document_start body is null -> observer not yet attached
    expect(observedTarget).toBeNull();

    // Once DOMContentLoaded fires with body populated, observer attaches & scans
    docWithDeferredBody.body = { nodeName: "BODY" };
    env.fakeDocument.dispatchDocumentEvent("DOMContentLoaded", {});
    expect(observedTarget).toBe(docWithDeferredBody.body);
    expect(env.runtimeMessages).toHaveLength(1);
    expect(env.runtimeMessages[0]).toMatchObject({
      type: "dom-fallback",
      payload: { bannerText: "Pesanan Instant perlu diproses" },
    });
    expect(triggerMutation).not.toBeNull();

    // Interaction forwarding throttles within 1,000ms
    env.fakeDocument.dispatchDocumentEvent("keydown", {});
    currentNowMs += 400;
    env.fakeDocument.dispatchDocumentEvent("scroll", {});
    expect(bridge.getLastInteractionAtMs()).toBe(BASE_NOW_MS + 400);
    expect(
      env.runtimeMessages.filter(
        (m) => typeof m === "object" && m !== null && "type" in m && m.type === "user-interaction",
      ),
    ).toHaveLength(1);

    currentNowMs += 700;
    env.fakeDocument.dispatchDocumentEvent("click", {});
    expect(
      env.runtimeMessages.filter(
        (m) => typeof m === "object" && m !== null && "type" in m && m.type === "user-interaction",
      ),
    ).toHaveLength(2);

    bridge.destroy();
  });

  it("does NOT defer reload when window is unfocused or Orders tab is inactive, ignores order detail routes for refresh, and prevents reloading a tab that navigated away from Orders", async () => {
    let currentNowMs = BASE_NOW_MS;
    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeMonitoringConfig({
        refreshIntervalSeconds: 60,
        idleGuardSeconds: 30,
      }),
    });
    const fakeAlarms = createFakeAlarmsApi(() => currentNowMs);
    const fakeChrome = createFakeChromeTabsHarness({
      initialTabs: [
        {
          id: 501,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: true,
        },
        {
          id: 502,
          url: "https://seller.shopee.co.id/portal/sale/order/261127D3T4TA0C",
          windowId: 1,
          active: true,
          autoDiscardable: true,
        },
      ],
      initialWindows: [{ id: 1, focused: false }],
    });

    const coordinator = createTabRefreshCoordinator({
      storage: createChromeLocalStorageAdapter(fakeStorage.area),
      tabs: createChromeTabsAdapter({
        tabs: fakeChrome.tabsApi,
        windows: fakeChrome.windowsApi,
      }),
      alarms: createAlarmsAdapter(fakeAlarms.api),
      badge: createChromeActionBadgeAdapter(fakeChrome.actionApi),
      nowMs: () => currentNowMs,
      random: () => 0.5,
    });

    const initialEval = await coordinator.registerAndSchedule();
    // Order detail page 502 is protected (autoDiscardable: false) but NOT tracked/scheduled as Orders list tab
    expect(fakeChrome.tabs.get(502)?.autoDiscardable).toBe(false);
    expect(initialEval.trackedOrdersTabIds).toEqual([501]);
    expect(initialEval.scheduledTargetTabId).toBe(501);

    // Seller interacted 12s ago, but tab 501 is inactive and window 1 is unfocused -> reloads immediately
    coordinator.recordUserInteraction(501, BASE_NOW_MS + 48_000);
    currentNowMs = BASE_NOW_MS + 60_000;
    const reloadInactiveResult = await coordinator.handleAlarm("orders-refresh:501");
    expect(reloadInactiveResult.outcome).toBe("reloaded");
    expect(fakeChrome.reloadCalls).toEqual([501]);

    // Even if tab 501 becomes active, unfocused window still does NOT defer
    const tab501 = fakeChrome.tabs.get(501);
    if (tab501) {
      fakeChrome.tabs.set(501, { ...tab501, active: true });
    }
    coordinator.recordUserInteraction(501, currentNowMs + 10_000);
    currentNowMs += 20_000;
    const reloadUnfocusedResult = await coordinator.handleAlarm("orders-refresh:501");
    expect(reloadUnfocusedResult.outcome).toBe("reloaded");
    expect(fakeChrome.reloadCalls).toEqual([501, 501]);

    // If tab 501 navigates away from Orders before its alarm fires, do NOT reload it
    const updatedTab501 = fakeChrome.tabs.get(501);
    if (updatedTab501) {
      fakeChrome.tabs.set(501, {
        ...updatedTab501,
        url: "https://seller.shopee.co.id/portal/product/list",
      });
    }
    const navigatedResult = await coordinator.handleAlarm("orders-refresh:501");
    expect(navigatedResult.outcome).toBe("tab-not-orders");
    expect(fakeChrome.reloadCalls).toEqual([501, 501]);
    expect(navigatedResult.outcome === "tab-not-orders" && navigatedResult.evaluation.missingOrdersTabWarning).toBe(true);
    expect(fakeChrome.createCalls).toHaveLength(0);
  });

  it("[ORD-03] captures Seller Center lightning bannerText alongside activeTab and order rows in collectDomFallbackSnapshot", () => {
    const pageUrl =
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process";
    const doc = {
      addEventListener() {},
      removeEventListener() {},
      querySelector(selector: string) {
        if (selector.includes("instant-banner") || selector.includes("lightning-banner")) {
          return { textContent: "  Pesanan Instant perlu dikirim secepatnya  " };
        }
        if (selector.includes("aria-selected='true'")) {
          return { textContent: "Perlu diproses" };
        }
        return null;
      },
      querySelectorAll(selector: string) {
        if (selector.includes("order-item")) {
          return [
            {
              textContent:
                "No. Pesanan 261127D3T4TA0C | Instant 2 Jam | Atur pickup dalam 45m",
            },
          ];
        }
        return [];
      },
    };

    const snapshot = collectDomFallbackSnapshot(doc, pageUrl, BASE_NOW_MS);

    expect(snapshot).toEqual({
      url: pageUrl,
      pageUrl,
      detectedAtMs: BASE_NOW_MS,
      bannerText: "Pesanan Instant perlu dikirim secepatnya",
      activeTab: "Perlu diproses",
      rows: [
        {
          text: "No. Pesanan 261127D3T4TA0C | Instant 2 Jam | Atur pickup dalam 45m",
        },
      ],
    });

    const fallbackRowsDoc = {
      addEventListener() {},
      removeEventListener() {},
      querySelector(selector: string) {
        if (selector.includes("aria-selected='true'")) {
          return { textContent: "Perlu Dikirim (9)" };
        }
        return null;
      },
      querySelectorAll(selector: string) {
        if (selector === "[role='row']") {
          return [
            {
              textContent: "No. Pesanan 261127E6GKMQJBInstantSPX InstantPickup",
              innerText: "No. Pesanan 261127E6GKMQJB\nInstant\nSPX Instant\nPickup",
            },
          ];
        }
        return [];
      },
    };
    const fallbackSnapshot = collectDomFallbackSnapshot(
      fallbackRowsDoc,
      pageUrl,
      BASE_NOW_MS,
    );
    expect(fallbackSnapshot).toEqual({
      url: pageUrl,
      pageUrl,
      detectedAtMs: BASE_NOW_MS,
      activeTab: "Perlu Dikirim (9)",
      rows: [
        {
          text: "No. Pesanan 261127E6GKMQJB\nInstant\nSPX Instant\nPickup",
        },
      ],
    });
  });

  it("[HYB-04] runs auto-refresh when at least one tier is enabled and active, pauses with boundary wakeup when both are off-schedule, and schedules zero wakeup alarms when both tiers are disabled", async () => {
    function localTimeMs(day: number, hour: number, minute: number): number {
      return new Date(2026, 10, day, hour, minute, 0, 0).getTime();
    }

    let currentNowMs = localTimeMs(27, 10, 0);
    const initialConfig = makeMonitoringConfig({
      instantOrderEnabled: true,
      instantScheduleEnabled: true,
      instantScheduleStartTime: "08:00",
      instantScheduleEndTime: "17:00",
      sameDayEnabled: true,
      sameDayScheduleEnabled: true,
      sameDayStartTime: "13:30",
      sameDayEndTime: "14:00",
      refreshIntervalSeconds: 60,
    });
    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: initialConfig,
      [STORAGE_KEYS.healthStatus]: {
        monitoringEnabled: true,
        ordersTabOpen: true,
        sessionState: "authenticated",
        lastCheckAtMs: null,
        lastRefreshDeferredByIdleGuard: false,
        telegram: {
          status: "unconfigured",
          lastAttemptAtMs: null,
          lastSuccessAtMs: null,
          lastErrorMessage: null,
        },
      },
    });
    const fakeAlarms = createFakeAlarmsApi(() => currentNowMs);
    const fakeChrome = createFakeChromeTabsHarness({
      initialTabs: [
        {
          id: 12,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: true,
        },
      ],
    });

    const coordinator = createTabRefreshCoordinator({
      storage: createChromeLocalStorageAdapter(fakeStorage.area),
      tabs: createChromeTabsAdapter({
        tabs: fakeChrome.tabsApi,
        windows: fakeChrome.windowsApi,
      }),
      alarms: createAlarmsAdapter(fakeAlarms.api),
      badge: createChromeActionBadgeAdapter(fakeChrome.actionApi),
      nowMs: () => currentNowMs,
      random: () => 0.5,
    });

    // 1. At 10:00 (Instant active, Same Day inactive) -> jittered refresh active
    const evalAt1000 = await coordinator.registerAndSchedule();
    expect(evalAt1000.anyTierActive).toBe(true);
    expect(evalAt1000.scheduledAlarmName).toBe("orders-refresh:12");
    expect(evalAt1000.scheduledBoundaryAlarmName).toBeNull();
    const alarmsAt1000 = await fakeAlarms.api.getAll();
    expect(alarmsAt1000.map((a) => a.name)).toEqual(["orders-refresh:12"]);
    expect(evalAt1000.healthStatus.tierSchedules.instant.mode).toBe("in-window");
    expect(evalAt1000.healthStatus.tierSchedules.instant.active).toBe(true);
    expect(evalAt1000.healthStatus.tierSchedules.sameDay.mode).toBe("outside-window");
    expect(evalAt1000.healthStatus.tierSchedules.sameDay.active).toBe(false);

    // 2. At 17:30 (both tiers outside schedule) -> refresh cleared, boundary alarm for 08:00 tomorrow
    currentNowMs = localTimeMs(27, 17, 30);
    const evalAt1730 = await coordinator.registerAndSchedule();
    expect(evalAt1730.anyTierActive).toBe(false);
    expect(evalAt1730.scheduledAlarmName).toBeNull();
    expect(evalAt1730.scheduledTargetTabId).toBeNull();
    expect(evalAt1730.nextBoundaryWakeupAtMs).toBe(localTimeMs(28, 8, 0));
    const alarmsAt1730 = await fakeAlarms.api.getAll();
    expect(alarmsAt1730).toHaveLength(1);
    expect(alarmsAt1730[0]?.name).not.toBe("orders-refresh:12");
    expect(alarmsAt1730[0]?.scheduledTime).toBe(localTimeMs(28, 8, 0));
    expect(evalAt1730.healthStatus.tierSchedules.instant.active).toBe(false);
    expect(evalAt1730.healthStatus.tierSchedules.sameDay.active).toBe(false);

    // 3. instantOrderEnabled: false during 13:35 (Same Day active only) -> jittered refresh active
    currentNowMs = localTimeMs(27, 13, 35);
    await fakeStorage.area.set({
      [STORAGE_KEYS.config]: {
        ...initialConfig,
        instantOrderEnabled: false,
      },
    });
    const evalAt1335 = await coordinator.registerAndSchedule();
    expect(evalAt1335.anyTierActive).toBe(true);
    expect(evalAt1335.scheduledAlarmName).toBe("orders-refresh:12");
    expect(evalAt1335.scheduledBoundaryAlarmName).toBeNull();
    const alarmsAt1335 = await fakeAlarms.api.getAll();
    expect(alarmsAt1335.map((a) => a.name)).toEqual(["orders-refresh:12"]);
    expect(evalAt1335.healthStatus.tierSchedules.instant.mode).toBe("disabled");
    expect(evalAt1335.healthStatus.tierSchedules.sameDay.mode).toBe("in-window");
    expect(evalAt1335.healthStatus.tierSchedules.sameDay.active).toBe(true);

    // 4. Both instantOrderEnabled: false and sameDayEnabled: false -> refresh cleared, zero wakeup alarms
    await fakeStorage.area.set({
      [STORAGE_KEYS.config]: {
        ...initialConfig,
        instantOrderEnabled: false,
        sameDayEnabled: false,
      },
    });
    const evalBothDisabled = await coordinator.registerAndSchedule();
    expect(evalBothDisabled.anyTierActive).toBe(false);
    expect(evalBothDisabled.scheduledAlarmName).toBeNull();
    expect(evalBothDisabled.scheduledBoundaryAlarmName).toBeNull();
    expect(evalBothDisabled.nextBoundaryWakeupAtMs).toBeNull();
    expect(await fakeAlarms.api.getAll()).toHaveLength(0);
    expect(evalBothDisabled.healthStatus.tierSchedules.instant.mode).toBe("disabled");
    expect(evalBothDisabled.healthStatus.tierSchedules.sameDay.mode).toBe("disabled");

    // 5. Same Day 24/7 default (sameDayScheduleEnabled: false) keeps auto-refresh active outside 13:30-14:00 even when Instant is outside-window
    currentNowMs = localTimeMs(27, 17, 30);
    await fakeStorage.area.set({
      [STORAGE_KEYS.config]: {
        ...initialConfig,
        sameDayEnabled: true,
        sameDayScheduleEnabled: false,
      },
    });
    const evalSameDayAlwaysOn = await coordinator.registerAndSchedule();
    expect(evalSameDayAlwaysOn.anyTierActive).toBe(true);
    expect(evalSameDayAlwaysOn.scheduledAlarmName).toBe("orders-refresh:12");
    expect(evalSameDayAlwaysOn.scheduledBoundaryAlarmName).toBeNull();
    expect(evalSameDayAlwaysOn.healthStatus.tierSchedules.instant.active).toBe(false);
    expect(evalSameDayAlwaysOn.healthStatus.tierSchedules.sameDay.mode).toBe("always-on");
    expect(evalSameDayAlwaysOn.healthStatus.tierSchedules.sameDay.active).toBe(true);
  });

  it("[HYB-05] wakes promptly via schedule-boundary alarm when Same Day Window opens, reloads tab immediately, and schedules jittered refresh cycle", async () => {
    function localTimeMs(day: number, hour: number, minute: number): number {
      return new Date(2026, 10, day, hour, minute, 0, 0).getTime();
    }

    let currentNowMs = localTimeMs(27, 13, 0);
    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeMonitoringConfig({
        instantOrderEnabled: false,
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
        sameDayStartTime: "13:30",
        sameDayEndTime: "14:00",
        refreshIntervalSeconds: 60,
      }),
      [STORAGE_KEYS.healthStatus]: {
        monitoringEnabled: true,
        ordersTabOpen: true,
        sessionState: "authenticated",
        lastCheckAtMs: null,
        lastRefreshDeferredByIdleGuard: false,
        telegram: {
          status: "unconfigured",
          lastAttemptAtMs: null,
          lastSuccessAtMs: null,
          lastErrorMessage: null,
        },
      },
    });
    const fakeAlarms = createFakeAlarmsApi(() => currentNowMs);
    const fakeChrome = createFakeChromeTabsHarness({
      initialTabs: [
        {
          id: 12,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: true,
        },
      ],
    });

    const coordinator = createTabRefreshCoordinator({
      storage: createChromeLocalStorageAdapter(fakeStorage.area),
      tabs: createChromeTabsAdapter({
        tabs: fakeChrome.tabsApi,
        windows: fakeChrome.windowsApi,
      }),
      alarms: createAlarmsAdapter(fakeAlarms.api),
      badge: createChromeActionBadgeAdapter(fakeChrome.actionApi),
      nowMs: () => currentNowMs,
      random: () => 0.5,
    });

    const pausedEval = await coordinator.registerAndSchedule();
    expect(pausedEval.scheduledAlarmName).toBeNull();
    expect(pausedEval.scheduledBoundaryAlarmName).not.toBeNull();
    const boundaryAlarmName = pausedEval.scheduledBoundaryAlarmName ?? "";
    expect(pausedEval.nextBoundaryWakeupAtMs).toBe(localTimeMs(27, 13, 30));

    // Boundary alarm fires at 13:30 -> immediate reload + schedule jittered refresh
    currentNowMs = localTimeMs(27, 13, 30);
    const wakeupResult = await coordinator.handleAlarm(boundaryAlarmName);
    expect(wakeupResult.outcome).toBe("reloaded");
    if (wakeupResult.outcome === "reloaded") {
      expect(wakeupResult.tabId).toBe(12);
      expect(wakeupResult.evaluation.scheduledAlarmName).toBe("orders-refresh:12");
      expect(wakeupResult.evaluation.scheduledBoundaryAlarmName).toBeNull();
      expect(wakeupResult.evaluation.healthStatus.tierSchedules.sameDay.active).toBe(true);
    }
    expect(fakeChrome.reloadCalls).toEqual([12]);
    const activeAlarms = await fakeAlarms.api.getAll();
    expect(activeAlarms.map((a) => a.name)).toEqual(["orders-refresh:12"]);
    expect(activeAlarms[0]?.scheduledTime).toBe(currentNowMs + 60_000);

    // When 14:00 arrives and the tab refresh alarm fires outside window, pause cleanly and set next day 13:30 wakeup
    currentNowMs = localTimeMs(27, 14, 0);
    const endWindowResult = await coordinator.handleAlarm("orders-refresh:12");
    expect(endWindowResult.outcome).toBe("paused-outside-schedule");
    expect(fakeChrome.reloadCalls).toEqual([12]);
    const postWindowAlarms = await fakeAlarms.api.getAll();
    expect(postWindowAlarms).toHaveLength(1);
    expect(postWindowAlarms[0]?.name).toBe(boundaryAlarmName);
    expect(postWindowAlarms[0]?.scheduledTime).toBe(localTimeMs(28, 13, 30));
  });

  it("[EDGE-HYB-03] defers schedule-boundary wakeup reload under Idle Guard when seller interacted with active Orders tab 10s ago", async () => {
    function localTimeMs(day: number, hour: number, minute: number, second = 0): number {
      return new Date(2026, 10, day, hour, minute, second, 0).getTime();
    }

    let currentNowMs = localTimeMs(27, 13, 0, 0);
    const fakeStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeMonitoringConfig({
        instantOrderEnabled: false,
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
        sameDayStartTime: "13:30",
        sameDayEndTime: "14:00",
        idleGuardSeconds: 30,
        refreshIntervalSeconds: 60,
      }),
      [STORAGE_KEYS.healthStatus]: {
        monitoringEnabled: true,
        ordersTabOpen: true,
        sessionState: "authenticated",
        lastCheckAtMs: null,
        lastRefreshDeferredByIdleGuard: false,
        telegram: {
          status: "unconfigured",
          lastAttemptAtMs: null,
          lastSuccessAtMs: null,
          lastErrorMessage: null,
        },
      },
    });
    const fakeAlarms = createFakeAlarmsApi(() => currentNowMs);
    const fakeChrome = createFakeChromeTabsHarness({
      initialTabs: [
        {
          id: 12,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: true,
          autoDiscardable: true,
        },
      ],
      initialWindows: [{ id: 1, focused: true }],
    });

    const coordinator = createTabRefreshCoordinator({
      storage: createChromeLocalStorageAdapter(fakeStorage.area),
      tabs: createChromeTabsAdapter({
        tabs: fakeChrome.tabsApi,
        windows: fakeChrome.windowsApi,
      }),
      alarms: createAlarmsAdapter(fakeAlarms.api),
      badge: createChromeActionBadgeAdapter(fakeChrome.actionApi),
      nowMs: () => currentNowMs,
      random: () => 0.5,
    });

    const pausedEval = await coordinator.registerAndSchedule();
    const boundaryAlarmName = pausedEval.scheduledBoundaryAlarmName ?? "";
    expect(boundaryAlarmName).not.toBe("");

    // Seller interacts 10s before 13:30 boundary
    coordinator.recordUserInteraction(12, localTimeMs(27, 13, 29, 50));

    // Boundary alarm fires at 13:30:00 -> deferred for remaining 20s
    currentNowMs = localTimeMs(27, 13, 30, 0);
    const deferredResult = await coordinator.handleAlarm(boundaryAlarmName);
    expect(deferredResult.outcome).toBe("deferred-idle-guard");
    if (deferredResult.outcome === "deferred-idle-guard") {
      expect(deferredResult.tabId).toBe(12);
      expect(deferredResult.remainingIdleGuardMs).toBe(20_000);
      expect(deferredResult.nextCheckAtMs).toBe(currentNowMs + 20_000);
      expect(deferredResult.evaluation.healthStatus.lastRefreshDeferredByIdleGuard).toBe(true);
    }
    expect(fakeChrome.reloadCalls).toHaveLength(0);

    const deferredHealth = HealthStatusSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.healthStatus),
    );
    expect(deferredHealth.lastRefreshDeferredByIdleGuard).toBe(true);

    const deferredAlarm = await fakeAlarms.api.get("orders-refresh:12");
    expect(deferredAlarm?.scheduledTime).toBe(currentNowMs + 20_000);

    // 20s later, deferred refresh fires and reloads cleanly, clearing Idle Guard deferral flag
    currentNowMs += 20_000;
    const reloadedResult = await coordinator.handleAlarm("orders-refresh:12");
    expect(reloadedResult.outcome).toBe("reloaded");
    expect(fakeChrome.reloadCalls).toEqual([12]);
    const postReloadHealth = HealthStatusSchema.parse(
      fakeStorage.store.get(STORAGE_KEYS.healthStatus),
    );
    expect(postReloadHealth.lastRefreshDeferredByIdleGuard).toBe(false);
  });

  it("preserves pending transition alarms when evaluateHealth() runs across schedule boundaries and handles closed Orders tabs cleanly on boundary wakeup", async () => {
    function localTimeMs(day: number, hour: number, minute: number, second = 0): number {
      return new Date(2026, 10, day, hour, minute, second, 0).getTime();
    }

    // Subcase A: evaluateHealth() right at window open (13:30:02) before boundary alarm fires
    // must NOT delete the pending boundary alarm, and evaluateHealth() right after window end
    // (14:00:05) must NOT delete the pending refresh alarm before it transitions to boundary wakeup.
    let currentNowMs = localTimeMs(27, 13, 0, 0);
    const raceStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeMonitoringConfig({
        instantOrderEnabled: false,
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
        sameDayStartTime: "13:30",
        sameDayEndTime: "14:00",
        refreshIntervalSeconds: 60,
      }),
      [STORAGE_KEYS.healthStatus]: {
        monitoringEnabled: true,
        ordersTabOpen: true,
        sessionState: "authenticated",
        lastCheckAtMs: null,
        lastRefreshDeferredByIdleGuard: false,
        telegram: {
          status: "unconfigured",
          lastAttemptAtMs: null,
          lastSuccessAtMs: null,
          lastErrorMessage: null,
        },
      },
    });
    const raceAlarms = createFakeAlarmsApi(() => currentNowMs);
    const raceChrome = createFakeChromeTabsHarness({
      initialTabs: [
        {
          id: 12,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: true,
        },
      ],
    });
    const raceCoordinator = createTabRefreshCoordinator({
      storage: createChromeLocalStorageAdapter(raceStorage.area),
      tabs: createChromeTabsAdapter({
        tabs: raceChrome.tabsApi,
        windows: raceChrome.windowsApi,
      }),
      alarms: createAlarmsAdapter(raceAlarms.api),
      badge: createChromeActionBadgeAdapter(raceChrome.actionApi),
      nowMs: () => currentNowMs,
      random: () => 0.5,
    });

    const initialEval = await raceCoordinator.registerAndSchedule();
    const boundaryAlarmName = initialEval.scheduledBoundaryAlarmName ?? "";
    expect(boundaryAlarmName).not.toBe("");

    // Window just opened (13:30:02) before Chrome dispatches boundary alarm -> evaluateHealth() preserves it
    currentNowMs = localTimeMs(27, 13, 30, 2);
    const healthAtOpen = await raceCoordinator.evaluateHealth();
    expect(healthAtOpen.anyTierActive).toBe(true);
    expect(healthAtOpen.scheduledBoundaryAlarmName).toBe(boundaryAlarmName);
    expect(await raceAlarms.api.get(boundaryAlarmName)).toBeDefined();

    // Boundary alarm fires -> reloads immediately and schedules 60s refresh
    const openWakeup = await raceCoordinator.handleAlarm(boundaryAlarmName);
    expect(openWakeup.outcome).toBe("reloaded");
    expect(raceChrome.reloadCalls).toEqual([12]);

    // Advance to 13:59:30 -> reload schedules orders-refresh:12 for 14:00:30
    currentNowMs = localTimeMs(27, 13, 59, 30);
    const preEndReload = await raceCoordinator.handleAlarm("orders-refresh:12");
    expect(preEndReload.outcome).toBe("reloaded");
    expect((await raceAlarms.api.get("orders-refresh:12"))?.scheduledTime).toBe(
      localTimeMs(27, 14, 0, 30),
    );

    // At 14:00:05 (after window close, before 14:00:30 tick), evaluateHealth() must preserve orders-refresh:12
    currentNowMs = localTimeMs(27, 14, 0, 5);
    const healthAtClose = await raceCoordinator.evaluateHealth();
    expect(healthAtClose.anyTierActive).toBe(false);
    expect(healthAtClose.scheduledAlarmName).toBe("orders-refresh:12");
    expect(await raceAlarms.api.get("orders-refresh:12")).toBeDefined();

    // At 14:00:30, orders-refresh:12 fires, skips reload, and arms tomorrow's 13:30 boundary alarm
    currentNowMs = localTimeMs(27, 14, 0, 30);
    const endTransition = await raceCoordinator.handleAlarm("orders-refresh:12");
    expect(endTransition.outcome).toBe("paused-outside-schedule");
    expect(raceChrome.reloadCalls).toEqual([12, 12]);
    const armedBoundary = await raceAlarms.api.get(boundaryAlarmName);
    expect(armedBoundary?.scheduledTime).toBe(localTimeMs(28, 13, 30, 0));

    // Subcase B: closed Orders tab mid-reload on boundary wakeup falls back cleanly without chrome.tabs.create
    let closedNowMs = localTimeMs(27, 13, 0, 0);
    const closedStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeMonitoringConfig({
        instantOrderEnabled: false,
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
        sameDayStartTime: "13:30",
        sameDayEndTime: "14:00",
        refreshIntervalSeconds: 60,
      }),
    });
    const closedAlarms = createFakeAlarmsApi(() => closedNowMs);
    const closedChrome = createFakeChromeTabsHarness({
      initialTabs: [
        {
          id: 42,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: true,
          autoDiscardable: true,
        },
        {
          id: 43,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: true,
        },
      ],
      failReloadForTabIds: [42],
    });
    const closedCoordinator = createTabRefreshCoordinator({
      storage: createChromeLocalStorageAdapter(closedStorage.area),
      tabs: createChromeTabsAdapter({
        tabs: closedChrome.tabsApi,
        windows: closedChrome.windowsApi,
      }),
      alarms: createAlarmsAdapter(closedAlarms.api),
      badge: createChromeActionBadgeAdapter(closedChrome.actionApi),
      nowMs: () => closedNowMs,
      random: () => 0.5,
    });

    const closedPaused = await closedCoordinator.registerAndSchedule();
    const closedBoundaryName = closedPaused.scheduledBoundaryAlarmName ?? "";
    expect(closedBoundaryName).not.toBe("");

    closedNowMs = localTimeMs(27, 13, 30, 0);
    const closedFallback = await closedCoordinator.handleAlarm(closedBoundaryName);
    expect(closedFallback.outcome).toBe("tab-closed-fallback");
    if (closedFallback.outcome === "tab-closed-fallback") {
      expect(closedFallback.closedTabId).toBe(42);
      expect(closedFallback.fallbackTabId).toBe(43);
    }
    expect(closedChrome.createCalls).toHaveLength(0);
    expect(await closedAlarms.api.get(closedBoundaryName)).toBeUndefined();
    expect(await closedAlarms.api.get("orders-refresh:43")).toBeDefined();
  });

  it("[ERR-HYB-03] handles schedule-boundary alarm cleanly without reloading when monitoring was disabled or session expired before wakeup", async () => {
    function localTimeMs(day: number, hour: number, minute: number): number {
      return new Date(2026, 10, day, hour, minute, 0, 0).getTime();
    }

    // Subcase A: monitoringEnabled toggled to false before 13:30 wakeup
    let currentNowMs = localTimeMs(27, 13, 0);
    const disabledStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeMonitoringConfig({
        instantOrderEnabled: false,
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
        sameDayStartTime: "13:30",
        sameDayEndTime: "14:00",
      }),
      [STORAGE_KEYS.healthStatus]: {
        monitoringEnabled: true,
        ordersTabOpen: true,
        sessionState: "authenticated",
        lastCheckAtMs: null,
        lastRefreshDeferredByIdleGuard: false,
        telegram: {
          status: "unconfigured",
          lastAttemptAtMs: null,
          lastSuccessAtMs: null,
          lastErrorMessage: null,
        },
      },
    });
    const disabledAlarms = createFakeAlarmsApi(() => currentNowMs);
    const disabledChrome = createFakeChromeTabsHarness({
      initialTabs: [
        {
          id: 12,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: true,
        },
      ],
    });
    const disabledCoordinator = createTabRefreshCoordinator({
      storage: createChromeLocalStorageAdapter(disabledStorage.area),
      tabs: createChromeTabsAdapter({
        tabs: disabledChrome.tabsApi,
        windows: disabledChrome.windowsApi,
      }),
      alarms: createAlarmsAdapter(disabledAlarms.api),
      badge: createChromeActionBadgeAdapter(disabledChrome.actionApi),
      nowMs: () => currentNowMs,
    });

    const initialDisabledEval = await disabledCoordinator.registerAndSchedule();
    const boundaryAlarmName = initialDisabledEval.scheduledBoundaryAlarmName ?? "";
    expect(boundaryAlarmName).not.toBe("");

    await disabledStorage.area.set({
      [STORAGE_KEYS.config]: makeMonitoringConfig({
        monitoringEnabled: false,
        instantOrderEnabled: false,
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
        sameDayStartTime: "13:30",
        sameDayEndTime: "14:00",
      }),
    });

    currentNowMs = localTimeMs(27, 13, 30);
    const disabledResult = await disabledCoordinator.handleAlarm(boundaryAlarmName);
    expect(disabledResult.outcome).toBe("monitoring-disabled");
    expect(disabledChrome.reloadCalls).toHaveLength(0);
    expect(await disabledAlarms.api.getAll()).toHaveLength(0);
    const storedDisabledHealth = HealthStatusSchema.parse(
      disabledStorage.store.get(STORAGE_KEYS.healthStatus),
    );
    expect(storedDisabledHealth.monitoringEnabled).toBe(false);

    // Subcase B: session transitioned to expired before 13:30 wakeup
    currentNowMs = localTimeMs(27, 13, 0);
    const expiredStorage = createFakeStorageArea({
      [STORAGE_KEYS.config]: makeMonitoringConfig({
        instantOrderEnabled: false,
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
        sameDayStartTime: "13:30",
        sameDayEndTime: "14:00",
      }),
      [STORAGE_KEYS.healthStatus]: {
        monitoringEnabled: true,
        ordersTabOpen: true,
        sessionState: "authenticated",
        lastCheckAtMs: null,
        lastRefreshDeferredByIdleGuard: false,
        telegram: {
          status: "unconfigured",
          lastAttemptAtMs: null,
          lastSuccessAtMs: null,
          lastErrorMessage: null,
        },
      },
    });
    const expiredAlarms = createFakeAlarmsApi(() => currentNowMs);
    const expiredChrome = createFakeChromeTabsHarness({
      initialTabs: [
        {
          id: 12,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
          windowId: 1,
          active: false,
          autoDiscardable: true,
        },
      ],
    });
    const expiredCoordinator = createTabRefreshCoordinator({
      storage: createChromeLocalStorageAdapter(expiredStorage.area),
      tabs: createChromeTabsAdapter({
        tabs: expiredChrome.tabsApi,
        windows: expiredChrome.windowsApi,
      }),
      alarms: createAlarmsAdapter(expiredAlarms.api),
      badge: createChromeActionBadgeAdapter(expiredChrome.actionApi),
      nowMs: () => currentNowMs,
    });

    const initialExpiredEval = await expiredCoordinator.registerAndSchedule();
    const expiredBoundaryName = initialExpiredEval.scheduledBoundaryAlarmName ?? "";
    expect(expiredBoundaryName).not.toBe("");

    await expiredCoordinator.pauseForSessionExpired();
    // Simulate a leftover boundary alarm still firing at 13:30
    await expiredAlarms.api.create(expiredBoundaryName, {
      when: localTimeMs(27, 13, 30),
    });

    currentNowMs = localTimeMs(27, 13, 30);
    const expiredResult = await expiredCoordinator.handleAlarm(expiredBoundaryName);
    expect(expiredResult.outcome).toBe("paused-session-expired");
    expect(expiredChrome.reloadCalls).toHaveLength(0);
    expect(await expiredAlarms.api.getAll()).toHaveLength(0);
    expect(expiredChrome.getBadge().text).toBe("!");
    const storedExpiredHealth = HealthStatusSchema.parse(
      expiredStorage.store.get(STORAGE_KEYS.healthStatus),
    );
    expect(storedExpiredHealth.sessionState).toBe("expired");
  });
});
