import { describe, expect, it } from "vitest";
import type { InstantOrderEvent } from "../src/core/contracts.js";
import {
  ORDER_DEDUP_MAX_ENTRIES,
  ORDER_DEDUP_TTL_MS,
  createEmptyDedupState,
  evaluateChatObservation,
  evaluateOrdersBatch,
  parseDedupState,
  resetSessionBaseline,
  type ChatObservation,
  type DedupState,
} from "../src/core/dedup-engine.js";

function makeOrder(
  orderSn: string,
  detectedAtMs = 1_732_680_000_000,
): InstantOrderEvent {
  return {
    kind: "instant-order",
    regionId: "seller.shopee.co.id",
    orderSn,
    shippingService: "GoSend Instant",
    detectedAtMs,
    detectionSource: "network-intercept",
  };
}

function makeChat(
  unreadCount: number,
  detectedAtMs: number,
  overrides: Partial<ChatObservation> = {},
): ChatObservation {
  return {
    regionId: "seller.shopee.co.id",
    unreadCount,
    detectedAtMs,
    detectionSource: "network-intercept",
    ...overrides,
  };
}

describe("Deduplication & Cooldown Engine", () => {
  it("[DEDUP-01] seeds initial Instant Orders and unread count silently as a Baseline Snapshot with zero alertable events", () => {
    const initialState = createEmptyDedupState();
    const t0 = 1_732_680_000_000;
    const initialOrders = [
      makeOrder("261127INIT0001", t0),
      makeOrder("261127INIT0002", t0),
      makeOrder("261127INIT0003", t0),
      makeOrder("261127INIT0004", t0),
    ];

    const ordersResult = evaluateOrdersBatch(initialState, initialOrders, t0);

    expect(ordersResult.seededBaseline).toBe(true);
    expect(ordersResult.events).toEqual([]);
    expect(ordersResult.nextState.ordersBaselineSeeded).toBe(true);
    expect(ordersResult.nextState.seenOrders).toHaveLength(4);
    expect(ordersResult.nextState.seenOrders.map((entry) => entry.orderSn)).toEqual([
      "261127INIT0001",
      "261127INIT0002",
      "261127INIT0003",
      "261127INIT0004",
    ]);

    const chatResult = evaluateChatObservation(
      ordersResult.nextState,
      makeChat(5, t0),
      { chatCooldownSeconds: 30 },
      t0,
    );

    expect(chatResult.seededBaseline).toBe(true);
    expect(chatResult.suppressedByCooldown).toBe(false);
    expect(chatResult.event).toBeNull();
    expect(chatResult.nextState.baselineUnreadCount).toBe(5);
    expect(chatResult.nextState.lastChatAlertAtMs).toBeNull();
  });

  it("emits subsequent unseen Instant Orders once, deduplicates repeats, and handles empty initial baseline", () => {
    const t0 = 1_732_680_000_000;
    const emptyBaseline = evaluateOrdersBatch(createEmptyDedupState(), [], t0);
    expect(emptyBaseline.seededBaseline).toBe(true);
    expect(emptyBaseline.events).toEqual([]);
    expect(emptyBaseline.nextState.ordersBaselineSeeded).toBe(true);

    const firstNew = evaluateOrdersBatch(
      emptyBaseline.nextState,
      [makeOrder("261127D3T4TA0C", t0 + 10_000), makeOrder("261127D3T4TA0C", t0 + 10_000)],
      t0 + 10_000,
    );
    expect(firstNew.seededBaseline).toBe(false);
    expect(firstNew.events).toHaveLength(1);
    expect(firstNew.events[0]?.orderSn).toBe("261127D3T4TA0C");

    const parsed = parseDedupState(JSON.parse(JSON.stringify(firstNew.nextState)), t0 + 40_000);
    expect(parsed.recovered).toBe(false);
    expect(parsed.diagnosticEntry).toBeNull();

    const afterRestart = evaluateOrdersBatch(
      parsed.state,
      [makeOrder("261127D3T4TA0C", t0 + 40_000), makeOrder("261127NEW99999", t0 + 40_000)],
      t0 + 40_000,
    );
    expect(afterRestart.events).toHaveLength(1);
    expect(afterRestart.events[0]?.orderSn).toBe("261127NEW99999");

    const resumedState = resetSessionBaseline(afterRestart.nextState);
    const onResume = evaluateOrdersBatch(
      resumedState,
      [makeOrder("261127RESUME01", t0 + 50_000)],
      t0 + 50_000,
    );
    expect(onResume.seededBaseline).toBe(true);
    expect(onResume.events).toEqual([]);
  });

  it("[DEDUP-03] collapses rapid Incoming Chat bursts within [100s, 130s) while updating unread baseline and emits at t = 135s", () => {
    const config = { chatCooldownSeconds: 30 };
    const seeded = evaluateChatObservation(
      createEmptyDedupState(),
      makeChat(0, 90_000),
      config,
      90_000,
    );
    expect(seeded.event).toBeNull();

    const at100s = evaluateChatObservation(
      seeded.nextState,
      makeChat(1, 100_000, { conversationId: "conv-1", buyerName: "budi_shopper" }),
      config,
      100_000,
    );
    expect(at100s.event).toEqual({
      kind: "incoming-chat",
      regionId: "seller.shopee.co.id",
      conversationId: "conv-1",
      buyerName: "budi_shopper",
      unreadCount: 1,
      unreadDelta: 1,
      detectedAtMs: 100_000,
      detectionSource: "network-intercept",
    });
    expect(at100s.nextState.lastChatAlertAtMs).toBe(100_000);
    expect(at100s.nextState.baselineUnreadCount).toBe(1);

    const at104s = evaluateChatObservation(
      at100s.nextState,
      makeChat(2, 104_000),
      config,
      104_000,
    );
    expect(at104s.event).toBeNull();
    expect(at104s.suppressedByCooldown).toBe(true);
    expect(at104s.nextState.baselineUnreadCount).toBe(2);
    expect(at104s.nextState.lastChatAlertAtMs).toBe(100_000);

    const at112s = evaluateChatObservation(
      at104s.nextState,
      makeChat(3, 112_000),
      config,
      112_000,
    );
    expect(at112s.event).toBeNull();
    expect(at112s.suppressedByCooldown).toBe(true);
    expect(at112s.nextState.baselineUnreadCount).toBe(3);

    const at125s = evaluateChatObservation(
      at112s.nextState,
      makeChat(4, 125_000),
      config,
      125_000,
    );
    expect(at125s.event).toBeNull();
    expect(at125s.suppressedByCooldown).toBe(true);
    expect(at125s.nextState.baselineUnreadCount).toBe(4);
    expect(at125s.nextState.lastChatAlertAtMs).toBe(100_000);

    const at135s = evaluateChatObservation(
      at125s.nextState,
      makeChat(5, 135_000),
      config,
      135_000,
    );
    expect(at135s.suppressedByCooldown).toBe(false);
    expect(at135s.event).toEqual({
      kind: "incoming-chat",
      regionId: "seller.shopee.co.id",
      unreadCount: 5,
      unreadDelta: 1,
      detectedAtMs: 135_000,
      detectionSource: "network-intercept",
    });
    expect(at135s.nextState.baselineUnreadCount).toBe(5);
    expect(at135s.nextState.lastChatAlertAtMs).toBe(135_000);
  });

  it("handles chat unread drops, unchanged counts, exact cooldown boundary t = 130s, and cooldown = 0", () => {
    const config30 = { chatCooldownSeconds: 30 };
    const baseState: DedupState = {
      ordersBaselineSeeded: true,
      seenOrders: [],
      baselineUnreadCount: 3,
      lastChatAlertAtMs: 100_000,
    };

    const unchanged = evaluateChatObservation(baseState, makeChat(3, 140_000), config30, 140_000);
    expect(unchanged.event).toBeNull();
    expect(unchanged.suppressedByCooldown).toBe(false);
    expect(unchanged.nextState.baselineUnreadCount).toBe(3);

    const dropped = evaluateChatObservation(baseState, makeChat(1, 141_000), config30, 141_000);
    expect(dropped.event).toBeNull();
    expect(dropped.suppressedByCooldown).toBe(false);
    expect(dropped.nextState.baselineUnreadCount).toBe(1);

    const roseAfterDrop = evaluateChatObservation(
      dropped.nextState,
      makeChat(2, 142_000),
      config30,
      142_000,
    );
    expect(roseAfterDrop.event?.unreadDelta).toBe(1);
    expect(roseAfterDrop.event?.unreadCount).toBe(2);

    const justBeforeBoundary = evaluateChatObservation(
      baseState,
      makeChat(4, 129_999),
      config30,
      129_999,
    );
    expect(justBeforeBoundary.event).toBeNull();
    expect(justBeforeBoundary.suppressedByCooldown).toBe(true);

    const exactBoundary = evaluateChatObservation(
      baseState,
      makeChat(4, 130_000),
      config30,
      130_000,
    );
    expect(exactBoundary.suppressedByCooldown).toBe(false);
    expect(exactBoundary.event?.unreadCount).toBe(4);
    expect(exactBoundary.event?.unreadDelta).toBe(1);

    const zeroCooldown = evaluateChatObservation(
      {
        ordersBaselineSeeded: true,
        seenOrders: [],
        baselineUnreadCount: 1,
        lastChatAlertAtMs: 100_000,
      },
      makeChat(2, 100_001),
      { chatCooldownSeconds: 0 },
      100_001,
    );
    expect(zeroCooldown.suppressedByCooldown).toBe(false);
    expect(zeroCooldown.event?.unreadDelta).toBe(1);
  });

  it("[EDGE-DEDUP-01] prunes entries older than 7 days (604,800,000 ms) first and evicts oldest remaining entries to cap at 1,000", () => {
    expect(ORDER_DEDUP_TTL_MS).toBe(604_800_000);
    expect(ORDER_DEDUP_MAX_ENTRIES).toBe(1_000);

    const nowMs = 2_000_000_000_000;
    const eightDaysMs = 8 * 24 * 60 * 60 * 1000;

    const expiredEntries = [
      { orderSn: "EXPIRED-1", recordedAtMs: nowMs - eightDaysMs },
      { orderSn: "EXPIRED-2", recordedAtMs: nowMs - ORDER_DEDUP_TTL_MS - 1 },
    ];

    const recentEntries = Array.from({ length: 998 }, (_, index) => ({
      orderSn: `RECENT-${String(index).padStart(3, "0")}`,
      recordedAtMs: nowMs - ORDER_DEDUP_TTL_MS + index,
    }));

    const state: DedupState = {
      ordersBaselineSeeded: true,
      seenOrders: [...expiredEntries, ...recentEntries],
      baselineUnreadCount: 0,
      lastChatAlertAtMs: null,
    };

    const incoming = [
      makeOrder("NEW-1", nowMs),
      makeOrder("NEW-2", nowMs),
      makeOrder("NEW-3", nowMs),
      makeOrder("NEW-4", nowMs),
      makeOrder("NEW-5", nowMs),
    ];

    const result = evaluateOrdersBatch(state, incoming, nowMs);

    expect(result.events).toHaveLength(5);
    expect(result.nextState.seenOrders).toHaveLength(1_000);

    const storedIds = new Set(result.nextState.seenOrders.map((entry) => entry.orderSn));
    expect(storedIds.has("EXPIRED-1")).toBe(false);
    expect(storedIds.has("EXPIRED-2")).toBe(false);
    expect(storedIds.has("RECENT-000")).toBe(false);
    expect(storedIds.has("RECENT-001")).toBe(false);
    expect(storedIds.has("RECENT-002")).toBe(false);
    expect(storedIds.has("RECENT-003")).toBe(true);
    expect(storedIds.has("NEW-1")).toBe(true);
    expect(storedIds.has("NEW-5")).toBe(true);

    // Original state remains unmutated
    expect(state.seenOrders).toHaveLength(1_000);
  });

  it("[ERR-DEDUP-02] discards corrupted storage via Zod, returns clean unseeded state, and emits a storage-recovery diagnostic flag", () => {
    const recoveryTime = 1_732_680_500_000;

    const malformedPayloads: unknown[] = [
      "corrupted-json-string",
      42,
      null,
      [],
      {},
      {
        ordersBaselineSeeded: "yes",
        seenOrders: [{ orderSn: "", recordedAtMs: -1 }],
        baselineUnreadCount: -5,
        lastChatAlertAtMs: null,
      },
    ];

    for (const malformed of malformedPayloads) {
      const parsed = parseDedupState(malformed, recoveryTime);

      expect(parsed.recovered).toBe(true);
      expect(parsed.diagnosticEntry).toMatchObject({
        level: "warn",
        category: "dedup",
        timestampMs: recoveryTime,
      });
      expect(parsed.state).toEqual({
        ordersBaselineSeeded: false,
        seenOrders: [],
        baselineUnreadCount: null,
        lastChatAlertAtMs: null,
        lastChatMessageId: null,
      });

      const nextOrders = evaluateOrdersBatch(
        parsed.state,
        [makeOrder("261127AFTERCORRUPT", recoveryTime)],
        recoveryTime,
      );
      expect(nextOrders.seededBaseline).toBe(true);
      expect(nextOrders.events).toEqual([]);
    }

    const uninitialized = parseDedupState(undefined, recoveryTime);
    expect(uninitialized.recovered).toBe(false);
    expect(uninitialized.diagnosticEntry).toBeNull();
    expect(uninitialized.state.ordersBaselineSeeded).toBe(false);
  });

  it("retains entries at exact 7-day boundary and distinguishes new vs repeated messageId at flat unreadCount", () => {
    const nowMs = 2_000_000_000_000;
    const ttlState: DedupState = {
      ordersBaselineSeeded: true,
      seenOrders: [
        { orderSn: "EXACT-7D", recordedAtMs: nowMs - ORDER_DEDUP_TTL_MS },
        { orderSn: "PAST-7D", recordedAtMs: nowMs - ORDER_DEDUP_TTL_MS - 1 },
      ],
      baselineUnreadCount: 1,
      lastChatAlertAtMs: null,
      lastChatMessageId: "msg-1",
    };

    const ttlResult = evaluateOrdersBatch(
      ttlState,
      [makeOrder("EXACT-7D", nowMs), makeOrder("PAST-7D", nowMs)],
      nowMs,
    );
    expect(ttlResult.events.map((e) => e.orderSn)).toEqual(["PAST-7D"]);

    const repeatedMsg = evaluateChatObservation(
      ttlResult.nextState,
      makeChat(1, nowMs + 1_000, { messageId: "msg-1" }),
      { chatCooldownSeconds: 30 },
      nowMs + 1_000,
    );
    expect(repeatedMsg.event).toBeNull();

    const newMsgSameUnread = evaluateChatObservation(
      repeatedMsg.nextState,
      makeChat(1, nowMs + 2_000, { messageId: "msg-2" }),
      { chatCooldownSeconds: 30 },
      nowMs + 2_000,
    );
    expect(newMsgSameUnread.event?.messageId).toBe("msg-2");
    expect(newMsgSameUnread.event?.unreadDelta).toBe(1);
  });

  it("deduplicates repeated order_sn inside baseline batch, breaks equal-timestamp ties in cap eviction, and caps oversized storage on load", () => {
    const t0 = 2_000_000_000_000;
    const baselineWithDuplicates = evaluateOrdersBatch(
      createEmptyDedupState(),
      [makeOrder("261127DUP0001", t0), makeOrder("261127DUP0001", t0), makeOrder("261127DUP0002", t0)],
      t0,
    );
    expect(baselineWithDuplicates.seededBaseline).toBe(true);
    expect(baselineWithDuplicates.events).toEqual([]);
    expect(baselineWithDuplicates.nextState.seenOrders).toHaveLength(2);

    const equalTsEntries = Array.from({ length: 1_000 }, (_, index) => ({
      orderSn: `TIE-${String(index).padStart(4, "0")}`,
      recordedAtMs: t0,
    }));
    const tieEviction = evaluateOrdersBatch(
      {
        ordersBaselineSeeded: true,
        seenOrders: equalTsEntries,
        baselineUnreadCount: 0,
        lastChatAlertAtMs: null,
      },
      [makeOrder("TIE-NEW-1", t0), makeOrder("TIE-NEW-2", t0)],
      t0,
    );
    expect(tieEviction.events).toHaveLength(2);
    expect(tieEviction.nextState.seenOrders).toHaveLength(ORDER_DEDUP_MAX_ENTRIES);
    const tieIds = new Set(tieEviction.nextState.seenOrders.map((entry) => entry.orderSn));
    expect(tieIds.has("TIE-0000")).toBe(false);
    expect(tieIds.has("TIE-0001")).toBe(false);
    expect(tieIds.has("TIE-0002")).toBe(true);
    expect(tieIds.has("TIE-NEW-1")).toBe(true);
    expect(tieIds.has("TIE-NEW-2")).toBe(true);

    const oversizedRaw = {
      ordersBaselineSeeded: true,
      seenOrders: [
        ...Array.from({ length: 1_003 }, (_, index) => ({
          orderSn: `STORED-${String(index).padStart(4, "0")}`,
          recordedAtMs: t0 + index,
        })),
        { orderSn: "STORED-0000", recordedAtMs: t0 + 2_000 },
      ],
      baselineUnreadCount: 2,
      lastChatAlertAtMs: t0,
    };
    const parsedOversized = parseDedupState(oversizedRaw, t0 + 3_000);
    expect(parsedOversized.recovered).toBe(false);
    expect(parsedOversized.state.seenOrders).toHaveLength(ORDER_DEDUP_MAX_ENTRIES);
    const parsedIds = new Set(parsedOversized.state.seenOrders.map((entry) => entry.orderSn));
    expect(parsedIds.has("STORED-0000")).toBe(true);
    expect(parsedIds.has("STORED-0001")).toBe(false);
    expect(parsedIds.has("STORED-0003")).toBe(false);
    expect(parsedIds.has("STORED-0004")).toBe(true);
  });

  it("recovers from subtle schema corruption (floats, negative timestamps, empty messageId) and preserves chat cooldown/messageId invariants", () => {
    const recoveryTime = 1_732_680_600_000;
    const subtleCorruptions: unknown[] = [
      {
        ordersBaselineSeeded: true,
        seenOrders: [{ orderSn: "261127FLOAT01", recordedAtMs: 100.5 }],
        baselineUnreadCount: 0,
        lastChatAlertAtMs: null,
      },
      {
        ordersBaselineSeeded: true,
        seenOrders: [],
        baselineUnreadCount: 1.5,
        lastChatAlertAtMs: null,
      },
      {
        ordersBaselineSeeded: true,
        seenOrders: [],
        baselineUnreadCount: 0,
        lastChatAlertAtMs: -10,
      },
      {
        ordersBaselineSeeded: true,
        seenOrders: [],
        baselineUnreadCount: 0,
        lastChatAlertAtMs: null,
        lastChatMessageId: "",
      },
    ];

    for (const payload of subtleCorruptions) {
      const parsed = parseDedupState(payload, recoveryTime);
      expect(parsed.recovered).toBe(true);
      expect(parsed.state).toEqual(createEmptyDedupState());
      expect(parsed.diagnosticEntry?.category).toBe("dedup");
    }

    const config30 = { chatCooldownSeconds: 30 };
    const afterAlert = evaluateChatObservation(
      {
        ordersBaselineSeeded: true,
        seenOrders: [{ orderSn: "261127KEEP01", recordedAtMs: 100_000 }],
        baselineUnreadCount: 0,
        lastChatAlertAtMs: null,
      },
      makeChat(1, 100_000, { messageId: "msg-10" }),
      config30,
      100_000,
    );
    expect(afterAlert.event?.messageId).toBe("msg-10");

    const domFallbackPoll = evaluateChatObservation(
      afterAlert.nextState,
      makeChat(1, 105_000, { detectionSource: "dom-fallback" }),
      config30,
      105_000,
    );
    expect(domFallbackPoll.event).toBeNull();
    expect(domFallbackPoll.nextState.lastChatMessageId).toBe("msg-10");

    const dropInCooldown = evaluateChatObservation(
      domFallbackPoll.nextState,
      makeChat(0, 110_000),
      config30,
      110_000,
    );
    expect(dropInCooldown.event).toBeNull();
    expect(dropInCooldown.suppressedByCooldown).toBe(false);
    expect(dropInCooldown.nextState.baselineUnreadCount).toBe(0);

    const riseInCooldown = evaluateChatObservation(
      dropInCooldown.nextState,
      makeChat(1, 120_000),
      config30,
      120_000,
    );
    expect(riseInCooldown.event).toBeNull();
    expect(riseInCooldown.suppressedByCooldown).toBe(true);
    expect(riseInCooldown.nextState.baselineUnreadCount).toBe(1);

    const resumed = resetSessionBaseline(riseInCooldown.nextState);
    expect(resumed.ordersBaselineSeeded).toBe(false);
    expect(resumed.baselineUnreadCount).toBeNull();
    expect(resumed.lastChatMessageId).toBeNull();
    expect(resumed.lastChatAlertAtMs).toBe(100_000);
    expect(resumed.seenOrders).toEqual([{ orderSn: "261127KEEP01", recordedAtMs: 100_000 }]);

    const chatResumeSeed = evaluateChatObservation(resumed, makeChat(4, 125_000), config30, 125_000);
    expect(chatResumeSeed.seededBaseline).toBe(true);
    expect(chatResumeSeed.event).toBeNull();

    const chatAfterCooldown = evaluateChatObservation(
      chatResumeSeed.nextState,
      makeChat(5, 135_000),
      config30,
      135_000,
    );
    expect(chatAfterCooldown.event?.unreadDelta).toBe(1);
    expect(chatAfterCooldown.event?.unreadCount).toBe(5);
  });
});
