import { describe, expect, it } from "vitest";
import {
  isSameDayShippingService,
  parseDomFallbackSnapshot,
  parseInterceptedPayload,
} from "../src/core/shopee-parser.js";

describe("Shopee Instant Order Parser & DOM Fallback", () => {
  it("[ORD-01] parses a qualified Instant Order from intercepted Orders API JSON without any buyer PII", () => {
    const envelope = {
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
      status: 200,
      detectedAtMs: 1_732_680_000_000,
      body: {
        code: 0,
        data: {
          order_list: [
            {
              order_sn: "261127D3T4TA0C",
              status: "to_ship",
              source: "to_process",
              is_paid: true,
              shipping_service: "GoSend Instant",
              pickup_sla: "Atur pickup dalam 58m 36d",
              item_summary: "Kopi Arabika 250g (x2)",
              buyer_phone: "+628123456789",
              shipping_address: "Jl. Sudirman No. 10",
            },
          ],
        },
      },
    };

    const result = parseInterceptedPayload(envelope);

    expect(result.sessionExpired).toBe(false);
    expect(result.events).toHaveLength(1);
    const event = result.events[0];
    expect(event).toEqual({
      kind: "instant-order",
      regionId: "seller.shopee.co.id",
      orderSn: "261127D3T4TA0C",
      shippingService: "GoSend Instant",
      pickupSla: "Atur pickup dalam 58m 36d",
      itemSummary: "Kopi Arabika 250g (x2)",
      detectedAtMs: 1_732_680_000_000,
      detectionSource: "network-intercept",
    });

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain("buyer_phone");
    expect(serialized).not.toContain("shipping_address");
    expect(serialized).not.toContain("+628123456789");
    expect(serialized).not.toContain("Jl. Sudirman No. 10");
  });

  it("[ORD-02] excludes processed (Telah diproses) and unpaid (Belum Bayar) orders and does not classify Same Day as Instant", () => {
    const envelope = {
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
      detectedAtMs: 1_732_680_010_000,
      body: {
        data: {
          order_list: [
            {
              order_sn: "261127PROC0001",
              source: "processed",
              status: "processed",
              is_paid: true,
              shipping_service: "SPX Instant",
            },
            {
              order_sn: "261127SAME0002",
              source: "to_process",
              status: "to_ship",
              is_paid: true,
              shipping_service: "GoSend Same Day",
            },
            {
              order_sn: "261127UNPD0003",
              status: "unpaid",
              is_paid: false,
              shipping_service: "GrabExpress Instant",
            },
          ],
        },
      },
    };

    const result = parseInterceptedPayload(envelope);
    expect(result.events.filter((event) => event.kind === "instant-order")).toEqual([]);
    expect(result.events.map((event) => ({ kind: event.kind, orderSn: event.orderSn }))).toEqual([
      { kind: "same-day-order", orderSn: "261127SAME0002" },
    ]);
  });

  it("[ERR-ORD-01] returns an empty event list with a non-fatal parse diagnostic on truncated JSON, null, or unexpected primitives in order_list", () => {
    const truncatedResult = parseInterceptedPayload({
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
      body: '{"data":{"order_list":[{"order_sn":"261127',
    });
    expect(truncatedResult.events).toEqual([]);
    expect(truncatedResult.diagnostics.length).toBeGreaterThan(0);

    const nullBodyResult = parseInterceptedPayload({
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
      body: null,
    });
    expect(nullBodyResult.events).toEqual([]);
    expect(nullBodyResult.diagnostics.length).toBeGreaterThan(0);

    const primitiveOrderListResult = parseInterceptedPayload({
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
      body: {
        data: {
          order_list: "not-an-array",
        },
      },
    });
    expect(primitiveOrderListResult.events).toEqual([]);
    expect(primitiveOrderListResult.diagnostics.length).toBeGreaterThan(0);

    const primitiveItemsResult = parseInterceptedPayload({
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
      body: {
        data: {
          order_list: [123, null, "unexpected-primitive", true],
        },
      },
    });
    expect(primitiveItemsResult.events).toEqual([]);
    expect(primitiveItemsResult.diagnostics.length).toBeGreaterThan(0);
  });

  it("[EDGE-ORD-01] recognizes all Instant tier courier variants case-insensitively and tolerates omitted pickupSla and itemSummary", () => {
    const envelope = {
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
      detectedAtMs: 1_732_680_020_000,
      body: {
        data: {
          order_list: [
            { order_sn: "261127EDGE0001", is_paid: true, shipping_service: "Gosend Instant" },
            { order_sn: "261127EDGE0002", is_paid: true, shipping_service: "SPX Instant" },
            { order_sn: "261127EDGE0003", is_paid: true, shipping_service: "GrabExpress Instant" },
            { order_sn: "261127EDGE0004", is_paid: true, shipping_service: "Instant 2 Jam" },
            { order_sn: "261127EDGE0005", is_paid: true, shipping_service: "Instant Car" },
          ],
        },
      },
    };

    const result = parseInterceptedPayload(envelope);
    expect(result.events).toHaveLength(5);
    expect(result.events).toEqual([
      {
        kind: "instant-order",
        regionId: "seller.shopee.co.id",
        orderSn: "261127EDGE0001",
        shippingService: "Gosend Instant",
        pickupSla: undefined,
        itemSummary: undefined,
        detectedAtMs: 1_732_680_020_000,
        detectionSource: "network-intercept",
      },
      {
        kind: "instant-order",
        regionId: "seller.shopee.co.id",
        orderSn: "261127EDGE0002",
        shippingService: "SPX Instant",
        pickupSla: undefined,
        itemSummary: undefined,
        detectedAtMs: 1_732_680_020_000,
        detectionSource: "network-intercept",
      },
      {
        kind: "instant-order",
        regionId: "seller.shopee.co.id",
        orderSn: "261127EDGE0003",
        shippingService: "GrabExpress Instant",
        pickupSla: undefined,
        itemSummary: undefined,
        detectedAtMs: 1_732_680_020_000,
        detectionSource: "network-intercept",
      },
      {
        kind: "instant-order",
        regionId: "seller.shopee.co.id",
        orderSn: "261127EDGE0004",
        shippingService: "Instant 2 Jam",
        pickupSla: undefined,
        itemSummary: undefined,
        detectedAtMs: 1_732_680_020_000,
        detectionSource: "network-intercept",
      },
      {
        kind: "instant-order",
        regionId: "seller.shopee.co.id",
        orderSn: "261127EDGE0005",
        shippingService: "Instant Car",
        pickupSla: undefined,
        itemSummary: undefined,
        detectedAtMs: 1_732_680_020_000,
        detectionSource: "network-intercept",
      },
    ]);
  });

  it("[ORD-03] extracts an Instant Order via DOM fallback when API shapes shift and omits buyer PII", () => {
    const shiftedApiResult = parseInterceptedPayload({
      url: "https://seller.shopee.co.id/api/v4/order/shifted?type=toship&source=to_process",
      body: {
        code: 0,
        data: {
          renamed_shipments_v2: [{ id: "261127D3T4TA0C" }],
        },
      },
    });
    expect(shiftedApiResult.events).toEqual([]);
    expect(shiftedApiResult.diagnostics.length).toBeGreaterThan(0);

    const domResult = parseDomFallbackSnapshot({
      url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
      detectedAtMs: 1_732_680_030_000,
      bannerText: "Pesanan Instant perlu dikirim secepatnya",
      rows: [
        {
          orderSn: "261127D3T4TA0C",
          shippingService: "Instant 2 Jam",
          text: "No. Pesanan 261127D3T4TA0C | Instant 2 Jam | Atur pickup dalam 45m",
        },
      ],
    });

    expect(domResult.sessionExpired).toBe(false);
    expect(domResult.events).toHaveLength(1);
    expect(domResult.events[0]).toEqual({
      kind: "instant-order",
      regionId: "seller.shopee.co.id",
      orderSn: "261127D3T4TA0C",
      shippingService: "Instant 2 Jam",
      pickupSla: "Atur pickup dalam 45m",
      itemSummary: undefined,
      detectedAtMs: 1_732_680_030_000,
      detectionSource: "dom-fallback",
    });
  });

  it("[ERR-ORD-02] rejects Telah diproses (source=processed) snapshots, keeps Same Day rows partitioned from Instant, and scrubs buyer PII from qualified rows", () => {
    const processedSnapshotResult = parseDomFallbackSnapshot({
      url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=processed",
      detectedAtMs: 1_732_680_040_000,
      rows: [
        {
          orderSn: "261127PROC9999",
          shippingService: "GoSend Instant",
          text: "No. Pesanan 261127PROC9999 | GoSend Instant",
        },
      ],
    });
    expect(processedSnapshotResult.events).toEqual([]);

    const mixedRowsResult = parseDomFallbackSnapshot({
      url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
      detectedAtMs: 1_732_680_040_000,
      bannerText: "Pesanan Instant perlu dikirim secepatnya",
      rows: [
        {
          orderSn: "261127SAME8888",
          shippingService: "GoSend Same Day",
          text: "No. Pesanan 261127SAME8888 | GoSend Same Day",
        },
        {
          orderSn: "261127QUAL7777",
          shippingService: "GoSend Instant",
          pickupSla: "Atur pickup dalam 40m +628123456789",
          itemSummary: "Matcha Latte (x1) | Jl. Sudirman No. 10 | +628123456789",
          text: "No. Pesanan 261127QUAL7777 | GoSend Instant | +628123456789 | Jl. Sudirman No. 10",
          buyer_phone: "+628123456789",
          shipping_address: "Jl. Sudirman No. 10",
        },
      ],
    });

    const instantEvents = mixedRowsResult.events.filter(
      (event) => event.kind === "instant-order",
    );
    const sameDayEvents = mixedRowsResult.events.filter(
      (event) => event.kind === "same-day-order",
    );
    expect(instantEvents).toHaveLength(1);
    expect(sameDayEvents).toHaveLength(1);
    expect(sameDayEvents[0]?.orderSn).toBe("261127SAME8888");
    const qualifiedEvent = instantEvents[0];
    expect(qualifiedEvent).toEqual({
      kind: "instant-order",
      regionId: "seller.shopee.co.id",
      orderSn: "261127QUAL7777",
      shippingService: "GoSend Instant",
      pickupSla: "Atur pickup dalam 40m",
      itemSummary: "Matcha Latte (x1)",
      detectedAtMs: 1_732_680_040_000,
      detectionSource: "dom-fallback",
    });

    const serialized = JSON.stringify(qualifiedEvent);
    expect(serialized).not.toContain("+628123456789");
    expect(serialized).not.toContain("08123456789");
    expect(serialized).not.toContain("Jl. Sudirman");
    expect(serialized).not.toContain("Sudirman");
    expect(serialized).not.toContain("buyer_phone");
    expect(serialized).not.toContain("shipping_address");
  });

  it("ignores Webchat payloads and chat unread DOM fields in orders-only mode", () => {
    const webchatIntercept = parseInterceptedPayload({
      url: "https://seller.shopee.co.id/webchat/api/v1.2/conversations",
      status: 200,
      detectedAtMs: 1_732_680_050_000,
      body: {
        conversations: [
          {
            conversation_id: "conv-1",
            unread_count: 3,
            sender_type: "buyer",
          },
        ],
      },
    });
    expect(webchatIntercept.events).toEqual([]);
    expect(webchatIntercept.sessionExpired).toBe(false);

    const domWithChatBadge = parseDomFallbackSnapshot({
      url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
      detectedAtMs: 1_732_680_050_000,
      chatUnreadCount: 4,
    });
    expect(domWithChatBadge.events).toEqual([]);
  });
});

describe("Shopee Same Day Order Parser & DOM Fallback", () => {
  it("[SD-01] parses a qualified Same Day Order from intercepted Orders API JSON without any buyer PII", () => {
    const envelope = {
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
      status: 200,
      detectedAtMs: 1_732_680_100_000,
      body: {
        code: 0,
        data: {
          order_list: [
            {
              order_sn: "261127SD0001",
              status: "to_ship",
              source: "to_process",
              is_paid: true,
              shipping_service: "GoSend Same Day",
              pickup_sla: "Atur pickup sebelum 15:00",
              item_summary: "Matcha Latte 1L (x1)",
              buyer_phone: "+628123456789",
              shipping_address: "Jl. Gatot Subroto No. 88",
            },
          ],
        },
      },
    };

    const result = parseInterceptedPayload(envelope);

    expect(result.sessionExpired).toBe(false);
    expect(result.events).toHaveLength(1);
    const event = result.events[0];
    expect(event).toEqual({
      kind: "same-day-order",
      regionId: "seller.shopee.co.id",
      orderSn: "261127SD0001",
      shippingService: "GoSend Same Day",
      pickupSla: "Atur pickup sebelum 15:00",
      itemSummary: "Matcha Latte 1L (x1)",
      detectedAtMs: 1_732_680_100_000,
      detectionSource: "network-intercept",
    });

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain("buyer_phone");
    expect(serialized).not.toContain("shipping_address");
    expect(serialized).not.toContain("+628123456789");
    expect(serialized).not.toContain("Jl. Gatot Subroto No. 88");
    expect(serialized).not.toContain("Gatot Subroto");
  });

  it("[SD-02] partitions Instant and Same Day Orders cleanly while excluding processed and unpaid orders", () => {
    const envelope = {
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
      detectedAtMs: 1_732_680_110_000,
      body: {
        data: {
          order_list: [
            {
              order_sn: "261127INST01",
              source: "to_process",
              status: "to_ship",
              is_paid: true,
              shipping_service: "GoSend Instant",
            },
            {
              order_sn: "261127SD0002",
              source: "to_process",
              status: "to_ship",
              is_paid: true,
              shipping_service: "SPX Same Day",
            },
            {
              order_sn: "261127PROC03",
              source: "processed",
              status: "processed",
              is_paid: true,
              shipping_service: "GrabExpress Same Day",
            },
            {
              order_sn: "261127UNPD04",
              status: "unpaid",
              is_paid: false,
              shipping_service: "Anteraja Same Day",
            },
          ],
        },
      },
    };

    const result = parseInterceptedPayload(envelope);
    const instantEvents = result.events.filter((event) => event.kind === "instant-order");
    const sameDayEvents = result.events.filter((event) => event.kind === "same-day-order");

    expect(instantEvents).toHaveLength(1);
    expect(instantEvents[0]?.orderSn).toBe("261127INST01");
    expect(sameDayEvents).toHaveLength(1);
    expect(sameDayEvents[0]?.orderSn).toBe("261127SD0002");
    expect(result.events.map((event) => event.orderSn)).not.toContain("261127PROC03");
    expect(result.events.map((event) => event.orderSn)).not.toContain("261127UNPD04");
  });

  it("[SD-03] extracts Same Day Orders via lightweight DOM fallback and scrubs buyer PII", () => {
    const domResult = parseDomFallbackSnapshot({
      url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
      detectedAtMs: 1_732_680_120_000,
      rows: [
        {
          pickupSla: "Atur pickup sebelum 16:00 | Telp: +628111222333, Jl. Merdeka 5",
          itemSummary: "Matcha Latte (x1) | Telp: +628111222333, Jl. Merdeka 5",
          text: "No. Pesanan: 261127SDDOM1 | GrabExpress Same Day | Atur pickup sebelum 16:00 | Telp: +628111222333, Jl. Merdeka 5",
          buyer_phone: "+628111222333",
          shipping_address: "Jl. Merdeka 5",
        },
      ],
    });

    expect(domResult.sessionExpired).toBe(false);
    expect(domResult.events).toHaveLength(1);
    const event = domResult.events[0];
    expect(event).toEqual({
      kind: "same-day-order",
      regionId: "seller.shopee.co.id",
      orderSn: "261127SDDOM1",
      shippingService: "GrabExpress Same Day",
      pickupSla: "Atur pickup sebelum 16:00",
      itemSummary: "Matcha Latte (x1)",
      detectedAtMs: 1_732_680_120_000,
      detectionSource: "dom-fallback",
    });

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain("+628111222333");
    expect(serialized).not.toContain("08111222333");
    expect(serialized).not.toContain("Jl. Merdeka 5");
    expect(serialized).not.toContain("Merdeka");
    expect(serialized).not.toContain("Telp:");

    const textOnlyDomResult = parseDomFallbackSnapshot({
      url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
      detectedAtMs: 1_732_680_120_000,
      rows: [
        {
          text: "No. Pesanan: 261127SDDOM1 | GrabExpress Same Day | Atur pickup sebelum 16:00 | Telp: +628111222333, Jl. Merdeka 5",
        },
      ],
    });
    expect(textOnlyDomResult.events).toEqual([
      {
        kind: "same-day-order",
        regionId: "seller.shopee.co.id",
        orderSn: "261127SDDOM1",
        shippingService: "GrabExpress Same Day",
        pickupSla: "Atur pickup sebelum 16:00",
        itemSummary: undefined,
        detectedAtMs: 1_732_680_120_000,
        detectionSource: "dom-fallback",
      },
    ]);
  });

  it("[ERR-SD-01] rejects non-to-process DOM snapshots and malformed Same Day order records cleanly", () => {
    const missingOrderSnResult = parseInterceptedPayload({
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
      detectedAtMs: 1_732_680_130_000,
      body: {
        data: {
          order_list: [
            {
              source: "to_process",
              is_paid: true,
              shipping_service: "SPX Same Day",
            },
          ],
        },
      },
    });

    expect(missingOrderSnResult.events).toEqual([]);
    expect(missingOrderSnResult.diagnostics.length).toBeGreaterThan(0);

    const processedDomResult = parseDomFallbackSnapshot({
      url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=processed",
      detectedAtMs: 1_732_680_130_000,
      rows: [
        {
          orderSn: "261127SDPROC1",
          shippingService: "GrabExpress Same Day",
          text: "No. Pesanan: 261127SDPROC1 | GrabExpress Same Day",
        },
      ],
    });

    expect(processedDomResult.events).toEqual([]);
    expect(processedDomResult.diagnostics.length).toBeGreaterThan(0);
  });

  it("[EDGE-SD-01] matches Same Day and Sameday variants case-insensitively with absent optional metadata", () => {
    expect(isSameDayShippingService("GoSend Same Day")).toBe(true);
    expect(isSameDayShippingService("GrabExpress Sameday")).toBe(true);
    expect(isSameDayShippingService("SPX SAME DAY")).toBe(true);
    expect(isSameDayShippingService("Anteraja Same Day")).toBe(true);
    expect(isSameDayShippingService("GoSend Instant")).toBe(false);
    expect(isSameDayShippingService("JNE Reguler")).toBe(false);

    const envelope = {
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
      detectedAtMs: 1_732_680_140_000,
      body: {
        data: {
          order_list: [
            { order_sn: "261127SDVAR1", is_paid: true, shipping_service: "GoSend Same Day" },
            { order_sn: "261127SDVAR2", is_paid: true, shipping_service: "GrabExpress Sameday" },
            { order_sn: "261127SDVAR3", is_paid: true, shipping_service: "SPX SAME DAY" },
            { order_sn: "261127SDVAR4", is_paid: true, shipping_service: "Anteraja Same Day" },
          ],
        },
      },
    };

    const result = parseInterceptedPayload(envelope);
    expect(result.events).toHaveLength(4);
    expect(result.events.filter((event) => event.kind === "instant-order")).toEqual([]);
    expect(result.events).toEqual([
      {
        kind: "same-day-order",
        regionId: "seller.shopee.co.id",
        orderSn: "261127SDVAR1",
        shippingService: "GoSend Same Day",
        pickupSla: undefined,
        itemSummary: undefined,
        detectedAtMs: 1_732_680_140_000,
        detectionSource: "network-intercept",
      },
      {
        kind: "same-day-order",
        regionId: "seller.shopee.co.id",
        orderSn: "261127SDVAR2",
        shippingService: "GrabExpress Sameday",
        pickupSla: undefined,
        itemSummary: undefined,
        detectedAtMs: 1_732_680_140_000,
        detectionSource: "network-intercept",
      },
      {
        kind: "same-day-order",
        regionId: "seller.shopee.co.id",
        orderSn: "261127SDVAR3",
        shippingService: "SPX SAME DAY",
        pickupSla: undefined,
        itemSummary: undefined,
        detectedAtMs: 1_732_680_140_000,
        detectionSource: "network-intercept",
      },
      {
        kind: "same-day-order",
        regionId: "seller.shopee.co.id",
        orderSn: "261127SDVAR4",
        shippingService: "Anteraja Same Day",
        pickupSla: undefined,
        itemSummary: undefined,
        detectedAtMs: 1_732_680_140_000,
        detectionSource: "network-intercept",
      },
    ]);
  });

  it("[EDGE-SD-02] excludes standard non-Same-Day couriers and prevents product-name Instant overlap in network and DOM parsing", () => {
    const networkResult = parseInterceptedPayload({
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
      detectedAtMs: 1_732_680_150_000,
      body: {
        data: {
          order_list: [
            {
              order_sn: "261127REG001",
              is_paid: true,
              shipping_service: "JNE Reguler",
              item_summary: "Kopi Instant 100g (x2)",
            },
            {
              order_sn: "261127STD002",
              is_paid: true,
              shipping_service: "SPX Standard",
            },
            {
              order_sn: "261127SDKOPI",
              is_paid: true,
              shipping_service: "GoSend Sameday",
              item_summary: "Kopi Instant 100g (x2)",
            },
          ],
        },
      },
    });

    expect(networkResult.events).toEqual([
      {
        kind: "same-day-order",
        regionId: "seller.shopee.co.id",
        orderSn: "261127SDKOPI",
        shippingService: "GoSend Sameday",
        pickupSla: undefined,
        itemSummary: "Kopi Instant 100g (x2)",
        detectedAtMs: 1_732_680_150_000,
        detectionSource: "network-intercept",
      },
    ]);

    const domResult = parseDomFallbackSnapshot({
      url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
      detectedAtMs: 1_732_680_150_000,
      rows: [
        {
          orderSn: "261127REGDOM",
          shippingService: "JNE Reguler",
          itemSummary: "Kopi Instant 100g (x2)",
          text: "No. Pesanan: 261127REGDOM | JNE Reguler | Kopi Instant 100g (x2)",
        },
        {
          orderSn: "261127STDDOM",
          shippingService: "SPX Standard",
          text: "No. Pesanan: 261127STDDOM | SPX Standard",
        },
        {
          orderSn: "261127SDDOMK",
          itemSummary: "Kopi Instant 100g (x2)",
          text: "No. Pesanan: 261127SDDOMK | GoSend Sameday | Kopi Instant 100g (x2)",
        },
      ],
    });

    expect(domResult.events).toEqual([
      {
        kind: "same-day-order",
        regionId: "seller.shopee.co.id",
        orderSn: "261127SDDOMK",
        shippingService: "GoSend Sameday",
        pickupSla: undefined,
        itemSummary: "Kopi Instant 100g (x2)",
        detectedAtMs: 1_732_680_150_000,
        detectionSource: "dom-fallback",
      },
    ]);
  });

  it("adversarially scrubs spaced/parenthesized Indonesian phones, multi-line addresses, and unexpected PII fields without dropping valid product names", () => {
    const networkResult = parseInterceptedPayload({
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
      detectedAtMs: 1_732_680_160_000,
      body: {
        data: {
          order_list: [
            {
              order_sn: "261127SDPII1",
              is_paid: true,
              shipping_service: "GoSend Same Day",
              pickup_sla:
                "Atur pickup sebelum 16:00 | +62 (0) 812-3456-7890 | WA: 62 812-3456-7890 | (0812) 345-6789 (Jl. Merdeka 5)",
              item_summary:
                "Ayam Kampung 1kg (x1)\nGg. Melati No. 12, RT. 05 / RW. 02, Kel. Menteng, Kec. Menteng, Kota Jakarta Pusat\nPenerima: Budi | buyer@example.com",
              recipient_phone: "081999888777",
              buyer_address: "Komp. Griya Asri Blok C2",
            },
            {
              order_sn: "261127SDPII2",
              is_paid: true,
              shipping_service: "SPX Same Day",
              pickup_sla: "Telp 081234567890 | RT 05/02, Kab. Bogor",
              item_summary: "Pensil No. 2 (x3)",
            },
          ],
        },
      },
    });

    expect(networkResult.events).toHaveLength(2);
    expect(networkResult.events[0]).toEqual({
      kind: "same-day-order",
      regionId: "seller.shopee.co.id",
      orderSn: "261127SDPII1",
      shippingService: "GoSend Same Day",
      pickupSla: "Atur pickup sebelum 16:00",
      itemSummary: "Ayam Kampung 1kg (x1)",
      detectedAtMs: 1_732_680_160_000,
      detectionSource: "network-intercept",
    });
    expect(networkResult.events[1]).toEqual({
      kind: "same-day-order",
      regionId: "seller.shopee.co.id",
      orderSn: "261127SDPII2",
      shippingService: "SPX Same Day",
      pickupSla: undefined,
      itemSummary: "Pensil No. 2 (x3)",
      detectedAtMs: 1_732_680_160_000,
      detectionSource: "network-intercept",
    });

    const serialized = JSON.stringify(networkResult.events);
    expect(serialized).not.toMatch(/812|890|789|777|Merdeka|Melati|Menteng|Bogor|Budi|example\.com|Griya|Telp|WA:/i);

    const pageTextDom = parseDomFallbackSnapshot({
      url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
      detectedAtMs: 1_732_680_160_000,
      pageText: [
        "No. Pesanan: 261127SDPG1",
        "GrabExpress Same Day",
        "Atur pickup sebelum 15:30 • +62 (0) 812-3456-7890",
        "Gg. Kenanga RT 01/02 Kel. Tebet Kec. Tebet Kota Jakarta Selatan",
      ].join("\n"),
    });

    expect(pageTextDom.events).toEqual([
      {
        kind: "same-day-order",
        regionId: "seller.shopee.co.id",
        orderSn: "261127SDPG1",
        shippingService: "GrabExpress Same Day",
        pickupSla: "Atur pickup sebelum 15:30",
        itemSummary: undefined,
        detectedAtMs: 1_732_680_160_000,
        detectionSource: "dom-fallback",
      },
    ]);
  });

  it("prevents product titles containing Same Day or Instant Car from misclassifying DOM fallback rows", () => {
    const domResult = parseDomFallbackSnapshot({
      url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
      detectedAtMs: 1_732_680_170_000,
      rows: [
        {
          text: "No. Pesanan: 261127REGSD1 | JNE Reguler | Susu Segar Same Day (x1)",
        },
        {
          text: "No. Pesanan: 261127STDIC2 | SPX Standard | Mainan Instant Car (x1)",
        },
        {
          itemSummary: "Tas Pengiriman Same Day (x1)",
          text: "No. Pesanan: 261127REGSD3 | JNE Reguler | Tas Pengiriman Same Day (x1)",
        },
        {
          text: "No. Pesanan: 261127SDID04 | ID Express Same Day | Mainan Instant Car (x1)",
        },
      ],
    });

    expect(domResult.events).toEqual([
      {
        kind: "same-day-order",
        regionId: "seller.shopee.co.id",
        orderSn: "261127SDID04",
        shippingService: "ID Express Same Day",
        pickupSla: undefined,
        itemSummary: undefined,
        detectedAtMs: 1_732_680_170_000,
        detectionSource: "dom-fallback",
      },
    ]);
  });

  it("handles null optional fields, Indonesian status_text exclusions, empty lists, and non-string order_sn gracefully", () => {
    const networkResult = parseInterceptedPayload({
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
      detectedAtMs: 1_732_680_180_000,
      body: {
        data: {
          order_list: [
            {
              order_sn: "261127SDNULL1",
              is_paid: true,
              shipping_service: "GoSend Same Day",
              pickup_sla: null,
              item_summary: null,
              logistics: null,
              items: [{ name: "Teh Hijau", quantity: 0 }],
            },
            {
              order_sn: "261127UNP001",
              pay_status: "0",
              shipping_service: "GoSend Same Day",
            },
            {
              order_sn: "261127UNP002",
              status_text: "Menunggu Pembayaran",
              shipping_service: "SPX Same Day",
            },
            {
              order_sn: 123456,
              is_paid: true,
              shipping_service: "SPX Same Day",
            },
          ],
        },
      },
    });

    expect(networkResult.events).toEqual([
      {
        kind: "same-day-order",
        regionId: "seller.shopee.co.id",
        orderSn: "261127SDNULL1",
        shippingService: "GoSend Same Day",
        pickupSla: undefined,
        itemSummary: "Teh Hijau",
        detectedAtMs: 1_732_680_180_000,
        detectionSource: "network-intercept",
      },
    ]);
    expect(networkResult.diagnostics.length).toBeGreaterThan(0);

    const emptyListResult = parseInterceptedPayload({
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=toship&source=to_process",
      body: { data: { order_list: [] } },
    });
    expect(emptyListResult.events).toEqual([]);

    const domNullFields = parseDomFallbackSnapshot({
      url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
      detectedAtMs: 1_732_680_180_000,
      bannerText: null,
      rows: [
        {
          orderSn: "261127SDDOMN1",
          shippingService: "GrabExpress Sameday",
          pickupSla: null,
          itemSummary: null,
        },
      ],
    });
    expect(domNullFields.events).toEqual([
      {
        kind: "same-day-order",
        regionId: "seller.shopee.co.id",
        orderSn: "261127SDDOMN1",
        shippingService: "GrabExpress Sameday",
        pickupSla: undefined,
        itemSummary: undefined,
        detectedAtMs: 1_732_680_180_000,
        detectionSource: "dom-fallback",
      },
    ]);
  });

  it("handles real Seller Center tabs with counts, numeric API query params, and concatenated SPX Instant DOM rows", () => {
    const numericApiResult = parseInterceptedPayload({
      url: "https://seller.shopee.co.id/api/v3/order/get_order_list?type=3&source=1",
      pageUrl: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
      status: 200,
      detectedAtMs: 1_732_680_200_000,
      body: {
        data: {
          order_list: [
            {
              order_sn: "261127E6GKMQJB",
              is_paid: true,
              shipping_service: "SPX Instant",
              pickup_sla: "Atur pickup dalam 12 jam 37 menit",
            },
          ],
        },
      },
    });
    expect(numericApiResult.events).toHaveLength(1);
    expect(numericApiResult.events[0]?.orderSn).toBe("261127E6GKMQJB");

    const realDomResult = parseDomFallbackSnapshot({
      url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
      detectedAtMs: 1_732_680_200_000,
      activeTab: "Perlu diproses (9)",
      rows: [
        {
          text: "riani0121 | 03C1 | No. Pesanan 261127E6GKMQJB | Perlu Dikirim Atur pickup dalam 12 jam 37 menit | InstantSPX InstantPickup",
        },
      ],
    });
    expect(realDomResult.events).toHaveLength(1);
    expect(realDomResult.events[0]?.orderSn).toBe("261127E6GKMQJB");
    expect(realDomResult.events[0]?.shippingService).toBe("SPX Instant");

    const processedTabResult = parseDomFallbackSnapshot({
      url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process",
      detectedAtMs: 1_732_680_200_000,
      activeTab: "Telah diproses (4)",
      rows: [{ text: "No. Pesanan 261127PROC09 | SPX Instant" }],
    });
    expect(processedTabResult.events).toEqual([]);
  });
});
