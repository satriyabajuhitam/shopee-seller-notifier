import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXTENSION_CONFIG,
  type ExtensionConfig,
  type IncomingChatEvent,
  type InstantOrderEvent,
} from "../src/core/contracts.js";
import {
  decideAlertDispatch,
  formatTelegramMessage,
  type AlertDispatchContext,
} from "../src/core/alert-policy.js";

const BASE_TIME_MS = 1_732_680_000_000;

function makeOrder(
  orderSn: string,
  overrides: Partial<InstantOrderEvent> = {},
): InstantOrderEvent {
  return {
    kind: "instant-order",
    regionId: "seller.shopee.co.id",
    orderSn,
    shippingService: "GoSend Instant",
    pickupSla: "Atur pickup dalam 58m 36d",
    itemSummary: "Kopi Arabika 250g (x2)",
    detectedAtMs: BASE_TIME_MS,
    detectionSource: "network-intercept",
    ...overrides,
  };
}

function makeChat(
  overrides: Partial<IncomingChatEvent> = {},
): IncomingChatEvent {
  return {
    kind: "incoming-chat",
    regionId: "seller.shopee.co.id",
    conversationId: "conv-901",
    messageId: "msg-44",
    buyerName: "budi_shopper",
    unreadCount: 2,
    unreadDelta: 1,
    detectedAtMs: BASE_TIME_MS,
    detectionSource: "network-intercept",
    ...overrides,
  };
}

function makeEnabledConfig(
  overrides: Partial<ExtensionConfig> = {},
): ExtensionConfig {
  return {
    ...DEFAULT_EXTENSION_CONFIG,
    monitoringEnabled: true,
    instantOrderEnabled: true,
    incomingChatEnabled: true,
    desktopNotificationsEnabled: true,
    audioAlertsEnabled: true,
    telegramEnabled: true,
    telegramBotToken: "123456789:ABCDEFghijKLMNOpqrstUVwxyz",
    telegramChatId: "987654321",
    ...overrides,
  };
}

describe("Alert Policy & Message Formatter", () => {
  it("[POL-01] routes Instant Order to all three enabled Alert Channels even while Orders Monitored Tab is focused", () => {
    const config = makeEnabledConfig();
    const context: AlertDispatchContext = {
      windowFocused: true,
      activeTabKind: "orders",
      activeTabRegionId: "seller.shopee.co.id",
      nowMs: BASE_TIME_MS,
    };
    const order = makeOrder("261127D3T4TA0C");

    const plan = decideAlertDispatch([order], context, config);

    expect(plan.suppressed).toEqual([]);
    expect(plan.diagnostics).toEqual([]);
    expect(plan.telegramSkippedReason).toBeNull();

    expect(plan.desktop).toHaveLength(1);
    expect(plan.desktop[0]?.eventKind).toBe("instant-order");
    expect(plan.desktop[0]?.orderSns).toEqual(["261127D3T4TA0C"]);
    expect(plan.desktop[0]?.targetUrl).toBe(
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    );

    expect(plan.audio).toHaveLength(1);
    expect(plan.audio[0]).toEqual({
      eventKind: "instant-order",
      asset: "instant-order",
      volumePercent: 80,
      volume: 0.8,
      repeatCount: 2,
    });

    expect(plan.telegram).toHaveLength(1);
    expect(plan.telegram[0]?.eventKind).toBe("instant-order");
    expect(plan.telegram[0]?.orderSns).toEqual(["261127D3T4TA0C"]);
    expect(plan.telegram[0]?.text).toContain("🚨 PESANAN INSTANT BARU");
    expect(plan.telegram[0]?.text).toContain("261127D3T4TA0C");
    expect(plan.telegram[0]?.text).toContain("GoSend Instant");
    expect(plan.telegram[0]?.text).toContain(
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    );
  });

  it("[POL-02] suppresses Incoming Chat across Desktop, Audio, and Telegram while Webchat Monitored Tab is active and focused", () => {
    const config = makeEnabledConfig({ notifyChatWhenTabActive: false });
    const context: AlertDispatchContext = {
      windowFocused: true,
      activeTabKind: "webchat",
      activeTabRegionId: "seller.shopee.co.id",
      nowMs: BASE_TIME_MS,
    };
    const chat = makeChat();

    const plan = decideAlertDispatch([chat], context, config);

    expect(plan.desktop).toEqual([]);
    expect(plan.audio).toEqual([]);
    expect(plan.telegram).toEqual([]);
    expect(plan.suppressed).toEqual([
      { event: chat, reason: "active-webchat-tab-focused" },
    ]);
  });

  it("[POL-03] routes Incoming Chat to all enabled Alert Channels when notifyChatWhenTabActive override is enabled", () => {
    const config = makeEnabledConfig({ notifyChatWhenTabActive: true });
    const context: AlertDispatchContext = {
      windowFocused: true,
      activeTabKind: "webchat",
      activeTabRegionId: "seller.shopee.co.id",
      nowMs: BASE_TIME_MS,
    };
    const chat = makeChat();

    const plan = decideAlertDispatch([chat], context, config);

    expect(plan.suppressed).toEqual([]);
    expect(plan.desktop).toHaveLength(1);
    expect(plan.desktop[0]?.eventKind).toBe("incoming-chat");
    expect(plan.desktop[0]?.targetUrl).toBe(
      "https://seller.shopee.co.id/webchat/conversations",
    );

    expect(plan.audio).toHaveLength(1);
    expect(plan.audio[0]).toEqual({
      eventKind: "incoming-chat",
      asset: "incoming-chat",
      volumePercent: 80,
      volume: 0.8,
      repeatCount: 1,
    });

    expect(plan.telegram).toHaveLength(1);
    expect(plan.telegram[0]?.eventKind).toBe("incoming-chat");
    expect(plan.telegram[0]?.text).toContain("💬 CHAT PEMBELI BARU");
    expect(plan.telegram[0]?.text).toContain("budi_shopper");
    expect(plan.telegram[0]?.text).toContain(
      "https://seller.shopee.co.id/webchat/conversations",
    );
  });

  it("[POL-04] coalesces three simultaneous Instant Orders into one PII-free Alert Batch Telegram DM with deep link", () => {
    const config = makeEnabledConfig();
    const context: AlertDispatchContext = {
      windowFocused: false,
      activeTabKind: "none",
      nowMs: BASE_TIME_MS,
    };
    const orders: InstantOrderEvent[] = [
      makeOrder("261127A00001", {
        shippingService: "GoSend Instant",
        pickupSla: "Atur pickup dalam 58m",
        itemSummary: "Kopi Arabika 250g (x2)",
      }),
      makeOrder("261127A00002", {
        shippingService: "GrabExpress Instant",
        pickupSla: "Atur pickup dalam 45m",
        itemSummary: "Matcha Ceremonial 100g (x1)",
        detectedAtMs: BASE_TIME_MS + 1_000,
      }),
      makeOrder("261127A00003", {
        shippingService: "SPX Instant",
        pickupSla: "Atur pickup dalam 30m",
        itemSummary: "Teh Melati 50g (x3) Jl. Sudirman No. 10 +628123456789",
        detectedAtMs: BASE_TIME_MS + 2_000,
      }),
    ];

    const plan = decideAlertDispatch(orders, context, config);

    expect(plan.telegram).toHaveLength(1);
    expect(plan.audio).toHaveLength(1);
    expect(plan.desktop).toHaveLength(1);

    const dm = plan.telegram[0];
    expect(dm?.orderSns).toEqual([
      "261127A00001",
      "261127A00002",
      "261127A00003",
    ]);

    const directFormatted = formatTelegramMessage(
      orders,
      "https://seller.shopee.co.id",
    );
    expect(dm?.text).toBe(directFormatted);
    expect(dm?.text).toContain("🚨 PESANAN INSTANT BARU");
    expect(dm?.text).toContain("261127A00001");
    expect(dm?.text).toContain("261127A00002");
    expect(dm?.text).toContain("261127A00003");
    expect(dm?.text).toContain("GoSend Instant");
    expect(dm?.text).toContain("GrabExpress Instant");
    expect(dm?.text).toContain("SPX Instant");
    expect(dm?.text).toContain("Atur pickup dalam 58m");
    expect(dm?.text).toContain("Kopi Arabika 250g (x2)");
    expect(dm?.text).toContain("2024-11-27");
    expect(dm?.text).toContain(
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    );
    expect(dm?.text).not.toContain("+628123456789");
    expect(dm?.text).not.toContain("Jl. Sudirman No. 10");
  });

  it("[EDGE-POL-01] honors Master On/Off switch and per-event quick toggles before routing", () => {
    const context: AlertDispatchContext = {
      windowFocused: false,
      activeTabKind: "none",
      nowMs: BASE_TIME_MS,
    };
    const order = makeOrder("261127EDGE01");
    const chat = makeChat();

    const chatOffPlan = decideAlertDispatch(
      [order, chat],
      context,
      makeEnabledConfig({
        monitoringEnabled: true,
        instantOrderEnabled: true,
        incomingChatEnabled: false,
      }),
    );

    expect(chatOffPlan.desktop).toHaveLength(1);
    expect(chatOffPlan.desktop[0]?.eventKind).toBe("instant-order");
    expect(chatOffPlan.audio).toHaveLength(1);
    expect(chatOffPlan.audio[0]?.eventKind).toBe("instant-order");
    expect(chatOffPlan.telegram).toHaveLength(1);
    expect(chatOffPlan.telegram[0]?.eventKind).toBe("instant-order");
    expect(chatOffPlan.suppressed).toEqual([
      { event: chat, reason: "event-type-disabled" },
    ]);

    const masterOffPlan = decideAlertDispatch(
      [order, chat],
      context,
      makeEnabledConfig({
        monitoringEnabled: false,
        instantOrderEnabled: true,
        incomingChatEnabled: true,
      }),
    );

    expect(masterOffPlan.desktop).toEqual([]);
    expect(masterOffPlan.audio).toEqual([]);
    expect(masterOffPlan.telegram).toEqual([]);
    expect(masterOffPlan.suppressed).toEqual([
      { event: order, reason: "monitoring-disabled" },
      { event: chat, reason: "monitoring-disabled" },
    ]);
  });

  it("[EDGE-POL-02] delivers Incoming Chat alerts when Webchat tab is active inside an unfocused Chrome window", () => {
    const config = makeEnabledConfig({ notifyChatWhenTabActive: false });
    const context: AlertDispatchContext = {
      windowFocused: false,
      activeTabKind: "webchat",
      activeTabRegionId: "seller.shopee.co.id",
      nowMs: BASE_TIME_MS,
    };
    const chat = makeChat();

    const plan = decideAlertDispatch([chat], context, config);

    expect(plan.suppressed).toEqual([]);
    expect(plan.desktop).toHaveLength(1);
    expect(plan.desktop[0]?.eventKind).toBe("incoming-chat");
    expect(plan.audio).toHaveLength(1);
    expect(plan.audio[0]?.eventKind).toBe("incoming-chat");
    expect(plan.telegram).toHaveLength(1);
    expect(plan.telegram[0]?.eventKind).toBe("incoming-chat");
  });

  it("[ERR-POL-01] skips Telegram cleanly with a diagnostic warning when enabled without valid credentials while preserving Desktop and Audio", () => {
    const context: AlertDispatchContext = {
      windowFocused: false,
      activeTabKind: "none",
      nowMs: BASE_TIME_MS,
    };
    const order = makeOrder("261127ERR01");

    const emptyTokenPlan = decideAlertDispatch(
      [order],
      context,
      makeEnabledConfig({
        telegramEnabled: true,
        telegramBotToken: "",
        telegramChatId: "987654321",
      }),
    );

    expect(emptyTokenPlan.desktop).toHaveLength(1);
    expect(emptyTokenPlan.audio).toHaveLength(1);
    expect(emptyTokenPlan.telegram).toEqual([]);
    expect(emptyTokenPlan.telegramSkippedReason).toBe("missing-credentials");
    expect(emptyTokenPlan.diagnostics).toHaveLength(1);
    expect(emptyTokenPlan.diagnostics[0]?.level).toBe("warn");
    expect(emptyTokenPlan.diagnostics[0]?.category).toBe("telegram");
    expect(emptyTokenPlan.diagnostics[0]?.timestampMs).toBe(BASE_TIME_MS);
    expect(emptyTokenPlan.diagnostics[0]?.message.toLowerCase()).toContain(
      "telegram",
    );

    const invalidCredsPlan = decideAlertDispatch(
      [order],
      context,
      makeEnabledConfig({
        telegramEnabled: true,
        telegramBotToken: "12345:invalid token with spaces",
        telegramChatId: "not-a-numeric-chat-id",
      }),
    );

    expect(invalidCredsPlan.desktop).toHaveLength(1);
    expect(invalidCredsPlan.audio).toHaveLength(1);
    expect(invalidCredsPlan.telegram).toEqual([]);
    expect(invalidCredsPlan.telegramSkippedReason).toBe("missing-credentials");
    expect(invalidCredsPlan.diagnostics).toHaveLength(1);
    expect(invalidCredsPlan.diagnostics[0]?.message).not.toContain(
      "12345:invalid token with spaces",
    );

    const paddedTokenPlan = decideAlertDispatch(
      [order],
      context,
      makeEnabledConfig({
        telegramEnabled: true,
        telegramBotToken: " 123456789:ABCDEFghijKLMNOpqrstUVwxyz ",
        telegramChatId: "987654321",
      }),
    );

    expect(paddedTokenPlan.telegram).toEqual([]);
    expect(paddedTokenPlan.telegramSkippedReason).toBe("missing-credentials");
    expect(paddedTokenPlan.diagnostics).toHaveLength(1);

    const groupChatPlan = decideAlertDispatch(
      [order],
      context,
      makeEnabledConfig({
        telegramEnabled: true,
        telegramChatId: "-1001234567890",
      }),
    );

    expect(groupChatPlan.telegram).toHaveLength(1);
    expect(groupChatPlan.telegramSkippedReason).toBeNull();
    expect(groupChatPlan.diagnostics).toEqual([]);
  });

  it("handles multi-region mixed batches, non-default SellerRegionId deep links, and cross-region active-tab chat suppression", () => {
    const config = makeEnabledConfig({ notifyChatWhenTabActive: false });
    const context: AlertDispatchContext = {
      windowFocused: true,
      activeTabKind: "webchat",
      activeTabRegionId: "seller.shopee.co.id",
      nowMs: BASE_TIME_MS,
    };

    const idOrder1 = makeOrder("261127ID001", { regionId: "seller.shopee.co.id" });
    const idOrder2 = makeOrder("261127ID002", { regionId: "seller.shopee.co.id" });
    const myOrder = makeOrder("261127MY001", {
      regionId: "seller.shopee.com.my",
      shippingService: "SPX Instant",
    });
    const idChat = makeChat({
      regionId: "seller.shopee.co.id",
      conversationId: "conv-id",
    });
    const sgChat = makeChat({
      regionId: "seller.shopee.sg",
      conversationId: "conv-sg",
      buyerName: "sg_buyer",
      unreadCount: 4,
      unreadDelta: 2,
    });

    const plan = decideAlertDispatch(
      [idOrder1, idOrder2, myOrder, idChat, sgChat],
      context,
      config,
    );

    expect(plan.suppressed).toEqual([
      { event: idChat, reason: "active-webchat-tab-focused" },
    ]);

    expect(plan.desktop).toHaveLength(3);
    expect(plan.desktop.map((d) => [d.regionId, d.eventKind, d.targetUrl])).toEqual([
      [
        "seller.shopee.co.id",
        "instant-order",
        "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
      ],
      [
        "seller.shopee.com.my",
        "instant-order",
        "https://seller.shopee.com.my/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
      ],
      [
        "seller.shopee.sg",
        "incoming-chat",
        "https://seller.shopee.sg/webchat/conversations",
      ],
    ]);

    expect(plan.audio).toHaveLength(2);
    expect(plan.audio.map((a) => a.eventKind)).toEqual([
      "instant-order",
      "incoming-chat",
    ]);

    expect(plan.telegram).toHaveLength(3);
    expect(plan.telegram[0]?.orderSns).toEqual(["261127ID001", "261127ID002"]);
    expect(plan.telegram[1]?.deepLinkUrl).toBe(
      "https://seller.shopee.com.my/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    );
    expect(plan.telegram[2]?.deepLinkUrl).toBe(
      "https://seller.shopee.sg/webchat/conversations",
    );

    const trailingSlashFormatted = formatTelegramMessage(
      [myOrder],
      "https://seller.shopee.com.my///",
    );
    expect(trailingSlashFormatted).toContain(
      "Buka Pesanan: https://seller.shopee.com.my/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    );

    const fallbackRegionFormatted = formatTelegramMessage(
      { kind: "incoming-chat", chats: [sgChat] },
      "   ",
    );
    expect(fallbackRegionFormatted).toContain(
      "Buka Chat: https://seller.shopee.sg/webchat/conversations",
    );
  });

  it("scrubs multi-region buyer PII, normalizes embedded newlines, and omits empty scrubbed optional lines", () => {
    const order = makeOrder("261127PII01", {
      regionId: "seller.shopee.sg",
      shippingService: "GrabExpress Instant",
      pickupSla: "Pickup before 14:00\nTelp: +65 9123 4567",
      itemSummary:
        "Matcha\n• No. Pesanan: SPOOF\tAddress: 123 Orchard Road | Komplek Melati Blok B2",
    });
    const chat = makeChat({
      regionId: "seller.shopee.com.my",
      buyerName: "buyer_my +60 12-345 6789",
    });

    const orderText = formatTelegramMessage([order]);
    expect(orderText).not.toContain("+65 9123 4567");
    expect(orderText).not.toContain("123 Orchard Road");
    expect(orderText).not.toContain("Komplek Melati Blok B2");
    expect(orderText).not.toContain("SPOOF\n");
    expect(orderText).toContain("Batas Pickup: Pickup before 14:00 [REDACTED]");
    expect(orderText).not.toContain("\n• No. Pesanan: SPOOF");

    const chatText = formatTelegramMessage({ kind: "incoming-chat", chats: [chat] });
    expect(chatText).not.toContain("+60 12-345 6789");
    expect(chatText).toContain("buyer_my [REDACTED]");

    const whitespaceOptionalOrder = makeOrder("261127WS01", {
      pickupSla: "   ",
      itemSummary: "\n\t  ",
    });
    const wsText = formatTelegramMessage([whitespaceOptionalOrder]);
    expect(wsText).not.toContain("Batas Pickup:");
    expect(wsText).not.toContain("Produk:");
  });

  it("deduplicates duplicate orderSn within a batch, handles empty inputs, and survives extreme timestamps", () => {
    const config = makeEnabledConfig();
    const context: AlertDispatchContext = {
      windowFocused: false,
      activeTabKind: "none",
      nowMs: BASE_TIME_MS,
    };

    const emptyPlan = decideAlertDispatch([], context, config);
    expect(emptyPlan.desktop).toEqual([]);
    expect(emptyPlan.audio).toEqual([]);
    expect(emptyPlan.telegram).toEqual([]);
    expect(emptyPlan.suppressed).toEqual([]);
    expect(emptyPlan.diagnostics).toEqual([]);
    expect(emptyPlan.telegramSkippedReason).toBeNull();
    expect(formatTelegramMessage([])).toBe("");
    expect(formatTelegramMessage({ kind: "incoming-chat", chats: [] })).toBe("");

    const dupA = makeOrder("261127DUP01", {
      pickupSla: undefined,
      detectedAtMs: BASE_TIME_MS,
    });
    const dupB = makeOrder("261127DUP01", {
      pickupSla: "Atur pickup dalam 20m",
      detectedAtMs: Number.MAX_SAFE_INTEGER,
    });

    const dupPlan = decideAlertDispatch([dupA, dupB], context, config);
    expect(dupPlan.desktop).toHaveLength(1);
    expect(dupPlan.desktop[0]?.title).toBe("🚨 PESANAN INSTANT BARU");
    expect(dupPlan.desktop[0]?.orderSns).toEqual(["261127DUP01"]);
    expect(dupPlan.telegram).toHaveLength(1);
    expect(dupPlan.telegram[0]?.orderSns).toEqual(["261127DUP01"]);
    expect(dupPlan.telegram[0]?.text).toContain("Atur pickup dalam 20m");
    expect(dupPlan.telegram[0]?.text).toContain("Waktu: -");
  });

  it("respects individual channel toggles and does not emit missing-credentials warnings when all events are suppressed", () => {
    const order = makeOrder("261127TOG01");
    const chat = makeChat();

    const orderOffPlan = decideAlertDispatch(
      [order, chat],
      { windowFocused: true, activeTabKind: "orders", nowMs: BASE_TIME_MS },
      makeEnabledConfig({
        instantOrderEnabled: false,
        incomingChatEnabled: true,
        desktopNotificationsEnabled: false,
        audioAlertsEnabled: true,
        telegramEnabled: false,
      }),
    );

    expect(orderOffPlan.suppressed).toEqual([
      { event: order, reason: "event-type-disabled" },
    ]);
    expect(orderOffPlan.desktop).toEqual([]);
    expect(orderOffPlan.audio).toHaveLength(1);
    expect(orderOffPlan.audio[0]?.eventKind).toBe("incoming-chat");
    expect(orderOffPlan.telegram).toEqual([]);
    expect(orderOffPlan.telegramSkippedReason).toBe("disabled");

    const suppressedWithBadCredsPlan = decideAlertDispatch(
      [chat],
      { windowFocused: true, activeTabKind: "webchat", nowMs: BASE_TIME_MS },
      makeEnabledConfig({
        notifyChatWhenTabActive: false,
        telegramEnabled: true,
        telegramBotToken: "",
        telegramChatId: "",
      }),
    );

    expect(suppressedWithBadCredsPlan.suppressed).toEqual([
      { event: chat, reason: "active-webchat-tab-focused" },
    ]);
    expect(suppressedWithBadCredsPlan.diagnostics).toEqual([]);
    expect(suppressedWithBadCredsPlan.telegramSkippedReason).toBeNull();
  });
});
