import { z } from "zod";
import { formatTelegramMessage } from "./alert-policy.js";
import { redactBotToken } from "./contracts.js";

export { formatTelegramMessage };

export const TELEGRAM_API_BASE_URL = "https://api.telegram.org";
export const TELEGRAM_REDACTED_SEND_URL = `${TELEGRAM_API_BASE_URL}/bot[REDACTED]/sendMessage`;
export const TELEGRAM_MAX_ATTEMPTS = 3;
export const TELEGRAM_BASE_BACKOFF_MS = 5_000;
export const TELEGRAM_MAX_BACKOFF_MS = 60_000;
export const TELEGRAM_MAX_MESSAGE_LENGTH = 4_096;
const TELEGRAM_MAX_RETRY_AFTER_SECONDS = 86_400;

const TelegramApiPayloadSchema = z
  .object({
    ok: z.boolean().nullish(),
    error_code: z.number().finite().nullish(),
    description: z.string().nullish(),
    parameters: z
      .object({
        retry_after: z.unknown().optional(),
      })
      .passthrough()
      .nullish(),
    result: z.unknown().optional(),
  })
  .passthrough();

const TelegramSuccessResultSchema = z
  .object({
    message_id: z.number().int().optional(),
  })
  .passthrough();

type TelegramApiPayload = z.infer<typeof TelegramApiPayloadSchema>;

export type TelegramFailureKind =
  | "network-error"
  | "rate-limit"
  | "server-error"
  | "unauthorized"
  | "bad-request"
  | "forbidden"
  | "permanent-error";

export interface TelegramFailureClassification {
  kind: TelegramFailureKind;
  statusCode: number | null;
  retryable: boolean;
  exhausted: boolean;
  retryDelayMs: number | null;
  retryAfterSeconds: number | null;
  diagnosticMessage: string;
}

export interface ClassifyTelegramFailureOptions {
  botToken?: string;
  maxAttempts?: number;
  baseBackoffMs?: number;
  requestUrl?: string;
}

export interface SendTelegramMessageRequest {
  botToken: string;
  chatId: string;
  text: string;
  attempt?: number;
  maxAttempts?: number;
  baseBackoffMs?: number;
  disableWebPagePreview?: boolean;
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type SendTelegramMessageResult =
  | {
      ok: true;
      statusCode: number;
      messageId: number | null;
      redactedUrl: string;
    }
  | {
      ok: false;
      redactedUrl: string;
      classification: TelegramFailureClassification;
    };

export function buildTelegramSendMessageUrl(botToken: string): string {
  return `${TELEGRAM_API_BASE_URL}/bot${botToken}/sendMessage`;
}

export function redactTelegramSecrets(input: string, botToken?: string): string {
  let sanitized = input;
  const trimmedToken = botToken?.trim() ?? "";

  if (botToken && botToken.length >= 4) {
    sanitized = sanitized.split(botToken).join("[REDACTED]");
  }
  if (trimmedToken.length >= 4) {
    const literalCandidates = new Set<string>([
      trimmedToken,
      encodeURIComponent(trimmedToken),
      encodeURI(trimmedToken),
    ]);
    for (const candidate of literalCandidates) {
      if (candidate.length >= 4) {
        sanitized = sanitized.split(candidate).join("[REDACTED]");
      }
    }
  } else if (trimmedToken.length > 0) {
    sanitized = sanitized.split(`/bot${trimmedToken}`).join("/bot[REDACTED]");
    sanitized = sanitized.split(`bot${trimmedToken}`).join("bot[REDACTED]");
  }

  sanitized = redactBotToken(sanitized, trimmedToken || botToken);
  sanitized = sanitized.replace(
    /(https?:\/\/api\.telegram\.org\/bot).+?(?=\/(?:sendMessage|getMe|getUpdates|setWebhook|deleteWebhook)\b)/gi,
    "$1[REDACTED]",
  );
  sanitized = sanitized.replace(
    /(https?:\/\/api\.telegram\.org\/bot)[^\s/?#)"'<>]+/gi,
    "$1[REDACTED]",
  );
  sanitized = sanitized.replace(/\bbot\d+:[^\s/)"'<>]+/gi, "bot[REDACTED]");
  sanitized = sanitized.replace(
    /(?<![\w.])\d{5,}:[A-Za-z0-9_+.?$:-]{10,}(?=$|[\s)"'<>/,;])/g,
    "[REDACTED]",
  );
  return sanitized;
}

export function computeExponentialBackoffMs(
  attempt: number,
  baseBackoffMs: number = TELEGRAM_BASE_BACKOFF_MS,
): number {
  const safeAttempt = Number.isFinite(attempt) && attempt >= 1 ? Math.trunc(attempt) : 1;
  const safeBase =
    Number.isFinite(baseBackoffMs) && baseBackoffMs > 0
      ? baseBackoffMs
      : TELEGRAM_BASE_BACKOFF_MS;
  const rawDelay = safeBase * 2 ** (safeAttempt - 1);
  return Math.min(rawDelay, TELEGRAM_MAX_BACKOFF_MS);
}

function parseTelegramApiPayload(body: unknown): {
  parsed: TelegramApiPayload | null;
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
      const checked = TelegramApiPayloadSchema.safeParse(json);
      return {
        parsed: checked.success ? checked.data : null,
        rawText: trimmed,
      };
    } catch {
      return { parsed: null, rawText: trimmed };
    }
  }
  const checked = TelegramApiPayloadSchema.safeParse(body);
  return {
    parsed: checked.success ? checked.data : null,
    rawText: "",
  };
}

function summarizeNonJsonBody(rawText: string, botToken?: string): string {
  if (rawText.length === 0) {
    return "empty response body";
  }
  if (/<[a-z][\s\S]*>/i.test(rawText)) {
    return "non-JSON HTML gateway response";
  }
  const redacted = redactTelegramSecrets(rawText.replace(/\s+/g, " ").trim(), botToken);
  return redacted.length > 160 ? `${redacted.slice(0, 157)}...` : redacted;
}

function extractDescription(
  parsed: TelegramApiPayload | null,
  rawText: string,
  botToken?: string,
): string {
  if (parsed?.description && parsed.description.trim().length > 0) {
    return redactTelegramSecrets(parsed.description.trim(), botToken);
  }
  return summarizeNonJsonBody(rawText, botToken);
}

function buildPermanentErrorGuidance(
  status: number,
  detail: string,
  endpointRef: string,
): { kind: TelegramFailureKind; message: string } {
  const detailSuffix = detail.length > 0 ? ` (${detail})` : "";

  if (status === 401) {
    return {
      kind: "unauthorized",
      message: `Telegram authorization failed (HTTP 401) at ${endpointRef}: verify your Bot Token in Options.${detailSuffix}`,
    };
  }

  if (status === 400) {
    const lower = detail.toLowerCase();
    const guidance =
      lower.includes("chat not found") || lower.includes("chat_id")
        ? "chat not found — verify your Chat ID and ensure you have sent /start to the bot"
        : "verify your Chat ID and message payload";
    return {
      kind: "bad-request",
      message: `Telegram request rejected (HTTP 400) at ${endpointRef}: ${guidance}.${detailSuffix}`,
    };
  }

  if (status === 403) {
    return {
      kind: "forbidden",
      message: `Telegram access forbidden (HTTP 403) at ${endpointRef}: bot was blocked or has not been started — open your bot in Telegram and send /start.${detailSuffix}`,
    };
  }

  if (status === 404) {
    return {
      kind: "permanent-error",
      message: `Telegram endpoint not found (HTTP 404) at ${endpointRef}: verify your Bot Token format in Options.${detailSuffix}`,
    };
  }

  return {
    kind: "permanent-error",
    message: `Telegram request failed permanently (HTTP ${status}) at ${endpointRef}.${detailSuffix}`,
  };
}

export function classifyTelegramFailure(
  status: number | null,
  body: unknown,
  attempt: number = 1,
  options: ClassifyTelegramFailureOptions = {},
): TelegramFailureClassification {
  const maxAttempts =
    options.maxAttempts !== undefined &&
    Number.isInteger(options.maxAttempts) &&
    options.maxAttempts >= 1
      ? options.maxAttempts
      : TELEGRAM_MAX_ATTEMPTS;
  const safeAttempt =
    Number.isFinite(attempt) && attempt >= 1 ? Math.trunc(attempt) : 1;
  const endpointRef = options.requestUrl
    ? redactTelegramSecrets(options.requestUrl, options.botToken)
    : TELEGRAM_REDACTED_SEND_URL;

  const { parsed, rawText } = parseTelegramApiPayload(body);
  const detail = extractDescription(parsed, rawText, options.botToken);
  const canRetryAttempt = safeAttempt < maxAttempts;

  if (status === null) {
    const retryDelayMs = canRetryAttempt
      ? computeExponentialBackoffMs(safeAttempt, options.baseBackoffMs)
      : null;
    const detailPart = detail.length > 0 ? `: ${detail}` : "";
    return {
      kind: "network-error",
      statusCode: null,
      retryable: canRetryAttempt,
      exhausted: !canRetryAttempt,
      retryDelayMs,
      retryAfterSeconds: null,
      diagnosticMessage: redactTelegramSecrets(
        `Network error contacting Telegram API at ${endpointRef}${detailPart}`,
        options.botToken,
      ),
    };
  }

  if (status === 429) {
    const rawRetryAfter = parsed?.parameters?.retry_after;
    const retryAfterSeconds =
      typeof rawRetryAfter === "number" &&
      Number.isFinite(rawRetryAfter) &&
      rawRetryAfter > 0
        ? Math.min(Math.ceil(rawRetryAfter), TELEGRAM_MAX_RETRY_AFTER_SECONDS)
        : null;
    const backoffMs = computeExponentialBackoffMs(safeAttempt, options.baseBackoffMs);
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
      diagnosticMessage: redactTelegramSecrets(
        `Telegram rate limit (HTTP 429)${retryAfterNote} at ${endpointRef}${detail ? `: ${detail}` : ""}`,
        options.botToken,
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
      diagnosticMessage: redactTelegramSecrets(permanent.message, options.botToken),
    };
  }

  const retryDelayMs = canRetryAttempt
    ? computeExponentialBackoffMs(safeAttempt, options.baseBackoffMs)
    : null;

  return {
    kind: "server-error",
    statusCode: status,
    retryable: canRetryAttempt,
    exhausted: !canRetryAttempt,
    retryDelayMs,
    retryAfterSeconds: null,
    diagnosticMessage: redactTelegramSecrets(
      `Telegram server error (HTTP ${status}) at ${endpointRef}${detail ? `: ${detail}` : ""}`,
      options.botToken,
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

export async function sendTelegramMessage(
  request: SendTelegramMessageRequest,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<SendTelegramMessageResult> {
  const attempt = request.attempt ?? 1;
  const trimmedToken = request.botToken.trim();
  const trimmedChatId = request.chatId.trim();

  if (trimmedToken.length === 0 || trimmedChatId.length === 0) {
    return {
      ok: false,
      redactedUrl: TELEGRAM_REDACTED_SEND_URL,
      classification: classifyTelegramFailure(
        400,
        JSON.stringify({
          ok: false,
          error_code: 400,
          description: "Missing Telegram Bot Token or Chat ID",
        }),
        attempt,
        {
          botToken: request.botToken,
          maxAttempts: request.maxAttempts,
          baseBackoffMs: request.baseBackoffMs,
          requestUrl: TELEGRAM_REDACTED_SEND_URL,
        },
      ),
    };
  }

  const requestUrl = buildTelegramSendMessageUrl(trimmedToken);
  const redactedUrl = redactTelegramSecrets(requestUrl, trimmedToken);

  if (request.text.trim().length === 0) {
    return {
      ok: false,
      redactedUrl,
      classification: classifyTelegramFailure(
        400,
        JSON.stringify({
          ok: false,
          error_code: 400,
          description: "Telegram message text must not be empty",
        }),
        attempt,
        {
          botToken: trimmedToken,
          maxAttempts: request.maxAttempts,
          baseBackoffMs: request.baseBackoffMs,
          requestUrl,
        },
      ),
    };
  }

  const boundedText =
    request.text.length > TELEGRAM_MAX_MESSAGE_LENGTH
      ? `${request.text.slice(0, TELEGRAM_MAX_MESSAGE_LENGTH - 3)}...`
      : request.text;

  let response: Response;
  try {
    response = await fetchImpl(requestUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        chat_id: trimmedChatId,
        text: boundedText,
        disable_web_page_preview: request.disableWebPagePreview ?? true,
      }),
    });
  } catch (error: unknown) {
    const errorDetail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      redactedUrl,
      classification: classifyTelegramFailure(null, errorDetail, attempt, {
        botToken: trimmedToken,
        maxAttempts: request.maxAttempts,
        baseBackoffMs: request.baseBackoffMs,
        requestUrl,
      }),
    };
  }

  const rawBody = await readResponseTextSafely(response);
  const { parsed } = parseTelegramApiPayload(rawBody);

  if (!response.ok || parsed?.ok === false) {
    const effectiveStatus =
      !response.ok
        ? response.status
        : parsed?.error_code && parsed.error_code >= 400
          ? parsed.error_code
          : 502;
    return {
      ok: false,
      redactedUrl,
      classification: classifyTelegramFailure(effectiveStatus, rawBody, attempt, {
        botToken: trimmedToken,
        maxAttempts: request.maxAttempts,
        baseBackoffMs: request.baseBackoffMs,
        requestUrl,
      }),
    };
  }

  const parsedResult = TelegramSuccessResultSchema.safeParse(parsed?.result);
  const messageId =
    parsedResult.success && parsedResult.data.message_id !== undefined
      ? parsedResult.data.message_id
      : null;

  return {
    ok: true,
    statusCode: response.status,
    messageId,
    redactedUrl,
  };
}
