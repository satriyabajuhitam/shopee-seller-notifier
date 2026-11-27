import { z } from "zod";
import {
  DEFAULT_SELLER_REGION_ID,
  InstantOrderEventSchema,
  isPlainRecord,
  SameDayOrderEventSchema,
  scrubPiiText,
  SellerRegionIdSchema,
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
  sessionAuthenticated?: boolean;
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
  /\b(gosend\s+instant|go-send\s+instant|grab\s*express\s+instant|spx\s+instant|shopee\s+express\s+instant|instant\s+2\s*jam|instant\s+car)\b/i;

const SAME_DAY_SERVICE_PATTERN = /\bsame[\s-]*day\b/i;

const KNOWN_COURIER_PREFIX =
  "(?:gosend|go-send|grab\\s*express|spx|shopee\\s*express|anteraja|paxel|ninja(?:\\s*xpress)?|lalamove|j&t|jne|sicepat|id\\s*express|kurir\\s*toko)";

const EXACT_SAME_DAY_SEGMENT_PATTERN = new RegExp(
  `^(?:${KNOWN_COURIER_PREFIX}\\s+same[\\s-]*day|same[\\s-]*day)$`,
  "i",
);

const EXACT_INSTANT_SEGMENT_PATTERN =
  /^(?:(?:gosend|go-send|grab\s*express|spx|shopee\s*express)\s+instant|instant\s+2\s*jam|instant\s+car|instant)$/i;

const SAME_DAY_COURIER_TEXT_PATTERN = new RegExp(
  `\\b(${KNOWN_COURIER_PREFIX}\\s+same[\\s-]*day)\\b`,
  "i",
);

const STANDARD_COURIER_SEGMENT_PATTERN =
  /^(?:jne|spx|shopee\s*express|j&t|sicepat|anteraja|pos(?:\s*indonesia)?|id\s*express|ninja(?:\s*xpress)?)\s+(?:reg(?:uler)?|standard|hemat|kargo|cargo|eco|express|next\s*day|oke|yes)\b/i;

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
  "menunggu_pembayaran",
  "menunggu pembayaran",
  "to_pay",
  "pending_payment",
  "cancelled",
  "canceled",
  "dibatalkan",
  "completed",
  "selesai",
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

const QUALIFIED_ACTIVE_TAB_VALUES = new Set([
  ...QUALIFIED_SOURCE_VALUES,
  "perlu dikirim",
  "perlu_dikirim",
  "to ship",
  "to_ship",
  "toship",
  "semua",
  "all",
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
  channel_name: z.string().nullish(),
  channelName: z.string().nullish(),
  service_name: z.string().nullish(),
  serviceName: z.string().nullish(),
  shipping_carrier: z.string().nullish(),
  shippingCarrier: z.string().nullish(),
  shipping_service: z.string().nullish(),
  shippingService: z.string().nullish(),
});

const RawOrderItemSchema = z.object({
  name: z.string().nullish(),
  item_name: z.string().nullish(),
  product_name: z.string().nullish(),
  quantity: z.number().int().nonnegative().nullish(),
  amount: z.number().int().nonnegative().nullish(),
  model_quantity: z.number().int().nonnegative().nullish(),
});

const RawShopeeOrderSchema = z.object({
  order_sn: z.string().nullish(),
  orderSn: z.string().nullish(),
  order_id: z.union([z.string(), z.number()]).nullish(),
  status: z.union([z.string(), z.number()]).nullish(),
  order_status: z.union([z.string(), z.number()]).nullish(),
  list_type: z.union([z.string(), z.number()]).nullish(),
  sub_status: z.string().nullish(),
  tab: z.string().nullish(),
  source: z.string().nullish(),
  process_status: z.string().nullish(),
  fulfillment_status: z.string().nullish(),
  shipment_status: z.string().nullish(),
  logistics_status: z.string().nullish(),
  payment_status: z.string().nullish(),
  pay_status: z.union([z.string(), z.number()]).nullish(),
  is_paid: z.boolean().nullish(),
  paid: z.boolean().nullish(),
  is_unpaid: z.boolean().nullish(),
  status_text: z.string().nullish(),
  is_processed: z.boolean().nullish(),
  processed: z.boolean().nullish(),
  pickup_arranged: z.boolean().nullish(),
  is_pickup_arranged: z.boolean().nullish(),
  shipping_arranged: z.boolean().nullish(),
  has_arranged_shipment: z.boolean().nullish(),
  arranged: z.boolean().nullish(),
  shipping_service: z.string().nullish(),
  shippingService: z.string().nullish(),
  shipping_carrier: z.string().nullish(),
  shippingCarrier: z.string().nullish(),
  logistics_channel: z.string().nullish(),
  logisticsChannel: z.string().nullish(),
  channel_name: z.string().nullish(),
  channelName: z.string().nullish(),
  shipping_method: z.string().nullish(),
  shippingMethod: z.string().nullish(),
  courier_name: z.string().nullish(),
  courierName: z.string().nullish(),
  carrier_name: z.string().nullish(),
  carrierName: z.string().nullish(),
  delivery_type: z.string().nullish(),
  logistics: RawLogisticsNestedSchema.nullish(),
  shipping: RawLogisticsNestedSchema.nullish(),
  shipment: RawLogisticsNestedSchema.nullish(),
  package_list: z.array(RawLogisticsNestedSchema).nullish(),
  pickup_sla: z.string().nullish(),
  pickupSla: z.string().nullish(),
  sla_text: z.string().nullish(),
  slaText: z.string().nullish(),
  ship_by_text: z.string().nullish(),
  shipByText: z.string().nullish(),
  pickup_deadline_text: z.string().nullish(),
  item_summary: z.string().nullish(),
  itemSummary: z.string().nullish(),
  product_summary: z.string().nullish(),
  productSummary: z.string().nullish(),
  items: z.array(RawOrderItemSchema).nullish(),
  order_items: z.array(RawOrderItemSchema).nullish(),
  item_list: z.array(RawOrderItemSchema).nullish(),
});

type RawShopeeOrder = z.infer<typeof RawShopeeOrderSchema>;

function normalizeToken(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

type OrderTierKind = MonitoredEvent["kind"];

export function isInstantShippingService(service: string): boolean {
  const trimmed = service.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (SAME_DAY_SERVICE_PATTERN.test(trimmed)) {
    return false;
  }
  return INSTANT_SERVICE_PATTERN.test(trimmed);
}

export function isSameDayShippingService(service: string): boolean {
  const trimmed = service.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return SAME_DAY_SERVICE_PATTERN.test(trimmed);
}

function classifyShippingService(service: string): OrderTierKind | null {
  if (isInstantShippingService(service)) {
    return "instant-order";
  }
  if (isSameDayShippingService(service)) {
    return "same-day-order";
  }
  return null;
}

const EXTRA_LABELED_PII_PATTERN =
  /\b(?:telp|telepon|no\.?\s*hp|hp|phone|wa|whatsapp|alamat|address)\s*(?:[:=]\s*[^|\n;•·]+|\b(?=\s*(?:\+?\d|\(\s*0)))/gi;
const EXTRA_PHONE_PII_PATTERN =
  /(?<!\w)(?:\+?\s*62|\(\s*0\d{1,4}\s*\)|0\d)[\s().-]*(?:\(\s*\d{1,4}\s*\)[\s().-]*)?\d[\d\s().-]{4,22}\d(?!\w)/g;
const EXTRA_ADDRESS_PII_PATTERN =
  /\b(?:RT\.?\s*\d{1,3}(?:\s*\/\s*(?:RW\.?\s*)?\d{1,3})?(?:\s+RW\.?\s*\d{1,3})?|RW\.?\s*\d{1,3}|Dusun|Ds\.|Prov\.|Provinsi)\b[^\n;|•·]*/gi;
const ADDRESS_HOUSE_NO_PATTERN =
  /,\s*No\.?\s*\d+[A-Za-z]?(?=\s*(?:,|\/|\b(?:RT|RW|Jl|Jalan|Gg|Gang|Blok|Kav|Kel|Kec|Kab|Kota|Kode\s*Pos)|$))/gi;

function scrubShippingServicePii(service: string): string {
  return service
    .replace(/[\r\n\t]+/g, " ")
    .replace(EXTRA_LABELED_PII_PATTERN, " ")
    .replace(EXTRA_PHONE_PII_PATTERN, " ")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, " ")
    .replace(/[|;]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,•·-]+|[\s,•·-]+$/g, "")
    .trim();
}

function buildOrderEvent(params: {
  kind: OrderTierKind;
  regionId: SellerRegionId;
  orderSn: string;
  shippingService: string;
  pickupSla: string | undefined;
  itemSummary: string | undefined;
  detectedAtMs: number;
  detectionSource: "network-intercept" | "dom-fallback";
}): MonitoredEvent | null {
  const sanitizedService = scrubShippingServicePii(params.shippingService);
  const payload = {
    kind: params.kind,
    regionId: params.regionId,
    orderSn: params.orderSn,
    shippingService: sanitizedService,
    pickupSla: params.pickupSla,
    itemSummary: params.itemSummary,
    detectedAtMs: params.detectedAtMs,
    detectionSource: params.detectionSource,
  };
  if (params.kind === "instant-order") {
    const parsed = InstantOrderEventSchema.safeParse(payload);
    return parsed.success ? parsed.data : null;
  }
  const parsed = SameDayOrderEventSchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

function cleanDanglingBrackets(value: string): string {
  let result = value.replace(/\(\s*\)/g, " ");
  // Remove unmatched opening '(' left when trailing address/phone inside parens was scrubbed
  let depth = 0;
  let lastUnmatchedOpen = -1;
  for (let i = 0; i < result.length; i += 1) {
    if (result[i] === "(") {
      if (depth === 0) {
        lastUnmatchedOpen = i;
      }
      depth += 1;
    } else if (result[i] === ")") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0) {
          lastUnmatchedOpen = -1;
        }
      }
    }
  }
  if (depth > 0 && lastUnmatchedOpen !== -1) {
    result = result.slice(0, lastUnmatchedOpen);
  }
  return result;
}

export function scrubBuyerPii(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }

  const preScrubbed = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(EXTRA_LABELED_PII_PATTERN, " ")
    .replace(EXTRA_PHONE_PII_PATTERN, " ")
    .replace(EXTRA_ADDRESS_PII_PATTERN, " ")
    .replace(ADDRESS_HOUSE_NO_PATTERN, " ");

  let text = scrubPiiText(preScrubbed, {
    replacement: " ",
    broadPhone: true,
    includeBuyerAndEmail: true,
  }).replace(/[|;•·]+/g, " ");

  text = cleanDanglingBrackets(text)
    .replace(/\s+/g, " ")
    .replace(/^[\s,.:-]+|[\s,:-]+$/g, "")
    .trim();

  if (text.length === 0) {
    return undefined;
  }

  // Re-trim trailing dangling punctuation left after scrubbing
  text = text.replace(/[\s,:-]+$/g, "").trim();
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

export function extractSellerCenterRegion(urlString: string): SellerRegionId | null {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== "https:") {
      return null;
    }
    const regionCheck = SellerRegionIdSchema.safeParse(parsed.hostname.toLowerCase());
    return regionCheck.success ? regionCheck.data : null;
  } catch {
    return null;
  }
}

function isSigninPathname(pathname: string): boolean {
  return /(?:^|\/)account\/signin(?:\/|$)/i.test(pathname);
}

export function extractSellerSigninRegion(urlString: string): SellerRegionId | null {
  const regionId = extractSellerCenterRegion(urlString);
  if (!regionId) {
    return null;
  }
  const parsed = new URL(urlString);
  return isSigninPathname(parsed.pathname) ? regionId : null;
}

function isRelativeUrlPath(urlString: string): boolean {
  return urlString.trim().startsWith("/");
}

function isSigninUrl(urlString: string | undefined): boolean {
  if (typeof urlString !== "string" || urlString.trim().length === 0) {
    return false;
  }
  if (isRelativeUrlPath(urlString)) {
    try {
      const parsed = new URL(urlString, "https://seller.shopee.co.id");
      return isSigninPathname(parsed.pathname);
    } catch {
      return false;
    }
  }
  return extractSellerSigninRegion(urlString) !== null;
}

const STATIC_ASSET_OR_LOGIN_PATH_PATTERN =
  /\.(?:js|mjs|css|map|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot)(?:$|\?)|\/api\/[^?]*\blogin\b/i;

function isStaticAssetOrLoginUrl(urlString: string | undefined): boolean {
  if (typeof urlString !== "string" || urlString.trim().length === 0) {
    return false;
  }
  if (isSigninUrl(urlString)) {
    return true;
  }
  return STATIC_ASSET_OR_LOGIN_PATH_PATTERN.test(urlString);
}

function hasInvalidNonShopeeOrigin(
  requestUrls: ReadonlyArray<string | undefined>,
  pageUrl?: string,
): boolean {
  const allCandidates = [...requestUrls, pageUrl];
  for (const candidate of allCandidates) {
    if (typeof candidate !== "string" || candidate.trim().length === 0) {
      continue;
    }
    if (isRelativeUrlPath(candidate)) {
      continue;
    }
    if (extractSellerCenterRegion(candidate) === null) {
      return true;
    }
  }
  return false;
}

function hasSellerCenterOrigin(
  urls: ReadonlyArray<string | undefined>,
  explicitRegion: unknown,
): boolean {
  for (const candidateUrl of urls) {
    if (!candidateUrl || candidateUrl.trim().length === 0) {
      continue;
    }
    if (extractSellerCenterRegion(candidateUrl) !== null) {
      return true;
    }
    if (!isRelativeUrlPath(candidateUrl)) {
      return false;
    }
  }
  return SellerRegionIdSchema.safeParse(explicitRegion).success;
}

function isSessionExpiredSignal(
  status: number | undefined,
  urls: ReadonlyArray<string | undefined>,
): boolean {
  if (status === 401 || status === 403) {
    return true;
  }
  return urls.some((u) => isSigninUrl(u));
}

function payloadIndicatesSigninRedirect(rawPayload: Record<string, unknown>): boolean {
  const candidates = [
    rawPayload["redirect_url"],
    rawPayload["redirectUrl"],
    rawPayload["login_url"],
    rawPayload["loginUrl"],
  ];
  return candidates.some((value) => typeof value === "string" && isSigninUrl(value));
}

function payloadIndicatesAuthError(rawPayload: Record<string, unknown>): boolean {
  const code = rawPayload["code"];
  const errcode = rawPayload["errcode"];
  if (code === 401 || code === 403 || errcode === 401 || errcode === 403) {
    return true;
  }
  const errorField = rawPayload["error"];
  return (
    typeof errorField === "string" &&
    /^(?:error_auth|not_login|unauthenticated|unauthorized)$/i.test(errorField.trim())
  );
}

function isUrlDisqualifiedForToProcess(urls: ReadonlyArray<string | undefined>): boolean {
  for (const candidateUrl of urls) {
    if (!candidateUrl) {
      continue;
    }
    try {
      const parsed = new URL(candidateUrl, "https://seller.shopee.co.id");
      const isApiPath = /\/api\//i.test(parsed.pathname);
      const source = parsed.searchParams.get("source");
      const type = parsed.searchParams.get("type");

      if (isApiPath) {
        if (source !== null && DISQUALIFIED_STATUS_VALUES.has(normalizeToken(source))) {
          return true;
        }
        if (type !== null && DISQUALIFIED_STATUS_VALUES.has(normalizeToken(type))) {
          return true;
        }
        continue;
      }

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

  if (order.pay_status === 0 || order.pay_status === "0") {
    return true;
  }

  if (typeof order.source === "string") {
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
  candidates: ReadonlyArray<string | null | undefined>,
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
  const formatted =
    typeof qty === "number" && qty > 0 ? `${itemName} (x${qty})` : itemName;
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

type UnwrapEnvelopeResult =
  | { kind: "done"; result: ParsePayloadResult }
  | {
      kind: "ready";
      rawPayload: Record<string, unknown>;
      urls: Array<string | undefined>;
      explicitRegion: unknown;
      detectedAtMs: number;
      diagnostics: ParseDiagnostic[];
      sessionAuthenticated: boolean;
    };

function isInterceptedEnvelopeRecord(envelope: Record<string, unknown>): boolean {
  if ("body" in envelope || "payload" in envelope) {
    return true;
  }
  const hasKnownUrl =
    typeof envelope["url"] === "string" ||
    typeof envelope["pageUrl"] === "string" ||
    typeof envelope["requestUrl"] === "string";
  const hasHttpStatus = typeof envelope["status"] === "number";
  return hasKnownUrl && (hasHttpStatus || isSessionExpiredSignal(undefined, [
    typeof envelope["url"] === "string" ? envelope["url"] : undefined,
    typeof envelope["pageUrl"] === "string" ? envelope["pageUrl"] : undefined,
    typeof envelope["requestUrl"] === "string" ? envelope["requestUrl"] : undefined,
  ]));
}

function unwrapInterceptedEnvelope(
  envelope: unknown,
  options: ParserOptions,
): UnwrapEnvelopeResult {
  const diagnostics: ParseDiagnostic[] = [];
  const now = options.nowMs ?? (() => Date.now());

  if (envelope === null || envelope === undefined) {
    diagnostics.push({
      level: "warn",
      code: "EMPTY_PAYLOAD",
      message: "Intercepted payload was null or undefined.",
    });
    return { kind: "done", result: { events: [], diagnostics, sessionExpired: false } };
  }

  let rawPayload: unknown = envelope;
  let urls: Array<string | undefined> = [];
  let explicitRegion: unknown;
  let detectedAtMs = now();
  let httpStatus: number | undefined;

  if (typeof envelope === "string") {
    const parsedJson = tryParseJsonPayload(envelope, diagnostics);
    if (!parsedJson.ok) {
      return { kind: "done", result: { events: [], diagnostics, sessionExpired: false } };
    }
    rawPayload = parsedJson.value;
  } else if (isPlainRecord(envelope) && isInterceptedEnvelopeRecord(envelope)) {
    const parsedEnvelope = InterceptedEnvelopeSchema.safeParse(envelope);
    if (!parsedEnvelope.success) {
      diagnostics.push({
        level: "warn",
        code: "INVALID_ENVELOPE",
        message: "Intercepted payload envelope failed Zod validation.",
      });
      return { kind: "done", result: { events: [], diagnostics, sessionExpired: false } };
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

    if (
      hasInvalidNonShopeeOrigin(
        [parsedEnvelope.data.url, parsedEnvelope.data.requestUrl],
        parsedEnvelope.data.pageUrl,
      )
    ) {
      diagnostics.push({
        level: "info",
        code: "NON_SHOPEE_ORIGIN",
        message: "Ignored intercepted payload from non-Shopee or insecure origin.",
      });
      return {
        kind: "done",
        result: { events: [], diagnostics, sessionExpired: false, sessionAuthenticated: false },
      };
    }

    if (isSessionExpiredSignal(httpStatus, urls)) {
      return {
        kind: "done",
        result: { events: [], diagnostics, sessionExpired: true, sessionAuthenticated: false },
      };
    }

    const isAuthenticatedUrl =
      httpStatus === 200 &&
      hasSellerCenterOrigin(urls, explicitRegion) &&
      !urls.some((u) => isStaticAssetOrLoginUrl(u));

    const hasBodyField = "body" in envelope || "payload" in envelope;
    if (!hasBodyField) {
      return {
        kind: "done",
        result: {
          events: [],
          diagnostics,
          sessionExpired: false,
          ...(isAuthenticatedUrl ? { sessionAuthenticated: true } : {}),
        },
      };
    }

    const inner =
      "body" in envelope ? parsedEnvelope.data.body : parsedEnvelope.data.payload;
    if (inner === null || inner === undefined) {
      diagnostics.push({
        level: "warn",
        code: "EMPTY_BODY",
        message: "Intercepted payload body was null or undefined.",
      });
      return { kind: "done", result: { events: [], diagnostics, sessionExpired: false } };
    }

    const parsedJson = tryParseJsonPayload(inner, diagnostics);
    if (!parsedJson.ok) {
      return { kind: "done", result: { events: [], diagnostics, sessionExpired: false } };
    }
    rawPayload = parsedJson.value;
  }

  if (!isPlainRecord(rawPayload)) {
    diagnostics.push({
      level: "warn",
      code: "INVALID_PAYLOAD_ROOT",
      message: "Intercepted payload root must be a JSON object.",
    });
    return { kind: "done", result: { events: [], diagnostics, sessionExpired: false } };
  }

  if (payloadIndicatesSigninRedirect(rawPayload) || payloadIndicatesAuthError(rawPayload)) {
    return {
      kind: "done",
      result: { events: [], diagnostics, sessionExpired: true, sessionAuthenticated: false },
    };
  }

  const sessionAuthenticated =
    httpStatus === 200 &&
    hasSellerCenterOrigin(urls, explicitRegion) &&
    !urls.some((u) => isStaticAssetOrLoginUrl(u));

  return {
    kind: "ready",
    rawPayload,
    urls,
    explicitRegion,
    detectedAtMs,
    diagnostics,
    sessionAuthenticated,
  };
}

function withAuthSignal(
  result: ParsePayloadResult,
  sessionAuthenticated: boolean,
): ParsePayloadResult {
  if (!sessionAuthenticated || result.sessionExpired) {
    return result;
  }
  return {
    ...result,
    sessionAuthenticated: true,
  };
}

export function parseInterceptedPayload(
  envelope: unknown,
  options: ParserOptions = {},
): ParsePayloadResult {
  const unwrapped = unwrapInterceptedEnvelope(envelope, options);
  if (unwrapped.kind === "done") {
    return unwrapped.result;
  }

  const {
    rawPayload,
    urls,
    explicitRegion,
    detectedAtMs,
    diagnostics,
    sessionAuthenticated,
  } = unwrapped;

  if (isUrlDisqualifiedForToProcess(urls)) {
    diagnostics.push({
      level: "info",
      code: "NON_TO_PROCESS_VIEW",
      message: "Ignored intercepted orders payload outside Perlu diproses view.",
    });
    return withAuthSignal(
      { events: [], diagnostics, sessionExpired: false },
      sessionAuthenticated,
    );
  }

  const orderArrayResult = extractOrderArrayField(rawPayload);
  if (!orderArrayResult.found) {
    diagnostics.push({
      level: "warn",
      code: "UNRECOGNIZED_ORDER_SCHEMA",
      message: "No recognizable order array found in intercepted Orders payload.",
    });
    return withAuthSignal(
      { events: [], diagnostics, sessionExpired: false },
      sessionAuthenticated,
    );
  }

  const arrayValidation = z.array(z.unknown()).safeParse(orderArrayResult.rawArray);
  if (!arrayValidation.success) {
    diagnostics.push({
      level: "warn",
      code: "INVALID_ORDER_LIST",
      message: `Field '${orderArrayResult.fieldName}' failed Zod array validation.`,
    });
    return withAuthSignal(
      { events: [], diagnostics, sessionExpired: false },
      sessionAuthenticated,
    );
  }

  const regionId = extractRegionId(explicitRegion, urls);
  const events: MonitoredEvent[] = [];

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
    const orderKind = shippingService ? classifyShippingService(shippingService) : null;
    if (!shippingService || !orderKind) {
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

    const builtEvent = buildOrderEvent({
      kind: orderKind,
      regionId,
      orderSn,
      shippingService,
      pickupSla,
      itemSummary,
      detectedAtMs,
      detectionSource: "network-intercept",
    });

    if (builtEvent) {
      events.push(builtEvent);
    } else {
      diagnostics.push({
        level: "warn",
        code: "INVALID_EVENT_OUTPUT",
        message: `Emitted ${orderKind} failed schema validation for order '${orderSn}'.`,
      });
    }
  }

  return withAuthSignal(
    {
      events,
      diagnostics,
      sessionExpired: false,
    },
    sessionAuthenticated,
  );
}

const DomOrderRowSchema = z.object({
  orderSn: z.string().nullish(),
  shippingService: z.string().nullish(),
  pickupSla: z.string().nullish(),
  itemSummary: z.string().nullish(),
  statusText: z.string().nullish(),
  text: z.string().nullish(),
});

const DomFallbackSnapshotSchema = z.object({
  url: z.string().nullish(),
  pageUrl: z.string().nullish(),
  regionId: z.string().nullish(),
  detectedAtMs: z.number().int().nonnegative().nullish(),
  bannerText: z.string().nullish(),
  topBannerText: z.string().nullish(),
  activeTab: z.string().nullish(),
  rows: z.array(z.unknown()).nullish(),
  orders: z.array(z.unknown()).nullish(),
  pageText: z.string().nullish(),
});

const ORDER_SN_LABEL_PATTERN = /No\.?\s*Pesanan\s*:?\s*([A-Z0-9]{8,24})/i;
const ORDER_SN_TOKEN_PATTERN = /\b(\d{6}[A-Z0-9]{6,16})\b/;
const PICKUP_SLA_TEXT_PATTERN = /\b(Atur\s+pickup\s+(?:dalam|sebelum)\s+[^|\n;]+)/i;
const DOM_DISQUALIFIED_ROW_PATTERN =
  /\b(telah\s+diproses|belum\s+bayar|menunggu\s+pembayaran|dibatalkan|selesai|processed|unpaid)\b/i;

function normalizeSpaces(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function isLikelyProductLine(segment: string): boolean {
  return /\(\s*x\d+\s*\)\s*$/i.test(segment.trim());
}

function extractDomServiceFromText(
  rawText: string,
  itemSummary?: string,
): { kind: OrderTierKind; shippingService: string } | null {
  let candidateText = rawText;
  if (itemSummary && itemSummary.trim().length > 0) {
    candidateText = candidateText.split(itemSummary.trim()).join(" ");
  }

  const segments = candidateText
    .split(/[|\n;•·]+/)
    .map((segment) => normalizeSpaces(segment))
    .filter((segment) => segment.length > 0);

  // Pass 1: exact standalone shipping-service segment (immune to product-name overlap in other segments)
  for (const segment of segments) {
    if (EXACT_SAME_DAY_SEGMENT_PATTERN.test(segment)) {
      return { kind: "same-day-order", shippingService: segment };
    }
    if (EXACT_INSTANT_SEGMENT_PATTERN.test(segment)) {
      return { kind: "instant-order", shippingService: segment };
    }
  }

  const hasStandardCourierSegment = segments.some((segment) =>
    STANDARD_COURIER_SEGMENT_PATTERN.test(segment),
  );

  // Pass 2: courier-prefixed shipping service inside non-product segments
  for (const segment of segments) {
    if (isLikelyProductLine(segment) || STANDARD_COURIER_SEGMENT_PATTERN.test(segment)) {
      continue;
    }
    const courierSameDay = SAME_DAY_COURIER_TEXT_PATTERN.exec(segment);
    if (courierSameDay?.[1]) {
      return {
        kind: "same-day-order",
        shippingService: normalizeSpaces(courierSameDay[1]),
      };
    }
    if (!hasStandardCourierSegment) {
      const instantMatch =
        segment.match(INSTANT_SERVICE_PATTERN) ??
        segment.match(
          /(gosend\s+instant|go-send\s+instant|grab\s*express\s+instant|spx\s+instant|shopee\s+express\s+instant|instant\s+2\s*jam|instant\s+car)/i,
        );
      if (instantMatch?.[0] && !SAME_DAY_SERVICE_PATTERN.test(segment)) {
        return {
          kind: "instant-order",
          shippingService: normalizeSpaces(instantMatch[0]),
        };
      }
    }
  }

  return null;
}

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
  const urls = [data.url ?? undefined, data.pageUrl ?? undefined];

  if (hasInvalidNonShopeeOrigin([data.url ?? undefined], data.pageUrl ?? undefined)) {
    diagnostics.push({
      level: "info",
      code: "NON_SHOPEE_ORIGIN",
      message: "Ignored DOM fallback snapshot from non-Shopee or insecure origin.",
    });
    return { events: [], diagnostics, sessionExpired: false };
  }

  if (isSessionExpiredSignal(undefined, urls)) {
    return { events: [], diagnostics, sessionExpired: true };
  }

  const regionId = extractRegionId(data.regionId, urls);
  const detectedAtMs = data.detectedAtMs ?? now();
  const events: MonitoredEvent[] = [];

  const rawRows = data.rows ?? data.orders;

  if (isUrlDisqualifiedForToProcess(urls)) {
    diagnostics.push({
      level: "info",
      code: "NON_TO_PROCESS_VIEW",
      message: "Ignored DOM fallback snapshot outside Perlu diproses view.",
    });
    return {
      events,
      diagnostics,
      sessionExpired: false,
    };
  }

  if (typeof data.activeTab === "string") {
    const normalizedTab = normalizeToken(data.activeTab.replace(/\s*\(\d+\)\s*$/, ""));
    if (
      DISQUALIFIED_STATUS_VALUES.has(normalizedTab) ||
      (normalizedTab.length > 0 && !QUALIFIED_ACTIVE_TAB_VALUES.has(normalizedTab))
    ) {
      diagnostics.push({
        level: "info",
        code: "NON_TO_PROCESS_TAB",
        message: `Ignored DOM fallback snapshot for active tab '${data.activeTab}'.`,
      });
      return {
        events,
        diagnostics,
        sessionExpired: false,
      };
    }
  }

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

      let orderKind: OrderTierKind;
      let shippingService = firstNonEmptyString([row.shippingService]);
      if (shippingService) {
        const classified = classifyShippingService(shippingService);
        if (!classified) {
          continue;
        }
        orderKind = classified;
      } else if (row.text) {
        const extractedService = extractDomServiceFromText(
          row.text,
          row.itemSummary ?? undefined,
        );
        if (!extractedService) {
          continue;
        }
        orderKind = extractedService.kind;
        shippingService = extractedService.shippingService;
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
        diagnostics.push({
          level: "warn",
          code: "MISSING_ORDER_SN",
          message: `DOM row at index ${index} lacked a valid orderSn.`,
        });
        continue;
      }

      const rawPickupSla =
        firstNonEmptyString([row.pickupSla]) ??
        (row.text ? row.text.match(PICKUP_SLA_TEXT_PATTERN)?.[1] : undefined);
      const pickupSla = scrubBuyerPii(rawPickupSla);
      const itemSummary = scrubBuyerPii(firstNonEmptyString([row.itemSummary]));

      const builtEvent = buildOrderEvent({
        kind: orderKind,
        regionId,
        orderSn,
        shippingService,
        pickupSla,
        itemSummary,
        detectedAtMs,
        detectionSource: "dom-fallback",
      });

      if (builtEvent) {
        events.push(builtEvent);
      }
    }
  } else if (data.pageText) {
    if (!DOM_DISQUALIFIED_ROW_PATTERN.test(data.pageText)) {
      const extractedService = extractDomServiceFromText(data.pageText);
      const snMatch =
        data.pageText.match(ORDER_SN_LABEL_PATTERN) ??
        data.pageText.match(ORDER_SN_TOKEN_PATTERN);
      if (extractedService && snMatch?.[1]) {
        const slaMatch = data.pageText.match(PICKUP_SLA_TEXT_PATTERN);
        const builtEvent = buildOrderEvent({
          kind: extractedService.kind,
          regionId,
          orderSn: snMatch[1],
          shippingService: extractedService.shippingService,
          pickupSla: scrubBuyerPii(slaMatch?.[1]),
          itemSummary: undefined,
          detectedAtMs,
          detectionSource: "dom-fallback",
        });
        if (builtEvent) {
          events.push(builtEvent);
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
