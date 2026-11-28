import { z } from "zod";
import {
  normalizeWhatsAppGatewayUrl,
  redactWhatsAppSecrets,
  type WhatsAppSecretRedactionInput,
} from "./contracts.js";
import type { FetchLike } from "./telegram-client.js";

export { redactWhatsAppSecrets, type WhatsAppSecretRedactionInput };
export type { FetchLike };

export const WHATSAPP_MAX_ATTEMPTS = 3;
export const WHATSAPP_BASE_BACKOFF_MS = 5_000;
export const WHATSAPP_MAX_BACKOFF_MS = 60_000;
export const WHATSAPP_MAX_RETRY_AFTER_SECONDS = 86_400;
export const WHATSAPP_REDACTED_FALLBACK_URL = "https://[REDACTED]/send/message";

const WhatsAppErrorObjectSchema = z
  .object({
    message: z.string().optional(),
    detail: z.string().optional(),
    description: z.string().optional(),
  })
  .passthrough();

const WhatsAppGatewayPayloadSchema = z
  .object({
    code: z.unknown().optional(),
    status: z.unknown().optional(),
    message: z.unknown().optional(),
    error: z.unknown().optional(),
    detail: z.unknown().optional(),
    description: z.unknown().optional(),
    message_id: z.unknown().optional(),
    id: z.unknown().optional(),
    retry_after: z.unknown().optional(),
    retryAfter: z.unknown().optional(),
    parameters: z
      .object({
        retry_after: z.unknown().optional(),
      })
      .passthrough()
      .nullish(),
    results: z.unknown().optional(),
    result: z.unknown().optional(),
  })
  .passthrough();

const WhatsAppSuccessIdObjectSchema = z
  .object({
    message_id: z.unknown().optional(),
    id: z.unknown().optional(),
  })
  .passthrough();

type WhatsAppGatewayPayload = z.infer<typeof WhatsAppGatewayPayloadSchema>;

export type WhatsAppFailureKind =
  | "network-error"
  | "rate-limit"
  | "server-error"
  | "unauthorized"
  | "bad-request"
  | "forbidden"
  | "not-found"
  | "permanent-error";

export interface WhatsAppFailureClassification {
  kind: WhatsAppFailureKind;
  statusCode: number | null;
  retryable: boolean;
  exhausted: boolean;
  retryDelayMs: number | null;
  retryAfterSeconds: number | null;
  diagnosticMessage: string;
}

export interface HeaderMapLike {
  get(name: string): string | null | undefined;
}

export type WhatsAppHeadersInput =
  | Headers
  | HeaderMapLike
  | Record<string, string | undefined>;

export interface ClassifyWhatsAppFailureOptions {
  headers?: WhatsAppHeadersInput | null;
  retryAfterHeader?: string | null;
  nowMs?: number;
  username?: string;
  password?: string;
  secrets?: WhatsAppSecretRedactionInput;
  maxAttempts?: number;
  baseBackoffMs?: number;
  requestUrl?: string;
}

export interface SendWhatsAppMessageRequest {
  gatewayUrl: string;
  phone: string;
  message: string;
  username?: string;
  password?: string;
  attempt?: number;
  maxAttempts?: number;
  baseBackoffMs?: number;
  nowMs?: number;
}

export type SendWhatsAppMessageResult =
  | {
      ok: true;
      statusCode: number;
      messageId: string | null;
      redactedUrl: string;
    }
  | {
      ok: false;
      redactedUrl: string;
      classification: WhatsAppFailureClassification;
    };

function encodeUtf8Base64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function normalizeWhatsAppGatewayEndpoint(rawUrl: string): string | null {
  const normalizedBaseUrl = normalizeWhatsAppGatewayUrl(rawUrl);
  if (normalizedBaseUrl === null) {
    return null;
  }
  return `${normalizedBaseUrl}/send/message`;
}

export function buildBasicAuthHeader(
  username = "",
  password = "",
): string | null {
  if (username.trim().length === 0 || password.trim().length === 0) {
    return null;
  }
  return `Basic ${encodeUtf8Base64(`${username}:${password}`)}`;
}

export function computeWhatsAppExponentialBackoffMs(
  attempt: number,
  baseBackoffMs: number = WHATSAPP_BASE_BACKOFF_MS,
): number {
  const safeAttempt = Number.isFinite(attempt) && attempt >= 1 ? Math.trunc(attempt) : 1;
  const safeBase =
    Number.isFinite(baseBackoffMs) && baseBackoffMs > 0
      ? baseBackoffMs
      : WHATSAPP_BASE_BACKOFF_MS;
  const rawDelay = safeBase * 2 ** (safeAttempt - 1);
  return Math.min(rawDelay, WHATSAPP_MAX_BACKOFF_MS);
}

function isHeaderMapLike(
  value: WhatsAppHeadersInput,
): value is Headers | HeaderMapLike {
  return "get" in value && typeof value.get === "function";
}

function readHeaderCaseInsensitive(
  headers: WhatsAppHeadersInput | null | undefined,
  headerName: string,
): string | null {
  if (!headers) {
    return null;
  }
  if (isHeaderMapLike(headers)) {
    const titleCased = headerName.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
    for (const candidate of [
      headerName,
      headerName.toLowerCase(),
      titleCased,
      headerName.toUpperCase(),
    ]) {
      const value = headers.get(candidate);
      if (typeof value === "string") {
        return value;
      }
    }
    return null;
  }
  const target = headerName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && typeof value === "string") {
      return value;
    }
  }
  return null;
}

function parseWhatsAppGatewayPayload(body: unknown): {
  parsed: WhatsAppGatewayPayload | null;
  rawText: string;
} {
  if (body === null || body === undefined) {
    return { parsed: null, rawText: "" };
  }
  if (body instanceof Error) {
    return { parsed: null, rawText: body.message };
  }
  if (typeof body === "string") {
    const trimmed = body.trim();
    if (trimmed.length === 0) {
      return { parsed: null, rawText: "" };
    }
    try {
      const json: unknown = JSON.parse(trimmed);
      const checked = WhatsAppGatewayPayloadSchema.safeParse(json);
      return {
        parsed: checked.success ? checked.data : null,
        rawText: trimmed,
      };
    } catch {
      return { parsed: null, rawText: trimmed };
    }
  }
  const checked = WhatsAppGatewayPayloadSchema.safeParse(body);
  return {
    parsed: checked.success ? checked.data : null,
    rawText: "",
  };
}

function summarizeNonJsonBody(
  rawText: string,
  secrets: WhatsAppSecretRedactionInput,
): string {
  if (rawText.length === 0) {
    return "empty response body";
  }
  if (/<[a-z][\s\S]*>/i.test(rawText)) {
    return "non-JSON HTML gateway response";
  }
  const redacted = redactWhatsAppSecrets(
    rawText.replace(/\s+/g, " ").trim(),
    secrets,
  );
  return redacted.length > 160 ? `${redacted.slice(0, 157)}...` : redacted;
}

function extractDescription(
  parsed: WhatsAppGatewayPayload | null,
  rawText: string,
  secrets: WhatsAppSecretRedactionInput,
): string {
  const candidates: unknown[] = [
    parsed?.message,
    parsed?.error,
    parsed?.detail,
    parsed?.description,
  ];
  const nestedError = WhatsAppErrorObjectSchema.safeParse(parsed?.error);
  if (nestedError.success) {
    candidates.push(
      nestedError.data.message,
      nestedError.data.detail,
      nestedError.data.description,
    );
  }
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return redactWhatsAppSecrets(candidate.trim(), secrets);
    }
  }
  return summarizeNonJsonBody(rawText, secrets);
}

function parseRetryAfterHeaderSeconds(
  rawHeader: string | null,
  nowMs: number,
): number | null {
  if (rawHeader === null) {
    return null;
  }
  const trimmed = rawHeader.trim();
  if (trimmed.length === 0) {
    return null;
  }

  // Handle integer/decimal seconds separately from Date.parse because Date.parse
  // interprets bare numbers as calendar years/days in some runtimes.
  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return null;
    }
    return Math.min(Math.ceil(numeric), WHATSAPP_MAX_RETRY_AFTER_SECONDS);
  }

  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedDateMs)) {
    return null;
  }
  const deltaMs = parsedDateMs - nowMs;
  if (deltaMs <= 0) {
    return null;
  }
  return Math.min(Math.ceil(deltaMs / 1_000), WHATSAPP_MAX_RETRY_AFTER_SECONDS);
}

function parseRetryAfterSeconds(
  options: ClassifyWhatsAppFailureOptions,
  parsed: WhatsAppGatewayPayload | null,
): number | null {
  const nowMs =
    options.nowMs !== undefined && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const headerValue =
    options.retryAfterHeader ??
    readHeaderCaseInsensitive(options.headers, "retry-after");
  const fromHeader = parseRetryAfterHeaderSeconds(headerValue, nowMs);
  if (fromHeader !== null) {
    return fromHeader;
  }

  const rawHint =
    parsed?.retry_after ?? parsed?.retryAfter ?? parsed?.parameters?.retry_after;
  if (typeof rawHint === "number" && Number.isFinite(rawHint) && rawHint > 0) {
    return Math.min(Math.ceil(rawHint), WHATSAPP_MAX_RETRY_AFTER_SECONDS);
  }
  if (typeof rawHint === "string" && /^\d+(?:\.\d+)?$/.test(rawHint.trim())) {
    const numeric = Number(rawHint.trim());
    if (Number.isFinite(numeric) && numeric > 0) {
      return Math.min(Math.ceil(numeric), WHATSAPP_MAX_RETRY_AFTER_SECONDS);
    }
  }

  return null;
}

function buildPermanentErrorGuidance(
  status: number,
  detail: string,
  endpointRef: string,
): { kind: WhatsAppFailureKind; message: string } {
  const detailSuffix = detail.length > 0 ? ` (${detail})` : "";

  if (status === 401) {
    return {
      kind: "unauthorized",
      message: `WhatsApp Gateway authorization failed (HTTP 401) at ${endpointRef}: verify your WhatsApp Gateway Username and Password in Options.${detailSuffix}`,
    };
  }

  if (status === 400) {
    return {
      kind: "bad-request",
      message: `WhatsApp Gateway request rejected (HTTP 400) at ${endpointRef}: verify your target Group JID or phone number and message payload.${detailSuffix}`,
    };
  }

  if (status === 403) {
    return {
      kind: "forbidden",
      message: `WhatsApp Gateway access forbidden (HTTP 403) at ${endpointRef}: verify your WhatsApp Gateway credentials and permissions in Options.${detailSuffix}`,
    };
  }

  if (status === 404) {
    return {
      kind: "not-found",
      message: `WhatsApp Gateway endpoint not found (HTTP 404) at ${endpointRef}: verify your WhatsApp Gateway URL in Options.${detailSuffix}`,
    };
  }

  return {
    kind: "permanent-error",
    message: `WhatsApp Gateway request failed permanently (HTTP ${status}) at ${endpointRef}.${detailSuffix}`,
  };
}

export function classifyWhatsAppFailure(
  status: number | null,
  body: unknown,
  attempt: number = 1,
  options: ClassifyWhatsAppFailureOptions = {},
): WhatsAppFailureClassification {
  const maxAttempts =
    options.maxAttempts !== undefined &&
    Number.isInteger(options.maxAttempts) &&
    options.maxAttempts >= 1
      ? options.maxAttempts
      : WHATSAPP_MAX_ATTEMPTS;
  const safeAttempt =
    Number.isFinite(attempt) && attempt >= 1 ? Math.trunc(attempt) : 1;
  const secrets: WhatsAppSecretRedactionInput = {
    username: options.secrets?.username ?? options.username,
    password: options.secrets?.password ?? options.password,
  };
  const endpointRef = options.requestUrl
    ? redactWhatsAppSecrets(options.requestUrl, secrets)
    : WHATSAPP_REDACTED_FALLBACK_URL;

  const { parsed, rawText } = parseWhatsAppGatewayPayload(body);
  const detail = extractDescription(parsed, rawText, secrets);
  const canRetryAttempt = safeAttempt < maxAttempts;

  if (status === null || !Number.isFinite(status) || status <= 0) {
    const retryDelayMs = canRetryAttempt
      ? computeWhatsAppExponentialBackoffMs(safeAttempt, options.baseBackoffMs)
      : null;
    const detailPart = detail.length > 0 ? `: ${detail}` : "";
    return {
      kind: "network-error",
      statusCode: null,
      retryable: canRetryAttempt,
      exhausted: !canRetryAttempt,
      retryDelayMs,
      retryAfterSeconds: null,
      diagnosticMessage: redactWhatsAppSecrets(
        `Network error contacting WhatsApp Gateway at ${endpointRef}${detailPart}`,
        secrets,
      ),
    };
  }

  if (status === 429) {
    const retryAfterSeconds = parseRetryAfterSeconds(options, parsed);
    const backoffMs = computeWhatsAppExponentialBackoffMs(
      safeAttempt,
      options.baseBackoffMs,
    );
    const retryDelayMs = canRetryAttempt
      ? retryAfterSeconds !== null
        ? Math.max(backoffMs, retryAfterSeconds * 1_000)
        : backoffMs
      : null;
    const retryAfterNote =
      retryAfterSeconds !== null ? ` (retry_after=${retryAfterSeconds}s)` : "";

    return {
      kind: "rate-limit",
      statusCode: 429,
      retryable: canRetryAttempt,
      exhausted: !canRetryAttempt,
      retryDelayMs,
      retryAfterSeconds,
      diagnosticMessage: redactWhatsAppSecrets(
        `WhatsApp Gateway rate limit (HTTP 429)${retryAfterNote} at ${endpointRef}${detail ? `: ${detail}` : ""}`,
        secrets,
      ),
    };
  }

  if (status < 500) {
    const permanent = buildPermanentErrorGuidance(status, detail, endpointRef);
    return {
      kind: permanent.kind,
      statusCode: status,
      retryable: false,
      exhausted: false,
      retryDelayMs: null,
      retryAfterSeconds: null,
      diagnosticMessage: redactWhatsAppSecrets(permanent.message, secrets),
    };
  }

  const retryDelayMs = canRetryAttempt
    ? computeWhatsAppExponentialBackoffMs(safeAttempt, options.baseBackoffMs)
    : null;

  return {
    kind: "server-error",
    statusCode: status,
    retryable: canRetryAttempt,
    exhausted: !canRetryAttempt,
    retryDelayMs,
    retryAfterSeconds: null,
    diagnosticMessage: redactWhatsAppSecrets(
      `WhatsApp Gateway server error (HTTP ${status}) at ${endpointRef}${detail ? `: ${detail}` : ""}`,
      secrets,
    ),
  };
}

async function readResponseTextSafely(response: Response): Promise<string> {
  try {
    if (typeof response.text === "function") {
      return await response.text();
    }
    if (typeof response.json === "function") {
      const data: unknown = await response.json();
      return JSON.stringify(data);
    }
    return "";
  } catch {
    return "";
  }
}

function normalizeMessageIdValue(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function extractSuccessMessageId(parsed: WhatsAppGatewayPayload | null): string | null {
  if (!parsed) {
    return null;
  }
  for (const container of [parsed.results, parsed.result]) {
    const checked = WhatsAppSuccessIdObjectSchema.safeParse(container);
    if (checked.success) {
      const candidate =
        normalizeMessageIdValue(checked.data.message_id) ??
        normalizeMessageIdValue(checked.data.id);
      if (candidate !== null) {
        return candidate;
      }
    }
  }
  return (
    normalizeMessageIdValue(parsed.message_id) ??
    normalizeMessageIdValue(parsed.id)
  );
}

function buildSafeFallbackRedactedUrl(
  rawUrl: string,
  secrets: WhatsAppSecretRedactionInput,
): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return WHATSAPP_REDACTED_FALLBACK_URL;
  }
  // Strip query/fragment secrets and any userinfo (including spaces/control chars) before redacting
  const withoutQueryOrHash = trimmed.split(/[?#]/, 1)[0] ?? "";
  const strippedUserInfo = withoutQueryOrHash.replace(
    /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*@)/i,
    "$1[REDACTED]@",
  );
  if (
    !/^https?:\/\/\S+$/i.test(strippedUserInfo) ||
    /[\u0000-\u001f\u007f\s]/.test(strippedUserInfo)
  ) {
    return WHATSAPP_REDACTED_FALLBACK_URL;
  }
  return redactWhatsAppSecrets(strippedUserInfo, secrets);
}

function buildLocalValidationFailure(
  errorMessage: string,
  redactedUrl: string,
  attempt: number,
  options: ClassifyWhatsAppFailureOptions,
): SendWhatsAppMessageResult {
  return {
    ok: false,
    redactedUrl,
    classification: classifyWhatsAppFailure(
      400,
      JSON.stringify({ error: errorMessage }),
      attempt,
      options,
    ),
  };
}

export async function sendWhatsAppMessage(
  request: SendWhatsAppMessageRequest,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<SendWhatsAppMessageResult> {
  const attempt = request.attempt ?? 1;
  const username = request.username ?? "";
  const password = request.password ?? "";
  const secrets: WhatsAppSecretRedactionInput = { username, password };
  const endpointUrl = normalizeWhatsAppGatewayEndpoint(request.gatewayUrl);
  const redactedUrl =
    endpointUrl !== null
      ? redactWhatsAppSecrets(endpointUrl, secrets)
      : buildSafeFallbackRedactedUrl(request.gatewayUrl, secrets);

  const baseClassifyOptions: ClassifyWhatsAppFailureOptions = {
    secrets,
    maxAttempts: request.maxAttempts,
    baseBackoffMs: request.baseBackoffMs,
    requestUrl: endpointUrl ?? redactedUrl,
    nowMs: request.nowMs,
  };

  if (endpointUrl === null) {
    return buildLocalValidationFailure(
      "Invalid WhatsApp Gateway URL: must use https:// (or http://localhost / http://127.0.0.1) without embedded credentials",
      redactedUrl,
      attempt,
      baseClassifyOptions,
    );
  }

  const hasUsername = username.trim().length > 0;
  const hasPassword = password.trim().length > 0;
  if (hasUsername !== hasPassword) {
    return buildLocalValidationFailure(
      "WhatsApp Gateway Basic Auth requires both Username and Password, or leave both empty",
      redactedUrl,
      attempt,
      baseClassifyOptions,
    );
  }

  const trimmedPhone = request.phone.trim();
  if (trimmedPhone.length === 0) {
    return buildLocalValidationFailure(
      "Missing target Group JID or phone number",
      redactedUrl,
      attempt,
      baseClassifyOptions,
    );
  }

  if (request.message.trim().length === 0) {
    return buildLocalValidationFailure(
      "WhatsApp message text must not be empty",
      redactedUrl,
      attempt,
      baseClassifyOptions,
    );
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const authHeader = buildBasicAuthHeader(username, password);
  if (authHeader !== null) {
    headers.Authorization = authHeader;
  }

  let response: Response;
  try {
    response = await fetchImpl(endpointUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        phone: trimmedPhone,
        message: request.message,
      }),
    });
  } catch (error: unknown) {
    const errorDetail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      redactedUrl,
      classification: classifyWhatsAppFailure(
        null,
        errorDetail,
        attempt,
        baseClassifyOptions,
      ),
    };
  }

  const rawBody = await readResponseTextSafely(response);
  if (!response.ok) {
    return {
      ok: false,
      redactedUrl,
      classification: classifyWhatsAppFailure(response.status, rawBody, attempt, {
        ...baseClassifyOptions,
        headers: response.headers,
      }),
    };
  }

  const { parsed } = parseWhatsAppGatewayPayload(rawBody);
  return {
    ok: true,
    statusCode: response.status,
    messageId: extractSuccessMessageId(parsed),
    redactedUrl,
  };
}
