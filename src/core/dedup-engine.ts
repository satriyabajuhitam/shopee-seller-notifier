import { z } from "zod";
import {
  DetectionSourceSchema,
  IncomingChatEventSchema,
  SellerRegionIdSchema,
  type DetectionSource,
  type DiagnosticLogEntry,
  type ExtensionConfig,
  type IncomingChatEvent,
  type InstantOrderEvent,
  type SellerRegionId,
} from "./contracts.js";

/** 7 days in milliseconds (`7 * 24 * 60 * 60 * 1000`). */
export const ORDER_DEDUP_TTL_MS = 604_800_000;

/** Maximum number of `order_sn` records retained in persisted deduplication state. */
export const ORDER_DEDUP_MAX_ENTRIES = 1_000;

export const SeenOrderEntrySchema = z.object({
  orderSn: z.string().min(1),
  recordedAtMs: z.number().int().nonnegative(),
});
export type SeenOrderEntry = z.infer<typeof SeenOrderEntrySchema>;

export const DedupStateSchema = z.object({
  ordersBaselineSeeded: z.boolean(),
  seenOrders: z.array(SeenOrderEntrySchema),
  baselineUnreadCount: z.number().int().nonnegative().nullable(),
  lastChatAlertAtMs: z.number().int().nonnegative().nullable(),
  lastChatMessageId: z.string().min(1).nullable().optional(),
});
export type DedupState = z.infer<typeof DedupStateSchema>;

export const ChatObservationSchema = z.object({
  kind: z.literal("incoming-chat").optional(),
  regionId: SellerRegionIdSchema,
  conversationId: z.string().min(1).optional(),
  messageId: z.string().min(1).optional(),
  buyerName: z.string().min(1).optional(),
  unreadCount: z.number().int().nonnegative(),
  unreadDelta: z.number().int().positive().optional(),
  detectedAtMs: z.number().int().nonnegative().optional(),
  detectionSource: DetectionSourceSchema,
});
export interface ChatObservation {
  kind?: "incoming-chat";
  regionId: SellerRegionId;
  conversationId?: string;
  messageId?: string;
  buyerName?: string;
  unreadCount: number;
  unreadDelta?: number;
  detectedAtMs?: number;
  detectionSource: DetectionSource;
}

export type ChatCooldownConfig = Pick<ExtensionConfig, "chatCooldownSeconds">;

export interface OrdersBatchEvaluationResult {
  nextState: DedupState;
  events: InstantOrderEvent[];
  seededBaseline: boolean;
}

export interface ChatObservationEvaluationResult {
  nextState: DedupState;
  event: IncomingChatEvent | null;
  seededBaseline: boolean;
  suppressedByCooldown: boolean;
}

export interface ParseDedupStateResult {
  state: DedupState;
  recovered: boolean;
  diagnosticEntry: DiagnosticLogEntry | null;
}

function toNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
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
    baselineUnreadCount: null,
    lastChatAlertAtMs: null,
    lastChatMessageId: null,
  };
}

/**
 * Resets session Baseline Snapshot markers when monitoring pauses and resumes
 * while retaining historical `seenOrders` records.
 */
export function resetSessionBaseline(state: DedupState): DedupState {
  return {
    ordersBaselineSeeded: false,
    seenOrders: state.seenOrders.map((entry) => ({ ...entry })),
    baselineUnreadCount: null,
    lastChatAlertAtMs: state.lastChatAlertAtMs,
    lastChatMessageId: null,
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

  return {
    state: {
      ordersBaselineSeeded: parsed.data.ordersBaselineSeeded,
      seenOrders: capSeenOrders(Array.from(normalizedSeen.values())),
      baselineUnreadCount: parsed.data.baselineUnreadCount,
      lastChatAlertAtMs: parsed.data.lastChatAlertAtMs,
      lastChatMessageId: parsed.data.lastChatMessageId ?? null,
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
      baselineUnreadCount: state.baselineUnreadCount,
      lastChatAlertAtMs: state.lastChatAlertAtMs,
      lastChatMessageId: state.lastChatMessageId ?? null,
    },
    events: alertableEvents,
    seededBaseline: isBaselineSeed,
  };
}

/**
 * Evaluates a Webchat observation against the tracked unread baseline and Alert Cooldown.
 * Seeds the first observation silently, tracks downward unread drops without alerting,
 * and collapses rapid bursts inside `[lastChatAlertAtMs, lastChatAlertAtMs + cooldownMs)`.
 */
export function evaluateChatObservation(
  state: DedupState,
  chat: ChatObservation,
  config: ChatCooldownConfig,
  nowMs: number,
): ChatObservationEvaluationResult {
  const safeNowMs = toNonNegativeInt(nowMs);
  const validatedChat = ChatObservationSchema.parse(chat);
  const unreadCount = validatedChat.unreadCount;
  const nextMessageId = validatedChat.messageId ?? state.lastChatMessageId ?? null;
  const clonedOrders = state.seenOrders.map((entry) => ({ ...entry }));

  if (state.baselineUnreadCount === null) {
    return {
      nextState: {
        ordersBaselineSeeded: state.ordersBaselineSeeded,
        seenOrders: clonedOrders,
        baselineUnreadCount: unreadCount,
        lastChatAlertAtMs: state.lastChatAlertAtMs,
        lastChatMessageId: nextMessageId,
      },
      event: null,
      seededBaseline: true,
      suppressedByCooldown: false,
    };
  }

  if (unreadCount < state.baselineUnreadCount) {
    return {
      nextState: {
        ordersBaselineSeeded: state.ordersBaselineSeeded,
        seenOrders: clonedOrders,
        baselineUnreadCount: unreadCount,
        lastChatAlertAtMs: state.lastChatAlertAtMs,
        lastChatMessageId: nextMessageId,
      },
      event: null,
      seededBaseline: false,
      suppressedByCooldown: false,
    };
  }

  const unreadIncrease = unreadCount - state.baselineUnreadCount;
  const isNewMessageId =
    validatedChat.messageId !== undefined &&
    validatedChat.messageId !== state.lastChatMessageId &&
    unreadCount > 0;

  if (unreadIncrease <= 0 && !isNewMessageId) {
    return {
      nextState: {
        ordersBaselineSeeded: state.ordersBaselineSeeded,
        seenOrders: clonedOrders,
        baselineUnreadCount: state.baselineUnreadCount,
        lastChatAlertAtMs: state.lastChatAlertAtMs,
        lastChatMessageId: nextMessageId,
      },
      event: null,
      seededBaseline: false,
      suppressedByCooldown: false,
    };
  }

  const safeCooldownSeconds = Number.isFinite(config.chatCooldownSeconds)
    ? Math.max(0, config.chatCooldownSeconds)
    : 0;
  const cooldownMs = safeCooldownSeconds * 1_000;
  const inCooldown =
    state.lastChatAlertAtMs !== null &&
    safeNowMs >= state.lastChatAlertAtMs &&
    safeNowMs - state.lastChatAlertAtMs < cooldownMs;

  if (inCooldown) {
    return {
      nextState: {
        ordersBaselineSeeded: state.ordersBaselineSeeded,
        seenOrders: clonedOrders,
        baselineUnreadCount: unreadCount,
        lastChatAlertAtMs: state.lastChatAlertAtMs,
        lastChatMessageId: nextMessageId,
      },
      event: null,
      seededBaseline: false,
      suppressedByCooldown: true,
    };
  }

  const emittedEvent = IncomingChatEventSchema.parse({
    kind: "incoming-chat",
    regionId: validatedChat.regionId,
    ...(validatedChat.conversationId !== undefined
      ? { conversationId: validatedChat.conversationId }
      : {}),
    ...(validatedChat.messageId !== undefined
      ? { messageId: validatedChat.messageId }
      : {}),
    ...(validatedChat.buyerName !== undefined
      ? { buyerName: validatedChat.buyerName }
      : {}),
    unreadCount,
    unreadDelta: unreadIncrease > 0 ? unreadIncrease : 1,
    detectedAtMs: validatedChat.detectedAtMs ?? safeNowMs,
    detectionSource: validatedChat.detectionSource,
  });

  return {
    nextState: {
      ordersBaselineSeeded: state.ordersBaselineSeeded,
      seenOrders: clonedOrders,
      baselineUnreadCount: unreadCount,
      lastChatAlertAtMs: safeNowMs,
      lastChatMessageId: nextMessageId,
    },
    event: emittedEvent,
    seededBaseline: false,
    suppressedByCooldown: false,
  };
}
