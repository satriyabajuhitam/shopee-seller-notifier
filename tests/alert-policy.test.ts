import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXTENSION_CONFIG,
  type ExtensionConfig,
  type InstantOrderEvent,
  type SameDayOrderEvent,
} from "../src/core/contracts.js";
import {
  decideAlertDispatch,
  formatOrderBatchMessage,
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

function makeSameDayOrder(
  orderSn: string,
  overrides: Partial<SameDayOrderEvent> = {},
): SameDayOrderEvent {
  return {
    kind: "same-day-order",
    regionId: "seller.shopee.co.id",
    orderSn,
    shippingService: "SPX Same Day",
    pickupSla: "Atur pickup sebelum 15:00",
    itemSummary: "Matcha Latte 1L (x1)",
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
    sameDayEnabled: true,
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
    expect(plan.telegram[0]?.deepLinkUrl).toBe(
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    );
    expect(plan.telegram[0]?.text).toContain("🚨 ORDER INSTANT BARU");
    expect(plan.telegram[0]?.text).toContain("- No. Pesanan: 261127D3T4TA0C");
    expect(plan.telegram[0]?.text).toContain("- Kurir: GoSend Instant");
    expect(plan.telegram[0]?.text).toContain(
      "- Batas Pickup: Atur pickup dalam 58m 36d",
    );
    expect(plan.telegram[0]?.text).toContain("- Produk: Kopi Arabika 250g (x2)");
    expect(plan.telegram[0]?.text).not.toContain("Waktu:");
    expect(plan.telegram[0]?.text).not.toContain("Buka Pesanan:");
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
    expect(dm?.deepLinkUrl).toBe(
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    );
    expect(dm?.text).toContain("🚨 ORDER INSTANT BARU (3 order)");
    expect(dm?.text).toContain("- No. Pesanan: 261127A00001");
    expect(dm?.text).toContain("- No. Pesanan: 261127A00002");
    expect(dm?.text).toContain("- No. Pesanan: 261127A00003");
    expect(dm?.text).toContain("- Kurir: GoSend Instant");
    expect(dm?.text).toContain("- Kurir: GrabExpress Instant");
    expect(dm?.text).toContain("- Kurir: SPX Instant");
    expect(dm?.text).toContain("- Batas Pickup: Atur pickup dalam 58m");
    expect(dm?.text).toContain("- Produk: Kopi Arabika 250g (x2)");
    expect(dm?.text).toContain("\n\n- No. Pesanan: 261127A00002");
    expect(dm?.text).toContain("\n\n- No. Pesanan: 261127A00003");
    expect(dm?.text).not.toContain("Waktu:");
    expect(dm?.text).not.toContain("Buka Pesanan:");
    expect(dm?.text).not.toContain("+628123456789");
    expect(dm?.text).not.toContain("Jl. Sudirman No. 10");
  });

  it("[POL-05] delivers Same Day Orders across all enabled Alert Channels regardless of focus and coalesces into a separate PII-free Alert Batch", () => {
    const config = makeEnabledConfig({
      instantOrderVolume: 80,
      instantOrderRepeats: 2,
      sameDayOrderVolume: 65,
      sameDayOrderRepeats: 1,
    });
    const context: AlertDispatchContext = {
      windowFocused: true,
      activeTabKind: "orders",
      activeTabRegionId: "seller.shopee.co.id",
      nowMs: BASE_TIME_MS,
    };

    const instantOrders: InstantOrderEvent[] = [
      makeOrder("261127IN01", {
        shippingService: "GoSend Instant",
        pickupSla: "Atur pickup dalam 58m 36d",
        itemSummary: "Kopi Arabika 250g (x2)",
      }),
      makeOrder("261127IN02", {
        shippingService: "GrabExpress Instant",
        pickupSla: "Atur pickup dalam 45m",
        itemSummary: "Espresso Blend 500g (x1)",
        detectedAtMs: BASE_TIME_MS + 1_000,
      }),
    ];

    const sameDayOrders: SameDayOrderEvent[] = [
      makeSameDayOrder("261127SD01", {
        shippingService: "SPX Same Day",
        pickupSla: "Atur pickup sebelum 15:00",
        itemSummary: "Matcha Latte 1L (x1)",
        detectedAtMs: BASE_TIME_MS + 2_000,
      }),
      makeSameDayOrder("261127SD02", {
        shippingService: "GrabExpress Same Day",
        pickupSla: "Atur pickup sebelum 16:00",
        itemSummary: "Hojicha 250g (x2) Jl. Thamrin No. 88 +628111222333",
        detectedAtMs: BASE_TIME_MS + 3_000,
      }),
    ];

    const plan = decideAlertDispatch(
      [...instantOrders, ...sameDayOrders],
      context,
      config,
    );

    expect(plan.suppressed).toEqual([]);
    expect(plan.diagnostics).toEqual([]);
    expect(plan.telegramSkippedReason).toBeNull();

    expect(plan.desktop).toHaveLength(2);
    expect(plan.desktop[0]).toEqual({
      eventKind: "instant-order",
      regionId: "seller.shopee.co.id",
      title: "🚨 2 ORDER INSTANT BARU",
      message: "Pesanan: 261127IN01, 261127IN02",
      targetUrl:
        "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
      orderSns: ["261127IN01", "261127IN02"],
    });
    expect(plan.desktop[1]).toEqual({
      eventKind: "same-day-order",
      regionId: "seller.shopee.co.id",
      title: "📦 2 ORDER SAME DAY",
      message: "Pesanan: 261127SD01, 261127SD02",
      targetUrl:
        "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
      orderSns: ["261127SD01", "261127SD02"],
    });

    expect(plan.audio).toEqual([
      {
        eventKind: "instant-order",
        asset: "instant-order",
        volumePercent: 80,
        volume: 0.8,
        repeatCount: 2,
      },
      {
        eventKind: "same-day-order",
        asset: "same-day-order",
        volumePercent: 65,
        volume: 0.65,
        repeatCount: 1,
      },
    ]);

    expect(plan.telegram).toHaveLength(2);
    const instantBatch = plan.telegram[0];
    const sameDayBatch = plan.telegram[1];

    expect(instantBatch?.eventKind).toBe("instant-order");
    expect(instantBatch?.orderSns).toEqual(["261127IN01", "261127IN02"]);
    expect(instantBatch?.text).toContain("🚨 ORDER INSTANT BARU (2 order)");
    expect(instantBatch?.text).toContain("- No. Pesanan: 261127IN01");
    expect(instantBatch?.text).toContain("\n\n- No. Pesanan: 261127IN02");
    expect(instantBatch?.text).not.toContain("ORDER SAME DAY");
    expect(instantBatch?.text).not.toContain("261127SD01");
    expect(instantBatch?.text).not.toContain("261127SD02");
    expect(instantBatch?.text).not.toContain("Waktu:");
    expect(instantBatch?.text).not.toContain("Buka Pesanan:");

    expect(sameDayBatch?.eventKind).toBe("same-day-order");
    expect(sameDayBatch?.orderSns).toEqual(["261127SD01", "261127SD02"]);
    expect(sameDayBatch?.deepLinkUrl).toBe(
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    );
    expect(sameDayBatch?.text).toBe(
      formatTelegramMessage(
        { kind: "same-day-order", orders: sameDayOrders },
        "https://seller.shopee.co.id",
      ),
    );
    expect(sameDayBatch?.text).toContain("📦 ORDER SAME DAY (2 order)");
    expect(sameDayBatch?.text).toContain("- No. Pesanan: 261127SD01");
    expect(sameDayBatch?.text).toContain("\n\n- No. Pesanan: 261127SD02");
    expect(sameDayBatch?.text).toContain("- Kurir: SPX Same Day");
    expect(sameDayBatch?.text).toContain("- Kurir: GrabExpress Same Day");
    expect(sameDayBatch?.text).toContain(
      "- Batas Pickup: Atur pickup sebelum 15:00",
    );
    expect(sameDayBatch?.text).toContain("- Produk: Matcha Latte 1L (x1)");
    expect(sameDayBatch?.text).not.toContain("Waktu:");
    expect(sameDayBatch?.text).not.toContain("Buka Pesanan:");
    expect(sameDayBatch?.text).not.toContain("ORDER INSTANT");
    expect(sameDayBatch?.text).not.toContain("261127IN01");
    expect(sameDayBatch?.text).not.toContain("+628111222333");
    expect(sameDayBatch?.text).not.toContain("Jl. Thamrin No. 88");

    const singleSameDayPlan = decideAlertDispatch(
      [sameDayOrders[0]!],
      context,
      config,
    );
    expect(singleSameDayPlan.desktop[0]?.title).toBe("📦 ORDER SAME DAY");
    expect(singleSameDayPlan.desktop[0]?.eventKind).toBe("same-day-order");
    expect(singleSameDayPlan.telegram[0]?.text.split("\n")[0]).toBe(
      "📦 ORDER SAME DAY",
    );
    expect(formatTelegramMessage([sameDayOrders[0]!])).toBe(
      singleSameDayPlan.telegram[0]?.text,
    );
    expect(formatTelegramMessage({ kind: "same-day-order", orders: [] })).toBe("");
  });

  it("[EDGE-POL-01] honors Master On/Off switch and per-tier quick toggles symmetrically before routing", () => {
    const context: AlertDispatchContext = {
      windowFocused: false,
      activeTabKind: "none",
      nowMs: BASE_TIME_MS,
    };
    const instantOrder = makeOrder("261127EDGE01");
    const sameDayOrder = makeSameDayOrder("261127EDGE02");

    const sameDayOffPlan = decideAlertDispatch(
      [instantOrder, sameDayOrder],
      context,
      makeEnabledConfig({
        monitoringEnabled: true,
        instantOrderEnabled: true,
        sameDayEnabled: false,
      }),
    );

    expect(sameDayOffPlan.desktop.map((d) => d.eventKind)).toEqual([
      "instant-order",
    ]);
    expect(sameDayOffPlan.audio.map((a) => a.eventKind)).toEqual([
      "instant-order",
    ]);
    expect(sameDayOffPlan.telegram.map((t) => t.eventKind)).toEqual([
      "instant-order",
    ]);
    expect(sameDayOffPlan.telegram[0]?.orderSns).toEqual(["261127EDGE01"]);
    expect(sameDayOffPlan.suppressed).toEqual([
      { event: sameDayOrder, reason: "event-type-disabled" },
    ]);

    const instantOffPlan = decideAlertDispatch(
      [instantOrder, sameDayOrder],
      context,
      makeEnabledConfig({
        monitoringEnabled: true,
        instantOrderEnabled: false,
        sameDayEnabled: true,
      }),
    );

    expect(instantOffPlan.desktop.map((d) => d.eventKind)).toEqual([
      "same-day-order",
    ]);
    expect(instantOffPlan.audio.map((a) => a.eventKind)).toEqual([
      "same-day-order",
    ]);
    expect(instantOffPlan.telegram.map((t) => t.eventKind)).toEqual([
      "same-day-order",
    ]);
    expect(instantOffPlan.telegram[0]?.orderSns).toEqual(["261127EDGE02"]);
    expect(instantOffPlan.suppressed).toEqual([
      { event: instantOrder, reason: "event-type-disabled" },
    ]);

    const masterOffPlan = decideAlertDispatch(
      [instantOrder, sameDayOrder],
      context,
      makeEnabledConfig({
        monitoringEnabled: false,
        instantOrderEnabled: true,
        sameDayEnabled: true,
      }),
    );

    expect(masterOffPlan.desktop).toEqual([]);
    expect(masterOffPlan.audio).toEqual([]);
    expect(masterOffPlan.telegram).toEqual([]);
    expect(masterOffPlan.suppressed).toEqual([
      { event: instantOrder, reason: "monitoring-disabled" },
      { event: sameDayOrder, reason: "monitoring-disabled" },
    ]);
  });

  it("[ERR-POL-01] skips Telegram cleanly with a diagnostic warning when enabled without valid credentials while preserving Desktop and Audio", () => {
    const context: AlertDispatchContext = {
      windowFocused: false,
      activeTabKind: "none",
      nowMs: BASE_TIME_MS,
    };
    const order = makeOrder("261127ERR01");
    const sameDayOrder = makeSameDayOrder("261127ERR02");

    const emptyTokenPlan = decideAlertDispatch(
      [order, sameDayOrder],
      context,
      makeEnabledConfig({
        telegramEnabled: true,
        telegramBotToken: "",
        telegramChatId: "987654321",
      }),
    );

    expect(emptyTokenPlan.desktop).toHaveLength(2);
    expect(emptyTokenPlan.audio.map((a) => a.asset)).toEqual([
      "instant-order",
      "same-day-order",
    ]);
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

  it("handles multi-region mixed batches and non-default SellerRegionId deep links", () => {
    const config = makeEnabledConfig();
    const context: AlertDispatchContext = {
      windowFocused: true,
      activeTabKind: "orders",
      activeTabRegionId: "seller.shopee.co.id",
      nowMs: BASE_TIME_MS,
    };

    const idOrder1 = makeOrder("261127ID001", { regionId: "seller.shopee.co.id" });
    const idOrder2 = makeOrder("261127ID002", { regionId: "seller.shopee.co.id" });
    const myOrder = makeOrder("261127MY001", {
      regionId: "seller.shopee.com.my",
      shippingService: "SPX Instant",
    });

    const plan = decideAlertDispatch(
      [idOrder1, idOrder2, myOrder],
      context,
      config,
    );

    expect(plan.suppressed).toEqual([]);

    expect(plan.desktop).toHaveLength(2);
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
    ]);

    expect(plan.audio).toHaveLength(1);
    expect(plan.audio.map((a) => a.eventKind)).toEqual(["instant-order"]);

    expect(plan.telegram).toHaveLength(2);
    expect(plan.telegram[0]?.orderSns).toEqual(["261127ID001", "261127ID002"]);
    expect(plan.telegram[1]?.deepLinkUrl).toBe(
      "https://seller.shopee.com.my/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    );

    const trailingSlashFormatted = formatTelegramMessage(
      [myOrder],
      "https://seller.shopee.com.my///",
    );
    expect(trailingSlashFormatted).toContain("🚨 ORDER INSTANT BARU");
    expect(trailingSlashFormatted).toContain("- No. Pesanan: 261127MY001");
    expect(trailingSlashFormatted).not.toContain("Buka Pesanan:");
  });

  it("scrubs multi-region buyer PII, normalizes embedded newlines, and omits empty scrubbed optional lines", () => {
    const order = makeOrder("261127PII01", {
      regionId: "seller.shopee.sg",
      shippingService: "GrabExpress Instant",
      pickupSla: "Pickup before 14:00\nTelp: +65 9123 4567",
      itemSummary:
        "Matcha\n- No. Pesanan: SPOOF\tAddress: 123 Orchard Road | Komplek Melati Blok B2",
    });

    const orderText = formatTelegramMessage([order]);
    expect(orderText).not.toContain("+65 9123 4567");
    expect(orderText).not.toContain("123 Orchard Road");
    expect(orderText).not.toContain("Komplek Melati Blok B2");
    expect(orderText).not.toContain("SPOOF\n");
    expect(orderText).toContain("- Batas Pickup: Pickup before 14:00 [REDACTED]");
    expect(orderText).not.toContain("\n- No. Pesanan: SPOOF");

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
    expect(formatTelegramMessage({ kind: "instant-order", orders: [] })).toBe("");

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
    expect(dupPlan.desktop[0]?.title).toBe("🚨 ORDER INSTANT BARU");
    expect(dupPlan.desktop[0]?.orderSns).toEqual(["261127DUP01"]);
    expect(dupPlan.telegram).toHaveLength(1);
    expect(dupPlan.telegram[0]?.orderSns).toEqual(["261127DUP01"]);
    expect(dupPlan.telegram[0]?.text).toContain("- No. Pesanan: 261127DUP01");
    expect(dupPlan.telegram[0]?.text).toContain("- Batas Pickup: Atur pickup dalam 20m");
    expect(dupPlan.telegram[0]?.text).not.toContain("Waktu:");
    expect(dupPlan.telegram[0]?.text).not.toContain("Buka Pesanan:");
  });

  it("respects individual channel toggles and does not emit missing-credentials warnings when all events are suppressed", () => {
    const order = makeOrder("261127TOG01");

    const orderOffPlan = decideAlertDispatch(
      [order],
      { windowFocused: true, activeTabKind: "orders", nowMs: BASE_TIME_MS },
      makeEnabledConfig({
        instantOrderEnabled: false,
        desktopNotificationsEnabled: false,
        audioAlertsEnabled: true,
        telegramEnabled: false,
      }),
    );

    expect(orderOffPlan.suppressed).toEqual([
      { event: order, reason: "event-type-disabled" },
    ]);
    expect(orderOffPlan.desktop).toEqual([]);
    expect(orderOffPlan.audio).toEqual([]);
    expect(orderOffPlan.telegram).toEqual([]);
    expect(orderOffPlan.telegramSkippedReason).toBe("disabled");

    const suppressedWithBadCredsPlan = decideAlertDispatch(
      [order],
      { windowFocused: false, activeTabKind: "none", nowMs: BASE_TIME_MS },
      makeEnabledConfig({
        instantOrderEnabled: false,
        telegramEnabled: true,
        telegramBotToken: "",
        telegramChatId: "",
      }),
    );

    expect(suppressedWithBadCredsPlan.suppressed).toEqual([
      { event: order, reason: "event-type-disabled" },
    ]);
    expect(suppressedWithBadCredsPlan.diagnostics).toEqual([]);
    expect(suppressedWithBadCredsPlan.telegramSkippedReason).toBeNull();
  });

  it("[POL-06] routes Instant Order and Same Day Order Alert Batches independently to WhatsApp-only or Telegram-and-WhatsApp in parallel", () => {
    const context: AlertDispatchContext = {
      windowFocused: true,
      activeTabKind: "orders",
      activeTabRegionId: "seller.shopee.co.id",
      nowMs: BASE_TIME_MS,
    };

    const instantOrders: InstantOrderEvent[] = [
      makeOrder("261127IN01", {
        shippingService: "GoSend Instant",
        pickupSla: "Atur pickup dalam 58m 36d",
        itemSummary: "Kopi Arabika 250g (x2)",
      }),
      makeOrder("261127IN02", {
        shippingService: "GrabExpress Instant",
        pickupSla: "Atur pickup dalam 45m",
        itemSummary: "Espresso Blend 500g (x1) Jl. Sudirman No. 10 +628123456789",
        detectedAtMs: BASE_TIME_MS + 1_000,
      }),
    ];

    const sameDayOrders: SameDayOrderEvent[] = [
      makeSameDayOrder("261127SD01", {
        shippingService: "SPX Same Day",
        pickupSla: "Atur pickup sebelum 15:00",
        itemSummary: "Matcha Latte 1L (x1)",
        detectedAtMs: BASE_TIME_MS + 2_000,
      }),
      makeSameDayOrder("261127SD02", {
        shippingService: "GrabExpress Same Day",
        pickupSla: "Atur pickup sebelum 16:00",
        itemSummary: "Hojicha 250g (x2) Jl. Thamrin No. 88 +628111222333",
        detectedAtMs: BASE_TIME_MS + 3_000,
      }),
    ];

    const whatsappOnlyConfig = makeEnabledConfig({
      telegramEnabled: false,
      telegramBotToken: "",
      telegramChatId: "",
      whatsappEnabled: true,
      whatsappGatewayUrl: "https://gateway.example.com",
      whatsappUsername: "admin",
      whatsappPassword: "secret-pass-123",
      whatsappTargetPhone: "120363000000000000@g.us",
    });

    const waOnlyPlan = decideAlertDispatch(
      [...instantOrders, ...sameDayOrders],
      context,
      whatsappOnlyConfig,
    );

    expect(waOnlyPlan.suppressed).toEqual([]);
    expect(waOnlyPlan.diagnostics).toEqual([]);
    expect(waOnlyPlan.telegram).toEqual([]);
    expect(waOnlyPlan.telegramSkippedReason).toBe("disabled");
    expect(waOnlyPlan.whatsappSkippedReason).toBeNull();
    expect(waOnlyPlan.desktop).toHaveLength(2);
    expect(waOnlyPlan.audio).toHaveLength(2);
    expect(waOnlyPlan.whatsapp).toHaveLength(2);

    const waInstant = waOnlyPlan.whatsapp[0];
    const waSameDay = waOnlyPlan.whatsapp[1];
    expect(waInstant?.eventKind).toBe("instant-order");
    expect(waInstant?.regionId).toBe("seller.shopee.co.id");
    expect(waInstant?.orderSns).toEqual(["261127IN01", "261127IN02"]);
    expect(waInstant?.deepLinkUrl).toBe(
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    );
    expect(waInstant?.text).toBe(
      formatTelegramMessage({ kind: "instant-order", orders: instantOrders }),
    );
    expect(waInstant?.text).toContain("🚨 ORDER INSTANT BARU (2 order)");
    expect(waInstant?.text).not.toContain("+628123456789");
    expect(waInstant?.text).not.toContain("Jl. Sudirman No. 10");

    expect(waSameDay?.eventKind).toBe("same-day-order");
    expect(waSameDay?.regionId).toBe("seller.shopee.co.id");
    expect(waSameDay?.orderSns).toEqual(["261127SD01", "261127SD02"]);
    expect(waSameDay?.text).toBe(
      formatTelegramMessage({ kind: "same-day-order", orders: sameDayOrders }),
    );
    expect(waSameDay?.text).toContain("📦 ORDER SAME DAY (2 order)");
    expect(waSameDay?.text).not.toContain("+628111222333");
    expect(waSameDay?.text).not.toContain("Jl. Thamrin No. 88");

    const bothConfig = makeEnabledConfig({
      telegramEnabled: true,
      whatsappEnabled: true,
      whatsappGatewayUrl: "http://localhost:3000",
      whatsappUsername: "",
      whatsappPassword: "",
      whatsappTargetPhone: "628123456789",
    });

    const parallelPlan = decideAlertDispatch(
      [...instantOrders, ...sameDayOrders],
      context,
      bothConfig,
    );

    expect(parallelPlan.telegramSkippedReason).toBeNull();
    expect(parallelPlan.whatsappSkippedReason).toBeNull();
    expect(parallelPlan.telegram).toHaveLength(2);
    expect(parallelPlan.whatsapp).toHaveLength(2);
    expect(parallelPlan.whatsapp[0]?.text).toBe(parallelPlan.telegram[0]?.text);
    expect(parallelPlan.whatsapp[1]?.text).toBe(parallelPlan.telegram[1]?.text);
    expect(parallelPlan.whatsapp[0]?.text).toBe(
      formatOrderBatchMessage({ kind: "instant-order", orders: instantOrders }),
    );
    expect(parallelPlan.whatsapp[1]?.text).toBe(
      formatOrderBatchMessage({ kind: "same-day-order", orders: sameDayOrders }),
    );
  });

  it("[EDGE-POL-02] suppresses WhatsApp order routing when monitoring, WhatsApp channel, or specific order tier is disabled", () => {
    const context: AlertDispatchContext = {
      windowFocused: false,
      activeTabKind: "none",
      nowMs: BASE_TIME_MS,
    };
    const instantOrder = makeOrder("261127WAEDGE01");
    const sameDayOrder = makeSameDayOrder("261127WAEDGE02");

    const baseWhatsAppConfig = {
      telegramEnabled: false,
      telegramBotToken: "",
      telegramChatId: "",
      whatsappEnabled: true,
      whatsappGatewayUrl: "https://gateway.example.com",
      whatsappUsername: "admin",
      whatsappPassword: "secret-pass-123",
      whatsappTargetPhone: "120363000000000000@g.us",
    };

    const sameDayOffPlan = decideAlertDispatch(
      [instantOrder, sameDayOrder],
      context,
      makeEnabledConfig({
        ...baseWhatsAppConfig,
        monitoringEnabled: true,
        instantOrderEnabled: true,
        sameDayEnabled: false,
      }),
    );

    expect(sameDayOffPlan.whatsappSkippedReason).toBeNull();
    expect(sameDayOffPlan.whatsapp.map((w) => w.eventKind)).toEqual([
      "instant-order",
    ]);
    expect(sameDayOffPlan.whatsapp[0]?.orderSns).toEqual(["261127WAEDGE01"]);
    expect(sameDayOffPlan.whatsapp[0]?.text).toBe(
      formatOrderBatchMessage([instantOrder]),
    );
    expect(sameDayOffPlan.suppressed).toEqual([
      { event: sameDayOrder, reason: "event-type-disabled" },
    ]);

    const instantOffPlan = decideAlertDispatch(
      [instantOrder, sameDayOrder],
      context,
      makeEnabledConfig({
        ...baseWhatsAppConfig,
        monitoringEnabled: true,
        instantOrderEnabled: false,
        sameDayEnabled: true,
      }),
    );

    expect(instantOffPlan.whatsappSkippedReason).toBeNull();
    expect(instantOffPlan.whatsapp.map((w) => w.eventKind)).toEqual([
      "same-day-order",
    ]);
    expect(instantOffPlan.whatsapp[0]?.orderSns).toEqual(["261127WAEDGE02"]);
    expect(instantOffPlan.whatsapp[0]?.text).toBe(
      formatOrderBatchMessage([sameDayOrder]),
    );
    expect(instantOffPlan.suppressed).toEqual([
      { event: instantOrder, reason: "event-type-disabled" },
    ]);

    const masterOffPlan = decideAlertDispatch(
      [instantOrder, sameDayOrder],
      context,
      makeEnabledConfig({
        ...baseWhatsAppConfig,
        monitoringEnabled: false,
        instantOrderEnabled: true,
        sameDayEnabled: true,
      }),
    );

    expect(masterOffPlan.whatsapp).toEqual([]);
    expect(masterOffPlan.whatsappSkippedReason).toBeNull();
    expect(masterOffPlan.diagnostics).toEqual([]);
    expect(masterOffPlan.suppressed).toEqual([
      { event: instantOrder, reason: "monitoring-disabled" },
      { event: sameDayOrder, reason: "monitoring-disabled" },
    ]);

    const channelOffPlan = decideAlertDispatch(
      [instantOrder, sameDayOrder],
      context,
      makeEnabledConfig({
        ...baseWhatsAppConfig,
        whatsappEnabled: false,
      }),
    );

    expect(channelOffPlan.whatsapp).toEqual([]);
    expect(channelOffPlan.whatsappSkippedReason).toBe("disabled");
    expect(channelOffPlan.diagnostics).toEqual([]);
  });

  it("[ERR-POL-02] skips WhatsApp cleanly with a secret-redacted diagnostic warning when enabled with invalid or incomplete gateway settings while preserving other channels", () => {
    const context: AlertDispatchContext = {
      windowFocused: false,
      activeTabKind: "none",
      nowMs: BASE_TIME_MS,
    };
    const instantOrder = makeOrder("261127WAERR01");
    const sameDayOrder = makeSameDayOrder("261127WAERR02");

    const invalidUrlCases = [
      "",
      "http://gateway.example.com",
      "http://localhost.evil.com",
      "https://admin:secret-pass-123@gateway.example.com",
      "not a url",
    ];

    for (const badUrl of invalidUrlCases) {
      const plan = decideAlertDispatch(
        [instantOrder, sameDayOrder],
        context,
        makeEnabledConfig({
          whatsappEnabled: true,
          whatsappGatewayUrl: badUrl,
          whatsappUsername: "admin",
          whatsappPassword: "secret-pass-123",
          whatsappTargetPhone: "120363000000000000@g.us",
        }),
      );

      expect(plan.desktop).toHaveLength(2);
      expect(plan.audio.map((a) => a.asset)).toEqual([
        "instant-order",
        "same-day-order",
      ]);
      expect(plan.telegram).toHaveLength(2);
      expect(plan.telegramSkippedReason).toBeNull();
      expect(plan.whatsapp).toEqual([]);
      expect(plan.whatsappSkippedReason).toBe("missing-credentials");
      expect(plan.diagnostics).toHaveLength(1);
      expect(plan.diagnostics[0]?.level).toBe("warn");
      expect(plan.diagnostics[0]?.category).toBe("whatsapp");
      expect(plan.diagnostics[0]?.timestampMs).toBe(BASE_TIME_MS);
      expect(plan.diagnostics[0]?.message).not.toContain("secret-pass-123");
      expect(plan.diagnostics[0]?.message).not.toContain("admin:secret-pass-123");
      expect(plan.diagnostics[0]?.message).not.toContain(
        "YWRtaW46c2VjcmV0LXBhc3MtMTIz",
      );
    }

    const invalidTargetCases = [
      "",
      "120363 0000@g.us",
      "abc@invalid",
      "123",
      " 628123456789 ",
    ];

    for (const badTarget of invalidTargetCases) {
      const plan = decideAlertDispatch(
        [instantOrder],
        context,
        makeEnabledConfig({
          whatsappEnabled: true,
          whatsappGatewayUrl: "https://gateway.example.com",
          whatsappUsername: "",
          whatsappPassword: "",
          whatsappTargetPhone: badTarget,
        }),
      );

      expect(plan.desktop).toHaveLength(1);
      expect(plan.audio).toHaveLength(1);
      expect(plan.telegram).toHaveLength(1);
      expect(plan.whatsapp).toEqual([]);
      expect(plan.whatsappSkippedReason).toBe("missing-credentials");
      expect(plan.diagnostics).toHaveLength(1);
      expect(plan.diagnostics[0]?.category).toBe("whatsapp");
    }

    const halfFilledAuthCases: Array<{ username: string; password: string }> = [
      { username: "admin", password: "" },
      { username: "", password: "secret-pass-123" },
      { username: "   ", password: "   " },
      { username: "admin", password: "   " },
    ];

    for (const auth of halfFilledAuthCases) {
      const plan = decideAlertDispatch(
        [instantOrder],
        context,
        makeEnabledConfig({
          whatsappEnabled: true,
          whatsappGatewayUrl: "https://gateway.example.com",
          whatsappUsername: auth.username,
          whatsappPassword: auth.password,
          whatsappTargetPhone: "120363000000000000@g.us",
        }),
      );

      expect(plan.desktop).toHaveLength(1);
      expect(plan.audio).toHaveLength(1);
      expect(plan.telegram).toHaveLength(1);
      expect(plan.whatsapp).toEqual([]);
      expect(plan.whatsappSkippedReason).toBe("missing-credentials");
      expect(plan.diagnostics).toHaveLength(1);
      expect(plan.diagnostics[0]?.category).toBe("whatsapp");
      expect(plan.diagnostics[0]?.message).not.toContain("secret-pass-123");
    }

    const bothChannelsBadPlan = decideAlertDispatch(
      [instantOrder],
      context,
      makeEnabledConfig({
        telegramEnabled: true,
        telegramBotToken: "",
        telegramChatId: "",
        whatsappEnabled: true,
        whatsappGatewayUrl: "",
        whatsappTargetPhone: "",
      }),
    );

    expect(bothChannelsBadPlan.desktop).toHaveLength(1);
    expect(bothChannelsBadPlan.audio).toHaveLength(1);
    expect(bothChannelsBadPlan.telegram).toEqual([]);
    expect(bothChannelsBadPlan.whatsapp).toEqual([]);
    expect(bothChannelsBadPlan.telegramSkippedReason).toBe("missing-credentials");
    expect(bothChannelsBadPlan.whatsappSkippedReason).toBe("missing-credentials");
    expect(bothChannelsBadPlan.diagnostics.map((d) => d.category)).toEqual([
      "telegram",
      "whatsapp",
    ]);

    const suppressedBadWhatsAppPlan = decideAlertDispatch(
      [instantOrder],
      context,
      makeEnabledConfig({
        instantOrderEnabled: false,
        whatsappEnabled: true,
        whatsappGatewayUrl: "",
        whatsappTargetPhone: "",
      }),
    );

    expect(suppressedBadWhatsAppPlan.suppressed).toEqual([
      { event: instantOrder, reason: "event-type-disabled" },
    ]);
    expect(suppressedBadWhatsAppPlan.whatsapp).toEqual([]);
    expect(suppressedBadWhatsAppPlan.whatsappSkippedReason).toBeNull();
    expect(suppressedBadWhatsAppPlan.diagnostics).toEqual([]);

    const validLegacyTargetPlan = decideAlertDispatch(
      [instantOrder],
      context,
      makeEnabledConfig({
        whatsappEnabled: true,
        whatsappGatewayUrl: "http://127.0.0.1:8080/send/message",
        whatsappUsername: "",
        whatsappPassword: "",
        whatsappTargetPhone: "628123456789-1600000000@g.us",
      }),
    );

    expect(validLegacyTargetPlan.whatsapp).toHaveLength(1);
    expect(validLegacyTargetPlan.whatsappSkippedReason).toBeNull();
    expect(validLegacyTargetPlan.diagnostics).toEqual([]);
  });
});
