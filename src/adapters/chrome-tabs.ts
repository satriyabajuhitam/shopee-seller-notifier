export interface TrackedTabInfo {
  id: number;
  url: string;
  windowId: number;
  active: boolean;
  autoDiscardable?: boolean;
  discarded?: boolean;
}

export interface TrackedWindowInfo {
  id: number;
  focused: boolean;
}

export interface ChromeTabsApi {
  query(queryInfo: {
    url?: string | string[];
    active?: boolean;
    windowId?: number;
  }): Promise<TrackedTabInfo[]>;
  get(tabId: number): Promise<TrackedTabInfo | undefined>;
  update(
    tabId: number,
    updateProperties: { autoDiscardable?: boolean; active?: boolean },
  ): Promise<TrackedTabInfo | undefined>;
  reload(tabId: number, reloadProperties?: { bypassCache?: boolean }): Promise<void>;
  create?(createProperties: { url: string; active?: boolean }): Promise<TrackedTabInfo | undefined>;
}

export interface ChromeWindowsApi {
  get(windowId: number): Promise<TrackedWindowInfo | undefined>;
  update?(
    windowId: number,
    updateInfo: { focused?: boolean },
  ): Promise<TrackedWindowInfo | undefined>;
}

export interface ChromeActionApi {
  setBadgeText(details: { text: string }): Promise<void>;
  setBadgeBackgroundColor(details: { color: string }): Promise<void>;
  setTitle?(details: { title: string }): Promise<void>;
}

export interface TabsAdapter {
  queryTabs(urlPatterns?: string[]): Promise<TrackedTabInfo[]>;
  getTab(tabId: number): Promise<TrackedTabInfo | undefined>;
  setAutoDiscardable(
    tabId: number,
    autoDiscardable: boolean,
  ): Promise<TrackedTabInfo | undefined>;
  reloadTab(tabId: number, bypassCache?: boolean): Promise<void>;
  getWindow(windowId: number): Promise<TrackedWindowInfo | undefined>;
}

export interface ActionBadgeAdapter {
  setWarningBadge(text: string, color: string, title?: string): Promise<void>;
  clearBadge(title?: string): Promise<void>;
}

export function normalizeChromeTab(tab: chrome.tabs.Tab): TrackedTabInfo | null {
  if (typeof tab.id !== "number" || typeof tab.url !== "string") {
    return null;
  }
  return {
    id: tab.id,
    url: tab.url,
    windowId: typeof tab.windowId === "number" ? tab.windowId : -1,
    active: Boolean(tab.active),
    autoDiscardable: tab.autoDiscardable,
    discarded: tab.discarded,
  };
}

export function normalizeChromeWindow(win: chrome.windows.Window): TrackedWindowInfo | null {
  if (typeof win.id !== "number") {
    return null;
  }
  return {
    id: win.id,
    focused: Boolean(win.focused),
  };
}

export function createDefaultChromeTabsApi(): ChromeTabsApi {
  return {
    async query(queryInfo) {
      const results = await chrome.tabs.query(queryInfo);
      const normalized: TrackedTabInfo[] = [];
      for (const tab of results) {
        const mapped = normalizeChromeTab(tab);
        if (mapped) {
          normalized.push(mapped);
        }
      }
      return normalized;
    },
    async get(tabId) {
      try {
        const tab = await chrome.tabs.get(tabId);
        return normalizeChromeTab(tab) ?? undefined;
      } catch {
        return undefined;
      }
    },
    async update(tabId, updateProperties) {
      const updated = await chrome.tabs.update(tabId, updateProperties);
      return updated ? (normalizeChromeTab(updated) ?? undefined) : undefined;
    },
    async reload(tabId, reloadProperties) {
      if (reloadProperties !== undefined) {
        await chrome.tabs.reload(tabId, reloadProperties);
        return;
      }
      await chrome.tabs.reload(tabId);
    },
    async create(createProperties) {
      const created = await chrome.tabs.create(createProperties);
      return normalizeChromeTab(created) ?? undefined;
    },
  };
}

export function createDefaultChromeWindowsApi(): ChromeWindowsApi {
  return {
    async get(windowId) {
      try {
        const win = await chrome.windows.get(windowId);
        return normalizeChromeWindow(win) ?? undefined;
      } catch {
        return undefined;
      }
    },
    async update(windowId, updateInfo) {
      const win = await chrome.windows.update(windowId, updateInfo);
      return normalizeChromeWindow(win) ?? undefined;
    },
  };
}

function createDefaultChromeActionApi(): ChromeActionApi {
  return {
    setBadgeText: (details) => chrome.action.setBadgeText(details),
    setBadgeBackgroundColor: (details) => chrome.action.setBadgeBackgroundColor(details),
    setTitle: (details) => chrome.action.setTitle(details),
  };
}

export function createChromeTabsAdapter(deps: {
  tabs?: ChromeTabsApi;
  windows?: ChromeWindowsApi;
} = {}): TabsAdapter {
  const tabsApi = deps.tabs ?? createDefaultChromeTabsApi();
  const windowsApi = deps.windows ?? createDefaultChromeWindowsApi();

  return {
    async queryTabs(urlPatterns?: string[]): Promise<TrackedTabInfo[]> {
      if (urlPatterns && urlPatterns.length > 0) {
        return tabsApi.query({ url: urlPatterns });
      }
      return tabsApi.query({});
    },

    async getTab(tabId: number): Promise<TrackedTabInfo | undefined> {
      return tabsApi.get(tabId);
    },

    async setAutoDiscardable(
      tabId: number,
      autoDiscardable: boolean,
    ): Promise<TrackedTabInfo | undefined> {
      return tabsApi.update(tabId, { autoDiscardable });
    },

    async reloadTab(tabId: number, bypassCache = false): Promise<void> {
      await tabsApi.reload(tabId, { bypassCache });
    },

    async getWindow(windowId: number): Promise<TrackedWindowInfo | undefined> {
      return windowsApi.get(windowId);
    },
  };
}

export function createChromeActionBadgeAdapter(
  action?: ChromeActionApi,
): ActionBadgeAdapter {
  const actionApi = action ?? createDefaultChromeActionApi();

  return {
    async setWarningBadge(
      text: string,
      color: string,
      title?: string,
    ): Promise<void> {
      await actionApi.setBadgeText({ text });
      await actionApi.setBadgeBackgroundColor({ color });
      if (title !== undefined && actionApi.setTitle) {
        await actionApi.setTitle({ title });
      }
    },

    async clearBadge(title = "Shopee Seller Notifier"): Promise<void> {
      await actionApi.setBadgeText({ text: "" });
      if (actionApi.setTitle) {
        await actionApi.setTitle({ title });
      }
    },
  };
}
