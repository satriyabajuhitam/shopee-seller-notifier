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
  type SameDayOrderEvent,
  type SellerRegionId,
} from "./contracts.js";

export type ActiveTabKind = "orders" | "other" | "none";
export type OrderAlertKind = "instant-order" | "same-day-order";

export interface AlertDispatchContext {
  windowFocused: boolean;
  activeTabKind: ActiveTabKind;
  activeTabRegionId?: SellerRegionId;
  nowMs?: number;
}

export interface DesktopNotificationPlan {
  eventKind: OrderAlertKind;
  regionId: SellerRegionId;
  title: string;
  message: string;
  targetUrl: string;
  orderSns: string[];
}

export interface AudioAlertPlan {
  eventKind: OrderAlertKind;
  asset: OrderAlertKind;
  volumePercent: number;
  volume: number;
  repeatCount: number;
}

export interface TelegramDispatchPlan {
  eventKind: OrderAlertKind;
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
  | { kind: "same-day-order"; orders: readonly SameDayOrderEvent[] }
  | readonly InstantOrderEvent[]
  | readonly SameDayOrderEvent[];

const ORDERS_DEEP_LINK_PATH =
  "/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc";

const ORDER_TIER_TEMPLATES: Record<
  OrderAlertKind,
  {
    telegramTitle: string;
    desktopSingleTitle: string;
    desktopMultiPrefix: string;
    desktopMultiSuffix: string;
  }
> = {
  "instant-order": {
    telegramTitle: "🚨 PESANAN INSTANT BARU",
    desktopSingleTitle: "🚨 PESANAN INSTANT BARU",
    desktopMultiPrefix: "🚨",
    desktopMultiSuffix: "PESANAN INSTANT BARU",
  },
  "same-day-order": {
    telegramTitle: "📦 PESANAN SAME DAY",
    desktopSingleTitle: "📦 PESANAN SAME DAY",
    desktopMultiPrefix: "📦",
    desktopMultiSuffix: "PESANAN SAME DAY",
  },
};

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

function normalizeBaseUrl(
  regionBaseUrl: string | undefined,
  regionId: SellerRegionId,
): string {
  const candidate =
    regionBaseUrl && regionBaseUrl.trim().length > 0
      ? regionBaseUrl.trim()
      : SELLER_REGIONS[regionId].baseUrl;
  return candidate.replace(/\/+$/, "");
}

function deduplicateOrdersBySn<T extends MonitoredEvent>(
  orders: readonly T[],
): T[] {
  const bySn = new Map<string, T>();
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

function formatOrdersTelegram(
  kind: OrderAlertKind,
  orders: readonly MonitoredEvent[],
  regionBaseUrl?: string,
): string {
  const uniqueOrders = deduplicateOrdersBySn(orders);
  const firstOrder = uniqueOrders[0];
  if (!firstOrder) {
    return "";
  }

  const template = ORDER_TIER_TEMPLATES[kind];
  const baseUrl = normalizeBaseUrl(regionBaseUrl, firstOrder.regionId);
  const deepLink = `${baseUrl}${ORDERS_DEEP_LINK_PATH}`;
  const header =
    uniqueOrders.length > 1
      ? `${template.telegramTitle} (${uniqueOrders.length} pesanan)`
      : template.telegramTitle;

  const lines: string[] = [header];
  for (const order of uniqueOrders) {
    const courier =
      scrubTextPii(order.shippingService) || order.shippingService.trim();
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
): batch is readonly InstantOrderEvent[] | readonly SameDayOrderEvent[] {
  return Array.isArray(batch);
}

export function formatTelegramMessage(
  batch: TelegramMessageBatch,
  regionBaseUrl?: string,
): string {
  if (isOrderArray(batch)) {
    const firstOrder = batch[0];
    if (!firstOrder) {
      return "";
    }
    const kind: OrderAlertKind =
      firstOrder.kind === "same-day-order" ? "same-day-order" : "instant-order";
    return formatOrdersTelegram(kind, batch, regionBaseUrl);
  }
  return formatOrdersTelegram(batch.kind, batch.orders, regionBaseUrl);
}

function hasValidTelegramCredentials(config: ExtensionConfig): boolean {
  return (
    TELEGRAM_BOT_TOKEN_REGEX.test(config.telegramBotToken) &&
    TELEGRAM_CHAT_ID_REGEX.test(config.telegramChatId)
  );
}

function buildOrdersDesktopPlan(
  kind: OrderAlertKind,
  regionId: SellerRegionId,
  orders: readonly MonitoredEvent[],
): DesktopNotificationPlan | null {
  const firstOrder = orders[0];
  if (!firstOrder) {
    return null;
  }

  const template = ORDER_TIER_TEMPLATES[kind];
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
      eventKind: kind,
      regionId,
      title: template.desktopSingleTitle,
      message: details,
      targetUrl,
      orderSns,
    };
  }

  return {
    eventKind: kind,
    regionId,
    title: `${template.desktopMultiPrefix} ${orders.length} ${template.desktopMultiSuffix}`,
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
  instantByRegion: Map<SellerRegionId, InstantOrderEvent[]>;
  sameDayByRegion: Map<SellerRegionId, SameDayOrderEvent[]>;
  suppressed: SuppressedEventRecord[];
} {
  const instantByRegion = new Map<SellerRegionId, InstantOrderEvent[]>();
  const sameDayByRegion = new Map<SellerRegionId, SameDayOrderEvent[]>();
  const suppressed: SuppressedEventRecord[] = [];

  for (const event of events) {
    if (!config.monitoringEnabled) {
      suppressed.push({ event, reason: "monitoring-disabled" });
      continue;
    }

    if (event.kind === "instant-order") {
      if (!config.instantOrderEnabled) {
        suppressed.push({ event, reason: "event-type-disabled" });
        continue;
      }
      appendToRegionGroup(instantByRegion, event.regionId, event);
      continue;
    }

    if (!config.sameDayEnabled) {
      suppressed.push({ event, reason: "event-type-disabled" });
      continue;
    }
    appendToRegionGroup(sameDayByRegion, event.regionId, event);
  }

  return { instantByRegion, sameDayByRegion, suppressed };
}

function appendTierDispatchPlans(
  kind: OrderAlertKind,
  ordersByRegion: Map<SellerRegionId, readonly MonitoredEvent[]>,
  config: ExtensionConfig,
  telegramValid: boolean,
  desktop: DesktopNotificationPlan[],
  telegram: TelegramDispatchPlan[],
): boolean {
  let hasEligible = false;
  for (const [regionId, rawOrders] of ordersByRegion) {
    const orders = deduplicateOrdersBySn(rawOrders);
    if (orders.length === 0) {
      continue;
    }
    hasEligible = true;
    const region = SELLER_REGIONS[regionId];

    if (config.desktopNotificationsEnabled) {
      const desktopPlan = buildOrdersDesktopPlan(kind, regionId, orders);
      if (desktopPlan) {
        desktop.push(desktopPlan);
      }
    }

    if (config.telegramEnabled && telegramValid) {
      telegram.push({
        eventKind: kind,
        regionId,
        text: formatOrdersTelegram(kind, orders, region.baseUrl),
        orderSns: orders.map((order) => order.orderSn),
        deepLinkUrl: region.ordersUrl,
      });
    }
  }
  return hasEligible;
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

  const { instantByRegion, sameDayByRegion, suppressed } =
    partitionEligibleEvents(events, config);
  const telegramValid = hasValidTelegramCredentials(config);

  const hasInstantOrders = appendTierDispatchPlans(
    "instant-order",
    instantByRegion,
    config,
    telegramValid,
    desktop,
    telegram,
  );
  const hasSameDayOrders = appendTierDispatchPlans(
    "same-day-order",
    sameDayByRegion,
    config,
    telegramValid,
    desktop,
    telegram,
  );

  if (hasInstantOrders && config.audioAlertsEnabled) {
    audio.push({
      eventKind: "instant-order",
      asset: "instant-order",
      volumePercent: config.instantOrderVolume,
      volume: config.instantOrderVolume / 100,
      repeatCount: config.instantOrderRepeats,
    });
  }

  if (hasSameDayOrders && config.audioAlertsEnabled) {
    audio.push({
      eventKind: "same-day-order",
      asset: "same-day-order",
      volumePercent: config.sameDayOrderVolume,
      volume: config.sameDayOrderVolume / 100,
      repeatCount: config.sameDayOrderRepeats,
    });
  }

  const hasEligibleOrders = hasInstantOrders || hasSameDayOrders;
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
