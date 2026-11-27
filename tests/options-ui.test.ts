import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChromePermissionsApi, ChromeScriptingApi } from "../src/adapters/chrome-permissions.js";
import type { ChromeStorageLocalArea } from "../src/adapters/chrome-storage.js";
import { createChromeLocalStorageAdapter } from "../src/adapters/chrome-storage.js";
import {
  PREVIEW_AUDIO_MESSAGE_TYPE,
  RECONCILE_PERMISSIONS_MESSAGE_TYPE,
  TEST_TELEGRAM_MESSAGE_TYPE,
} from "../src/background/service-worker.js";
import { loadValidatedConfig } from "../src/core/config.js";
import {
  DEFAULT_EXTENSION_CONFIG,
  DIAGNOSTIC_LOG_MAX_ENTRIES,
  SELLER_REGION_IDS,
  STORAGE_KEYS,
  type DiagnosticLogEntry,
  type ExtensionConfig,
} from "../src/core/contracts.js";
import {
  initOptionsController,
  type OptionsButtonElement,
  type OptionsDocument,
  type OptionsDomElement,
  type OptionsFormElement,
  type OptionsInputElement,
  type OptionsLabelElement,
  type OptionsRuntimeApi,
} from "../src/ui/options/options.js";

const BASE_NOW_MS = 1_732_680_000_000;
const VALID_BOT_TOKEN = "123456789:ABCDEFghijKLMNOpqrstUVwxyz";
const VALID_CHAT_ID = "-1001234567890";

class FakeDomNode
  implements
    OptionsDomElement,
    OptionsInputElement,
    OptionsButtonElement,
    OptionsFormElement,
    OptionsLabelElement
{
  readonly tagName: string;
  id = "";
  className = "";
  hidden = false;
  type = "";
  value = "";
  checked = false;
  disabled = false;
  name = "";
  min = "";
  max = "";
  step = "";
  placeholder = "";
  noValidate = false;
  htmlFor = "";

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
    } else if (name === "type") {
      this.type = value;
    } else if (name === "for") {
      this.htmlFor = value;
    }
  }

  getAttribute(name: string): string | null {
    if (name === "id" && this.id.length > 0) {
      return this.id;
    }
    if (name === "type" && this.type.length > 0) {
      return this.type;
    }
    if (name === "for" && this.htmlFor.length > 0) {
      return this.htmlFor;
    }
    return this.attributes.get(name) ?? null;
  }

  append(...nodes: Array<OptionsDomElement | string>): void {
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

  replaceChildren(...nodes: Array<OptionsDomElement | string>): void {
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

  submit(): { defaultPrevented: boolean } {
    return this.dispatch("submit");
  }

  setInputValue(nextValue: string): void {
    this.value = nextValue;
    this.dispatch("input");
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

  findAllByClass(className: string): FakeDomNode[] {
    const matches: FakeDomNode[] = [];
    const tokens = this.className.split(/\s+/).filter(Boolean);
    if (tokens.includes(className)) {
      matches.push(this);
    }
    for (const child of this.children) {
      matches.push(...child.findAllByClass(className));
    }
    return matches;
  }
}

function createFakeOptionsDocument(): {
  root: FakeDomNode;
  document: OptionsDocument;
} {
  const root = new FakeDomNode("main");
  root.id = "app";

  function createElement(tagName: "input"): OptionsInputElement;
  function createElement(tagName: "button"): OptionsButtonElement;
  function createElement(tagName: "form"): OptionsFormElement;
  function createElement(tagName: "label"): OptionsLabelElement;
  function createElement(tagName: string): OptionsDomElement;
  function createElement(tagName: string): OptionsDomElement {
    return new FakeDomNode(tagName);
  }

  const document: OptionsDocument = {
    getElementById(elementId: string): OptionsDomElement | null {
      return root.findById(elementId);
    },
    createElement,
    append(parent: OptionsDomElement, ...nodes: Array<OptionsDomElement | string>): void {
      if (parent instanceof FakeDomNode) {
        parent.append(...nodes);
      }
    },
    replaceChildren(
      parent: OptionsDomElement,
      ...nodes: Array<OptionsDomElement | string>
    ): void {
      if (parent instanceof FakeDomNode) {
        parent.replaceChildren(...nodes);
      }
    },
  };

  return { root, document };
}

function createFakeStorage(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(structuredClone(initial)));
  const setCalls: Array<Record<string, unknown>> = [];

  const storageLocal: ChromeStorageLocalArea = {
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
      setCalls.push(structuredClone(items));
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

  return { store, setCalls, storageLocal };
}

function createFakePermissions(options?: {
  grantedOrigins?: string[];
  onRequest?: (origins: string[]) => Promise<boolean> | boolean;
}): {
  permissions: ChromePermissionsApi;
  scripting: ChromeScriptingApi;
  requestCalls: string[][];
} {
  const grantedOrigins = new Set<string>(options?.grantedOrigins ?? []);
  const requestCalls: string[][] = [];
  const registeredScripts = new Map<
    string,
    { id: string; matches?: string[]; world?: "MAIN" | "ISOLATED" }
  >();

  const permissions: ChromePermissionsApi = {
    async request({ origins }): Promise<boolean> {
      requestCalls.push([...origins]);
      const granted = options?.onRequest
        ? await options.onRequest(origins)
        : true;
      if (granted) {
        for (const origin of origins) {
          grantedOrigins.add(origin);
        }
      }
      return granted;
    },
    async contains({ origins }): Promise<boolean> {
      return origins.every((origin) => grantedOrigins.has(origin));
    },
    async getAll(): Promise<{ origins?: string[] }> {
      return { origins: Array.from(grantedOrigins) };
    },
  };

  const scripting: ChromeScriptingApi = {
    async getRegisteredContentScripts(filter) {
      const all = Array.from(registeredScripts.values());
      if (!filter?.ids) {
        return all;
      }
      const allowed = new Set(filter.ids);
      return all.filter((item) => allowed.has(item.id));
    },
    async registerContentScripts(scripts) {
      for (const script of scripts) {
        registeredScripts.set(script.id, {
          id: script.id,
          matches: script.matches,
          world: script.world,
        });
      }
    },
    async unregisterContentScripts(filter) {
      if (!filter?.ids) {
        registeredScripts.clear();
        return;
      }
      for (const id of filter.ids) {
        registeredScripts.delete(id);
      }
    },
  };

  return { permissions, scripting, requestCalls };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
}

function requireElement(root: FakeDomNode, id: string): FakeDomNode {
  const el = root.findById(id);
  expect(el, `Expected element #${id} to exist`).not.toBeNull();
  return el!;
}

describe("Frameworkless Options Configuration Page & Redacted Diagnostic Log", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("wires options.html to options.css and options.ts", () => {
    const html = readFileSync(
      resolve(process.cwd(), "src/ui/options/options.html"),
      "utf8",
    );
    expect(html).toContain('href="./options.css"');
    expect(html).toContain('src="./options.ts"');
    expect(html).toContain('id="app"');
  });

  it("[UI-02] validates via config.ts, masks/reveals Bot Token, persists settings, triggers offscreen audio previews, and reflects live Seller Region toggles", async () => {
    const { root, document } = createFakeOptionsDocument();
    const { store, storageLocal } = createFakeStorage({
      [STORAGE_KEYS.config]: { ...DEFAULT_EXTENSION_CONFIG },
    });
    const { permissions, scripting, requestCalls } = createFakePermissions({
      onRequest: async () => true,
    });

    const runtimeMessages: unknown[] = [];
    const runtime: OptionsRuntimeApi = {
      async sendMessage(message: unknown): Promise<unknown> {
        runtimeMessages.push(message);
        if (
          typeof message === "object" &&
          message !== null &&
          "type" in message &&
          message.type === PREVIEW_AUDIO_MESSAGE_TYPE
        ) {
          return { ok: true, result: { ok: true, played: true } };
        }
        if (
          typeof message === "object" &&
          message !== null &&
          "type" in message &&
          message.type === TEST_TELEGRAM_MESSAGE_TYPE
        ) {
          return { ok: true, result: { outcome: "sent", messageId: 101 } };
        }
        if (
          typeof message === "object" &&
          message !== null &&
          "type" in message &&
          message.type === RECONCILE_PERMISSIONS_MESSAGE_TYPE
        ) {
          return { ok: true };
        }
        return { ok: false };
      },
    };

    const controller = await initOptionsController({
      document,
      root,
      storageLocal,
      permissions,
      scripting,
      runtime,
      nowMs: () => BASE_NOW_MS,
    });

    const tokenInput = requireElement(root, "telegram-bot-token");
    const revealBtn = requireElement(root, "toggle-token-visibility");
    expect(tokenInput.type).toBe("password");

    revealBtn.click();
    expect(tokenInput.type).toBe("text");
    expect(revealBtn.getAttribute("aria-pressed")).toBe("true");
    revealBtn.click();
    expect(tokenInput.type).toBe("password");
    expect(revealBtn.getAttribute("aria-pressed")).toBe("false");

    const defaultIndonesiaCheckbox = requireElement(
      root,
      "region-checkbox-seller.shopee.co.id",
    );
    expect(defaultIndonesiaCheckbox.checked).toBe(true);
    expect(defaultIndonesiaCheckbox.disabled).toBe(true);

    const malaysiaCheckbox = requireElement(root, "region-checkbox-seller.shopee.com.my");
    expect(malaysiaCheckbox.checked).toBe(false);
    malaysiaCheckbox.toggle(true);
    await flushMicrotasks();

    expect(requestCalls).toEqual([["https://seller.shopee.com.my/*"]]);
    expect(malaysiaCheckbox.checked).toBe(true);
    expect(controller.getCurrentConfig().enabledRegions).toEqual([
      "seller.shopee.co.id",
      "seller.shopee.com.my",
    ]);

    requireElement(root, "telegram-enabled").toggle(true);
    tokenInput.setInputValue(VALID_BOT_TOKEN);
    requireElement(root, "telegram-chat-id").setInputValue(VALID_CHAT_ID);
    requireElement(root, "refresh-interval-seconds").setInputValue("90");
    requireElement(root, "idle-guard-seconds").setInputValue("45");

    // Independent Instant Order schedule & audio controls
    requireElement(root, "instant-schedule-enabled").toggle(true);
    requireElement(root, "instant-schedule-day-0").toggle(false);
    requireElement(root, "instant-schedule-day-6").toggle(false);
    requireElement(root, "instant-schedule-start-time").setInputValue("09:00");
    requireElement(root, "instant-schedule-end-time").setInputValue("18:00");
    requireElement(root, "instant-order-volume").setInputValue("65");
    requireElement(root, "instant-order-repeats").setInputValue("3");

    // Independent Same Day Order schedule & audio controls
    const sameDayScheduleToggle = requireElement(root, "same-day-schedule-enabled");
    expect(sameDayScheduleToggle.checked).toBe(false);
    expect(requireElement(root, "same-day-schedule-mode-hint").getAttribute("data-schedule-active")).toBe(
      "false",
    );
    sameDayScheduleToggle.toggle(true);
    expect(requireElement(root, "same-day-schedule-mode-hint").getAttribute("data-schedule-active")).toBe(
      "true",
    );
    requireElement(root, "same-day-enabled").toggle(false);
    requireElement(root, "same-day-enabled").toggle(true);
    requireElement(root, "same-day-schedule-day-0").toggle(false);
    requireElement(root, "same-day-start-time").setInputValue("13:15");
    requireElement(root, "same-day-end-time").setInputValue("14:15");
    requireElement(root, "same-day-order-volume").setInputValue("75");
    requireElement(root, "same-day-order-repeats").setInputValue("4");

    // Verify zero chat-monitoring controls exist
    for (const removedId of [
      "incoming-chat-enabled",
      "chat-cooldown-seconds",
      "notify-chat-when-tab-active",
      "incoming-chat-volume",
      "incoming-chat-repeats",
      "preview-chat-audio-btn",
    ]) {
      expect(root.findById(removedId)).toBeNull();
    }
    expect(root.textContent ?? "").not.toMatch(/incoming chat|chat cooldown|active-tab override/i);

    requireElement(root, "preview-instant-order-audio-btn").click();
    await flushMicrotasks();

    expect(runtimeMessages).toContainEqual({
      type: PREVIEW_AUDIO_MESSAGE_TYPE,
      cue: "instant-order",
      volumePercent: 65,
      repeatCount: 3,
    });
    expect(requireElement(root, "preview-instant-order-audio-feedback").getAttribute("data-status")).toBe("pass");

    requireElement(root, "preview-same-day-order-audio-btn").click();
    await flushMicrotasks();

    expect(runtimeMessages).toContainEqual({
      type: PREVIEW_AUDIO_MESSAGE_TYPE,
      cue: "same-day-order",
      volumePercent: 75,
      repeatCount: 4,
    });
    expect(requireElement(root, "preview-same-day-order-audio-feedback").getAttribute("data-status")).toBe("pass");

    const form = requireElement(root, "options-form");
    const submitResult = form.submit();
    expect(submitResult.defaultPrevented).toBe(true);
    await flushMicrotasks();

    expect(requireElement(root, "save-feedback").getAttribute("data-status")).toBe("pass");

    const persisted = await loadValidatedConfig(
      createChromeLocalStorageAdapter(storageLocal),
    );
    expect(persisted).toEqual<ExtensionConfig>({
      ...DEFAULT_EXTENSION_CONFIG,
      enabledRegions: ["seller.shopee.co.id", "seller.shopee.com.my"],
      telegramEnabled: true,
      telegramBotToken: VALID_BOT_TOKEN,
      telegramChatId: VALID_CHAT_ID,
      refreshIntervalSeconds: 90,
      idleGuardSeconds: 45,
      instantScheduleEnabled: true,
      instantScheduleDays: [1, 2, 3, 4, 5],
      instantScheduleStartTime: "09:00",
      instantScheduleEndTime: "18:00",
      sameDayEnabled: true,
      sameDayScheduleEnabled: true,
      sameDayScheduleDays: [1, 2, 3, 4, 5, 6],
      sameDayStartTime: "13:15",
      sameDayEndTime: "14:15",
      instantOrderVolume: 65,
      instantOrderRepeats: 3,
      sameDayOrderVolume: 75,
      sameDayOrderRepeats: 4,
    });
    expect(store.get(STORAGE_KEYS.config)).toEqual(persisted);

    requireElement(root, "test-telegram-btn").click();
    await flushMicrotasks();
    expect(runtimeMessages).toContainEqual({ type: TEST_TELEGRAM_MESSAGE_TYPE });
    expect(requireElement(root, "test-telegram-feedback").getAttribute("data-status")).toBe("pass");

    malaysiaCheckbox.toggle(false);
    await flushMicrotasks();
    expect(malaysiaCheckbox.checked).toBe(false);
    expect(controller.getCurrentConfig().enabledRegions).toEqual(["seller.shopee.co.id"]);
    controller.dispose();
  });

  it("[UI-03] retains only the 20 most recent diagnostic entries in reverse chronological order with zero raw Bot Token or buyer PII", async () => {
    const { root, document } = createFakeOptionsDocument();
    const rawSecretToken = "987654321:SUPER_SECRET_BOT_TOKEN_XYZ";
    const entries: DiagnosticLogEntry[] = Array.from({ length: 25 }, (_, index) => {
      const seq = index + 1;
      let message = `Event #${seq}: periodic check completed`;
      if (seq === 12) {
        message = `Telegram HTTP 401 from https://api.telegram.org/bot${rawSecretToken}/sendMessage`;
      } else if (seq === 18) {
        message = `Chat alert for buyer: Budi Santoso | Telp: +6281234567890 | Alamat: Jl. Sudirman No. 10 | budi@example.com`;
      } else if (seq === 25) {
        message = `Latest HTTP 401 failure at https://api.telegram.org/bot${rawSecretToken}/sendMessage for No. HP: 081298765432`;
      }
      return {
        id: `diag-${seq}`,
        timestampMs: BASE_NOW_MS + seq * 1_000,
        level: seq === 12 || seq === 25 ? "error" : "info",
        category: seq === 12 || seq === 25 ? "telegram" : "system",
        message,
      };
    });

    const { store, storageLocal } = createFakeStorage({
      [STORAGE_KEYS.config]: {
        ...DEFAULT_EXTENSION_CONFIG,
        telegramEnabled: true,
        telegramBotToken: rawSecretToken,
        telegramChatId: VALID_CHAT_ID,
      },
      [STORAGE_KEYS.diagnosticLog]: entries,
    });
    const { permissions, scripting } = createFakePermissions();
    const runtime: OptionsRuntimeApi = {
      sendMessage: vi.fn(async () => ({ ok: true })),
    };

    const controller = await initOptionsController({
      document,
      root,
      storageLocal,
      permissions,
      scripting,
      runtime,
      nowMs: () => BASE_NOW_MS,
    });

    const logList = requireElement(root, "diagnostic-log-list");
    const renderedEntries = logList.findAllByClass("diagnostic-entry");
    expect(renderedEntries).toHaveLength(DIAGNOSTIC_LOG_MAX_ENTRIES);

    const renderedIds = renderedEntries.map((node) => node.getAttribute("data-entry-id"));
    expect(renderedIds[0]).toBe("diag-25");
    expect(renderedIds[renderedIds.length - 1]).toBe("diag-6");
    expect(renderedIds).not.toContain("diag-1");
    expect(renderedIds).not.toContain("diag-5");

    const fullLogText = logList.textContent ?? "";
    expect(fullLogText).not.toContain(rawSecretToken);
    expect(fullLogText).not.toContain("SUPER_SECRET_BOT_TOKEN_XYZ");
    expect(fullLogText).not.toContain("+6281234567890");
    expect(fullLogText).not.toContain("081298765432");
    expect(fullLogText).not.toContain("Jl. Sudirman No. 10");
    expect(fullLogText).not.toContain("Budi Santoso");
    expect(fullLogText).not.toContain("budi@example.com");
    expect(fullLogText).toContain("[REDACTED]");

    const storedAfterRender = store.get(STORAGE_KEYS.diagnosticLog);
    if (!Array.isArray(storedAfterRender)) {
      throw new Error("Expected diagnosticLog in storage to be an array");
    }
    expect(storedAfterRender).toHaveLength(DIAGNOSTIC_LOG_MAX_ENTRIES);

    requireElement(root, "clear-diagnostic-log-btn").click();
    await flushMicrotasks();
    expect(logList.findAllByClass("diagnostic-entry")).toHaveLength(0);
    expect(store.get(STORAGE_KEYS.diagnosticLog)).toEqual([]);

    controller.dispose();
  });

  it("[ERR-UI-01] blocks saving below-minimum 10s refresh interval and blocks unconfigured Test Telegram with inline validation guidance", async () => {
    const { root, document } = createFakeOptionsDocument();
    const initialConfig: ExtensionConfig = {
      ...DEFAULT_EXTENSION_CONFIG,
      refreshIntervalSeconds: 60,
    };
    const { store, setCalls, storageLocal } = createFakeStorage({
      [STORAGE_KEYS.config]: initialConfig,
    });
    const { permissions, scripting } = createFakePermissions();
    const sendMessageSpy = vi.fn(async () => ({ ok: true }));
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const controller = await initOptionsController({
      document,
      root,
      storageLocal,
      permissions,
      scripting,
      runtime: { sendMessage: sendMessageSpy },
      nowMs: () => BASE_NOW_MS,
    });

    const refreshInput = requireElement(root, "refresh-interval-seconds");
    refreshInput.setInputValue("10");

    requireElement(root, "options-form").submit();
    await flushMicrotasks();

    expect(refreshInput.getAttribute("aria-invalid")).toBe("true");
    const refreshError = requireElement(root, "refresh-interval-seconds-error");
    expect(refreshError.hidden).toBe(false);
    expect(refreshError.textContent ?? "").toMatch(/30/);
    expect(requireElement(root, "save-feedback").getAttribute("data-status")).toBe("fail");

    expect(setCalls).toHaveLength(0);
    expect(store.get(STORAGE_KEYS.config)).toEqual(initialConfig);

    requireElement(root, "telegram-bot-token").setInputValue("");
    requireElement(root, "telegram-chat-id").setInputValue("");
    requireElement(root, "test-telegram-btn").click();
    await flushMicrotasks();

    expect(sendMessageSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(requireElement(root, "telegram-bot-token-error").hidden).toBe(false);
    expect(requireElement(root, "telegram-chat-id-error").hidden).toBe(false);
    expect(requireElement(root, "test-telegram-feedback").getAttribute("data-status")).toBe("fail");

    controller.dispose();
  });

  it("[EDGE-UI-01] immediately reverts denied Seller Region checkbox and displays inline permission-denied guidance without persisting", async () => {
    const { root, document } = createFakeOptionsDocument();
    const { store, setCalls, storageLocal } = createFakeStorage({
      [STORAGE_KEYS.config]: { ...DEFAULT_EXTENSION_CONFIG },
    });
    const { permissions, scripting, requestCalls } = createFakePermissions({
      onRequest: async () => false,
    });
    const runtime: OptionsRuntimeApi = {
      sendMessage: vi.fn(async () => ({ ok: true })),
    };

    const controller = await initOptionsController({
      document,
      root,
      storageLocal,
      permissions,
      scripting,
      runtime,
      nowMs: () => BASE_NOW_MS,
    });

    const sgCheckbox = requireElement(root, "region-checkbox-seller.shopee.sg");
    expect(sgCheckbox.checked).toBe(false);

    sgCheckbox.toggle(true);
    await flushMicrotasks();

    expect(requestCalls).toEqual([["https://seller.shopee.sg/*"]]);
    expect(sgCheckbox.checked).toBe(false);

    const regionFeedback = requireElement(root, "region-feedback");
    expect(regionFeedback.hidden).toBe(false);
    expect(regionFeedback.getAttribute("data-status")).toBe("fail");
    expect(regionFeedback.textContent ?? "").toMatch(/permission|denied/i);

    expect(setCalls).toHaveLength(0);
    expect(store.get(STORAGE_KEYS.config)).toEqual(DEFAULT_EXTENSION_CONFIG);
    expect(controller.getCurrentConfig().enabledRegions).toEqual(["seller.shopee.co.id"]);

    controller.dispose();
  });

  it("[ERR-UI-01][EDGE-UI-01] validates audio preview bounds, redacts failed Test Telegram errors, reverts on permission exception, and syncs live diagnostic log updates", async () => {
    const { root, document } = createFakeOptionsDocument();
    const { store, storageLocal } = createFakeStorage({
      [STORAGE_KEYS.config]: {
        ...DEFAULT_EXTENSION_CONFIG,
        telegramEnabled: true,
        telegramBotToken: VALID_BOT_TOKEN,
        telegramChatId: VALID_CHAT_ID,
      },
    });
    const { permissions, scripting } = createFakePermissions({
      onRequest: async () => {
        throw new Error("Permission prompt dismissed unexpectedly");
      },
    });
    const sendMessageSpy = vi.fn(async (msg: unknown) => {
      if (
        typeof msg === "object" &&
        msg !== null &&
        "type" in msg &&
        msg.type === TEST_TELEGRAM_MESSAGE_TYPE
      ) {
        return {
          ok: false,
          result: {
            outcome: "failed-permanent",
            diagnosticMessage: `HTTP 401 from https://api.telegram.org/bot${VALID_BOT_TOKEN}/sendMessage`,
          },
        };
      }
      return { ok: true };
    });

    const storageListeners: Array<
      (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void
    > = [];

    const controller = await initOptionsController({
      document,
      root,
      storageLocal,
      storageOnChanged: {
        addListener(listener) {
          storageListeners.push(listener);
        },
        removeListener(listener) {
          const idx = storageListeners.indexOf(listener);
          if (idx >= 0) {
            storageListeners.splice(idx, 1);
          }
        },
      },
      permissions,
      scripting,
      runtime: { sendMessage: sendMessageSpy },
      nowMs: () => BASE_NOW_MS,
    });

    // Out-of-range audio volume blocks preview without calling runtime.sendMessage
    requireElement(root, "instant-order-volume").setInputValue("150");
    requireElement(root, "preview-instant-order-audio-btn").click();
    await flushMicrotasks();
    expect(sendMessageSpy).not.toHaveBeenCalled();
    expect(requireElement(root, "instant-order-volume-error").hidden).toBe(false);
    expect(requireElement(root, "preview-instant-order-audio-feedback").getAttribute("data-status")).toBe("fail");

    // Failed Test Telegram redacts Bot Token from inline error feedback
    requireElement(root, "test-telegram-btn").click();
    await flushMicrotasks();
    const telegramFeedback = requireElement(root, "test-telegram-feedback");
    expect(telegramFeedback.getAttribute("data-status")).toBe("fail");
    expect(telegramFeedback.textContent ?? "").not.toContain(VALID_BOT_TOKEN);
    expect(telegramFeedback.textContent ?? "").toContain("[REDACTED]");

    // Permission exception reverts checkbox immediately without persisting
    const thCheckbox = requireElement(root, "region-checkbox-seller.shopee.co.th");
    thCheckbox.toggle(true);
    await flushMicrotasks();
    expect(thCheckbox.checked).toBe(false);
    expect(requireElement(root, "region-feedback").getAttribute("data-status")).toBe("fail");
    expect(controller.getCurrentConfig().enabledRegions).toEqual(["seller.shopee.co.id"]);

    // Live storage.onChanged refreshes diagnostic log entries
    const newEntry: DiagnosticLogEntry = {
      id: "diag-live-1",
      timestampMs: BASE_NOW_MS + 5_000,
      level: "warn",
      category: "telegram",
      message: `Retry scheduled for https://api.telegram.org/bot${VALID_BOT_TOKEN}/sendMessage`,
    };
    store.set(STORAGE_KEYS.diagnosticLog, [newEntry]);
    for (const listener of storageListeners) {
      listener({ [STORAGE_KEYS.diagnosticLog]: { newValue: [newEntry] } }, "local");
    }
    await flushMicrotasks();

    const logList = requireElement(root, "diagnostic-log-list");
    expect(logList.findAllByClass("diagnostic-entry")).toHaveLength(1);
    expect(logList.textContent ?? "").not.toContain(VALID_BOT_TOKEN);
    expect(logList.textContent ?? "").toContain("[REDACTED]");

    controller.dispose();
    expect(storageListeners).toHaveLength(0);
  });

  it("exercises createDefaultOptionsDocument against parsed options.html #app and verifies all interactive controls", async () => {
    const html = readFileSync(
      resolve(process.cwd(), "src/ui/options/options.html"),
      "utf8",
    );
    expect(html).toContain('<main id="app" class="options-shell"></main>');
    expect(html).not.toMatch(/<script\b[^>]*>[\s\S]+?<\/script>/i);

    const appRoot = new FakeDomNode("main");
    appRoot.id = "app";
    appRoot.className = "options-shell";

    vi.stubGlobal("document", {
      getElementById(id: string) {
        return id === "app" ? appRoot : null;
      },
      createElement(tagName: string) {
        return new FakeDomNode(tagName);
      },
    });

    const { storageLocal } = createFakeStorage({
      [STORAGE_KEYS.config]: { ...DEFAULT_EXTENSION_CONFIG },
    });
    const { permissions, scripting } = createFakePermissions();
    const controller = await initOptionsController({
      storageLocal,
      permissions,
      scripting,
      runtime: { sendMessage: async () => ({ ok: true }) },
      nowMs: () => BASE_NOW_MS,
    });

    const expectedIds = [
      "options-form",
      "telegram-enabled",
      "telegram-bot-token",
      "toggle-token-visibility",
      "telegram-chat-id",
      "test-telegram-btn",
      "test-telegram-feedback",
      "monitoring-enabled",
      "instant-order-enabled",
      "same-day-enabled",
      "refresh-interval-seconds",
      "idle-guard-seconds",
      "instant-schedule-enabled",
      "instant-schedule-mode-hint",
      "instant-schedule-days",
      "instant-schedule-start-time",
      "instant-schedule-end-time",
      "same-day-schedule-enabled",
      "same-day-schedule-mode-hint",
      "same-day-schedule-days",
      "same-day-start-time",
      "same-day-end-time",
      "desktop-notifications-enabled",
      "audio-alerts-enabled",
      "instant-order-volume",
      "instant-order-repeats",
      "preview-instant-order-audio-btn",
      "same-day-order-volume",
      "same-day-order-repeats",
      "preview-same-day-order-audio-btn",
      "save-settings-btn",
      "save-feedback",
      "region-feedback",
      "diagnostic-log-count",
      "refresh-diagnostic-log-btn",
      "clear-diagnostic-log-btn",
      "diagnostic-log-list",
      ...SELLER_REGION_IDS.map((regionId) => `region-checkbox-${regionId}`),
    ];

    for (const id of expectedIds) {
      expect(appRoot.findById(id), `Missing rendered DOM element #${id}`).not.toBeNull();
    }

    controller.dispose();
  });

  it("[ERR-UI-01] rejects empty, decimal, and out-of-range numeric fields plus malformed Telegram credentials and out-of-bounds audio repeats", async () => {
    const { root, document } = createFakeOptionsDocument();
    const initialConfig: ExtensionConfig = { ...DEFAULT_EXTENSION_CONFIG };
    const { store, setCalls, storageLocal } = createFakeStorage({
      [STORAGE_KEYS.config]: initialConfig,
    });
    const { permissions, scripting } = createFakePermissions();
    const sendMessageSpy = vi.fn(async (msg: unknown) => {
      if (
        typeof msg === "object" &&
        msg !== null &&
        "type" in msg &&
        msg.type === PREVIEW_AUDIO_MESSAGE_TYPE
      ) {
        return { ok: true, result: { ok: true, played: false, skippedReason: "muted" } };
      }
      return { ok: true };
    });

    const controller = await initOptionsController({
      document,
      root,
      storageLocal,
      permissions,
      scripting,
      runtime: { sendMessage: sendMessageSpy },
      nowMs: () => BASE_NOW_MS,
    });

    // Decimal, empty, and out-of-bounds numeric fields block save
    requireElement(root, "refresh-interval-seconds").setInputValue("60.5");
    requireElement(root, "idle-guard-seconds").setInputValue("");
    requireElement(root, "instant-order-volume").setInputValue("-1");
    requireElement(root, "instant-order-repeats").setInputValue("6");
    requireElement(root, "telegram-enabled").toggle(true);

    requireElement(root, "options-form").submit();
    await flushMicrotasks();

    for (const invalidId of [
      "refresh-interval-seconds",
      "idle-guard-seconds",
      "instant-order-volume",
      "instant-order-repeats",
      "telegram-bot-token",
      "telegram-chat-id",
    ]) {
      expect(requireElement(root, invalidId).getAttribute("aria-invalid")).toBe("true");
      expect(requireElement(root, `${invalidId}-error`).hidden).toBe(false);
    }
    expect(setCalls).toHaveLength(0);
    expect(store.get(STORAGE_KEYS.config)).toEqual(initialConfig);

    // Malformed bot token or non-numeric chat ID blocks Test Telegram
    requireElement(root, "telegram-bot-token").setInputValue("123:short");
    requireElement(root, "telegram-chat-id").setInputValue("abc_chat");
    requireElement(root, "test-telegram-btn").click();
    await flushMicrotasks();
    expect(sendMessageSpy).not.toHaveBeenCalled();
    expect(requireElement(root, "test-telegram-feedback").getAttribute("data-status")).toBe("fail");

    // Out-of-bounds repeat count blocks Instant Order audio preview
    requireElement(root, "instant-order-volume").setInputValue("0");
    requireElement(root, "instant-order-repeats").setInputValue("6");
    requireElement(root, "preview-instant-order-audio-btn").click();
    await flushMicrotasks();
    expect(sendMessageSpy).not.toHaveBeenCalled();

    // Valid 0% volume with valid repeat count triggers muted audio preview feedback
    requireElement(root, "instant-order-repeats").setInputValue("1");
    requireElement(root, "preview-instant-order-audio-btn").click();
    await flushMicrotasks();
    expect(sendMessageSpy).toHaveBeenCalledWith({
      type: PREVIEW_AUDIO_MESSAGE_TYPE,
      cue: "instant-order",
      volumePercent: 0,
      repeatCount: 1,
    });
    const mutedFeedback = requireElement(root, "preview-instant-order-audio-feedback");
    expect(mutedFeedback.getAttribute("data-status")).toBe("pass");
    expect(mutedFeedback.textContent ?? "").toMatch(/muted/i);

    controller.dispose();
  });

  it("[UI-03] sorts out-of-order diagnostic entries, keeps 20 newest, prevents HTML/XSS injection, and redacts extended buyer PII formats", async () => {
    const { root, document } = createFakeOptionsDocument();
    const token = "555555555:SecretTokenValue_ABC123";
    // Insert 25 entries in scrambled order with XSS payloads and PII variants
    const scrambledEntries: DiagnosticLogEntry[] = Array.from({ length: 25 }, (_, i) => {
      const seq = ((i * 7) % 25) + 1;
      let message = `Diagnostic event #${seq}`;
      if (seq === 24) {
        message = `<script>alert(1)</script><img src=x onerror=alert(1)> buyerName="Dewi Lestari" | recipient: Andi Wijaya | +65 9123 4567`;
      } else if (seq === 25) {
        message = `GET https://api.telegram.org/bot${token}/getMe?offset=1 failed`;
      }
      return {
        id: `scrambled-${seq}`,
        timestampMs: BASE_NOW_MS + seq * 1_000,
        level: seq >= 24 ? "error" : "info",
        category: seq >= 24 ? "telegram" : "system",
        message,
      };
    });

    const { storageLocal } = createFakeStorage({
      [STORAGE_KEYS.config]: { ...DEFAULT_EXTENSION_CONFIG },
      [STORAGE_KEYS.diagnosticLog]: scrambledEntries,
    });
    const { permissions, scripting } = createFakePermissions();

    const controller = await initOptionsController({
      document,
      root,
      storageLocal,
      permissions,
      scripting,
      runtime: { sendMessage: async () => ({ ok: true }) },
      nowMs: () => BASE_NOW_MS,
    });

    const rendered = controller.getRenderedDiagnosticEntries();
    expect(rendered).toHaveLength(DIAGNOSTIC_LOG_MAX_ENTRIES);
    expect(rendered[0]?.id).toBe("scrambled-25");
    expect(rendered[1]?.id).toBe("scrambled-24");
    expect(rendered[rendered.length - 1]?.id).toBe("scrambled-6");

    const logList = requireElement(root, "diagnostic-log-list");
    const logText = logList.textContent ?? "";
    expect(logText).not.toContain(token);
    expect(logText).not.toContain("Dewi Lestari");
    expect(logText).not.toContain("Andi Wijaya");
    expect(logText).not.toContain("+65 9123 4567");
    expect(logText).toContain("<script>alert(1)</script>");
    // Ensure XSS strings remain plain textContent, not parsed child DOM elements
    const allEntryChildren = logList.findAllByClass("diagnostic-message").flatMap((el) => el.children);
    expect(allEntryChildren).toHaveLength(0);

    controller.dispose();
  });

  it("[UI-02][EDGE-UI-01] reconciles revoked region permissions on boot and syncs external config changes without clobbering unsaved edits", async () => {
    const { root, document } = createFakeOptionsDocument();
    const { store, storageLocal } = createFakeStorage({
      [STORAGE_KEYS.config]: {
        ...DEFAULT_EXTENSION_CONFIG,
        enabledRegions: ["seller.shopee.co.id", "seller.shopee.com.my"],
      },
    });
    // Malaysia permission was revoked in Chrome settings while storage still listed it
    const { permissions, scripting } = createFakePermissions({
      grantedOrigins: ["https://seller.shopee.co.id/*"],
    });

    const storageListeners: Array<
      (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void
    > = [];

    const controller = await initOptionsController({
      document,
      root,
      storageLocal,
      storageOnChanged: {
        addListener(listener) {
          storageListeners.push(listener);
        },
        removeListener(listener) {
          const idx = storageListeners.indexOf(listener);
          if (idx >= 0) {
            storageListeners.splice(idx, 1);
          }
        },
      },
      permissions,
      scripting,
      runtime: { sendMessage: async () => ({ ok: true }) },
      nowMs: () => BASE_NOW_MS,
    });

    // Boot reconciliation unchecked Malaysia and updated storage
    expect(requireElement(root, "region-checkbox-seller.shopee.com.my").checked).toBe(false);
    expect(controller.getCurrentConfig().enabledRegions).toEqual(["seller.shopee.co.id"]);

    // User starts editing refresh interval and Same Day weekdays without saving yet
    const refreshInput = requireElement(root, "refresh-interval-seconds");
    refreshInput.setInputValue("120");
    requireElement(root, "same-day-schedule-day-0").toggle(false);

    // External update (e.g. Popup toggle + SW permission update) modifies storage
    const externalConfig: ExtensionConfig = {
      ...DEFAULT_EXTENSION_CONFIG,
      monitoringEnabled: false,
      sameDayEnabled: false,
      enabledRegions: ["seller.shopee.co.id", "seller.shopee.sg"],
      refreshIntervalSeconds: 60,
    };
    store.set(STORAGE_KEYS.config, externalConfig);
    for (const listener of storageListeners) {
      listener({ [STORAGE_KEYS.config]: { newValue: externalConfig } }, "local");
    }
    await flushMicrotasks();

    // Untouched controls and region checkboxes reflect live update, while dirty fields stay intact
    expect(requireElement(root, "monitoring-enabled").checked).toBe(false);
    expect(requireElement(root, "same-day-enabled").checked).toBe(false);
    expect(requireElement(root, "region-checkbox-seller.shopee.sg").checked).toBe(true);
    expect(refreshInput.value).toBe("120");
    expect(requireElement(root, "same-day-schedule-day-0").checked).toBe(false);

    // Submitting form saves 120 and dirty weekdays without clobbering enabledRegions/sameDayEnabled from external update
    requireElement(root, "options-form").submit();
    await flushMicrotasks();

    const saved = await loadValidatedConfig(createChromeLocalStorageAdapter(storageLocal));
    expect(saved.refreshIntervalSeconds).toBe(120);
    expect(saved.monitoringEnabled).toBe(false);
    expect(saved.sameDayEnabled).toBe(false);
    expect(saved.sameDayScheduleDays).toEqual([1, 2, 3, 4, 5, 6]);
    expect(saved.enabledRegions).toEqual(["seller.shopee.co.id", "seller.shopee.sg"]);

    controller.dispose();
  });

  it("[ERR-UI-01] blocks malformed HH:MM schedule times, equal start/end times, empty weekday selections, and invalid Same Day audio preview bounds", async () => {
    const { root, document } = createFakeOptionsDocument();
    const initialConfig: ExtensionConfig = { ...DEFAULT_EXTENSION_CONFIG };
    const { store, setCalls, storageLocal } = createFakeStorage({
      [STORAGE_KEYS.config]: initialConfig,
    });
    const { permissions, scripting } = createFakePermissions();
    const sendMessageSpy = vi.fn(async () => ({ ok: true }));

    const controller = await initOptionsController({
      document,
      root,
      storageLocal,
      permissions,
      scripting,
      runtime: { sendMessage: sendMessageSpy },
      nowMs: () => BASE_NOW_MS,
    });

    // 1. Malformed HH:MM schedule times & empty weekday selections
    requireElement(root, "instant-schedule-start-time").setInputValue("99:00");
    requireElement(root, "same-day-start-time").setInputValue("24:00");
    for (let day = 0; day <= 6; day += 1) {
      requireElement(root, `instant-schedule-day-${day}`).toggle(false);
      requireElement(root, `same-day-schedule-day-${day}`).toggle(false);
    }

    requireElement(root, "options-form").submit();
    await flushMicrotasks();

    for (const invalidId of [
      "instant-schedule-start-time",
      "same-day-start-time",
      "instant-schedule-days",
      "same-day-schedule-days",
    ]) {
      expect(requireElement(root, invalidId).getAttribute("aria-invalid")).toBe("true");
      expect(requireElement(root, `${invalidId}-error`).hidden).toBe(false);
    }
    expect(requireElement(root, "save-feedback").getAttribute("data-status")).toBe("fail");
    expect(setCalls).toHaveLength(0);
    expect(store.get(STORAGE_KEYS.config)).toEqual(initialConfig);

    // 2. Equal start/end schedule bounds
    requireElement(root, "instant-schedule-day-1").toggle(true);
    requireElement(root, "same-day-schedule-day-1").toggle(true);
    requireElement(root, "instant-schedule-start-time").setInputValue("09:00");
    requireElement(root, "instant-schedule-end-time").setInputValue("09:00");
    requireElement(root, "same-day-start-time").setInputValue("13:30");
    requireElement(root, "same-day-end-time").setInputValue("13:30");

    requireElement(root, "options-form").submit();
    await flushMicrotasks();

    expect(requireElement(root, "instant-schedule-end-time").getAttribute("aria-invalid")).toBe("true");
    expect(requireElement(root, "instant-schedule-end-time-error").hidden).toBe(false);
    expect(requireElement(root, "same-day-end-time").getAttribute("aria-invalid")).toBe("true");
    expect(requireElement(root, "same-day-end-time-error").hidden).toBe(false);
    expect(setCalls).toHaveLength(0);

    // 3. Invalid Same Day Order audio preview bounds block runtime.sendMessage
    requireElement(root, "same-day-order-volume").setInputValue("120");
    requireElement(root, "same-day-order-repeats").setInputValue("0");
    requireElement(root, "preview-same-day-order-audio-btn").click();
    await flushMicrotasks();

    expect(sendMessageSpy).not.toHaveBeenCalled();
    expect(requireElement(root, "same-day-order-volume").getAttribute("aria-invalid")).toBe("true");
    expect(requireElement(root, "same-day-order-volume-error").hidden).toBe(false);
    expect(requireElement(root, "same-day-order-repeats").getAttribute("aria-invalid")).toBe("true");
    expect(requireElement(root, "same-day-order-repeats-error").hidden).toBe(false);
    expect(requireElement(root, "preview-same-day-order-audio-feedback").getAttribute("data-status")).toBe("fail");

    controller.dispose();
  });

  it("updates the Instant schedule mode hint live when custom schedule switch toggles", async () => {
    const { root, document } = createFakeOptionsDocument();
    const { storageLocal } = createFakeStorage();
    const { permissions, scripting } = createFakePermissions();

    const controller = await initOptionsController({
      document,
      root,
      storageLocal,
      permissions,
      scripting,
      runtime: { sendMessage: async () => ({ ok: true }) },
      nowMs: () => BASE_NOW_MS,
    });

    const hintEl = requireElement(root, "instant-schedule-mode-hint");
    expect(hintEl.getAttribute("data-schedule-active")).toBe("false");
    expect(hintEl.textContent).toContain("24/7");

    requireElement(root, "instant-schedule-enabled").toggle(true);
    expect(hintEl.getAttribute("data-schedule-active")).toBe("true");
    expect(hintEl.textContent).toContain("Terjadwal");

    controller.dispose();
  });

  it("[UI-02][ERR-UI-01] renders and persists Same Day custom schedule switch, mode hint, dimming state, and enforces schedule validation", async () => {
    const { root, document } = createFakeOptionsDocument();
    const { store, setCalls, storageLocal } = createFakeStorage({
      [STORAGE_KEYS.config]: { ...DEFAULT_EXTENSION_CONFIG },
    });
    const { permissions, scripting } = createFakePermissions();

    const storageListeners: Array<
      (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void
    > = [];

    const controller = await initOptionsController({
      document,
      root,
      storageLocal,
      storageOnChanged: {
        addListener(listener) {
          storageListeners.push(listener);
        },
        removeListener(listener) {
          const idx = storageListeners.indexOf(listener);
          if (idx >= 0) {
            storageListeners.splice(idx, 1);
          }
        },
      },
      permissions,
      scripting,
      runtime: { sendMessage: async () => ({ ok: true }) },
      nowMs: () => BASE_NOW_MS,
    });

    const switchEl = requireElement(root, "same-day-schedule-enabled");
    const hintEl = requireElement(root, "same-day-schedule-mode-hint");
    const windowFieldGroups = root.findAllByClass("schedule-window-fields");
    expect(windowFieldGroups).toHaveLength(2);
    const sameDayWindowFields = windowFieldGroups[1]!;

    // Default state: OFF -> 24/7 hint + visual dimming on Same Day weekdays and time inputs
    expect(switchEl.checked).toBe(false);
    expect(hintEl.getAttribute("data-schedule-active")).toBe("false");
    expect(hintEl.textContent).toBe(
      "Mode: Aktif 24/7 — aktifkan switch di atas agar hari & jam di bawah diberlakukan.",
    );
    expect(sameDayWindowFields.getAttribute("data-schedule-active")).toBe("false");

    // Toggle ON -> scheduled hint + active field state
    switchEl.toggle(true);
    expect(switchEl.checked).toBe(true);
    expect(hintEl.getAttribute("data-schedule-active")).toBe("true");
    expect(hintEl.textContent).toBe(
      "Mode: Terjadwal — hanya aktif pada hari dan rentang jam yang dipilih.",
    );
    expect(sameDayWindowFields.getAttribute("data-schedule-active")).toBe("true");

    // Validation still rejects malformed/equal bounds and empty weekdays while editing custom schedule
    requireElement(root, "same-day-start-time").setInputValue("14:00");
    requireElement(root, "same-day-end-time").setInputValue("14:00");
    for (let day = 0; day <= 6; day += 1) {
      requireElement(root, `same-day-schedule-day-${day}`).toggle(false);
    }
    requireElement(root, "options-form").submit();
    await flushMicrotasks();

    expect(requireElement(root, "same-day-schedule-days").getAttribute("aria-invalid")).toBe("true");
    expect(requireElement(root, "same-day-end-time").getAttribute("aria-invalid")).toBe("true");
    expect(requireElement(root, "save-feedback").getAttribute("data-status")).toBe("fail");
    expect(setCalls).toHaveLength(0);

    // Fix invalid inputs and save -> persists sameDayScheduleEnabled: true
    requireElement(root, "same-day-schedule-day-1").toggle(true);
    requireElement(root, "same-day-start-time").setInputValue("13:30");
    requireElement(root, "same-day-end-time").setInputValue("14:00");
    requireElement(root, "options-form").submit();
    await flushMicrotasks();

    expect(requireElement(root, "save-feedback").getAttribute("data-status")).toBe("pass");
    const saved = await loadValidatedConfig(createChromeLocalStorageAdapter(storageLocal));
    expect(saved.sameDayScheduleEnabled).toBe(true);
    expect(controller.getCurrentConfig().sameDayScheduleEnabled).toBe(true);

    // External storage change back to false updates switch, hint, and dimming cleanly when not dirty
    const revertedConfig: ExtensionConfig = {
      ...saved,
      sameDayScheduleEnabled: false,
    };
    store.set(STORAGE_KEYS.config, revertedConfig);
    for (const listener of storageListeners) {
      listener({ [STORAGE_KEYS.config]: { newValue: revertedConfig } }, "local");
    }
    await flushMicrotasks();

    expect(switchEl.checked).toBe(false);
    expect(hintEl.getAttribute("data-schedule-active")).toBe("false");
    expect(sameDayWindowFields.getAttribute("data-schedule-active")).toBe("false");

    controller.dispose();
  });
});
