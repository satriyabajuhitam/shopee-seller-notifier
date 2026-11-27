import { createAlarmsAdapter, type AlarmsAdapter } from "../adapters/chrome-alarms.js";
import {
  createChromeLocalStorageAdapter,
  type LocalStorageAdapter,
} from "../adapters/chrome-storage.js";
import {
  createChromeActionBadgeAdapter,
  createChromeTabsAdapter,
  type ActionBadgeAdapter,
  type TabsAdapter,
  type TrackedTabInfo,
} from "../adapters/chrome-tabs.js";
import { appendDiagnosticLog, loadValidatedConfig } from "../core/config.js";
import {
  classifySellerCenterTabUrl,
  CONFIG_BOUNDS,
  createDefaultHealthStatus,
  DEFAULT_SELLER_REGION_ID,
  HealthStatusSchema,
  SELLER_REGIONS,
  STORAGE_KEYS,
  type ExtensionConfig,
  type HealthStatus,
} from "../core/contracts.js";
import { evaluateMonitoringSchedule } from "../core/monitoring-schedule.js";

export const ORDERS_REFRESH_ALARM_PREFIX = "orders-refresh:" as const;
export const SCHEDULE_BOUNDARY_ALARM_NAME =
  "orders-refresh:schedule-boundary" as const;
export const REFRESH_JITTER_MS = 5_000 as const;
export const MIN_REFRESH_INTERVAL_SECONDS = CONFIG_BOUNDS.refreshIntervalSeconds.min;
export const DEFAULT_QUICK_OPEN_ORDERS_URL =
  SELLER_REGIONS[DEFAULT_SELLER_REGION_ID].ordersUrl;

const MISSING_TAB_BADGE_TEXT = "!" as const;
const MISSING_TAB_BADGE_COLOR = "#D97706" as const;
const SESSION_EXPIRED_BADGE_TEXT = "!" as const;
const SESSION_EXPIRED_BADGE_COLOR = "#DC2626" as const;

export interface TabRefreshEvaluation {
  monitoringEnabled: boolean;
  ordersTabOpen: boolean;
  anyTierActive: boolean;
  protectedTabIds: number[];
  trackedOrdersTabIds: number[];
  scheduledAlarmName: string | null;
  scheduledTargetTabId: number | null;
  nextRefreshAtMs: number | null;
  scheduledBoundaryAlarmName: string | null;
  nextBoundaryWakeupAtMs: number | null;
  missingOrdersTabWarning: boolean;
  warningMessage: string | null;
  quickOpenOrdersUrl: string;
  badgeText: string;
  healthStatus: HealthStatus;
}

export type HandleRefreshAlarmResult =
  | { outcome: "ignored" }
  | { outcome: "monitoring-disabled"; evaluation: TabRefreshEvaluation }
  | { outcome: "paused-session-expired"; evaluation: TabRefreshEvaluation }
  | { outcome: "paused-outside-schedule"; evaluation: TabRefreshEvaluation }
  | { outcome: "missing-orders-tab"; evaluation: TabRefreshEvaluation }
  | { outcome: "reloaded"; tabId: number; evaluation: TabRefreshEvaluation }
  | {
      outcome: "deferred-idle-guard";
      tabId: number;
      remainingIdleGuardMs: number;
      nextCheckAtMs: number;
      evaluation: TabRefreshEvaluation;
    }
  | {
      outcome: "tab-closed-fallback";
      closedTabId: number;
      fallbackTabId: number;
      evaluation: TabRefreshEvaluation;
    }
  | {
      outcome: "tab-closed-missing-warning";
      closedTabId: number;
      evaluation: TabRefreshEvaluation;
    }
  | {
      outcome: "tab-not-orders";
      tabId: number;
      evaluation: TabRefreshEvaluation;
    };

export interface TabRefreshCoordinatorDependencies {
  storage?: LocalStorageAdapter;
  tabs?: TabsAdapter;
  alarms?: AlarmsAdapter;
  badge?: ActionBadgeAdapter;
  nowMs?: () => number;
  random?: () => number;
}

export interface TabRefreshCoordinator {
  registerAndSchedule(): Promise<TabRefreshEvaluation>;
  evaluateHealth(): Promise<TabRefreshEvaluation>;
  handleAlarm(alarmName: string): Promise<HandleRefreshAlarmResult>;
  handleTabRemoved(tabId: number): Promise<TabRefreshEvaluation>;
  recordUserInteraction(tabId: number, timestampMs?: number): void;
  getLastInteractionAtMs(tabId: number): number | null;
  getTrackedOrdersTabIds(): number[];
  pauseForSessionExpired(): Promise<void>;
  resumeAfterSessionRecovered(): Promise<TabRefreshEvaluation>;
}

function computeJitteredDelayMs(
  refreshIntervalSeconds: number,
  random: () => number,
): number {
  const safeSeconds = Math.max(
    MIN_REFRESH_INTERVAL_SECONDS,
    Math.trunc(refreshIntervalSeconds),
  );
  const baseMs = safeSeconds * 1_000;
  const rawRandom = random();
  const clampedRandom = Number.isFinite(rawRandom)
    ? Math.min(1, Math.max(0, rawRandom))
    : 0.5;
  const jitterMs = Math.round((clampedRandom * 2 - 1) * REFRESH_JITTER_MS);
  return Math.max(1_000, baseMs + jitterMs);
}

function buildAlarmName(tabId: number): string {
  return `${ORDERS_REFRESH_ALARM_PREFIX}${tabId}`;
}

function parseAlarmTargetTabId(alarmName: string): number | null {
  if (!alarmName.startsWith(ORDERS_REFRESH_ALARM_PREFIX)) {
    return null;
  }
  const rawId = alarmName.slice(ORDERS_REFRESH_ALARM_PREFIX.length);
  if (!/^\d+$/.test(rawId)) {
    return null;
  }
  const parsed = Number.parseInt(rawId, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function createTabRefreshCoordinator(
  deps: TabRefreshCoordinatorDependencies = {},
): TabRefreshCoordinator {
  const storage = deps.storage ?? createChromeLocalStorageAdapter();
  const tabs = deps.tabs ?? createChromeTabsAdapter();
  const alarms = deps.alarms ?? createAlarmsAdapter();
  const badge = deps.badge ?? createChromeActionBadgeAdapter();
  const nowMs = deps.nowMs ?? (() => Date.now());
  const random = deps.random ?? (() => Math.random());

  const trackedOrdersTabIds = new Set<number>();
  const lastInteractionByTabId = new Map<number, number>();
  let mutationChain: Promise<void> = Promise.resolve();
  let diagnosticCounter = 0;

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = mutationChain.then(fn, fn);
    mutationChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function readHealthStatus(monitoringEnabled: boolean): Promise<HealthStatus> {
    const raw = await storage.get(STORAGE_KEYS.healthStatus);
    const parsed = HealthStatusSchema.safeParse(raw);
    if (parsed.success) {
      return {
        ...parsed.data,
        monitoringEnabled,
      };
    }
    return createDefaultHealthStatus(monitoringEnabled);
  }

  async function writeHealthStatus(status: HealthStatus): Promise<void> {
    await storage.set(STORAGE_KEYS.healthStatus, status);
  }

  async function clearTabRefreshAlarms(): Promise<void> {
    const existing = await alarms.getAll();
    for (const alarm of existing) {
      if (parseAlarmTargetTabId(alarm.name) !== null) {
        await alarms.clear(alarm.name);
      }
    }
  }

  async function clearBoundaryAlarm(): Promise<void> {
    await alarms.clear(SCHEDULE_BOUNDARY_ALARM_NAME);
  }

  async function clearAllCoordinatorAlarms(): Promise<void> {
    await clearTabRefreshAlarms();
    await clearBoundaryAlarm();
  }

  async function findActiveRefreshAlarm(): Promise<{
    alarmName: string;
    targetTabId: number;
    scheduledTime: number;
  } | null> {
    const existing = await alarms.getAll();
    for (const alarm of existing) {
      const targetTabId = parseAlarmTargetTabId(alarm.name);
      if (targetTabId !== null) {
        return {
          alarmName: alarm.name,
          targetTabId,
          scheduledTime: alarm.scheduledTime,
        };
      }
    }
    return null;
  }

  async function findActiveBoundaryAlarm(): Promise<{
    alarmName: string;
    scheduledTime: number;
  } | null> {
    const existing = await alarms.get(SCHEDULE_BOUNDARY_ALARM_NAME);
    if (!existing) {
      return null;
    }
    return {
      alarmName: existing.name,
      scheduledTime: existing.scheduledTime,
    };
  }

  function resolveQuickOpenUrl(config: ExtensionConfig): string {
    const primaryRegion = config.enabledRegions[0] ?? DEFAULT_SELLER_REGION_ID;
    return SELLER_REGIONS[primaryRegion].ordersUrl;
  }

  async function scanAndProtectSellerTabs(
    config: ExtensionConfig,
    excludeTabIds?: ReadonlySet<number>,
  ): Promise<{
    protectedTabIds: number[];
    ordersTabs: TrackedTabInfo[];
  }> {
    const originPatterns = config.enabledRegions.map(
      (regionId) => SELLER_REGIONS[regionId].originPattern,
    );
    const matchingTabs = await tabs.queryTabs(originPatterns);

    const protectedTabIds: number[] = [];
    const ordersTabs: TrackedTabInfo[] = [];

    for (const tab of matchingTabs) {
      if (excludeTabIds?.has(tab.id)) {
        continue;
      }
      const classification = classifySellerCenterTabUrl(tab.url, config.enabledRegions);
      if (!classification) {
        continue;
      }

      if (tab.autoDiscardable !== false) {
        try {
          await tabs.setAutoDiscardable(tab.id, false);
        } catch {
          // Tab may have closed concurrently during scan.
          continue;
        }
      }
      protectedTabIds.push(tab.id);

      if (classification.kind === "orders") {
        ordersTabs.push(tab);
      }
    }

    trackedOrdersTabIds.clear();
    for (const orderTab of ordersTabs) {
      trackedOrdersTabIds.add(orderTab.id);
    }

    return { protectedTabIds, ordersTabs };
  }

  function selectPreferredOrdersTab(
    ordersTabs: readonly TrackedTabInfo[],
  ): TrackedTabInfo | undefined {
    return ordersTabs.find((tab) => tab.active) ?? ordersTabs[0];
  }

  async function syncEvaluation(options: {
    scheduleIfNeeded: boolean;
    forceReschedule: boolean;
    deferredByIdleGuard?: boolean;
    overrideDelayMs?: number;
    overrideTargetTabId?: number;
    excludeTabIds?: ReadonlySet<number>;
    updateCheckTimestamp?: boolean;
  }): Promise<TabRefreshEvaluation> {
    const config = await loadValidatedConfig(storage);
    const currentNowMs = Math.max(0, Math.trunc(nowMs()));
    const scheduleEvaluation = evaluateMonitoringSchedule(config, currentNowMs);
    const quickOpenOrdersUrl = resolveQuickOpenUrl(config);
    const currentHealth = await readHealthStatus(config.monitoringEnabled);

    const { protectedTabIds, ordersTabs } =
      await scanAndProtectSellerTabs(config, options.excludeTabIds);

    const ordersTabOpen = ordersTabs.length > 0;
    const sessionExpired = currentHealth.sessionState === "expired";
    const missingOrdersTabWarning = config.monitoringEnabled && !ordersTabOpen;

    let scheduledAlarmName: string | null = null;
    let scheduledTargetTabId: number | null = null;
    let nextRefreshAtMs: number | null = null;
    let scheduledBoundaryAlarmName: string | null = null;
    let nextBoundaryWakeupAtMs: number | null = null;

    if (!config.monitoringEnabled || sessionExpired || !ordersTabOpen) {
      await clearAllCoordinatorAlarms();
    } else if (!scheduleEvaluation.anyTierActive) {
      if (scheduleEvaluation.nextBoundaryMs === null) {
        await clearAllCoordinatorAlarms();
      } else if (options.scheduleIfNeeded) {
        await clearTabRefreshAlarms();
        const existingBoundary = options.forceReschedule
          ? null
          : await findActiveBoundaryAlarm();
        if (
          existingBoundary &&
          existingBoundary.scheduledTime === scheduleEvaluation.nextBoundaryMs
        ) {
          scheduledBoundaryAlarmName = existingBoundary.alarmName;
          nextBoundaryWakeupAtMs = existingBoundary.scheduledTime;
        } else {
          await clearBoundaryAlarm();
          await alarms.scheduleOnceAt(
            SCHEDULE_BOUNDARY_ALARM_NAME,
            scheduleEvaluation.nextBoundaryMs,
          );
          scheduledBoundaryAlarmName = SCHEDULE_BOUNDARY_ALARM_NAME;
          nextBoundaryWakeupAtMs = scheduleEvaluation.nextBoundaryMs;
        }
      } else {
        const existingBoundary = await findActiveBoundaryAlarm();
        if (
          existingBoundary &&
          existingBoundary.scheduledTime === scheduleEvaluation.nextBoundaryMs
        ) {
          await clearTabRefreshAlarms();
          scheduledBoundaryAlarmName = existingBoundary.alarmName;
          nextBoundaryWakeupAtMs = existingBoundary.scheduledTime;
        } else {
          // Preserve a pending refresh alarm during read-only health checks so its next tick
          // transitions cleanly to paused-outside-schedule and arms the boundary wakeup.
          const existingAlarm = await findActiveRefreshAlarm();
          if (
            existingAlarm &&
            ordersTabs.some((tab) => tab.id === existingAlarm.targetTabId)
          ) {
            scheduledAlarmName = existingAlarm.alarmName;
            scheduledTargetTabId = existingAlarm.targetTabId;
            nextRefreshAtMs = existingAlarm.scheduledTime;
          }
        }
      }
    } else if (options.scheduleIfNeeded) {
      await clearBoundaryAlarm();
      const existingAlarm = options.forceReschedule
        ? null
        : await findActiveRefreshAlarm();

      if (
        existingAlarm &&
        ordersTabs.some((tab) => tab.id === existingAlarm.targetTabId)
      ) {
        scheduledAlarmName = existingAlarm.alarmName;
        scheduledTargetTabId = existingAlarm.targetTabId;
        nextRefreshAtMs = existingAlarm.scheduledTime;
      } else {
        await clearTabRefreshAlarms();
        const preferredTab =
          (options.overrideTargetTabId !== undefined
            ? ordersTabs.find((tab) => tab.id === options.overrideTargetTabId)
            : undefined) ?? selectPreferredOrdersTab(ordersTabs);

        if (preferredTab) {
          const delayMs =
            options.overrideDelayMs !== undefined
              ? Math.max(0, Math.trunc(options.overrideDelayMs))
              : computeJitteredDelayMs(config.refreshIntervalSeconds, random);
          const alarmName = buildAlarmName(preferredTab.id);
          await alarms.scheduleInMs(alarmName, delayMs, currentNowMs);
          scheduledAlarmName = alarmName;
          scheduledTargetTabId = preferredTab.id;
          nextRefreshAtMs = currentNowMs + delayMs;
        }
      }
    } else {
      const existingAlarm = await findActiveRefreshAlarm();
      if (
        existingAlarm &&
        ordersTabs.some((tab) => tab.id === existingAlarm.targetTabId)
      ) {
        await clearBoundaryAlarm();
        scheduledAlarmName = existingAlarm.alarmName;
        scheduledTargetTabId = existingAlarm.targetTabId;
        nextRefreshAtMs = existingAlarm.scheduledTime;
      } else {
        // Preserve a pending boundary wakeup alarm until it fires if no refresh alarm exists yet.
        const existingBoundary = await findActiveBoundaryAlarm();
        if (existingBoundary) {
          scheduledBoundaryAlarmName = existingBoundary.alarmName;
          nextBoundaryWakeupAtMs = existingBoundary.scheduledTime;
        }
      }
    }

    let badgeText = "";
    let warningMessage: string | null = null;

    if (sessionExpired) {
      badgeText = SESSION_EXPIRED_BADGE_TEXT;
      warningMessage = "Shopee Seller Center session expired. Please sign in again.";
      await badge.setWarningBadge(
        SESSION_EXPIRED_BADGE_TEXT,
        SESSION_EXPIRED_BADGE_COLOR,
        warningMessage,
      );
    } else if (missingOrdersTabWarning) {
      badgeText = MISSING_TAB_BADGE_TEXT;
      warningMessage = `No Shopee Orders Monitored Tab is open. Open ${quickOpenOrdersUrl}`;
      await badge.setWarningBadge(
        MISSING_TAB_BADGE_TEXT,
        MISSING_TAB_BADGE_COLOR,
        warningMessage,
      );
    } else {
      await badge.clearBadge("Shopee Seller Notifier");
    }

    const updatedHealth: HealthStatus = {
      ...currentHealth,
      monitoringEnabled: config.monitoringEnabled,
      ordersTabOpen,
      lastCheckAtMs:
        options.updateCheckTimestamp === false
          ? currentHealth.lastCheckAtMs
          : currentNowMs,
      lastRefreshDeferredByIdleGuard:
        options.deferredByIdleGuard ?? currentHealth.lastRefreshDeferredByIdleGuard,
      tierSchedules: {
        instant: scheduleEvaluation.instant,
        sameDay: scheduleEvaluation.sameDay,
      },
    };
    await writeHealthStatus(updatedHealth);

    return {
      monitoringEnabled: config.monitoringEnabled,
      ordersTabOpen,
      anyTierActive: scheduleEvaluation.anyTierActive,
      protectedTabIds,
      trackedOrdersTabIds: ordersTabs.map((tab) => tab.id),
      scheduledAlarmName,
      scheduledTargetTabId,
      nextRefreshAtMs,
      scheduledBoundaryAlarmName,
      nextBoundaryWakeupAtMs,
      missingOrdersTabWarning,
      warningMessage,
      quickOpenOrdersUrl,
      badgeText,
      healthStatus: updatedHealth,
    };
  }

  async function getRemainingIdleGuardMs(
    targetTab: TrackedTabInfo,
    currentNowMs: number,
    idleGuardSeconds: number,
  ): Promise<number | null> {
    const idleGuardWindowMs = idleGuardSeconds * 1_000;
    const lastInteractionAtMs = lastInteractionByTabId.get(targetTab.id);
    if (
      idleGuardWindowMs <= 0 ||
      !targetTab.active ||
      lastInteractionAtMs === undefined
    ) {
      return null;
    }

    const windowInfo = await tabs.getWindow(targetTab.windowId);
    if (!windowInfo?.focused) {
      return null;
    }

    const elapsedMs = currentNowMs - lastInteractionAtMs;
    if (elapsedMs >= 0 && elapsedMs < idleGuardWindowMs) {
      return idleGuardWindowMs - elapsedMs;
    }
    return null;
  }

  async function executeReloadWithIdleGuard(
    targetTab: TrackedTabInfo,
    config: ExtensionConfig,
    currentNowMs: number,
  ): Promise<HandleRefreshAlarmResult> {
    const remainingIdleGuardMs = await getRemainingIdleGuardMs(
      targetTab,
      currentNowMs,
      config.idleGuardSeconds,
    );
    if (remainingIdleGuardMs !== null) {
      const evaluation = await syncEvaluation({
        scheduleIfNeeded: true,
        forceReschedule: true,
        deferredByIdleGuard: true,
        overrideDelayMs: remainingIdleGuardMs,
        overrideTargetTabId: targetTab.id,
      });
      return {
        outcome: "deferred-idle-guard",
        tabId: targetTab.id,
        remainingIdleGuardMs,
        nextCheckAtMs: currentNowMs + remainingIdleGuardMs,
        evaluation,
      };
    }

    try {
      await tabs.reloadTab(targetTab.id);
    } catch {
      return handleClosedTargetTab(targetTab.id, true);
    }

    const evaluation = await syncEvaluation({
      scheduleIfNeeded: true,
      forceReschedule: true,
      deferredByIdleGuard: false,
      overrideTargetTabId: targetTab.id,
    });
    return {
      outcome: "reloaded",
      tabId: targetTab.id,
      evaluation,
    };
  }

  async function recordTabDiagnostic(
    level: "info" | "warn" | "error",
    message: string,
  ): Promise<void> {
    const timestampMs = Math.max(0, Math.trunc(nowMs()));
    diagnosticCounter += 1;
    await appendDiagnosticLog(storage, {
      id: `tabs-${timestampMs}-${diagnosticCounter}`,
      timestampMs,
      level,
      category: "tabs",
      message,
    });
  }

  async function handleClosedTargetTab(
    closedTabId: number,
    recordWarning: boolean,
  ): Promise<HandleRefreshAlarmResult> {
    trackedOrdersTabIds.delete(closedTabId);
    lastInteractionByTabId.delete(closedTabId);
    if (recordWarning) {
      await recordTabDiagnostic(
        "warn",
        `Orders Monitored Tab ${closedTabId} closed before scheduled refresh could complete.`,
      );
    }
    const evaluation = await syncEvaluation({
      scheduleIfNeeded: true,
      forceReschedule: true,
      deferredByIdleGuard: false,
      excludeTabIds: new Set([closedTabId]),
    });
    if (evaluation.scheduledTargetTabId !== null) {
      return {
        outcome: "tab-closed-fallback",
        closedTabId,
        fallbackTabId: evaluation.scheduledTargetTabId,
        evaluation,
      };
    }
    return {
      outcome: "tab-closed-missing-warning",
      closedTabId,
      evaluation,
    };
  }

  return {
    registerAndSchedule(): Promise<TabRefreshEvaluation> {
      return enqueue(() =>
        syncEvaluation({
          scheduleIfNeeded: true,
          forceReschedule: true,
          deferredByIdleGuard: false,
        }),
      );
    },

    evaluateHealth(): Promise<TabRefreshEvaluation> {
      return enqueue(() =>
        syncEvaluation({
          scheduleIfNeeded: false,
          forceReschedule: false,
        }),
      );
    },

    handleAlarm(alarmName: string): Promise<HandleRefreshAlarmResult> {
      const isBoundaryAlarm = alarmName === SCHEDULE_BOUNDARY_ALARM_NAME;
      const targetTabId = isBoundaryAlarm ? null : parseAlarmTargetTabId(alarmName);
      if (!isBoundaryAlarm && targetTabId === null) {
        return Promise.resolve({ outcome: "ignored" });
      }

      return enqueue(async (): Promise<HandleRefreshAlarmResult> => {
        const config = await loadValidatedConfig(storage);
        if (!config.monitoringEnabled) {
          const evaluation = await syncEvaluation({
            scheduleIfNeeded: false,
            forceReschedule: false,
            deferredByIdleGuard: false,
          });
          return { outcome: "monitoring-disabled", evaluation };
        }

        const health = await readHealthStatus(config.monitoringEnabled);
        if (health.sessionState === "expired") {
          const evaluation = await syncEvaluation({
            scheduleIfNeeded: false,
            forceReschedule: false,
          });
          return { outcome: "paused-session-expired", evaluation };
        }

        const currentNowMs = Math.max(0, Math.trunc(nowMs()));
        const scheduleEvaluation = evaluateMonitoringSchedule(config, currentNowMs);
        if (!scheduleEvaluation.anyTierActive) {
          const evaluation = await syncEvaluation({
            scheduleIfNeeded: true,
            forceReschedule: true,
            deferredByIdleGuard: false,
          });
          return { outcome: "paused-outside-schedule", evaluation };
        }

        if (isBoundaryAlarm) {
          const { ordersTabs } = await scanAndProtectSellerTabs(config);
          const targetTab = selectPreferredOrdersTab(ordersTabs);
          if (!targetTab) {
            const evaluation = await syncEvaluation({
              scheduleIfNeeded: true,
              forceReschedule: true,
              deferredByIdleGuard: false,
            });
            return { outcome: "missing-orders-tab", evaluation };
          }
          return executeReloadWithIdleGuard(targetTab, config, currentNowMs);
        }

        if (targetTabId === null) {
          return { outcome: "ignored" };
        }

        const targetTab = await tabs.getTab(targetTabId);

        if (!targetTab) {
          return handleClosedTargetTab(targetTabId, false);
        }

        const targetClassification = classifySellerCenterTabUrl(
          targetTab.url,
          config.enabledRegions,
        );
        if (targetClassification?.kind !== "orders") {
          trackedOrdersTabIds.delete(targetTabId);
          lastInteractionByTabId.delete(targetTabId);
          const evaluation = await syncEvaluation({
            scheduleIfNeeded: true,
            forceReschedule: true,
            deferredByIdleGuard: false,
          });
          return {
            outcome: "tab-not-orders",
            tabId: targetTabId,
            evaluation,
          };
        }

        return executeReloadWithIdleGuard(targetTab, config, currentNowMs);
      });
    },

    handleTabRemoved(tabId: number): Promise<TabRefreshEvaluation> {
      return enqueue(async () => {
        trackedOrdersTabIds.delete(tabId);
        lastInteractionByTabId.delete(tabId);
        const existingAlarm = await findActiveRefreshAlarm();
        const lostTarget = existingAlarm?.targetTabId === tabId;
        return syncEvaluation({
          scheduleIfNeeded: true,
          forceReschedule: lostTarget,
          deferredByIdleGuard: lostTarget ? false : undefined,
          excludeTabIds: new Set([tabId]),
        });
      });
    },

    recordUserInteraction(tabId: number, timestampMs?: number): void {
      const recordedMs = Math.max(0, Math.trunc(timestampMs ?? nowMs()));
      const previous = lastInteractionByTabId.get(tabId);
      if (previous === undefined || recordedMs >= previous) {
        lastInteractionByTabId.set(tabId, recordedMs);
      }
    },

    getLastInteractionAtMs(tabId: number): number | null {
      return lastInteractionByTabId.get(tabId) ?? null;
    },

    getTrackedOrdersTabIds(): number[] {
      return Array.from(trackedOrdersTabIds.values());
    },

    pauseForSessionExpired(): Promise<void> {
      return enqueue(async () => {
        await clearAllCoordinatorAlarms();
        const config = await loadValidatedConfig(storage);
        const currentNowMs = Math.max(0, Math.trunc(nowMs()));
        const scheduleEvaluation = evaluateMonitoringSchedule(config, currentNowMs);
        const health = await readHealthStatus(config.monitoringEnabled);
        await writeHealthStatus({
          ...health,
          sessionState: "expired",
          tierSchedules: {
            instant: scheduleEvaluation.instant,
            sameDay: scheduleEvaluation.sameDay,
          },
        });
        await badge.setWarningBadge(
          SESSION_EXPIRED_BADGE_TEXT,
          SESSION_EXPIRED_BADGE_COLOR,
          "Shopee Seller Center session expired. Please sign in again.",
        );
      });
    },

    resumeAfterSessionRecovered(): Promise<TabRefreshEvaluation> {
      return enqueue(async () => {
        const config = await loadValidatedConfig(storage);
        const health = await readHealthStatus(config.monitoringEnabled);
        await writeHealthStatus({
          ...health,
          sessionState: "authenticated",
        });
        return syncEvaluation({
          scheduleIfNeeded: true,
          forceReschedule: true,
          deferredByIdleGuard: false,
        });
      });
    },
  };
}
