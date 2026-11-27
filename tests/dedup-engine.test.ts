import { describe, expect, it } from "vitest";
import type { InstantOrderEvent } from "../src/core/contracts.js";
import {
  ORDER_DEDUP_MAX_ENTRIES,
  ORDER_DEDUP_TTL_MS,
  createEmptyDedupState,
  evaluateOrdersBatch,
  parseDedupState,
  resetSessionBaseline,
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

describe("Deduplication Engine", () => {
  it("[DEDUP-01] seeds initial Instant Orders silently as a Baseline Snapshot with zero alertable events", () => {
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

  it("retains entries at exact 7-day boundary", () => {
    const nowMs = 2_000_000_000_000;
    const ttlState: DedupState = {
      ordersBaselineSeeded: true,
      seenOrders: [
        { orderSn: "EXACT-7D", recordedAtMs: nowMs - ORDER_DEDUP_TTL_MS },
        { orderSn: "PAST-7D", recordedAtMs: nowMs - ORDER_DEDUP_TTL_MS - 1 },
      ],
    };

    const ttlResult = evaluateOrdersBatch(
      ttlState,
      [makeOrder("EXACT-7D", nowMs), makeOrder("PAST-7D", nowMs)],
      nowMs,
    );
    expect(ttlResult.events.map((e) => e.orderSn)).toEqual(["PAST-7D"]);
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

  it("recovers from subtle schema corruption (floats, negative timestamps) and resets session baseline while keeping seenOrders", () => {
    const recoveryTime = 1_732_680_600_000;
    const subtleCorruptions: unknown[] = [
      {
        ordersBaselineSeeded: true,
        seenOrders: [{ orderSn: "261127FLOAT01", recordedAtMs: 100.5 }],
      },
      {
        ordersBaselineSeeded: true,
        seenOrders: [{ orderSn: "261127NEG01", recordedAtMs: -10 }],
      },
    ];

    for (const payload of subtleCorruptions) {
      const parsed = parseDedupState(payload, recoveryTime);
      expect(parsed.recovered).toBe(true);
      expect(parsed.state).toEqual(createEmptyDedupState());
      expect(parsed.diagnosticEntry?.category).toBe("dedup");
    }

    const resumed = resetSessionBaseline({
      ordersBaselineSeeded: true,
      seenOrders: [{ orderSn: "261127KEEP01", recordedAtMs: 100_000 }],
    });
    expect(resumed.ordersBaselineSeeded).toBe(false);
    expect(resumed.seenOrders).toEqual([{ orderSn: "261127KEEP01", recordedAtMs: 100_000 }]);

    const legacyParsed = parseDedupState(
      {
        ordersBaselineSeeded: true,
        seenOrders: [{ orderSn: "261127LEGACY01", recordedAtMs: 100_000 }],
        baselineUnreadCount: 3,
        lastChatAlertAtMs: 90_000,
        lastChatMessageId: "msg-legacy",
      },
      recoveryTime,
    );
    expect(legacyParsed.recovered).toBe(false);
    expect(legacyParsed.diagnosticEntry).toBeNull();
    expect(legacyParsed.state).toEqual({
      ordersBaselineSeeded: true,
      seenOrders: [{ orderSn: "261127LEGACY01", recordedAtMs: 100_000 }],
    });
  });
});
