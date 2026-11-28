import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChromeStorageLocalArea } from "../src/adapters/chrome-storage.js";
import type { ChromeTabsApi, ChromeWindowsApi, TrackedTabInfo } from "../src/adapters/chrome-tabs.js";
import {
  GET_HEALTH_STATUS_MESSAGE_TYPE,
  TEST_DESKTOP_AUDIO_MESSAGE_TYPE,
  TEST_TELEGRAM_MESSAGE_TYPE,
  TEST_WHATSAPP_MESSAGE_TYPE,
} from "../src/background/service-worker.js";
import { loadValidatedConfig } from "../src/core/config.js";
import { createChromeLocalStorageAdapter } from "../src/adapters/chrome-storage.js";
import {
  DEFAULT_EXTENSION_CONFIG,
  STORAGE_KEYS,
  type ExtensionConfig,
  type HealthStatus,
} from "../src/core/contracts.js";
import {
  initPopupController,
  type PopupAnchorElement,
  type PopupButtonElement,
  type PopupDocument,
  type PopupDomElement,
  type PopupInputElement,
  type PopupRuntimeApi,
} from "../src/ui/popup/popup.js";

const BASE_NOW_MS = 1_732_680_000_000;
const VALID_BOT_TOKEN = "123456789:ABCDEFghijKLMNOpqrstUVwxyz";
const VALID_CHAT_ID = "987654321";

class FakeDomNode
  implements PopupDomElement, PopupInputElement, PopupButtonElement, PopupAnchorElement
{
  readonly tagName: string;
  id = "";
  className = "";
  hidden = false;
  type = "";
  checked = false;
  disabled = false;
  href = "";
  target = "";
  rel = "";

  private ownText = "";
  readonly attributes = new Map<string, string>();
  readonly children: FakeDomNode[] = [];
  private readonly listeners = new Map<
    string,
    Array<(event: { preventDefault(): void }) => void>
  >();

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase();
  }

  get textContent(): string | null {
    if (this.children.length === 0) {
      return this.ownText;
    }
    const parts: string[] = [];
    if (this.ownText.length > 0) {
      parts.push(this.ownText);
    }
    for (const child of this.children) {
      const childText = child.textContent;
      if (childText !== null && childText.length > 0) {
        parts.push(childText);
      }
    }
    return parts.join(" ");
  }

  set textContent(value: string | null) {
    this.children.length = 0;
    this.ownText = value ?? "";
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "id") {
      this.id = value;
    } else if (name === "class") {
      this.className = value;
    } else if (name === "href") {
      this.href = value;
    } else if (name === "type") {
      this.type = value;
    }
  }

  getAttribute(name: string): string | null {
    if (name === "id" && this.id.length > 0) {
      return this.id;
    }
    if (name === "href" && this.href.length > 0) {
      return this.href;
    }
    return this.attributes.get(name) ?? null;
  }

  append(...nodes: Array<PopupDomElement | string>): void {
    for (const node of nodes) {
      if (typeof node === "string") {
        const span = new FakeDomNode("span");
        span.textContent = node;
        this.children.push(span);
      } else if (node instanceof FakeDomNode) {
        this.children.push(node);
      }
    }
  }

  replaceChildren(...nodes: Array<PopupDomElement | string>): void {
    this.children.length = 0;
    this.ownText = "";
    this.append(...nodes);
  }

  addEventListener(
    type: string,
    listener: (event: { preventDefault(): void }) => void,
  ): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  dispatch(type: string): { defaultPrevented: boolean } {
    let defaultPrevented = false;
    const event = {
      preventDefault() {
        defaultPrevented = true;
      },
    };
    const handlers = this.listeners.get(type) ?? [];
    for (const handler of handlers) {
      handler(event);
    }
    return { defaultPrevented };
  }

  click(): { defaultPrevented: boolean } {
    if (this.disabled) {
      return { defaultPrevented: false };
    }
    return this.dispatch("click");
  }

  toggle(nextChecked: boolean): void {
    if (this.disabled) {
      return;
    }
    this.checked = nextChecked;
    this.dispatch("change");
  }

  findById(targetId: string): FakeDomNode | null {
    if (this.id === targetId) {
      return this;
    }
    for (const child of this.children) {
      const found = child.findById(targetId);
      if (found) {
        return found;
      }
    }
    return null;
  }
}

function createFakePopupDocument() {
  const root = new FakeDomNode("main");
  root.id = "app";

  function createEl(tagName: "input"): FakeDomNode;
  function createEl(tagName: "button"): FakeDomNode;
  function createEl(tagName: "a"): FakeDomNode;
  function createEl(tagName: string): FakeDomNode;
  function createEl(tagName: string): FakeDomNode {
    return new FakeDomNode(tagName);
  }

  const doc: PopupDocument = {
    getElementById(elementId: string): PopupDomElement | null {
      return root.findById(elementId);
    },
    createElement: createEl,
    append(parent: PopupDomElement, ...nodes: Array<PopupDomElement | string>): void {
      if (parent instanceof FakeDomNode) {
        parent.append(...nodes);
      }
    },
    replaceChildren(
      parent: PopupDomElement,
      ...nodes: Array<PopupDomElement | string>
    ): void {
      if (parent instanceof FakeDomNode) {
        parent.replaceChildren(...nodes);
      }
    },
  };

  return {
    root,
    doc,
    byId(id: string): FakeDomNode {
      const found = root.findById(id);
      if (!found) {
        throw new Error(`Expected element #${id} to exist in Popup DOM`);
      }
      return found;
    },
  };
}

function createFakeStorageArea(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const area: ChromeStorageLocalArea = {
    async get(keys: string | string[]): Promise<Record<string, unknown>> {
      const keyList = Array.isArray(keys) ? keys : [keys];
      const result: Record<string, unknown> = {};
      for (const key of keyList) {
        if (store.has(key)) {
          result[key] = structuredClone(store.get(key));
        }
      }
      return result;
    },
    async set(items: Record<string, unknown>): Promise<void> {
      for (const [key, value] of Object.entries(items)) {
        store.set(key, structuredClone(value));
      }
    },
    async remove(keys: string | string[]): Promise<void> {
      const keyList = Array.isArray(keys) ? keys : [keys];
      for (const key of keyList) {
        store.delete(key);
      }
    },
  };
  return { store, area };
}

function createPopupEnv(options: {
  initialConfig?: Partial<ExtensionConfig>;
  initialTabs?: TrackedTabInfo[];
  sendMessageImpl?: (message: unknown) => Promise<unknown>;
} = {}) {
  const config: ExtensionConfig = {
    ...DEFAULT_EXTENSION_CONFIG,
    telegramEnabled: true,
    telegramBotToken: VALID_BOT_TOKEN,
    telegramChatId: VALID_CHAT_ID,
    ...options.initialConfig,
  };

  const fakeStorage = createFakeStorageArea({
    [STORAGE_KEYS.config]: config,
  });
  const fakeDom = createFakePopupDocument();

  const sentRuntimeMessages: unknown[] = [];
  const createdTabs: Array<{ url: string; active?: boolean }> = [];
  const updatedTabs: Array<{ tabId: number; updateProperties: { active?: boolean } }> = [];
  const focusedWindows: number[] = [];
  let openOptionsPageCount = 0;

  const runtime: PopupRuntimeApi = {
    async sendMessage(message: unknown): Promise<unknown> {
      sentRuntimeMessages.push(message);
      if (options.sendMessageImpl) {
        return options.sendMessageImpl(message);
      }
      return { ok: true };
    },
    async openOptionsPage(): Promise<void> {
      openOptionsPageCount += 1;
    },
    getURL(path: string): string {
      return `chrome-extension://test-id/${path}`;
    },
  };

  const tabs: ChromeTabsApi = {
    async query(queryInfo): Promise<TrackedTabInfo[]> {
      const candidates = options.initialTabs ?? [];
      const patterns = Array.isArray(queryInfo.url)
        ? queryInfo.url
        : typeof queryInfo.url === "string"
          ? [queryInfo.url]
          : [];
      if (patterns.length === 0) {
        return candidates;
      }
      return candidates.filter((tab) =>
        patterns.some((pattern) => {
          const prefix = pattern.replace(/\*$/, "");
          return tab.url.startsWith(prefix);
        }),
      );
    },
    async get(tabId): Promise<TrackedTabInfo | undefined> {
      return (options.initialTabs ?? []).find((t) => t.id === tabId);
    },
    async update(tabId, updateProperties): Promise<TrackedTabInfo | undefined> {
      updatedTabs.push({ tabId, updateProperties });
      const existing = (options.initialTabs ?? []).find((t) => t.id === tabId);
      return existing ? { ...existing, ...updateProperties } : undefined;
    },
    async reload(): Promise<void> {},
    async create(createProperties): Promise<TrackedTabInfo | undefined> {
      createdTabs.push(createProperties);
      return {
        id: 999,
        url: createProperties.url,
        windowId: 1,
        active: Boolean(createProperties.active),
      };
    },
  };

  const windows: ChromeWindowsApi = {
    async get(windowId) {
      return { id: windowId, focused: true };
    },
    async update(windowId, updateInfo) {
      if (updateInfo.focused) {
        focusedWindows.push(windowId);
      }
      return { id: windowId, focused: Boolean(updateInfo.focused) };
    },
  };

  return {
    fakeDom,
    fakeStorage,
    runtime,
    tabs,
    windows,
    sentRuntimeMessages,
    createdTabs,
    updatedTabs,
    focusedWindows,
    getOpenOptionsPageCount: () => openOptionsPageCount,
  };
}

describe("Frameworkless Popup Health Dashboard & Quick Test Controls", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("[UI-01] renders toggles, real-time Health Status, Buka Daftar Pesanan link, separate test buttons, and Options link", async () => {
    const healthStatus: HealthStatus = {
      monitoringEnabled: true,
      ordersTabOpen: true,
      sessionState: "authenticated",
      lastCheckAtMs: BASE_NOW_MS,
      lastRefreshDeferredByIdleGuard: false,
      telegram: {
        status: "healthy",
        lastAttemptAtMs: BASE_NOW_MS - 5_000,
        lastSuccessAtMs: BASE_NOW_MS - 5_000,
        lastErrorMessage: null,
      },
      whatsapp: {
        status: "idle",
        lastAttemptAtMs: null,
        lastSuccessAtMs: null,
        lastErrorMessage: null,
      },
      tierSchedules: {
        instant: {
          enabled: true,
          active: true,
          mode: "always-on",
          startTime: "08:00",
          endTime: "17:00",
          nextBoundaryMs: null,
        },
        sameDay: {
          enabled: true,
          active: false,
          mode: "outside-window",
          startTime: "13:30",
          endTime: "14:00",
          nextBoundaryMs: BASE_NOW_MS + 3_600_000,
        },
      },
    };

    const env = createPopupEnv({
      initialConfig: {
        monitoringEnabled: true,
        instantOrderEnabled: false,
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
      },
      sendMessageImpl: async (message) => {
        const type =
          typeof message === "object" && message !== null
            ? Reflect.get(message, "type")
            : undefined;
        if (type === GET_HEALTH_STATUS_MESSAGE_TYPE) {
          return {
            ok: true,
            healthStatus,
            evaluation: {
              quickOpenOrdersUrl:
                "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
            },
          };
        }
        if (type === TEST_DESKTOP_AUDIO_MESSAGE_TYPE) {
          return {
            ok: true,
            notificationId: "notif-test-1",
            audioResult: { ok: true, played: true },
          };
        }
        if (type === TEST_TELEGRAM_MESSAGE_TYPE) {
          return {
            ok: true,
            result: {
              outcome: "sent",
              attempt: 1,
              messageId: 42,
              redactedUrl: "https://api.telegram.org/bot[REDACTED]/sendMessage",
            },
          };
        }
        return { ok: false };
      },
    });

    const controller = await initPopupController({
      document: env.fakeDom.doc,
      root: env.fakeDom.root,
      storageLocal: env.fakeStorage.area,
      runtime: env.runtime,
      tabs: env.tabs,
      windows: env.windows,
      nowMs: () => BASE_NOW_MS,
    });

    expect(controller.getHealthMode()).toBe("live");
    expect(env.sentRuntimeMessages).toContainEqual({
      type: GET_HEALTH_STATUS_MESSAGE_TYPE,
    });

    // 1. Verify Master On/Off, Instant Order, and Same Day Order quick toggles reflect loaded config with zero chat toggle
    const masterToggle = env.fakeDom.byId("toggle-monitoring");
    const orderToggle = env.fakeDom.byId("toggle-instant-order");
    const sameDayToggle = env.fakeDom.byId("toggle-same-day-order");

    expect(masterToggle.checked).toBe(true);
    expect(orderToggle.checked).toBe(false);
    expect(sameDayToggle.checked).toBe(true);
    expect(env.fakeDom.doc.getElementById("toggle-incoming-chat")).toBeNull();
    expect(env.fakeDom.root.textContent).not.toContain("Incoming Chat");

    // 2. Verify real-time Health Status fields (including per-tier schedules and zero Webchat row)
    expect(env.fakeDom.byId("health-status-section").getAttribute("data-health-mode")).toBe("live");
    expect(env.fakeDom.doc.getElementById("status-webchat-tab")).toBeNull();
    expect(env.fakeDom.root.textContent).not.toContain("Webchat");
    expect(env.fakeDom.byId("status-orders-tab").textContent).toContain("Open");
    expect(env.fakeDom.byId("status-session-state").textContent?.toLowerCase()).toContain(
      "authenticated",
    );
    const instantScheduleEl = env.fakeDom.byId("status-instant-schedule");
    expect(instantScheduleEl.textContent).toContain("Aktif");
    expect(instantScheduleEl.textContent).toContain("24/7");
    expect(instantScheduleEl.getAttribute("data-schedule-mode")).toBe("always-on");
    const sameDayScheduleEl = env.fakeDom.byId("status-same-day-schedule");
    expect(sameDayScheduleEl.textContent).toBe("Di luar jadwal (13:30–14:00)");
    expect(sameDayScheduleEl.textContent).not.toContain("Menunggu");
    expect(sameDayScheduleEl.getAttribute("data-schedule-mode")).toBe("outside-window");
    expect(env.fakeDom.byId("status-last-check").textContent).not.toBe("Never");
    expect(env.fakeDom.byId("status-telegram").textContent?.toLowerCase()).toContain("healthy");
    expect(env.fakeDom.byId("status-whatsapp").textContent).toBe("Idle");

    // 3. Verify "Buka Daftar Pesanan" button targets the exact Orders URL and opens tab on click
    const openOrdersBtn = env.fakeDom.byId("open-orders-btn");
    expect(openOrdersBtn.textContent).toContain("Buka Daftar Pesanan");
    expect(openOrdersBtn.href).toBe(
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    );
    openOrdersBtn.click();
    await vi.waitFor(() => {
      expect(env.createdTabs).toEqual([
        {
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
          active: true,
        },
      ]);
    });

    // 4. Verify separate "Test Desktop & Audio" triggers Desktop + Audio only (never Telegram)
    const testDesktopAudioBtn = env.fakeDom.byId("test-desktop-audio-btn");
    expect(testDesktopAudioBtn.textContent).toContain("Test Desktop & Audio");
    testDesktopAudioBtn.click();
    await vi.waitFor(() => {
      expect(env.sentRuntimeMessages).toContainEqual({
        type: TEST_DESKTOP_AUDIO_MESSAGE_TYPE,
        regionId: "seller.shopee.co.id",
      });
      expect(env.fakeDom.byId("test-desktop-audio-feedback").getAttribute("data-status")).toBe(
        "pass",
      );
    });
    expect(
      env.sentRuntimeMessages.filter(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          (Reflect.get(m, "type") === TEST_TELEGRAM_MESSAGE_TYPE ||
            Reflect.get(m, "type") === TEST_WHATSAPP_MESSAGE_TYPE),
      ),
    ).toHaveLength(0);

    // 5. Verify separate "Test Telegram" and "Test WhatsApp" buttons exist and "Test Telegram" sends only test DM
    const testTelegramBtn = env.fakeDom.byId("test-telegram-btn");
    expect(testTelegramBtn.textContent).toContain("Test Telegram");
    const testWhatsappBtn = env.fakeDom.byId("test-whatsapp-btn");
    expect(testWhatsappBtn.textContent).toContain("Test WhatsApp");
    testTelegramBtn.click();
    await vi.waitFor(() => {
      expect(env.sentRuntimeMessages).toContainEqual({
        type: TEST_TELEGRAM_MESSAGE_TYPE,
      });
      expect(env.fakeDom.byId("test-telegram-feedback").getAttribute("data-status")).toBe("pass");
    });
    expect(
      env.sentRuntimeMessages.filter(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          Reflect.get(m, "type") === TEST_WHATSAPP_MESSAGE_TYPE,
      ),
    ).toHaveLength(0);

    // 6. Verify Options link opens Options page
    const optionsLink = env.fakeDom.byId("options-link");
    expect(optionsLink.textContent).toContain("Options");
    optionsLink.click();
    await vi.waitFor(() => {
      expect(env.getOpenOptionsPageCount()).toBe(1);
    });

    // 7. Verify toggling switches persists updated configuration and updates live tier schedules
    orderToggle.toggle(true);
    sameDayToggle.toggle(false);
    masterToggle.toggle(false);
    const storageAdapter = createChromeLocalStorageAdapter(env.fakeStorage.area);
    await vi.waitFor(async () => {
      const saved = await loadValidatedConfig(storageAdapter);
      expect(saved.instantOrderEnabled).toBe(true);
      expect(saved.sameDayEnabled).toBe(false);
      expect(saved.monitoringEnabled).toBe(false);
      expect(env.fakeDom.byId("status-same-day-schedule").getAttribute("data-schedule-mode")).toBe(
        "disabled",
      );
      expect(env.fakeDom.byId("status-same-day-schedule").textContent).toContain("Nonaktif");
    });
  });

  it("[UI-01] shows inline fail feedback with redacted Bot Token when Test Telegram fails and refreshes live health status", async () => {
    let telegramHealthAfterTest: "unconfigured" | "error" | "healthy" = "unconfigured";
    const env = createPopupEnv({
      sendMessageImpl: async (message) => {
        const type =
          typeof message === "object" && message !== null
            ? Reflect.get(message, "type")
            : undefined;
        if (type === GET_HEALTH_STATUS_MESSAGE_TYPE) {
          return {
            ok: true,
            healthStatus: {
              monitoringEnabled: true,
              ordersTabOpen: false,
              sessionState: "unknown",
              lastCheckAtMs: null,
              lastRefreshDeferredByIdleGuard: false,
              telegram: {
                status: telegramHealthAfterTest,
                lastAttemptAtMs:
                  telegramHealthAfterTest === "unconfigured" ? null : BASE_NOW_MS,
                lastSuccessAtMs: null,
                lastErrorMessage:
                  telegramHealthAfterTest === "error"
                    ? `Failed calling https://api.telegram.org/bot${VALID_BOT_TOKEN}/sendMessage`
                    : null,
              },
            },
          };
        }
        if (type === TEST_TELEGRAM_MESSAGE_TYPE) {
          telegramHealthAfterTest = "error";
          return {
            ok: false,
            result: {
              outcome: "failed-permanent",
              diagnosticMessage: `Telegram HTTP 401 for bot${VALID_BOT_TOKEN}: Verify Bot Token.`,
            },
          };
        }
        return { ok: true };
      },
    });

    await initPopupController({
      document: env.fakeDom.doc,
      root: env.fakeDom.root,
      storageLocal: env.fakeStorage.area,
      runtime: env.runtime,
      tabs: env.tabs,
      windows: env.windows,
      nowMs: () => BASE_NOW_MS,
    });

    expect(env.fakeDom.byId("status-telegram").textContent).toContain("Unconfigured");

    const testTelegramBtn = env.fakeDom.byId("test-telegram-btn");
    testTelegramBtn.click();

    await vi.waitFor(() => {
      const feedback = env.fakeDom.byId("test-telegram-feedback");
      expect(feedback.getAttribute("data-status")).toBe("fail");
      expect(feedback.textContent).toContain("401");
      expect(feedback.textContent).not.toContain(VALID_BOT_TOKEN);
      expect(env.fakeDom.byId("status-telegram").textContent).toContain("Error");
    });
  });

  it("[EDGE-UI-01] renders degraded Health Status without crashing when Service Worker status query rejects, preserving toggles and Buka Daftar Pesanan", async () => {
    const env = createPopupEnv({
      initialConfig: {
        monitoringEnabled: true,
        instantOrderEnabled: false,
      },
      sendMessageImpl: async (message) => {
        const type =
          typeof message === "object" && message !== null
            ? Reflect.get(message, "type")
            : undefined;
        if (type === GET_HEALTH_STATUS_MESSAGE_TYPE) {
          throw new Error("Could not establish connection. Receiving end does not exist.");
        }
        return { ok: true };
      },
    });

    const controller = await initPopupController({
      document: env.fakeDom.doc,
      root: env.fakeDom.root,
      storageLocal: env.fakeStorage.area,
      runtime: env.runtime,
      tabs: env.tabs,
      windows: env.windows,
      nowMs: () => BASE_NOW_MS,
    });

    expect(controller.getHealthMode()).toBe("degraded");

    const healthSection = env.fakeDom.byId("health-status-section");
    expect(healthSection.getAttribute("data-health-mode")).toBe("degraded");

    const degradedBanner = env.fakeDom.byId("health-degraded-banner");
    expect(degradedBanner.hidden).toBe(false);
    expect(degradedBanner.textContent?.toLowerCase()).toContain("degraded");
    expect(env.fakeDom.byId("status-instant-schedule").textContent).toContain("Unavailable");
    expect(env.fakeDom.byId("status-instant-schedule").getAttribute("data-schedule-mode")).toBe(
      "degraded",
    );
    expect(env.fakeDom.byId("status-same-day-schedule").textContent).toContain("Unavailable");
    expect(env.fakeDom.byId("status-same-day-schedule").getAttribute("data-schedule-mode")).toBe(
      "degraded",
    );
    expect(env.fakeDom.byId("status-telegram").textContent).toBe("Unavailable");
    expect(env.fakeDom.byId("status-whatsapp").textContent).toBe("Unavailable");

    // Quick toggles remain preserved and interactive
    const masterToggle = env.fakeDom.byId("toggle-monitoring");
    const orderToggle = env.fakeDom.byId("toggle-instant-order");
    const sameDayToggle = env.fakeDom.byId("toggle-same-day-order");

    expect(masterToggle.disabled).toBe(false);
    expect(orderToggle.disabled).toBe(false);
    expect(sameDayToggle.disabled).toBe(false);
    expect(masterToggle.checked).toBe(true);
    expect(orderToggle.checked).toBe(false);
    expect(sameDayToggle.checked).toBe(true);

    orderToggle.toggle(true);
    sameDayToggle.toggle(false);
    const storageAdapter = createChromeLocalStorageAdapter(env.fakeStorage.area);
    await vi.waitFor(async () => {
      const saved = await loadValidatedConfig(storageAdapter);
      expect(saved.instantOrderEnabled).toBe(true);
      expect(saved.sameDayEnabled).toBe(false);
    });

    // "Buka Daftar Pesanan" button remains preserved with the exact Shopee Orders target
    const openOrdersBtn = env.fakeDom.byId("open-orders-btn");
    expect(openOrdersBtn.href).toBe(
      "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
    );
    openOrdersBtn.click();
    await vi.waitFor(() => {
      expect(env.createdTabs).toEqual([
        {
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
          active: true,
        },
      ]);
    });
  });

  it("[UI-01] focuses an existing Orders Monitored Tab on Buka Daftar Pesanan click, surfaces expired session state, and reports Test Desktop & Audio failure inline", async () => {
    const env = createPopupEnv({
      initialTabs: [
        {
          id: 42,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
          windowId: 7,
          active: false,
        },
      ],
      sendMessageImpl: async (message) => {
        const type =
          typeof message === "object" && message !== null
            ? Reflect.get(message, "type")
            : undefined;
        if (type === GET_HEALTH_STATUS_MESSAGE_TYPE) {
          return {
            ok: true,
            healthStatus: {
              monitoringEnabled: true,
              ordersTabOpen: true,
              sessionState: "expired",
              lastCheckAtMs: BASE_NOW_MS,
              lastRefreshDeferredByIdleGuard: true,
              telegram: {
                status: "idle",
                lastAttemptAtMs: null,
                lastSuccessAtMs: null,
                lastErrorMessage: null,
              },
            },
          };
        }
        if (type === TEST_DESKTOP_AUDIO_MESSAGE_TYPE) {
          return {
            ok: false,
            error: "Offscreen audio playback failed.",
          };
        }
        return { ok: true };
      },
    });

    await initPopupController({
      document: env.fakeDom.doc,
      root: env.fakeDom.root,
      storageLocal: env.fakeStorage.area,
      runtime: env.runtime,
      tabs: env.tabs,
      windows: env.windows,
      nowMs: () => BASE_NOW_MS,
    });

    expect(env.fakeDom.byId("status-orders-tab").textContent).toContain("Open");
    expect(env.fakeDom.byId("status-session-state").textContent?.toLowerCase()).toContain(
      "expired",
    );
    expect(env.fakeDom.byId("status-last-check").textContent).toContain("Idle Guard");

    env.fakeDom.byId("open-orders-btn").click();
    await vi.waitFor(() => {
      expect(env.focusedWindows).toContain(7);
      expect(env.updatedTabs).toEqual([
        { tabId: 42, updateProperties: { active: true } },
      ]);
    });
    expect(env.createdTabs).toHaveLength(0);

    env.fakeDom.byId("test-desktop-audio-btn").click();
    await vi.waitFor(() => {
      const feedback = env.fakeDom.byId("test-desktop-audio-feedback");
      expect(feedback.getAttribute("data-status")).toBe("fail");
      expect(feedback.textContent).toContain("Offscreen audio playback failed.");
    });
  });

  it("[UI-01] surfaces missing-credentials guidance on Test Telegram and enforces in-flight single-flight click guards", async () => {
    let resolveDesktopAudio: ((value: unknown) => void) | undefined;
    let resolveTelegram: ((value: unknown) => void) | undefined;

    const env = createPopupEnv({
      initialConfig: {
        telegramEnabled: false,
        telegramBotToken: "",
        telegramChatId: "",
      },
      sendMessageImpl: async (message) => {
        const type =
          typeof message === "object" && message !== null
            ? Reflect.get(message, "type")
            : undefined;
        if (type === GET_HEALTH_STATUS_MESSAGE_TYPE) {
          return {
            ok: true,
            healthStatus: {
              monitoringEnabled: true,
              ordersTabOpen: false,
              sessionState: "unknown",
              lastCheckAtMs: null,
              lastRefreshDeferredByIdleGuard: false,
              telegram: {
                status: "unconfigured",
                lastAttemptAtMs: null,
                lastSuccessAtMs: null,
                lastErrorMessage: null,
              },
            },
          };
        }
        if (type === TEST_DESKTOP_AUDIO_MESSAGE_TYPE) {
          return new Promise((resolve) => {
            resolveDesktopAudio = resolve;
          });
        }
        if (type === TEST_TELEGRAM_MESSAGE_TYPE) {
          return new Promise((resolve) => {
            resolveTelegram = resolve;
          });
        }
        return { ok: false };
      },
    });

    await initPopupController({
      document: env.fakeDom.doc,
      root: env.fakeDom.root,
      storageLocal: env.fakeStorage.area,
      runtime: env.runtime,
      tabs: env.tabs,
      windows: env.windows,
      nowMs: () => BASE_NOW_MS,
    });

    expect(env.fakeDom.byId("status-telegram").textContent).toContain("Unconfigured");

    const desktopBtn = env.fakeDom.byId("test-desktop-audio-btn");
    const telegramBtn = env.fakeDom.byId("test-telegram-btn");

    // Rapid clicks + raw dispatch while in-flight must only trigger 1 IPC message per button.
    desktopBtn.click();
    desktopBtn.dispatch("click");
    telegramBtn.click();
    telegramBtn.dispatch("click");

    expect(desktopBtn.disabled).toBe(true);
    expect(telegramBtn.disabled).toBe(true);

    const desktopCalls = env.sentRuntimeMessages.filter(
      (m) => typeof m === "object" && m !== null && Reflect.get(m, "type") === TEST_DESKTOP_AUDIO_MESSAGE_TYPE,
    );
    const telegramCalls = env.sentRuntimeMessages.filter(
      (m) => typeof m === "object" && m !== null && Reflect.get(m, "type") === TEST_TELEGRAM_MESSAGE_TYPE,
    );
    expect(desktopCalls).toHaveLength(1);
    expect(telegramCalls).toHaveLength(1);

    resolveDesktopAudio?.({ ok: true });
    resolveTelegram?.({
      ok: false,
      result: {
        outcome: "skipped",
        reason: "missing-credentials",
      },
    });

    await vi.waitFor(() => {
      expect(desktopBtn.disabled).toBe(false);
      expect(telegramBtn.disabled).toBe(false);
      expect(env.fakeDom.byId("test-desktop-audio-feedback").getAttribute("data-status")).toBe("pass");
      const tgFeedback = env.fakeDom.byId("test-telegram-feedback");
      expect(tgFeedback.getAttribute("data-status")).toBe("fail");
      expect(tgFeedback.textContent).toContain("missing or invalid");
    });
  });

  it("[EDGE-UI-01] ignores non-monitored completed Orders tabs, falls back when tab update/openOptionsPage fail, and reverts failed toggle writes", async () => {
    let statusCallCount = 0;
    let resolveFirstStatus: ((value: unknown) => void) | undefined;
    let shouldFailStorageSet = true;

    const env = createPopupEnv({
      initialTabs: [
        {
          id: 101,
          url: "https://seller.shopee.co.id/portal/sale/order?type=completed",
          windowId: 3,
          active: true,
        },
        {
          id: 102,
          url: "https://seller.shopee.co.id/portal/sale/order?type=toship",
          windowId: 4,
          active: false,
        },
      ],
      sendMessageImpl: async (message) => {
        const type =
          typeof message === "object" && message !== null
            ? Reflect.get(message, "type")
            : undefined;
        if (type === GET_HEALTH_STATUS_MESSAGE_TYPE) {
          statusCallCount += 1;
          if (statusCallCount === 1) {
            return { ok: true, healthStatus: { malformed: true } };
          }
          if (statusCallCount === 2) {
            return new Promise((resolve) => {
              resolveFirstStatus = resolve;
            });
          }
          return {
            ok: true,
            healthStatus: {
              monitoringEnabled: true,
              ordersTabOpen: true,
              sessionState: "authenticated",
              lastCheckAtMs: BASE_NOW_MS,
              lastRefreshDeferredByIdleGuard: false,
              telegram: {
                status: "healthy",
                lastAttemptAtMs: BASE_NOW_MS,
                lastSuccessAtMs: BASE_NOW_MS,
                lastErrorMessage: null,
              },
            },
          };
        }
        return { ok: true };
      },
    });

    const originalSet = env.fakeStorage.area.set.bind(env.fakeStorage.area);
    env.fakeStorage.area.set = async (items) => {
      if (shouldFailStorageSet) {
        throw new Error("Quota exceeded");
      }
      await originalSet(items);
    };

    // Simulate stale closed tab #102 where update returns undefined and window focus rejects,
    // plus openOptionsPage rejecting so fallback opens options.html via tabs.create.
    env.windows.update = async () => {
      throw new Error("Window closed");
    };
    env.tabs.update = async () => undefined;
    env.runtime.openOptionsPage = async () => {
      throw new Error("openOptionsPage unsupported");
    };

    const controller = await initPopupController({
      document: env.fakeDom.doc,
      root: env.fakeDom.root,
      storageLocal: env.fakeStorage.area,
      runtime: env.runtime,
      tabs: env.tabs,
      windows: env.windows,
      nowMs: () => BASE_NOW_MS,
    });

    // Malformed Health Status payload enters degraded mode cleanly.
    expect(controller.getHealthMode()).toBe("degraded");

    // Out-of-order refresh: call #2 hangs, call #3 resolves live; late rejection of #2 must not revert to degraded.
    const slowRefresh = controller.refreshHealthStatus();
    await controller.refreshHealthStatus();
    expect(controller.getHealthMode()).toBe("live");
    resolveFirstStatus?.({ ok: false });
    await slowRefresh;
    expect(controller.getHealthMode()).toBe("live");

    // Clicking Buka Daftar Pesanan ignores ?type=completed (#101), attempts #102 (returns undefined), and creates target tab.
    env.fakeDom.byId("open-orders-btn").click();
    await vi.waitFor(() => {
      expect(env.createdTabs).toContainEqual({
        url: "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=ship_by_date_asc",
        active: true,
      });
    });

    // Options link falls back to tabs.create when openOptionsPage rejects.
    env.fakeDom.byId("options-link").click();
    await vi.waitFor(() => {
      expect(env.createdTabs).toContainEqual({
        url: "chrome-extension://test-id/src/ui/options/options.html",
        active: true,
      });
    });

    // Failed toggle write reverts checkbox and shows inline error; subsequent valid toggle clears it.
    const masterToggle = env.fakeDom.byId("toggle-monitoring");
    masterToggle.toggle(false);
    await vi.waitFor(() => {
      expect(masterToggle.checked).toBe(true);
      expect(env.fakeDom.byId("toggle-feedback").getAttribute("data-status")).toBe("fail");
    });

    shouldFailStorageSet = false;
    masterToggle.toggle(false);
    await vi.waitFor(() => {
      expect(controller.getCurrentConfig().monitoringEnabled).toBe(false);
      expect(env.fakeDom.byId("toggle-feedback").hidden).toBe(true);
    });
  });

  it("[UI-01] renders in-window/disabled tier schedule statuses and keeps manual tests functional when both tiers are outside scheduled hours", async () => {
    let currentTierSchedules: HealthStatus["tierSchedules"] = {
      instant: {
        enabled: true,
        active: true,
        mode: "in-window",
        startTime: "08:00",
        endTime: "17:00",
        nextBoundaryMs: BASE_NOW_MS + 3_600_000,
      },
      sameDay: {
        enabled: true,
        active: true,
        mode: "in-window",
        startTime: "13:30",
        endTime: "14:00",
        nextBoundaryMs: BASE_NOW_MS + 900_000,
      },
    };

    const env = createPopupEnv({
      initialConfig: {
        monitoringEnabled: true,
        instantOrderEnabled: true,
        instantScheduleEnabled: true,
        instantScheduleStartTime: "08:00",
        instantScheduleEndTime: "17:00",
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
        sameDayStartTime: "13:30",
        sameDayEndTime: "14:00",
      },
      sendMessageImpl: async (message) => {
        const type =
          typeof message === "object" && message !== null
            ? Reflect.get(message, "type")
            : undefined;
        if (type === GET_HEALTH_STATUS_MESSAGE_TYPE) {
          return {
            ok: true,
            healthStatus: {
              monitoringEnabled: true,
              ordersTabOpen: true,
              sessionState: "authenticated",
              lastCheckAtMs: BASE_NOW_MS,
              lastRefreshDeferredByIdleGuard: false,
              telegram: {
                status: "healthy",
                lastAttemptAtMs: BASE_NOW_MS,
                lastSuccessAtMs: BASE_NOW_MS,
                lastErrorMessage: null,
              },
              tierSchedules: currentTierSchedules,
            },
          };
        }
        if (type === TEST_DESKTOP_AUDIO_MESSAGE_TYPE) {
          return { ok: true, notificationId: "notif-offhours-1", audioResult: { ok: true } };
        }
        if (type === TEST_TELEGRAM_MESSAGE_TYPE) {
          return {
            ok: true,
            result: {
              outcome: "sent",
              attempt: 1,
              messageId: 77,
            },
          };
        }
        return { ok: false };
      },
    });

    const controller = await initPopupController({
      document: env.fakeDom.doc,
      root: env.fakeDom.root,
      storageLocal: env.fakeStorage.area,
      runtime: env.runtime,
      tabs: env.tabs,
      windows: env.windows,
      nowMs: () => BASE_NOW_MS,
    });

    expect(env.fakeDom.byId("status-instant-schedule").textContent).toBe("Aktif (08:00–17:00)");
    expect(env.fakeDom.byId("status-instant-schedule").getAttribute("data-schedule-mode")).toBe(
      "in-window",
    );
    expect(env.fakeDom.byId("status-same-day-schedule").textContent).toBe("Aktif (13:30–14:00)");
    expect(env.fakeDom.byId("status-same-day-schedule").getAttribute("data-schedule-mode")).toBe(
      "in-window",
    );

    // Transition both tiers outside scheduled hours and verify manual test buttons remain enabled and functional.
    currentTierSchedules = {
      instant: {
        enabled: true,
        active: false,
        mode: "outside-window",
        startTime: "08:00",
        endTime: "17:00",
        nextBoundaryMs: BASE_NOW_MS + 18_000_000,
      },
      sameDay: {
        enabled: true,
        active: false,
        mode: "outside-window",
        startTime: "13:30",
        endTime: "14:00",
        nextBoundaryMs: BASE_NOW_MS + 36_000_000,
      },
    };
    await controller.refreshHealthStatus();

    expect(env.fakeDom.byId("status-instant-schedule").textContent).toBe("Di luar jadwal (08:00–17:00)");
    expect(env.fakeDom.byId("status-instant-schedule").textContent).not.toContain("Menunggu");
    expect(env.fakeDom.byId("status-same-day-schedule").textContent).toBe("Di luar jadwal (13:30–14:00)");
    expect(env.fakeDom.byId("status-same-day-schedule").textContent).not.toContain("Menunggu");

    const desktopBtn = env.fakeDom.byId("test-desktop-audio-btn");
    const telegramBtn = env.fakeDom.byId("test-telegram-btn");
    expect(desktopBtn.disabled).toBe(false);
    expect(telegramBtn.disabled).toBe(false);

    desktopBtn.click();
    telegramBtn.click();

    await vi.waitFor(() => {
      expect(env.fakeDom.byId("test-desktop-audio-feedback").getAttribute("data-status")).toBe(
        "pass",
      );
      expect(env.fakeDom.byId("test-telegram-feedback").getAttribute("data-status")).toBe("pass");
    });

    // Disabled Instant tier renders Nonaktif cleanly.
    currentTierSchedules = {
      ...currentTierSchedules,
      instant: {
        enabled: false,
        active: false,
        mode: "disabled",
        startTime: "08:00",
        endTime: "17:00",
        nextBoundaryMs: null,
      },
    };
    await controller.refreshHealthStatus();
    expect(env.fakeDom.byId("status-instant-schedule").textContent).toBe("Nonaktif");
    expect(env.fakeDom.byId("status-instant-schedule").getAttribute("data-schedule-mode")).toBe(
      "disabled",
    );
  });

  it("[UI-04] renders all WhatsApp Health Status states with redacted secrets, exposes no WhatsApp credential inputs or toggles, and runs Test WhatsApp independently outside scheduled hours", async () => {
    const WA_USER = "admin";
    const WA_PASS = "secret-pass-123";
    const WA_BASE64 = "YWRtaW46c2VjcmV0LXBhc3MtMTIz";
    let whatsappHealthState: NonNullable<HealthStatus["whatsapp"]> = {
      status: "unconfigured",
      lastAttemptAtMs: null,
      lastSuccessAtMs: null,
      lastErrorMessage: null,
    };

    const env = createPopupEnv({
      initialConfig: {
        monitoringEnabled: true,
        instantOrderEnabled: true,
        instantScheduleEnabled: true,
        instantScheduleStartTime: "08:00",
        instantScheduleEndTime: "17:00",
        sameDayEnabled: true,
        sameDayScheduleEnabled: true,
        sameDayStartTime: "13:30",
        sameDayEndTime: "14:00",
        whatsappEnabled: true,
        whatsappGatewayUrl: "https://gateway.example.com",
        whatsappUsername: WA_USER,
        whatsappPassword: WA_PASS,
        whatsappTargetPhone: "120363000000000000@g.us",
      },
      sendMessageImpl: async (message) => {
        const type =
          typeof message === "object" && message !== null
            ? Reflect.get(message, "type")
            : undefined;
        if (type === GET_HEALTH_STATUS_MESSAGE_TYPE) {
          return {
            ok: true,
            healthStatus: {
              monitoringEnabled: true,
              ordersTabOpen: true,
              sessionState: "authenticated",
              lastCheckAtMs: BASE_NOW_MS,
              lastRefreshDeferredByIdleGuard: false,
              telegram: {
                status: "idle",
                lastAttemptAtMs: null,
                lastSuccessAtMs: null,
                lastErrorMessage: null,
              },
              whatsapp: whatsappHealthState,
              tierSchedules: {
                instant: {
                  enabled: true,
                  active: false,
                  mode: "outside-window",
                  startTime: "08:00",
                  endTime: "17:00",
                  nextBoundaryMs: BASE_NOW_MS + 18_000_000,
                },
                sameDay: {
                  enabled: true,
                  active: false,
                  mode: "outside-window",
                  startTime: "13:30",
                  endTime: "14:00",
                  nextBoundaryMs: BASE_NOW_MS + 36_000_000,
                },
              },
            },
          };
        }
        if (type === TEST_WHATSAPP_MESSAGE_TYPE) {
          whatsappHealthState = {
            status: "healthy",
            lastAttemptAtMs: BASE_NOW_MS + 1_000,
            lastSuccessAtMs: BASE_NOW_MS + 1_000,
            lastErrorMessage: null,
          };
          return {
            ok: true,
            result: {
              outcome: "sent",
              attempt: 1,
              messageId: "wa-msg-1",
              redactedUrl: "https://gateway.example.com/send/message",
            },
          };
        }
        return { ok: false };
      },
    });

    const controller = await initPopupController({
      document: env.fakeDom.doc,
      root: env.fakeDom.root,
      storageLocal: env.fakeStorage.area,
      runtime: env.runtime,
      tabs: env.tabs,
      windows: env.windows,
      nowMs: () => BASE_NOW_MS,
    });

    // Zero WhatsApp credential inputs or enable toggles in Popup
    const collectNodes = (node: FakeDomNode): FakeDomNode[] => [
      node,
      ...node.children.flatMap((child) => collectNodes(child)),
    ];
    const allNodes = collectNodes(env.fakeDom.root);
    const inputNodes = allNodes.filter((n) => n.tagName === "input");
    expect(inputNodes.map((n) => n.id)).toEqual([
      "toggle-monitoring",
      "toggle-instant-order",
      "toggle-same-day-order",
    ]);
    expect(inputNodes.every((n) => n.type === "checkbox")).toBe(true);
    expect(env.fakeDom.root.textContent).not.toContain("Gateway URL");
    expect(env.fakeDom.root.textContent).not.toContain(WA_PASS);

    const whatsappEl = env.fakeDom.byId("status-whatsapp");
    expect(whatsappEl.textContent).toBe("Unconfigured");

    // Idle state
    whatsappHealthState = {
      status: "idle",
      lastAttemptAtMs: null,
      lastSuccessAtMs: null,
      lastErrorMessage: null,
    };
    await controller.refreshHealthStatus();
    expect(whatsappEl.textContent).toBe("Idle");

    // Retrying state with raw secrets must be redacted
    whatsappHealthState = {
      status: "retrying",
      lastAttemptAtMs: BASE_NOW_MS,
      lastSuccessAtMs: null,
      lastErrorMessage: `Gateway 503 with ${WA_USER}:${WA_PASS} and Authorization: Basic ${WA_BASE64}`,
    };
    await controller.refreshHealthStatus();
    expect(whatsappEl.textContent).toContain("Retrying: ");
    expect(whatsappEl.textContent).toContain("[REDACTED]");
    expect(whatsappEl.textContent).not.toContain(WA_PASS);
    expect(whatsappEl.textContent).not.toContain(`${WA_USER}:${WA_PASS}`);
    expect(whatsappEl.textContent).not.toContain(WA_BASE64);

    // Error state with raw secrets must be redacted
    whatsappHealthState = {
      status: "error",
      lastAttemptAtMs: BASE_NOW_MS,
      lastSuccessAtMs: null,
      lastErrorMessage: `HTTP 401 password=${WA_PASS} Authorization: Basic ${WA_BASE64}`,
    };
    await controller.refreshHealthStatus();
    expect(whatsappEl.textContent).toContain("Error: ");
    expect(whatsappEl.textContent).toContain("[REDACTED]");
    expect(whatsappEl.textContent).not.toContain(WA_PASS);
    expect(whatsappEl.textContent).not.toContain(WA_BASE64);

    // Healthy state outside active schedule hours + Test WhatsApp action
    const testWhatsappBtn = env.fakeDom.byId("test-whatsapp-btn");
    expect(testWhatsappBtn.disabled).toBe(false);
    testWhatsappBtn.click();

    await vi.waitFor(() => {
      expect(env.sentRuntimeMessages).toContainEqual({
        type: TEST_WHATSAPP_MESSAGE_TYPE,
      });
      const feedback = env.fakeDom.byId("test-whatsapp-feedback");
      expect(feedback.getAttribute("data-status")).toBe("pass");
      expect(whatsappEl.textContent).toMatch(/^Healthy \(\d{2}:\d{2}:\d{2}\)$/);
    });

    // Must not trigger Telegram or Desktop/Audio tests
    expect(
      env.sentRuntimeMessages.filter(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          (Reflect.get(m, "type") === TEST_TELEGRAM_MESSAGE_TYPE ||
            Reflect.get(m, "type") === TEST_DESKTOP_AUDIO_MESSAGE_TYPE),
      ),
    ).toHaveLength(0);
  });

  it("[UI-04] shows secret-redacted inline fail feedback when Test WhatsApp fails, refreshes Health Status, and enforces single-flight guard", async () => {
    const WA_USER = "admin";
    const WA_PASS = "secret-pass-123";
    const WA_BASE64 = "YWRtaW46c2VjcmV0LXBhc3MtMTIz";
    let resolveWhatsappTest: ((value: unknown) => void) | undefined;
    let whatsappHealthAfterTest: NonNullable<HealthStatus["whatsapp"]> = {
      status: "idle",
      lastAttemptAtMs: null,
      lastSuccessAtMs: null,
      lastErrorMessage: null,
    };

    const env = createPopupEnv({
      initialConfig: {
        whatsappEnabled: true,
        whatsappGatewayUrl: "https://gateway.example.com",
        whatsappUsername: WA_USER,
        whatsappPassword: WA_PASS,
        whatsappTargetPhone: "120363000000000000@g.us",
      },
      sendMessageImpl: async (message) => {
        const type =
          typeof message === "object" && message !== null
            ? Reflect.get(message, "type")
            : undefined;
        if (type === GET_HEALTH_STATUS_MESSAGE_TYPE) {
          return {
            ok: true,
            healthStatus: {
              monitoringEnabled: true,
              ordersTabOpen: true,
              sessionState: "authenticated",
              lastCheckAtMs: BASE_NOW_MS,
              lastRefreshDeferredByIdleGuard: false,
              telegram: {
                status: "idle",
                lastAttemptAtMs: null,
                lastSuccessAtMs: null,
                lastErrorMessage: null,
              },
              whatsapp: whatsappHealthAfterTest,
            },
          };
        }
        if (type === TEST_WHATSAPP_MESSAGE_TYPE) {
          return new Promise((resolve) => {
            resolveWhatsappTest = resolve;
          });
        }
        return { ok: false };
      },
    });

    await initPopupController({
      document: env.fakeDom.doc,
      root: env.fakeDom.root,
      storageLocal: env.fakeStorage.area,
      runtime: env.runtime,
      tabs: env.tabs,
      windows: env.windows,
      nowMs: () => BASE_NOW_MS,
    });

    const testWhatsappBtn = env.fakeDom.byId("test-whatsapp-btn");
    testWhatsappBtn.click();
    testWhatsappBtn.dispatch("click");
    expect(testWhatsappBtn.disabled).toBe(true);

    const whatsappCalls = env.sentRuntimeMessages.filter(
      (m) => typeof m === "object" && m !== null && Reflect.get(m, "type") === TEST_WHATSAPP_MESSAGE_TYPE,
    );
    expect(whatsappCalls).toHaveLength(1);

    whatsappHealthAfterTest = {
      status: "error",
      lastAttemptAtMs: BASE_NOW_MS,
      lastSuccessAtMs: null,
      lastErrorMessage: `WhatsApp HTTP 401 Authorization: Basic ${WA_BASE64}`,
    };
    resolveWhatsappTest?.({
      ok: false,
      result: {
        outcome: "failed-permanent",
        diagnosticMessage: `WhatsApp HTTP 401 for ${WA_USER}:${WA_PASS} (Authorization: Basic ${WA_BASE64})`,
      },
    });

    await vi.waitFor(() => {
      expect(testWhatsappBtn.disabled).toBe(false);
      const feedback = env.fakeDom.byId("test-whatsapp-feedback");
      expect(feedback.getAttribute("data-status")).toBe("fail");
      expect(feedback.textContent).toContain("401");
      expect(feedback.textContent).toContain("[REDACTED]");
      expect(feedback.textContent).not.toContain(WA_PASS);
      expect(feedback.textContent).not.toContain(`${WA_USER}:${WA_PASS}`);
      expect(feedback.textContent).not.toContain(WA_BASE64);
      expect(env.fakeDom.byId("status-whatsapp").textContent).toContain("Error: ");
      expect(env.fakeDom.byId("status-whatsapp").textContent).not.toContain(WA_BASE64);
    });
  });

  it("[EDGE-UI-02] renders Unavailable for WhatsApp Health Status when ssn:get-health-status returns malformed/failed payload without crashing, keeping toggles and Buka Daftar Pesanan functional", async () => {
    const env = createPopupEnv({
      initialConfig: {
        monitoringEnabled: true,
        instantOrderEnabled: false,
        sameDayEnabled: true,
      },
      sendMessageImpl: async (message) => {
        const type =
          typeof message === "object" && message !== null
            ? Reflect.get(message, "type")
            : undefined;
        if (type === GET_HEALTH_STATUS_MESSAGE_TYPE) {
          return { ok: false, error: "Service worker initializing" };
        }
        return { ok: true };
      },
    });

    const controller = await initPopupController({
      document: env.fakeDom.doc,
      root: env.fakeDom.root,
      storageLocal: env.fakeStorage.area,
      runtime: env.runtime,
      tabs: env.tabs,
      windows: env.windows,
      nowMs: () => BASE_NOW_MS,
    });

    expect(controller.getHealthMode()).toBe("degraded");
    expect(env.fakeDom.byId("status-whatsapp").textContent).toBe("Unavailable");
    expect(env.fakeDom.byId("status-telegram").textContent).toBe("Unavailable");

    const orderToggle = env.fakeDom.byId("toggle-instant-order");
    expect(orderToggle.disabled).toBe(false);
    orderToggle.toggle(true);
    const storageAdapter = createChromeLocalStorageAdapter(env.fakeStorage.area);
    await vi.waitFor(async () => {
      const saved = await loadValidatedConfig(storageAdapter);
      expect(saved.instantOrderEnabled).toBe(true);
    });

    const openOrdersBtn = env.fakeDom.byId("open-orders-btn");
    openOrdersBtn.click();
    await vi.waitFor(() => {
      expect(env.createdTabs).toHaveLength(1);
    });
  });

  it("[UI-04] surfaces missing-credentials guidance and redacted runtime error on Test WhatsApp", async () => {
    const WA_PASS = "secret-pass-123";
    let callCount = 0;

    const env = createPopupEnv({
      initialConfig: {
        whatsappEnabled: false,
        whatsappGatewayUrl: "",
        whatsappUsername: "admin",
        whatsappPassword: WA_PASS,
        whatsappTargetPhone: "",
      },
      sendMessageImpl: async (message) => {
        const type =
          typeof message === "object" && message !== null
            ? Reflect.get(message, "type")
            : undefined;
        if (type === GET_HEALTH_STATUS_MESSAGE_TYPE) {
          return {
            ok: true,
            healthStatus: {
              monitoringEnabled: true,
              ordersTabOpen: false,
              sessionState: "unknown",
              lastCheckAtMs: null,
              lastRefreshDeferredByIdleGuard: false,
              telegram: {
                status: "unconfigured",
                lastAttemptAtMs: null,
                lastSuccessAtMs: null,
                lastErrorMessage: null,
              },
            },
          };
        }
        if (type === TEST_WHATSAPP_MESSAGE_TYPE) {
          callCount += 1;
          if (callCount === 1) {
            return {
              ok: false,
              result: {
                outcome: "skipped",
                reason: "missing-credentials",
              },
            };
          }
          throw new Error(`Transport failure using password=${WA_PASS}`);
        }
        return { ok: false };
      },
    });

    await initPopupController({
      document: env.fakeDom.doc,
      root: env.fakeDom.root,
      storageLocal: env.fakeStorage.area,
      runtime: env.runtime,
      tabs: env.tabs,
      windows: env.windows,
      nowMs: () => BASE_NOW_MS,
    });

    // Missing `whatsapp` field in payload defaults cleanly to "Unconfigured" via HealthStatusSchema
    expect(env.fakeDom.byId("status-whatsapp").textContent).toBe("Unconfigured");

    const testWhatsappBtn = env.fakeDom.byId("test-whatsapp-btn");
    testWhatsappBtn.click();
    await vi.waitFor(() => {
      const feedback = env.fakeDom.byId("test-whatsapp-feedback");
      expect(feedback.getAttribute("data-status")).toBe("fail");
      expect(feedback.textContent).toContain("missing or invalid");
    });

    testWhatsappBtn.click();
    await vi.waitFor(() => {
      const feedback = env.fakeDom.byId("test-whatsapp-feedback");
      expect(feedback.getAttribute("data-status")).toBe("fail");
      expect(feedback.textContent).toContain("[REDACTED]");
      expect(feedback.textContent).not.toContain(WA_PASS);
    });
  });
});
