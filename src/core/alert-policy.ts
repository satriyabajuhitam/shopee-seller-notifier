import {
  isValidWhatsAppTargetPhone,
  normalizeWhatsAppGatewayUrl,
  redactBotToken,
  redactWhatsAppSecrets,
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

export interface WhatsAppDispatchPlan {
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
  whatsapp: WhatsAppDispatchPlan[];
  suppressed: SuppressedEventRecord[];
  diagnostics: DiagnosticLogEntry[];
  telegramSkippedReason: "disabled" | "missing-credentials" | null;
  whatsappSkippedReason: "disabled" | "missing-credentials" | null;
}

export type OrderMessageBatch =
  | { kind: "instant-order"; orders: readonly InstantOrderEvent[] }
  | { kind: "same-day-order"; orders: readonly SameDayOrderEvent[] }
  | readonly InstantOrderEvent[]
  | readonly SameDayOrderEvent[];

export type TelegramMessageBatch = OrderMessageBatch;

const ORDER_TIER_TEMPLATES: Record<
  OrderAlertKind,
  {
    batchTitle: string;
    desktopSingleTitle: string;
    desktopMultiPrefix: string;
    desktopMultiSuffix: string;
  }
> = {
  "instant-order": {
    batchTitle: "🚨 ORDER INSTANT BARU",
    desktopSingleTitle: "🚨 ORDER INSTANT BARU",
    desktopMultiPrefix: "🚨",
    desktopMultiSuffix: "ORDER INSTANT BARU",
  },
  "same-day-order": {
    batchTitle: "📦 ORDER SAME DAY",
    desktopSingleTitle: "📦 ORDER SAME DAY",
    desktopMultiPrefix: "📦",
    desktopMultiSuffix: "ORDER SAME DAY",
  },
};

function scrubTextPii(value: string): string {
  return scrubPiiText(value, { replacement: "[REDACTED]" });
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

function formatOrdersBatch(
  kind: OrderAlertKind,
  orders: readonly MonitoredEvent[],
): string {
  const uniqueOrders = deduplicateOrdersBySn(orders);
  const firstOrder = uniqueOrders[0];
  if (!firstOrder) {
    return "";
  }

  const template = ORDER_TIER_TEMPLATES[kind];
  const header =
    uniqueOrders.length > 1
      ? `${template.batchTitle} (${uniqueOrders.length} order)`
      : template.batchTitle;

  const orderBlocks = uniqueOrders.map((order) => {
    const courier =
      scrubTextPii(order.shippingService) || order.shippingService.trim();
    const blockLines = [
      `- No. Pesanan: ${order.orderSn}`,
      `- Kurir: ${courier}`,
    ];
    if (order.pickupSla) {
      const sla = scrubTextPii(order.pickupSla);
      if (sla.length > 0) {
        blockLines.push(`- Batas Pickup: ${sla}`);
      }
    }
    if (order.itemSummary) {
      const summary = scrubTextPii(order.itemSummary);
      if (summary.length > 0) {
        blockLines.push(`- Produk: ${summary}`);
      }
    }
    return blockLines.join("\n");
  });

  return `${header}\n${orderBlocks.join("\n\n")}`;
}

function isOrderArray(
  batch: OrderMessageBatch,
): batch is readonly InstantOrderEvent[] | readonly SameDayOrderEvent[] {
  return Array.isArray(batch);
}

export function formatOrderBatchMessage(
  batch: OrderMessageBatch,
  _regionBaseUrl?: string,
): string {
  if (isOrderArray(batch)) {
    const firstOrder = batch[0];
    if (!firstOrder) {
      return "";
    }
    const kind: OrderAlertKind =
      firstOrder.kind === "same-day-order" ? "same-day-order" : "instant-order";
    return formatOrdersBatch(kind, batch);
  }
  return formatOrdersBatch(batch.kind, batch.orders);
}

export function formatTelegramMessage(
  batch: TelegramMessageBatch,
  regionBaseUrl?: string,
): string {
  return formatOrderBatchMessage(batch, regionBaseUrl);
}

function hasValidTelegramCredentials(config: ExtensionConfig): boolean {
  return (
    TELEGRAM_BOT_TOKEN_REGEX.test(config.telegramBotToken) &&
    TELEGRAM_CHAT_ID_REGEX.test(config.telegramChatId)
  );
}

function hasValidWhatsAppSettings(config: ExtensionConfig): boolean {
  if (normalizeWhatsAppGatewayUrl(config.whatsappGatewayUrl) === null) {
    return false;
  }
  if (!isValidWhatsAppTargetPhone(config.whatsappTargetPhone)) {
    return false;
  }

  const hasUsername = config.whatsappUsername.trim().length > 0;
  const hasPassword = config.whatsappPassword.trim().length > 0;
  const hasBlankOnlyAuthField =
    (config.whatsappUsername.length > 0 && !hasUsername) ||
    (config.whatsappPassword.length > 0 && !hasPassword);
  if (hasBlankOnlyAuthField || hasUsername !== hasPassword) {
    return false;
  }

  return true;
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
  whatsappValid: boolean,
  desktop: DesktopNotificationPlan[],
  telegram: TelegramDispatchPlan[],
  whatsapp: WhatsAppDispatchPlan[],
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

    const shouldSendTelegram = config.telegramEnabled && telegramValid;
    const shouldSendWhatsApp = config.whatsappEnabled && whatsappValid;
    if (shouldSendTelegram || shouldSendWhatsApp) {
      const text = formatOrdersBatch(kind, orders);
      const orderSns = orders.map((order) => order.orderSn);
      if (shouldSendTelegram) {
        telegram.push({
          eventKind: kind,
          regionId,
          text,
          orderSns,
          deepLinkUrl: region.ordersUrl,
        });
      }
      if (shouldSendWhatsApp) {
        whatsapp.push({
          eventKind: kind,
          regionId,
          text,
          orderSns,
          deepLinkUrl: region.ordersUrl,
        });
      }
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
  const whatsapp: WhatsAppDispatchPlan[] = [];
  const diagnostics: DiagnosticLogEntry[] = [];

  const { instantByRegion, sameDayByRegion, suppressed } =
    partitionEligibleEvents(events, config);
  const telegramValid = hasValidTelegramCredentials(config);
  const whatsappValid = hasValidWhatsAppSettings(config);

  const hasInstantOrders = appendTierDispatchPlans(
    "instant-order",
    instantByRegion,
    config,
    telegramValid,
    whatsappValid,
    desktop,
    telegram,
    whatsapp,
  );
  const hasSameDayOrders = appendTierDispatchPlans(
    "same-day-order",
    sameDayByRegion,
    config,
    telegramValid,
    whatsappValid,
    desktop,
    telegram,
    whatsapp,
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

  let whatsappSkippedReason: "disabled" | "missing-credentials" | null = null;
  if (!config.whatsappEnabled) {
    whatsappSkippedReason = "disabled";
  } else if (hasEligibleOrders && !whatsappValid) {
    whatsappSkippedReason = "missing-credentials";
    const timestampMs = resolveDiagnosticTimestampMs(context, events);
    diagnostics.push({
      id: `diag-whatsapp-config-${timestampMs}`,
      timestampMs,
      level: "warn",
      category: "whatsapp",
      message: redactWhatsAppSecrets(
        "WhatsApp Group alerts are enabled, but Gateway URL, target Group JID/number, or Basic Auth credentials are missing or invalid; skipping WhatsApp dispatch.",
        {
          username: config.whatsappUsername,
          password: config.whatsappPassword,
        },
      ),
    });
  }

  return {
    desktop,
    audio,
    telegram,
    whatsapp,
    suppressed,
    diagnostics,
    telegramSkippedReason,
    whatsappSkippedReason,
  };
}
