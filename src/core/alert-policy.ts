import {
  redactBotToken,
  SELLER_REGIONS,
  TELEGRAM_BOT_TOKEN_REGEX,
  TELEGRAM_CHAT_ID_REGEX,
  type DiagnosticLogEntry,
  type ExtensionConfig,
  type IncomingChatEvent,
  type InstantOrderEvent,
  type MonitoredEvent,
  type SellerRegionId,
} from "./contracts.js";

export type ActiveTabKind = "orders" | "webchat" | "other" | "none";

export interface AlertDispatchContext {
  windowFocused: boolean;
  activeTabKind: ActiveTabKind;
  activeTabRegionId?: SellerRegionId;
  nowMs?: number;
}

export interface DesktopNotificationPlan {
  eventKind: "instant-order" | "incoming-chat";
  regionId: SellerRegionId;
  title: string;
  message: string;
  targetUrl: string;
  orderSns: string[];
}

export interface AudioAlertPlan {
  eventKind: "instant-order" | "incoming-chat";
  asset: "instant-order" | "incoming-chat";
  volumePercent: number;
  volume: number;
  repeatCount: number;
}

export interface TelegramDispatchPlan {
  eventKind: "instant-order" | "incoming-chat";
  regionId: SellerRegionId;
  text: string;
  orderSns: string[];
  deepLinkUrl: string;
}

export interface SuppressedEventRecord {
  event: MonitoredEvent;
  reason:
    | "monitoring-disabled"
    | "event-type-disabled"
    | "active-webchat-tab-focused";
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
  | { kind: "incoming-chat"; chats: readonly IncomingChatEvent[] }
  | readonly InstantOrderEvent[];

const ORDERS_DEEP_LINK_PATH =
  "/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc";
const WEBCHAT_DEEP_LINK_PATH = "/webchat/conversations";

const LABELED_PII_PATTERN =
  /\b(?:telp|telepon|no\.?\s*hp|hp|phone|whatsapp|alamat|address)\s*:\s*[^|\n;]+/gi;
const LOCAL_ID_PHONE_PATTERN = /(?:\+?62|0)[\s-]?8\d{2}[\s-]?\d{3,4}[\s-]?\d{3,6}/g;
const INTL_PHONE_PATTERN = /\+\d{1,3}[\s.-]?(?:\(\d{1,4}\)[\s.-]?)?\d[\d\s().-]{5,14}\d/g;
const ADDRESS_PII_PATTERN =
  /\b(?:Jl\.?|Jalan|Gg\.?|Gang|Komp\.?|Komplek|Perum\.?|Perumahan|Kav\.?|Blok|Apartemen|RT\s*\d+\s*\/?\s*RW\s*\d+|Kec\.?|Kecamatan|Kel\.?|Kelurahan|Kode\s*Pos)\b[^\n;|]*/gi;
const ENGLISH_STREET_PATTERN =
  /\b\d{1,5}\s+[A-Za-z0-9.\s]+?\b(?:street|st\.?|avenue|ave\.?|road|rd\.?|boulevard|blvd\.?|drive|dr\.?|lane|ln\.?)\b[^\n;|]*/gi;

function scrubTextPii(value: string): string {
  return value
    .replace(/[\r\n\t]+/g, " ")
    .replace(LABELED_PII_PATTERN, "[REDACTED]")
    .replace(LOCAL_ID_PHONE_PATTERN, "[REDACTED]")
    .replace(INTL_PHONE_PATTERN, "[REDACTED]")
    .replace(ADDRESS_PII_PATTERN, "[REDACTED]")
    .replace(ENGLISH_STREET_PATTERN, "[REDACTED]")
    .replace(/\s{2,}/g, " ")
    .trim();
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

function formatIncomingChatsTelegram(
  chats: readonly IncomingChatEvent[],
  regionBaseUrl?: string,
): string {
  const firstChat = chats[0];
  if (!firstChat) {
    return "";
  }
  const baseUrl = normalizeBaseUrl(regionBaseUrl, firstChat.regionId);
  const deepLink = `${baseUrl}${WEBCHAT_DEEP_LINK_PATH}`;
  const totalDelta = chats.reduce((sum, chat) => sum + chat.unreadDelta, 0);

  const lines: string[] = ["💬 CHAT PEMBELI BARU"];
  for (const chat of chats) {
    const scrubbedBuyer = chat.buyerName ? scrubTextPii(chat.buyerName) : "";
    const buyerPart = scrubbedBuyer.length > 0 ? ` dari ${scrubbedBuyer}` : "";
    lines.push(
      `• +${chat.unreadDelta} pesan baru${buyerPart} (total belum dibaca: ${chat.unreadCount})`,
    );
  }
  if (chats.length > 1) {
    lines.push(`Total pesan baru: +${totalDelta}`);
  }

  const latestDetectedMs = chats.reduce(
    (max, chat) => (chat.detectedAtMs > max ? chat.detectedAtMs : max),
    firstChat.detectedAtMs,
  );
  lines.push(`Waktu: ${formatTimestamp(latestDetectedMs)}`);
  lines.push(`Buka Chat: ${deepLink}`);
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
  if (batch.kind === "instant-order") {
    return formatInstantOrdersTelegram(batch.orders, regionBaseUrl);
  }
  return formatIncomingChatsTelegram(batch.chats, regionBaseUrl);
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

function buildIncomingChatsDesktopPlan(
  regionId: SellerRegionId,
  chats: readonly IncomingChatEvent[],
): DesktopNotificationPlan | null {
  const firstChat = chats[0];
  if (!firstChat) {
    return null;
  }
  const totalDelta = chats.reduce((sum, chat) => sum + chat.unreadDelta, 0);
  const buyerNames = Array.from(
    new Set(
      chats
        .map((chat) => (chat.buyerName ? scrubTextPii(chat.buyerName) : ""))
        .filter((name) => name.length > 0),
    ),
  );
  const buyerLabel = buyerNames.length > 0 ? ` (${buyerNames.join(", ")})` : "";
  const latestUnread = chats[chats.length - 1]?.unreadCount ?? firstChat.unreadCount;

  return {
    eventKind: "incoming-chat",
    regionId,
    title: "💬 CHAT PEMBELI BARU",
    message: `+${totalDelta} pesan baru${buyerLabel} — ${latestUnread} belum dibaca`,
    targetUrl: SELLER_REGIONS[regionId].webchatUrl,
    orderSns: [],
  };
}

function shouldSuppressChatForActiveTab(
  event: IncomingChatEvent,
  context: AlertDispatchContext,
  config: ExtensionConfig,
): boolean {
  if (config.notifyChatWhenTabActive) {
    return false;
  }
  if (!context.windowFocused || context.activeTabKind !== "webchat") {
    return false;
  }
  if (context.activeTabRegionId !== undefined) {
    return context.activeTabRegionId === event.regionId;
  }
  return true;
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
  context: AlertDispatchContext,
  config: ExtensionConfig,
): {
  ordersByRegion: Map<SellerRegionId, InstantOrderEvent[]>;
  chatsByRegion: Map<SellerRegionId, IncomingChatEvent[]>;
  suppressed: SuppressedEventRecord[];
} {
  const ordersByRegion = new Map<SellerRegionId, InstantOrderEvent[]>();
  const chatsByRegion = new Map<SellerRegionId, IncomingChatEvent[]>();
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
      appendToRegionGroup(ordersByRegion, event.regionId, event);
      continue;
    }

    if (!config.incomingChatEnabled) {
      suppressed.push({ event, reason: "event-type-disabled" });
      continue;
    }

    if (shouldSuppressChatForActiveTab(event, context, config)) {
      suppressed.push({ event, reason: "active-webchat-tab-focused" });
      continue;
    }

    appendToRegionGroup(chatsByRegion, event.regionId, event);
  }

  return { ordersByRegion, chatsByRegion, suppressed };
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

  const { ordersByRegion, chatsByRegion, suppressed } = partitionEligibleEvents(
    events,
    context,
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

  let hasEligibleChats = false;
  for (const [regionId, chats] of chatsByRegion) {
    if (chats.length === 0) {
      continue;
    }
    hasEligibleChats = true;
    const region = SELLER_REGIONS[regionId];

    if (config.desktopNotificationsEnabled) {
      const desktopPlan = buildIncomingChatsDesktopPlan(regionId, chats);
      if (desktopPlan) {
        desktop.push(desktopPlan);
      }
    }

    if (config.telegramEnabled && telegramValid) {
      telegram.push({
        eventKind: "incoming-chat",
        regionId,
        text: formatTelegramMessage({ kind: "incoming-chat", chats }, region.baseUrl),
        orderSns: [],
        deepLinkUrl: region.webchatUrl,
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

  if (hasEligibleChats && config.audioAlertsEnabled) {
    audio.push({
      eventKind: "incoming-chat",
      asset: "incoming-chat",
      volumePercent: config.incomingChatVolume,
      volume: config.incomingChatVolume / 100,
      repeatCount: config.incomingChatRepeats,
    });
  }

  let telegramSkippedReason: "disabled" | "missing-credentials" | null = null;
  if (!config.telegramEnabled) {
    telegramSkippedReason = "disabled";
  } else if ((hasEligibleOrders || hasEligibleChats) && !telegramValid) {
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
