import { z } from "zod";
import {
  createAlarmsAdapter,
  type ChromeAlarmsApi,
} from "../adapters/chrome-alarms.js";
import {
  createChromeNotificationsAdapter,
  type ChromeNotificationsApi,
} from "../adapters/chrome-notifications.js";
import {
  AudioCueSchema,
  createOffscreenAudioController,
  OFFSCREEN_AUDIO_MESSAGE_TYPE,
  type ChromeOffscreenApi,
  type ChromeRuntimeAudioMessenger,
  type OffscreenAudioController,
} from "../adapters/chrome-offscreen.js";
import {
  createSellerRegionPermissionsAdapter,
  type ChromePermissionsApi,
  type ChromeScriptingApi,
  type SellerRegionPermissionsAdapter,
} from "../adapters/chrome-permissions.js";
import {
  createChromeLocalStorageAdapter,
  type ChromeStorageLocalArea,
} from "../adapters/chrome-storage.js";
import {
  createChromeActionBadgeAdapter,
  createChromeTabsAdapter,
  type ChromeActionApi,
  type ChromeTabsApi,
  type ChromeWindowsApi,
  type TrackedTabInfo,
} from "../adapters/chrome-tabs.js";
import {
  DOM_FALLBACK_RUNTIME_TYPE,
  INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
  InterceptedPayloadSchema,
  USER_INTERACTION_RUNTIME_TYPE,
} from "../content/isolated-bridge.js";
import {
  BRIDGE_PROTOCOL_SOURCE,
  BRIDGE_PROTOCOL_VERSION,
} from "../content/main-intercept.js";
import { loadValidatedConfig } from "../core/config.js";
import {
  CONFIG_BOUNDS,
  DEFAULT_SELLER_REGION_ID,
  SELLER_REGIONS,
  SellerRegionIdSchema,
  STORAGE_KEYS,
  type SellerRegionId,
} from "../core/contracts.js";
import {
  extractSellerCenterRegion,
  extractSellerSigninRegion,
} from "../core/shopee-parser.js";
import type { FetchLike } from "../core/telegram-client.js";
import { createEventPipeline, type EventPipeline } from "./event-pipeline.js";
import {
  createNotificationRouter,
  type MonitoredTabTarget,
  type NotificationRouter,
  type NotificationTabNavigator,
  type NotificationTargetKind,
} from "./notification-router.js";
import {
  createTabRefreshCoordinator,
  ORDERS_REFRESH_ALARM_PREFIX,
  type TabRefreshCoordinator,
} from "./tab-refresh-coordinator.js";
import {
  createTelegramDispatcher,
  TELEGRAM_RETRY_ALARM_PREFIX,
  type TelegramDispatcher,
} from "./telegram-dispatcher.js";

export const GET_HEALTH_STATUS_MESSAGE_TYPE = "ssn:get-health-status" as const;
export const TEST_DESKTOP_AUDIO_MESSAGE_TYPE = "ssn:test-desktop-audio" as const;
export const PREVIEW_AUDIO_MESSAGE_TYPE = "ssn:preview-audio" as const;
export const TEST_TELEGRAM_MESSAGE_TYPE = "ssn:test-telegram" as const;
export const RECONCILE_PERMISSIONS_MESSAGE_TYPE = "ssn:reconcile-permissions" as const;

export interface ChromeEventSource<TListener> {
  addListener(listener: TListener): void;
  removeListener?(listener: TListener): void;
}

export interface ChromeStorageChangeEntry {
  oldValue?: unknown;
  newValue?: unknown;
}

export interface ChromeStorageChangedArea {
  addListener(
    listener: (
      changes: Record<string, ChromeStorageChangeEntry>,
      areaName: string,
    ) => void,
  ): void;
  removeListener?(
    listener: (
      changes: Record<string, ChromeStorageChangeEntry>,
      areaName: string,
    ) => void,
  ): void;
}

export interface ChromeTabsEventsApi {
  onUpdated?: ChromeEventSource<
    (
      tabId: number,
      changeInfo: { url?: string; status?: string },
      tab: TrackedTabInfo,
    ) => void
  >;
  onRemoved?: ChromeEventSource<(tabId: number) => void>;
  onCreated?: ChromeEventSource<(tab: TrackedTabInfo) => void>;
  onActivated?: ChromeEventSource<(activeInfo: { tabId: number; windowId: number }) => void>;
}

export interface ChromeAlarmsEventsApi {
  onAlarm?: ChromeEventSource<(alarm: { name: string }) => void>;
}

export interface RuntimeMessageSenderInfo {
  tab?: {
    id?: number;
    url?: string;
  };
}

export type RuntimeMessageListener = (
  message: unknown,
  sender: RuntimeMessageSenderInfo,
  sendResponse: (response?: unknown) => void,
) => boolean | undefined;

export interface ChromeRuntimeLifecycleApi {
  onMessage?: ChromeEventSource<RuntimeMessageListener>;
  onInstalled?: ChromeEventSource<() => void>;
  onStartup?: ChromeEventSource<() => void>;
}

export interface ServiceWorkerDependencies {
  storageLocal?: ChromeStorageLocalArea;
  storageOnChanged?: ChromeStorageChangedArea;
  tabs?: ChromeTabsApi & ChromeTabsEventsApi;
  windows?: ChromeWindowsApi;
  action?: ChromeActionApi;
  alarms?: ChromeAlarmsApi & ChromeAlarmsEventsApi;
  notifications?: ChromeNotificationsApi;
  offscreen?: ChromeOffscreenApi;
  runtime?: ChromeRuntimeAudioMessenger & ChromeRuntimeLifecycleApi;
  permissions?: ChromePermissionsApi;
  scripting?: ChromeScriptingApi;
  fetchImpl?: FetchLike;
  nowMs?: () => number;
  random?: () => number;
  iconUrl?: string;
}

export interface ServiceWorkerHandle {
  ready: Promise<void>;
  eventPipeline: EventPipeline;
  tabRefreshCoordinator: TabRefreshCoordinator;
  telegramDispatcher: TelegramDispatcher;
  notificationRouter: NotificationRouter;
  audioController: OffscreenAudioController;
  permissionsAdapter: SellerRegionPermissionsAdapter;
  handleRuntimeMessage(
    message: unknown,
    sender?: RuntimeMessageSenderInfo,
  ): Promise<unknown>;
  dispose(): void;
}

const BridgeRuntimeCommandSchema = z.discriminatedUnion("type", [
  z.object({
    source: z.literal(BRIDGE_PROTOCOL_SOURCE),
    protocolVersion: z.literal(BRIDGE_PROTOCOL_VERSION),
    type: z.literal(INTERCEPTED_PAYLOAD_RUNTIME_TYPE),
    payload: InterceptedPayloadSchema,
  }),
  z.object({
    source: z.literal(BRIDGE_PROTOCOL_SOURCE),
    protocolVersion: z.literal(BRIDGE_PROTOCOL_VERSION),
    type: z.literal(DOM_FALLBACK_RUNTIME_TYPE),
    payload: z.record(z.unknown()),
  }),
  z.object({
    source: z.literal(BRIDGE_PROTOCOL_SOURCE),
    protocolVersion: z.literal(BRIDGE_PROTOCOL_VERSION),
    type: z.literal(USER_INTERACTION_RUNTIME_TYPE),
    timestampMs: z.number().int().nonnegative(),
    pageUrl: z.string(),
  }),
]);

const UiRuntimeCommandSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal(GET_HEALTH_STATUS_MESSAGE_TYPE),
  }),
  z.object({
    type: z.literal(TEST_DESKTOP_AUDIO_MESSAGE_TYPE),
    regionId: SellerRegionIdSchema.optional(),
  }),
  z.object({
    type: z.literal(PREVIEW_AUDIO_MESSAGE_TYPE),
    cue: AudioCueSchema,
    volumePercent: z
      .number()
      .min(CONFIG_BOUNDS.volume.min)
      .max(CONFIG_BOUNDS.volume.max)
      .optional(),
    repeatCount: z
      .number()
      .int()
      .min(CONFIG_BOUNDS.repeats.min)
      .max(CONFIG_BOUNDS.repeats.max)
      .optional(),
  }),
  z.object({
    type: z.literal(TEST_TELEGRAM_MESSAGE_TYPE),
  }),
  z.object({
    type: z.literal(RECONCILE_PERMISSIONS_MESSAGE_TYPE),
  }),
]);

function normalizeTabRecord(tab: chrome.tabs.Tab): TrackedTabInfo | null {
  if (typeof tab.id !== "number" || typeof tab.url !== "string") {
    return null;
  }
  return {
    id: tab.id,
    url: tab.url,
    windowId: typeof tab.windowId === "number" ? tab.windowId : -1,
    active: Boolean(tab.active),
    autoDiscardable: tab.autoDiscardable,
    discarded: tab.discarded,
  };
}

function createDefaultTabsWithEvents(): ChromeTabsApi & ChromeTabsEventsApi {
  return {
    async query(queryInfo) {
      const results = await chrome.tabs.query(queryInfo);
      const normalized: TrackedTabInfo[] = [];
      for (const tab of results) {
        const mapped = normalizeTabRecord(tab);
        if (mapped) {
          normalized.push(mapped);
        }
      }
      return normalized;
    },
    async get(tabId) {
      try {
        const tab = await chrome.tabs.get(tabId);
        return normalizeTabRecord(tab) ?? undefined;
      } catch {
        return undefined;
      }
    },
    async update(tabId, updateProperties) {
      const updated = await chrome.tabs.update(tabId, updateProperties);
      return updated ? (normalizeTabRecord(updated) ?? undefined) : undefined;
    },
    async reload(tabId, reloadProperties) {
      if (reloadProperties !== undefined) {
        await chrome.tabs.reload(tabId, reloadProperties);
        return;
      }
      await chrome.tabs.reload(tabId);
    },
    async create(createProperties) {
      const created = await chrome.tabs.create(createProperties);
      return normalizeTabRecord(created) ?? undefined;
    },
    onUpdated: {
      addListener(listener) {
        chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
          const mapped = normalizeTabRecord(tab);
          if (!mapped) {
            return;
          }
          listener(tabId, { url: changeInfo.url, status: changeInfo.status }, mapped);
        });
      },
    },
    onRemoved: {
      addListener(listener) {
        chrome.tabs.onRemoved.addListener((tabId) => {
          listener(tabId);
        });
      },
    },
    onCreated: {
      addListener(listener) {
        chrome.tabs.onCreated.addListener((tab) => {
          const mapped = normalizeTabRecord(tab);
          if (mapped) {
            listener(mapped);
          }
        });
      },
    },
    onActivated: {
      addListener(listener) {
        chrome.tabs.onActivated.addListener((activeInfo) => {
          listener({ tabId: activeInfo.tabId, windowId: activeInfo.windowId });
        });
      },
    },
  };
}

function createDefaultWindowsApi(): ChromeWindowsApi {
  return {
    async get(windowId) {
      try {
        const win = await chrome.windows.get(windowId);
        if (typeof win.id !== "number") {
          return undefined;
        }
        return { id: win.id, focused: Boolean(win.focused) };
      } catch {
        return undefined;
      }
    },
    async update(windowId, updateInfo) {
      const win = await chrome.windows.update(windowId, updateInfo);
      if (typeof win.id !== "number") {
        return undefined;
      }
      return { id: win.id, focused: Boolean(win.focused) };
    },
  };
}

function createDefaultRuntimeWithLifecycle(): ChromeRuntimeAudioMessenger &
  ChromeRuntimeLifecycleApi {
  const getContextsFn =
    typeof chrome !== "undefined" && chrome.runtime
      ? Reflect.get(chrome.runtime, "getContexts")
      : undefined;

  return {
    getURL: (path) => chrome.runtime.getURL(path),
    sendMessage: (message) => chrome.runtime.sendMessage(message),
    getContexts:
      typeof getContextsFn === "function"
        ? async (filter) => {
            const raw = await Promise.resolve(
              Reflect.apply(getContextsFn, chrome.runtime, [filter]),
            );
            const parsed = z
              .array(
                z.object({
                  contextType: z.string().optional(),
                  documentUrl: z.string().optional(),
                }),
              )
              .safeParse(raw);
            return parsed.success ? parsed.data : [];
          }
        : undefined,
    onMessage: {
      addListener(listener) {
        chrome.runtime.onMessage.addListener((message, sender, sendResponse) =>
          listener(
            message,
            {
              tab: sender.tab
                ? { id: sender.tab.id, url: sender.tab.url }
                : undefined,
            },
            sendResponse,
          ),
        );
      },
    },
    onInstalled: {
      addListener(listener) {
        chrome.runtime.onInstalled.addListener(() => {
          listener();
        });
      },
    },
    onStartup: {
      addListener(listener) {
        chrome.runtime.onStartup.addListener(() => {
          listener();
        });
      },
    },
  };
}

function createDefaultAlarmsWithEvents(): ChromeAlarmsApi & ChromeAlarmsEventsApi {
  return {
    create: (name, alarmInfo) => chrome.alarms.create(name, alarmInfo),
    clear: (name) => chrome.alarms.clear(name),
    get: (name) => chrome.alarms.get(name),
    getAll: () => chrome.alarms.getAll(),
    onAlarm: {
      addListener(listener) {
        chrome.alarms.onAlarm.addListener((alarm) => {
          listener({ name: alarm.name });
        });
      },
    },
  };
}

function tabMatchesNotificationTarget(
  tabUrl: string,
  kind: NotificationTargetKind,
): boolean {
  try {
    const parsed = new URL(tabUrl);
    const pathname = parsed.pathname.toLowerCase();
    if (kind === "incoming-chat") {
      return pathname.startsWith("/webchat");
    }
    if (kind === "session-expired") {
      return (
        pathname.includes("/account/signin") ||
        pathname === "/portal/sale/order" ||
        pathname === "/portal/sale/order/" ||
        pathname.startsWith("/webchat")
      );
    }
    return pathname === "/portal/sale/order" || pathname === "/portal/sale/order/";
  } catch {
    return false;
  }
}

function createTabNavigator(
  tabsApi: ChromeTabsApi,
  windowsApi: ChromeWindowsApi,
): NotificationTabNavigator {
  return {
    async findMatchingTab(
      kind: NotificationTargetKind,
      regionId: SellerRegionId,
    ): Promise<MonitoredTabTarget | null> {
      const regionTabs = await tabsApi.query({
        url: SELLER_REGIONS[regionId].originPattern,
      });
      const matches = regionTabs.filter((tab) =>
        tabMatchesNotificationTarget(tab.url, kind),
      );
      const chosen = matches.find((tab) => tab.active) ?? matches[0];
      if (!chosen) {
        return null;
      }
      return {
        tabId: chosen.id,
        windowId: chosen.windowId,
        regionId,
        url: chosen.url,
      };
    },

    async focusTab(target: MonitoredTabTarget): Promise<void> {
      if (windowsApi.update && target.windowId >= 0) {
        await windowsApi.update(target.windowId, { focused: true });
      }
      const updated = await tabsApi.update(target.tabId, { active: true });
      if (!updated) {
        throw new Error(`Tab ${target.tabId} no longer exists`);
      }
    },

    async openUrlInFocusedWindow(url: string): Promise<void> {
      if (!tabsApi.create) {
        return;
      }
      const created = await tabsApi.create({ url, active: true });
      if (created && windowsApi.update && created.windowId >= 0) {
        await windowsApi.update(created.windowId, { focused: true });
      }
    },
  };
}

function isHandledRuntimeMessage(message: unknown): boolean {
  if (typeof message !== "object" || message === null) {
    return false;
  }
  const typeValue = Reflect.get(message, "type");
  if (typeValue === OFFSCREEN_AUDIO_MESSAGE_TYPE) {
    return false;
  }
  if (BridgeRuntimeCommandSchema.safeParse(message).success) {
    return true;
  }
  return UiRuntimeCommandSchema.safeParse(message).success;
}

export function initServiceWorker(
  deps: ServiceWorkerDependencies = {},
): ServiceWorkerHandle {
  const storage = createChromeLocalStorageAdapter(deps.storageLocal);
  const nowMs = deps.nowMs ?? (() => Date.now());
  const random = deps.random ?? (() => Math.random());

  const tabsWithEvents = deps.tabs ?? createDefaultTabsWithEvents();
  const windowsApi = deps.windows ?? createDefaultWindowsApi();
  const alarmsWithEvents = deps.alarms ?? createDefaultAlarmsWithEvents();
  const runtimeWithLifecycle = deps.runtime ?? createDefaultRuntimeWithLifecycle();

  const tabsAdapter = createChromeTabsAdapter({
    tabs: tabsWithEvents,
    windows: windowsApi,
  });
  const alarmsAdapter = createAlarmsAdapter(alarmsWithEvents);
  const badgeAdapter = createChromeActionBadgeAdapter(deps.action);
  const notificationsAdapter = createChromeNotificationsAdapter(deps.notifications);

  const audioController = createOffscreenAudioController({
    offscreen: deps.offscreen,
    runtime: runtimeWithLifecycle,
    storage,
    nowMs,
  });

  const telegramDispatcher = createTelegramDispatcher({
    storage,
    alarms: alarmsAdapter,
    fetchImpl: deps.fetchImpl,
    nowMs,
  });

  const notificationRouter = createNotificationRouter({
    notifications: notificationsAdapter,
    tabNavigator: createTabNavigator(tabsWithEvents, windowsApi),
    storage,
    nowMs,
    iconUrl: deps.iconUrl,
  });

  const tabRefreshCoordinator = createTabRefreshCoordinator({
    storage,
    tabs: tabsAdapter,
    alarms: alarmsAdapter,
    badge: badgeAdapter,
    nowMs,
    random,
  });

  const permissionsAdapter = createSellerRegionPermissionsAdapter({
    storage,
    permissions: deps.permissions,
    scripting: deps.scripting,
    nowMs,
  });

  const eventPipeline = createEventPipeline({
    storage,
    notifications: notificationRouter,
    audio: audioController,
    telegram: telegramDispatcher,
    sessionCoordinator: tabRefreshCoordinator,
    tabs: tabsAdapter,
    nowMs,
  });

  let ready: Promise<void> = Promise.resolve();

  async function runStartupSync(): Promise<void> {
    try {
      await permissionsAdapter.reconcileSellerRegionPermissions();
    } catch {
      // Keep core monitoring resilient if optional region reconciliation fails.
    }
    try {
      await tabRefreshCoordinator.registerAndSchedule();
    } catch {
      // Avoid unhandled rejection on SW boot if tabs API is transiently unavailable.
    }
  }

  function resolveSenderFallbackRegion(
    payload: Record<string, unknown>,
    senderTabUrl: string | undefined,
  ): SellerRegionId | undefined {
    const senderRegion = senderTabUrl ? extractSellerCenterRegion(senderTabUrl) : null;
    if (!senderRegion) {
      return undefined;
    }
    const candidateFields = [payload["url"], payload["requestUrl"], payload["pageUrl"]];
    const hasAbsoluteUrl = candidateFields.some(
      (value) => typeof value === "string" && value.trim().length > 0 && !value.trim().startsWith("/"),
    );
    return hasAbsoluteUrl ? undefined : senderRegion;
  }

  async function handleRuntimeMessage(
    message: unknown,
    sender: RuntimeMessageSenderInfo = {},
  ): Promise<unknown> {
    await ready;

    const bridgeParsed = BridgeRuntimeCommandSchema.safeParse(message);
    if (bridgeParsed.success) {
      if (bridgeParsed.data.type === USER_INTERACTION_RUNTIME_TYPE) {
        if (typeof sender.tab?.id === "number") {
          tabRefreshCoordinator.recordUserInteraction(
            sender.tab.id,
            bridgeParsed.data.timestampMs,
          );
        }
        return { ok: true };
      }

      const fallbackRegionId = resolveSenderFallbackRegion(
        bridgeParsed.data.payload,
        sender.tab?.url,
      );
      const result = await eventPipeline.ingestRuntimeMessage(bridgeParsed.data, {
        tabId: sender.tab?.id,
        ...(fallbackRegionId ? { regionId: fallbackRegionId } : {}),
      });
      return {
        ok: result.outcome !== "storage-error",
        result,
      };
    }

    const uiParsed = UiRuntimeCommandSchema.safeParse(message);
    if (!uiParsed.success) {
      return { ok: false, error: "Unsupported runtime message." };
    }

    switch (uiParsed.data.type) {
      case GET_HEALTH_STATUS_MESSAGE_TYPE: {
        const evaluation = await tabRefreshCoordinator.evaluateHealth();
        return {
          ok: true,
          healthStatus: evaluation.healthStatus,
          evaluation,
        };
      }

      case TEST_DESKTOP_AUDIO_MESSAGE_TYPE: {
        const config = await loadValidatedConfig(storage, { nowMs });
        const regionId =
          uiParsed.data.regionId ??
          config.enabledRegions[0] ??
          DEFAULT_SELLER_REGION_ID;

        const [desktopSettled, audioSettled] = await Promise.allSettled([
          notificationRouter.notifyTest(regionId),
          audioController.playCue({
            cue: "instant-order",
            volumePercent: config.instantOrderVolume,
            repeatCount: config.instantOrderRepeats,
          }),
        ]);

        const desktopOk = desktopSettled.status === "fulfilled";
        const audioOk =
          audioSettled.status === "fulfilled" && audioSettled.value.ok;

        const errors: string[] = [];
        if (desktopSettled.status === "rejected") {
          errors.push(
            desktopSettled.reason instanceof Error
              ? desktopSettled.reason.message
              : String(desktopSettled.reason),
          );
        }
        if (audioSettled.status === "rejected") {
          errors.push(
            audioSettled.reason instanceof Error
              ? audioSettled.reason.message
              : String(audioSettled.reason),
          );
        } else if (!audioSettled.value.ok && audioSettled.value.error) {
          errors.push(audioSettled.value.error);
        }

        return {
          ok: desktopOk && audioOk,
          notificationId: desktopOk ? desktopSettled.value : null,
          audioResult:
            audioSettled.status === "fulfilled"
              ? audioSettled.value
              : { ok: false, played: false, error: errors[errors.length - 1] },
          ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
        };
      }

      case PREVIEW_AUDIO_MESSAGE_TYPE: {
        const config = await loadValidatedConfig(storage, { nowMs });
        const volumePercent =
          uiParsed.data.volumePercent ??
          (uiParsed.data.cue === "instant-order"
            ? config.instantOrderVolume
            : config.incomingChatVolume);
        const repeatCount =
          uiParsed.data.repeatCount ??
          (uiParsed.data.cue === "instant-order"
            ? config.instantOrderRepeats
            : config.incomingChatRepeats);
        const result = await audioController.playCue({
          cue: uiParsed.data.cue,
          volumePercent,
          repeatCount,
        });
        return {
          ok: result.ok,
          result,
        };
      }

      case TEST_TELEGRAM_MESSAGE_TYPE: {
        const result = await telegramDispatcher.sendTestMessage();
        return {
          ok: result.outcome === "sent",
          result,
        };
      }

      case RECONCILE_PERMISSIONS_MESSAGE_TYPE: {
        const permissions = await permissionsAdapter.reconcileSellerRegionPermissions();
        const evaluation = await tabRefreshCoordinator.registerAndSchedule();
        return {
          ok: true,
          permissions,
          evaluation,
        };
      }
    }
  }

  const cleanupCallbacks: Array<() => void> = [];

  cleanupCallbacks.push(notificationRouter.bindListeners());

  const onRuntimeMessage: RuntimeMessageListener = (message, sender, sendResponse) => {
    if (!isHandledRuntimeMessage(message)) {
      return false;
    }
    void handleRuntimeMessage(message, sender).then(
      (response) => {
        sendResponse(response);
      },
      (error: unknown) => {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
    return true;
  };
  runtimeWithLifecycle.onMessage?.addListener(onRuntimeMessage);
  cleanupCallbacks.push(() => {
    runtimeWithLifecycle.onMessage?.removeListener?.(onRuntimeMessage);
  });

  const onLifecycleBoot = () => {
    void ready.then(() => runStartupSync());
  };
  runtimeWithLifecycle.onInstalled?.addListener(onLifecycleBoot);
  runtimeWithLifecycle.onStartup?.addListener(onLifecycleBoot);
  cleanupCallbacks.push(() => {
    runtimeWithLifecycle.onInstalled?.removeListener?.(onLifecycleBoot);
    runtimeWithLifecycle.onStartup?.removeListener?.(onLifecycleBoot);
  });

  const onAlarm = (alarm: { name: string }) => {
    if (alarm.name.startsWith(TELEGRAM_RETRY_ALARM_PREFIX)) {
      void ready.then(() => telegramDispatcher.handleAlarm(alarm.name));
      return;
    }
    if (alarm.name.startsWith(ORDERS_REFRESH_ALARM_PREFIX)) {
      void ready.then(() => tabRefreshCoordinator.handleAlarm(alarm.name));
    }
  };
  alarmsWithEvents.onAlarm?.addListener(onAlarm);
  cleanupCallbacks.push(() => {
    alarmsWithEvents.onAlarm?.removeListener?.(onAlarm);
  });

  const onTabUpdated = (
    tabId: number,
    changeInfo: { url?: string; status?: string },
    tab: TrackedTabInfo,
  ) => {
    const candidateUrl = changeInfo.url ?? tab.url;
    const signinRegion = extractSellerSigninRegion(candidateUrl);
    if (signinRegion) {
      void ready.then(async () => {
        await eventPipeline.reportSessionExpired(signinRegion, "tab-redirect-signin");
        await tabRefreshCoordinator.registerAndSchedule();
      });
      return;
    }
    const isRelevantTabUpdate =
      extractSellerCenterRegion(candidateUrl) !== null ||
      tabRefreshCoordinator.getTrackedOrdersTabIds().includes(tabId);
    if (isRelevantTabUpdate && (changeInfo.url !== undefined || changeInfo.status === "complete")) {
      void ready.then(() => tabRefreshCoordinator.registerAndSchedule());
    }
  };
  tabsWithEvents.onUpdated?.addListener(onTabUpdated);
  cleanupCallbacks.push(() => {
    tabsWithEvents.onUpdated?.removeListener?.(onTabUpdated);
  });

  const onTabRemoved = (tabId: number) => {
    void ready.then(() => tabRefreshCoordinator.handleTabRemoved(tabId));
  };
  tabsWithEvents.onRemoved?.addListener(onTabRemoved);
  cleanupCallbacks.push(() => {
    tabsWithEvents.onRemoved?.removeListener?.(onTabRemoved);
  });

  const onTabCreated = (tab: TrackedTabInfo) => {
    if (extractSellerCenterRegion(tab.url) !== null) {
      void ready.then(() => tabRefreshCoordinator.registerAndSchedule());
    }
  };
  tabsWithEvents.onCreated?.addListener(onTabCreated);
  cleanupCallbacks.push(() => {
    tabsWithEvents.onCreated?.removeListener?.(onTabCreated);
  });

  const onTabActivated = () => {
    void ready.then(() => tabRefreshCoordinator.evaluateHealth());
  };
  tabsWithEvents.onActivated?.addListener(onTabActivated);
  cleanupCallbacks.push(() => {
    tabsWithEvents.onActivated?.removeListener?.(onTabActivated);
  });

  const storageChangedArea =
    deps.storageOnChanged ??
    (typeof chrome !== "undefined" && chrome.storage?.onChanged
      ? chrome.storage.onChanged
      : undefined);
  const onStorageChanged = (
    changes: Record<string, ChromeStorageChangeEntry>,
    areaName: string,
  ) => {
    if (areaName !== "local") {
      return;
    }
    if (STORAGE_KEYS.config in changes) {
      void ready.then(async () => {
        try {
          await permissionsAdapter.reconcileSellerRegionPermissions();
        } catch {
          // Non-fatal; continue updating refresh scheduling and health.
        }
        await tabRefreshCoordinator.registerAndSchedule();
      });
    }
  };
  storageChangedArea?.addListener(onStorageChanged);
  cleanupCallbacks.push(() => {
    storageChangedArea?.removeListener?.(onStorageChanged);
  });

  ready = runStartupSync();

  return {
    ready,
    eventPipeline,
    tabRefreshCoordinator,
    telegramDispatcher,
    notificationRouter,
    audioController,
    permissionsAdapter,
    handleRuntimeMessage,
    dispose() {
      while (cleanupCallbacks.length > 0) {
        cleanupCallbacks.pop()?.();
      }
    },
  };
}

if (
  typeof chrome !== "undefined" &&
  typeof chrome.runtime?.onMessage?.addListener === "function" &&
  typeof chrome.storage?.local !== "undefined"
) {
  initServiceWorker();
}
