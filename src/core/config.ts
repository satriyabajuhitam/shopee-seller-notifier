import { z } from "zod";
import type { LocalStorageAdapter } from "../adapters/chrome-storage.js";
import {
  DEFAULT_EXTENSION_CONFIG,
  DIAGNOSTIC_LOG_MAX_ENTRIES,
  DiagnosticLogEntrySchema,
  ExtensionConfigSchema,
  ExtensionConfigShape,
  isPlainRecord,
  redactBotToken,
  redactWhatsAppSecrets,
  STORAGE_KEYS,
  type DiagnosticLogEntry,
  type ExtensionConfig,
  type WhatsAppSecretRedactionInput,
} from "./contracts.js";

export interface LoadConfigOptions {
  nowMs?: () => number;
}

export interface ConfigRecoveryResult {
  config: ExtensionConfig;
  recoveredFields: Array<keyof ExtensionConfig | "_root">;
  diagnosticEntry: DiagnosticLogEntry | null;
}

function cloneDefaultConfig(): ExtensionConfig {
  return {
    ...DEFAULT_EXTENSION_CONFIG,
    enabledRegions: [...DEFAULT_EXTENSION_CONFIG.enabledRegions],
    instantScheduleDays: [...DEFAULT_EXTENSION_CONFIG.instantScheduleDays],
    sameDayScheduleDays: [...DEFAULT_EXTENSION_CONFIG.sameDayScheduleDays],
  };
}

function recoverField<K extends keyof ExtensionConfig>(
  record: Record<string, unknown>,
  key: K,
  schema: z.ZodType<ExtensionConfig[K]>,
  defaultValue: ExtensionConfig[K],
  recoveredFields: Array<keyof ExtensionConfig | "_root">,
): ExtensionConfig[K] {
  if (!(key in record) || record[key] === undefined) {
    return defaultValue;
  }
  const parsed = schema.safeParse(record[key]);
  if (parsed.success) {
    return parsed.data;
  }
  recoveredFields.push(key);
  return defaultValue;
}

function buildDiagnosticId(timestampMs: number): string {
  return `diag-${timestampMs}-${Math.random().toString(36).slice(2, 8)}`;
}

export function parseConfigWithRecovery(
  raw: unknown,
  nowMs: () => number = () => Date.now(),
): ConfigRecoveryResult {
  if (raw === undefined || raw === null) {
    return {
      config: cloneDefaultConfig(),
      recoveredFields: [],
      diagnosticEntry: null,
    };
  }

  const timestampMs = nowMs();

  if (!isPlainRecord(raw)) {
    return {
      config: cloneDefaultConfig(),
      recoveredFields: ["_root"],
      diagnosticEntry: {
        id: buildDiagnosticId(timestampMs),
        timestampMs,
        level: "warn",
        category: "config",
        message: "Recovered corrupted configuration object using schema defaults.",
      },
    };
  }

  const recoveredFields: Array<keyof ExtensionConfig | "_root"> = [];
  const defaults = cloneDefaultConfig();

  const candidate: ExtensionConfig = {
    monitoringEnabled: recoverField(
      raw,
      "monitoringEnabled",
      ExtensionConfigShape.monitoringEnabled,
      defaults.monitoringEnabled,
      recoveredFields,
    ),
    instantOrderEnabled: recoverField(
      raw,
      "instantOrderEnabled",
      ExtensionConfigShape.instantOrderEnabled,
      defaults.instantOrderEnabled,
      recoveredFields,
    ),
    instantScheduleEnabled: recoverField(
      raw,
      "instantScheduleEnabled",
      ExtensionConfigShape.instantScheduleEnabled,
      defaults.instantScheduleEnabled,
      recoveredFields,
    ),
    instantScheduleDays: recoverField(
      raw,
      "instantScheduleDays",
      ExtensionConfigShape.instantScheduleDays,
      defaults.instantScheduleDays,
      recoveredFields,
    ),
    instantScheduleStartTime: recoverField(
      raw,
      "instantScheduleStartTime",
      ExtensionConfigShape.instantScheduleStartTime,
      defaults.instantScheduleStartTime,
      recoveredFields,
    ),
    instantScheduleEndTime: recoverField(
      raw,
      "instantScheduleEndTime",
      ExtensionConfigShape.instantScheduleEndTime,
      defaults.instantScheduleEndTime,
      recoveredFields,
    ),
    sameDayEnabled: recoverField(
      raw,
      "sameDayEnabled",
      ExtensionConfigShape.sameDayEnabled,
      defaults.sameDayEnabled,
      recoveredFields,
    ),
    sameDayScheduleEnabled: recoverField(
      raw,
      "sameDayScheduleEnabled",
      ExtensionConfigShape.sameDayScheduleEnabled,
      defaults.sameDayScheduleEnabled,
      recoveredFields,
    ),
    sameDayScheduleDays: recoverField(
      raw,
      "sameDayScheduleDays",
      ExtensionConfigShape.sameDayScheduleDays,
      defaults.sameDayScheduleDays,
      recoveredFields,
    ),
    sameDayStartTime: recoverField(
      raw,
      "sameDayStartTime",
      ExtensionConfigShape.sameDayStartTime,
      defaults.sameDayStartTime,
      recoveredFields,
    ),
    sameDayEndTime: recoverField(
      raw,
      "sameDayEndTime",
      ExtensionConfigShape.sameDayEndTime,
      defaults.sameDayEndTime,
      recoveredFields,
    ),
    enabledRegions: Array.from(
      new Set(
        recoverField(
          raw,
          "enabledRegions",
          ExtensionConfigShape.enabledRegions,
          defaults.enabledRegions,
          recoveredFields,
        ),
      ),
    ),
    refreshIntervalSeconds: recoverField(
      raw,
      "refreshIntervalSeconds",
      ExtensionConfigShape.refreshIntervalSeconds,
      defaults.refreshIntervalSeconds,
      recoveredFields,
    ),
    idleGuardSeconds: recoverField(
      raw,
      "idleGuardSeconds",
      ExtensionConfigShape.idleGuardSeconds,
      defaults.idleGuardSeconds,
      recoveredFields,
    ),
    desktopNotificationsEnabled: recoverField(
      raw,
      "desktopNotificationsEnabled",
      ExtensionConfigShape.desktopNotificationsEnabled,
      defaults.desktopNotificationsEnabled,
      recoveredFields,
    ),
    audioAlertsEnabled: recoverField(
      raw,
      "audioAlertsEnabled",
      ExtensionConfigShape.audioAlertsEnabled,
      defaults.audioAlertsEnabled,
      recoveredFields,
    ),
    instantOrderVolume: recoverField(
      raw,
      "instantOrderVolume",
      ExtensionConfigShape.instantOrderVolume,
      defaults.instantOrderVolume,
      recoveredFields,
    ),
    instantOrderRepeats: recoverField(
      raw,
      "instantOrderRepeats",
      ExtensionConfigShape.instantOrderRepeats,
      defaults.instantOrderRepeats,
      recoveredFields,
    ),
    sameDayOrderVolume: recoverField(
      raw,
      "sameDayOrderVolume",
      ExtensionConfigShape.sameDayOrderVolume,
      defaults.sameDayOrderVolume,
      recoveredFields,
    ),
    sameDayOrderRepeats: recoverField(
      raw,
      "sameDayOrderRepeats",
      ExtensionConfigShape.sameDayOrderRepeats,
      defaults.sameDayOrderRepeats,
      recoveredFields,
    ),
    telegramEnabled: recoverField(
      raw,
      "telegramEnabled",
      ExtensionConfigShape.telegramEnabled,
      defaults.telegramEnabled,
      recoveredFields,
    ),
    telegramBotToken: recoverField(
      raw,
      "telegramBotToken",
      ExtensionConfigShape.telegramBotToken,
      defaults.telegramBotToken,
      recoveredFields,
    ),
    telegramChatId: recoverField(
      raw,
      "telegramChatId",
      ExtensionConfigShape.telegramChatId,
      defaults.telegramChatId,
      recoveredFields,
    ),
    whatsappEnabled: recoverField(
      raw,
      "whatsappEnabled",
      ExtensionConfigShape.whatsappEnabled,
      defaults.whatsappEnabled,
      recoveredFields,
    ),
    whatsappGatewayUrl: recoverField(
      raw,
      "whatsappGatewayUrl",
      ExtensionConfigShape.whatsappGatewayUrl,
      defaults.whatsappGatewayUrl,
      recoveredFields,
    ),
    whatsappUsername: recoverField(
      raw,
      "whatsappUsername",
      ExtensionConfigShape.whatsappUsername,
      defaults.whatsappUsername,
      recoveredFields,
    ),
    whatsappPassword: recoverField(
      raw,
      "whatsappPassword",
      ExtensionConfigShape.whatsappPassword,
      defaults.whatsappPassword,
      recoveredFields,
    ),
    whatsappTargetPhone: recoverField(
      raw,
      "whatsappTargetPhone",
      ExtensionConfigShape.whatsappTargetPhone,
      defaults.whatsappTargetPhone,
      recoveredFields,
    ),
  };

  if (candidate.instantScheduleStartTime === candidate.instantScheduleEndTime) {
    candidate.instantScheduleStartTime = defaults.instantScheduleStartTime;
    candidate.instantScheduleEndTime = defaults.instantScheduleEndTime;
    if (!recoveredFields.includes("instantScheduleStartTime")) {
      recoveredFields.push("instantScheduleStartTime");
    }
    if (!recoveredFields.includes("instantScheduleEndTime")) {
      recoveredFields.push("instantScheduleEndTime");
    }
  }

  if (candidate.sameDayStartTime === candidate.sameDayEndTime) {
    candidate.sameDayStartTime = defaults.sameDayStartTime;
    candidate.sameDayEndTime = defaults.sameDayEndTime;
    if (!recoveredFields.includes("sameDayStartTime")) {
      recoveredFields.push("sameDayStartTime");
    }
    if (!recoveredFields.includes("sameDayEndTime")) {
      recoveredFields.push("sameDayEndTime");
    }
  }

  if (
    candidate.telegramEnabled &&
    (candidate.telegramBotToken === "" || candidate.telegramChatId === "")
  ) {
    candidate.telegramEnabled = false;
    if (!recoveredFields.includes("telegramEnabled")) {
      recoveredFields.push("telegramEnabled");
    }
  }

  if (candidate.whatsappUsername !== "" && candidate.whatsappUsername.trim() === "") {
    candidate.whatsappUsername = defaults.whatsappUsername;
    if (!recoveredFields.includes("whatsappUsername")) {
      recoveredFields.push("whatsappUsername");
    }
  }

  if (candidate.whatsappPassword !== "" && candidate.whatsappPassword.trim() === "") {
    candidate.whatsappPassword = defaults.whatsappPassword;
    if (!recoveredFields.includes("whatsappPassword")) {
      recoveredFields.push("whatsappPassword");
    }
  }

  if (
    (candidate.whatsappUsername !== "" && candidate.whatsappPassword === "") ||
    (candidate.whatsappUsername === "" && candidate.whatsappPassword !== "")
  ) {
    if (candidate.whatsappUsername !== "") {
      candidate.whatsappUsername = defaults.whatsappUsername;
      if (!recoveredFields.includes("whatsappUsername")) {
        recoveredFields.push("whatsappUsername");
      }
    }
    if (candidate.whatsappPassword !== "") {
      candidate.whatsappPassword = defaults.whatsappPassword;
      if (!recoveredFields.includes("whatsappPassword")) {
        recoveredFields.push("whatsappPassword");
      }
    }
  }

  if (
    candidate.whatsappEnabled &&
    (candidate.whatsappGatewayUrl === "" || candidate.whatsappTargetPhone === "")
  ) {
    candidate.whatsappEnabled = false;
    if (!recoveredFields.includes("whatsappEnabled")) {
      recoveredFields.push("whatsappEnabled");
    }
  }

  const finalCheck = ExtensionConfigSchema.safeParse(candidate);
  const validatedConfig = finalCheck.success ? finalCheck.data : cloneDefaultConfig();

  const rawWhatsAppSecrets: WhatsAppSecretRedactionInput = {
    username: typeof raw.whatsappUsername === "string" ? raw.whatsappUsername : undefined,
    password: typeof raw.whatsappPassword === "string" ? raw.whatsappPassword : undefined,
  };

  const diagnosticEntry: DiagnosticLogEntry | null =
    recoveredFields.length > 0
      ? {
          id: buildDiagnosticId(timestampMs),
          timestampMs,
          level: "warn",
          category: "config",
          message: redactWhatsAppSecrets(
            redactBotToken(
              `Recovered invalid configuration fields with safe defaults: ${recoveredFields.join(", ")}`,
            ),
            rawWhatsAppSecrets,
          ),
        }
      : null;

  return {
    config: validatedConfig,
    recoveredFields,
    diagnosticEntry,
  };
}

export async function loadDiagnosticLog(
  storage: LocalStorageAdapter,
): Promise<DiagnosticLogEntry[]> {
  const raw = await storage.get(STORAGE_KEYS.diagnosticLog);
  if (!Array.isArray(raw)) {
    return [];
  }
  const entries: DiagnosticLogEntry[] = [];
  for (const item of raw) {
    const parsed = DiagnosticLogEntrySchema.safeParse(item);
    if (parsed.success) {
      entries.push({
        ...parsed.data,
        message: redactWhatsAppSecrets(redactBotToken(parsed.data.message)),
      });
    }
  }
  return entries.slice(-DIAGNOSTIC_LOG_MAX_ENTRIES);
}

export async function appendDiagnosticLog(
  storage: LocalStorageAdapter,
  entry: DiagnosticLogEntry,
  botTokenToRedact?: string,
  whatsappSecrets?: WhatsAppSecretRedactionInput,
): Promise<DiagnosticLogEntry[]> {
  const existing = await loadDiagnosticLog(storage);
  const sanitizedEntry: DiagnosticLogEntry = {
    ...entry,
    message: redactWhatsAppSecrets(
      redactBotToken(entry.message, botTokenToRedact),
      whatsappSecrets,
    ),
  };
  const updated = [...existing, sanitizedEntry].slice(-DIAGNOSTIC_LOG_MAX_ENTRIES);
  await storage.set(STORAGE_KEYS.diagnosticLog, updated);
  return updated;
}

export type ConfigValidationErrors = Partial<Record<keyof ExtensionConfig | "_form", string>>;

export type ValidateConfigResult =
  | { ok: true; config: ExtensionConfig }
  | { ok: false; errors: ConfigValidationErrors };

const EXTENSION_CONFIG_KEYS = new Set<string>(Object.keys(ExtensionConfigShape));

function isConfigKey(key: string): key is keyof ExtensionConfig {
  return EXTENSION_CONFIG_KEYS.has(key);
}

const BaseExtensionConfigObjectSchema = z.object(ExtensionConfigShape);

export function validateConfigUpdate(
  patch: unknown,
  baseConfig: ExtensionConfig = cloneDefaultConfig(),
): ValidateConfigResult {
  if (!isPlainRecord(patch)) {
    return {
      ok: false,
      errors: { _form: "Configuration update must be a plain object" },
    };
  }

  const candidate: Record<string, unknown> = {
    ...baseConfig,
    enabledRegions: [...baseConfig.enabledRegions],
    instantScheduleDays: [...baseConfig.instantScheduleDays],
    sameDayScheduleDays: [...baseConfig.sameDayScheduleDays],
  };

  for (const [key, value] of Object.entries(patch)) {
    if (isConfigKey(key) && value !== undefined) {
      candidate[key] = value;
    }
  }

  const errors: ConfigValidationErrors = {};
  const baseParsed = BaseExtensionConfigObjectSchema.safeParse(candidate);
  if (!baseParsed.success) {
    for (const issue of baseParsed.error.issues) {
      const firstPath = issue.path[0];
      if (typeof firstPath === "string" && isConfigKey(firstPath)) {
        if (!errors[firstPath]) {
          errors[firstPath] = issue.message;
        }
      } else if (!errors._form) {
        errors._form = issue.message;
      }
    }
  }

  if (
    typeof candidate.instantScheduleStartTime === "string" &&
    typeof candidate.instantScheduleEndTime === "string" &&
    candidate.instantScheduleStartTime === candidate.instantScheduleEndTime &&
    !errors.instantScheduleStartTime &&
    !errors.instantScheduleEndTime
  ) {
    const targetField =
      patch.instantScheduleStartTime !== undefined && patch.instantScheduleEndTime === undefined
        ? "instantScheduleStartTime"
        : "instantScheduleEndTime";
    errors[targetField] = "Instant Order schedule end time must differ from start time";
  }

  if (
    typeof candidate.sameDayStartTime === "string" &&
    typeof candidate.sameDayEndTime === "string" &&
    candidate.sameDayStartTime === candidate.sameDayEndTime &&
    !errors.sameDayStartTime &&
    !errors.sameDayEndTime
  ) {
    const targetField =
      patch.sameDayStartTime !== undefined && patch.sameDayEndTime === undefined
        ? "sameDayStartTime"
        : "sameDayEndTime";
    errors[targetField] = "Same Day Order schedule end time must differ from start time";
  }

  const telegramEnabled = candidate.telegramEnabled === true;
  const botToken = typeof candidate.telegramBotToken === "string" ? candidate.telegramBotToken : "";
  const chatId = typeof candidate.telegramChatId === "string" ? candidate.telegramChatId : "";

  if ((telegramEnabled || chatId.length > 0) && botToken === "" && !errors.telegramBotToken) {
    errors.telegramBotToken = "Telegram Bot Token is required when Telegram is configured or enabled";
  }
  if ((telegramEnabled || botToken.length > 0) && chatId === "" && !errors.telegramChatId) {
    errors.telegramChatId = "Telegram Chat ID is required when Telegram is configured or enabled";
  }

  const whatsappEnabled = candidate.whatsappEnabled === true;
  const whatsappGatewayUrl =
    typeof candidate.whatsappGatewayUrl === "string" ? candidate.whatsappGatewayUrl : "";
  const whatsappUsername =
    typeof candidate.whatsappUsername === "string" ? candidate.whatsappUsername : "";
  const whatsappPassword =
    typeof candidate.whatsappPassword === "string" ? candidate.whatsappPassword : "";
  const whatsappTargetPhone =
    typeof candidate.whatsappTargetPhone === "string" ? candidate.whatsappTargetPhone : "";

  if (
    whatsappUsername !== "" &&
    whatsappUsername.trim() === "" &&
    !errors.whatsappUsername
  ) {
    errors.whatsappUsername = "WhatsApp Username must not be blank spaces";
  }
  if (
    whatsappPassword !== "" &&
    whatsappPassword.trim() === "" &&
    !errors.whatsappPassword
  ) {
    errors.whatsappPassword = "WhatsApp Password must not be blank spaces";
  }
  if (
    whatsappUsername.trim() !== "" &&
    whatsappPassword.trim() === "" &&
    !errors.whatsappPassword
  ) {
    errors.whatsappPassword = "WhatsApp Password is required when Username is provided";
  }
  if (
    whatsappUsername.trim() === "" &&
    whatsappPassword.trim() !== "" &&
    !errors.whatsappUsername
  ) {
    errors.whatsappUsername = "WhatsApp Username is required when Password is provided";
  }
  if (whatsappEnabled && whatsappGatewayUrl === "" && !errors.whatsappGatewayUrl) {
    errors.whatsappGatewayUrl = "WhatsApp Gateway URL is required when WhatsApp alerts are enabled";
  }
  if (whatsappEnabled && whatsappTargetPhone === "" && !errors.whatsappTargetPhone) {
    errors.whatsappTargetPhone =
      "WhatsApp target Group JID or phone number is required when WhatsApp alerts are enabled";
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  const fullParsed = ExtensionConfigSchema.safeParse(candidate);
  if (!fullParsed.success) {
    return {
      ok: false,
      errors: { _form: "Configuration failed schema validation" },
    };
  }

  return {
    ok: true,
    config: {
      ...fullParsed.data,
      enabledRegions: Array.from(new Set(fullParsed.data.enabledRegions)),
    },
  };
}

export async function updateValidatedConfig(
  storage: LocalStorageAdapter,
  patch: unknown,
  options?: LoadConfigOptions,
): Promise<ValidateConfigResult> {
  const currentConfig = await loadValidatedConfig(storage, options);
  const result = validateConfigUpdate(patch, currentConfig);

  if (!result.ok) {
    const timestampMs = (options?.nowMs ?? (() => Date.now()))();
    const rawToken =
      isPlainRecord(patch) && typeof patch.telegramBotToken === "string"
        ? patch.telegramBotToken
        : currentConfig.telegramBotToken;
    const whatsappSecrets: WhatsAppSecretRedactionInput = {
      username:
        isPlainRecord(patch) && typeof patch.whatsappUsername === "string"
          ? patch.whatsappUsername
          : currentConfig.whatsappUsername,
      password:
        isPlainRecord(patch) && typeof patch.whatsappPassword === "string"
          ? patch.whatsappPassword
          : currentConfig.whatsappPassword,
    };
    const failedFields = Object.keys(result.errors).join(", ");
    await appendDiagnosticLog(
      storage,
      {
        id: buildDiagnosticId(timestampMs),
        timestampMs,
        level: "warn",
        category: "config",
        message: `Rejected invalid configuration update for fields: ${failedFields}`,
      },
      rawToken,
      whatsappSecrets,
    );
    return result;
  }

  await storage.set(STORAGE_KEYS.config, result.config);
  return result;
}

export async function loadValidatedConfig(
  storage: LocalStorageAdapter,
  options?: LoadConfigOptions,
): Promise<ExtensionConfig> {
  const raw = await storage.get(STORAGE_KEYS.config);
  const result = parseConfigWithRecovery(raw, options?.nowMs);
  if (result.diagnosticEntry !== null) {
    await appendDiagnosticLog(storage, result.diagnosticEntry);
  }
  return result.config;
}
