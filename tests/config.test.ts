import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createSellerRegionPermissionsAdapter,
  type ChromePermissionsApi,
  type ChromeScriptingApi,
  type RegisteredContentScriptDescriptor,
} from "../src/adapters/chrome-permissions.js";
import { createChromeLocalStorageAdapter } from "../src/adapters/chrome-storage.js";
import {
  loadDiagnosticLog,
  loadValidatedConfig,
  parseConfigWithRecovery,
  updateValidatedConfig,
  validateConfigUpdate,
} from "../src/core/config.js";
import {
  classifySellerCenterTabUrl,
  DEFAULT_HEALTH_STATUS,
  DEFAULT_SELLER_REGION_ID,
  HealthStatusSchema,
  MonitoredEventSchema,
  OPTIONAL_SELLER_REGION_IDS,
  SameDayOrderEventSchema,
  SELLER_REGIONS,
  STORAGE_KEYS,
  TELEGRAM_API_ORIGIN_PATTERN,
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
    expect(manifest.optional_host_permissions).toEqual(
      OPTIONAL_SELLER_REGION_IDS.map((regionId) => SELLER_REGIONS[regionId].originPattern),
    );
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
});
