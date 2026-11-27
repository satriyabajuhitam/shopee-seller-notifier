import { describe, expect, it } from "vitest";
import {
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

  it("[ORD-02] excludes processed (Telah diproses), Same Day, and unpaid (Belum Bayar) orders", () => {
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
    expect(result.events).toEqual([]);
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

  it("[ERR-ORD-02] rejects Telah diproses (source=processed) snapshots and Same Day rows, and scrubs buyer PII from qualified rows", () => {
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

    expect(mixedRowsResult.events).toHaveLength(1);
    const qualifiedEvent = mixedRowsResult.events[0];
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
