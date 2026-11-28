import { z } from "zod";
import {
  ALL_WEEKDAYS,
  HH_MM_TIME_REGEX,
  type TierScheduleMode,
  type TierScheduleStatus,
} from "./monitoring-schedule.js";

export const SELLER_REGION_IDS = [
  "seller.shopee.co.id",
  "seller.shopee.com.my",
  "seller.shopee.sg",
  "seller.shopee.co.th",
  "seller.shopee.vn",
  "seller.shopee.ph",
  "seller.shopee.tw",
  "seller.shopee.com.br",
] as const;

export const SellerRegionIdSchema = z.enum(SELLER_REGION_IDS);
export type SellerRegionId = z.infer<typeof SellerRegionIdSchema>;

export const DEFAULT_SELLER_REGION_ID: SellerRegionId = "seller.shopee.co.id";
export const TELEGRAM_API_ORIGIN_PATTERN = "https://api.telegram.org/*" as const;
export const WHATSAPP_OPTIONAL_HOST_PERMISSIONS = [
  "https://*/*",
  "http://localhost/*",
  "http://127.0.0.1/*",
] as const;
export {
  BRIDGE_PROTOCOL_SOURCE,
  BRIDGE_PROTOCOL_VERSION,
} from "./bridge-protocol.js";

export const SellerRegionSchema = z.object({
  id: SellerRegionIdSchema,
  label: z.string().min(1),
  baseUrl: z.string().url(),
  originPattern: z.string().min(1),
  ordersUrl: z.string().url(),
  isDefault: z.boolean(),
});
export type SellerRegion = z.infer<typeof SellerRegionSchema>;

function buildSellerRegion(
  id: SellerRegionId,
  label: string,
  isDefault = false,
): SellerRegion {
  const baseUrl = `https://${id}`;
  return {
    id,
    label,
    baseUrl,
    originPattern: `${baseUrl}/*`,
    ordersUrl: `${baseUrl}/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc`,
    isDefault,
  };
}

export const SELLER_REGIONS: Record<SellerRegionId, SellerRegion> = {
  "seller.shopee.co.id": buildSellerRegion("seller.shopee.co.id", "Indonesia", true),
  "seller.shopee.com.my": buildSellerRegion("seller.shopee.com.my", "Malaysia"),
  "seller.shopee.sg": buildSellerRegion("seller.shopee.sg", "Singapore"),
  "seller.shopee.co.th": buildSellerRegion("seller.shopee.co.th", "Thailand"),
  "seller.shopee.vn": buildSellerRegion("seller.shopee.vn", "Vietnam"),
  "seller.shopee.ph": buildSellerRegion("seller.shopee.ph", "Philippines"),
  "seller.shopee.tw": buildSellerRegion("seller.shopee.tw", "Taiwan"),
  "seller.shopee.com.br": buildSellerRegion("seller.shopee.com.br", "Brazil"),
};

export const OPTIONAL_SELLER_REGION_IDS: readonly SellerRegionId[] = SELLER_REGION_IDS.filter(
  (id) => id !== DEFAULT_SELLER_REGION_ID,
);

export const DetectionSourceSchema = z.enum(["network-intercept", "dom-fallback"]);
export type DetectionSource = z.infer<typeof DetectionSourceSchema>;

export const InstantOrderEventSchema = z.object({
  kind: z.literal("instant-order"),
  regionId: SellerRegionIdSchema,
  orderSn: z.string().min(1),
  shippingService: z.string().min(1),
  pickupSla: z.string().min(1).optional(),
  itemSummary: z.string().min(1).optional(),
  detectedAtMs: z.number().int().nonnegative(),
  detectionSource: DetectionSourceSchema,
});
export type InstantOrderEvent = z.infer<typeof InstantOrderEventSchema>;

export const SameDayOrderEventSchema = z.object({
  kind: z.literal("same-day-order"),
  regionId: SellerRegionIdSchema,
  orderSn: z.string().min(1),
  shippingService: z.string().min(1),
  pickupSla: z.string().min(1).optional(),
  itemSummary: z.string().min(1).optional(),
  detectedAtMs: z.number().int().nonnegative(),
  detectionSource: DetectionSourceSchema,
});
export type SameDayOrderEvent = z.infer<typeof SameDayOrderEventSchema>;

export const MonitoredEventSchema = z.discriminatedUnion("kind", [
  InstantOrderEventSchema,
  SameDayOrderEventSchema,
]);
export type MonitoredEvent = z.infer<typeof MonitoredEventSchema>;

export const CONFIG_BOUNDS = {
  refreshIntervalSeconds: { min: 30, max: 600, default: 60 },
  idleGuardSeconds: { min: 0, max: 300, default: 30 },
  volume: { min: 0, max: 100, default: 80 },
  repeats: { min: 1, max: 5, defaultInstantOrder: 2, defaultSameDayOrder: 1 },
  instantSchedule: {
    enabled: false,
    days: [...ALL_WEEKDAYS],
    startTime: "08:00",
    endTime: "17:00",
  },
  sameDaySchedule: {
    enabled: false,
    days: [...ALL_WEEKDAYS],
    startTime: "13:30",
    endTime: "14:00",
  },
} as const;

export const WeekdaySchema = z.number().int().min(0).max(6);

export const ScheduleDaysSchema = z
  .array(WeekdaySchema)
  .min(1, "Select at least one active weekday")
  .transform((days) => Array.from(new Set(days)).sort((left, right) => left - right));

export const HhMmTimeSchema = z
  .string()
  .regex(HH_MM_TIME_REGEX, "Time must use 24-hour HH:MM format (00:00–23:59)");

export const TELEGRAM_BOT_TOKEN_REGEX = /^\d+:[A-Za-z0-9_-]{10,}$/;
export const TELEGRAM_CHAT_ID_REGEX = /^-?\d+$/;

export const TelegramBotTokenFieldSchema = z
  .string()
  .refine(
    (value) => value === "" || TELEGRAM_BOT_TOKEN_REGEX.test(value),
    "Telegram Bot Token must match '<digits>:<secret>' with no spaces",
  );

export const TelegramChatIdFieldSchema = z
  .string()
  .refine(
    (value) => value === "" || TELEGRAM_CHAT_ID_REGEX.test(value),
    "Telegram Chat ID must be a numeric ID (e.g. '123456789' or '-1001234567890')",
  );

export const WHATSAPP_GROUP_JID_REGEX = /^\d+(?:-\d+)?@g\.us$/;
export const WHATSAPP_PERSONAL_JID_REGEX = /^\d+@s\.whatsapp\.net$/;
export const WHATSAPP_NUMERIC_PHONE_REGEX = /^\+?\d{8,15}$/;

export function isValidWhatsAppTargetPhone(value: string): boolean {
  return (
    WHATSAPP_GROUP_JID_REGEX.test(value) ||
    WHATSAPP_PERSONAL_JID_REGEX.test(value) ||
    WHATSAPP_NUMERIC_PHONE_REGEX.test(value)
  );
}

export function normalizeWhatsAppGatewayUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }

  // Reject ASCII control characters/internal whitespace before URL parsing because WHATWG URL
  // silently strips \t, \r, and \n (which can bypass authority/credential checks).
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    return null;
  }

  if (!/^https?:\/\//i.test(trimmed)) {
    return null;
  }

  // Reject query strings, fragments, and embedded URL authority credentials (even empty e.g. https://:@host)
  if (trimmed.includes("?") || trimmed.includes("#")) {
    return null;
  }
  const authorityMatch = /^https?:\/\/([^/?#\\]*)/i.exec(trimmed);
  if (!authorityMatch?.[1] || authorityMatch[1].includes("@")) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  if (hostname.length === 0 || hostname.includes("*")) {
    return null;
  }
  const isHttps = protocol === "https:";
  const isAllowedLocalHttp =
    protocol === "http:" && (hostname === "localhost" || hostname === "127.0.0.1");
  if (!isHttps && !isAllowedLocalHttp) {
    return null;
  }

  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname === "/send/message" || pathname.endsWith("/send/message")) {
    pathname = pathname.slice(0, -"/send/message".length).replace(/\/+$/, "");
  }

  return `${parsed.origin}${pathname}`;
}

export function extractWhatsAppGatewayOriginPattern(gatewayUrl: string): string | null {
  const normalized = normalizeWhatsAppGatewayUrl(gatewayUrl);
  if (normalized === null) {
    return null;
  }
  const parsed = new URL(normalized);
  return `${parsed.protocol}//${parsed.hostname}/*`;
}

export const WhatsAppGatewayUrlFieldSchema = z
  .string()
  .superRefine((value, ctx) => {
    if (value === "") {
      return;
    }
    if (normalizeWhatsAppGatewayUrl(value) === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "WhatsApp Gateway URL must be https:// (or http://localhost / http://127.0.0.1 for local dev) without embedded credentials",
      });
    }
  })
  .transform((value) => {
    if (value === "") {
      return "";
    }
    return normalizeWhatsAppGatewayUrl(value) ?? value;
  });

export const WhatsAppTargetPhoneFieldSchema = z
  .string()
  .refine(
    (value) => value === "" || isValidWhatsAppTargetPhone(value),
    "WhatsApp target must be a Group JID (e.g. 120363000000000000@g.us), personal JID (e.g. 628123456789@s.whatsapp.net), or numeric phone (8–15 digits) with no spaces",
  );

export const ExtensionConfigShape = {
  monitoringEnabled: z.boolean(),
  instantOrderEnabled: z.boolean(),
  instantScheduleEnabled: z.boolean(),
  instantScheduleDays: ScheduleDaysSchema,
  instantScheduleStartTime: HhMmTimeSchema,
  instantScheduleEndTime: HhMmTimeSchema,
  sameDayEnabled: z.boolean(),
  sameDayScheduleEnabled: z.boolean(),
  sameDayScheduleDays: ScheduleDaysSchema,
  sameDayStartTime: HhMmTimeSchema,
  sameDayEndTime: HhMmTimeSchema,
  enabledRegions: z
    .array(SellerRegionIdSchema)
    .min(1)
    .refine(
      (regions) => regions.includes(DEFAULT_SELLER_REGION_ID),
      "Default Indonesia region (seller.shopee.co.id) must remain enabled",
    ),
  refreshIntervalSeconds: z
    .number()
    .int()
    .min(CONFIG_BOUNDS.refreshIntervalSeconds.min)
    .max(CONFIG_BOUNDS.refreshIntervalSeconds.max),
  idleGuardSeconds: z
    .number()
    .int()
    .min(CONFIG_BOUNDS.idleGuardSeconds.min)
    .max(CONFIG_BOUNDS.idleGuardSeconds.max),
  desktopNotificationsEnabled: z.boolean(),
  audioAlertsEnabled: z.boolean(),
  instantOrderVolume: z
    .number()
    .int()
    .min(CONFIG_BOUNDS.volume.min)
    .max(CONFIG_BOUNDS.volume.max),
  instantOrderRepeats: z
    .number()
    .int()
    .min(CONFIG_BOUNDS.repeats.min)
    .max(CONFIG_BOUNDS.repeats.max),
  sameDayOrderVolume: z
    .number()
    .int()
    .min(CONFIG_BOUNDS.volume.min)
    .max(CONFIG_BOUNDS.volume.max),
  sameDayOrderRepeats: z
    .number()
    .int()
    .min(CONFIG_BOUNDS.repeats.min)
    .max(CONFIG_BOUNDS.repeats.max),
  telegramEnabled: z.boolean(),
  telegramBotToken: TelegramBotTokenFieldSchema,
  telegramChatId: TelegramChatIdFieldSchema,
  whatsappEnabled: z.boolean(),
  whatsappGatewayUrl: WhatsAppGatewayUrlFieldSchema,
  whatsappUsername: z.string(),
  whatsappPassword: z.string(),
  whatsappTargetPhone: WhatsAppTargetPhoneFieldSchema,
} as const;

export const ExtensionConfigSchema = z
  .object(ExtensionConfigShape)
  .superRefine((config, ctx) => {
    if (config.instantScheduleStartTime === config.instantScheduleEndTime) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["instantScheduleEndTime"],
        message: "Instant Order schedule end time must differ from start time",
      });
    }
    if (config.sameDayStartTime === config.sameDayEndTime) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sameDayEndTime"],
        message: "Same Day Order schedule end time must differ from start time",
      });
    }
    if (config.telegramEnabled && config.telegramBotToken === "") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["telegramBotToken"],
        message: "Telegram Bot Token is required when Telegram alerts are enabled",
      });
    }
    if (config.telegramEnabled && config.telegramChatId === "") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["telegramChatId"],
        message: "Telegram Chat ID is required when Telegram alerts are enabled",
      });
    }
    if (config.whatsappUsername !== "" && config.whatsappUsername.trim() === "") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["whatsappUsername"],
        message: "WhatsApp Username must not be blank spaces",
      });
    }
    if (config.whatsappPassword !== "" && config.whatsappPassword.trim() === "") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["whatsappPassword"],
        message: "WhatsApp Password must not be blank spaces",
      });
    }
    if (config.whatsappUsername.trim() !== "" && config.whatsappPassword.trim() === "") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["whatsappPassword"],
        message: "WhatsApp Password is required when Username is provided",
      });
    }
    if (config.whatsappUsername.trim() === "" && config.whatsappPassword.trim() !== "") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["whatsappUsername"],
        message: "WhatsApp Username is required when Password is provided",
      });
    }
    if (config.whatsappEnabled && config.whatsappGatewayUrl === "") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["whatsappGatewayUrl"],
        message: "WhatsApp Gateway URL is required when WhatsApp alerts are enabled",
      });
    }
    if (config.whatsappEnabled && config.whatsappTargetPhone === "") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["whatsappTargetPhone"],
        message: "WhatsApp target Group JID or phone number is required when WhatsApp alerts are enabled",
      });
    }
  });

export type ExtensionConfig = z.infer<typeof ExtensionConfigSchema>;

export function hasValidWhatsAppSettings(config: ExtensionConfig): boolean {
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

export const DEFAULT_EXTENSION_CONFIG: ExtensionConfig = {
  monitoringEnabled: true,
  instantOrderEnabled: true,
  instantScheduleEnabled: CONFIG_BOUNDS.instantSchedule.enabled,
  instantScheduleDays: [...CONFIG_BOUNDS.instantSchedule.days],
  instantScheduleStartTime: CONFIG_BOUNDS.instantSchedule.startTime,
  instantScheduleEndTime: CONFIG_BOUNDS.instantSchedule.endTime,
  sameDayEnabled: true,
  sameDayScheduleEnabled: CONFIG_BOUNDS.sameDaySchedule.enabled,
  sameDayScheduleDays: [...CONFIG_BOUNDS.sameDaySchedule.days],
  sameDayStartTime: CONFIG_BOUNDS.sameDaySchedule.startTime,
  sameDayEndTime: CONFIG_BOUNDS.sameDaySchedule.endTime,
  enabledRegions: [DEFAULT_SELLER_REGION_ID],
  refreshIntervalSeconds: CONFIG_BOUNDS.refreshIntervalSeconds.default,
  idleGuardSeconds: CONFIG_BOUNDS.idleGuardSeconds.default,
  desktopNotificationsEnabled: true,
  audioAlertsEnabled: true,
  instantOrderVolume: CONFIG_BOUNDS.volume.default,
  instantOrderRepeats: CONFIG_BOUNDS.repeats.defaultInstantOrder,
  sameDayOrderVolume: CONFIG_BOUNDS.volume.default,
  sameDayOrderRepeats: CONFIG_BOUNDS.repeats.defaultSameDayOrder,
  telegramEnabled: false,
  telegramBotToken: "",
  telegramChatId: "",
  whatsappEnabled: false,
  whatsappGatewayUrl: "",
  whatsappUsername: "",
  whatsappPassword: "",
  whatsappTargetPhone: "",
};

export const DiagnosticLogLevelSchema = z.enum(["info", "warn", "error"]);
export type DiagnosticLogLevel = z.infer<typeof DiagnosticLogLevelSchema>;

export const DiagnosticLogCategorySchema = z.enum([
  "config",
  "permissions",
  "parser",
  "dedup",
  "session",
  "telegram",
  "whatsapp",
  "audio",
  "tabs",
  "system",
]);
export type DiagnosticLogCategory = z.infer<typeof DiagnosticLogCategorySchema>;

export const DiagnosticLogEntrySchema = z.object({
  id: z.string().min(1),
  timestampMs: z.number().int().nonnegative(),
  level: DiagnosticLogLevelSchema,
  category: DiagnosticLogCategorySchema,
  message: z.string().min(1),
});
export type DiagnosticLogEntry = z.infer<typeof DiagnosticLogEntrySchema>;

export const DIAGNOSTIC_LOG_MAX_ENTRIES = 20;

export const ShopeeSessionStateSchema = z.enum(["unknown", "authenticated", "expired"]);
export type ShopeeSessionState = z.infer<typeof ShopeeSessionStateSchema>;

export const TelegramDeliveryHealthSchema = z.object({
  status: z.enum(["unconfigured", "idle", "healthy", "retrying", "error"]),
  lastAttemptAtMs: z.number().int().nonnegative().nullable(),
  lastSuccessAtMs: z.number().int().nonnegative().nullable(),
  lastErrorMessage: z.string().nullable(),
});
export type TelegramDeliveryHealth = z.infer<typeof TelegramDeliveryHealthSchema>;

export const WhatsAppDeliveryHealthSchema = z.object({
  status: z.enum(["unconfigured", "idle", "healthy", "retrying", "error"]),
  lastAttemptAtMs: z.number().int().nonnegative().nullable(),
  lastSuccessAtMs: z.number().int().nonnegative().nullable(),
  lastErrorMessage: z.string().nullable(),
});
export type WhatsAppDeliveryHealth = z.infer<typeof WhatsAppDeliveryHealthSchema>;

export function createDefaultWhatsAppHealth(): WhatsAppDeliveryHealth {
  return {
    status: "unconfigured",
    lastAttemptAtMs: null,
    lastSuccessAtMs: null,
    lastErrorMessage: null,
  };
}

export const TierScheduleModeSchema = z.enum([
  "disabled",
  "always-on",
  "in-window",
  "outside-window",
]);

export const TierScheduleStatusSchema = z.object({
  enabled: z.boolean(),
  active: z.boolean(),
  mode: TierScheduleModeSchema,
  startTime: HhMmTimeSchema,
  endTime: HhMmTimeSchema,
  nextBoundaryMs: z.number().int().nonnegative().nullable(),
});

export type { TierScheduleMode, TierScheduleStatus };

export const TierSchedulesSchema = z.object({
  instant: TierScheduleStatusSchema,
  sameDay: TierScheduleStatusSchema,
});
export type TierSchedules = z.infer<typeof TierSchedulesSchema>;

export function createDefaultTierSchedules(): TierSchedules {
  return {
    instant: {
      enabled: true,
      active: true,
      mode: "always-on",
      startTime: CONFIG_BOUNDS.instantSchedule.startTime,
      endTime: CONFIG_BOUNDS.instantSchedule.endTime,
      nextBoundaryMs: null,
    },
    sameDay: {
      enabled: true,
      active: true,
      mode: "always-on",
      startTime: CONFIG_BOUNDS.sameDaySchedule.startTime,
      endTime: CONFIG_BOUNDS.sameDaySchedule.endTime,
      nextBoundaryMs: null,
    },
  };
}

export const HealthStatusSchema = z.object({
  monitoringEnabled: z.boolean(),
  ordersTabOpen: z.boolean(),
  sessionState: ShopeeSessionStateSchema,
  lastCheckAtMs: z.number().int().nonnegative().nullable(),
  lastRefreshDeferredByIdleGuard: z.boolean(),
  telegram: TelegramDeliveryHealthSchema,
  whatsapp: WhatsAppDeliveryHealthSchema.default(createDefaultWhatsAppHealth),
  tierSchedules: TierSchedulesSchema.default(createDefaultTierSchedules),
});
export type HealthStatusResolved = z.infer<typeof HealthStatusSchema>;
// Keep `whatsapp` optional on the structural TypeScript input type so existing
// pre-WhatsApp callers and test fixtures remain backward compatible without edits,
// while HealthStatusSchema.parse(...) always populates `whatsapp` at runtime.
export type HealthStatus = Omit<HealthStatusResolved, "whatsapp"> & {
  whatsapp?: WhatsAppDeliveryHealth;
};

export const DEFAULT_HEALTH_STATUS: HealthStatusResolved = {
  monitoringEnabled: true,
  ordersTabOpen: false,
  sessionState: "unknown",
  lastCheckAtMs: null,
  lastRefreshDeferredByIdleGuard: false,
  telegram: {
    status: "unconfigured",
    lastAttemptAtMs: null,
    lastSuccessAtMs: null,
    lastErrorMessage: null,
  },
  whatsapp: createDefaultWhatsAppHealth(),
  tierSchedules: createDefaultTierSchedules(),
};

export const STORAGE_KEYS = {
  config: "extensionConfig",
  diagnosticLog: "diagnosticLog",
  dedupState: "dedupState",
  healthStatus: "healthStatus",
  pendingTelegramJobs: "pendingTelegramJobs",
  pendingWhatsAppJobs: "pendingWhatsAppJobs",
} as const;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createDefaultHealthStatus(monitoringEnabled = true): HealthStatusResolved {
  return {
    ...DEFAULT_HEALTH_STATUS,
    monitoringEnabled,
    telegram: { ...DEFAULT_HEALTH_STATUS.telegram },
    whatsapp: createDefaultWhatsAppHealth(),
    tierSchedules: createDefaultTierSchedules(),
  };
}

export type SellerTabKind = "orders" | "other";

export function classifySellerCenterTabUrl(
  urlString: string,
  enabledRegions: readonly SellerRegionId[],
): { regionId: SellerRegionId; kind: SellerTabKind } | null {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") {
    return null;
  }

  const matchedRegion = enabledRegions.find(
    (regionId) => parsed.hostname.toLowerCase() === regionId,
  );
  if (!matchedRegion) {
    return null;
  }

  const pathname = parsed.pathname.toLowerCase();
  if (pathname.startsWith("/account/signin")) {
    return { regionId: matchedRegion, kind: "other" };
  }
  if (pathname === "/portal/sale/order" || pathname === "/portal/sale/order/") {
    const typeParam = parsed.searchParams.get("type")?.toLowerCase();
    if (!typeParam || typeParam === "toship" || typeParam === "all") {
      return { regionId: matchedRegion, kind: "orders" };
    }
    return { regionId: matchedRegion, kind: "other" };
  }

  return { regionId: matchedRegion, kind: "other" };
}

export const TestTelegramResponseSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  result: z
    .object({
      outcome: z.string(),
      reason: z.string().optional(),
      diagnosticMessage: z.string().optional(),
      classification: z
        .object({
          diagnosticMessage: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
});
export type TestTelegramResponse = z.infer<typeof TestTelegramResponseSchema>;

export const TestWhatsAppResponseSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  result: z
    .object({
      outcome: z.string(),
      reason: z.string().optional(),
      diagnosticMessage: z.string().optional(),
      classification: z
        .object({
          diagnosticMessage: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
});
export type TestWhatsAppResponse = z.infer<typeof TestWhatsAppResponseSchema>;

export const LABELED_PII_PATTERN =
  /\b(?:telp|telepon|no\.?\s*hp|hp|phone|whatsapp|alamat|address)\s*[:=]\s*[^|\n;]+/gi;
export const LABELED_BUYER_PATTERN =
  /\b(?:buyer(?:[\s_-]*name)?|pembeli|nama(?:[\s_-]*pembeli)?|customer|recipient|penerima)\s*[:=]\s*[^|\n;]+/gi;
export const EMAIL_PII_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
export const LOCAL_ID_PHONE_PATTERN = /(?:\+?62|0)[\s-]?8\d{2}[\s-]?\d{3,4}[\s-]?\d{3,6}/g;
export const INTL_PHONE_PATTERN = /\+\d{1,3}[\s.-]?(?:\(\d{1,4}\)[\s.-]?)?\d[\d\s().-]{5,14}\d/g;
export const BROAD_PHONE_PATTERN = /(?:\+|0\d|62\d)[\d\s().-]{6,16}\d/g;
export const ADDRESS_PII_PATTERN =
  /\b(?:Jl\.?|Jalan|Gg\.?|Gang|Komp\.?|Komplek|Perum\.?|Perumahan|Kav\.?|Blok|Apartemen|RT\s*\d+\s*\/?\s*RW\s*\d+|Kec\.?|Kecamatan|Kel\.?|Kelurahan|Kab\.?|Kota|Kode\s*Pos)\b[^\n;|]*/gi;
export const ENGLISH_STREET_PATTERN =
  /\b\d{1,5}\s+[A-Za-z0-9.\s]+?\b(?:street|st\.?|avenue|ave\.?|road|rd\.?|boulevard|blvd\.?|drive|dr\.?|lane|ln\.?)\b[^\n;|]*/gi;

export interface ScrubPiiOptions {
  replacement?: string;
  includeBuyerAndEmail?: boolean;
  broadPhone?: boolean;
}

export function scrubPiiText(
  value: string,
  options: ScrubPiiOptions = {},
): string {
  const replacement = options.replacement ?? "[REDACTED]";
  let text = value.replace(/[\r\n\t]+/g, " ");

  if (options.includeBuyerAndEmail) {
    text = text.replace(LABELED_BUYER_PATTERN, replacement);
  }
  text = text.replace(LABELED_PII_PATTERN, replacement);
  if (options.includeBuyerAndEmail) {
    text = text.replace(EMAIL_PII_PATTERN, replacement);
  }
  if (options.broadPhone) {
    text = text.replace(BROAD_PHONE_PATTERN, replacement);
  } else {
    text = text
      .replace(LOCAL_ID_PHONE_PATTERN, replacement)
      .replace(INTL_PHONE_PATTERN, replacement);
  }
  text = text
    .replace(ADDRESS_PII_PATTERN, replacement)
    .replace(ENGLISH_STREET_PATTERN, replacement)
    .replace(/\s{2,}/g, " ")
    .trim();

  return text;
}

export function redactBotToken(input: string, botToken?: string): string {
  let sanitized = input;
  if (botToken && botToken.trim().length >= 4) {
    sanitized = sanitized.split(botToken).join("[REDACTED]");
  }
  sanitized = sanitized.replace(/\/bot\d+:[A-Za-z0-9_-]+/g, "/bot[REDACTED]");
  sanitized = sanitized.replace(/\b\d+:[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]");
  return sanitized;
}

export interface WhatsAppSecretRedactionInput {
  username?: string;
  password?: string;
}

export interface RedactionSecrets {
  botToken?: string;
  whatsappSecrets?: WhatsAppSecretRedactionInput;
}

export function encodeUtf8Base64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function addLiteralSecretToken(
  tokens: Set<string>,
  value: string | undefined,
  minLength: number,
): void {
  if (!value || value.length < minLength || value.trim().length === 0) {
    return;
  }
  tokens.add(value);
}

export function collectWhatsAppSecretTokens(
  secrets?: WhatsAppSecretRedactionInput,
  tokens: Set<string> = new Set<string>(),
): Set<string> {
  const username = secrets?.username ?? "";
  const password = secrets?.password ?? "";

  if (username.length > 0 && password.length > 0) {
    const rawPair = `${username}:${password}`;
    addLiteralSecretToken(tokens, rawPair, 1);
    addLiteralSecretToken(
      tokens,
      `${encodeURIComponent(username)}:${encodeURIComponent(password)}`,
      1,
    );
    addLiteralSecretToken(tokens, encodeUtf8Base64(rawPair), 4);
  }

  if (password.trim().length >= 4) {
    addLiteralSecretToken(tokens, password, 4);
    addLiteralSecretToken(tokens, encodeURIComponent(password), 4);
  }

  return tokens;
}

export function redactWhatsAppSecrets(
  input: string,
  secrets?: WhatsAppSecretRedactionInput,
): string {
  let sanitized = input;

  // Redact Authorization headers (Basic / Bearer, plain or JSON-quoted) before individual substrings
  sanitized = sanitized.replace(
    /\b(Authorization["']?\s*:\s*["']?)(?:Basic|Bearer)\s+[^\s"']+/gi,
    "$1[REDACTED]",
  );

  sanitized = sanitized.replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/?#]+@)/gi, "$1[REDACTED]@");

  const tokens = collectWhatsAppSecretTokens(secrets);
  const orderedTokens = Array.from(tokens).sort((left, right) => right.length - left.length);
  for (const token of orderedTokens) {
    sanitized = sanitized.split(token).join("[REDACTED]");
  }

  return sanitized;
}
