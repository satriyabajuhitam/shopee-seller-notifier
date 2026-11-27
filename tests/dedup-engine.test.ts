import { describe, expect, it } from "vitest";
import type {
  InstantOrderEvent,
  SameDayOrderEvent,
} from "../src/core/contracts.js";
import {
  ORDER_DEDUP_MAX_ENTRIES,
  ORDER_DEDUP_TTL_MS,
  createEmptyDedupState,
  evaluateOrdersBatch,
  evaluateSameDayOrdersBatch,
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

function makeSameDayOrder(
  orderSn: string,
  detectedAtMs = 1_732_680_000_000,
): SameDayOrderEvent {
  return {
    kind: "same-day-order",
    regionId: "seller.shopee.co.id",
    orderSn,
    shippingService: "GoSend Same Day",
    detectedAtMs,
    detectionSource: "network-intercept",
  };
}

function localTimestampMs(
  year: number,
  month1Based: number,
  day: number,
  hour: number,
  minute: number,
): number {
  return new Date(year, month1Based - 1, day, hour, minute, 0, 0).getTime();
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
      seenSameDayOrders: [],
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
      {
        ordersBaselineSeeded: true,
        seenOrders: "corrupted",
      },
      {
        ordersBaselineSeeded: true,
        seenOrders: [],
        seenSameDayOrders: "corrupted",
      },
      {
        ordersBaselineSeeded: true,
        seenOrders: [],
        seenSameDayOrders: [{ orderSn: "261127BAD01", dateKey: "2026/11/27" }],
      },
      {
        ordersBaselineSeeded: true,
        seenOrders: [],
        seenSameDayOrders: [{ orderSn: "", dateKey: "2026-11-27" }],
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
        seenSameDayOrders: [],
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
      seenSameDayOrders: [],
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
        seenSameDayOrders: [],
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
      seenSameDayOrders: [{ orderSn: "261127SDKEEP", dateKey: "2026-11-27" }],
    });
    expect(resumed.ordersBaselineSeeded).toBe(false);
    expect(resumed.seenOrders).toEqual([{ orderSn: "261127KEEP01", recordedAtMs: 100_000 }]);
    expect(resumed.seenSameDayOrders).toEqual([
      { orderSn: "261127SDKEEP", dateKey: "2026-11-27" },
    ]);

    const legacyParsed = parseDedupState(
      {
        ordersBaselineSeeded: true,
        seenOrders: [{ orderSn: "261127KEEP01", recordedAtMs: 100_000 }],
        baselineUnreadCount: 4,
        lastChatAlertAtMs: 1_700_000_000_000,
        lastChatMessageId: "msg-9",
      },
      recoveryTime,
    );
    expect(legacyParsed.recovered).toBe(false);
    expect(legacyParsed.diagnosticEntry).toBeNull();
    expect(legacyParsed.state).toEqual({
      ordersBaselineSeeded: true,
      seenOrders: [{ orderSn: "261127KEEP01", recordedAtMs: 100_000 }],
      seenSameDayOrders: [],
    });
  });

  it("[SD-DEDUP-01] [SD-DEDUP-02] suppresses Same Day Orders outside the window, surfaces pre-existing morning orders on window open without Baseline Snapshot suppression, and deduplicates across restarts", () => {
    const tMorning = localTimestampMs(2026, 11, 27, 10, 0);
    const tWindowOpen = localTimestampMs(2026, 11, 27, 13, 30);
    const tAfterRestart = localTimestampMs(2026, 11, 27, 13, 42);

    const initialState = createEmptyDedupState();
    const morningEval = evaluateSameDayOrdersBatch(
      initialState,
      [
        makeSameDayOrder("261127AM001", tMorning),
        makeSameDayOrder("261127AM002", tMorning),
      ],
      { withinSameDayWindow: false, nowMs: tMorning },
    );
    expect(morningEval.events).toEqual([]);
    expect(morningEval.nextState.seenSameDayOrders).toEqual([]);
    expect(morningEval.nextState.ordersBaselineSeeded).toBe(false);

    // Even with ordersBaselineSeeded: false, active Same Day Window bypasses Baseline Snapshot suppression.
    const windowOpenEval = evaluateSameDayOrdersBatch(
      morningEval.nextState,
      [
        makeSameDayOrder("261127AM001", tWindowOpen),
        makeSameDayOrder("261127AM002", tWindowOpen),
        makeSameDayOrder("261127PM003", tWindowOpen),
        makeSameDayOrder("261127PM003", tWindowOpen),
      ],
      { withinSameDayWindow: true, nowMs: tWindowOpen },
    );
    expect(windowOpenEval.events.map((event) => event.orderSn)).toEqual([
      "261127AM001",
      "261127AM002",
      "261127PM003",
    ]);
    expect(windowOpenEval.nextState.ordersBaselineSeeded).toBe(false);
    expect(windowOpenEval.nextState.seenOrders).toEqual([]);
    expect(windowOpenEval.nextState.seenSameDayOrders).toEqual([
      { orderSn: "261127AM001", dateKey: "2026-11-27" },
      { orderSn: "261127AM002", dateKey: "2026-11-27" },
      { orderSn: "261127PM003", dateKey: "2026-11-27" },
    ]);

    // Simulate MV3 Service Worker restart via JSON roundtrip + parseDedupState.
    const reloaded = parseDedupState(
      JSON.parse(JSON.stringify(windowOpenEval.nextState)),
      tAfterRestart,
    );
    expect(reloaded.recovered).toBe(false);

    const afterRestartEval = evaluateSameDayOrdersBatch(
      reloaded.state,
      [
        makeSameDayOrder("261127AM001", tAfterRestart),
        makeSameDayOrder("261127SD002", tAfterRestart),
      ],
      { withinSameDayWindow: true, nowMs: tAfterRestart },
    );
    expect(afterRestartEval.events.map((event) => event.orderSn)).toEqual(["261127SD002"]);
    expect(afterRestartEval.nextState.seenSameDayOrders).toEqual([
      { orderSn: "261127AM001", dateKey: "2026-11-27" },
      { orderSn: "261127AM002", dateKey: "2026-11-27" },
      { orderSn: "261127PM003", dateKey: "2026-11-27" },
      { orderSn: "261127SD002", dateKey: "2026-11-27" },
    ]);
  });

  it("[EDGE-SD-DEDUP-01] re-alerts remaining unprocessed Same Day Orders on a new local calendar day while pruning stale prior-day entries", () => {
    const tNov27Window = localTimestampMs(2026, 11, 27, 13, 35);
    const priorDayState: DedupState = {
      ordersBaselineSeeded: true,
      seenOrders: [{ orderSn: "261127INST99", recordedAtMs: tNov27Window - 60_000 }],
      seenSameDayOrders: [
        { orderSn: "261127OLD01", dateKey: "2026-11-26" },
        { orderSn: "261127YEST2", dateKey: "2026-11-26" },
      ],
    };

    const nextDayEval = evaluateSameDayOrdersBatch(
      priorDayState,
      [makeSameDayOrder("261127YEST2", tNov27Window)],
      { withinSameDayWindow: true, nowMs: tNov27Window },
    );

    expect(nextDayEval.localDateKey).toBe("2026-11-27");
    expect(nextDayEval.events.map((event) => event.orderSn)).toEqual(["261127YEST2"]);
    expect(nextDayEval.nextState.seenSameDayOrders).toEqual([
      { orderSn: "261127YEST2", dateKey: "2026-11-27" },
    ]);
    expect(nextDayEval.nextState.seenOrders).toEqual(priorDayState.seenOrders);
    // Original state remains unmutated
    expect(priorDayState.seenSameDayOrders).toHaveLength(2);
  });

  it("[EDGE-SD-DEDUP-04] handles local calendar day rollover at 00:00 during a cross-midnight Same Day Window", () => {
    const t2345 = localTimestampMs(2026, 11, 27, 23, 45);
    const t2355 = localTimestampMs(2026, 11, 27, 23, 55);
    const t0005 = localTimestampMs(2026, 11, 28, 0, 5);
    const t0015 = localTimestampMs(2026, 11, 28, 0, 15);

    const at2345 = evaluateSameDayOrdersBatch(
      createEmptyDedupState(),
      [makeSameDayOrder("261127MIDNT1", t2345)],
      { withinSameDayWindow: true, nowMs: t2345 },
    );
    expect(at2345.events.map((event) => event.orderSn)).toEqual(["261127MIDNT1"]);
    expect(at2345.nextState.seenSameDayOrders).toEqual([
      { orderSn: "261127MIDNT1", dateKey: "2026-11-27" },
    ]);

    const at2355 = evaluateSameDayOrdersBatch(
      at2345.nextState,
      [makeSameDayOrder("261127MIDNT1", t2355)],
      { withinSameDayWindow: true, nowMs: t2355 },
    );
    expect(at2355.events).toEqual([]);
    expect(at2355.nextState.seenSameDayOrders).toEqual([
      { orderSn: "261127MIDNT1", dateKey: "2026-11-27" },
    ]);

    const at0005 = evaluateSameDayOrdersBatch(
      at2355.nextState,
      [makeSameDayOrder("261127MIDNT1", t0005)],
      { withinSameDayWindow: true, nowMs: t0005 },
    );
    expect(at0005.localDateKey).toBe("2026-11-28");
    expect(at0005.events.map((event) => event.orderSn)).toEqual(["261127MIDNT1"]);
    expect(at0005.nextState.seenSameDayOrders).toEqual([
      { orderSn: "261127MIDNT1", dateKey: "2026-11-28" },
    ]);

    const at0015 = evaluateSameDayOrdersBatch(
      at0005.nextState,
      [makeSameDayOrder("261127MIDNT1", t0015)],
      { withinSameDayWindow: true, nowMs: t0015 },
    );
    expect(at0015.events).toEqual([]);
    expect(at0015.nextState.seenSameDayOrders).toEqual([
      { orderSn: "261127MIDNT1", dateKey: "2026-11-28" },
    ]);
  });

  it("isolates Instant Order baseline seeding from Same Day state, deduplicates stored Same Day entries on load, and handles explicit/invalid localDateKey", () => {
    const tNov27 = localTimestampMs(2026, 11, 27, 13, 35);
    const parsedWithDupes = parseDedupState(
      {
        ordersBaselineSeeded: false,
        seenOrders: [],
        seenSameDayOrders: [
          { orderSn: "261127SDDUP", dateKey: "2026-11-27" },
          { orderSn: "261127SDDUP", dateKey: "2026-11-27" },
        ],
      },
      tNov27,
    );
    expect(parsedWithDupes.recovered).toBe(false);
    expect(parsedWithDupes.state.seenSameDayOrders).toEqual([
      { orderSn: "261127SDDUP", dateKey: "2026-11-27" },
    ]);

    const afterInstantBaseline = evaluateOrdersBatch(
      parsedWithDupes.state,
      [makeOrder("261127INST1", tNov27), makeOrder("261127INST2", tNov27)],
      tNov27,
    );
    expect(afterInstantBaseline.seededBaseline).toBe(true);
    expect(afterInstantBaseline.events).toEqual([]);
    expect(afterInstantBaseline.nextState.seenSameDayOrders).toEqual([
      { orderSn: "261127SDDUP", dateKey: "2026-11-27" },
    ]);

    const sameDayEval = evaluateSameDayOrdersBatch(
      afterInstantBaseline.nextState,
      [
        makeSameDayOrder("261127SDDUP", tNov27),
        makeSameDayOrder("261127SD99", tNov27),
      ],
      { withinSameDayWindow: true, nowMs: tNov27, localDateKey: "invalid-date" },
    );
    expect(sameDayEval.localDateKey).toBe("2026-11-27");
    expect(sameDayEval.events.map((event) => event.orderSn)).toEqual(["261127SD99"]);
    expect(sameDayEval.nextState.ordersBaselineSeeded).toBe(true);
    expect(sameDayEval.nextState.seenOrders.map((entry) => entry.orderSn)).toEqual([
      "261127INST1",
      "261127INST2",
    ]);

    const explicitKeyEval = evaluateSameDayOrdersBatch(
      sameDayEval.nextState,
      [makeSameDayOrder("261127SD99", tNov27)],
      { withinSameDayWindow: true, nowMs: tNov27, localDateKey: "2026-11-28" },
    );
    expect(explicitKeyEval.localDateKey).toBe("2026-11-28");
    expect(explicitKeyEval.events.map((event) => event.orderSn)).toEqual(["261127SD99"]);
    expect(explicitKeyEval.nextState.seenSameDayOrders).toEqual([
      { orderSn: "261127SD99", dateKey: "2026-11-28" },
    ]);
  });

  it("preserves today's seenSameDayOrders and prunes prior-day entries when withinSameDayWindow is false, and handles empty batches without mutating state", () => {
    const tNov27AfterClose = localTimestampMs(2026, 11, 27, 14, 5);
    const tNov27Reopened = localTimestampMs(2026, 11, 27, 14, 30);

    const mixedState: DedupState = {
      ordersBaselineSeeded: false,
      seenOrders: [{ orderSn: "261127INST_KEEP", recordedAtMs: tNov27AfterClose - 10_000 }],
      seenSameDayOrders: [
        { orderSn: "261126YEST", dateKey: "2026-11-26" },
        { orderSn: "261127TODAY", dateKey: "2026-11-27" },
      ],
    };

    const closedEval = evaluateSameDayOrdersBatch(
      mixedState,
      [
        makeSameDayOrder("261127TODAY", tNov27AfterClose),
        makeSameDayOrder("261127AFTERCLOSE", tNov27AfterClose),
      ],
      { withinSameDayWindow: false, nowMs: tNov27AfterClose },
    );

    expect(closedEval.events).toEqual([]);
    expect(closedEval.localDateKey).toBe("2026-11-27");
    expect(closedEval.nextState.ordersBaselineSeeded).toBe(false);
    expect(closedEval.nextState.seenOrders).toEqual(mixedState.seenOrders);
    expect(closedEval.nextState.seenSameDayOrders).toEqual([
      { orderSn: "261127TODAY", dateKey: "2026-11-27" },
    ]);

    // Mutating input arrays/entries must not affect returned nextState.
    mixedState.seenOrders[0]!.recordedAtMs = 1;
    mixedState.seenSameDayOrders.push({ orderSn: "MUTATED", dateKey: "2026-11-27" });
    expect(closedEval.nextState.seenOrders[0]?.recordedAtMs).toBe(tNov27AfterClose - 10_000);
    expect(closedEval.nextState.seenSameDayOrders).toHaveLength(1);

    // Reopening the window later the same day suppresses 261127TODAY and alerts 261127AFTERCLOSE once.
    const reopenedEval = evaluateSameDayOrdersBatch(
      closedEval.nextState,
      [
        makeSameDayOrder("261127TODAY", tNov27Reopened),
        makeSameDayOrder("261127AFTERCLOSE", tNov27Reopened),
      ],
      { withinSameDayWindow: true, nowMs: tNov27Reopened },
    );
    expect(reopenedEval.events.map((event) => event.orderSn)).toEqual(["261127AFTERCLOSE"]);

    // Empty batches both inside and outside the window emit zero events and preserve today's entries.
    const emptyOpen = evaluateSameDayOrdersBatch(reopenedEval.nextState, [], {
      withinSameDayWindow: true,
      nowMs: tNov27Reopened,
    });
    expect(emptyOpen.events).toEqual([]);
    expect(emptyOpen.nextState.seenSameDayOrders).toEqual([
      { orderSn: "261127TODAY", dateKey: "2026-11-27" },
      { orderSn: "261127AFTERCLOSE", dateKey: "2026-11-27" },
    ]);

    const emptyClosed = evaluateSameDayOrdersBatch(reopenedEval.nextState, [], {
      withinSameDayWindow: false,
      nowMs: tNov27Reopened,
    });
    expect(emptyClosed.events).toEqual([]);
    expect(emptyClosed.nextState.seenSameDayOrders).toEqual(emptyOpen.nextState.seenSameDayOrders);

    // evaluateOrdersBatch preserves seenSameDayOrders (including cloning) even across baseline seeding.
    const ordersEval = evaluateOrdersBatch(emptyClosed.nextState, [], tNov27Reopened);
    expect(ordersEval.seededBaseline).toBe(true);
    expect(ordersEval.nextState.ordersBaselineSeeded).toBe(true);
    expect(ordersEval.nextState.seenSameDayOrders).toEqual(emptyClosed.nextState.seenSameDayOrders);
  });

  it("handles local 00:00 calendar rollover strictly in local timezone rather than UTC across positive and negative offsets", () => {
    const originalTz = process.env.TZ;
    try {
      // UTC+7: 2026-11-28 00:00:00+07:00 is still 2026-11-27 17:00:00Z in UTC.
      process.env.TZ = "Asia/Jakarta";
      const jakarta2359 = Date.parse("2026-11-27T23:59:59+07:00");
      const jakarta0000 = Date.parse("2026-11-28T00:00:00+07:00");

      const beforeMidnight = evaluateSameDayOrdersBatch(
        createEmptyDedupState(),
        [makeSameDayOrder("261127JKT01", jakarta2359)],
        { withinSameDayWindow: true, nowMs: jakarta2359 },
      );
      expect(beforeMidnight.localDateKey).toBe("2026-11-27");
      expect(beforeMidnight.events).toHaveLength(1);

      const atMidnight = evaluateSameDayOrdersBatch(
        beforeMidnight.nextState,
        [makeSameDayOrder("261127JKT01", jakarta0000)],
        { withinSameDayWindow: true, nowMs: jakarta0000 },
      );
      expect(atMidnight.localDateKey).toBe("2026-11-28");
      expect(atMidnight.events.map((event) => event.orderSn)).toEqual(["261127JKT01"]);
      expect(atMidnight.nextState.seenSameDayOrders).toEqual([
        { orderSn: "261127JKT01", dateKey: "2026-11-28" },
      ]);

      // UTC-8: 2026-11-27 23:45:00-08:00 is already 2026-11-28 07:45:00Z in UTC.
      process.env.TZ = "America/Los_Angeles";
      const la2345 = Date.parse("2026-11-27T23:45:00-08:00");
      const la0000 = Date.parse("2026-11-28T00:00:00-08:00");

      const laBefore = evaluateSameDayOrdersBatch(
        createEmptyDedupState(),
        [makeSameDayOrder("261127LA01", la2345)],
        { withinSameDayWindow: true, nowMs: la2345 },
      );
      expect(laBefore.localDateKey).toBe("2026-11-27");
      expect(laBefore.events).toHaveLength(1);

      const laRollover = evaluateSameDayOrdersBatch(
        laBefore.nextState,
        [makeSameDayOrder("261127LA01", la0000)],
        { withinSameDayWindow: true, nowMs: la0000 },
      );
      expect(laRollover.localDateKey).toBe("2026-11-28");
      expect(laRollover.events.map((event) => event.orderSn)).toEqual(["261127LA01"]);
    } finally {
      if (originalTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = originalTz;
      }
    }
  });

  it("recovers from partial/malformed entries inside seenOrders and seenSameDayOrders, strips legacy chat keys cleanly, and normalizes -0 timestamps", () => {
    const recoveryTime = 1_732_680_700_000;
    const partialCorruptions: unknown[] = [
      {
        ordersBaselineSeeded: true,
        seenOrders: [
          { orderSn: "261127VALID01", recordedAtMs: 1_000 },
          { orderSn: "261127MISSING_TS" },
        ],
      },
      {
        ordersBaselineSeeded: true,
        seenOrders: [],
        seenSameDayOrders: [
          { orderSn: "261127VALIDSD", dateKey: "2026-11-27" },
          { orderSn: "261127MISSING_DATE" },
        ],
      },
      {
        ordersBaselineSeeded: true,
        seenOrders: [],
        seenSameDayOrders: [null],
      },
      {
        ordersBaselineSeeded: true,
        seenOrders: [],
        seenSameDayOrders: [{ orderSn: 12345, dateKey: "2026-11-27" }],
      },
      {
        ordersBaselineSeeded: true,
        seenOrders: [],
        seenSameDayOrders: null,
      },
      {
        ordersBaselineSeeded: true,
      },
      {
        seenOrders: [],
      },
    ];

    for (const payload of partialCorruptions) {
      const parsed = parseDedupState(payload, recoveryTime);
      expect(parsed.recovered).toBe(true);
      expect(parsed.state).toEqual(createEmptyDedupState());
      expect(parsed.diagnosticEntry?.category).toBe("dedup");
    }

    const legacyUnseeded = parseDedupState(
      {
        ordersBaselineSeeded: false,
        seenOrders: [],
        baselineUnreadCount: 0,
        lastChatAlertAtMs: null,
        lastChatMessageId: null,
      },
      recoveryTime,
    );
    expect(legacyUnseeded.recovered).toBe(false);
    expect(legacyUnseeded.diagnosticEntry).toBeNull();
    expect(Object.keys(legacyUnseeded.state).sort()).toEqual([
      "ordersBaselineSeeded",
      "seenOrders",
      "seenSameDayOrders",
    ]);

    const negZeroResult = evaluateOrdersBatch(
      createEmptyDedupState(),
      [makeOrder("261127NEGZERO", 0)],
      -0,
    );
    expect(Object.is(negZeroResult.nextState.seenOrders[0]?.recordedAtMs, 0)).toBe(true);
  });
});
