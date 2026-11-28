import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createSellerRegionPermissionsAdapter,
  createWhatsAppGatewayPermissionsAdapter,
  extractWhatsAppGatewayOriginPattern,
  type ChromePermissionsApi,
  type ChromeScriptingApi,
  type RegisteredContentScriptDescriptor,
} from "../src/adapters/chrome-permissions.js";
import { createChromeLocalStorageAdapter } from "../src/adapters/chrome-storage.js";
import {
  appendDiagnosticLog,
  loadDiagnosticLog,
  loadValidatedConfig,
  parseConfigWithRecovery,
  updateValidatedConfig,
  validateConfigUpdate,
} from "../src/core/config.js";
import {
  classifySellerCenterTabUrl,
  collectWhatsAppSecretTokens,
  DEFAULT_EXTENSION_CONFIG,
  DEFAULT_HEALTH_STATUS,
  DEFAULT_SELLER_REGION_ID,
  DiagnosticLogCategorySchema,
  encodeUtf8Base64,
  extractWhatsAppGatewayOriginPattern as extractWhatsAppOriginFromContracts,
  hasValidWhatsAppSettings,
  HealthStatusSchema,
  MonitoredEventSchema,
  normalizeWhatsAppGatewayUrl,
  OPTIONAL_SELLER_REGION_IDS,
  redactWhatsAppSecrets,
  SameDayOrderEventSchema,
  SELLER_REGIONS,
  STORAGE_KEYS,
  TELEGRAM_API_ORIGIN_PATTERN,
  TestWhatsAppResponseSchema,
  WHATSAPP_OPTIONAL_HOST_PERMISSIONS,
  WhatsAppDeliveryHealthSchema,
} from "../src/core/contracts.js";

function createFakeStorageArea(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  return {
    store,
    area: {
      async get(keys: string | string[]): Promise<Record<string, unknown>> {
        const keyList = Array.isArray(keys) ? keys : [keys];
        const result: Record<string, unknown> = {};
        for (const key of keyList) {
          if (store.has(key)) {
            result[key] = store.get(key);
          }
        }
        return result;
      },
      async set(items: Record<string, unknown>): Promise<void> {
        for (const [key, value] of Object.entries(items)) {
          store.set(key, structuredClone(value));
        }
      },
      async remove(keys: string | string[]): Promise<void> {
        const keyList = Array.isArray(keys) ? keys : [keys];
        for (const key of keyList) {
          store.delete(key);
        }
      },
    },
  };
}

describe("Configuration Contracts, Storage Isolation & Seller Region Permissions", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  it("[CONF-01] returns schema-validated defaults when chrome.storage.local has no saved configuration", async () => {
    const fake = createFakeStorageArea();
    const storage = createChromeLocalStorageAdapter(fake.area);

    const config = await loadValidatedConfig(storage);

    expect(config).toEqual({
      monitoringEnabled: true,
      instantOrderEnabled: true,
      instantScheduleEnabled: false,
      instantScheduleDays: [0, 1, 2, 3, 4, 5, 6],
      instantScheduleStartTime: "08:00",
      instantScheduleEndTime: "17:00",
      sameDayEnabled: true,
      sameDayScheduleEnabled: false,
      sameDayScheduleDays: [0, 1, 2, 3, 4, 5, 6],
      sameDayStartTime: "13:30",
      sameDayEndTime: "14:00",
      enabledRegions: ["seller.shopee.co.id"],
      refreshIntervalSeconds: 60,
      idleGuardSeconds: 30,
      desktopNotificationsEnabled: true,
      audioAlertsEnabled: true,
      instantOrderVolume: 80,
      instantOrderRepeats: 2,
      sameDayOrderVolume: 80,
      sameDayOrderRepeats: 1,
      telegramEnabled: false,
      telegramBotToken: "",
      telegramChatId: "",
      whatsappEnabled: false,
      whatsappGatewayUrl: "",
      whatsappUsername: "",
      whatsappPassword: "",
      whatsappTargetPhone: "",
    });
    expect(DEFAULT_HEALTH_STATUS.whatsapp).toEqual({
      status: "unconfigured",
      lastAttemptAtMs: null,
      lastSuccessAtMs: null,
      lastErrorMessage: null,
    });
    expect("webchatTabOpen" in DEFAULT_HEALTH_STATUS).toBe(false);
    expect(DEFAULT_HEALTH_STATUS.tierSchedules).toEqual({
      instant: {
        enabled: true,
        active: true,
        mode: "always-on",
        startTime: "08:00",
        endTime: "17:00",
        nextBoundaryMs: null,
      },
      sameDay: {
        enabled: true,
        active: true,
        mode: "always-on",
        startTime: "13:30",
        endTime: "14:00",
        nextBoundaryMs: null,
      },
    });
    expect(
      classifySellerCenterTabUrl(
        "https://seller.shopee.co.id/webchat/conversations",
        ["seller.shopee.co.id"],
      ),
    ).toEqual({ regionId: "seller.shopee.co.id", kind: "other" });
  });

  it("[ERR-CONF-01] rejects out-of-range storage fields, applies safe defaults, and records a schema-recovery diagnostic entry", async () => {
    const fake = createFakeStorageArea({
      [STORAGE_KEYS.config]: {
        monitoringEnabled: false,
        instantOrderRepeats: 4,
        refreshIntervalSeconds: 5,
        instantOrderVolume: 150,
        sameDayOrderRepeats: 9,
      },
    });
    const storage = createChromeLocalStorageAdapter(fake.area);

    const config = await loadValidatedConfig(storage, { nowMs: () => 1_700_000_000_000 });

    expect(config.refreshIntervalSeconds).toBe(60);
    expect(config.instantOrderVolume).toBe(80);
    expect(config.sameDayOrderRepeats).toBe(1);
    expect(config.monitoringEnabled).toBe(false);
    expect(config.instantOrderRepeats).toBe(4);

    const diagnostics = await loadDiagnosticLog(storage);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      level: "warn",
      category: "config",
      timestampMs: 1_700_000_000_000,
    });
    expect(diagnostics[0]?.message).toContain("refreshIntervalSeconds");
    expect(diagnostics[0]?.message).toContain("instantOrderVolume");
    expect(diagnostics[0]?.message).toContain("sameDayOrderRepeats");
  });

  it("[ERR-CONF-02] fails with explicit per-field errors without persisting or echoing raw Bot Token into diagnostic logs", async () => {
    const fake = createFakeStorageArea();
    const storage = createChromeLocalStorageAdapter(fake.area);
    const badToken = "not-a-valid-token with spaces";

    const result1 = await updateValidatedConfig(
      storage,
      {
        telegramEnabled: true,
        telegramBotToken: badToken,
        telegramChatId: "abc invalid",
        instantOrderRepeats: 0,
      },
      { nowMs: () => 1_700_000_000_100 },
    );

    expect(result1.ok).toBe(false);
    if (!result1.ok) {
      expect(result1.errors.telegramBotToken).toBeTruthy();
      expect(result1.errors.telegramChatId).toBeTruthy();
      expect(result1.errors.instantOrderRepeats).toBeTruthy();
    }

    // Also reject empty chat ID when telegramEnabled is true
    const result2 = await updateValidatedConfig(
      storage,
      {
        telegramEnabled: true,
        telegramBotToken: "123456789:ValidSecretToken_012345",
        telegramChatId: "",
      },
      { nowMs: () => 1_700_000_000_200 },
    );
    expect(result2.ok).toBe(false);
    if (!result2.ok) {
      expect(result2.errors.telegramChatId).toBeTruthy();
    }

    // Nothing persisted to config key
    expect(fake.store.has(STORAGE_KEYS.config)).toBe(false);

    // Diagnostic log never echoes raw Bot Token
    const diagnostics = await loadDiagnosticLog(storage);
    for (const entry of diagnostics) {
      expect(entry.message).not.toContain(badToken);
      expect(entry.message).not.toContain("123456789:ValidSecretToken_012345");
    }
  });

  it("[EDGE-CONF-01] writes Telegram Bot Token and Chat ID exclusively to chrome.storage.local with zero calls to chrome.storage.sync", async () => {
    const fake = createFakeStorageArea();
    const syncGet = vi.fn(async () => ({}));
    const syncSet = vi.fn(async () => undefined);
    const syncRemove = vi.fn(async () => undefined);

    vi.stubGlobal("chrome", {
      storage: {
        local: fake.area,
        sync: {
          get: syncGet,
          set: syncSet,
          remove: syncRemove,
        },
      },
    });

    const storage = createChromeLocalStorageAdapter();
    const token = "987654321:AbCdEfGhIjKlMnOpQrStUvWxYz";
    const chatId = "-1001234567890";

    const result = await updateValidatedConfig(storage, {
      telegramEnabled: true,
      telegramBotToken: token,
      telegramChatId: chatId,
    });

    expect(result.ok).toBe(true);
    const persisted = await loadValidatedConfig(storage);
    expect(persisted.telegramEnabled).toBe(true);
    expect(persisted.telegramBotToken).toBe(token);
    expect(persisted.telegramChatId).toBe(chatId);

    expect(fake.store.get(STORAGE_KEYS.config)).toMatchObject({
      telegramBotToken: token,
      telegramChatId: chatId,
    });
    expect(syncGet).not.toHaveBeenCalled();
    expect(syncSet).not.toHaveBeenCalled();
    expect(syncRemove).not.toHaveBeenCalled();
  });

  it("[CONF-02] requests optional_host_permissions for Malaysia, persists seller.shopee.com.my, and registers MAIN/ISOLATED content scripts on grant", async () => {
    const fakeStorage = createFakeStorageArea();
    const storage = createChromeLocalStorageAdapter(fakeStorage.area);

    const grantedOrigins = new Set<string>([
      "https://seller.shopee.co.id/*",
      "https://api.telegram.org/*",
    ]);
    const registeredScripts: RegisteredContentScriptDescriptor[] = [];

    const permissionsApi: ChromePermissionsApi = {
      async request({ origins }) {
        for (const origin of origins) {
          grantedOrigins.add(origin);
        }
        return true;
      },
      async contains({ origins }) {
        return origins.every((origin) => grantedOrigins.has(origin));
      },
      async getAll() {
        return { origins: [...grantedOrigins] };
      },
    };

    const scriptingApi: ChromeScriptingApi = {
      async getRegisteredContentScripts(filter) {
        if (!filter?.ids) {
          return [...registeredScripts];
        }
        return registeredScripts.filter((script) => filter.ids?.includes(script.id));
      },
      async registerContentScripts(scripts) {
        for (const script of scripts) {
          registeredScripts.push(script);
        }
      },
      async unregisterContentScripts(filter) {
        if (!filter?.ids) {
          registeredScripts.length = 0;
          return;
        }
        for (let i = registeredScripts.length - 1; i >= 0; i -= 1) {
          const item = registeredScripts[i];
          if (item && filter.ids.includes(item.id)) {
            registeredScripts.splice(i, 1);
          }
        }
      },
    };

    const adapter = createSellerRegionPermissionsAdapter({
      storage,
      permissions: permissionsApi,
      scripting: scriptingApi,
    });

    const outcome = await adapter.enableSellerRegion("seller.shopee.com.my");

    expect(outcome.granted).toBe(true);
    expect(outcome.config.enabledRegions).toContain("seller.shopee.co.id");
    expect(outcome.config.enabledRegions).toContain("seller.shopee.com.my");

    const persisted = await loadValidatedConfig(storage);
    expect(persisted.enabledRegions).toContain("seller.shopee.com.my");

    expect(registeredScripts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          matches: ["https://seller.shopee.com.my/*"],
          js: ["content/main-intercept.js"],
          world: "MAIN",
        }),
        expect.objectContaining({
          matches: ["https://seller.shopee.com.my/*"],
          js: ["content/isolated-bridge.js"],
          world: "ISOLATED",
        }),
      ]),
    );
  });

  it("[EDGE-CONF-02] excludes denied or revoked optional Seller Regions with no content scripts registered while Indonesia continues uninterrupted", async () => {
    const fakeStorage = createFakeStorageArea();
    const storage = createChromeLocalStorageAdapter(fakeStorage.area);

    let allowGrant = false;
    const grantedOrigins = new Set<string>([
      "https://seller.shopee.co.id/*",
      "https://api.telegram.org/*",
    ]);
    const registeredScripts: RegisteredContentScriptDescriptor[] = [];

    const permissionsApi: ChromePermissionsApi = {
      async request({ origins }) {
        if (!allowGrant) {
          return false;
        }
        for (const origin of origins) {
          grantedOrigins.add(origin);
        }
        return true;
      },
      async contains({ origins }) {
        return origins.every((origin) => grantedOrigins.has(origin));
      },
      async getAll() {
        return { origins: [...grantedOrigins] };
      },
    };

    const scriptingApi: ChromeScriptingApi = {
      async getRegisteredContentScripts(filter) {
        if (!filter?.ids) {
          return [...registeredScripts];
        }
        return registeredScripts.filter((script) => filter.ids?.includes(script.id));
      },
      async registerContentScripts(scripts) {
        for (const script of scripts) {
          registeredScripts.push(script);
        }
      },
      async unregisterContentScripts(filter) {
        if (!filter?.ids) {
          registeredScripts.length = 0;
          return;
        }
        for (let i = registeredScripts.length - 1; i >= 0; i -= 1) {
          const item = registeredScripts[i];
          if (item && filter.ids.includes(item.id)) {
            registeredScripts.splice(i, 1);
          }
        }
      },
    };

    const adapter = createSellerRegionPermissionsAdapter({
      storage,
      permissions: permissionsApi,
      scripting: scriptingApi,
    });

    // Case A: seller denies permission prompt for Malaysia
    const deniedOutcome = await adapter.enableSellerRegion("seller.shopee.com.my");
    expect(deniedOutcome.granted).toBe(false);
    expect(deniedOutcome.config.enabledRegions).toEqual(["seller.shopee.co.id"]);
    expect(registeredScripts).toHaveLength(0);

    // Case B: seller grants Malaysia, then later revokes it in Chrome settings
    allowGrant = true;
    const grantedOutcome = await adapter.enableSellerRegion("seller.shopee.com.my");
    expect(grantedOutcome.granted).toBe(true);
    expect(registeredScripts).toHaveLength(2);

    grantedOrigins.delete("https://seller.shopee.com.my/*");
    const reconciled = await adapter.reconcileSellerRegionPermissions();
    expect(reconciled.enabledRegions).toEqual(["seller.shopee.co.id"]);
    expect(reconciled.registeredOrigins).toEqual([]);
    expect(registeredScripts).toHaveLength(0);

    const persisted = await loadValidatedConfig(storage);
    expect(persisted.enabledRegions).toEqual(["seller.shopee.co.id"]);
  });

  it("[ERR-CONF-01] preserves valid sibling fields (idleGuardSeconds, enabledRegions, telegram credentials) when recovering corrupted numeric fields", async () => {
    const validToken = "123456789:ValidSecretToken_012345";
    const fake = createFakeStorageArea({
      [STORAGE_KEYS.config]: {
        idleGuardSeconds: 45,
        enabledRegions: ["seller.shopee.co.id", "seller.shopee.com.my"],
        telegramEnabled: true,
        telegramBotToken: validToken,
        telegramChatId: "987654321",
        refreshIntervalSeconds: 5,
        instantOrderVolume: 150,
      },
    });
    const storage = createChromeLocalStorageAdapter(fake.area);

    const config = await loadValidatedConfig(storage, { nowMs: () => 1_700_000_000_300 });

    expect(config.refreshIntervalSeconds).toBe(60);
    expect(config.instantOrderVolume).toBe(80);
    expect(config.idleGuardSeconds).toBe(45);
    expect(config.enabledRegions).toEqual(["seller.shopee.co.id", "seller.shopee.com.my"]);
    expect(config.telegramEnabled).toBe(true);
    expect(config.telegramBotToken).toBe(validToken);
    expect(config.telegramChatId).toBe("987654321");

    const diagnostics = await loadDiagnosticLog(storage);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).not.toContain(validToken);
  });

  it("[ERR-CONF-02] does not corrupt diagnostic log messages when rejecting whitespace-only Bot Token updates", async () => {
    const fake = createFakeStorageArea();
    const storage = createChromeLocalStorageAdapter(fake.area);

    const result = await updateValidatedConfig(
      storage,
      {
        telegramEnabled: true,
        telegramBotToken: " ",
        telegramChatId: "123456789",
      },
      { nowMs: () => 1_700_000_000_400 },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.telegramBotToken).toBeTruthy();
    }

    const diagnostics = await loadDiagnosticLog(storage);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toBe(
      "Rejected invalid configuration update for fields: telegramBotToken",
    );
  });

  it("declares aligned MV3 manifest permissions, Seller Regions, and bundle entrypoint paths", () => {
    const ManifestSchema = z.object({
      manifest_version: z.number(),
      permissions: z.array(z.string()),
      host_permissions: z.array(z.string()),
      optional_host_permissions: z.array(z.string()),
      background: z.object({
        service_worker: z.string(),
        type: z.string().optional(),
      }),
      action: z.object({
        default_popup: z.string(),
      }),
      options_page: z.string(),
      content_scripts: z.array(
        z.object({
          matches: z.array(z.string()),
          js: z.array(z.string()),
          world: z.string().optional(),
        }),
      ),
    });

    const manifestPath = resolve(process.cwd(), "manifest.json");
    const manifestRaw: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    const manifest = ManifestSchema.parse(manifestRaw);

    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toEqual([
      "alarms",
      "notifications",
      "offscreen",
      "storage",
      "tabs",
      "scripting",
    ]);
    expect(manifest.host_permissions).toEqual([
      SELLER_REGIONS[DEFAULT_SELLER_REGION_ID].originPattern,
      TELEGRAM_API_ORIGIN_PATTERN,
    ]);
    expect(manifest.optional_host_permissions).toEqual([
      ...OPTIONAL_SELLER_REGION_IDS.map((regionId) => SELLER_REGIONS[regionId].originPattern),
      ...WHATSAPP_OPTIONAL_HOST_PERMISSIONS,
    ]);
    expect(manifest.background.service_worker).toBe("background/service-worker.js");
    expect(manifest.action.default_popup).toBe("src/ui/popup/popup.html");
    expect(manifest.options_page).toBe("src/ui/options/options.html");
    expect(manifest.content_scripts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          matches: [SELLER_REGIONS[DEFAULT_SELLER_REGION_ID].originPattern],
          js: ["content/main-intercept.js"],
          world: "MAIN",
        }),
        expect.objectContaining({
          matches: [SELLER_REGIONS[DEFAULT_SELLER_REGION_ID].originPattern],
          js: ["content/isolated-bridge.js"],
          world: "ISOLATED",
        }),
      ]),
    );
  });

  it("[EDGE-CONF-03] migrates legacy storage payloads containing obsolete chat keys cleanly with zero recovery warnings and preserves credentials", async () => {
    const validToken = "123456789:LegacyValidToken_012345";
    const validChatId = "-100987654321";
    const legacyConfigPayload = {
      monitoringEnabled: true,
      instantOrderEnabled: true,
      refreshIntervalSeconds: 45,
      telegramEnabled: true,
      telegramBotToken: validToken,
      telegramChatId: validChatId,
      incomingChatEnabled: true,
      chatCooldownSeconds: 30,
      notifyChatWhenTabActive: true,
      incomingChatVolume: 70,
      incomingChatRepeats: 1,
    };

    const recoveryResult = parseConfigWithRecovery(
      legacyConfigPayload,
      () => 1_700_000_000_500,
    );
    expect(recoveryResult.recoveredFields).toEqual([]);
    expect(recoveryResult.diagnosticEntry).toBeNull();
    expect(recoveryResult.config.telegramBotToken).toBe(validToken);
    expect(recoveryResult.config.telegramChatId).toBe(validChatId);
    expect(recoveryResult.config.refreshIntervalSeconds).toBe(45);
    expect(recoveryResult.config.sameDayEnabled).toBe(true);
    expect(recoveryResult.config.sameDayScheduleEnabled).toBe(false);
    expect(recoveryResult.config.sameDayStartTime).toBe("13:30");
    expect(recoveryResult.config.sameDayEndTime).toBe("14:00");
    expect(recoveryResult.config.instantScheduleEnabled).toBe(false);
    expect("incomingChatEnabled" in recoveryResult.config).toBe(false);
    expect("chatCooldownSeconds" in recoveryResult.config).toBe(false);
    expect("notifyChatWhenTabActive" in recoveryResult.config).toBe(false);
    expect("incomingChatVolume" in recoveryResult.config).toBe(false);
    expect("incomingChatRepeats" in recoveryResult.config).toBe(false);

    const fake = createFakeStorageArea({
      [STORAGE_KEYS.config]: legacyConfigPayload,
    });
    const storage = createChromeLocalStorageAdapter(fake.area);
    const loadedConfig = await loadValidatedConfig(storage, { nowMs: () => 1_700_000_000_500 });
    expect(loadedConfig).toEqual(recoveryResult.config);
    expect(await loadDiagnosticLog(storage)).toEqual([]);

    const legacyHealthParsed = HealthStatusSchema.safeParse({
      monitoringEnabled: true,
      ordersTabOpen: true,
      sessionState: "authenticated",
      lastCheckAtMs: 1_700_000_000_000,
      lastRefreshDeferredByIdleGuard: false,
      telegram: {
        status: "healthy",
        lastAttemptAtMs: 1_700_000_000_000,
        lastSuccessAtMs: 1_700_000_000_000,
        lastErrorMessage: null,
      },
      webchatTabOpen: true,
    });
    expect(legacyHealthParsed.success).toBe(true);
    if (legacyHealthParsed.success) {
      expect("webchatTabOpen" in legacyHealthParsed.data).toBe(false);
      expect(legacyHealthParsed.data.tierSchedules).toEqual(DEFAULT_HEALTH_STATUS.tierSchedules);
    }
  });

  it("[ERR-SCHED-01] rejects malformed HH:MM times, equal start/end times, invalid weekdays, and empty weekday arrays in validateConfigUpdate", () => {
    const malformedTime = validateConfigUpdate({ sameDayStartTime: "25:99" });
    expect(malformedTime.ok).toBe(false);
    if (!malformedTime.ok) {
      expect(malformedTime.errors.sameDayStartTime).toBeTruthy();
    }

    const unpaddedTime = validateConfigUpdate({ sameDayStartTime: "8:00" });
    expect(unpaddedTime.ok).toBe(false);
    if (!unpaddedTime.ok) {
      expect(unpaddedTime.errors.sameDayStartTime).toBeTruthy();
    }

    const equalInstantTimes = validateConfigUpdate({
      instantScheduleStartTime: "09:00",
      instantScheduleEndTime: "09:00",
    });
    expect(equalInstantTimes.ok).toBe(false);
    if (!equalInstantTimes.ok) {
      expect(
        equalInstantTimes.errors.instantScheduleEndTime ??
          equalInstantTimes.errors.instantScheduleStartTime,
      ).toBeTruthy();
    }

    const equalSameDayTimes = validateConfigUpdate({
      sameDayStartTime: "13:30",
      sameDayEndTime: "13:30",
    });
    expect(equalSameDayTimes.ok).toBe(false);
    if (!equalSameDayTimes.ok) {
      expect(
        equalSameDayTimes.errors.sameDayEndTime ?? equalSameDayTimes.errors.sameDayStartTime,
      ).toBeTruthy();
    }

    const invalidWeekday = validateConfigUpdate({ instantScheduleDays: [7] });
    expect(invalidWeekday.ok).toBe(false);
    if (!invalidWeekday.ok) {
      expect(invalidWeekday.errors.instantScheduleDays).toBeTruthy();
    }

    const emptyWeekdays = validateConfigUpdate({ sameDayScheduleDays: [] });
    expect(emptyWeekdays.ok).toBe(false);
    if (!emptyWeekdays.ok) {
      expect(emptyWeekdays.errors.sameDayScheduleDays).toBeTruthy();
    }

    const boundaryTime2400 = validateConfigUpdate({ instantScheduleStartTime: "24:00" });
    expect(boundaryTime2400.ok).toBe(false);
    if (!boundaryTime2400.ok) {
      expect(boundaryTime2400.errors.instantScheduleStartTime).toBeTruthy();
    }

    const invalidMinute60 = validateConfigUpdate({ sameDayEndTime: "12:60" });
    expect(invalidMinute60.ok).toBe(false);
    if (!invalidMinute60.ok) {
      expect(invalidMinute60.errors.sameDayEndTime).toBeTruthy();
    }

    const negativeWeekday = validateConfigUpdate({ sameDayScheduleDays: [-1] });
    expect(negativeWeekday.ok).toBe(false);
    if (!negativeWeekday.ok) {
      expect(negativeWeekday.errors.sameDayScheduleDays).toBeTruthy();
    }

    const fractionalWeekday = validateConfigUpdate({ instantScheduleDays: [1.5] });
    expect(fractionalWeekday.ok).toBe(false);
    if (!fractionalWeekday.ok) {
      expect(fractionalWeekday.errors.instantScheduleDays).toBeTruthy();
    }

    // Partial update colliding with stored/default sameDayEndTime ("14:00")
    const partialEqualStart = validateConfigUpdate({
      sameDayStartTime: "14:00",
      sameDayEndTime: undefined,
    });
    expect(partialEqualStart.ok).toBe(false);
    if (!partialEqualStart.ok) {
      expect(partialEqualStart.errors.sameDayStartTime).toBeTruthy();
      expect(partialEqualStart.errors.sameDayEndTime).toBeUndefined();
    }

    // Duplicate/unsorted weekdays normalize cleanly
    const normalizedDays = validateConfigUpdate({ instantScheduleDays: [5, 1, 5] });
    expect(normalizedDays.ok).toBe(true);
    if (normalizedDays.ok) {
      expect(normalizedDays.config.instantScheduleDays).toEqual([1, 5]);
    }

    // Valid sameDayScheduleEnabled boolean updates cleanly and rejects non-booleans
    const enableSameDayCustom = validateConfigUpdate({ sameDayScheduleEnabled: true });
    expect(enableSameDayCustom.ok).toBe(true);
    if (enableSameDayCustom.ok) {
      expect(enableSameDayCustom.config.sameDayScheduleEnabled).toBe(true);
    }

    const invalidSameDayScheduleFlag = validateConfigUpdate({ sameDayScheduleEnabled: "yes" });
    expect(invalidSameDayScheduleFlag.ok).toBe(false);
    if (!invalidSameDayScheduleFlag.ok) {
      expect(invalidSameDayScheduleFlag.errors.sameDayScheduleEnabled).toBeTruthy();
    }
  });

  it("[ERR-SCHED-02] recovers corrupted schedule fields independently without wiping valid Telegram credentials", async () => {
    const validToken = "123456789:ValidSecretToken_012345";
    const validChatId = "-1001234567890";
    const fake = createFakeStorageArea({
      [STORAGE_KEYS.config]: {
        telegramEnabled: true,
        telegramBotToken: validToken,
        telegramChatId: validChatId,
        sameDayStartTime: "invalid",
        sameDayScheduleDays: [9],
        instantScheduleStartTime: "09:00",
        instantScheduleEndTime: "09:00",
      },
    });
    const storage = createChromeLocalStorageAdapter(fake.area);

    const config = await loadValidatedConfig(storage, { nowMs: () => 1_700_000_000_600 });

    expect(config.sameDayStartTime).toBe("13:30");
    expect(config.sameDayScheduleDays).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(config.instantScheduleStartTime).toBe("08:00");
    expect(config.instantScheduleEndTime).toBe("17:00");
    expect(config.telegramEnabled).toBe(true);
    expect(config.telegramBotToken).toBe(validToken);
    expect(config.telegramChatId).toBe(validChatId);

    const diagnostics = await loadDiagnosticLog(storage);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      level: "warn",
      category: "config",
      timestampMs: 1_700_000_000_600,
    });
    expect(diagnostics[0]?.message).toContain("sameDayStartTime");
    expect(diagnostics[0]?.message).toContain("sameDayScheduleDays");
    expect(diagnostics[0]?.message).not.toContain(validToken);

    // Corrupted end time colliding with valid start time ("14:00") also recovers safely
    const collisionRecovery = parseConfigWithRecovery({
      telegramEnabled: true,
      telegramBotToken: validToken,
      telegramChatId: validChatId,
      sameDayStartTime: "14:00",
      sameDayEndTime: "invalid",
    });
    expect(collisionRecovery.config.sameDayStartTime).toBe("13:30");
    expect(collisionRecovery.config.sameDayEndTime).toBe("14:00");
    expect(collisionRecovery.config.telegramBotToken).toBe(validToken);
    expect(collisionRecovery.config.telegramChatId).toBe(validChatId);
    expect(collisionRecovery.recoveredFields).toEqual(
      expect.arrayContaining(["sameDayEndTime", "sameDayStartTime"]),
    );

    // Corrupted sameDayScheduleEnabled recovers cleanly to false
    const corruptedSameDayToggle = parseConfigWithRecovery({
      telegramEnabled: true,
      telegramBotToken: validToken,
      telegramChatId: validChatId,
      sameDayScheduleEnabled: "invalid-bool",
    });
    expect(corruptedSameDayToggle.config.sameDayScheduleEnabled).toBe(false);
    expect(corruptedSameDayToggle.recoveredFields).toEqual(["sameDayScheduleEnabled"]);
    expect(corruptedSameDayToggle.config.telegramBotToken).toBe(validToken);
    expect(corruptedSameDayToggle.config.telegramChatId).toBe(validChatId);
  });

  it("validates SameDayOrderEventSchema inside MonitoredEventSchema discriminated union", () => {
    const parsedSameDay = SameDayOrderEventSchema.parse({
      kind: "same-day-order",
      regionId: "seller.shopee.co.id",
      orderSn: "261127SD0001",
      shippingService: "GoSend Same Day",
      pickupSla: "Atur pickup sebelum 15:00",
      itemSummary: "Matcha Latte 1L (x1)",
      detectedAtMs: 1_700_000_000_700,
      detectionSource: "network-intercept",
    });

    expect(MonitoredEventSchema.parse(parsedSameDay)).toEqual(parsedSameDay);
  });

  it("[CONF-03] normalizes valid remote HTTPS and local dev WhatsApp Gateway URLs, validates targets, and accepts paired Basic Auth", async () => {
    const fake = createFakeStorageArea();
    const storage = createChromeLocalStorageAdapter(fake.area);
    const defaults = await loadValidatedConfig(storage);

    expect(defaults.whatsappEnabled).toBe(false);
    expect(defaults.whatsappGatewayUrl).toBe("");
    expect(defaults.whatsappUsername).toBe("");
    expect(defaults.whatsappPassword).toBe("");
    expect(defaults.whatsappTargetPhone).toBe("");
    expect(DEFAULT_HEALTH_STATUS.whatsapp.status).toBe("unconfigured");

    expect(normalizeWhatsAppGatewayUrl("https://gateway.example.com/api/send/message/")).toBe(
      "https://gateway.example.com/api",
    );
    expect(normalizeWhatsAppGatewayUrl("https://gateway.example.com/send/message")).toBe(
      "https://gateway.example.com",
    );
    expect(normalizeWhatsAppGatewayUrl("https://gateway.example.com/api///")).toBe(
      "https://gateway.example.com/api",
    );
    expect(normalizeWhatsAppGatewayUrl("http://localhost:3000///")).toBe(
      "http://localhost:3000",
    );
    expect(normalizeWhatsAppGatewayUrl("http://127.0.0.1:8080/v1/send/message")).toBe(
      "http://127.0.0.1:8080/v1",
    );
    expect(normalizeWhatsAppGatewayUrl("https://gateway.example.com:8443/my-send/message")).toBe(
      "https://gateway.example.com:8443/my-send/message",
    );

    const remoteWithAuth = validateConfigUpdate({
      whatsappEnabled: true,
      whatsappGatewayUrl: "https://gateway.example.com/api/send/message/",
      whatsappUsername: "admin",
      whatsappPassword: "secret-pass-123",
      whatsappTargetPhone: "120363000000000000@g.us",
    });
    expect(remoteWithAuth.ok).toBe(true);
    if (remoteWithAuth.ok) {
      expect(remoteWithAuth.config.whatsappEnabled).toBe(true);
      expect(remoteWithAuth.config.whatsappGatewayUrl).toBe("https://gateway.example.com/api");
      expect(remoteWithAuth.config.whatsappUsername).toBe("admin");
      expect(remoteWithAuth.config.whatsappPassword).toBe("secret-pass-123");
      expect(remoteWithAuth.config.whatsappTargetPhone).toBe("120363000000000000@g.us");
    }

    const localLegacyGroup = validateConfigUpdate({
      whatsappEnabled: true,
      whatsappGatewayUrl: "http://localhost:3000///",
      whatsappUsername: "",
      whatsappPassword: "",
      whatsappTargetPhone: "628123456789-1600000000@g.us",
    });
    expect(localLegacyGroup.ok).toBe(true);
    if (localLegacyGroup.ok) {
      expect(localLegacyGroup.config.whatsappGatewayUrl).toBe("http://localhost:3000");
      expect(localLegacyGroup.config.whatsappTargetPhone).toBe("628123456789-1600000000@g.us");
    }

    const loopbackPersonalJid = validateConfigUpdate({
      whatsappEnabled: true,
      whatsappGatewayUrl: "http://127.0.0.1:8080",
      whatsappTargetPhone: "628123456789@s.whatsapp.net",
    });
    expect(loopbackPersonalJid.ok).toBe(true);

    const numericPhone = validateConfigUpdate({
      whatsappEnabled: true,
      whatsappGatewayUrl: "https://gateway.example.com",
      whatsappTargetPhone: "+628123456789",
    });
    expect(numericPhone.ok).toBe(true);

    expect(DiagnosticLogCategorySchema.parse("whatsapp")).toBe("whatsapp");
    expect(STORAGE_KEYS.pendingWhatsAppJobs).toBe("pendingWhatsAppJobs");
    expect(
      WhatsAppDeliveryHealthSchema.parse({
        status: "healthy",
        lastAttemptAtMs: 1_700_000_000_000,
        lastSuccessAtMs: 1_700_000_000_000,
        lastErrorMessage: null,
      }).status,
    ).toBe("healthy");
    expect(
      TestWhatsAppResponseSchema.parse({
        ok: true,
        result: { outcome: "sent" },
      }).ok,
    ).toBe(true);
  });

  it("[CONF-04] requests and checks strictly port-stripped MV3 host permission patterns for WhatsApp Gateway without touching content scripts", async () => {
    expect(extractWhatsAppGatewayOriginPattern("https://gateway.example.com:8443/api/send/message")).toBe(
      "https://gateway.example.com/*",
    );
    expect(extractWhatsAppOriginFromContracts("http://localhost:3000/send/message")).toBe(
      "http://localhost/*",
    );
    expect(extractWhatsAppGatewayOriginPattern("http://127.0.0.1:8080/v1")).toBe(
      "http://127.0.0.1/*",
    );
    expect(extractWhatsAppGatewayOriginPattern("http://gateway.example.com")).toBeNull();
    expect(extractWhatsAppGatewayOriginPattern("http://localhost.evil.com")).toBeNull();

    const grantedOrigins = new Set<string>();
    const requestedBatches: string[][] = [];
    const containsBatches: string[][] = [];
    let allowGrant = true;

    const permissionsApi: ChromePermissionsApi = {
      async request({ origins }) {
        requestedBatches.push(origins);
        if (!allowGrant) {
          return false;
        }
        for (const origin of origins) {
          grantedOrigins.add(origin);
        }
        return true;
      },
      async contains({ origins }) {
        containsBatches.push(origins);
        return origins.every((origin) => grantedOrigins.has(origin));
      },
      async getAll() {
        return { origins: [...grantedOrigins] };
      },
    };

    const registerContentScriptsSpy = vi.fn(async () => undefined);
    vi.stubGlobal("chrome", {
      scripting: {
        registerContentScripts: registerContentScriptsSpy,
      },
    });

    const adapter = createWhatsAppGatewayPermissionsAdapter({ permissions: permissionsApi });

    expect(
      await adapter.hasWhatsAppGatewayOrigin("https://gateway.example.com:8443/api/send/message"),
    ).toBe(false);
    expect(containsBatches).toEqual([["https://gateway.example.com/*"]]);

    const granted = await adapter.requestWhatsAppGatewayOrigin(
      "https://gateway.example.com:8443/api/send/message",
    );
    expect(granted).toEqual({
      granted: true,
      originPattern: "https://gateway.example.com/*",
    });
    expect(requestedBatches).toEqual([["https://gateway.example.com/*"]]);
    expect(
      await adapter.hasWhatsAppGatewayOrigin("https://gateway.example.com/api"),
    ).toBe(true);

    allowGrant = false;
    const denied = await adapter.requestWhatsAppGatewayOrigin("http://localhost:3000/send/message");
    expect(denied).toEqual({
      granted: false,
      originPattern: "http://localhost/*",
    });
    expect(requestedBatches[1]).toEqual(["http://localhost/*"]);

    const invalid = await adapter.requestWhatsAppGatewayOrigin("http://gateway.example.com");
    expect(invalid).toEqual({ granted: false, originPattern: null });
    expect(requestedBatches).toHaveLength(2);
    expect(registerContentScriptsSpy).not.toHaveBeenCalled();
  });

  it("[ERR-CONF-03] rejects insecure URLs, embedded credentials, half-filled Basic Auth, invalid target phones, and incomplete enabled WhatsApp config without leaking secrets", async () => {
    const fake = createFakeStorageArea();
    const storage = createChromeLocalStorageAdapter(fake.area);

    const badRemoteHttp = validateConfigUpdate({ whatsappGatewayUrl: "http://gateway.example.com" });
    expect(badRemoteHttp.ok).toBe(false);
    if (!badRemoteHttp.ok) {
      expect(badRemoteHttp.errors.whatsappGatewayUrl).toBeTruthy();
    }

    const badLookalikeHttp = validateConfigUpdate({ whatsappGatewayUrl: "http://localhost.evil.com" });
    expect(badLookalikeHttp.ok).toBe(false);
    if (!badLookalikeHttp.ok) {
      expect(badLookalikeHttp.errors.whatsappGatewayUrl).toBeTruthy();
    }

    const malformedUrl = validateConfigUpdate({ whatsappGatewayUrl: "not a url" });
    expect(malformedUrl.ok).toBe(false);
    if (!malformedUrl.ok) {
      expect(malformedUrl.errors.whatsappGatewayUrl).toBeTruthy();
    }

    const embeddedCredsUrl = "https://admin:secret-pass-123@gateway.example.com";
    const embeddedResult = await updateValidatedConfig(
      storage,
      {
        whatsappEnabled: true,
        whatsappGatewayUrl: embeddedCredsUrl,
        whatsappUsername: "admin",
        whatsappPassword: "",
        whatsappTargetPhone: "120363 0000@g.us",
      },
      { nowMs: () => 1_700_000_001_000 },
    );
    expect(embeddedResult.ok).toBe(false);
    if (!embeddedResult.ok) {
      expect(embeddedResult.errors.whatsappGatewayUrl).toBeTruthy();
      expect(embeddedResult.errors.whatsappPassword).toBeTruthy();
      expect(embeddedResult.errors.whatsappTargetPhone).toBeTruthy();
    }

    const passwordWithoutUsername = validateConfigUpdate({
      whatsappUsername: "",
      whatsappPassword: "secret-pass-123",
    });
    expect(passwordWithoutUsername.ok).toBe(false);
    if (!passwordWithoutUsername.ok) {
      expect(passwordWithoutUsername.errors.whatsappUsername).toBeTruthy();
    }

    for (const badPhone of ["120363 0000@g.us", "abc@invalid", "123", " 628123456789"]) {
      const invalidPhone = validateConfigUpdate({ whatsappTargetPhone: badPhone });
      expect(invalidPhone.ok).toBe(false);
      if (!invalidPhone.ok) {
        expect(invalidPhone.errors.whatsappTargetPhone).toBeTruthy();
      }
    }

    const enabledMissingUrlAndPhone = await updateValidatedConfig(
      storage,
      {
        whatsappEnabled: true,
        whatsappGatewayUrl: "",
        whatsappTargetPhone: "",
      },
      { nowMs: () => 1_700_000_001_100 },
    );
    expect(enabledMissingUrlAndPhone.ok).toBe(false);
    if (!enabledMissingUrlAndPhone.ok) {
      expect(enabledMissingUrlAndPhone.errors.whatsappGatewayUrl).toBeTruthy();
      expect(enabledMissingUrlAndPhone.errors.whatsappTargetPhone).toBeTruthy();
    }

    expect(fake.store.has(STORAGE_KEYS.config)).toBe(false);

    const diagnostics = await loadDiagnosticLog(storage);
    for (const entry of diagnostics) {
      expect(entry.message).not.toContain("secret-pass-123");
      expect(entry.message).not.toContain("admin:secret-pass-123");
      expect(entry.message).not.toContain(embeddedCredsUrl);
    }
  });

  it("[EDGE-CONF-04] loads pre-WhatsApp configs and healthStatus cleanly with zero recovery warnings and isolates WhatsApp credentials to chrome.storage.local", async () => {
    const validToken = "123456789:PreWhatsAppToken_012345";
    const validChatId = "-1001234567890";
    const preWhatsAppConfig = {
      monitoringEnabled: true,
      instantOrderEnabled: true,
      instantScheduleEnabled: true,
      instantScheduleDays: [1, 2, 3, 4, 5],
      instantScheduleStartTime: "08:30",
      instantScheduleEndTime: "16:30",
      sameDayEnabled: true,
      sameDayScheduleEnabled: true,
      sameDayScheduleDays: [1, 2, 3, 4, 5],
      sameDayStartTime: "13:00",
      sameDayEndTime: "14:30",
      enabledRegions: ["seller.shopee.co.id"],
      refreshIntervalSeconds: 45,
      idleGuardSeconds: 20,
      desktopNotificationsEnabled: true,
      audioAlertsEnabled: true,
      instantOrderVolume: 75,
      instantOrderRepeats: 2,
      sameDayOrderVolume: 65,
      sameDayOrderRepeats: 1,
      telegramEnabled: true,
      telegramBotToken: validToken,
      telegramChatId: validChatId,
    };

    const recovery = parseConfigWithRecovery(preWhatsAppConfig, () => 1_700_000_001_200);
    expect(recovery.recoveredFields).toEqual([]);
    expect(recovery.diagnosticEntry).toBeNull();
    expect(recovery.config.telegramEnabled).toBe(true);
    expect(recovery.config.telegramBotToken).toBe(validToken);
    expect(recovery.config.telegramChatId).toBe(validChatId);
    expect(recovery.config.refreshIntervalSeconds).toBe(45);
    expect(recovery.config.instantScheduleEnabled).toBe(true);
    expect(recovery.config.sameDayScheduleEnabled).toBe(true);
    expect(recovery.config.whatsappEnabled).toBe(false);
    expect(recovery.config.whatsappGatewayUrl).toBe("");
    expect(recovery.config.whatsappUsername).toBe("");
    expect(recovery.config.whatsappPassword).toBe("");
    expect(recovery.config.whatsappTargetPhone).toBe("");

    const preWhatsAppHealth = HealthStatusSchema.parse({
      monitoringEnabled: true,
      ordersTabOpen: true,
      sessionState: "authenticated",
      lastCheckAtMs: 1_700_000_001_200,
      lastRefreshDeferredByIdleGuard: false,
      telegram: {
        status: "healthy",
        lastAttemptAtMs: 1_700_000_001_200,
        lastSuccessAtMs: 1_700_000_001_200,
        lastErrorMessage: null,
      },
    });
    expect(preWhatsAppHealth.whatsapp).toEqual({
      status: "unconfigured",
      lastAttemptAtMs: null,
      lastSuccessAtMs: null,
      lastErrorMessage: null,
    });

    const fake = createFakeStorageArea({
      [STORAGE_KEYS.config]: preWhatsAppConfig,
    });
    const syncGet = vi.fn(async () => ({}));
    const syncSet = vi.fn(async () => undefined);
    const syncRemove = vi.fn(async () => undefined);
    vi.stubGlobal("chrome", {
      storage: {
        local: fake.area,
        sync: {
          get: syncGet,
          set: syncSet,
          remove: syncRemove,
        },
      },
    });

    const storage = createChromeLocalStorageAdapter();
    const saved = await updateValidatedConfig(storage, {
      whatsappEnabled: true,
      whatsappGatewayUrl: "https://gateway.example.com/api/send/message/",
      whatsappUsername: "admin",
      whatsappPassword: "secret-pass-123",
      whatsappTargetPhone: "120363000000000000@g.us",
    });

    expect(saved.ok).toBe(true);
    expect(await loadDiagnosticLog(storage)).toEqual([]);
    expect(fake.store.get(STORAGE_KEYS.config)).toMatchObject({
      telegramBotToken: validToken,
      telegramChatId: validChatId,
      whatsappEnabled: true,
      whatsappGatewayUrl: "https://gateway.example.com/api",
      whatsappUsername: "admin",
      whatsappPassword: "secret-pass-123",
      whatsappTargetPhone: "120363000000000000@g.us",
    });
    expect(syncGet).not.toHaveBeenCalled();
    expect(syncSet).not.toHaveBeenCalled();
    expect(syncRemove).not.toHaveBeenCalled();
  });

  it("[EDGE-CONF-05] recovers corrupted WhatsApp storage fields independently with secret-redacted diagnostics while preserving Telegram credentials", async () => {
    const validToken = "123456789:ValidSecretToken_012345";
    const validChatId = "-1001234567890";

    const fake = createFakeStorageArea({
      [STORAGE_KEYS.config]: {
        telegramEnabled: true,
        telegramBotToken: validToken,
        telegramChatId: validChatId,
        whatsappEnabled: true,
        whatsappGatewayUrl: "https://admin:secret-pass-123@gateway.example.com",
        whatsappUsername: "admin",
        whatsappPassword: "",
        whatsappTargetPhone: "120363000000000000@g.us",
      },
    });
    const storage = createChromeLocalStorageAdapter(fake.area);

    const recovered = await loadValidatedConfig(storage, { nowMs: () => 1_700_000_001_300 });
    expect(recovered.whatsappEnabled).toBe(false);
    expect(recovered.whatsappGatewayUrl).toBe("");
    expect(recovered.whatsappUsername).toBe("");
    expect(recovered.whatsappPassword).toBe("");
    expect(recovered.telegramEnabled).toBe(true);
    expect(recovered.telegramBotToken).toBe(validToken);
    expect(recovered.telegramChatId).toBe(validChatId);

    const diagnostics = await loadDiagnosticLog(storage);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      level: "warn",
      category: "config",
      timestampMs: 1_700_000_001_300,
    });
    expect(diagnostics[0]?.message).not.toContain("secret-pass-123");
    expect(diagnostics[0]?.message).not.toContain("admin:secret-pass-123");
    expect(diagnostics[0]?.message).not.toContain(validToken);

    const insecureHttpRecovery = parseConfigWithRecovery({
      telegramEnabled: true,
      telegramBotToken: validToken,
      telegramChatId: validChatId,
      whatsappEnabled: true,
      whatsappGatewayUrl: "http://remote-insecure.example.com",
      whatsappUsername: "",
      whatsappPassword: "orphan-password-123",
      whatsappTargetPhone: "bad target",
    });
    expect(insecureHttpRecovery.config.whatsappEnabled).toBe(false);
    expect(insecureHttpRecovery.config.whatsappGatewayUrl).toBe("");
    expect(insecureHttpRecovery.config.whatsappUsername).toBe("");
    expect(insecureHttpRecovery.config.whatsappPassword).toBe("");
    expect(insecureHttpRecovery.config.whatsappTargetPhone).toBe("");
    expect(insecureHttpRecovery.config.telegramBotToken).toBe(validToken);
    expect(insecureHttpRecovery.config.telegramChatId).toBe(validChatId);
    expect(insecureHttpRecovery.recoveredFields).toEqual(
      expect.arrayContaining([
        "whatsappGatewayUrl",
        "whatsappPassword",
        "whatsappTargetPhone",
        "whatsappEnabled",
      ]),
    );

    const base64Creds = Buffer.from("admin:secret-pass-123", "utf8").toString("base64");
    const redacted = redactWhatsAppSecrets(
      `HTTP 401 Unauthorized on https://admin:secret-pass-123@gateway.example.com with Authorization: Basic ${base64Creds}, pair admin:secret-pass-123, raw secret-pass-123, and Basic Authentication failed`,
      { username: "admin", password: "secret-pass-123" },
    );
    expect(redacted).not.toContain("secret-pass-123");
    expect(redacted).not.toContain("admin:secret-pass-123");
    expect(redacted).not.toContain(base64Creds);
    expect(redacted).not.toContain("Authorization: Basic");
    expect(redacted).toContain("401 Unauthorized");
    expect(redacted).toContain("Basic Authentication failed");
    expect(redacted).toContain("[REDACTED]");
  });

  it("[ERR-CONF-03][EDGE-CONF-05] blocks adversarial URL bypasses, wildcard hosts, whitespace-only Basic Auth pairs, and regex-special secret leaks", async () => {
    // Uppercase schemes/hostnames normalize cleanly
    expect(normalizeWhatsAppGatewayUrl("HTTPS://Gateway.Example.Com:8443/API/send/message///")).toBe(
      "https://gateway.example.com:8443/API",
    );
    expect(normalizeWhatsAppGatewayUrl("HTTP://LOCALHOST:3000/send/message/")).toBe(
      "http://localhost:3000",
    );

    // Adversarial URL rejections: wildcards, scheme-relative, tab-obfuscated credentials, lookalikes, queries/fragments
    for (const badUrl of [
      "https://*/*",
      "https://*.example.com/api",
      "https:gateway.example.com",
      "https::@gateway.example.com",
      "https://:\t@gateway.example.com",
      "https://user@gateway.example.com",
      "https://:pass@gateway.example.com",
      "https://gateway.example.com/api?token=secret",
      "https://gateway.example.com/api#frag",
      "https://gateway.example.com/?",
      "https://gateway.example.com/#",
      "http://127.0.0.1.evil.com",
      "http://localhost@evil.com",
      "ftp://gateway.example.com",
    ]) {
      expect(normalizeWhatsAppGatewayUrl(badUrl)).toBeNull();
      expect(extractWhatsAppGatewayOriginPattern(badUrl)).toBeNull();
    }

    // Permissions adapter must refuse wildcard/invalid URLs without requesting https://*/*
    const requestedOrigins: string[][] = [];
    const adapter = createWhatsAppGatewayPermissionsAdapter({
      permissions: {
        async request({ origins }) {
          requestedOrigins.push(origins);
          return true;
        },
        async contains() {
          return false;
        },
        async getAll() {
          return { origins: [] };
        },
      },
    });
    expect(await adapter.requestWhatsAppGatewayOrigin("https://*/*")).toEqual({
      granted: false,
      originPattern: null,
    });
    expect(await adapter.requestWhatsAppGatewayOrigin("https://*.example.com")).toEqual({
      granted: false,
      originPattern: null,
    });
    expect(requestedOrigins).toEqual([]);

    // Whitespace-only password paired with username must be rejected and recovered
    const whitespacePasswordPair = validateConfigUpdate({
      whatsappUsername: "admin",
      whatsappPassword: "   ",
    });
    expect(whitespacePasswordPair.ok).toBe(false);
    if (!whitespacePasswordPair.ok) {
      expect(whitespacePasswordPair.errors.whatsappPassword).toBeTruthy();
    }

    const whitespaceUsernamePair = validateConfigUpdate({
      whatsappUsername: "   ",
      whatsappPassword: "secret-pass-123",
    });
    expect(whitespaceUsernamePair.ok).toBe(false);
    if (!whitespaceUsernamePair.ok) {
      expect(whitespaceUsernamePair.errors.whatsappUsername).toBeTruthy();
    }

    const recoveredWhitespacePair = parseConfigWithRecovery({
      whatsappEnabled: true,
      whatsappGatewayUrl: "https://gateway.example.com",
      whatsappUsername: "admin",
      whatsappPassword: "   ",
      whatsappTargetPhone: "120363000000000000@g.us",
    });
    expect(recoveredWhitespacePair.config.whatsappUsername).toBe("");
    expect(recoveredWhitespacePair.config.whatsappPassword).toBe("");
    expect(recoveredWhitespacePair.recoveredFields).toEqual(
      expect.arrayContaining(["whatsappUsername", "whatsappPassword"]),
    );

    // Regex-special characters and JSON-quoted Authorization headers redact cleanly
    const specialSecret = "p@$$w0rd.*[123]+?";
    const specialBase64 = Buffer.from(`admin:${specialSecret}`, "utf8").toString("base64");
    const redactedSpecial = redactWhatsAppSecrets(
      `{"Authorization": "Basic ${specialBase64}", "err": "${specialSecret}", "url": "https://admin:${specialSecret}@gateway.example.com"}`,
      { username: "admin", password: specialSecret },
    );
    expect(redactedSpecial).not.toContain(specialSecret);
    expect(redactedSpecial).not.toContain(specialBase64);
    expect(redactedSpecial).toContain('"Authorization": "[REDACTED]"');
  });

  it("shares encodeUtf8Base64, hasValidWhatsAppSettings, collectWhatsAppSecretTokens, and RedactionSecrets across config and contracts", async () => {
    const utf8Pair = "ops user:rahasia🔐123";
    expect(encodeUtf8Base64(utf8Pair)).toBe(Buffer.from(utf8Pair, "utf8").toString("base64"));

    expect(
      hasValidWhatsAppSettings({
        ...DEFAULT_EXTENSION_CONFIG,
        whatsappGatewayUrl: "https://gateway.example.com",
        whatsappTargetPhone: "120363000000000000@g.us",
        whatsappUsername: "admin",
        whatsappPassword: "secret-password",
      }),
    ).toBe(true);
    expect(
      hasValidWhatsAppSettings({
        ...DEFAULT_EXTENSION_CONFIG,
        whatsappGatewayUrl: "https://gateway.example.com",
        whatsappTargetPhone: "120363000000000000@g.us",
        whatsappUsername: "admin",
        whatsappPassword: "   ",
      }),
    ).toBe(false);
    expect(
      hasValidWhatsAppSettings({
        ...DEFAULT_EXTENSION_CONFIG,
        whatsappGatewayUrl: "http://gateway.example.com",
        whatsappTargetPhone: "120363000000000000@g.us",
      }),
    ).toBe(false);

    const extractedTokens = collectWhatsAppSecretTokens({
      username: "ops user",
      password: "my secret",
    });
    expect(extractedTokens.has("ops user:my secret")).toBe(true);
    expect(extractedTokens.has("ops%20user:my%20secret")).toBe(true);
    expect(extractedTokens.has(encodeUtf8Base64("ops user:my secret"))).toBe(true);
    expect(extractedTokens.has("my secret")).toBe(true);

    const { area } = createFakeStorageArea();
    const storage = createChromeLocalStorageAdapter(area);
    const botToken = "123456789:ABCDEFGHijklmnopQRSTUV";
    const entries = await appendDiagnosticLog(
      storage,
      {
        id: "diag-redaction-1",
        timestampMs: 1_700_000_000_000,
        level: "error",
        category: "config",
        message: `Failed bot=${botToken} with creds ops user:my secret`,
      },
      {
        botToken,
        whatsappSecrets: { username: "ops user", password: "my secret" },
      },
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.message).not.toContain(botToken);
    expect(entries[0]?.message).not.toContain("my secret");
    expect(entries[0]?.message).toContain("[REDACTED]");
  });
});
