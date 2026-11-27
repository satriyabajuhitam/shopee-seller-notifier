import { z } from "zod";
import {
  DEFAULT_SELLER_REGION_ID,
  InstantOrderEventSchema,
  SellerRegionIdSchema,
  type InstantOrderEvent,
  type MonitoredEvent,
  type SellerRegionId,
} from "./contracts.js";

export interface ParseDiagnostic {
  level: "info" | "warn" | "error";
  code: string;
  message: string;
}

export interface ParsePayloadResult {
  events: MonitoredEvent[];
  diagnostics: ParseDiagnostic[];
  sessionExpired: boolean;
}

export interface ParserOptions {
  nowMs?: () => number;
}

export const INSTANT_SHIPPING_SERVICES = [
  "GoSend Instant",
  "GrabExpress Instant",
  "SPX Instant",
  "Instant 2 Jam",
  "Instant Car",
] as const;

const INSTANT_SERVICE_PATTERN =
  /\b(gosend\s+instant|grab\s*express\s+instant|spx\s+instant|shopee\s+express\s+instant|instant\s+2\s*jam|instant\s+car)\b/i;

const SAME_DAY_EXCLUSION_PATTERN = /\bsame\s*day\b/i;

const DISQUALIFIED_STATUS_VALUES = new Set([
  "processed",
  "telah_diproses",
  "telah diproses",
  "arranged",
  "pickup_arranged",
  "ready_to_ship_processed",
  "to_ship_processed",
  "unpaid",
  "belum_bayar",
  "belum bayar",
  "to_pay",
  "pending_payment",
  "cancelled",
  "canceled",
  "completed",
  "shipped",
  "shipping",
  "to_receive",
  "return",
]);

const QUALIFIED_SOURCE_VALUES = new Set([
  "to_process",
  "to-process",
  "perlu_diproses",
  "perlu diproses",
  "unprocessed",
  "awaiting_pickup_arrangement",
]);

const InterceptedEnvelopeSchema = z.object({
  url: z.string().optional(),
  pageUrl: z.string().optional(),
  requestUrl: z.string().optional(),
  status: z.number().int().optional(),
  regionId: z.string().optional(),
  detectedAtMs: z.number().int().nonnegative().optional(),
  body: z.unknown().optional(),
  payload: z.unknown().optional(),
});

const RawLogisticsNestedSchema = z.object({
  channel_name: z.string().optional(),
  channelName: z.string().optional(),
  service_name: z.string().optional(),
  serviceName: z.string().optional(),
  shipping_carrier: z.string().optional(),
  shippingCarrier: z.string().optional(),
  shipping_service: z.string().optional(),
  shippingService: z.string().optional(),
});

const RawOrderItemSchema = z.object({
  name: z.string().optional(),
  item_name: z.string().optional(),
  product_name: z.string().optional(),
  quantity: z.number().int().positive().optional(),
  amount: z.number().int().positive().optional(),
  model_quantity: z.number().int().positive().optional(),
});

const RawShopeeOrderSchema = z.object({
  order_sn: z.string().optional(),
  orderSn: z.string().optional(),
  order_id: z.union([z.string(), z.number()]).optional(),
  status: z.union([z.string(), z.number()]).optional(),
  order_status: z.union([z.string(), z.number()]).optional(),
  list_type: z.union([z.string(), z.number()]).optional(),
  sub_status: z.string().optional(),
  tab: z.string().optional(),
  source: z.string().optional(),
  process_status: z.string().optional(),
  fulfillment_status: z.string().optional(),
  shipment_status: z.string().optional(),
  logistics_status: z.string().optional(),
  payment_status: z.string().optional(),
  pay_status: z.union([z.string(), z.number()]).optional(),
  is_paid: z.boolean().optional(),
  paid: z.boolean().optional(),
  is_unpaid: z.boolean().optional(),
  status_text: z.string().optional(),
  is_processed: z.boolean().optional(),
  processed: z.boolean().optional(),
  pickup_arranged: z.boolean().optional(),
  is_pickup_arranged: z.boolean().optional(),
  shipping_arranged: z.boolean().optional(),
  has_arranged_shipment: z.boolean().optional(),
  arranged: z.boolean().optional(),
  shipping_service: z.string().optional(),
  shippingService: z.string().optional(),
  shipping_carrier: z.string().optional(),
  shippingCarrier: z.string().optional(),
  logistics_channel: z.string().optional(),
  logisticsChannel: z.string().optional(),
  channel_name: z.string().optional(),
  channelName: z.string().optional(),
  shipping_method: z.string().optional(),
  shippingMethod: z.string().optional(),
  courier_name: z.string().optional(),
  courierName: z.string().optional(),
  carrier_name: z.string().optional(),
  carrierName: z.string().optional(),
  delivery_type: z.string().optional(),
  logistics: RawLogisticsNestedSchema.optional(),
  shipping: RawLogisticsNestedSchema.optional(),
  shipment: RawLogisticsNestedSchema.optional(),
  package_list: z.array(RawLogisticsNestedSchema).optional(),
  pickup_sla: z.string().optional(),
  pickupSla: z.string().optional(),
  sla_text: z.string().optional(),
  slaText: z.string().optional(),
  ship_by_text: z.string().optional(),
  shipByText: z.string().optional(),
  pickup_deadline_text: z.string().optional(),
  item_summary: z.string().optional(),
  itemSummary: z.string().optional(),
  product_summary: z.string().optional(),
  productSummary: z.string().optional(),
  items: z.array(RawOrderItemSchema).optional(),
  order_items: z.array(RawOrderItemSchema).optional(),
  item_list: z.array(RawOrderItemSchema).optional(),
});

type RawShopeeOrder = z.infer<typeof RawShopeeOrderSchema>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeToken(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

export function isInstantShippingService(service: string): boolean {
  const trimmed = service.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (SAME_DAY_EXCLUSION_PATTERN.test(trimmed)) {
    return false;
  }
  return INSTANT_SERVICE_PATTERN.test(trimmed);
}

export function scrubBuyerPii(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }

  let text = raw
    .replace(/\b(?:telp|telepon|no\.?\s*hp|hp|phone|alamat|address)\s*:\s*[^|\n;]+/gi, " ")
    .replace(/(?:\+|0\d|62\d)[\d\s().-]{6,16}\d/g, " ")
    .replace(
      /\b(?:jl\.?|jalan|gg\.?|gang|komp\.?|komplek|perum\.?|perumahan|kav\.?|blok|apartemen|rt\s*\d+\s*\/?\s*rw\s*\d+|kec\.?|kecamatan|kel\.?|kelurahan|kab\.?|kota|kode\s*pos)\b[^|\n;]*/gi,
      " ",
    )
    .replace(
      /\b\d{1,5}\s+[A-Za-z0-9.\s]+?\b(?:street|st\.?|avenue|ave\.?|road|rd\.?|boulevard|blvd\.?|drive|dr\.?|lane|ln\.?)\b[^|\n;]*/gi,
      " ",
    )
    .replace(/\(\s*\)/g, " ")
    .replace(/[|;]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,-]+|[\s,-]+$/g, "")
    .trim();

  if (text.length === 0) {
    return undefined;
  }

  // Re-trim trailing dangling punctuation left after scrubbing
  text = text.replace(/[\s,-]+$/g, "").trim();
  return text.length > 0 ? text : undefined;
}

function extractRegionId(
  explicitRegion: unknown,
  urls: ReadonlyArray<string | undefined>,
): SellerRegionId {
  const direct = SellerRegionIdSchema.safeParse(explicitRegion);
  if (direct.success) {
    return direct.data;
  }

  for (const candidateUrl of urls) {
    if (!candidateUrl) {
      continue;
    }
    try {
      const parsed = new URL(candidateUrl);
      const regionCheck = SellerRegionIdSchema.safeParse(parsed.hostname);
      if (regionCheck.success) {
        return regionCheck.data;
      }
    } catch {
      // Ignore relative or malformed URLs
    }
  }

  return DEFAULT_SELLER_REGION_ID;
}

function isSessionExpiredSignal(
  status: number | undefined,
  urls: ReadonlyArray<string | undefined>,
): boolean {
  if (status === 401 || status === 403) {
    return true;
  }
  return urls.some((u) => typeof u === "string" && u.toLowerCase().includes("/account/signin"));
}

function isUrlDisqualifiedForToProcess(urls: ReadonlyArray<string | undefined>): boolean {
  for (const candidateUrl of urls) {
    if (!candidateUrl) {
      continue;
    }
    try {
      const parsed = new URL(candidateUrl, "https://seller.shopee.co.id");
      const source = parsed.searchParams.get("source");
      const type = parsed.searchParams.get("type");

      if (source !== null && !QUALIFIED_SOURCE_VALUES.has(normalizeToken(source))) {
        return true;
      }
      if (type !== null && normalizeToken(type) !== "toship") {
        return true;
      }
    } catch {
      // Malformed URL string cannot assert a disqualified view param
    }
  }
  return false;
}

function hasDisqualifiedStatus(order: RawShopeeOrder): boolean {
  if (
    order.is_paid === false ||
    order.paid === false ||
    order.is_unpaid === true ||
    order.is_processed === true ||
    order.processed === true ||
    order.pickup_arranged === true ||
    order.is_pickup_arranged === true ||
    order.shipping_arranged === true ||
    order.has_arranged_shipment === true ||
    order.arranged === true
  ) {
    return true;
  }

  if (order.pay_status === 0) {
    return true;
  }

  if (order.source !== undefined) {
    const normalizedSource = normalizeToken(order.source);
    if (!QUALIFIED_SOURCE_VALUES.has(normalizedSource)) {
      return true;
    }
  }

  const stringFields = [
    typeof order.status === "string" ? order.status : undefined,
    typeof order.order_status === "string" ? order.order_status : undefined,
    typeof order.list_type === "string" ? order.list_type : undefined,
    order.sub_status,
    order.tab,
    order.process_status,
    order.fulfillment_status,
    order.shipment_status,
    order.logistics_status,
    order.payment_status,
    order.status_text,
    typeof order.pay_status === "string" ? order.pay_status : undefined,
  ];

  for (const field of stringFields) {
    if (!field) {
      continue;
    }
    if (DISQUALIFIED_STATUS_VALUES.has(normalizeToken(field))) {
      return true;
    }
  }

  return false;
}

function firstNonEmptyString(
  candidates: ReadonlyArray<string | undefined>,
): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return undefined;
}

function extractOrderSn(order: RawShopeeOrder): string | undefined {
  const fromSn = firstNonEmptyString([order.order_sn, order.orderSn]);
  if (fromSn) {
    return fromSn;
  }
  if (typeof order.order_id === "string" && order.order_id.trim().length > 0) {
    return order.order_id.trim();
  }
  return undefined;
}

function extractShippingService(order: RawShopeeOrder): string | undefined {
  const pkg = order.package_list?.[0];
  return firstNonEmptyString([
    order.shipping_service,
    order.shippingService,
    order.shipping_carrier,
    order.shippingCarrier,
    order.logistics_channel,
    order.logisticsChannel,
    order.channel_name,
    order.channelName,
    order.shipping_method,
    order.shippingMethod,
    order.courier_name,
    order.courierName,
    order.carrier_name,
    order.carrierName,
    order.delivery_type,
    order.logistics?.shipping_service,
    order.logistics?.shippingService,
    order.logistics?.channel_name,
    order.logistics?.channelName,
    order.logistics?.service_name,
    order.logistics?.serviceName,
    order.logistics?.shipping_carrier,
    order.logistics?.shippingCarrier,
    order.shipping?.shipping_service,
    order.shipping?.shippingService,
    order.shipping?.channel_name,
    order.shipping?.service_name,
    order.shipment?.shipping_service,
    order.shipment?.channel_name,
    order.shipment?.service_name,
    pkg?.shipping_service,
    pkg?.shippingService,
    pkg?.shipping_carrier,
    pkg?.shippingCarrier,
    pkg?.channel_name,
    pkg?.service_name,
  ]);
}

function extractItemSummary(order: RawShopeeOrder): string | undefined {
  const direct = firstNonEmptyString([
    order.item_summary,
    order.itemSummary,
    order.product_summary,
    order.productSummary,
  ]);
  if (direct) {
    return scrubBuyerPii(direct);
  }

  const itemList = order.items ?? order.order_items ?? order.item_list;
  if (!itemList || itemList.length === 0) {
    return undefined;
  }

  const first = itemList[0];
  if (!first) {
    return undefined;
  }
  const itemName = firstNonEmptyString([first.name, first.item_name, first.product_name]);
  if (!itemName) {
    return undefined;
  }
  const qty = first.quantity ?? first.amount ?? first.model_quantity;
  const formatted = qty !== undefined ? `${itemName} (x${qty})` : itemName;
  const suffix = itemList.length > 1 ? ` (+${itemList.length - 1})` : "";
  return scrubBuyerPii(`${formatted}${suffix}`);
}

function extractOrderArrayField(
  payload: Record<string, unknown>,
): { found: boolean; rawArray: unknown; fieldName: string } {
  if ("order_list" in payload) {
    return { found: true, rawArray: payload["order_list"], fieldName: "order_list" };
  }
  if ("orders" in payload) {
    return { found: true, rawArray: payload["orders"], fieldName: "orders" };
  }
  if ("list" in payload) {
    return { found: true, rawArray: payload["list"], fieldName: "list" };
  }

  const nestedData = payload["data"];
  if (isPlainRecord(nestedData)) {
    if ("order_list" in nestedData) {
      return {
        found: true,
        rawArray: nestedData["order_list"],
        fieldName: "data.order_list",
      };
    }
    if ("orders" in nestedData) {
      return {
        found: true,
        rawArray: nestedData["orders"],
        fieldName: "data.orders",
      };
    }
    if ("list" in nestedData) {
      return {
        found: true,
        rawArray: nestedData["list"],
        fieldName: "data.list",
      };
    }
  }

  return { found: false, rawArray: undefined, fieldName: "" };
}

function tryParseJsonPayload(
  raw: unknown,
  diagnostics: ParseDiagnostic[],
): { ok: true; value: unknown } | { ok: false } {
  if (typeof raw !== "string") {
    return { ok: true, value: raw };
  }

  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    diagnostics.push({
      level: "warn",
      code: "MALFORMED_JSON",
      message: "Intercepted payload contained invalid or truncated JSON.",
    });
    return { ok: false };
  }
}

export function parseInterceptedPayload(
  envelope: unknown,
  options: ParserOptions = {},
): ParsePayloadResult {
  const diagnostics: ParseDiagnostic[] = [];
  const now = options.nowMs ?? (() => Date.now());

  if (envelope === null || envelope === undefined) {
    diagnostics.push({
      level: "warn",
      code: "EMPTY_PAYLOAD",
      message: "Intercepted payload was null or undefined.",
    });
    return { events: [], diagnostics, sessionExpired: false };
  }

  let rawPayload: unknown = envelope;
  let urls: Array<string | undefined> = [];
  let explicitRegion: unknown;
  let detectedAtMs = now();
  let httpStatus: number | undefined;

  if (typeof envelope === "string") {
    const parsedJson = tryParseJsonPayload(envelope, diagnostics);
    if (!parsedJson.ok) {
      return { events: [], diagnostics, sessionExpired: false };
    }
    rawPayload = parsedJson.value;
  } else if (isPlainRecord(envelope) && ("body" in envelope || "payload" in envelope)) {
    const parsedEnvelope = InterceptedEnvelopeSchema.safeParse(envelope);
    if (!parsedEnvelope.success) {
      diagnostics.push({
        level: "warn",
        code: "INVALID_ENVELOPE",
        message: "Intercepted payload envelope failed Zod validation.",
      });
      return { events: [], diagnostics, sessionExpired: false };
    }

    urls = [
      parsedEnvelope.data.url,
      parsedEnvelope.data.pageUrl,
      parsedEnvelope.data.requestUrl,
    ];
    explicitRegion = parsedEnvelope.data.regionId;
    httpStatus = parsedEnvelope.data.status;
    if (parsedEnvelope.data.detectedAtMs !== undefined) {
      detectedAtMs = parsedEnvelope.data.detectedAtMs;
    }

    if (isSessionExpiredSignal(httpStatus, urls)) {
      return { events: [], diagnostics, sessionExpired: true };
    }

    const inner =
      "body" in envelope ? parsedEnvelope.data.body : parsedEnvelope.data.payload;
    if (inner === null || inner === undefined) {
      diagnostics.push({
        level: "warn",
        code: "EMPTY_BODY",
        message: "Intercepted payload body was null or undefined.",
      });
      return { events: [], diagnostics, sessionExpired: false };
    }

    const parsedJson = tryParseJsonPayload(inner, diagnostics);
    if (!parsedJson.ok) {
      return { events: [], diagnostics, sessionExpired: false };
    }
    rawPayload = parsedJson.value;
  }

  if (!isPlainRecord(rawPayload)) {
    diagnostics.push({
      level: "warn",
      code: "INVALID_PAYLOAD_ROOT",
      message: "Intercepted payload root must be a JSON object.",
    });
    return { events: [], diagnostics, sessionExpired: false };
  }

  if (isUrlDisqualifiedForToProcess(urls)) {
    diagnostics.push({
      level: "info",
      code: "NON_TO_PROCESS_VIEW",
      message: "Ignored intercepted orders payload outside Perlu diproses view.",
    });
    return { events: [], diagnostics, sessionExpired: false };
  }

  const orderArrayResult = extractOrderArrayField(rawPayload);
  if (!orderArrayResult.found) {
    diagnostics.push({
      level: "warn",
      code: "UNRECOGNIZED_ORDER_SCHEMA",
      message: "No recognizable order array found in intercepted Orders payload.",
    });
    return { events: [], diagnostics, sessionExpired: false };
  }

  const arrayValidation = z.array(z.unknown()).safeParse(orderArrayResult.rawArray);
  if (!arrayValidation.success) {
    diagnostics.push({
      level: "warn",
      code: "INVALID_ORDER_LIST",
      message: `Field '${orderArrayResult.fieldName}' failed Zod array validation.`,
    });
    return { events: [], diagnostics, sessionExpired: false };
  }

  const regionId = extractRegionId(explicitRegion, urls);
  const events: InstantOrderEvent[] = [];

  for (const [index, rawItem] of arrayValidation.data.entries()) {
    if (!isPlainRecord(rawItem)) {
      diagnostics.push({
        level: "warn",
        code: "INVALID_ORDER_ITEM",
        message: `Order item at index ${index} was not an object.`,
      });
      continue;
    }

    const parsedOrder = RawShopeeOrderSchema.safeParse(rawItem);
    if (!parsedOrder.success) {
      diagnostics.push({
        level: "warn",
        code: "INVALID_ORDER_ITEM",
        message: `Order item at index ${index} failed Zod validation.`,
      });
      continue;
    }

    const order = parsedOrder.data;
    if (hasDisqualifiedStatus(order)) {
      continue;
    }

    const shippingService = extractShippingService(order);
    if (!shippingService || !isInstantShippingService(shippingService)) {
      continue;
    }

    const orderSn = extractOrderSn(order);
    if (!orderSn) {
      diagnostics.push({
        level: "warn",
        code: "MISSING_ORDER_SN",
        message: `Order item at index ${index} lacked a valid order_sn.`,
      });
      continue;
    }

    const rawPickupSla = firstNonEmptyString([
      order.pickup_sla,
      order.pickupSla,
      order.sla_text,
      order.slaText,
      order.ship_by_text,
      order.shipByText,
      order.pickup_deadline_text,
    ]);
    const pickupSla = scrubBuyerPii(rawPickupSla);
    const itemSummary = extractItemSummary(order);

    const candidateEvent = InstantOrderEventSchema.safeParse({
      kind: "instant-order",
      regionId,
      orderSn,
      shippingService,
      pickupSla,
      itemSummary,
      detectedAtMs,
      detectionSource: "network-intercept",
    });

    if (candidateEvent.success) {
      events.push(candidateEvent.data);
    } else {
      diagnostics.push({
        level: "warn",
        code: "INVALID_EVENT_OUTPUT",
        message: `Emitted InstantOrderEvent failed schema validation for order '${orderSn}'.`,
      });
    }
  }

  return {
    events,
    diagnostics,
    sessionExpired: false,
  };
}

const DomOrderRowSchema = z.object({
  orderSn: z.string().optional(),
  shippingService: z.string().optional(),
  pickupSla: z.string().optional(),
  itemSummary: z.string().optional(),
  statusText: z.string().optional(),
  text: z.string().optional(),
});

const DomFallbackSnapshotSchema = z.object({
  url: z.string().optional(),
  pageUrl: z.string().optional(),
  regionId: z.string().optional(),
  detectedAtMs: z.number().int().nonnegative().optional(),
  bannerText: z.string().optional(),
  topBannerText: z.string().optional(),
  activeTab: z.string().optional(),
  rows: z.array(z.unknown()).optional(),
  orders: z.array(z.unknown()).optional(),
  pageText: z.string().optional(),
});

const ORDER_SN_LABEL_PATTERN = /No\.?\s*Pesanan\s*:?\s*([A-Z0-9]{8,24})/i;
const ORDER_SN_TOKEN_PATTERN = /\b(\d{6}[A-Z0-9]{6,16})\b/;
const PICKUP_SLA_TEXT_PATTERN = /\b(Atur\s+pickup\s+dalam\s+[^|\n;]+)/i;
const DOM_DISQUALIFIED_ROW_PATTERN =
  /\b(telah\s+diproses|belum\s+bayar|menunggu\s+pembayaran|dibatalkan|selesai|processed|unpaid)\b/i;

export function parseDomFallbackSnapshot(
  snapshot: unknown,
  options: ParserOptions = {},
): ParsePayloadResult {
  const diagnostics: ParseDiagnostic[] = [];
  const now = options.nowMs ?? (() => Date.now());

  if (!isPlainRecord(snapshot)) {
    diagnostics.push({
      level: "warn",
      code: "INVALID_DOM_SNAPSHOT",
      message: "DOM fallback snapshot must be a non-null plain object.",
    });
    return { events: [], diagnostics, sessionExpired: false };
  }

  const parsedSnapshot = DomFallbackSnapshotSchema.safeParse(snapshot);
  if (!parsedSnapshot.success) {
    diagnostics.push({
      level: "warn",
      code: "INVALID_DOM_SNAPSHOT",
      message: "DOM fallback snapshot failed Zod validation.",
    });
    return { events: [], diagnostics, sessionExpired: false };
  }

  const data = parsedSnapshot.data;
  const urls = [data.url, data.pageUrl];

  if (isSessionExpiredSignal(undefined, urls)) {
    return { events: [], diagnostics, sessionExpired: true };
  }

  if (isUrlDisqualifiedForToProcess(urls)) {
    diagnostics.push({
      level: "info",
      code: "NON_TO_PROCESS_VIEW",
      message: "Ignored DOM fallback snapshot outside Perlu diproses view.",
    });
    return { events: [], diagnostics, sessionExpired: false };
  }

  if (data.activeTab !== undefined) {
    const normalizedTab = normalizeToken(data.activeTab);
    if (
      DISQUALIFIED_STATUS_VALUES.has(normalizedTab) ||
      (normalizedTab.length > 0 && !QUALIFIED_SOURCE_VALUES.has(normalizedTab))
    ) {
      diagnostics.push({
        level: "info",
        code: "NON_TO_PROCESS_TAB",
        message: `Ignored DOM fallback snapshot for active tab '${data.activeTab}'.`,
      });
      return { events: [], diagnostics, sessionExpired: false };
    }
  }

  const regionId = extractRegionId(data.regionId, urls);
  const detectedAtMs = data.detectedAtMs ?? now();
  const rawRows = data.rows ?? data.orders;
  const events: InstantOrderEvent[] = [];

  if (rawRows) {
    for (const [index, rawRow] of rawRows.entries()) {
      const parsedRow = DomOrderRowSchema.safeParse(rawRow);
      if (!parsedRow.success) {
        diagnostics.push({
          level: "warn",
          code: "INVALID_DOM_ROW",
          message: `DOM row at index ${index} failed Zod validation.`,
        });
        continue;
      }

      const row = parsedRow.data;
      if (
        (row.statusText && DOM_DISQUALIFIED_ROW_PATTERN.test(row.statusText)) ||
        (row.text && DOM_DISQUALIFIED_ROW_PATTERN.test(row.text))
      ) {
        continue;
      }

      let shippingService = firstNonEmptyString([row.shippingService]);
      if (shippingService) {
        if (!isInstantShippingService(shippingService)) {
          continue;
        }
      } else if (row.text) {
        if (SAME_DAY_EXCLUSION_PATTERN.test(row.text)) {
          continue;
        }
        const serviceMatch = row.text.match(INSTANT_SERVICE_PATTERN);
        if (!serviceMatch?.[0]) {
          continue;
        }
        shippingService = serviceMatch[0].replace(/\s+/g, " ").trim();
      } else {
        continue;
      }

      let orderSn = firstNonEmptyString([row.orderSn]);
      if (!orderSn && row.text) {
        const labelMatch = row.text.match(ORDER_SN_LABEL_PATTERN);
        const tokenMatch = row.text.match(ORDER_SN_TOKEN_PATTERN);
        orderSn = labelMatch?.[1] ?? tokenMatch?.[1];
      }
      if (!orderSn) {
        continue;
      }

      const rawPickupSla =
        firstNonEmptyString([row.pickupSla]) ??
        (row.text ? row.text.match(PICKUP_SLA_TEXT_PATTERN)?.[1] : undefined);
      const pickupSla = scrubBuyerPii(rawPickupSla);
      const itemSummary = scrubBuyerPii(firstNonEmptyString([row.itemSummary]));

      const candidateEvent = InstantOrderEventSchema.safeParse({
        kind: "instant-order",
        regionId,
        orderSn,
        shippingService,
        pickupSla,
        itemSummary,
        detectedAtMs,
        detectionSource: "dom-fallback",
      });

      if (candidateEvent.success) {
        events.push(candidateEvent.data);
      }
    }
  } else if (data.pageText) {
    if (
      !DOM_DISQUALIFIED_ROW_PATTERN.test(data.pageText) &&
      !SAME_DAY_EXCLUSION_PATTERN.test(data.pageText)
    ) {
      const serviceMatch = data.pageText.match(INSTANT_SERVICE_PATTERN);
      const snMatch =
        data.pageText.match(ORDER_SN_LABEL_PATTERN) ??
        data.pageText.match(ORDER_SN_TOKEN_PATTERN);
      if (serviceMatch?.[0] && snMatch?.[1]) {
        const slaMatch = data.pageText.match(PICKUP_SLA_TEXT_PATTERN);
        const candidateEvent = InstantOrderEventSchema.safeParse({
          kind: "instant-order",
          regionId,
          orderSn: snMatch[1],
          shippingService: serviceMatch[0].replace(/\s+/g, " ").trim(),
          pickupSla: scrubBuyerPii(slaMatch?.[1]),
          itemSummary: undefined,
          detectedAtMs,
          detectionSource: "dom-fallback",
        });
        if (candidateEvent.success) {
          events.push(candidateEvent.data);
        }
      }
    }
  }

  return {
    events,
    diagnostics,
    sessionExpired: false,
  };
}
