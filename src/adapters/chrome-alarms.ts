export interface AlarmCreateInfo {
  when?: number;
  delayInMinutes?: number;
  periodInMinutes?: number;
}

export interface AlarmInfo {
  name: string;
  scheduledTime: number;
  periodInMinutes?: number;
}

export interface ChromeAlarmsApi {
  create(name: string, alarmInfo: AlarmCreateInfo): Promise<void> | void;
  clear(name: string): Promise<boolean>;
  get(name: string): Promise<AlarmInfo | undefined>;
  getAll(): Promise<AlarmInfo[]>;
}

export interface AlarmsAdapter {
  scheduleOnceAt(name: string, whenMs: number): Promise<void>;
  scheduleInMs(name: string, delayMs: number, nowMs?: number): Promise<void>;
  scheduleInMinutes(name: string, delayInMinutes: number): Promise<void>;
  schedulePeriodic(
    name: string,
    periodInMinutes: number,
    delayInMinutes?: number,
  ): Promise<void>;
  clear(name: string): Promise<boolean>;
  get(name: string): Promise<AlarmInfo | undefined>;
  getAll(): Promise<AlarmInfo[]>;
}

function createDefaultChromeAlarmsApi(): ChromeAlarmsApi {
  return {
    create: (name, alarmInfo) => chrome.alarms.create(name, alarmInfo),
    clear: (name) => chrome.alarms.clear(name),
    get: (name) => chrome.alarms.get(name),
    getAll: () => chrome.alarms.getAll(),
  };
}

export function createAlarmsAdapter(
  alarmsApi?: ChromeAlarmsApi,
): AlarmsAdapter {
  const api = alarmsApi ?? createDefaultChromeAlarmsApi();

  return {
    async scheduleOnceAt(name: string, whenMs: number): Promise<void> {
      const normalizedWhen = Number.isFinite(whenMs) ? Math.max(0, Math.ceil(whenMs)) : 0;
      await Promise.resolve(api.create(name, { when: normalizedWhen }));
    },

    async scheduleInMs(
      name: string,
      delayMs: number,
      nowMs: number = Date.now(),
    ): Promise<void> {
      const safeDelayMs = Number.isFinite(delayMs) ? Math.max(0, Math.ceil(delayMs)) : 0;
      const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
      await Promise.resolve(api.create(name, { when: safeNowMs + safeDelayMs }));
    },

    async scheduleInMinutes(name: string, delayInMinutes: number): Promise<void> {
      const safeMinutes = Number.isFinite(delayInMinutes)
        ? Math.max(0, delayInMinutes)
        : 0;
      await Promise.resolve(api.create(name, { delayInMinutes: safeMinutes }));
    },

    async schedulePeriodic(
      name: string,
      periodInMinutes: number,
      delayInMinutes?: number,
    ): Promise<void> {
      const safePeriod = Number.isFinite(periodInMinutes)
        ? Math.max(0.1, periodInMinutes)
        : 1;
      const info: AlarmCreateInfo = { periodInMinutes: safePeriod };
      if (delayInMinutes !== undefined && Number.isFinite(delayInMinutes)) {
        info.delayInMinutes = Math.max(0, delayInMinutes);
      }
      await Promise.resolve(api.create(name, info));
    },

    async clear(name: string): Promise<boolean> {
      return Promise.resolve(api.clear(name));
    },

    async get(name: string): Promise<AlarmInfo | undefined> {
      return Promise.resolve(api.get(name));
    },

    async getAll(): Promise<AlarmInfo[]> {
      return Promise.resolve(api.getAll());
    },
  };
}
