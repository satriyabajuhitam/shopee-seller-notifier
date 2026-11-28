import { z } from "zod";
import { createAlarmsAdapter, type AlarmsAdapter } from "../adapters/chrome-alarms.js";
import {
  createWhatsAppGatewayPermissionsAdapter,
  type WhatsAppGatewayPermissionsAdapter,
} from "../adapters/chrome-permissions.js";
import {
  createChromeLocalStorageAdapter,
  type LocalStorageAdapter,
} from "../adapters/chrome-storage.js";
import {
  formatOrderBatchMessage,
  type OrderAlertKind,
  type OrderMessageBatch,
  type WhatsAppDispatchPlan,
} from "../core/alert-policy.js";
import { appendDiagnosticLog, loadValidatedConfig } from "../core/config.js";
import {
  createDefaultHealthStatus,
  HealthStatusSchema,
  isValidWhatsAppTargetPhone,
  normalizeWhatsAppGatewayUrl,
  redactWhatsAppSecrets,
  SELLER_REGIONS,
  SellerRegionIdSchema,
  STORAGE_KEYS,
  type DiagnosticLogLevel,
  type ExtensionConfig,
  type HealthStatus,
  type InstantOrderEvent,
  type SameDayOrderEvent,
  type SellerRegionId,
  type WhatsAppDeliveryHealth,
  type WhatsAppSecretRedactionInput,
} from "../core/contracts.js";
import {
  sendWhatsAppMessage,
  WHATSAPP_BASE_BACKOFF_MS,
  WHATSAPP_MAX_ATTEMPTS,
  type FetchLike,
  type WhatsAppFailureClassification,
} from "../core/whatsapp-client.js";

export const WHATSAPP_RETRY_ALARM_PREFIX = "whatsapp-retry:";

export const PendingWhatsAppEventKindSchema = z.enum([
  "instant-order",
  "same-day-order",
  "test",
]);
export type PendingWhatsAppEventKind = z.infer<
  typeof PendingWhatsAppEventKindSchema
>;

export const PendingWhatsAppJobSchema = z.object({
  id: z.string().min(1),
  alarmName: z.string().min(1),
  eventKind: PendingWhatsAppEventKindSchema,
  regionId: SellerRegionIdSchema.optional(),
  text: z.string().min(1),
  attempt: z.number().int().min(1).max(WHATSAPP_MAX_ATTEMPTS),
  maxAttempts: z.number().int().min(1).max(WHATSAPP_MAX_ATTEMPTS),
  createdAtMs: z.number().int().nonnegative(),
  nextAttemptAtMs: z.number().int().nonnegative(),
  lastErrorMessage: z.string().nullable(),
});
export type PendingWhatsAppJob = z.infer<typeof PendingWhatsAppJobSchema>;

export type WhatsAppDispatchResult =
  | {
      outcome: "sent";
      attempt: number;
      messageId: string | null;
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
      classification: WhatsAppFailureClassification;
    }
  | {
      outcome: "failed-permanent";
      attempt: number;
      exhausted: boolean;
      classification: WhatsAppFailureClassification;
      diagnosticMessage: string;
    }
  | {
      outcome: "skipped";
      reason: "disabled" | "missing-credentials" | "empty-message";
    };

export interface WhatsAppDispatcherDependencies {
  storage?: LocalStorageAdapter;
  alarms?: AlarmsAdapter;
  permissions?: WhatsAppGatewayPermissionsAdapter;
  fetchImpl?: FetchLike;
  nowMs?: () => number;
  baseBackoffMs?: number;
  maxAttempts?: number;
}

export interface WhatsAppDispatcher {
  dispatchBatch(batch: OrderMessageBatch): Promise<WhatsAppDispatchResult>;
  dispatchPlan(plan: WhatsAppDispatchPlan): Promise<WhatsAppDispatchResult>;
  dispatchPlans(
    plans: readonly WhatsAppDispatchPlan[],
  ): Promise<WhatsAppDispatchResult[]>;
  sendTestMessage(options?: { text?: string }): Promise<WhatsAppDispatchResult>;
  handleAlarm(alarmName: string): Promise<WhatsAppDispatchResult | null>;
  getPendingJobs(): Promise<PendingWhatsAppJob[]>;
}

function extractSecrets(config: ExtensionConfig): WhatsAppSecretRedactionInput {
  return {
    username: config.whatsappUsername,
    password: config.whatsappPassword,
  };
}

function hasUsableWhatsAppSettings(config: ExtensionConfig): boolean {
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

function isOrderArray(
  batch: OrderMessageBatch,
): batch is readonly InstantOrderEvent[] | readonly SameDayOrderEvent[] {
  return Array.isArray(batch);
}

function resolveBatchMetadata(batch: OrderMessageBatch): {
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

function parsePendingJobs(raw: unknown): PendingWhatsAppJob[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const jobs: PendingWhatsAppJob[] = [];
  for (const item of raw) {
    const parsed = PendingWhatsAppJobSchema.safeParse(item);
    if (parsed.success) {
      jobs.push(parsed.data);
    }
  }
  return jobs;
}

function buildMissingPermissionResult(
  attempt: number,
  diagnosticMessage: string,
): WhatsAppDispatchResult {
  return {
    outcome: "failed-permanent",
    attempt,
    exhausted: false,
    classification: {
      kind: "forbidden",
      statusCode: null,
      retryable: false,
      exhausted: false,
      retryDelayMs: null,
      retryAfterSeconds: null,
      diagnosticMessage,
    },
    diagnosticMessage,
  };
}

export function createWhatsAppDispatcher(
  deps: WhatsAppDispatcherDependencies = {},
): WhatsAppDispatcher {
  const storage = deps.storage ?? createChromeLocalStorageAdapter();
  const alarms = deps.alarms ?? createAlarmsAdapter();
  const permissions =
    deps.permissions ?? createWhatsAppGatewayPermissionsAdapter();
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const baseBackoffMs = deps.baseBackoffMs ?? WHATSAPP_BASE_BACKOFF_MS;
  const maxAttempts =
    deps.maxAttempts !== undefined &&
    Number.isInteger(deps.maxAttempts) &&
    deps.maxAttempts >= 1 &&
    deps.maxAttempts <= WHATSAPP_MAX_ATTEMPTS
      ? deps.maxAttempts
      : WHATSAPP_MAX_ATTEMPTS;

  let idSequence = 0;
  function nextJobId(timestampMs: number): string {
    idSequence += 1;
    return `wa-${timestampMs}-${idSequence}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function nextDiagId(timestampMs: number): string {
    idSequence += 1;
    return `diag-wa-${timestampMs}-${idSequence}-${Math.random().toString(36).slice(2, 8)}`;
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

  async function readPendingJobsUnsafe(): Promise<PendingWhatsAppJob[]> {
    const raw = await storage.get(STORAGE_KEYS.pendingWhatsAppJobs);
    const jobs = parsePendingJobs(raw);
    if (raw !== undefined && (!Array.isArray(raw) || jobs.length !== raw.length)) {
      await writePendingJobsUnsafe(jobs);
    }
    return jobs;
  }

  async function writePendingJobsUnsafe(jobs: PendingWhatsAppJob[]): Promise<void> {
    if (jobs.length === 0) {
      await storage.remove(STORAGE_KEYS.pendingWhatsAppJobs);
      return;
    }
    await storage.set(STORAGE_KEYS.pendingWhatsAppJobs, jobs);
  }

  async function updateWhatsAppHealthUnsafe(
    monitoringEnabled: boolean,
    patch: Partial<WhatsAppDeliveryHealth>,
    secrets?: WhatsAppSecretRedactionInput,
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
          : redactWhatsAppSecrets(patch.lastErrorMessage, secrets)
        : current.whatsapp.lastErrorMessage;

    const updated: HealthStatus = {
      ...current,
      monitoringEnabled,
      whatsapp: {
        ...current.whatsapp,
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
    secrets?: WhatsAppSecretRedactionInput,
  ): Promise<void> {
    await appendDiagnosticLog(
      storage,
      {
        id: nextDiagId(timestampMs),
        timestampMs,
        level,
        category: "whatsapp",
        message: redactWhatsAppSecrets(message, secrets),
      },
      undefined,
      secrets,
    );
  }

  async function verifyGatewayPermission(
    config: ExtensionConfig,
  ): Promise<{ granted: true } | { granted: false; diagnosticMessage: string }> {
    const secrets = extractSecrets(config);
    const originPattern = permissions.extractWhatsAppGatewayOriginPattern(
      config.whatsappGatewayUrl,
    );
    if (originPattern === null) {
      return {
        granted: false,
        diagnosticMessage: redactWhatsAppSecrets(
          "WhatsApp Gateway URL is invalid or missing a valid origin. Open Options and re-save or re-authorize the WhatsApp Gateway origin.",
          secrets,
        ),
      };
    }

    let hasPermission = false;
    try {
      hasPermission = await permissions.hasWhatsAppGatewayOrigin(
        config.whatsappGatewayUrl,
      );
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        granted: false,
        diagnosticMessage: redactWhatsAppSecrets(
          `Unable to verify host permission for WhatsApp Gateway origin (${originPattern}) (${detail}). Open Options and re-save or re-authorize the WhatsApp Gateway origin.`,
          secrets,
        ),
      };
    }

    if (!hasPermission) {
      return {
        granted: false,
        diagnosticMessage: redactWhatsAppSecrets(
          `Host permission for WhatsApp Gateway origin (${originPattern}) is missing or revoked. Open Options and re-save or re-authorize the WhatsApp Gateway origin.`,
          secrets,
        ),
      };
    }

    return { granted: true };
  }

  async function recordMissingPermissionFailure(params: {
    attempt: number;
    diagnosticMessage: string;
    config: ExtensionConfig;
    jobToCancel?: { id: string; alarmName: string };
  }): Promise<WhatsAppDispatchResult> {
    const timestampMs = Math.max(0, Math.trunc(nowMs()));
    const secrets = extractSecrets(params.config);
    await enqueueStorageMutation(async () => {
      if (params.jobToCancel) {
        const jobs = await readPendingJobsUnsafe();
        await writePendingJobsUnsafe(
          jobs.filter((entry) => entry.id !== params.jobToCancel?.id),
        );
      }
      await updateWhatsAppHealthUnsafe(
        params.config.monitoringEnabled,
        {
          status: "error",
          lastAttemptAtMs: timestampMs,
          lastErrorMessage: params.diagnosticMessage,
        },
        secrets,
      );
      await recordDiagnosticUnsafe(
        timestampMs,
        "error",
        params.diagnosticMessage,
        secrets,
      );
    });
    if (params.jobToCancel) {
      await alarms.clear(params.jobToCancel.alarmName);
    }
    return buildMissingPermissionResult(params.attempt, params.diagnosticMessage);
  }

  async function executeAttempt(params: {
    jobId: string;
    alarmName: string;
    eventKind: PendingWhatsAppEventKind;
    regionId?: SellerRegionId;
    text: string;
    attempt: number;
    attemptMax: number;
    createdAtMs: number;
    config: ExtensionConfig;
  }): Promise<WhatsAppDispatchResult> {
    const attemptAtMs = Math.max(0, Math.trunc(nowMs()));
    const secrets = extractSecrets(params.config);
    const result = await sendWhatsAppMessage(
      {
        gatewayUrl: params.config.whatsappGatewayUrl,
        phone: params.config.whatsappTargetPhone,
        message: params.text,
        username: params.config.whatsappUsername,
        password: params.config.whatsappPassword,
        attempt: params.attempt,
        maxAttempts: params.attemptMax,
        baseBackoffMs,
        nowMs: attemptAtMs,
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
        await updateWhatsAppHealthUnsafe(
          params.config.monitoringEnabled,
          {
            status: "healthy",
            lastAttemptAtMs: attemptAtMs,
            lastSuccessAtMs: attemptAtMs,
            lastErrorMessage: null,
          },
          secrets,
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

    if (classification.retryable && classification.retryDelayMs !== null) {
      const nextAttempt = params.attempt + 1;
      const retryDelayMs = classification.retryDelayMs;
      const nextAttemptAtMs = attemptAtMs + retryDelayMs;
      const sanitizedError = redactWhatsAppSecrets(
        classification.diagnosticMessage,
        secrets,
      );

      const nextJob: PendingWhatsAppJob = {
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
        await updateWhatsAppHealthUnsafe(
          params.config.monitoringEnabled,
          {
            status: "retrying",
            lastAttemptAtMs: attemptAtMs,
            lastErrorMessage: sanitizedError,
          },
          secrets,
        );
        await recordDiagnosticUnsafe(
          attemptAtMs,
          "warn",
          `WhatsApp delivery attempt ${params.attempt}/${params.attemptMax} failed; retry ${nextAttempt}/${params.attemptMax} scheduled in ${Math.ceil(retryDelayMs / 1000)}s. ${sanitizedError}`,
          secrets,
        );
      });

      try {
        await alarms.scheduleInMs(params.alarmName, retryDelayMs, attemptAtMs);
      } catch (alarmError: unknown) {
        const alarmDetail =
          alarmError instanceof Error ? alarmError.message : String(alarmError);
        const rollbackMessage = redactWhatsAppSecrets(
          `Failed to schedule WhatsApp retry alarm (${alarmDetail}). ${sanitizedError}`,
          secrets,
        );
        await enqueueStorageMutation(async () => {
          const jobs = await readPendingJobsUnsafe();
          await writePendingJobsUnsafe(jobs.filter((job) => job.id !== params.jobId));
          await updateWhatsAppHealthUnsafe(
            params.config.monitoringEnabled,
            {
              status: "error",
              lastAttemptAtMs: attemptAtMs,
              lastErrorMessage: rollbackMessage,
            },
            secrets,
          );
          await recordDiagnosticUnsafe(attemptAtMs, "error", rollbackMessage, secrets);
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
      ? redactWhatsAppSecrets(
          `WhatsApp delivery exhausted after ${params.attempt}/${params.attemptMax} attempts. ${classification.diagnosticMessage}`,
          secrets,
        )
      : redactWhatsAppSecrets(classification.diagnosticMessage, secrets);

    await enqueueStorageMutation(async () => {
      const jobs = await readPendingJobsUnsafe();
      const remaining = jobs.filter((job) => job.id !== params.jobId);
      if (remaining.length !== jobs.length) {
        await writePendingJobsUnsafe(remaining);
      }
      await updateWhatsAppHealthUnsafe(
        params.config.monitoringEnabled,
        {
          status: "error",
          lastAttemptAtMs: attemptAtMs,
          lastErrorMessage: finalMessage,
        },
        secrets,
      );
      await recordDiagnosticUnsafe(attemptAtMs, "error", finalMessage, secrets);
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
    eventKind: PendingWhatsAppEventKind;
    regionId?: SellerRegionId;
    text: string;
    requireEnabled: boolean;
    attemptMax: number;
  }): Promise<WhatsAppDispatchResult> {
    const trimmedText = input.text.trim();
    if (trimmedText.length === 0) {
      return { outcome: "skipped", reason: "empty-message" };
    }

    const config = await loadValidatedConfig(storage, { nowMs });
    if (input.requireEnabled && !config.whatsappEnabled) {
      return { outcome: "skipped", reason: "disabled" };
    }

    const secrets = extractSecrets(config);
    if (!hasUsableWhatsAppSettings(config)) {
      const timestampMs = Math.max(0, Math.trunc(nowMs()));
      await enqueueStorageMutation(async () => {
        await updateWhatsAppHealthUnsafe(
          config.monitoringEnabled,
          {
            status: "unconfigured",
            lastErrorMessage:
              "WhatsApp Gateway URL or target Group JID / phone number is missing or invalid in Options.",
          },
          secrets,
        );
        await recordDiagnosticUnsafe(
          timestampMs,
          "warn",
          "Skipped WhatsApp delivery because Gateway URL or target Group JID / phone number is missing or invalid.",
          secrets,
        );
      });
      return { outcome: "skipped", reason: "missing-credentials" };
    }

    const permissionCheck = await verifyGatewayPermission(config);
    if (!permissionCheck.granted) {
      return recordMissingPermissionFailure({
        attempt: 1,
        diagnosticMessage: permissionCheck.diagnosticMessage,
        config,
      });
    }

    const createdAtMs = Math.max(0, Math.trunc(nowMs()));
    const jobId = nextJobId(createdAtMs);
    const alarmName = `${WHATSAPP_RETRY_ALARM_PREFIX}${jobId}`;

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
    plan: WhatsAppDispatchPlan,
  ): Promise<WhatsAppDispatchResult> {
    return dispatchTextInternal({
      eventKind: plan.eventKind,
      regionId: plan.regionId,
      text: plan.text,
      requireEnabled: true,
      attemptMax: maxAttempts,
    });
  }

  async function cancelAllPendingJobsForIneligibleConfig(
    alarmNamesToClear: Set<string>,
    options: {
      healthPatch?: Partial<WhatsAppDeliveryHealth>;
      clearRetryingToIdle?: boolean;
      secrets?: WhatsAppSecretRedactionInput;
      monitoringEnabled?: boolean;
    } = {},
  ): Promise<void> {
    const removedAlarmNames = await enqueueStorageMutation(async () => {
      const jobs = await readPendingJobsUnsafe();
      const names = jobs.map((entry) => entry.alarmName);
      if (jobs.length > 0) {
        await writePendingJobsUnsafe([]);
      }
      if (options.monitoringEnabled !== undefined) {
        if (options.healthPatch) {
          await updateWhatsAppHealthUnsafe(
            options.monitoringEnabled,
            options.healthPatch,
            options.secrets,
          );
        } else if (options.clearRetryingToIdle) {
          const rawHealth = await storage.get(STORAGE_KEYS.healthStatus);
          const parsedHealth = HealthStatusSchema.safeParse(rawHealth);
          if (parsedHealth.success && parsedHealth.data.whatsapp.status === "retrying") {
            await updateWhatsAppHealthUnsafe(
              options.monitoringEnabled,
              { status: "idle", lastErrorMessage: null },
              options.secrets,
            );
          }
        }
      }
      return names;
    });

    for (const name of removedAlarmNames) {
      alarmNamesToClear.add(name);
    }
    for (const name of alarmNamesToClear) {
      await alarms.clear(name);
    }
  }

  return {
    async dispatchBatch(
      batch: OrderMessageBatch,
    ): Promise<WhatsAppDispatchResult> {
      const { eventKind, regionId } = resolveBatchMetadata(batch);
      const regionBaseUrl = regionId ? SELLER_REGIONS[regionId]?.baseUrl : undefined;
      const text = formatOrderBatchMessage(batch, regionBaseUrl);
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
      plans: readonly WhatsAppDispatchPlan[],
    ): Promise<WhatsAppDispatchResult[]> {
      const results: WhatsAppDispatchResult[] = [];
      for (const plan of plans) {
        results.push(await dispatchPlanInternal(plan));
      }
      return results;
    },

    async sendTestMessage(options?: {
      text?: string;
    }): Promise<WhatsAppDispatchResult> {
      const timestampIso = new Date(Math.max(0, Math.trunc(nowMs()))).toISOString();
      const text =
        options?.text ??
        `✅ Shopee Seller Notifier: Tes koneksi WhatsApp Group berhasil (${timestampIso}).`;
      return dispatchTextInternal({
        eventKind: "test",
        text,
        requireEnabled: false,
        attemptMax: 1,
      });
    },

    async handleAlarm(
      alarmName: string,
    ): Promise<WhatsAppDispatchResult | null> {
      if (!alarmName.startsWith(WHATSAPP_RETRY_ALARM_PREFIX)) {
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
        const secrets = extractSecrets(config);

        if (!hasUsableWhatsAppSettings(config)) {
          await cancelAllPendingJobsForIneligibleConfig(new Set([job.alarmName]), {
            healthPatch: {
              status: "unconfigured",
              lastErrorMessage:
                "Cancelled pending WhatsApp retry because Gateway URL or target Group JID / phone number is missing.",
            },
            secrets,
            monitoringEnabled: config.monitoringEnabled,
          });
          return { outcome: "skipped", reason: "missing-credentials" };
        }

        if (!config.whatsappEnabled) {
          await cancelAllPendingJobsForIneligibleConfig(new Set([job.alarmName]), {
            clearRetryingToIdle: true,
            secrets,
            monitoringEnabled: config.monitoringEnabled,
          });
          return { outcome: "skipped", reason: "disabled" };
        }

        const permissionCheck = await verifyGatewayPermission(config);
        if (!permissionCheck.granted) {
          return recordMissingPermissionFailure({
            attempt: job.attempt,
            diagnosticMessage: permissionCheck.diagnosticMessage,
            config,
            jobToCancel: { id: job.id, alarmName: job.alarmName },
          });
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

    async getPendingJobs(): Promise<PendingWhatsAppJob[]> {
      return enqueueStorageMutation(readPendingJobsUnsafe);
    },
  };
}
