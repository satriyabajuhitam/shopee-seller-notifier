import { z } from "zod";
import { createAlarmsAdapter, type AlarmsAdapter } from "../adapters/chrome-alarms.js";
import {
  createChromeLocalStorageAdapter,
  type LocalStorageAdapter,
} from "../adapters/chrome-storage.js";
import type {
  OrderAlertKind,
  TelegramDispatchPlan,
  TelegramMessageBatch,
} from "../core/alert-policy.js";
import { appendDiagnosticLog, loadValidatedConfig } from "../core/config.js";
import {
  createDefaultHealthStatus,
  HealthStatusSchema,
  SELLER_REGIONS,
  SellerRegionIdSchema,
  STORAGE_KEYS,
  TELEGRAM_BOT_TOKEN_REGEX,
  TELEGRAM_CHAT_ID_REGEX,
  type DiagnosticLogLevel,
  type ExtensionConfig,
  type HealthStatus,
  type InstantOrderEvent,
  type SameDayOrderEvent,
  type SellerRegionId,
} from "../core/contracts.js";
import {
  formatTelegramMessage,
  redactTelegramSecrets,
  sendTelegramMessage,
  TELEGRAM_BASE_BACKOFF_MS,
  TELEGRAM_MAX_ATTEMPTS,
  type FetchLike,
  type TelegramFailureClassification,
} from "../core/telegram-client.js";

export const TELEGRAM_RETRY_ALARM_PREFIX = "telegram-retry:";

export const PendingTelegramEventKindSchema = z.enum([
  "instant-order",
  "same-day-order",
  "test",
]);
export type PendingTelegramEventKind = z.infer<
  typeof PendingTelegramEventKindSchema
>;

export const PendingTelegramJobSchema = z.object({
  id: z.string().min(1),
  alarmName: z.string().min(1),
  eventKind: PendingTelegramEventKindSchema,
  regionId: SellerRegionIdSchema.optional(),
  text: z.string().min(1),
  attempt: z.number().int().min(1).max(TELEGRAM_MAX_ATTEMPTS),
  maxAttempts: z.number().int().min(1).max(TELEGRAM_MAX_ATTEMPTS),
  createdAtMs: z.number().int().nonnegative(),
  nextAttemptAtMs: z.number().int().nonnegative(),
  lastErrorMessage: z.string().nullable(),
});
export type PendingTelegramJob = z.infer<typeof PendingTelegramJobSchema>;

export type TelegramDispatchResult =
  | {
      outcome: "sent";
      attempt: number;
      messageId: number | null;
      redactedUrl: string;
    }
  | {
      outcome: "retry-scheduled";
      attempt: number;
      nextAttempt: number;
      jobId: string;
      alarmName: string;
      retryDelayMs: number;
      nextAttemptAtMs: number;
      classification: TelegramFailureClassification;
    }
  | {
      outcome: "failed-permanent";
      attempt: number;
      exhausted: boolean;
      classification: TelegramFailureClassification;
      diagnosticMessage: string;
    }
  | {
      outcome: "skipped";
      reason: "disabled" | "missing-credentials" | "empty-message";
    };

export interface TelegramDispatcherDependencies {
  storage?: LocalStorageAdapter;
  alarms?: AlarmsAdapter;
  fetchImpl?: FetchLike;
  nowMs?: () => number;
  baseBackoffMs?: number;
  maxAttempts?: number;
}

export interface TelegramDispatcher {
  dispatchBatch(batch: TelegramMessageBatch): Promise<TelegramDispatchResult>;
  dispatchPlan(plan: TelegramDispatchPlan): Promise<TelegramDispatchResult>;
  dispatchPlans(
    plans: readonly TelegramDispatchPlan[],
  ): Promise<TelegramDispatchResult[]>;
  sendTestMessage(options?: { text?: string }): Promise<TelegramDispatchResult>;
  handleAlarm(alarmName: string): Promise<TelegramDispatchResult | null>;
  getPendingJobs(): Promise<PendingTelegramJob[]>;
}

function hasUsableTelegramCredentials(config: ExtensionConfig): boolean {
  return (
    TELEGRAM_BOT_TOKEN_REGEX.test(config.telegramBotToken) &&
    TELEGRAM_CHAT_ID_REGEX.test(config.telegramChatId)
  );
}

function isOrderArray(
  batch: TelegramMessageBatch,
): batch is readonly InstantOrderEvent[] | readonly SameDayOrderEvent[] {
  return Array.isArray(batch);
}

function resolveBatchMetadata(batch: TelegramMessageBatch): {
  eventKind: OrderAlertKind;
  regionId: SellerRegionId | undefined;
} {
  if (isOrderArray(batch)) {
    const firstOrder = batch[0];
    return {
      eventKind:
        firstOrder?.kind === "same-day-order"
          ? "same-day-order"
          : "instant-order",
      regionId: firstOrder?.regionId,
    };
  }
  return {
    eventKind: batch.kind,
    regionId: batch.orders[0]?.regionId,
  };
}

function parsePendingJobs(raw: unknown): PendingTelegramJob[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const jobs: PendingTelegramJob[] = [];
  for (const item of raw) {
    const parsed = PendingTelegramJobSchema.safeParse(item);
    if (parsed.success) {
      jobs.push(parsed.data);
    }
  }
  return jobs;
}

export function createTelegramDispatcher(
  deps: TelegramDispatcherDependencies = {},
): TelegramDispatcher {
  const storage = deps.storage ?? createChromeLocalStorageAdapter();
  const alarms = deps.alarms ?? createAlarmsAdapter();
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const baseBackoffMs = deps.baseBackoffMs ?? TELEGRAM_BASE_BACKOFF_MS;
  const maxAttempts =
    deps.maxAttempts !== undefined &&
    Number.isInteger(deps.maxAttempts) &&
    deps.maxAttempts >= 1 &&
    deps.maxAttempts <= TELEGRAM_MAX_ATTEMPTS
      ? deps.maxAttempts
      : TELEGRAM_MAX_ATTEMPTS;

  let idSequence = 0;
  function nextJobId(timestampMs: number): string {
    idSequence += 1;
    return `tg-${timestampMs}-${idSequence}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function nextDiagId(timestampMs: number): string {
    idSequence += 1;
    return `diag-tg-${timestampMs}-${idSequence}-${Math.random().toString(36).slice(2, 8)}`;
  }

  // Prevent concurrent handleAlarm invocations for the same alarm from double-sending the same attempt.
  const activeAlarmNames = new Set<string>();

  // Serialize storage read-modify-write transitions to prevent lost updates across concurrent deliveries/alarms.
  let storageQueue: Promise<void> = Promise.resolve();
  function enqueueStorageMutation<T>(fn: () => Promise<T>): Promise<T> {
    const run = storageQueue.then(fn, fn);
    storageQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function readPendingJobsUnsafe(): Promise<PendingTelegramJob[]> {
    const raw = await storage.get(STORAGE_KEYS.pendingTelegramJobs);
    const jobs = parsePendingJobs(raw);
    if (raw !== undefined && (!Array.isArray(raw) || jobs.length !== raw.length)) {
      await writePendingJobsUnsafe(jobs);
    }
    return jobs;
  }

  async function writePendingJobsUnsafe(jobs: PendingTelegramJob[]): Promise<void> {
    if (jobs.length === 0) {
      await storage.remove(STORAGE_KEYS.pendingTelegramJobs);
      return;
    }
    await storage.set(STORAGE_KEYS.pendingTelegramJobs, jobs);
  }

  async function updateTelegramHealthUnsafe(
    monitoringEnabled: boolean,
    patch: Partial<HealthStatus["telegram"]>,
    botToken?: string,
  ): Promise<void> {
    const raw = await storage.get(STORAGE_KEYS.healthStatus);
    const parsed = HealthStatusSchema.safeParse(raw);
    const current = parsed.success
      ? parsed.data
      : createDefaultHealthStatus(monitoringEnabled);

    const sanitizedError =
      patch.lastErrorMessage !== undefined
        ? patch.lastErrorMessage === null
          ? null
          : redactTelegramSecrets(patch.lastErrorMessage, botToken)
        : current.telegram.lastErrorMessage;

    const updated: HealthStatus = {
      ...current,
      monitoringEnabled,
      telegram: {
        ...current.telegram,
        ...patch,
        lastErrorMessage: sanitizedError,
      },
    };
    await storage.set(STORAGE_KEYS.healthStatus, updated);
  }

  async function recordDiagnosticUnsafe(
    timestampMs: number,
    level: DiagnosticLogLevel,
    message: string,
    botToken?: string,
  ): Promise<void> {
    await appendDiagnosticLog(
      storage,
      {
        id: nextDiagId(timestampMs),
        timestampMs,
        level,
        category: "telegram",
        message: redactTelegramSecrets(message, botToken),
      },
      { botToken },
    );
  }

  async function executeAttempt(params: {
    jobId: string;
    alarmName: string;
    eventKind: PendingTelegramEventKind;
    regionId?: SellerRegionId;
    text: string;
    attempt: number;
    attemptMax: number;
    createdAtMs: number;
    config: ExtensionConfig;
  }): Promise<TelegramDispatchResult> {
    const attemptAtMs = Math.max(0, Math.trunc(nowMs()));
    const result = await sendTelegramMessage(
      {
        botToken: params.config.telegramBotToken,
        chatId: params.config.telegramChatId,
        text: params.text,
        attempt: params.attempt,
        maxAttempts: params.attemptMax,
        baseBackoffMs,
      },
      fetchImpl,
    );

    if (result.ok) {
      await enqueueStorageMutation(async () => {
        const jobs = await readPendingJobsUnsafe();
        const remaining = jobs.filter((job) => job.id !== params.jobId);
        if (remaining.length !== jobs.length) {
          await writePendingJobsUnsafe(remaining);
        }
        await updateTelegramHealthUnsafe(
          params.config.monitoringEnabled,
          {
            status: "healthy",
            lastAttemptAtMs: attemptAtMs,
            lastSuccessAtMs: attemptAtMs,
            lastErrorMessage: null,
          },
          params.config.telegramBotToken,
        );
      });
      await alarms.clear(params.alarmName);
      return {
        outcome: "sent",
        attempt: params.attempt,
        messageId: result.messageId,
        redactedUrl: result.redactedUrl,
      };
    }

    const { classification } = result;
    const botToken = params.config.telegramBotToken;

    if (classification.retryable && classification.retryDelayMs !== null) {
      const nextAttempt = params.attempt + 1;
      const retryDelayMs = classification.retryDelayMs;
      const nextAttemptAtMs = attemptAtMs + retryDelayMs;
      const sanitizedError = redactTelegramSecrets(
        classification.diagnosticMessage,
        botToken,
      );

      const nextJob: PendingTelegramJob = {
        id: params.jobId,
        alarmName: params.alarmName,
        eventKind: params.eventKind,
        regionId: params.regionId,
        text: params.text,
        attempt: nextAttempt,
        maxAttempts: params.attemptMax,
        createdAtMs: params.createdAtMs,
        nextAttemptAtMs,
        lastErrorMessage: sanitizedError,
      };

      await enqueueStorageMutation(async () => {
        const jobs = await readPendingJobsUnsafe();
        const filtered = jobs.filter((job) => job.id !== params.jobId);
        filtered.push(nextJob);
        await writePendingJobsUnsafe(filtered);
        await updateTelegramHealthUnsafe(
          params.config.monitoringEnabled,
          {
            status: "retrying",
            lastAttemptAtMs: attemptAtMs,
            lastErrorMessage: sanitizedError,
          },
          botToken,
        );
        await recordDiagnosticUnsafe(
          attemptAtMs,
          "warn",
          `Telegram delivery attempt ${params.attempt}/${params.attemptMax} failed; retry ${nextAttempt}/${params.attemptMax} scheduled in ${Math.ceil(retryDelayMs / 1000)}s. ${sanitizedError}`,
          botToken,
        );
      });

      try {
        await alarms.scheduleInMs(params.alarmName, retryDelayMs, attemptAtMs);
      } catch (alarmError: unknown) {
        const alarmDetail =
          alarmError instanceof Error ? alarmError.message : String(alarmError);
        const rollbackMessage = redactTelegramSecrets(
          `Failed to schedule Telegram retry alarm (${alarmDetail}). ${sanitizedError}`,
          botToken,
        );
        await enqueueStorageMutation(async () => {
          const jobs = await readPendingJobsUnsafe();
          await writePendingJobsUnsafe(jobs.filter((job) => job.id !== params.jobId));
          await updateTelegramHealthUnsafe(
            params.config.monitoringEnabled,
            {
              status: "error",
              lastAttemptAtMs: attemptAtMs,
              lastErrorMessage: rollbackMessage,
            },
            botToken,
          );
          await recordDiagnosticUnsafe(attemptAtMs, "error", rollbackMessage, botToken);
        });
        return {
          outcome: "failed-permanent",
          attempt: params.attempt,
          exhausted: false,
          classification,
          diagnosticMessage: rollbackMessage,
        };
      }

      return {
        outcome: "retry-scheduled",
        attempt: params.attempt,
        nextAttempt,
        jobId: params.jobId,
        alarmName: params.alarmName,
        retryDelayMs,
        nextAttemptAtMs,
        classification,
      };
    }

    const finalMessage = classification.exhausted
      ? redactTelegramSecrets(
          `Telegram delivery exhausted after ${params.attempt}/${params.attemptMax} attempts: ${classification.diagnosticMessage}`,
          botToken,
        )
      : redactTelegramSecrets(classification.diagnosticMessage, botToken);

    await enqueueStorageMutation(async () => {
      const jobs = await readPendingJobsUnsafe();
      const remaining = jobs.filter((job) => job.id !== params.jobId);
      if (remaining.length !== jobs.length) {
        await writePendingJobsUnsafe(remaining);
      }
      await updateTelegramHealthUnsafe(
        params.config.monitoringEnabled,
        {
          status: "error",
          lastAttemptAtMs: attemptAtMs,
          lastErrorMessage: finalMessage,
        },
        botToken,
      );
      await recordDiagnosticUnsafe(attemptAtMs, "error", finalMessage, botToken);
    });
    await alarms.clear(params.alarmName);

    return {
      outcome: "failed-permanent",
      attempt: params.attempt,
      exhausted: classification.exhausted,
      classification,
      diagnosticMessage: finalMessage,
    };
  }

  async function dispatchTextInternal(input: {
    eventKind: PendingTelegramEventKind;
    regionId?: SellerRegionId;
    text: string;
    requireEnabled: boolean;
    attemptMax: number;
  }): Promise<TelegramDispatchResult> {
    const trimmedText = input.text.trim();
    if (trimmedText.length === 0) {
      return { outcome: "skipped", reason: "empty-message" };
    }

    const config = await loadValidatedConfig(storage, { nowMs });
    if (input.requireEnabled && !config.telegramEnabled) {
      return { outcome: "skipped", reason: "disabled" };
    }

    if (!hasUsableTelegramCredentials(config)) {
      const timestampMs = Math.max(0, Math.trunc(nowMs()));
      await enqueueStorageMutation(async () => {
        await updateTelegramHealthUnsafe(
          config.monitoringEnabled,
          {
            status: "unconfigured",
            lastErrorMessage:
              "Telegram Bot Token or Chat ID is missing or invalid in Options.",
          },
          config.telegramBotToken,
        );
        await recordDiagnosticUnsafe(
          timestampMs,
          "warn",
          "Skipped Telegram delivery because Bot Token or Chat ID is missing or invalid.",
          config.telegramBotToken,
        );
      });
      return { outcome: "skipped", reason: "missing-credentials" };
    }

    const createdAtMs = Math.max(0, Math.trunc(nowMs()));
    const jobId = nextJobId(createdAtMs);
    const alarmName = `${TELEGRAM_RETRY_ALARM_PREFIX}${jobId}`;

    return executeAttempt({
      jobId,
      alarmName,
      eventKind: input.eventKind,
      regionId: input.regionId,
      text: trimmedText,
      attempt: 1,
      attemptMax: input.attemptMax,
      createdAtMs,
      config,
    });
  }

  async function dispatchPlanInternal(
    plan: TelegramDispatchPlan,
  ): Promise<TelegramDispatchResult> {
    return dispatchTextInternal({
      eventKind: plan.eventKind,
      regionId: plan.regionId,
      text: plan.text,
      requireEnabled: true,
      attemptMax: maxAttempts,
    });
  }

  return {
    async dispatchBatch(
      batch: TelegramMessageBatch,
    ): Promise<TelegramDispatchResult> {
      const { eventKind, regionId } = resolveBatchMetadata(batch);
      const regionBaseUrl = regionId ? SELLER_REGIONS[regionId]?.baseUrl : undefined;
      const text = formatTelegramMessage(batch, regionBaseUrl);
      return dispatchTextInternal({
        eventKind,
        regionId,
        text,
        requireEnabled: true,
        attemptMax: maxAttempts,
      });
    },

    dispatchPlan: dispatchPlanInternal,

    async dispatchPlans(
      plans: readonly TelegramDispatchPlan[],
    ): Promise<TelegramDispatchResult[]> {
      const results: TelegramDispatchResult[] = [];
      for (const plan of plans) {
        results.push(await dispatchPlanInternal(plan));
      }
      return results;
    },

    async sendTestMessage(options?: {
      text?: string;
    }): Promise<TelegramDispatchResult> {
      const timestampIso = new Date(Math.max(0, Math.trunc(nowMs()))).toISOString();
      const text =
        options?.text ??
        `✅ Shopee Seller Notifier: Tes koneksi Telegram berhasil (${timestampIso}).`;
      return dispatchTextInternal({
        eventKind: "test",
        text,
        requireEnabled: false,
        attemptMax: 1,
      });
    },

    async handleAlarm(
      alarmName: string,
    ): Promise<TelegramDispatchResult | null> {
      if (!alarmName.startsWith(TELEGRAM_RETRY_ALARM_PREFIX)) {
        return null;
      }
      if (activeAlarmNames.has(alarmName)) {
        return null;
      }

      activeAlarmNames.add(alarmName);
      try {
        const job = await enqueueStorageMutation(async () => {
          const jobs = await readPendingJobsUnsafe();
          return jobs.find((entry) => entry.alarmName === alarmName) ?? null;
        });

        if (!job) {
          await alarms.clear(alarmName);
          return null;
        }

        const config = await loadValidatedConfig(storage, { nowMs });
        if (!config.telegramEnabled) {
          await enqueueStorageMutation(async () => {
            const jobs = await readPendingJobsUnsafe();
            await writePendingJobsUnsafe(jobs.filter((entry) => entry.id !== job.id));
          });
          await alarms.clear(job.alarmName);
          return { outcome: "skipped", reason: "disabled" };
        }

        if (!hasUsableTelegramCredentials(config)) {
          await enqueueStorageMutation(async () => {
            const jobs = await readPendingJobsUnsafe();
            await writePendingJobsUnsafe(jobs.filter((entry) => entry.id !== job.id));
            await updateTelegramHealthUnsafe(
              config.monitoringEnabled,
              {
                status: "unconfigured",
                lastErrorMessage:
                  "Cancelled pending Telegram retry because Bot Token or Chat ID is missing.",
              },
              config.telegramBotToken,
            );
          });
          await alarms.clear(job.alarmName);
          return { outcome: "skipped", reason: "missing-credentials" };
        }

        return executeAttempt({
          jobId: job.id,
          alarmName: job.alarmName,
          eventKind: job.eventKind,
          regionId: job.regionId,
          text: job.text,
          attempt: job.attempt,
          attemptMax: job.maxAttempts,
          createdAtMs: job.createdAtMs,
          config,
        });
      } finally {
        activeAlarmNames.delete(alarmName);
      }
    },

    async getPendingJobs(): Promise<PendingTelegramJob[]> {
      return enqueueStorageMutation(readPendingJobsUnsafe);
    },
  };
}
