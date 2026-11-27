import { z } from "zod";
import {
  DEFAULT_SELLER_REGION_ID,
  IncomingChatEventSchema,
  InstantOrderEventSchema,
  SellerRegionIdSchema,
  type IncomingChatEvent,
  type InstantOrderEvent,
  type MonitoredEvent,
  type SellerRegionId,
} from "./contracts.js";

export interface ParseDiagnostic {
  level: "info" | "warn" | "error";
  code: string;
  message: string;
}

export interface ChatUnreadState {
  unreadCount: number | null;
  lastMessageId?: string | null;
}

export function createChatUnreadState(
  initialUnreadCount: number | null = null,
  initialLastMessageId: string | null = null,
): ChatUnreadState {
  return {
    unreadCount: initialUnreadCount,
    lastMessageId: initialLastMessageId,
  };
}

export interface ParsePayloadResult {
  events: MonitoredEvent[];
  diagnostics: ParseDiagnostic[];
  sessionExpired: boolean;
  sessionAuthenticated?: boolean;
  trackedUnreadCount?: number | null;
}

export interface ParserOptions {
  nowMs?: () => number;
  previousUnreadCount?: number | null;
  chatUnreadState?: ChatUnreadState;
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

const EXCLUDED_CHAT_CATEGORIES = new Set([
  "system",
  "system_notification",
  "system_message",
  "sys",
  "platform_announcement",
  "announcement",
  "platform",
  "promotion",
  "promotions",
  "promo",
  "marketing",
  "campaign",
  "shopee_official",
  "official",
  "shopee_system",
  "shopee_admin",
  "admin",
  "bot",
  "chatbot",
]);

const EXCLUDED_CHAT_SENDERS = new Set([
  ...EXCLUDED_CHAT_CATEGORIES,
  "seller",
  "shop",
  "merchant",
  "self",
  "me",
  "store",
  "auto_reply",
  "autoreply",
]);

const QUALIFIED_CHAT_SENDERS = new Set(["buyer", "customer", "user", "shopper"]);

const NonNegativeIntSchema = z.number().int().nonnegative();
const IdLikeSchema = z.union([z.string(), z.number().int().nonnegative()]);

const RawChatNestedUserSchema = z.object({
  name: z.string().optional(),
  username: z.string().optional(),
  user_name: z.string().optional(),
  nickname: z.string().optional(),
  buyer_name: z.string().optional(),
  buyerName: z.string().optional(),
  role: z.string().optional(),
  sender_type: z.string().optional(),
  senderType: z.string().optional(),
  type: z.string().optional(),
});

const RawChatNestedMessageSchema = z.object({
  id: IdLikeSchema.optional(),
  message_id: IdLikeSchema.optional(),
  messageId: IdLikeSchema.optional(),
  msg_id: IdLikeSchema.optional(),
  msgId: IdLikeSchema.optional(),
  sender_type: z.string().optional(),
  senderType: z.string().optional(),
  from_type: z.string().optional(),
  fromType: z.string().optional(),
  type: z.string().optional(),
  category: z.string().optional(),
  is_from_buyer: z.boolean().optional(),
  is_seller: z.boolean().optional(),
  from_seller: z.boolean().optional(),
});

const RawChatNestedConversationSchema = z.object({
  id: IdLikeSchema.optional(),
  conversation_id: IdLikeSchema.optional(),
  conversationId: IdLikeSchema.optional(),
  unread_count: NonNegativeIntSchema.optional(),
  unreadCount: NonNegativeIntSchema.optional(),
  buyer_name: z.string().optional(),
  buyerName: z.string().optional(),
});

const RawShopeeChatItemSchema = z.object({
  conversation_id: IdLikeSchema.optional(),
  conversationId: IdLikeSchema.optional(),
  chat_id: IdLikeSchema.optional(),
  chatId: IdLikeSchema.optional(),
  thread_id: IdLikeSchema.optional(),
  threadId: IdLikeSchema.optional(),
  message_id: IdLikeSchema.optional(),
  messageId: IdLikeSchema.optional(),
  msg_id: IdLikeSchema.optional(),
  msgId: IdLikeSchema.optional(),
  sender_type: z.string().optional(),
  senderType: z.string().optional(),
  from_type: z.string().optional(),
  fromType: z.string().optional(),
  sender_role: z.string().optional(),
  senderRole: z.string().optional(),
  author_type: z.string().optional(),
  authorType: z.string().optional(),
  role: z.string().optional(),
  category: z.string().optional(),
  chat_category: z.string().optional(),
  chatCategory: z.string().optional(),
  conversation_category: z.string().optional(),
  conversationCategory: z.string().optional(),
  notification_category: z.string().optional(),
  notificationCategory: z.string().optional(),
  type: z.string().optional(),
  chat_type: z.string().optional(),
  chatType: z.string().optional(),
  conversation_type: z.string().optional(),
  conversationType: z.string().optional(),
  notification_type: z.string().optional(),
  notificationType: z.string().optional(),
  msg_type: z.string().optional(),
  msgType: z.string().optional(),
  message_type: z.string().optional(),
  messageType: z.string().optional(),
  channel_type: z.string().optional(),
  channelType: z.string().optional(),
  biz_type: z.string().optional(),
  bizType: z.string().optional(),
  source_type: z.string().optional(),
  sourceType: z.string().optional(),
  buyer_name: z.string().optional(),
  buyerName: z.string().optional(),
  user_name: z.string().optional(),
  userName: z.string().optional(),
  username: z.string().optional(),
  customer_name: z.string().optional(),
  customerName: z.string().optional(),
  nickname: z.string().optional(),
  sender_name: z.string().optional(),
  senderName: z.string().optional(),
  unread_count: NonNegativeIntSchema.optional(),
  unreadCount: NonNegativeIntSchema.optional(),
  unread_cnt: NonNegativeIntSchema.optional(),
  unreadCnt: NonNegativeIntSchema.optional(),
  buyer_unread_count: NonNegativeIntSchema.optional(),
  buyerUnreadCount: NonNegativeIntSchema.optional(),
  total_unread_count: NonNegativeIntSchema.optional(),
  totalUnreadCount: NonNegativeIntSchema.optional(),
  chat_unread_count: NonNegativeIntSchema.optional(),
  chatUnreadCount: NonNegativeIntSchema.optional(),
  badge_count: NonNegativeIntSchema.optional(),
  badgeCount: NonNegativeIntSchema.optional(),
  is_seller: z.boolean().optional(),
  from_seller: z.boolean().optional(),
  is_from_seller: z.boolean().optional(),
  is_self: z.boolean().optional(),
  is_from_buyer: z.boolean().optional(),
  is_system: z.boolean().optional(),
  is_official: z.boolean().optional(),
  is_promotion: z.boolean().optional(),
  is_announcement: z.boolean().optional(),
  from_user: RawChatNestedUserSchema.optional(),
  buyer: RawChatNestedUserSchema.optional(),
  user: RawChatNestedUserSchema.optional(),
  last_message: RawChatNestedMessageSchema.optional(),
  latest_message: RawChatNestedMessageSchema.optional(),
  message: RawChatNestedMessageSchema.optional(),
  conversation: RawChatNestedConversationSchema.optional(),
});

type RawShopeeChatItem = z.infer<typeof RawShopeeChatItemSchema>;

const CHAT_ARRAY_FIELD_NAMES = [
  "conversations",
  "conversation_list",
  "chats",
  "chat_list",
  "messages",
  "message_list",
  "notifications",
  "notification_list",
  "list",
  "items",
] as const;

const CHAT_SIGNAL_KEYS = new Set<string>([
  ...CHAT_ARRAY_FIELD_NAMES,
  "conversation_id",
  "conversationId",
  "chat_id",
  "chatId",
  "thread_id",
  "threadId",
  "message_id",
  "messageId",
  "msg_id",
  "msgId",
  "sender_type",
  "senderType",
  "from_type",
  "fromType",
  "buyer_name",
  "buyerName",
  "unread_count",
  "unreadCount",
  "unread_cnt",
  "unreadCnt",
  "buyer_unread_count",
  "buyerUnreadCount",
  "total_unread_count",
  "totalUnreadCount",
  "chat_unread_count",
  "chatUnreadCount",
  "badge_count",
  "badgeCount",
  "category",
  "chat_category",
  "chatCategory",
  "notification_type",
  "notificationType",
  "last_message",
  "latest_message",
  "conversation",
]);

const CHAT_URL_PATTERN = /\/(webchat|chat|notifications?|im|mini_chat|conversations?)\b/i;
const ORDER_URL_PATTERN = /\/order\b|[?&](type=toship|source=to_process)\b/i;

function normalizeCategoryToken(value: string): string {
  return value.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function extractIdString(
  candidates: ReadonlyArray<string | number | undefined>,
): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    } else if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return String(candidate);
    }
  }
  return undefined;
}

function firstDefinedNumber(
  candidates: ReadonlyArray<number | undefined>,
): number | undefined {
  for (const candidate of candidates) {
    if (candidate !== undefined) {
      return candidate;
    }
  }
  return undefined;
}

function extractChatArrayField(
  payload: Record<string, unknown>,
): { found: boolean; rawArray: unknown; fieldName: string } {
  for (const field of CHAT_ARRAY_FIELD_NAMES) {
    if (field in payload) {
      return { found: true, rawArray: payload[field], fieldName: field };
    }
  }

  const nestedData = payload["data"];
  if (isPlainRecord(nestedData)) {
    for (const field of CHAT_ARRAY_FIELD_NAMES) {
      if (field in nestedData) {
        return { found: true, rawArray: nestedData[field], fieldName: `data.${field}` };
      }
    }
  }

  return { found: false, rawArray: undefined, fieldName: "" };
}

function hasAnyChatSignalKey(record: Record<string, unknown>): boolean {
  for (const key of Object.keys(record)) {
    if (CHAT_SIGNAL_KEYS.has(key)) {
      return true;
    }
  }
  const nestedData = record["data"];
  if (isPlainRecord(nestedData)) {
    for (const key of Object.keys(nestedData)) {
      if (CHAT_SIGNAL_KEYS.has(key)) {
        return true;
      }
    }
  }
  return false;
}

function isExcludedChatItem(item: RawShopeeChatItem): boolean {
  if (
    item.is_seller === true ||
    item.from_seller === true ||
    item.is_from_seller === true ||
    item.is_self === true ||
    item.is_from_buyer === false ||
    item.is_system === true ||
    item.is_official === true ||
    item.is_promotion === true ||
    item.is_announcement === true
  ) {
    return true;
  }

  const nestedMsg = item.last_message ?? item.latest_message ?? item.message;
  if (
    nestedMsg?.is_seller === true ||
    nestedMsg?.from_seller === true ||
    nestedMsg?.is_from_buyer === false
  ) {
    return true;
  }

  const categoryValues = [
    item.category,
    item.chat_category,
    item.chatCategory,
    item.conversation_category,
    item.conversationCategory,
    item.notification_category,
    item.notificationCategory,
    item.type,
    item.chat_type,
    item.chatType,
    item.conversation_type,
    item.conversationType,
    item.notification_type,
    item.notificationType,
    item.msg_type,
    item.msgType,
    item.message_type,
    item.messageType,
    item.channel_type,
    item.channelType,
    item.biz_type,
    item.bizType,
    item.source_type,
    item.sourceType,
    nestedMsg?.category,
    nestedMsg?.type,
  ];

  for (const value of categoryValues) {
    if (value && EXCLUDED_CHAT_CATEGORIES.has(normalizeCategoryToken(value))) {
      return true;
    }
  }

  const senderValues = [
    item.sender_type,
    item.senderType,
    item.from_type,
    item.fromType,
    item.sender_role,
    item.senderRole,
    item.author_type,
    item.authorType,
    item.role,
    item.from_user?.sender_type,
    item.from_user?.senderType,
    item.from_user?.role,
    item.from_user?.type,
    nestedMsg?.sender_type,
    nestedMsg?.senderType,
    nestedMsg?.from_type,
    nestedMsg?.fromType,
  ];

  for (const value of senderValues) {
    if (value && EXCLUDED_CHAT_SENDERS.has(normalizeCategoryToken(value))) {
      return true;
    }
  }

  return false;
}

function isExplicitBuyerSender(item: RawShopeeChatItem): boolean {
  if (item.is_from_buyer === true) {
    return true;
  }
  const nestedMsg = item.last_message ?? item.latest_message ?? item.message;
  if (nestedMsg?.is_from_buyer === true) {
    return true;
  }

  const senderValues = [
    item.sender_type,
    item.senderType,
    item.from_type,
    item.fromType,
    item.sender_role,
    item.senderRole,
    item.author_type,
    item.authorType,
    item.role,
    item.from_user?.sender_type,
    item.from_user?.senderType,
    item.from_user?.role,
    nestedMsg?.sender_type,
    nestedMsg?.senderType,
    nestedMsg?.from_type,
    nestedMsg?.fromType,
  ];

  return senderValues.some(
    (value) => value !== undefined && QUALIFIED_CHAT_SENDERS.has(normalizeCategoryToken(value)),
  );
}

function extractChatFields(item: RawShopeeChatItem): {
  conversationId: string | undefined;
  messageId: string | undefined;
  buyerName: string | undefined;
  unreadCount: number | undefined;
} {
  const nestedMsg = item.last_message ?? item.latest_message ?? item.message;
  const conversationId = extractIdString([
    item.conversation_id,
    item.conversationId,
    item.chat_id,
    item.chatId,
    item.thread_id,
    item.threadId,
    item.conversation?.conversation_id,
    item.conversation?.conversationId,
    item.conversation?.id,
  ]);
  const messageId = extractIdString([
    item.message_id,
    item.messageId,
    item.msg_id,
    item.msgId,
    nestedMsg?.message_id,
    nestedMsg?.messageId,
    nestedMsg?.msg_id,
    nestedMsg?.msgId,
    nestedMsg?.id,
  ]);
  const buyerName = scrubBuyerPii(
    firstNonEmptyString([
      item.buyer_name,
      item.buyerName,
      item.buyer?.buyer_name,
      item.buyer?.buyerName,
      item.buyer?.name,
      item.buyer?.username,
      item.buyer?.nickname,
      item.from_user?.buyer_name,
      item.from_user?.buyerName,
      item.from_user?.name,
      item.from_user?.username,
      item.from_user?.nickname,
      item.user?.buyer_name,
      item.user?.name,
      item.user?.username,
      item.customer_name,
      item.customerName,
      item.user_name,
      item.userName,
      item.username,
      item.nickname,
      item.sender_name,
      item.senderName,
      item.conversation?.buyer_name,
      item.conversation?.buyerName,
    ]),
  );
  const unreadCount = firstDefinedNumber([
    item.unread_count,
    item.unreadCount,
    item.unread_cnt,
    item.unreadCnt,
    item.buyer_unread_count,
    item.buyerUnreadCount,
    item.chat_unread_count,
    item.chatUnreadCount,
    item.total_unread_count,
    item.totalUnreadCount,
    item.badge_count,
    item.badgeCount,
    item.conversation?.unread_count,
    item.conversation?.unreadCount,
  ]);

  return { conversationId, messageId, buyerName, unreadCount };
}

function resolveBaselineOption(options: ParserOptions): number | null {
  if (options.chatUnreadState !== undefined) {
    return options.chatUnreadState.unreadCount;
  }
  return options.previousUnreadCount ?? null;
}

function updateChatUnreadState(
  options: ParserOptions,
  nextUnreadCount: number,
  nextMessageId?: string,
): void {
  if (options.chatUnreadState !== undefined) {
    options.chatUnreadState.unreadCount = nextUnreadCount;
    if (nextMessageId !== undefined) {
      options.chatUnreadState.lastMessageId = nextMessageId;
    }
  }
}

interface ExtractedChatCandidate {
  conversationId: string | undefined;
  messageId: string | undefined;
  buyerName: string | undefined;
  unreadCount: number;
  isNewBuyerMessage: boolean;
}

function extractRawChatCandidate(
  item: RawShopeeChatItem,
  baseline: number | null,
  lastMessageId: string | null | undefined,
): ExtractedChatCandidate | null {
  if (isExcludedChatItem(item)) {
    return null;
  }

  const { conversationId, messageId, buyerName, unreadCount } = extractChatFields(item);
  const buyerSignal = isExplicitBuyerSender(item);

  if (unreadCount === undefined) {
    if (!conversationId || (!messageId && !buyerSignal)) {
      return null;
    }
    return {
      conversationId,
      messageId,
      buyerName,
      unreadCount: (baseline ?? 0) + 1,
      isNewBuyerMessage: true,
    };
  }

  if (unreadCount === 0 && !conversationId) {
    if (baseline !== null && baseline > 0) {
      return {
        conversationId: undefined,
        messageId,
        buyerName,
        unreadCount: 0,
        isNewBuyerMessage: false,
      };
    }
    return null;
  }

  const isNewBuyerMessage =
    unreadCount > 0 &&
    buyerSignal &&
    messageId !== undefined &&
    lastMessageId !== undefined &&
    lastMessageId !== null &&
    messageId !== lastMessageId;

  return {
    conversationId,
    messageId,
    buyerName,
    unreadCount,
    isNewBuyerMessage,
  };
}

function finalizeChatCandidates(
  candidates: readonly ExtractedChatCandidate[],
  regionId: SellerRegionId,
  detectedAtMs: number,
  diagnostics: ParseDiagnostic[],
  options: ParserOptions,
): ParsePayloadResult {
  const baseline = resolveBaselineOption(options);
  const events: IncomingChatEvent[] = [];

  if (candidates.length === 0) {
    return {
      events,
      diagnostics,
      sessionExpired: false,
      trackedUnreadCount: baseline,
    };
  }

  const totalQualifiedUnread = candidates.reduce((sum, item) => sum + item.unreadCount, 0);

  if (baseline === null) {
    for (const candidate of candidates) {
      if (candidate.unreadCount <= 0) {
        continue;
      }
      const built = IncomingChatEventSchema.safeParse({
        kind: "incoming-chat",
        regionId,
        conversationId: candidate.conversationId,
        messageId: candidate.messageId,
        buyerName: candidate.buyerName,
        unreadCount: candidate.unreadCount,
        unreadDelta: candidate.unreadCount,
        detectedAtMs,
        detectionSource: "network-intercept",
      });
      if (built.success) {
        events.push(built.data);
      } else {
        diagnostics.push({
          level: "warn",
          code: "INVALID_EVENT_OUTPUT",
          message: "Emitted IncomingChatEvent failed schema validation.",
        });
      }
    }
    const [primary] = candidates;
    updateChatUnreadState(options, totalQualifiedUnread, primary?.messageId);
    return {
      events,
      diagnostics,
      sessionExpired: false,
      trackedUnreadCount: totalQualifiedUnread,
    };
  }

  if (totalQualifiedUnread < baseline) {
    const [primary] = candidates;
    updateChatUnreadState(options, totalQualifiedUnread, primary?.messageId);
    return {
      events,
      diagnostics,
      sessionExpired: false,
      trackedUnreadCount: totalQualifiedUnread,
    };
  }

  const unreadDelta =
    totalQualifiedUnread > baseline
      ? totalQualifiedUnread - baseline
      : candidates.some((c) => c.isNewBuyerMessage)
        ? 1
        : 0;

  if (unreadDelta > 0) {
    const primary = candidates.find((c) => c.unreadCount > 0) ?? candidates[0];
    if (primary) {
      const built = IncomingChatEventSchema.safeParse({
        kind: "incoming-chat",
        regionId,
        conversationId: primary.conversationId,
        messageId: primary.messageId,
        buyerName: primary.buyerName,
        unreadCount: totalQualifiedUnread,
        unreadDelta,
        detectedAtMs,
        detectionSource: "network-intercept",
      });
      if (built.success) {
        events.push(built.data);
      } else {
        diagnostics.push({
          level: "warn",
          code: "INVALID_EVENT_OUTPUT",
          message: "Emitted IncomingChatEvent failed schema validation.",
        });
      }
      updateChatUnreadState(options, totalQualifiedUnread, primary.messageId);
    }
  }

  return {
    events,
    diagnostics,
    sessionExpired: false,
    trackedUnreadCount: totalQualifiedUnread,
  };
}

function parseChatFromRecord(
  rawPayload: Record<string, unknown>,
  urls: ReadonlyArray<string | undefined>,
  explicitRegion: unknown,
  detectedAtMs: number,
  diagnostics: ParseDiagnostic[],
  options: ParserOptions,
): ParsePayloadResult {
  const regionId = extractRegionId(explicitRegion, urls);
  const baseline = resolveBaselineOption(options);
  const lastMessageId = options.chatUnreadState?.lastMessageId;

  const rootCheck = RawShopeeChatItemSchema.safeParse(rawPayload);
  if (rootCheck.success && isExcludedChatItem(rootCheck.data)) {
    return {
      events: [],
      diagnostics,
      sessionExpired: false,
      trackedUnreadCount: baseline,
    };
  }

  const chatArrayResult = extractChatArrayField(rawPayload);
  if (chatArrayResult.found) {
    const arrayValidation = z.array(z.unknown()).safeParse(chatArrayResult.rawArray);
    if (!arrayValidation.success) {
      diagnostics.push({
        level: "warn",
        code: "INVALID_CHAT_LIST",
        message: `Field '${chatArrayResult.fieldName}' failed Zod array validation.`,
      });
      return { events: [], diagnostics, sessionExpired: false, trackedUnreadCount: baseline };
    }

    const candidates: ExtractedChatCandidate[] = [];
    for (const [index, rawItem] of arrayValidation.data.entries()) {
      if (!isPlainRecord(rawItem)) {
        diagnostics.push({
          level: "warn",
          code: "INVALID_CHAT_ITEM",
          message: `Chat item at index ${index} was not an object.`,
        });
        continue;
      }

      const parsedItem = RawShopeeChatItemSchema.safeParse(rawItem);
      if (!parsedItem.success) {
        diagnostics.push({
          level: "warn",
          code: "INVALID_CHAT_ITEM",
          message: `Chat item at index ${index} failed Zod validation.`,
        });
        continue;
      }

      const candidate = extractRawChatCandidate(parsedItem.data, baseline, lastMessageId);
      if (candidate !== null) {
        candidates.push(candidate);
      }
    }

    return finalizeChatCandidates(candidates, regionId, detectedAtMs, diagnostics, options);
  }

  const candidateObject = isPlainRecord(rawPayload["data"]) ? rawPayload["data"] : rawPayload;
  if (!hasAnyChatSignalKey(rawPayload) && !hasAnyChatSignalKey(candidateObject)) {
    diagnostics.push({
      level: "warn",
      code: "UNRECOGNIZED_CHAT_SCHEMA",
      message: "No recognizable chat or conversation fields found in intercepted Webchat payload.",
    });
    return { events: [], diagnostics, sessionExpired: false, trackedUnreadCount: baseline };
  }

  const parsedSingle = RawShopeeChatItemSchema.safeParse(candidateObject);
  if (!parsedSingle.success) {
    diagnostics.push({
      level: "warn",
      code: "INVALID_CHAT_PAYLOAD",
      message: "Intercepted chat payload failed Zod validation.",
    });
    return { events: [], diagnostics, sessionExpired: false, trackedUnreadCount: baseline };
  }

  const candidate = extractRawChatCandidate(parsedSingle.data, baseline, lastMessageId);
  return finalizeChatCandidates(
    candidate ? [candidate] : [],
    regionId,
    detectedAtMs,
    diagnostics,
    options,
  );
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

export function parseIncomingChatPayload(
  envelope: unknown,
  options: ParserOptions = {},
): ParsePayloadResult {
  const unwrapped = unwrapInterceptedEnvelope(envelope, options);
  if (unwrapped.kind === "done") {
    return unwrapped.result;
  }

  return withAuthSignal(
    parseChatFromRecord(
      unwrapped.rawPayload,
      unwrapped.urls,
      unwrapped.explicitRegion,
      unwrapped.detectedAtMs,
      unwrapped.diagnostics,
      options,
    ),
    unwrapped.sessionAuthenticated,
  );
}

function shouldRouteInterceptedPayloadToChat(
  rawPayload: Record<string, unknown>,
  urls: ReadonlyArray<string | undefined>,
): boolean {
  const hasExplicitOrderArray =
    "order_list" in rawPayload ||
    "orders" in rawPayload ||
    (isPlainRecord(rawPayload["data"]) &&
      ("order_list" in rawPayload["data"] || "orders" in rawPayload["data"]));

  if (hasExplicitOrderArray) {
    return false;
  }

  const isChatUrl = urls.some((u) => typeof u === "string" && CHAT_URL_PATTERN.test(u));
  if (isChatUrl) {
    return true;
  }

  const isOrderUrl = urls.some((u) => typeof u === "string" && ORDER_URL_PATTERN.test(u));
  const nestedData = isPlainRecord(rawPayload["data"]) ? rawPayload["data"] : undefined;

  const hasSpecificChatArray = CHAT_ARRAY_FIELD_NAMES.some(
    (field) =>
      field !== "list" &&
      field !== "items" &&
      (field in rawPayload || (nestedData !== undefined && field in nestedData)),
  );
  if (hasSpecificChatArray) {
    return true;
  }

  const listCandidate =
    rawPayload["list"] ??
    rawPayload["items"] ??
    nestedData?.["list"] ??
    nestedData?.["items"];

  if (Array.isArray(listCandidate) && listCandidate.length > 0) {
    const first = listCandidate[0];
    if (isPlainRecord(first) && hasAnyChatSignalKey(first)) {
      return true;
    }
    return false;
  }

  if (!isOrderUrl && hasAnyChatSignalKey(rawPayload)) {
    return true;
  }

  return false;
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

  if (shouldRouteInterceptedPayloadToChat(rawPayload, urls)) {
    return withAuthSignal(
      parseChatFromRecord(
        rawPayload,
        urls,
        explicitRegion,
        detectedAtMs,
        diagnostics,
        options,
      ),
      sessionAuthenticated,
    );
  }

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

const DomChatFallbackSchema = z.object({
  chatUnreadCount: NonNegativeIntSchema.optional(),
  chat_unread_count: NonNegativeIntSchema.optional(),
  unreadChatCount: NonNegativeIntSchema.optional(),
  unread_chat_count: NonNegativeIntSchema.optional(),
  buyerChatUnreadCount: NonNegativeIntSchema.optional(),
  buyer_chat_unread_count: NonNegativeIntSchema.optional(),
  chatBadgeCount: NonNegativeIntSchema.optional(),
  chat_badge_count: NonNegativeIntSchema.optional(),
  unreadCount: NonNegativeIntSchema.optional(),
  unread_count: NonNegativeIntSchema.optional(),
  previousChatUnreadCount: NonNegativeIntSchema.optional(),
  previous_chat_unread_count: NonNegativeIntSchema.optional(),
  previousUnreadCount: NonNegativeIntSchema.optional(),
  previous_unread_count: NonNegativeIntSchema.optional(),
  prevUnreadCount: NonNegativeIntSchema.optional(),
  prev_unread_count: NonNegativeIntSchema.optional(),
  chatCategory: z.string().optional(),
  category: z.string().optional(),
  chatSenderType: z.string().optional(),
  senderType: z.string().optional(),
  sender_type: z.string().optional(),
  chatBuyerName: z.string().optional(),
  buyerName: z.string().optional(),
  buyer_name: z.string().optional(),
  chatConversationId: IdLikeSchema.optional(),
  conversationId: IdLikeSchema.optional(),
  conversation_id: IdLikeSchema.optional(),
});

const ORDER_SN_LABEL_PATTERN = /No\.?\s*Pesanan\s*:?\s*([A-Z0-9]{8,24})/i;
const ORDER_SN_TOKEN_PATTERN = /\b(\d{6}[A-Z0-9]{6,16})\b/;
const PICKUP_SLA_TEXT_PATTERN = /\b(Atur\s+pickup\s+dalam\s+[^|\n;]+)/i;
const DOM_DISQUALIFIED_ROW_PATTERN =
  /\b(telah\s+diproses|belum\s+bayar|menunggu\s+pembayaran|dibatalkan|selesai|processed|unpaid)\b/i;

function extractDomChatEvents(
  snapshot: Record<string, unknown>,
  regionId: SellerRegionId,
  detectedAtMs: number,
  diagnostics: ParseDiagnostic[],
  options: ParserOptions,
): { events: IncomingChatEvent[]; trackedUnreadCount: number | null; handledChatFields: boolean } {
  const baseline = resolveBaselineOption(options);
  const parsedChat = DomChatFallbackSchema.safeParse(snapshot);
  if (!parsedChat.success) {
    diagnostics.push({
      level: "warn",
      code: "INVALID_DOM_CHAT_SNAPSHOT",
      message: "DOM fallback chat badge observation failed Zod validation.",
    });
    return { events: [], trackedUnreadCount: baseline, handledChatFields: true };
  }

  const chat = parsedChat.data;
  const unreadCount = firstDefinedNumber([
    chat.chatUnreadCount,
    chat.chat_unread_count,
    chat.unreadChatCount,
    chat.unread_chat_count,
    chat.buyerChatUnreadCount,
    chat.buyer_chat_unread_count,
    chat.chatBadgeCount,
    chat.chat_badge_count,
    chat.unreadCount,
    chat.unread_count,
  ]);

  const snapshotPrevious = firstDefinedNumber([
    chat.previousChatUnreadCount,
    chat.previous_chat_unread_count,
    chat.previousUnreadCount,
    chat.previous_unread_count,
    chat.prevUnreadCount,
    chat.prev_unread_count,
  ]);

  const conversationId = extractIdString([
    chat.chatConversationId,
    chat.conversationId,
    chat.conversation_id,
  ]);
  const buyerName = scrubBuyerPii(
    firstNonEmptyString([chat.chatBuyerName, chat.buyerName, chat.buyer_name]),
  );

  const hasChatFields =
    unreadCount !== undefined ||
    snapshotPrevious !== undefined ||
    conversationId !== undefined ||
    buyerName !== undefined ||
    chat.chatCategory !== undefined ||
    chat.category !== undefined ||
    chat.chatSenderType !== undefined ||
    chat.senderType !== undefined ||
    chat.sender_type !== undefined;

  if (!hasChatFields) {
    return { events: [], trackedUnreadCount: baseline, handledChatFields: false };
  }

  for (const cat of [chat.chatCategory, chat.category]) {
    if (cat && EXCLUDED_CHAT_CATEGORIES.has(normalizeCategoryToken(cat))) {
      return { events: [], trackedUnreadCount: baseline, handledChatFields: true };
    }
  }
  for (const sender of [chat.chatSenderType, chat.senderType, chat.sender_type]) {
    if (sender && EXCLUDED_CHAT_SENDERS.has(normalizeCategoryToken(sender))) {
      return { events: [], trackedUnreadCount: baseline, handledChatFields: true };
    }
  }

  if (unreadCount === undefined) {
    return { events: [], trackedUnreadCount: baseline, handledChatFields: true };
  }

  const effectiveBaseline = baseline ?? snapshotPrevious ?? null;

  if (effectiveBaseline === null) {
    if (unreadCount > 0) {
      const built = IncomingChatEventSchema.safeParse({
        kind: "incoming-chat",
        regionId,
        conversationId,
        buyerName,
        unreadCount,
        unreadDelta: unreadCount,
        detectedAtMs,
        detectionSource: "dom-fallback",
      });
      updateChatUnreadState(options, unreadCount);
      return {
        events: built.success ? [built.data] : [],
        trackedUnreadCount: unreadCount,
        handledChatFields: true,
      };
    }
    updateChatUnreadState(options, 0);
    return { events: [], trackedUnreadCount: 0, handledChatFields: true };
  }

  if (unreadCount <= effectiveBaseline) {
    if (unreadCount < effectiveBaseline) {
      updateChatUnreadState(options, unreadCount);
    }
    return {
      events: [],
      trackedUnreadCount: unreadCount < effectiveBaseline ? unreadCount : effectiveBaseline,
      handledChatFields: true,
    };
  }

  const unreadDelta = unreadCount - effectiveBaseline;
  const built = IncomingChatEventSchema.safeParse({
    kind: "incoming-chat",
    regionId,
    conversationId,
    buyerName,
    unreadCount,
    unreadDelta,
    detectedAtMs,
    detectionSource: "dom-fallback",
  });
  updateChatUnreadState(options, unreadCount);
  return {
    events: built.success ? [built.data] : [],
    trackedUnreadCount: unreadCount,
    handledChatFields: true,
  };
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
  const urls = [data.url, data.pageUrl];

  if (hasInvalidNonShopeeOrigin([data.url], data.pageUrl)) {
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

  const chatOutcome = extractDomChatEvents(
    snapshot,
    regionId,
    detectedAtMs,
    diagnostics,
    options,
  );
  events.push(...chatOutcome.events);

  const rawRows = data.rows ?? data.orders;
  const hasOrderSource = rawRows !== undefined || data.pageText !== undefined;

  if (!hasOrderSource && chatOutcome.handledChatFields) {
    return {
      events,
      diagnostics,
      sessionExpired: false,
      trackedUnreadCount: chatOutcome.trackedUnreadCount,
    };
  }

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
      ...(chatOutcome.handledChatFields
        ? { trackedUnreadCount: chatOutcome.trackedUnreadCount }
        : {}),
    };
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
      return {
        events,
        diagnostics,
        sessionExpired: false,
        ...(chatOutcome.handledChatFields
          ? { trackedUnreadCount: chatOutcome.trackedUnreadCount }
          : {}),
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
    ...(chatOutcome.handledChatFields
      ? { trackedUnreadCount: chatOutcome.trackedUnreadCount }
      : {}),
  };
}
