import { describe, expect, it } from "vitest";
import {
  computeNextScheduleBoundaryMs,
  evaluateMonitoringSchedule,
  getLocalCalendarDateKey,
  isWithinScheduleWindow,
  type MonitoringScheduleConfig,
} from "../src/core/monitoring-schedule.js";

function localTs(
  year: number,
  month1Based: number,
  day: number,
  hour: number,
  minute: number,
  second = 0,
): number {
  return new Date(year, month1Based - 1, day, hour, minute, second, 0).getTime();
}

function buildScheduleConfig(
  overrides: Partial<MonitoringScheduleConfig> = {},
): MonitoringScheduleConfig {
  return {
    instantOrderEnabled: true,
    instantScheduleEnabled: false,
    instantScheduleDays: [0, 1, 2, 3, 4, 5, 6],
    instantScheduleStartTime: "08:00",
    instantScheduleEndTime: "17:00",
    sameDayEnabled: true,
    sameDayScheduleDays: [0, 1, 2, 3, 4, 5, 6],
    sameDayStartTime: "13:30",
    sameDayEndTime: "14:00",
    ...overrides,
  };
}

describe("Monitoring Schedule Engine", () => {
  it("[SCHED-01] evaluates independent Instant Order and Same Day Order schedules in local browser time across weekdays and [start, end) intervals", () => {
    const config = buildScheduleConfig({
      instantScheduleEnabled: true,
      instantScheduleDays: [1, 2, 3, 4, 5],
      instantScheduleStartTime: "08:00",
      instantScheduleEndTime: "17:00",
      sameDayEnabled: true,
      sameDayScheduleDays: [0, 1, 2, 3, 4, 5, 6],
      sameDayStartTime: "13:30",
      sameDayEndTime: "14:00",
    });

    // 2026-11-30 is Monday (day 1)
    const mon0800 = evaluateMonitoringSchedule(config, localTs(2026, 11, 30, 8, 0));
    expect(mon0800.instantActive).toBe(true);
    expect(mon0800.sameDayActive).toBe(false);
    expect(mon0800.anyTierActive).toBe(true);
    expect(mon0800.instant.mode).toBe("in-window");
    expect(mon0800.sameDay.mode).toBe("outside-window");

    const mon1015 = evaluateMonitoringSchedule(config, localTs(2026, 11, 30, 10, 15));
    expect(mon1015.instantActive).toBe(true);
    expect(mon1015.sameDayActive).toBe(false);
    expect(mon1015.anyTierActive).toBe(true);

    const mon1345 = evaluateMonitoringSchedule(config, localTs(2026, 11, 30, 13, 45));
    expect(mon1345.instantActive).toBe(true);
    expect(mon1345.sameDayActive).toBe(true);
    expect(mon1345.anyTierActive).toBe(true);
    expect(mon1345.instant.mode).toBe("in-window");
    expect(mon1345.sameDay.mode).toBe("in-window");

    // Half-open [start, end): 14:00 excludes Same Day; 17:00 excludes Instant
    const mon1400 = evaluateMonitoringSchedule(config, localTs(2026, 11, 30, 14, 0));
    expect(mon1400.instantActive).toBe(true);
    expect(mon1400.sameDayActive).toBe(false);

    const mon1700 = evaluateMonitoringSchedule(config, localTs(2026, 11, 30, 17, 0));
    expect(mon1700.instantActive).toBe(false);
    expect(mon1700.sameDayActive).toBe(false);
    expect(mon1700.anyTierActive).toBe(false);

    const mon1800 = evaluateMonitoringSchedule(config, localTs(2026, 11, 30, 18, 0));
    expect(mon1800.instantActive).toBe(false);
    expect(mon1800.sameDayActive).toBe(false);
    expect(mon1800.anyTierActive).toBe(false);

    // 2026-11-29 is Sunday (day 0): Instant off, Same Day active at 13:30
    const sun1015 = evaluateMonitoringSchedule(config, localTs(2026, 11, 29, 10, 15));
    expect(sun1015.instantActive).toBe(false);
    expect(sun1015.sameDayActive).toBe(false);

    const sun1330 = evaluateMonitoringSchedule(config, localTs(2026, 11, 29, 13, 30));
    expect(sun1330.instantActive).toBe(false);
    expect(sun1330.sameDayActive).toBe(true);
    expect(sun1330.anyTierActive).toBe(true);
  });

  it("[SCHED-03] supports cross-midnight schedule windows accurately across weekday boundaries", () => {
    const config = buildScheduleConfig({
      instantScheduleEnabled: true,
      instantScheduleDays: [5], // Friday only
      instantScheduleStartTime: "22:00",
      instantScheduleEndTime: "06:00",
      sameDayEnabled: false,
    });

    // 2026-11-27 is Friday (day 5); 2026-11-28 is Saturday (day 6)
    const fri0215 = evaluateMonitoringSchedule(config, localTs(2026, 11, 27, 2, 15));
    expect(fri0215.instantActive).toBe(false);

    const fri2200 = evaluateMonitoringSchedule(config, localTs(2026, 11, 27, 22, 0));
    expect(fri2200.instantActive).toBe(true);

    const fri2330 = evaluateMonitoringSchedule(config, localTs(2026, 11, 27, 23, 30));
    expect(fri2330.instantActive).toBe(true);

    const sat0215 = evaluateMonitoringSchedule(config, localTs(2026, 11, 28, 2, 15));
    expect(sat0215.instantActive).toBe(true);

    const sat0600 = evaluateMonitoringSchedule(config, localTs(2026, 11, 28, 6, 0));
    expect(sat0600.instantActive).toBe(false);

    // Direct isWithinScheduleWindow check on Sunday -> Monday rollover
    const sunNight = { days: [0], startTime: "23:30", endTime: "00:30" };
    expect(isWithinScheduleWindow(localTs(2026, 11, 29, 23, 45), sunNight)).toBe(true);
    expect(isWithinScheduleWindow(localTs(2026, 11, 30, 0, 15), sunNight)).toBe(true);
    expect(isWithinScheduleWindow(localTs(2026, 11, 30, 0, 30), sunNight)).toBe(false);
  });

  it("[EDGE-SCHED-01] treats instantScheduleEnabled: false as 24/7 active regardless of start and end timestamps", () => {
    const config = buildScheduleConfig({
      instantOrderEnabled: true,
      instantScheduleEnabled: false,
      instantScheduleDays: [1], // Monday only if schedule were enabled
      instantScheduleStartTime: "08:00",
      instantScheduleEndTime: "17:00",
      sameDayEnabled: false,
    });

    // Sunday 03:00 local time
    const sun0300 = evaluateMonitoringSchedule(config, localTs(2026, 11, 29, 3, 0));
    expect(sun0300.instantActive).toBe(true);
    expect(sun0300.anyTierActive).toBe(true);
    expect(sun0300.instant.mode).toBe("always-on");
    expect(sun0300.instant.nextBoundaryMs).toBeNull();

    // When instantOrderEnabled is false, tier is disabled even if instantScheduleEnabled is false
    const disabled = evaluateMonitoringSchedule(
      { ...config, instantOrderEnabled: false },
      localTs(2026, 11, 29, 3, 0),
    );
    expect(disabled.instantActive).toBe(false);
    expect(disabled.instant.mode).toBe("disabled");
  });

  it("[EDGE-SCHED-02] computes the exact next local schedule boundary wakeup timestamp across weekday gaps and next-week wraps", () => {
    const config = buildScheduleConfig({
      instantOrderEnabled: false,
      sameDayEnabled: true,
      sameDayScheduleDays: [1, 3, 5], // Mon, Wed, Fri
      sameDayStartTime: "13:30",
      sameDayEndTime: "14:00",
    });

    // Friday 2026-11-27 14:05 -> next boundary is Monday 2026-11-30 13:30
    const nextMs = computeNextScheduleBoundaryMs(config, localTs(2026, 11, 27, 14, 5));
    expect(nextMs).toBe(localTs(2026, 11, 30, 13, 30));

    // Wrap around full week: Monday-only schedule evaluated on Monday 14:00 -> next Monday 13:30
    const mondayOnly = buildScheduleConfig({
      instantOrderEnabled: false,
      sameDayEnabled: true,
      sameDayScheduleDays: [1],
      sameDayStartTime: "13:30",
      sameDayEndTime: "14:00",
    });
    expect(computeNextScheduleBoundaryMs(mondayOnly, localTs(2026, 11, 30, 14, 0))).toBe(
      localTs(2026, 12, 7, 13, 30),
    );

    // Multi-tier earliest boundary: Instant 08:00-17:00 + Same Day 13:30-14:00 at Mon 10:15 -> 13:30
    const bothScheduled = buildScheduleConfig({
      instantOrderEnabled: true,
      instantScheduleEnabled: true,
      instantScheduleDays: [1, 2, 3, 4, 5],
      instantScheduleStartTime: "08:00",
      instantScheduleEndTime: "17:00",
      sameDayEnabled: true,
      sameDayScheduleDays: [0, 1, 2, 3, 4, 5, 6],
      sameDayStartTime: "13:30",
      sameDayEndTime: "14:00",
    });
    const evalMon1015 = evaluateMonitoringSchedule(
      bothScheduled,
      localTs(2026, 11, 30, 10, 15),
    );
    expect(evalMon1015.instant.nextBoundaryMs).toBe(localTs(2026, 11, 30, 17, 0));
    expect(evalMon1015.sameDay.nextBoundaryMs).toBe(localTs(2026, 11, 30, 13, 30));
    expect(evalMon1015.nextBoundaryMs).toBe(localTs(2026, 11, 30, 13, 30));
  });

  it("[EDGE-SCHED-03] returns window end boundary when inside an active window (including cross-midnight) and null when both tiers are disabled", () => {
    const crossMidnightConfig = buildScheduleConfig({
      instantOrderEnabled: true,
      instantScheduleEnabled: true,
      instantScheduleDays: [5],
      instantScheduleStartTime: "22:00",
      instantScheduleEndTime: "06:00",
      sameDayEnabled: false,
    });

    // Saturday 2026-11-28 02:15 (inside Friday 22:00-06:00) -> Saturday 06:00
    expect(
      computeNextScheduleBoundaryMs(crossMidnightConfig, localTs(2026, 11, 28, 2, 15)),
    ).toBe(localTs(2026, 11, 28, 6, 0));

    // Both tiers disabled -> null
    const bothDisabled = buildScheduleConfig({
      instantOrderEnabled: false,
      sameDayEnabled: false,
    });
    expect(computeNextScheduleBoundaryMs(bothDisabled, localTs(2026, 11, 28, 2, 15))).toBeNull();

    // Instant 24/7 + Same Day disabled -> null (no finite schedule boundary)
    const alwaysOnOnly = buildScheduleConfig({
      instantOrderEnabled: true,
      instantScheduleEnabled: false,
      sameDayEnabled: false,
    });
    expect(computeNextScheduleBoundaryMs(alwaysOnOnly, localTs(2026, 11, 28, 2, 15))).toBeNull();
  });

  it("formats local calendar date keys accurately across midnight rollover and handles invalid windows safely", () => {
    expect(getLocalCalendarDateKey(localTs(2026, 11, 27, 23, 59, 59))).toBe("2026-11-27");
    expect(getLocalCalendarDateKey(localTs(2026, 11, 28, 0, 0, 0))).toBe("2026-11-28");
    expect(getLocalCalendarDateKey(localTs(2026, 1, 5, 9, 5, 0))).toBe("2026-01-05");

    expect(
      isWithinScheduleWindow(localTs(2026, 11, 27, 10, 0), {
        days: [],
        startTime: "09:00",
        endTime: "10:00",
      }),
    ).toBe(false);
    expect(
      isWithinScheduleWindow(localTs(2026, 11, 27, 10, 0), {
        days: [0, 1, 2, 3, 4, 5, 6],
        startTime: "09:00",
        endTime: "09:00",
      }),
    ).toBe(false);
    expect(
      isWithinScheduleWindow(localTs(2026, 11, 27, 10, 0), {
        days: [0, 1, 2, 3, 4, 5, 6],
        startTime: "8:00",
        endTime: "17:00",
      }),
    ).toBe(false);
    expect(
      isWithinScheduleWindow(Number.NaN, {
        days: [0, 1, 2, 3, 4, 5, 6],
        startTime: "08:00",
        endTime: "17:00",
      }),
    ).toBe(false);
  });

  it("handles year boundaries, exact boundary timestamps, and multi-tier active boundaries accurately", () => {
    // 2026-12-31 is Thursday (day 4); 2027-01-01 is Friday (day 5)
    expect(getLocalCalendarDateKey(localTs(2026, 12, 31, 23, 59, 59))).toBe("2026-12-31");
    expect(getLocalCalendarDateKey(localTs(2027, 1, 1, 0, 0, 0))).toBe("2027-01-01");

    const nyeCrossMidnight = buildScheduleConfig({
      instantOrderEnabled: true,
      instantScheduleEnabled: true,
      instantScheduleDays: [4],
      instantScheduleStartTime: "22:00",
      instantScheduleEndTime: "06:00",
      sameDayEnabled: false,
    });
    expect(
      evaluateMonitoringSchedule(nyeCrossMidnight, localTs(2026, 12, 31, 23, 30)).instantActive,
    ).toBe(true);
    expect(
      evaluateMonitoringSchedule(nyeCrossMidnight, localTs(2027, 1, 1, 2, 15)).instantActive,
    ).toBe(true);
    expect(
      evaluateMonitoringSchedule(nyeCrossMidnight, localTs(2027, 1, 1, 6, 0)).instantActive,
    ).toBe(false);
    expect(
      computeNextScheduleBoundaryMs(nyeCrossMidnight, localTs(2026, 12, 31, 23, 30)),
    ).toBe(localTs(2027, 1, 1, 6, 0));

    // Exact start/end boundaries advance strictly to the next upcoming boundary
    const friCrossMidnight = buildScheduleConfig({
      instantOrderEnabled: true,
      instantScheduleEnabled: true,
      instantScheduleDays: [5],
      instantScheduleStartTime: "22:00",
      instantScheduleEndTime: "06:00",
      sameDayEnabled: false,
    });
    expect(
      computeNextScheduleBoundaryMs(friCrossMidnight, localTs(2026, 11, 27, 22, 0, 0)),
    ).toBe(localTs(2026, 11, 28, 6, 0));
    expect(
      computeNextScheduleBoundaryMs(friCrossMidnight, localTs(2026, 11, 28, 6, 0, 0)),
    ).toBe(localTs(2026, 12, 4, 22, 0));

    // Both tiers active simultaneously -> returns earliest end boundary (14:00 vs 17:00)
    const bothActive = buildScheduleConfig({
      instantOrderEnabled: true,
      instantScheduleEnabled: true,
      instantScheduleDays: [1],
      instantScheduleStartTime: "08:00",
      instantScheduleEndTime: "17:00",
      sameDayEnabled: true,
      sameDayScheduleDays: [1],
      sameDayStartTime: "13:30",
      sameDayEndTime: "14:00",
    });
    expect(computeNextScheduleBoundaryMs(bothActive, localTs(2026, 11, 30, 13, 45))).toBe(
      localTs(2026, 11, 30, 14, 0),
    );

    // Instant 24/7 + Same Day scheduled -> returns Same Day boundary
    const alwaysOnPlusSameDay = buildScheduleConfig({
      instantOrderEnabled: true,
      instantScheduleEnabled: false,
      sameDayEnabled: true,
      sameDayScheduleDays: [1],
      sameDayStartTime: "13:30",
      sameDayEndTime: "14:00",
    });
    expect(computeNextScheduleBoundaryMs(alwaysOnPlusSameDay, localTs(2026, 11, 30, 10, 15))).toBe(
      localTs(2026, 11, 30, 13, 30),
    );
    expect(computeNextScheduleBoundaryMs(alwaysOnPlusSameDay, Number.NaN)).toBeNull();
  });
});
