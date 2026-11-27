import { z } from "zod";
import {
  type DiagnosticLogEntry,
  type InstantOrderEvent,
  type SameDayOrderEvent,
} from "./contracts.js";
import { getLocalCalendarDateKey } from "./monitoring-schedule.js";

/** 7 days in milliseconds (`7 * 24 * 60 * 60 * 1000`). */
export const ORDER_DEDUP_TTL_MS = 604_800_000;

/** Maximum number of `order_sn` records retained in persisted deduplication state. */
export const ORDER_DEDUP_MAX_ENTRIES = 1_000;

export const LOCAL_DATE_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export const SeenOrderEntrySchema = z.object({
  orderSn: z.string().min(1),
  recordedAtMs: z.number().int().nonnegative(),
});
export type SeenOrderEntry = z.infer<typeof SeenOrderEntrySchema>;

export const SeenSameDayOrderEntrySchema = z.object({
  orderSn: z.string().min(1),
  dateKey: z.string().regex(LOCAL_DATE_KEY_REGEX),
});
export type SeenSameDayOrderEntry = z.infer<typeof SeenSameDayOrderEntrySchema>;

export const DedupStateSchema = z.object({
  ordersBaselineSeeded: z.boolean(),
  seenOrders: z.array(SeenOrderEntrySchema),
  seenSameDayOrders: z.array(SeenSameDayOrderEntrySchema).default([]),
});
export type DedupState = z.infer<typeof DedupStateSchema>;

export interface OrdersBatchEvaluationResult {
  nextState: DedupState;
  events: InstantOrderEvent[];
  seededBaseline: boolean;
}

export interface EvaluateSameDayOrdersOptions {
  withinSameDayWindow: boolean;
  nowMs: number;
  localDateKey?: string;
}

export interface SameDayOrdersBatchEvaluationResult {
  nextState: DedupState;
  events: SameDayOrderEvent[];
  localDateKey: string;
}

export interface ParseDedupStateResult {
  state: DedupState;
  recovered: boolean;
  diagnosticEntry: DiagnosticLogEntry | null;
}

function toNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.trunc(value);
}

function dedupeSeenEntries(
  entries: readonly SeenOrderEntry[],
  cutoffOldestAllowedMs?: number,
): Map<string, SeenOrderEntry> {
  const deduped = new Map<string, SeenOrderEntry>();
  for (const entry of entries) {
    if (cutoffOldestAllowedMs !== undefined && entry.recordedAtMs < cutoffOldestAllowedMs) {
      continue;
    }
    const existing = deduped.get(entry.orderSn);
    if (!existing || entry.recordedAtMs > existing.recordedAtMs) {
      deduped.set(entry.orderSn, {
        orderSn: entry.orderSn,
        recordedAtMs: entry.recordedAtMs,
      });
    }
  }
  return deduped;
}

function capSeenOrders(entries: readonly SeenOrderEntry[]): SeenOrderEntry[] {
  const sorted = [...entries].sort(
    (left, right) => left.recordedAtMs - right.recordedAtMs,
  );
  if (sorted.length <= ORDER_DEDUP_MAX_ENTRIES) {
    return sorted;
  }
  return sorted.slice(sorted.length - ORDER_DEDUP_MAX_ENTRIES);
}

function dedupeSameDayEntries(
  entries: readonly SeenSameDayOrderEntry[],
  onlyDateKey?: string,
): SeenSameDayOrderEntry[] {
  const deduped = new Map<string, SeenSameDayOrderEntry>();
  for (const entry of entries) {
    if (onlyDateKey !== undefined && entry.dateKey !== onlyDateKey) {
      continue;
    }
    const compositeKey = `${entry.dateKey}\0${entry.orderSn}`;
    if (!deduped.has(compositeKey)) {
      deduped.set(compositeKey, {
        orderSn: entry.orderSn,
        dateKey: entry.dateKey,
      });
    }
  }
  return Array.from(deduped.values());
}

function resolveLocalDateKey(nowMs: number, explicitDateKey?: string): string {
  if (explicitDateKey !== undefined && LOCAL_DATE_KEY_REGEX.test(explicitDateKey)) {
    return explicitDateKey;
  }
  return getLocalCalendarDateKey(toNonNegativeInt(nowMs));
}

function buildRecoveryDiagnosticEntry(timestampMs: number): DiagnosticLogEntry {
  const safeTimestamp = toNonNegativeInt(timestampMs);
  return {
    id: `diag-dedup-${safeTimestamp}-${Math.random().toString(36).slice(2, 8)}`,
    timestampMs: safeTimestamp,
    level: "warn",
    category: "dedup",
    message:
      "Recovered corrupted deduplication state from storage; reset to an unseeded Baseline Snapshot.",
  };
}

/** Creates a fresh unseeded deduplication state for startup or post-corruption recovery. */
export function createEmptyDedupState(): DedupState {
  return {
    ordersBaselineSeeded: false,
    seenOrders: [],
    seenSameDayOrders: [],
  };
}

/**
 * Resets session Baseline Snapshot markers when monitoring pauses and resumes
 * while retaining historical `seenOrders` and daily `seenSameDayOrders` records.
 */
export function resetSessionBaseline(state: DedupState): DedupState {
  return {
    ordersBaselineSeeded: false,
    seenOrders: state.seenOrders.map((entry) => ({ ...entry })),
    seenSameDayOrders: state.seenSameDayOrders.map((entry) => ({ ...entry })),
  };
}

/**
 * Validates persisted deduplication state loaded from storage via Zod.
 * Returns a clean unseeded state with `recovered: true` and a diagnostic entry
 * whenever stored data is malformed so the next batch seeds silently.
 */
export function parseDedupState(
  raw: unknown,
  nowMs: number | (() => number) = Date.now,
): ParseDedupStateResult {
  if (raw === undefined) {
    return {
      state: createEmptyDedupState(),
      recovered: false,
      diagnosticEntry: null,
    };
  }

  const parsed = DedupStateSchema.safeParse(raw);
  if (!parsed.success) {
    const timestampMs = typeof nowMs === "function" ? nowMs() : nowMs;
    return {
      state: createEmptyDedupState(),
      recovered: true,
      diagnosticEntry: buildRecoveryDiagnosticEntry(timestampMs),
    };
  }

  const normalizedSeen = dedupeSeenEntries(parsed.data.seenOrders);
  const normalizedSameDay = dedupeSameDayEntries(parsed.data.seenSameDayOrders);

  return {
    state: {
      ordersBaselineSeeded: parsed.data.ordersBaselineSeeded,
      seenOrders: capSeenOrders(Array.from(normalizedSeen.values())),
      seenSameDayOrders: normalizedSameDay,
    },
    recovered: false,
    diagnosticEntry: null,
  };
}

/**
 * Evaluates a batch of qualified Instant Orders against persisted `order_sn` state.
 * Seeds the first batch silently as a Baseline Snapshot, enforces 7-day rolling TTL
 * before 1,000-entry oldest-first eviction, and emits unseen orders at most once.
 */
export function evaluateOrdersBatch(
  state: DedupState,
  orders: readonly InstantOrderEvent[],
  nowMs: number,
): OrdersBatchEvaluationResult {
  const safeNowMs = toNonNegativeInt(nowMs);
  const cutoffOldestAllowedMs = safeNowMs - ORDER_DEDUP_TTL_MS;
  const seenMap = dedupeSeenEntries(state.seenOrders, cutoffOldestAllowedMs);
  const alertableEvents: InstantOrderEvent[] = [];
  const isBaselineSeed = !state.ordersBaselineSeeded;

  for (const order of orders) {
    if (seenMap.has(order.orderSn)) {
      continue;
    }
    seenMap.set(order.orderSn, {
      orderSn: order.orderSn,
      recordedAtMs: safeNowMs,
    });
    if (!isBaselineSeed) {
      alertableEvents.push(order);
    }
  }

  const prunedEntries = capSeenOrders(Array.from(seenMap.values()));

  return {
    nextState: {
      ordersBaselineSeeded: true,
      seenOrders: prunedEntries,
      seenSameDayOrders: state.seenSameDayOrders.map((entry) => ({ ...entry })),
    },
    events: alertableEvents,
    seededBaseline: isBaselineSeed,
  };
}

/**
 * Evaluates unprocessed Same Day Orders against daily `YYYY-MM-DD` deduplication state
 * per ADR-0007. Outside the active Same Day Window, emits zero alerts and records nothing;
 * inside the active window, bypasses Baseline Snapshot suppression, alerts at most once
 * per `order_sn` per local calendar day, and prunes stale prior-day records.
 */
export function evaluateSameDayOrdersBatch(
  state: DedupState,
  orders: readonly SameDayOrderEvent[],
  options: EvaluateSameDayOrdersOptions,
): SameDayOrdersBatchEvaluationResult {
  const todayDateKey = resolveLocalDateKey(options.nowMs, options.localDateKey);
  const retainedToday = dedupeSameDayEntries(state.seenSameDayOrders, todayDateKey);
  const seenTodayOrderSns = new Set<string>(
    retainedToday.map((entry) => entry.orderSn),
  );
  const alertableEvents: SameDayOrderEvent[] = [];

  if (options.withinSameDayWindow) {
    for (const order of orders) {
      if (seenTodayOrderSns.has(order.orderSn)) {
        continue;
      }
      seenTodayOrderSns.add(order.orderSn);
      retainedToday.push({
        orderSn: order.orderSn,
        dateKey: todayDateKey,
      });
      alertableEvents.push(order);
    }
  }

  return {
    nextState: {
      ordersBaselineSeeded: state.ordersBaselineSeeded,
      seenOrders: state.seenOrders.map((entry) => ({ ...entry })),
      seenSameDayOrders: retainedToday,
    },
    events: alertableEvents,
    localDateKey: todayDateKey,
  };
}
