import {
  redactBotToken,
  scrubPiiText,
  SELLER_REGIONS,
  TELEGRAM_BOT_TOKEN_REGEX,
  TELEGRAM_CHAT_ID_REGEX,
  type DiagnosticLogEntry,
  type ExtensionConfig,
  type InstantOrderEvent,
  type MonitoredEvent,
  type SellerRegionId,
} from "./contracts.js";

export type ActiveTabKind = "orders" | "other" | "none";

export interface AlertDispatchContext {
  windowFocused: boolean;
  activeTabKind: ActiveTabKind;
  activeTabRegionId?: SellerRegionId;
  nowMs?: number;
}

export interface DesktopNotificationPlan {
  eventKind: "instant-order";
  regionId: SellerRegionId;
  title: string;
  message: string;
  targetUrl: string;
  orderSns: string[];
}

export interface AudioAlertPlan {
  eventKind: "instant-order";
  asset: "instant-order";
  volumePercent: number;
  volume: number;
  repeatCount: number;
}

export interface TelegramDispatchPlan {
  eventKind: "instant-order";
  regionId: SellerRegionId;
  text: string;
  orderSns: string[];
  deepLinkUrl: string;
}

export interface SuppressedEventRecord {
  event: MonitoredEvent;
  reason: "monitoring-disabled" | "event-type-disabled";
}

export interface AlertDispatchPlan {
  desktop: DesktopNotificationPlan[];
  audio: AudioAlertPlan[];
  telegram: TelegramDispatchPlan[];
  suppressed: SuppressedEventRecord[];
  diagnostics: DiagnosticLogEntry[];
  telegramSkippedReason: "disabled" | "missing-credentials" | null;
}

export type TelegramMessageBatch =
  | { kind: "instant-order"; orders: readonly InstantOrderEvent[] }
  | readonly InstantOrderEvent[];

const ORDERS_DEEP_LINK_PATH =
  "/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc";

function scrubTextPii(value: string): string {
  return scrubPiiText(value, { replacement: "[REDACTED]" });
}

function formatTimestamp(detectedAtMs: number): string {
  if (!Number.isFinite(detectedAtMs) || detectedAtMs < 0) {
    return "-";
  }
  const date = new Date(detectedAtMs);
  if (Number.isNaN(date.getTime())) {
    return "-";
  }
  return date.toISOString();
}

function normalizeBaseUrl(regionBaseUrl: string | undefined, regionId: SellerRegionId): string {
  const candidate =
    regionBaseUrl && regionBaseUrl.trim().length > 0
      ? regionBaseUrl.trim()
      : SELLER_REGIONS[regionId].baseUrl;
  return candidate.replace(/\/+$/, "");
}

function deduplicateOrdersBySn(
  orders: readonly InstantOrderEvent[],
): InstantOrderEvent[] {
  const bySn = new Map<string, InstantOrderEvent>();
  for (const order of orders) {
    const existing = bySn.get(order.orderSn);
    if (!existing) {
      bySn.set(order.orderSn, order);
      continue;
    }
    bySn.set(order.orderSn, {
      ...existing,
      pickupSla: existing.pickupSla ?? order.pickupSla,
      itemSummary: existing.itemSummary ?? order.itemSummary,
      detectedAtMs:
        order.detectedAtMs > existing.detectedAtMs
          ? order.detectedAtMs
          : existing.detectedAtMs,
    });
  }
  return Array.from(bySn.values());
}

function formatInstantOrdersTelegram(
  orders: readonly InstantOrderEvent[],
  regionBaseUrl?: string,
): string {
  const uniqueOrders = deduplicateOrdersBySn(orders);
  const firstOrder = uniqueOrders[0];
  if (!firstOrder) {
    return "";
  }
  const baseUrl = normalizeBaseUrl(regionBaseUrl, firstOrder.regionId);
  const deepLink = `${baseUrl}${ORDERS_DEEP_LINK_PATH}`;
  const header =
    uniqueOrders.length > 1
      ? `🚨 PESANAN INSTANT BARU (${uniqueOrders.length} pesanan)`
      : "🚨 PESANAN INSTANT BARU";

  const lines: string[] = [header];
  for (const order of uniqueOrders) {
    const courier = scrubTextPii(order.shippingService) || order.shippingService.trim();
    lines.push(`• No. Pesanan: ${order.orderSn}`);
    lines.push(`  Kurir: ${courier}`);
    if (order.pickupSla) {
      const sla = scrubTextPii(order.pickupSla);
      if (sla.length > 0) {
        lines.push(`  Batas Pickup: ${sla}`);
      }
    }
    if (order.itemSummary) {
      const summary = scrubTextPii(order.itemSummary);
      if (summary.length > 0) {
        lines.push(`  Produk: ${summary}`);
      }
    }
  }

  const latestDetectedMs = uniqueOrders.reduce(
    (max, order) => (order.detectedAtMs > max ? order.detectedAtMs : max),
    firstOrder.detectedAtMs,
  );
  lines.push(`Waktu: ${formatTimestamp(latestDetectedMs)}`);
  lines.push(`Buka Pesanan: ${deepLink}`);
  return lines.join("\n");
}

function isOrderArray(
  batch: TelegramMessageBatch,
): batch is readonly InstantOrderEvent[] {
  return Array.isArray(batch);
}

export function formatTelegramMessage(
  batch: TelegramMessageBatch,
  regionBaseUrl?: string,
): string {
  if (isOrderArray(batch)) {
    return formatInstantOrdersTelegram(batch, regionBaseUrl);
  }
  return formatInstantOrdersTelegram(batch.orders, regionBaseUrl);
}

function hasValidTelegramCredentials(config: ExtensionConfig): boolean {
  return (
    TELEGRAM_BOT_TOKEN_REGEX.test(config.telegramBotToken) &&
    TELEGRAM_CHAT_ID_REGEX.test(config.telegramChatId)
  );
}

function buildInstantOrdersDesktopPlan(
  regionId: SellerRegionId,
  orders: readonly InstantOrderEvent[],
): DesktopNotificationPlan | null {
  const firstOrder = orders[0];
  if (!firstOrder) {
    return null;
  }
  const targetUrl = SELLER_REGIONS[regionId].ordersUrl;
  const orderSns = orders.map((order) => order.orderSn);

  if (orders.length === 1) {
    const details = [
      `${firstOrder.orderSn} (${scrubTextPii(firstOrder.shippingService)})`,
      firstOrder.pickupSla ? scrubTextPii(firstOrder.pickupSla) : null,
    ]
      .filter((part): part is string => part !== null && part.length > 0)
      .join(" — ");

    return {
      eventKind: "instant-order",
      regionId,
      title: "🚨 PESANAN INSTANT BARU",
      message: details,
      targetUrl,
      orderSns,
    };
  }

  return {
    eventKind: "instant-order",
    regionId,
    title: `🚨 ${orders.length} PESANAN INSTANT BARU`,
    message: `Pesanan: ${orderSns.join(", ")}`,
    targetUrl,
    orderSns,
  };
}

function appendToRegionGroup<T>(
  groups: Map<SellerRegionId, T[]>,
  regionId: SellerRegionId,
  item: T,
): void {
  const existing = groups.get(regionId);
  if (existing) {
    existing.push(item);
    return;
  }
  groups.set(regionId, [item]);
}

function partitionEligibleEvents(
  events: readonly MonitoredEvent[],
  config: ExtensionConfig,
): {
  ordersByRegion: Map<SellerRegionId, InstantOrderEvent[]>;
  suppressed: SuppressedEventRecord[];
} {
  const ordersByRegion = new Map<SellerRegionId, InstantOrderEvent[]>();
  const suppressed: SuppressedEventRecord[] = [];

  for (const event of events) {
    if (!config.monitoringEnabled) {
      suppressed.push({ event, reason: "monitoring-disabled" });
      continue;
    }

    if (!config.instantOrderEnabled) {
      suppressed.push({ event, reason: "event-type-disabled" });
      continue;
    }

    appendToRegionGroup(ordersByRegion, event.regionId, event);
  }

  return { ordersByRegion, suppressed };
}

function resolveDiagnosticTimestampMs(
  context: AlertDispatchContext,
  events: readonly MonitoredEvent[],
): number {
  const raw = context.nowMs ?? events[0]?.detectedAtMs ?? Date.now();
  if (!Number.isFinite(raw) || raw < 0) {
    return 0;
  }
  return Math.trunc(raw);
}

export function decideAlertDispatch(
  events: readonly MonitoredEvent[],
  context: AlertDispatchContext,
  config: ExtensionConfig,
): AlertDispatchPlan {
  const desktop: DesktopNotificationPlan[] = [];
  const audio: AudioAlertPlan[] = [];
  const telegram: TelegramDispatchPlan[] = [];
  const diagnostics: DiagnosticLogEntry[] = [];

  const { ordersByRegion, suppressed } = partitionEligibleEvents(
    events,
    config,
  );
  const telegramValid = hasValidTelegramCredentials(config);

  let hasEligibleOrders = false;
  for (const [regionId, rawOrders] of ordersByRegion) {
    const orders = deduplicateOrdersBySn(rawOrders);
    if (orders.length === 0) {
      continue;
    }
    hasEligibleOrders = true;
    const region = SELLER_REGIONS[regionId];

    if (config.desktopNotificationsEnabled) {
      const desktopPlan = buildInstantOrdersDesktopPlan(regionId, orders);
      if (desktopPlan) {
        desktop.push(desktopPlan);
      }
    }

    if (config.telegramEnabled && telegramValid) {
      telegram.push({
        eventKind: "instant-order",
        regionId,
        text: formatTelegramMessage({ kind: "instant-order", orders }, region.baseUrl),
        orderSns: orders.map((order) => order.orderSn),
        deepLinkUrl: region.ordersUrl,
      });
    }
  }

  if (hasEligibleOrders && config.audioAlertsEnabled) {
    audio.push({
      eventKind: "instant-order",
      asset: "instant-order",
      volumePercent: config.instantOrderVolume,
      volume: config.instantOrderVolume / 100,
      repeatCount: config.instantOrderRepeats,
    });
  }

  let telegramSkippedReason: "disabled" | "missing-credentials" | null = null;
  if (!config.telegramEnabled) {
    telegramSkippedReason = "disabled";
  } else if (hasEligibleOrders && !telegramValid) {
    telegramSkippedReason = "missing-credentials";
    const timestampMs = resolveDiagnosticTimestampMs(context, events);
    diagnostics.push({
      id: `diag-telegram-config-${timestampMs}`,
      timestampMs,
      level: "warn",
      category: "telegram",
      message: redactBotToken(
        "Telegram alerts are enabled, but Bot Token or Chat ID is missing or invalid; skipping Telegram dispatch.",
        config.telegramBotToken,
      ),
    });
  }

  return {
    desktop,
    audio,
    telegram,
    suppressed,
    diagnostics,
    telegramSkippedReason,
  };
}
