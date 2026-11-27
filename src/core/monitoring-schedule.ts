export type WeekdayNumber = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export const ALL_WEEKDAYS: readonly WeekdayNumber[] = [0, 1, 2, 3, 4, 5, 6] as const;

export const HH_MM_TIME_REGEX = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export interface ScheduleWindowConfig {
  readonly days: readonly number[];
  readonly startTime: string;
  readonly endTime: string;
}

export interface MonitoringScheduleConfig {
  readonly instantOrderEnabled: boolean;
  readonly instantScheduleEnabled: boolean;
  readonly instantScheduleDays: readonly number[];
  readonly instantScheduleStartTime: string;
  readonly instantScheduleEndTime: string;
  readonly sameDayEnabled: boolean;
  readonly sameDayScheduleEnabled: boolean;
  readonly sameDayScheduleDays: readonly number[];
  readonly sameDayStartTime: string;
  readonly sameDayEndTime: string;
}

export type TierScheduleMode =
  | "disabled"
  | "always-on"
  | "in-window"
  | "outside-window";

export interface TierScheduleStatus {
  enabled: boolean;
  active: boolean;
  mode: TierScheduleMode;
  startTime: string;
  endTime: string;
  nextBoundaryMs: number | null;
}

export interface MonitoringScheduleEvaluation {
  evaluatedAtMs: number;
  localDateKey: string;
  instantActive: boolean;
  sameDayActive: boolean;
  anyTierActive: boolean;
  nextBoundaryMs: number | null;
  instant: TierScheduleStatus;
  sameDay: TierScheduleStatus;
}

interface ParsedScheduleWindow {
  daysSet: Set<number>;
  startMinutes: number;
  endMinutes: number;
  startHour: number;
  startMinute: number;
  endHour: number;
  endMinute: number;
  crossesMidnight: boolean;
}

export function isValidHhMmTime(value: string): boolean {
  return HH_MM_TIME_REGEX.test(value);
}

export function parseHhMmMinutes(value: string): number | null {
  if (!isValidHhMmTime(value)) {
    return null;
  }
  const [hourStr, minuteStr] = value.split(":");
  const hour = Number(hourStr);
  const minute = Number(minuteStr);
  return hour * 60 + minute;
}

function parseScheduleWindow(window: ScheduleWindowConfig): ParsedScheduleWindow | null {
  const startMinutes = parseHhMmMinutes(window.startTime);
  const endMinutes = parseHhMmMinutes(window.endTime);
  if (startMinutes === null || endMinutes === null || startMinutes === endMinutes) {
    return null;
  }

  const daysSet = new Set<number>();
  for (const day of window.days) {
    if (Number.isInteger(day) && day >= 0 && day <= 6) {
      daysSet.add(day);
    }
  }
  if (daysSet.size === 0) {
    return null;
  }

  return {
    daysSet,
    startMinutes,
    endMinutes,
    startHour: Math.floor(startMinutes / 60),
    startMinute: startMinutes % 60,
    endHour: Math.floor(endMinutes / 60),
    endMinute: endMinutes % 60,
    crossesMidnight: startMinutes > endMinutes,
  };
}

export function getLocalCalendarDateKey(nowMs: number): string {
  const date = new Date(Number.isFinite(nowMs) ? nowMs : 0);
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function isWithinScheduleWindow(
  nowMs: number,
  window: ScheduleWindowConfig,
): boolean {
  if (!Number.isFinite(nowMs)) {
    return false;
  }
  const parsed = parseScheduleWindow(window);
  if (parsed === null) {
    return false;
  }

  const date = new Date(nowMs);
  const today = date.getDay();
  const currentMinutes = date.getHours() * 60 + date.getMinutes();

  if (!parsed.crossesMidnight) {
    return (
      parsed.daysSet.has(today) &&
      currentMinutes >= parsed.startMinutes &&
      currentMinutes < parsed.endMinutes
    );
  }

  if (parsed.daysSet.has(today) && currentMinutes >= parsed.startMinutes) {
    return true;
  }
  const yesterday = (today + 6) % 7;
  return parsed.daysSet.has(yesterday) && currentMinutes < parsed.endMinutes;
}

function computeWindowNextBoundaryMs(
  nowMs: number,
  window: ScheduleWindowConfig,
): number | null {
  if (!Number.isFinite(nowMs)) {
    return null;
  }
  const parsed = parseScheduleWindow(window);
  if (parsed === null) {
    return null;
  }

  const baseDate = new Date(nowMs);
  const baseYear = baseDate.getFullYear();
  const baseMonth = baseDate.getMonth();
  const baseDay = baseDate.getDate();

  let earliestBoundaryMs: number | null = null;

  // Scan [-1, +8] local calendar days to capture spilled cross-midnight ends and 7-day wraps.
  for (let dayOffset = -1; dayOffset <= 8; dayOffset += 1) {
    const anchor = new Date(baseYear, baseMonth, baseDay + dayOffset, 0, 0, 0, 0);
    if (!parsed.daysSet.has(anchor.getDay())) {
      continue;
    }

    const startMs = new Date(
      anchor.getFullYear(),
      anchor.getMonth(),
      anchor.getDate(),
      parsed.startHour,
      parsed.startMinute,
      0,
      0,
    ).getTime();

    const endDayOffset = parsed.crossesMidnight ? 1 : 0;
    const endMs = new Date(
      anchor.getFullYear(),
      anchor.getMonth(),
      anchor.getDate() + endDayOffset,
      parsed.endHour,
      parsed.endMinute,
      0,
      0,
    ).getTime();

    if (startMs > nowMs && (earliestBoundaryMs === null || startMs < earliestBoundaryMs)) {
      earliestBoundaryMs = startMs;
    }
    if (endMs > nowMs && (earliestBoundaryMs === null || endMs < earliestBoundaryMs)) {
      earliestBoundaryMs = endMs;
    }
  }

  return earliestBoundaryMs;
}

function evaluateTierSchedule(
  enabled: boolean,
  scheduleEnabled: boolean,
  window: ScheduleWindowConfig,
  nowMs: number,
): TierScheduleStatus {
  if (!enabled) {
    return {
      enabled: false,
      active: false,
      mode: "disabled",
      startTime: window.startTime,
      endTime: window.endTime,
      nextBoundaryMs: null,
    };
  }

  if (!scheduleEnabled) {
    return {
      enabled: true,
      active: true,
      mode: "always-on",
      startTime: window.startTime,
      endTime: window.endTime,
      nextBoundaryMs: null,
    };
  }

  const active = isWithinScheduleWindow(nowMs, window);
  return {
    enabled: true,
    active,
    mode: active ? "in-window" : "outside-window",
    startTime: window.startTime,
    endTime: window.endTime,
    nextBoundaryMs: computeWindowNextBoundaryMs(nowMs, window),
  };
}

function minBoundaryMs(
  first: number | null,
  second: number | null,
): number | null {
  if (first === null) {
    return second;
  }
  if (second === null) {
    return first;
  }
  return Math.min(first, second);
}

export function evaluateMonitoringSchedule(
  config: MonitoringScheduleConfig,
  nowMs: number,
): MonitoringScheduleEvaluation {
  const instant = evaluateTierSchedule(
    config.instantOrderEnabled,
    config.instantScheduleEnabled,
    {
      days: config.instantScheduleDays,
      startTime: config.instantScheduleStartTime,
      endTime: config.instantScheduleEndTime,
    },
    nowMs,
  );

  const sameDay = evaluateTierSchedule(
    config.sameDayEnabled,
    config.sameDayScheduleEnabled,
    {
      days: config.sameDayScheduleDays,
      startTime: config.sameDayStartTime,
      endTime: config.sameDayEndTime,
    },
    nowMs,
  );

  return {
    evaluatedAtMs: nowMs,
    localDateKey: getLocalCalendarDateKey(nowMs),
    instantActive: instant.active,
    sameDayActive: sameDay.active,
    anyTierActive: instant.active || sameDay.active,
    nextBoundaryMs: minBoundaryMs(instant.nextBoundaryMs, sameDay.nextBoundaryMs),
    instant,
    sameDay,
  };
}

export function computeNextScheduleBoundaryMs(
  config: MonitoringScheduleConfig,
  nowMs: number,
): number | null {
  return evaluateMonitoringSchedule(config, nowMs).nextBoundaryMs;
}
