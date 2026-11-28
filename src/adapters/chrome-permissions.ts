import type { LocalStorageAdapter } from "./chrome-storage.js";
import { loadValidatedConfig, updateValidatedConfig } from "../core/config.js";
import {
  DEFAULT_SELLER_REGION_ID,
  extractWhatsAppGatewayOriginPattern,
  OPTIONAL_SELLER_REGION_IDS,
  SELLER_REGIONS,
  type ExtensionConfig,
  type SellerRegionId,
} from "../core/contracts.js";

export { extractWhatsAppGatewayOriginPattern };

export interface ChromePermissionsApi {
  request(permissions: { origins: string[] }): Promise<boolean>;
  contains(permissions: { origins: string[] }): Promise<boolean>;
  getAll(): Promise<{ origins?: string[] }>;
  remove?(permissions: { origins: string[] }): Promise<boolean>;
}

export interface RegisteredContentScriptDescriptor {
  id: string;
  matches: string[];
  js: string[];
  world?: "MAIN" | "ISOLATED";
  runAt?: "document_start" | "document_end" | "document_idle";
  persistAcrossSessions?: boolean;
}

export interface ChromeScriptingApi {
  getRegisteredContentScripts(filter?: {
    ids?: string[];
  }): Promise<Array<{ id: string; matches?: string[]; world?: "MAIN" | "ISOLATED" }>>;
  registerContentScripts(scripts: RegisteredContentScriptDescriptor[]): Promise<void>;
  unregisterContentScripts(filter?: { ids?: string[] }): Promise<void>;
}

export interface EnableRegionResult {
  granted: boolean;
  config: ExtensionConfig;
}

export interface ReconcilePermissionsResult {
  enabledRegions: SellerRegionId[];
  registeredOrigins: string[];
}

export interface SellerRegionPermissionsAdapter {
  enableSellerRegion(regionId: SellerRegionId): Promise<EnableRegionResult>;
  disableSellerRegion(regionId: SellerRegionId): Promise<ExtensionConfig>;
  reconcileSellerRegionPermissions(): Promise<ReconcilePermissionsResult>;
  getGrantedRegions(): Promise<SellerRegionId[]>;
}

function scriptIdsForRegion(regionId: SellerRegionId): [string, string] {
  return [`region-main:${regionId}`, `region-isolated:${regionId}`];
}

function buildScriptsForRegion(regionId: SellerRegionId): RegisteredContentScriptDescriptor[] {
  const [mainId, isolatedId] = scriptIdsForRegion(regionId);
  const region = SELLER_REGIONS[regionId];
  return [
    {
      id: mainId,
      matches: [region.originPattern],
      js: ["content/main-intercept.js"],
      world: "MAIN",
      runAt: "document_start",
      persistAcrossSessions: true,
    },
    {
      id: isolatedId,
      matches: [region.originPattern],
      js: ["content/isolated-bridge.js"],
      world: "ISOLATED",
      runAt: "document_start",
      persistAcrossSessions: true,
    },
  ];
}

function createDefaultChromePermissionsApi(): ChromePermissionsApi {
  return {
    request: (permissions) => chrome.permissions.request(permissions),
    contains: (permissions) => chrome.permissions.contains(permissions),
    getAll: () => chrome.permissions.getAll(),
    remove: (permissions) => chrome.permissions.remove(permissions),
  };
}

function createDefaultChromeScriptingApi(): ChromeScriptingApi {
  return {
    getRegisteredContentScripts: (filter) =>
      chrome.scripting.getRegisteredContentScripts(filter),
    registerContentScripts: (scripts) =>
      chrome.scripting.registerContentScripts(scripts),
    unregisterContentScripts: (filter) =>
      chrome.scripting.unregisterContentScripts(filter),
  };
}

async function ensureRegionScriptsRegistered(
  scripting: ChromeScriptingApi,
  regionId: SellerRegionId,
): Promise<void> {
  const ids = scriptIdsForRegion(regionId);
  const existing = await scripting.getRegisteredContentScripts({ ids });
  const existingIds = new Set(existing.map((entry) => entry.id));
  const missingScripts = buildScriptsForRegion(regionId).filter(
    (descriptor) => !existingIds.has(descriptor.id),
  );
  if (missingScripts.length > 0) {
    await scripting.registerContentScripts(missingScripts);
  }
}

async function ensureRegionScriptsUnregistered(
  scripting: ChromeScriptingApi,
  regionId: SellerRegionId,
): Promise<void> {
  const ids = scriptIdsForRegion(regionId);
  const existing = await scripting.getRegisteredContentScripts({ ids });
  if (existing.length > 0) {
    await scripting.unregisterContentScripts({
      ids: existing.map((entry) => entry.id),
    });
  }
}

export function createSellerRegionPermissionsAdapter(deps: {
  storage: LocalStorageAdapter;
  permissions?: ChromePermissionsApi;
  scripting?: ChromeScriptingApi;
  nowMs?: () => number;
}): SellerRegionPermissionsAdapter {
  const permissionsApi = deps.permissions ?? createDefaultChromePermissionsApi();
  const scriptingApi = deps.scripting ?? createDefaultChromeScriptingApi();

  async function persistEnabledRegions(
    regions: SellerRegionId[],
    currentConfig: ExtensionConfig,
  ): Promise<ExtensionConfig> {
    const normalized = Array.from(
      new Set<SellerRegionId>([DEFAULT_SELLER_REGION_ID, ...regions]),
    );
    const sameLength = normalized.length === currentConfig.enabledRegions.length;
    const sameSet =
      sameLength &&
      normalized.every((region) => currentConfig.enabledRegions.includes(region));
    if (sameSet) {
      return currentConfig;
    }
    const updated = await updateValidatedConfig(
      deps.storage,
      { enabledRegions: normalized },
      { nowMs: deps.nowMs },
    );
    return updated.ok ? updated.config : currentConfig;
  }

  async function resolveGrantedOriginsSet(): Promise<Set<string>> {
    const all = await permissionsApi.getAll();
    const granted = new Set<string>(all.origins ?? []);
    granted.add(SELLER_REGIONS[DEFAULT_SELLER_REGION_ID].originPattern);
    return granted;
  }

  return {
    async enableSellerRegion(regionId: SellerRegionId): Promise<EnableRegionResult> {
      const currentConfig = await loadValidatedConfig(deps.storage, {
        nowMs: deps.nowMs,
      });

      if (regionId === DEFAULT_SELLER_REGION_ID) {
        const config = await persistEnabledRegions(
          [...currentConfig.enabledRegions, DEFAULT_SELLER_REGION_ID],
          currentConfig,
        );
        return { granted: true, config };
      }

      const region = SELLER_REGIONS[regionId];
      const granted = await permissionsApi.request({
        origins: [region.originPattern],
      });

      if (!granted) {
        await ensureRegionScriptsUnregistered(scriptingApi, regionId);
        const filtered = currentConfig.enabledRegions.filter((id) => id !== regionId);
        const config = await persistEnabledRegions(filtered, currentConfig);
        return { granted: false, config };
      }

      await ensureRegionScriptsRegistered(scriptingApi, regionId);
      const config = await persistEnabledRegions(
        [...currentConfig.enabledRegions, regionId],
        currentConfig,
      );
      return { granted: true, config };
    },

    async disableSellerRegion(regionId: SellerRegionId): Promise<ExtensionConfig> {
      const currentConfig = await loadValidatedConfig(deps.storage, {
        nowMs: deps.nowMs,
      });
      if (regionId === DEFAULT_SELLER_REGION_ID) {
        return currentConfig;
      }

      await ensureRegionScriptsUnregistered(scriptingApi, regionId);
      const filtered = currentConfig.enabledRegions.filter((id) => id !== regionId);
      return persistEnabledRegions(filtered, currentConfig);
    },

    async reconcileSellerRegionPermissions(): Promise<ReconcilePermissionsResult> {
      const currentConfig = await loadValidatedConfig(deps.storage, {
        nowMs: deps.nowMs,
      });
      const grantedOrigins = await resolveGrantedOriginsSet();

      const nextEnabled: SellerRegionId[] = [DEFAULT_SELLER_REGION_ID];
      const registeredOrigins: string[] = [];

      for (const regionId of OPTIONAL_SELLER_REGION_IDS) {
        const originPattern = SELLER_REGIONS[regionId].originPattern;
        const isGranted =
          grantedOrigins.has(originPattern) &&
          (await permissionsApi.contains({ origins: [originPattern] }));
        const isConfigured = currentConfig.enabledRegions.includes(regionId);

        if (isGranted && isConfigured) {
          await ensureRegionScriptsRegistered(scriptingApi, regionId);
          nextEnabled.push(regionId);
          registeredOrigins.push(originPattern);
        } else {
          await ensureRegionScriptsUnregistered(scriptingApi, regionId);
        }
      }

      const config = await persistEnabledRegions(nextEnabled, currentConfig);
      return {
        enabledRegions: config.enabledRegions,
        registeredOrigins,
      };
    },

    async getGrantedRegions(): Promise<SellerRegionId[]> {
      const grantedOrigins = await resolveGrantedOriginsSet();
      const result: SellerRegionId[] = [DEFAULT_SELLER_REGION_ID];
      for (const regionId of OPTIONAL_SELLER_REGION_IDS) {
        if (grantedOrigins.has(SELLER_REGIONS[regionId].originPattern)) {
          result.push(regionId);
        }
      }
      return result;
    },
  };
}

export interface WhatsAppGatewayPermissionResult {
  granted: boolean;
  originPattern: string | null;
}

export interface WhatsAppGatewayPermissionsAdapter {
  extractWhatsAppGatewayOriginPattern(gatewayUrl: string): string | null;
  requestWhatsAppGatewayOrigin(gatewayUrl: string): Promise<WhatsAppGatewayPermissionResult>;
  hasWhatsAppGatewayOrigin(gatewayUrl: string): Promise<boolean>;
}

export function createWhatsAppGatewayPermissionsAdapter(deps: {
  permissions?: ChromePermissionsApi;
} = {}): WhatsAppGatewayPermissionsAdapter {
  const permissionsApi = deps.permissions ?? createDefaultChromePermissionsApi();

  return {
    extractWhatsAppGatewayOriginPattern,

    async requestWhatsAppGatewayOrigin(
      gatewayUrl: string,
    ): Promise<WhatsAppGatewayPermissionResult> {
      const originPattern = extractWhatsAppGatewayOriginPattern(gatewayUrl);
      if (originPattern === null) {
        return { granted: false, originPattern: null };
      }
      const granted = await permissionsApi.request({ origins: [originPattern] });
      return { granted, originPattern };
    },

    async hasWhatsAppGatewayOrigin(gatewayUrl: string): Promise<boolean> {
      const originPattern = extractWhatsAppGatewayOriginPattern(gatewayUrl);
      if (originPattern === null) {
        return false;
      }
      return permissionsApi.contains({ origins: [originPattern] });
    },
  };
}
