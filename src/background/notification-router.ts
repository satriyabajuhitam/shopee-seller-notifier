import type { DesktopNotificationsAdapter } from "../adapters/chrome-notifications.js";
import type { LocalStorageAdapter } from "../adapters/chrome-storage.js";
import { appendDiagnosticLog } from "../core/config.js";
import {
  DEFAULT_SELLER_REGION_ID,
  SELLER_REGIONS,
  SellerRegionIdSchema,
  type InstantOrderEvent,
  type SellerRegionId,
} from "../core/contracts.js";

export type NotificationTargetKind = "instant-order" | "session-expired";

export interface MonitoredTabTarget {
  tabId: number;
  windowId: number;
  regionId: SellerRegionId;
  url?: string;
}

export interface NotificationTabNavigator {
  findMatchingTab(
    kind: NotificationTargetKind,
    regionId: SellerRegionId,
  ): Promise<MonitoredTabTarget | null>;
  focusTab(target: MonitoredTabTarget): Promise<void>;
  openUrlInFocusedWindow(url: string): Promise<void>;
}

export interface NotificationRouterDeps {
  notifications: DesktopNotificationsAdapter;
  tabNavigator: NotificationTabNavigator;
  storage?: LocalStorageAdapter;
  nowMs?: () => number;
  iconUrl?: string;
}

export interface NotificationRouter {
  notifyInstantOrder(event: InstantOrderEvent): Promise<string>;
  notifyInstantOrderBatch(events: InstantOrderEvent[]): Promise<string | null>;
  notifySessionExpired(regionId?: SellerRegionId): Promise<string>;
  notifyTest(regionId?: SellerRegionId): Promise<string>;
  handleNotificationClick(notificationId: string): Promise<void>;
  bindListeners(): () => void;
}

interface NotificationRoute {
  kind: NotificationTargetKind;
  regionId: SellerRegionId;
  fallbackUrl: string;
}

const NOTIFICATION_ID_PREFIX = "ssn";
const MAX_TRACKED_ROUTES = 200;

function resolveFallbackUrl(regionId: SellerRegionId): string {
  return SELLER_REGIONS[regionId].ordersUrl;
}

function isTargetKind(value: string): value is NotificationTargetKind {
  return value === "instant-order" || value === "session-expired";
}

function encodeNotificationId(
  kind: NotificationTargetKind,
  regionId: SellerRegionId,
  timestampMs: number,
  sequence: number,
): string {
  return `${NOTIFICATION_ID_PREFIX}:${kind}:${regionId}:${timestampMs}:${sequence}`;
}

function decodeNotificationRoute(notificationId: string): NotificationRoute | null {
  const parts = notificationId.split(":");
  if (parts.length < 4 || parts[0] !== NOTIFICATION_ID_PREFIX) {
    return null;
  }
  const rawKind = parts[1] ?? "";
  const rawRegion = parts[2] ?? "";
  if (!isTargetKind(rawKind)) {
    return null;
  }
  const parsedRegion = SellerRegionIdSchema.safeParse(rawRegion);
  if (!parsedRegion.success) {
    return null;
  }
  return {
    kind: rawKind,
    regionId: parsedRegion.data,
    fallbackUrl: resolveFallbackUrl(parsedRegion.data),
  };
}

function formatInstantOrderMessage(event: InstantOrderEvent): string {
  const segments = [`Order ${event.orderSn}`, event.shippingService];
  if (event.pickupSla) {
    segments.push(event.pickupSla);
  }
  if (event.itemSummary) {
    segments.push(event.itemSummary);
  }
  return segments.join(" • ");
}

export function createNotificationRouter(deps: NotificationRouterDeps): NotificationRouter {
  const nowMs = deps.nowMs ?? (() => Date.now());
  const routes = new Map<string, NotificationRoute>();
  let sequence = 0;

  function trackRoute(notificationId: string, route: NotificationRoute): void {
    if (routes.size >= MAX_TRACKED_ROUTES) {
      const oldestKey = routes.keys().next().value;
      if (oldestKey !== undefined) {
        routes.delete(oldestKey);
      }
    }
    routes.set(notificationId, route);
  }

  async function recordWarning(message: string): Promise<void> {
    if (!deps.storage) {
      return;
    }
    const timestampMs = nowMs();
    try {
      await appendDiagnosticLog(deps.storage, {
        id: `notif-${timestampMs}-${Math.random().toString(36).slice(2, 8)}`,
        timestampMs,
        level: "warn",
        category: "tabs",
        message,
      });
    } catch {
      // Diagnostic logging failure must never block click routing or clearing.
    }
  }

  async function safeClear(notificationId: string): Promise<void> {
    try {
      await deps.notifications.clear(notificationId);
    } catch {
      // Ignore notification clear errors so click handlers never leak unhandled rejections.
    }
  }

  async function emitNotification(
    kind: NotificationTargetKind,
    regionId: SellerRegionId,
    options: {
      title: string;
      message: string;
      contextMessage?: string;
      priority?: number;
      requireInteraction?: boolean;
    },
  ): Promise<string> {
    sequence += 1;
    const notificationId = encodeNotificationId(kind, regionId, nowMs(), sequence);
    const route: NotificationRoute = {
      kind,
      regionId,
      fallbackUrl: resolveFallbackUrl(regionId),
    };
    trackRoute(notificationId, route);

    try {
      const createdId = await deps.notifications.create(notificationId, {
        type: "basic",
        iconUrl: deps.iconUrl,
        title: options.title,
        message: options.message,
        contextMessage: options.contextMessage ?? SELLER_REGIONS[regionId].label,
        priority: options.priority ?? 2,
        requireInteraction: options.requireInteraction ?? false,
        isClickable: true,
      });
      if (createdId !== notificationId) {
        routes.delete(notificationId);
        trackRoute(createdId, route);
      }
      return createdId;
    } catch (error) {
      routes.delete(notificationId);
      throw error;
    }
  }

  async function handleNotificationClick(notificationId: string): Promise<void> {
    const trackedRoute = routes.get(notificationId);
    routes.delete(notificationId);
    // Fall back to parsing encoded notification ID when SW memory reset between display and click.
    const route = trackedRoute ?? decodeNotificationRoute(notificationId);

    try {
      if (route === null) {
        return;
      }

      let focusedExistingTab = false;
      try {
        const target = await deps.tabNavigator.findMatchingTab(route.kind, route.regionId);
        if (target !== null) {
          await deps.tabNavigator.focusTab(target);
          focusedExistingTab = true;
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        await recordWarning(`Failed to focus matching monitored tab: ${detail}`);
      }

      if (!focusedExistingTab) {
        try {
          await deps.tabNavigator.openUrlInFocusedWindow(route.fallbackUrl);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          await recordWarning(`Failed to open fallback Seller Region URL: ${detail}`);
        }
      }
    } finally {
      await safeClear(notificationId);
    }
  }

  return {
    async notifyInstantOrder(event: InstantOrderEvent): Promise<string> {
      return emitNotification("instant-order", event.regionId, {
        title: "Pesanan Instant Baru",
        message: formatInstantOrderMessage(event),
        priority: 2,
        requireInteraction: true,
      });
    },

    async notifyInstantOrderBatch(events: InstantOrderEvent[]): Promise<string | null> {
      const first = events[0];
      if (!first) {
        return null;
      }
      if (events.length === 1) {
        return emitNotification("instant-order", first.regionId, {
          title: "Pesanan Instant Baru",
          message: formatInstantOrderMessage(first),
          priority: 2,
          requireInteraction: true,
        });
      }
      const orderSns = events.slice(0, 3).map((event) => event.orderSn).join(", ");
      const remainder = events.length > 3 ? ` (+${events.length - 3} lainnya)` : "";
      return emitNotification("instant-order", first.regionId, {
        title: `${events.length} Pesanan Instant Baru`,
        message: `Orders: ${orderSns}${remainder}`,
        priority: 2,
        requireInteraction: true,
      });
    },

    async notifySessionExpired(
      regionId: SellerRegionId = DEFAULT_SELLER_REGION_ID,
    ): Promise<string> {
      return emitNotification("session-expired", regionId, {
        title: "Sesi Shopee Seller Berakhir",
        message: "Silakan login ulang ke Shopee Seller Center agar pemantauan kembali aktif.",
        priority: 2,
        requireInteraction: true,
      });
    },

    async notifyTest(regionId: SellerRegionId = DEFAULT_SELLER_REGION_ID): Promise<string> {
      return emitNotification("instant-order", regionId, {
        title: "Tes Notifikasi Shopee Seller Notifier",
        message: "Notifikasi desktop dan klik navigasi berfungsi normal.",
        priority: 1,
      });
    },

    handleNotificationClick,

    bindListeners(): () => void {
      const unbindClick = deps.notifications.onClicked((notificationId) => {
        void handleNotificationClick(notificationId);
      });
      const unbindClose = deps.notifications.onClosed((notificationId) => {
        routes.delete(notificationId);
      });
      return () => {
        unbindClick();
        unbindClose();
      };
    },
  };
}
