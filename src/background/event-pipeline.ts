import { z } from "zod";
import {
  createOffscreenAudioController,
  type AudioPlayCueRequest,
  type AudioPlaybackResult,
} from "../adapters/chrome-offscreen.js";
import {
  createChromeLocalStorageAdapter,
  type LocalStorageAdapter,
} from "../adapters/chrome-storage.js";
import type { TabsAdapter } from "../adapters/chrome-tabs.js";
import {
  decideAlertDispatch,
  type ActiveTabKind,
  type AlertDispatchContext,
  type TelegramDispatchPlan,
} from "../core/alert-policy.js";
import { appendDiagnosticLog, loadValidatedConfig } from "../core/config.js";
import {
  classifySellerCenterTabUrl,
  createDefaultHealthStatus,
  DEFAULT_SELLER_REGION_ID,
  HealthStatusSchema,
  isPlainRecord,
  redactBotToken,
  SELLER_REGION_IDS,
  SELLER_REGIONS,
  SellerRegionIdSchema,
  STORAGE_KEYS,
  type DetectionSource,
  type DiagnosticLogCategory,
  type DiagnosticLogEntry,
  type DiagnosticLogLevel,
  type ExtensionConfig,
  type HealthStatus,
  type IncomingChatEvent,
  type InstantOrderEvent,
  type MonitoredEvent,
  type SellerRegionId,
} from "../core/contracts.js";
import {
  evaluateChatObservation,
  evaluateOrdersBatch,
  parseDedupState,
  resetSessionBaseline,
  type DedupState,
} from "../core/dedup-engine.js";
import {
  extractSellerCenterRegion,
  parseDomFallbackSnapshot,
  parseInterceptedPayload,
  type ChatUnreadState,
  type ParsePayloadResult,
} from "../core/shopee-parser.js";
import {
  DOM_FALLBACK_RUNTIME_TYPE,
  INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
  InterceptedPayloadSchema,
} from "../content/isolated-bridge.js";
import {
  BRIDGE_PROTOCOL_SOURCE,
  BRIDGE_PROTOCOL_VERSION,
} from "../content/main-intercept.js";
import {
  createTelegramDispatcher,
  type TelegramDispatchResult,
} from "./telegram-dispatcher.js";

export interface EventPipelineNotificationChannel {
  notifyInstantOrderBatch(events: InstantOrderEvent[]): Promise<string | null>;
  notifyIncomingChat(event: IncomingChatEvent): Promise<string>;
  notifySessionExpired?(regionId?: SellerRegionId): Promise<string>;
}

export interface EventPipelineSessionCoordinator {
  pauseForSessionExpired(): Promise<void>;
  resumeAfterSessionRecovered(): Promise<unknown>;
}

export interface EventPipelineAudioChannel {
  playCue(request: AudioPlayCueRequest): Promise<AudioPlaybackResult>;
}

export interface EventPipelineTelegramChannel {
  dispatchPlans(
    plans: readonly TelegramDispatchPlan[],
  ): Promise<TelegramDispatchResult[]>;
}

export interface EventPipelineIngestOptions {
  regionId?: SellerRegionId;
  tabId?: number;
}

export interface EventPipelineDependencies {
  storage?: LocalStorageAdapter;
  notifications?: EventPipelineNotificationChannel;
  audio?: EventPipelineAudioChannel;
  telegram?: EventPipelineTelegramChannel;
  sessionCoordinator?: EventPipelineSessionCoordinator;
  tabs?: Pick<TabsAdapter, "queryTabs" | "getWindow">;
  getAlertContext?: (
    regionId: SellerRegionId,
  ) => Promise<AlertDispatchContext> | AlertDispatchContext;
  nowMs?: () => number;
}

export type EventPipelineOutcome =
  | "processed"
  | "monitoring-disabled"
  | "session-expired"
  | "ignored"
  | "storage-error";

export interface EventPipelineResult {
  outcome: EventPipelineOutcome;
  regionId: SellerRegionId;
  seededOrdersBaseline: boolean;
  seededChatBaseline: boolean;
  alertedOrders: InstantOrderEvent[];
  alertedChats: IncomingChatEvent[];
  errorMessage?: string;
}

export interface EventPipeline {
  ingestInterceptedPayload(
    envelope: unknown,
    options?: EventPipelineIngestOptions,
  ): Promise<EventPipelineResult>;
  ingestDomSnapshot(
    snapshot: unknown,
    options?: EventPipelineIngestOptions,
  ): Promise<EventPipelineResult>;
  ingestRuntimeMessage(
    message: unknown,
    options?: EventPipelineIngestOptions,
  ): Promise<EventPipelineResult>;
  reportSessionExpired(
    regionId?: SellerRegionId,
    reason?: string,
  ): Promise<EventPipelineResult>;
  resetSessionBaselines(regions?: readonly SellerRegionId[]): Promise<void>;
}

const NON_ORDER_DIAGNOSTIC_CODES = new Set([
  "EMPTY_PAYLOAD",
  "INVALID_ENVELOPE",
  "EMPTY_BODY",
  "MALFORMED_JSON",
  "INVALID_PAYLOAD_ROOT",
  "NON_SHOPEE_ORIGIN",
  "NON_TO_PROCESS_VIEW",
  "NON_TO_PROCESS_TAB",
  "UNRECOGNIZED_ORDER_SCHEMA",
  "INVALID_ORDER_LIST",
  "INVALID_DOM_SNAPSHOT",
]);

const RuntimeBridgeMessageSchema = z.discriminatedUnion("type", [
  z.object({
    source: z.literal(BRIDGE_PROTOCOL_SOURCE),
    protocolVersion: z.literal(BRIDGE_PROTOCOL_VERSION),
    type: z.literal(INTERCEPTED_PAYLOAD_RUNTIME_TYPE),
    payload: InterceptedPayloadSchema,
  }),
  z.object({
    source: z.literal(BRIDGE_PROTOCOL_SOURCE),
    protocolVersion: z.literal(BRIDGE_PROTOCOL_VERSION),
    type: z.literal(DOM_FALLBACK_RUNTIME_TYPE),
    payload: z.record(z.unknown()),
  }),
]);

function toSafeNowMs(nowMs: () => number): number {
  const raw = nowMs();
  if (!Number.isFinite(raw) || raw < 0) {
    return 0;
  }
  return Math.trunc(raw);
}

function resolveRegionStorageKey(regionId: SellerRegionId): string {
  return regionId === DEFAULT_SELLER_REGION_ID
    ? STORAGE_KEYS.dedupState
    : `${STORAGE_KEYS.dedupState}:${regionId}`;
}

function extractRegionFromUrls(
  urls: ReadonlyArray<unknown>,
): SellerRegionId | null {
  for (const candidate of urls) {
    if (typeof candidate !== "string" || candidate.trim().length === 0) {
      continue;
    }
    const region = extractSellerCenterRegion(candidate);
    if (region) {
      return region;
    }
  }
  return null;
}

function resolveRegionIdFromInput(
  input: unknown,
  explicitRegionId?: SellerRegionId,
): SellerRegionId {
  if (explicitRegionId) {
    const parsedExplicit = SellerRegionIdSchema.safeParse(explicitRegionId);
    if (parsedExplicit.success) {
      return parsedExplicit.data;
    }
  }

  if (isPlainRecord(input)) {
    const parsedField = SellerRegionIdSchema.safeParse(input["regionId"]);
    if (parsedField.success) {
      return parsedField.data;
    }
    const inferred = extractRegionFromUrls([
      input["url"],
      input["pageUrl"],
      input["requestUrl"],
    ]);
    if (inferred) {
      return inferred;
    }
  }

  return DEFAULT_SELLER_REGION_ID;
}

function dedupStatesEqual(left: DedupState, right: DedupState): boolean {
  if (
    left.ordersBaselineSeeded !== right.ordersBaselineSeeded ||
    left.baselineUnreadCount !== right.baselineUnreadCount ||
    left.lastChatAlertAtMs !== right.lastChatAlertAtMs ||
    (left.lastChatMessageId ?? null) !== (right.lastChatMessageId ?? null) ||
    left.seenOrders.length !== right.seenOrders.length
  ) {
    return false;
  }

  for (let index = 0; index < left.seenOrders.length; index += 1) {
    const a = left.seenOrders[index];
    const b = right.seenOrders[index];
    if (!a || !b || a.orderSn !== b.orderSn || a.recordedAtMs !== b.recordedAtMs) {
      return false;
    }
  }

  return true;
}

function shouldEvaluateOrders(
  sourceKind: "intercepted" | "dom",
  rawInput: unknown,
  parseResult: ParsePayloadResult,
  orderEvents: readonly InstantOrderEvent[],
): boolean {
  if (parseResult.sessionExpired) {
    return false;
  }
  if (orderEvents.length > 0) {
    return true;
  }
  if (parseResult.diagnostics.some((diag) => NON_ORDER_DIAGNOSTIC_CODES.has(diag.code))) {
    return false;
  }
  if (sourceKind === "intercepted") {
    return parseResult.trackedUnreadCount === undefined;
  }
  if (!isPlainRecord(rawInput)) {
    return false;
  }
  return rawInput["rows"] !== undefined || rawInput["orders"] !== undefined || rawInput["pageText"] !== undefined;
}

function alignEventRegion<T extends MonitoredEvent>(
  event: T,
  regionId: SellerRegionId,
): T {
  if (event.regionId === regionId) {
    return event;
  }
  return {
    ...event,
    regionId,
  };
}

function attachFallbackRegionToInput(
  rawInput: unknown,
  regionId: SellerRegionId,
): unknown {
  if (!isPlainRecord(rawInput) || rawInput["regionId"] !== undefined) {
    return rawInput;
  }
  return {
    ...rawInput,
    regionId,
  };
}

function buildEmptyResult(
  outcome: EventPipelineOutcome,
  regionId: SellerRegionId,
  errorMessage?: string,
): EventPipelineResult {
  return {
    outcome,
    regionId,
    seededOrdersBaseline: false,
    seededChatBaseline: false,
    alertedOrders: [],
    alertedChats: [],
    ...(errorMessage !== undefined ? { errorMessage } : {}),
  };
}

function formatSessionExpiredTelegramMessage(regionId: SellerRegionId): string {
  const region = SELLER_REGIONS[regionId];
  return [
    "⚠️ SESI SHOPEE SELLER BERAKHIR",
    `Toko: ${region.label} (${region.id})`,
    "Pemantauan dan auto-refresh dijeda sementara.",
    `Silakan login ulang: ${region.ordersUrl}`,
  ].join("\n");
}

export function createEventPipeline(
  deps: EventPipelineDependencies = {},
): EventPipeline {
  const storage = deps.storage ?? createChromeLocalStorageAdapter();
  const rawNowMs = deps.nowMs ?? (() => Date.now());
  const nowMs = () => toSafeNowMs(rawNowMs);
  const audio = deps.audio ?? createOffscreenAudioController({ storage, nowMs });
  const telegram = deps.telegram ?? createTelegramDispatcher({ storage, nowMs });
  const notifications = deps.notifications;
  const sessionCoordinator = deps.sessionCoordinator;

  const regionQueues = new Map<SellerRegionId, Promise<void>>();
  let sharedStorageQueue: Promise<void> = Promise.resolve();
  let diagnosticSequence = 0;

  function enqueueForRegion<T>(
    regionId: SellerRegionId,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = regionQueues.get(regionId) ?? Promise.resolve();
    const next = previous.then(task, task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    regionQueues.set(regionId, tail);
    void tail.finally(() => {
      if (regionQueues.get(regionId) === tail) {
        regionQueues.delete(regionId);
      }
    });
    return next;
  }

  function enqueueSharedStorage<T>(task: () => Promise<T>): Promise<T> {
    const next = sharedStorageQueue.then(task, task);
    sharedStorageQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function recordDiagnostic(
    level: DiagnosticLogLevel,
    category: DiagnosticLogCategory,
    message: string,
    botToken?: string,
    entryOverride?: DiagnosticLogEntry,
  ): Promise<void> {
    const timestampMs = toSafeNowMs(nowMs);
    diagnosticSequence += 1;
    const entry: DiagnosticLogEntry = entryOverride ?? {
      id: `pipe-${timestampMs}-${diagnosticSequence}-${Math.random().toString(36).slice(2, 8)}`,
      timestampMs,
      level,
      category,
      message: redactBotToken(message, botToken),
    };
    try {
      await enqueueSharedStorage(async () => {
        await appendDiagnosticLog(storage, entry, botToken);
      });
    } catch {
      // Diagnostic persistence failure must never crash ingestion or leak unhandled rejections.
    }
  }

  async function readCurrentHealthUnsafe(monitoringEnabled: boolean): Promise<HealthStatus> {
    const raw = await storage.get(STORAGE_KEYS.healthStatus);
    const parsed = HealthStatusSchema.safeParse(raw);
    return parsed.success
      ? parsed.data
      : createDefaultHealthStatus(monitoringEnabled);
  }

  async function resetRegionBaselineUnsafe(regionId: SellerRegionId): Promise<void> {
    const dedupKey = resolveRegionStorageKey(regionId);
    let rawDedup: unknown;
    try {
      rawDedup = await storage.get(dedupKey);
    } catch {
      return;
    }
    if (rawDedup === undefined) {
      return;
    }
    const parsed = parseDedupState(rawDedup, nowMs());
    const resetState = resetSessionBaseline(parsed.state);
    if (parsed.recovered || !dedupStatesEqual(parsed.state, resetState)) {
      try {
        await storage.set(dedupKey, resetState);
      } catch {
        // Non-fatal during pause/resume baseline reset.
      }
    }
  }

  async function updateHealthTimestamp(
    config: ExtensionConfig,
    timestampMs: number,
  ): Promise<void> {
    try {
      await enqueueSharedStorage(async () => {
        const current = await readCurrentHealthUnsafe(config.monitoringEnabled);
        const nextHealth: HealthStatus = {
          ...current,
          monitoringEnabled: config.monitoringEnabled,
          lastCheckAtMs: timestampMs,
        };
        await storage.set(STORAGE_KEYS.healthStatus, nextHealth);
      });
    } catch {
      // Health update errors should not mask successful event processing.
    }
  }

  async function handleSessionExpiredTransition(
    config: ExtensionConfig,
    regionId: SellerRegionId,
    timestampMs: number,
    reason: string,
  ): Promise<void> {
    let shouldEmitAlert = false;

    try {
      await enqueueSharedStorage(async () => {
        const current = await readCurrentHealthUnsafe(config.monitoringEnabled);
        const alreadyExpired = current.sessionState === "expired";
        shouldEmitAlert = !alreadyExpired;

        const nextHealth: HealthStatus = {
          ...current,
          monitoringEnabled: config.monitoringEnabled,
          sessionState: "expired",
          lastCheckAtMs: timestampMs,
        };
        await storage.set(STORAGE_KEYS.healthStatus, nextHealth);

        if (sessionCoordinator) {
          await sessionCoordinator.pauseForSessionExpired();
          const refreshed = await readCurrentHealthUnsafe(config.monitoringEnabled);
          await storage.set(STORAGE_KEYS.healthStatus, {
            ...refreshed,
            monitoringEnabled: config.monitoringEnabled,
            sessionState: "expired",
            lastCheckAtMs: timestampMs,
          });
        }
      });
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      await recordDiagnostic(
        "error",
        "session",
        `Failed to persist expired session state (${reason}): ${detail}`,
        config.telegramBotToken,
      );
      return;
    }

    if (!shouldEmitAlert) {
      return;
    }

    await recordDiagnostic(
      "warn",
      "session",
      `Shopee Seller Center session expired (${reason}) for ${regionId}; auto-refresh paused until re-login.`,
      config.telegramBotToken,
    );

    const channelTasks: Array<Promise<void>> = [];
    if (notifications?.notifySessionExpired) {
      channelTasks.push(
        runIsolatedChannelTask(
          "system",
          "Desktop notification failed for Session Expired Alert",
          config.telegramBotToken,
          () => notifications.notifySessionExpired!(regionId),
        ),
      );
    }

    if (config.telegramEnabled) {
      const plan: TelegramDispatchPlan = {
        eventKind: "instant-order",
        regionId,
        text: formatSessionExpiredTelegramMessage(regionId),
        orderSns: [],
        deepLinkUrl: SELLER_REGIONS[regionId].ordersUrl,
      };
      channelTasks.push(
        runIsolatedChannelTask(
          "telegram",
          "Telegram dispatch failed for Session Expired Alert",
          config.telegramBotToken,
          () => telegram.dispatchPlans([plan]),
        ),
      );
    }

    await Promise.allSettled(channelTasks);
  }

  async function handleAuthenticatedObservation(
    config: ExtensionConfig,
    regionId: SellerRegionId,
    timestampMs: number,
  ): Promise<void> {
    let recoveredFromExpired = false;

    try {
      await enqueueSharedStorage(async () => {
        const current = await readCurrentHealthUnsafe(config.monitoringEnabled);
        if (current.sessionState === "expired") {
          recoveredFromExpired = true;
          if (sessionCoordinator) {
            await sessionCoordinator.resumeAfterSessionRecovered();
            const resumed = await readCurrentHealthUnsafe(config.monitoringEnabled);
            await storage.set(STORAGE_KEYS.healthStatus, {
              ...resumed,
              monitoringEnabled: config.monitoringEnabled,
              sessionState: "authenticated",
              lastCheckAtMs: timestampMs,
            });
          } else {
            await storage.set(STORAGE_KEYS.healthStatus, {
              ...current,
              monitoringEnabled: config.monitoringEnabled,
              sessionState: "authenticated",
              lastCheckAtMs: timestampMs,
            });
          }
          return;
        }

        if (current.sessionState === "unknown") {
          await storage.set(STORAGE_KEYS.healthStatus, {
            ...current,
            monitoringEnabled: config.monitoringEnabled,
            sessionState: "authenticated",
            lastCheckAtMs: timestampMs,
          });
        }
      });
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      await recordDiagnostic(
        "error",
        "session",
        `Failed to update authenticated session state: ${detail}`,
        config.telegramBotToken,
      );
      return;
    }

    if (recoveredFromExpired) {
      await recordDiagnostic(
        "info",
        "session",
        `Shopee Seller Center session recovered for ${regionId}; auto-refresh resumed.`,
        config.telegramBotToken,
      );
    }
  }

  async function resolveAlertContext(
    regionId: SellerRegionId,
    config: ExtensionConfig,
    timestampMs: number,
  ): Promise<AlertDispatchContext> {
    if (deps.getAlertContext) {
      const provided = await deps.getAlertContext(regionId);
      return {
        ...provided,
        nowMs: provided.nowMs ?? timestampMs,
      };
    }

    if (deps.tabs) {
      try {
        const originPatterns = config.enabledRegions.map(
          (id) => SELLER_REGIONS[id].originPattern,
        );
        const tabs = await deps.tabs.queryTabs(originPatterns);
        const activeTabs = tabs.filter((tab) => tab.active);
        if (activeTabs.length === 0) {
          return { windowFocused: false, activeTabKind: "none", nowMs: timestampMs };
        }

        let fallbackContext: AlertDispatchContext | null = null;
        for (const activeTab of activeTabs) {
          const windowInfo = await deps.tabs.getWindow(activeTab.windowId);
          const tabMatch = classifySellerCenterTabUrl(activeTab.url, config.enabledRegions);
          const classification: { kind: ActiveTabKind; regionId?: SellerRegionId } = tabMatch
            ? { kind: tabMatch.kind, regionId: tabMatch.regionId }
            : { kind: "other" };
          const candidate: AlertDispatchContext = {
            windowFocused: Boolean(windowInfo?.focused),
            activeTabKind: classification.kind,
            activeTabRegionId: classification.regionId,
            nowMs: timestampMs,
          };
          if (candidate.windowFocused) {
            if (classification.kind === "webchat" && classification.regionId === regionId) {
              return candidate;
            }
            if (!fallbackContext || !fallbackContext.windowFocused) {
              fallbackContext = candidate;
            }
          } else if (!fallbackContext) {
            fallbackContext = candidate;
          }
        }

        return (
          fallbackContext ?? {
            windowFocused: false,
            activeTabKind: "none",
            nowMs: timestampMs,
          }
        );
      } catch {
        return { windowFocused: false, activeTabKind: "none", nowMs: timestampMs };
      }
    }

    return {
      windowFocused: false,
      activeTabKind: "none",
      nowMs: timestampMs,
    };
  }

  function runIsolatedChannelTask(
    category: DiagnosticLogCategory,
    label: string,
    botToken: string,
    task: () => Promise<unknown>,
  ): Promise<void> {
    return task().then(
      () => undefined,
      async (error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        await recordDiagnostic("error", category, `${label}: ${detail}`, botToken);
      },
    );
  }

  function buildDesktopTasks(
    desktopPlans: ReturnType<typeof decideAlertDispatch>["desktop"],
    activeOrders: readonly InstantOrderEvent[],
    activeChats: readonly IncomingChatEvent[],
    botToken: string,
  ): Array<Promise<void>> {
    if (!notifications) {
      return [];
    }

    const tasks: Array<Promise<void>> = [];
    for (const desktopPlan of desktopPlans) {
      if (desktopPlan.eventKind === "instant-order") {
        const regionOrders = activeOrders.filter(
          (order) => order.regionId === desktopPlan.regionId,
        );
        if (regionOrders.length > 0) {
          tasks.push(
            runIsolatedChannelTask(
              "system",
              "Desktop notification failed for Instant Order",
              botToken,
              () => notifications.notifyInstantOrderBatch(regionOrders),
            ),
          );
        }
        continue;
      }

      const regionChats = activeChats.filter(
        (chat) => chat.regionId === desktopPlan.regionId,
      );
      const firstChat = regionChats[0];
      const lastChat = regionChats[regionChats.length - 1];
      if (!firstChat || !lastChat) {
        continue;
      }
      const combinedChat: IncomingChatEvent =
        regionChats.length === 1
          ? firstChat
          : {
              ...lastChat,
              unreadDelta: regionChats.reduce(
                (sum, chat) => sum + chat.unreadDelta,
                0,
              ),
            };
      tasks.push(
        runIsolatedChannelTask(
          "system",
          "Desktop notification failed for Incoming Chat",
          botToken,
          () => notifications.notifyIncomingChat(combinedChat),
        ),
      );
    }
    return tasks;
  }

  async function dispatchAlerts(
    eligibleEvents: readonly MonitoredEvent[],
    regionId: SellerRegionId,
    config: ExtensionConfig,
    timestampMs: number,
  ): Promise<{
    alertedOrders: InstantOrderEvent[];
    alertedChats: IncomingChatEvent[];
  }> {
    if (eligibleEvents.length === 0) {
      return { alertedOrders: [], alertedChats: [] };
    }

    const context = await resolveAlertContext(regionId, config, timestampMs);
    const plan = decideAlertDispatch(eligibleEvents, context, config);

    for (const diag of plan.diagnostics) {
      await recordDiagnostic(
        diag.level,
        diag.category,
        diag.message,
        config.telegramBotToken,
        diag,
      );
    }

    const suppressedSet = new Set<MonitoredEvent>(
      plan.suppressed.map((entry) => entry.event),
    );
    const activeOrders: InstantOrderEvent[] = [];
    const activeChats: IncomingChatEvent[] = [];

    for (const event of eligibleEvents) {
      if (suppressedSet.has(event)) {
        continue;
      }
      if (event.kind === "instant-order") {
        activeOrders.push(event);
      } else {
        activeChats.push(event);
      }
    }

    if (activeOrders.length === 0 && activeChats.length === 0) {
      return { alertedOrders: [], alertedChats: [] };
    }

    const channelTasks: Array<Promise<void>> = [
      ...buildDesktopTasks(
        plan.desktop,
        activeOrders,
        activeChats,
        config.telegramBotToken,
      ),
      ...plan.audio.map((audioPlan) =>
        runIsolatedChannelTask(
          "audio",
          "Audio alert failed",
          config.telegramBotToken,
          () =>
            audio.playCue({
              cue: audioPlan.asset,
              volumePercent: audioPlan.volumePercent,
              repeatCount: audioPlan.repeatCount,
            }),
        ),
      ),
    ];

    if (plan.telegram.length > 0) {
      channelTasks.push(
        runIsolatedChannelTask(
          "telegram",
          "Telegram dispatch failed",
          config.telegramBotToken,
          () => telegram.dispatchPlans(plan.telegram),
        ),
      );
    }

    await Promise.allSettled(channelTasks);

    return {
      alertedOrders: activeOrders,
      alertedChats: activeChats,
    };
  }

  async function processObservation(
    sourceKind: "intercepted" | "dom",
    rawInput: unknown,
    regionId: SellerRegionId,
  ): Promise<EventPipelineResult> {
    const currentNowMs = nowMs();
    let config: ExtensionConfig;
    try {
      config = await enqueueSharedStorage(() =>
        loadValidatedConfig(storage, { nowMs }),
      );
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      await recordDiagnostic(
        "error",
        "config",
        `Failed to load extension configuration from storage: ${detail}`,
      );
      return buildEmptyResult("storage-error", regionId, detail);
    }

    if (!config.monitoringEnabled) {
      await resetRegionBaselineUnsafe(regionId);
      return buildEmptyResult("monitoring-disabled", regionId);
    }

    if (!config.enabledRegions.includes(regionId)) {
      return buildEmptyResult("ignored", regionId);
    }

    const dedupKey = resolveRegionStorageKey(regionId);
    let rawDedup: unknown;
    try {
      rawDedup = await storage.get(dedupKey);
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      await recordDiagnostic(
        "error",
        "dedup",
        `Failed to load deduplication state from storage: ${detail}`,
        config.telegramBotToken,
      );
      return buildEmptyResult("storage-error", regionId, detail);
    }

    const parsedDedup = parseDedupState(rawDedup, currentNowMs);
    if (parsedDedup.recovered && parsedDedup.diagnosticEntry) {
      await recordDiagnostic(
        parsedDedup.diagnosticEntry.level,
        parsedDedup.diagnosticEntry.category,
        parsedDedup.diagnosticEntry.message,
        config.telegramBotToken,
        parsedDedup.diagnosticEntry,
      );
    }

    const chatUnreadState: ChatUnreadState = {
      unreadCount: parsedDedup.state.baselineUnreadCount,
      lastMessageId: parsedDedup.state.lastChatMessageId ?? null,
    };

    const normalizedInput = attachFallbackRegionToInput(rawInput, regionId);
    const parseResult =
      sourceKind === "intercepted"
        ? parseInterceptedPayload(normalizedInput, { nowMs, chatUnreadState })
        : parseDomFallbackSnapshot(normalizedInput, { nowMs, chatUnreadState });

    if (parseResult.diagnostics.some((diag) => diag.code === "NON_SHOPEE_ORIGIN")) {
      return buildEmptyResult("ignored", regionId);
    }

    if (parseResult.sessionExpired) {
      await handleSessionExpiredTransition(
        config,
        regionId,
        currentNowMs,
        sourceKind === "intercepted" ? "http-auth-or-signin" : "dom-signin",
      );
      return buildEmptyResult("session-expired", regionId);
    }

    if (parseResult.sessionAuthenticated) {
      await handleAuthenticatedObservation(config, regionId, currentNowMs);
    }

    for (const diag of parseResult.diagnostics) {
      if (diag.level === "error") {
        await recordDiagnostic(
          "error",
          "parser",
          diag.message,
          config.telegramBotToken,
        );
      }
    }

    const orderEvents: InstantOrderEvent[] = [];
    const chatEvents: IncomingChatEvent[] = [];
    for (const event of parseResult.events) {
      const aligned = alignEventRegion(event, regionId);
      if (aligned.kind === "instant-order") {
        orderEvents.push(aligned);
      } else {
        chatEvents.push(aligned);
      }
    }

    let workingState: DedupState = parsedDedup.state;
    let seededOrdersBaseline = false;
    let seededChatBaseline = false;
    const eligibleEvents: MonitoredEvent[] = [];

    if (shouldEvaluateOrders(sourceKind, rawInput, parseResult, orderEvents)) {
      const ordersEval = evaluateOrdersBatch(workingState, orderEvents, currentNowMs);
      workingState = ordersEval.nextState;
      seededOrdersBaseline = ordersEval.seededBaseline;
      eligibleEvents.push(...ordersEval.events);
    }

    const defaultDetectionSource: DetectionSource =
      sourceKind === "intercepted" ? "network-intercept" : "dom-fallback";

    if (workingState.baselineUnreadCount === null) {
      if (
        parseResult.trackedUnreadCount !== undefined &&
        parseResult.trackedUnreadCount !== null
      ) {
        const seedChatEval = evaluateChatObservation(
          workingState,
          {
            regionId,
            unreadCount: parseResult.trackedUnreadCount,
            messageId: chatEvents[0]?.messageId ?? chatUnreadState.lastMessageId ?? undefined,
            detectionSource: chatEvents[0]?.detectionSource ?? defaultDetectionSource,
            detectedAtMs: currentNowMs,
          },
          config,
          currentNowMs,
        );
        workingState = seedChatEval.nextState;
        seededChatBaseline = seedChatEval.seededBaseline;
      }
    } else if (chatEvents.length > 0) {
      for (const chatEvent of chatEvents) {
        const chatEval = evaluateChatObservation(
          workingState,
          chatEvent,
          config,
          currentNowMs,
        );
        workingState = chatEval.nextState;
        if (chatEval.event) {
          eligibleEvents.push(chatEval.event);
        }
      }
    } else if (
      parseResult.trackedUnreadCount !== undefined &&
      parseResult.trackedUnreadCount !== null
    ) {
      const syncChatEval = evaluateChatObservation(
        workingState,
        {
          regionId,
          unreadCount: parseResult.trackedUnreadCount,
          messageId: chatUnreadState.lastMessageId ?? undefined,
          detectionSource: defaultDetectionSource,
          detectedAtMs: currentNowMs,
        },
        config,
        currentNowMs,
      );
      workingState = syncChatEval.nextState;
    }

    // Write-before-emit invariant: persist deduplication state BEFORE dispatching any alerts.
    if (parsedDedup.recovered || !dedupStatesEqual(parsedDedup.state, workingState)) {
      try {
        await storage.set(dedupKey, workingState);
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        await recordDiagnostic(
          "error",
          "dedup",
          `Failed to persist deduplication state before alert dispatch: ${detail}`,
          config.telegramBotToken,
        );
        return buildEmptyResult("storage-error", regionId, detail);
      }
    }

    const { alertedOrders, alertedChats } = await dispatchAlerts(
      eligibleEvents,
      regionId,
      config,
      currentNowMs,
    );

    await updateHealthTimestamp(config, currentNowMs);

    return {
      outcome: "processed",
      regionId,
      seededOrdersBaseline,
      seededChatBaseline,
      alertedOrders,
      alertedChats,
    };
  }

  return {
    ingestInterceptedPayload(
      envelope: unknown,
      options: EventPipelineIngestOptions = {},
    ): Promise<EventPipelineResult> {
      const regionId = resolveRegionIdFromInput(envelope, options.regionId);
      return enqueueForRegion(regionId, () =>
        processObservation("intercepted", envelope, regionId),
      );
    },

    ingestDomSnapshot(
      snapshot: unknown,
      options: EventPipelineIngestOptions = {},
    ): Promise<EventPipelineResult> {
      const regionId = resolveRegionIdFromInput(snapshot, options.regionId);
      return enqueueForRegion(regionId, () =>
        processObservation("dom", snapshot, regionId),
      );
    },

    ingestRuntimeMessage(
      message: unknown,
      options: EventPipelineIngestOptions = {},
    ): Promise<EventPipelineResult> {
      const parsed = RuntimeBridgeMessageSchema.safeParse(message);
      if (!parsed.success) {
        const regionId = resolveRegionIdFromInput(message, options.regionId);
        return Promise.resolve(buildEmptyResult("ignored", regionId));
      }

      if (parsed.data.type === INTERCEPTED_PAYLOAD_RUNTIME_TYPE) {
        const regionId = resolveRegionIdFromInput(parsed.data.payload, options.regionId);
        return enqueueForRegion(regionId, () =>
          processObservation("intercepted", parsed.data.payload, regionId),
        );
      }

      const regionId = resolveRegionIdFromInput(parsed.data.payload, options.regionId);
      return enqueueForRegion(regionId, () =>
        processObservation("dom", parsed.data.payload, regionId),
      );
    },

    reportSessionExpired(
      regionId: SellerRegionId = DEFAULT_SELLER_REGION_ID,
      reason: string = "tab-redirect-signin",
    ): Promise<EventPipelineResult> {
      const parsedRegion = SellerRegionIdSchema.safeParse(regionId);
      const safeRegion = parsedRegion.success ? parsedRegion.data : DEFAULT_SELLER_REGION_ID;
      return enqueueForRegion(safeRegion, async () => {
        const currentNowMs = nowMs();
        let config: ExtensionConfig;
        try {
          config = await enqueueSharedStorage(() =>
            loadValidatedConfig(storage, { nowMs }),
          );
        } catch (error: unknown) {
          const detail = error instanceof Error ? error.message : String(error);
          await recordDiagnostic(
            "error",
            "config",
            `Failed to load extension configuration from storage: ${detail}`,
          );
          return buildEmptyResult("storage-error", safeRegion, detail);
        }

        if (!config.monitoringEnabled) {
          return buildEmptyResult("monitoring-disabled", safeRegion);
        }
        if (!config.enabledRegions.includes(safeRegion)) {
          return buildEmptyResult("ignored", safeRegion);
        }

        await handleSessionExpiredTransition(config, safeRegion, currentNowMs, reason);
        return buildEmptyResult("session-expired", safeRegion);
      });
    },

    async resetSessionBaselines(
      regions: readonly SellerRegionId[] = SELLER_REGION_IDS,
    ): Promise<void> {
      await Promise.all(
        regions.map((regionId) =>
          enqueueForRegion(regionId, () => resetRegionBaselineUnsafe(regionId)),
        ),
      );
    },
  };
}
