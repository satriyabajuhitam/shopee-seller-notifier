import { z } from "zod";
import {
  createChromeLocalStorageAdapter,
  type ChromeStorageLocalArea,
} from "../../adapters/chrome-storage.js";
import type {
  ChromeTabsApi,
  ChromeWindowsApi,
  TrackedTabInfo,
} from "../../adapters/chrome-tabs.js";
import { loadValidatedConfig, updateValidatedConfig } from "../../core/config.js";
import {
  DEFAULT_SELLER_REGION_ID,
  HealthStatusSchema,
  redactBotToken,
  SELLER_REGIONS,
  type ExtensionConfig,
  type HealthStatus,
  type SellerRegionId,
} from "../../core/contracts.js";

const RUNTIME_COMMANDS = {
  getHealthStatus: "ssn:get-health-status",
  testDesktopAudio: "ssn:test-desktop-audio",
  testTelegram: "ssn:test-telegram",
} as const;

const GetHealthStatusResponseSchema = z.object({
  ok: z.literal(true),
  healthStatus: HealthStatusSchema,
  evaluation: z
    .object({
      quickOpenOrdersUrl: z.string().url().optional(),
      warningMessage: z.string().nullable().optional(),
    })
    .optional(),
});

const TestDesktopAudioResponseSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
});

const TestTelegramResponseSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  result: z
    .object({
      outcome: z.string(),
      reason: z.string().optional(),
      diagnosticMessage: z.string().optional(),
      classification: z
        .object({
          diagnosticMessage: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
});

export interface PopupDomEvent {
  preventDefault(): void;
}

export interface PopupDomElement {
  id: string;
  className: string;
  textContent: string | null;
  hidden: boolean;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  addEventListener(type: string, listener: (event: PopupDomEvent) => void): void;
}

export interface PopupInputElement extends PopupDomElement {
  type: string;
  checked: boolean;
  disabled: boolean;
}

export interface PopupButtonElement extends PopupDomElement {
  type: string;
  disabled: boolean;
}

export interface PopupAnchorElement extends PopupDomElement {
  href: string;
  target: string;
  rel: string;
}

export interface PopupDocument {
  getElementById(elementId: string): PopupDomElement | null;
  createElement(tagName: "input"): PopupInputElement;
  createElement(tagName: "button"): PopupButtonElement;
  createElement(tagName: "a"): PopupAnchorElement;
  createElement(tagName: string): PopupDomElement;
  append(parent: PopupDomElement, ...nodes: Array<PopupDomElement | string>): void;
  replaceChildren(
    parent: PopupDomElement,
    ...nodes: Array<PopupDomElement | string>
  ): void;
}

export interface PopupRuntimeApi {
  sendMessage(message: unknown): Promise<unknown>;
  openOptionsPage?(): Promise<void>;
  getURL(path: string): string;
}

export interface PopupControllerDeps {
  document?: PopupDocument;
  root?: PopupDomElement;
  storageLocal?: ChromeStorageLocalArea;
  runtime?: PopupRuntimeApi;
  tabs?: Pick<ChromeTabsApi, "query" | "update" | "create">;
  windows?: Pick<ChromeWindowsApi, "update">;
  nowMs?: () => number;
}

export interface PopupControllerHandle {
  refreshHealthStatus(): Promise<void>;
  getCurrentConfig(): ExtensionConfig;
  getHealthMode(): "live" | "degraded";
}

type StatusTone = "ok" | "warn" | "error" | "muted" | "degraded";

function createDefaultPopupDocument(nativeDoc: Document): PopupDocument {
  const nativeNodes = new WeakMap<PopupDomElement, HTMLElement>();

  function register<T extends HTMLElement>(el: T): T {
    nativeNodes.set(el, el);
    return el;
  }

  function createEl(tagName: "input"): PopupInputElement;
  function createEl(tagName: "button"): PopupButtonElement;
  function createEl(tagName: "a"): PopupAnchorElement;
  function createEl(tagName: string): PopupDomElement;
  function createEl(tagName: string): PopupDomElement {
    if (tagName === "input") {
      return register(nativeDoc.createElement("input"));
    }
    if (tagName === "button") {
      return register(nativeDoc.createElement("button"));
    }
    if (tagName === "a") {
      return register(nativeDoc.createElement("a"));
    }
    return register(nativeDoc.createElement(tagName));
  }

  function resolveNativeChildren(
    nodes: Array<PopupDomElement | string>,
  ): Array<Node | string> {
    const resolved: Array<Node | string> = [];
    for (const node of nodes) {
      if (typeof node === "string") {
        resolved.push(node);
      } else {
        const nativeChild = nativeNodes.get(node);
        if (nativeChild) {
          resolved.push(nativeChild);
        }
      }
    }
    return resolved;
  }

  return {
    getElementById(elementId: string): PopupDomElement | null {
      const el = nativeDoc.getElementById(elementId);
      return el ? register(el) : null;
    },
    createElement: createEl,
    append(parent: PopupDomElement, ...nodes: Array<PopupDomElement | string>): void {
      const nativeParent = nativeNodes.get(parent);
      if (nativeParent) {
        nativeParent.append(...resolveNativeChildren(nodes));
      }
    },
    replaceChildren(
      parent: PopupDomElement,
      ...nodes: Array<PopupDomElement | string>
    ): void {
      const nativeParent = nativeNodes.get(parent);
      if (nativeParent) {
        nativeParent.replaceChildren(...resolveNativeChildren(nodes));
      }
    },
  };
}

function createDefaultRuntimeApi(): PopupRuntimeApi {
  return {
    sendMessage: (message) => chrome.runtime.sendMessage(message),
    openOptionsPage: () => chrome.runtime.openOptionsPage(),
    getURL: (path) => chrome.runtime.getURL(path),
  };
}

function createDefaultTabsApi(): Pick<ChromeTabsApi, "query" | "update" | "create"> {
  return {
    async query(queryInfo): Promise<TrackedTabInfo[]> {
      const results = await chrome.tabs.query(queryInfo);
      const mapped: TrackedTabInfo[] = [];
      for (const tab of results) {
        if (typeof tab.id === "number" && typeof tab.url === "string") {
          mapped.push({
            id: tab.id,
            url: tab.url,
            windowId: typeof tab.windowId === "number" ? tab.windowId : -1,
            active: Boolean(tab.active),
            autoDiscardable: tab.autoDiscardable,
            discarded: tab.discarded,
          });
        }
      }
      return mapped;
    },
    async update(tabId, updateProperties): Promise<TrackedTabInfo | undefined> {
      const updated = await chrome.tabs.update(tabId, updateProperties);
      if (!updated || typeof updated.id !== "number" || typeof updated.url !== "string") {
        return undefined;
      }
      return {
        id: updated.id,
        url: updated.url,
        windowId: typeof updated.windowId === "number" ? updated.windowId : -1,
        active: Boolean(updated.active),
        autoDiscardable: updated.autoDiscardable,
        discarded: updated.discarded,
      };
    },
    async create(createProperties): Promise<TrackedTabInfo | undefined> {
      const created = await chrome.tabs.create(createProperties);
      if (!created || typeof created.id !== "number" || typeof created.url !== "string") {
        return undefined;
      }
      return {
        id: created.id,
        url: created.url,
        windowId: typeof created.windowId === "number" ? created.windowId : -1,
        active: Boolean(created.active),
        autoDiscardable: created.autoDiscardable,
        discarded: created.discarded,
      };
    },
  };
}

function createDefaultWindowsApi(): Pick<ChromeWindowsApi, "update"> {
  return {
    async update(windowId, updateInfo) {
      const win = await chrome.windows.update(windowId, updateInfo);
      if (!win || typeof win.id !== "number") {
        return undefined;
      }
      return { id: win.id, focused: Boolean(win.focused) };
    },
  };
}

function resolvePrimaryRegion(config: ExtensionConfig): SellerRegionId {
  return config.enabledRegions[0] ?? DEFAULT_SELLER_REGION_ID;
}

function resolveOrdersTargetUrl(
  config: ExtensionConfig,
  evaluationUrl?: string,
): string {
  return evaluationUrl ?? SELLER_REGIONS[resolvePrimaryRegion(config)].ordersUrl;
}

function isMonitoredOrdersTabUrl(
  urlString: string,
  enabledRegions: readonly SellerRegionId[],
): boolean {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== "https:") {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    if (!enabledRegions.some((regionId) => regionId === hostname)) {
      return false;
    }
    const pathname = parsed.pathname.toLowerCase();
    if (pathname !== "/portal/sale/order" && pathname !== "/portal/sale/order/") {
      return false;
    }
    // Match tab-refresh-coordinator classification so completed/cancelled tabs are not treated as To-Ship targets.
    const typeParam = parsed.searchParams.get("type")?.toLowerCase();
    return !typeParam || typeParam === "toship" || typeParam === "all";
  } catch {
    return false;
  }
}

function formatCheckTimestamp(timestampMs: number | null): string {
  if (timestampMs === null) {
    return "Never";
  }
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) {
    return "Unknown";
  }
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function formatTelegramStatusText(
  status: HealthStatus,
  botToken: string,
): { text: string; tone: StatusTone } {
  const { telegram } = status;
  switch (telegram.status) {
    case "healthy": {
      const timeLabel =
        telegram.lastSuccessAtMs !== null
          ? ` (${formatCheckTimestamp(telegram.lastSuccessAtMs)})`
          : "";
      return { text: `Healthy${timeLabel}`, tone: "ok" };
    }
    case "retrying": {
      const detail = telegram.lastErrorMessage
        ? `: ${redactBotToken(telegram.lastErrorMessage, botToken)}`
        : "";
      return { text: `Retrying${detail}`, tone: "warn" };
    }
    case "error": {
      const detail = telegram.lastErrorMessage
        ? `: ${redactBotToken(telegram.lastErrorMessage, botToken)}`
        : "";
      return { text: `Error${detail}`, tone: "error" };
    }
    case "idle":
      return { text: "Idle", tone: "muted" };
    case "unconfigured":
      return { text: "Unconfigured", tone: "muted" };
  }
}

function formatSessionState(sessionState: HealthStatus["sessionState"]): {
  text: string;
  tone: StatusTone;
} {
  switch (sessionState) {
    case "authenticated":
      return { text: "Authenticated", tone: "ok" };
    case "expired":
      return { text: "Expired (Sign in required)", tone: "error" };
    case "unknown":
      return { text: "Unknown", tone: "muted" };
  }
}

function setStatusPill(
  el: PopupDomElement,
  text: string,
  tone: StatusTone,
): void {
  el.textContent = text;
  el.className = `health-value status-pill status-${tone}`;
}

function setInlineFeedback(
  el: PopupDomElement,
  status: "pass" | "fail" | null,
  message: string,
): void {
  if (status === null) {
    el.hidden = true;
    el.textContent = "";
    el.setAttribute("data-status", "");
    return;
  }
  el.hidden = false;
  el.setAttribute("data-status", status);
  el.textContent = message;
}

function buildHealthRow(
  doc: PopupDocument,
  label: string,
  valueId: string,
): { row: PopupDomElement; valueEl: PopupDomElement } {
  const row = doc.createElement("div");
  row.className = "health-row";

  const term = doc.createElement("span");
  term.className = "health-term";
  term.textContent = label;

  const valueEl = doc.createElement("span");
  valueEl.id = valueId;
  valueEl.className = "health-value";
  valueEl.textContent = "Loading...";

  doc.append(row, term, valueEl);
  return { row, valueEl };
}

function buildToggleRow(
  doc: PopupDocument,
  options: {
    inputId: string;
    label: string;
    hint: string;
    ariaLabel: string;
    master?: boolean;
  },
): { row: PopupDomElement; input: PopupInputElement } {
  const row = doc.createElement("label");
  row.className = options.master ? "toggle-row toggle-row--master" : "toggle-row";

  const labelGroup = doc.createElement("span");
  labelGroup.className = "toggle-label-group";

  const title = doc.createElement("span");
  title.className = "toggle-label";
  title.textContent = options.label;

  const hint = doc.createElement("span");
  hint.className = "toggle-hint";
  hint.textContent = options.hint;

  doc.append(labelGroup, title, hint);

  const input = doc.createElement("input");
  input.id = options.inputId;
  input.type = "checkbox";
  input.className = "switch-input";
  input.setAttribute("role", "switch");
  input.setAttribute("aria-label", options.ariaLabel);

  doc.append(row, labelGroup, input);
  return { row, input };
}

function extractTelegramFailureMessage(
  parsed: z.infer<typeof TestTelegramResponseSchema>,
  botToken: string,
): string {
  if (parsed.result?.reason === "missing-credentials") {
    return "Telegram Bot Token or Chat ID is missing or invalid in Options.";
  }
  const rawMessage =
    parsed.result?.diagnosticMessage ??
    parsed.result?.classification?.diagnosticMessage ??
    parsed.error ??
    "Telegram test delivery failed.";
  return redactBotToken(rawMessage, botToken);
}

export async function initPopupController(
  deps: PopupControllerDeps = {},
): Promise<PopupControllerHandle> {
  const doc = deps.document ?? createDefaultPopupDocument(document);
  const root = deps.root ?? doc.getElementById("app");
  if (!root) {
    throw new Error("Popup root element #app not found");
  }

  const storage = createChromeLocalStorageAdapter(deps.storageLocal);
  const runtime = deps.runtime ?? createDefaultRuntimeApi();
  const tabsApi = deps.tabs ?? createDefaultTabsApi();
  const windowsApi = deps.windows ?? createDefaultWindowsApi();
  const nowMs = deps.nowMs ?? (() => Date.now());

  let currentConfig = await loadValidatedConfig(storage, { nowMs });
  let healthMode: "live" | "degraded" = "live";
  let lastHealthStatus: HealthStatus | null = null;
  let currentOrdersUrl = resolveOrdersTargetUrl(currentConfig);

  const header = doc.createElement("header");
  header.className = "popup-header";

  const titleGroup = doc.createElement("div");
  titleGroup.className = "popup-title-group";

  const title = doc.createElement("h1");
  title.className = "popup-title";
  title.textContent = "Shopee Seller Notifier";

  const primaryRegion = SELLER_REGIONS[resolvePrimaryRegion(currentConfig)];
  const subtitle = doc.createElement("p");
  subtitle.id = "popup-region-label";
  subtitle.className = "popup-subtitle";
  subtitle.textContent = `${primaryRegion.label} (${primaryRegion.id})`;

  doc.append(titleGroup, title, subtitle);

  const optionsLink = doc.createElement("a");
  optionsLink.id = "options-link";
  optionsLink.className = "options-link";
  optionsLink.href = "../options/options.html";
  optionsLink.textContent = "Options";

  doc.append(header, titleGroup, optionsLink);

  const togglesCard = doc.createElement("section");
  togglesCard.className = "card";
  togglesCard.setAttribute("aria-label", "Monitoring Controls");

  const togglesHeading = doc.createElement("h2");
  togglesHeading.className = "section-heading";
  togglesHeading.textContent = "Quick Controls";

  const toggleList = doc.createElement("div");
  toggleList.className = "toggle-list";

  const masterToggle = buildToggleRow(doc, {
    inputId: "toggle-monitoring",
    label: "Master On/Off",
    hint: "Pause or resume all monitoring and alerts",
    ariaLabel: "Master Monitoring On/Off",
    master: true,
  });
  const instantOrderToggle = buildToggleRow(doc, {
    inputId: "toggle-instant-order",
    label: "Instant Order",
    hint: "Alert on new Shopee Instant orders",
    ariaLabel: "Instant Order Alerts",
  });
  const incomingChatToggle = buildToggleRow(doc, {
    inputId: "toggle-incoming-chat",
    label: "Incoming Chat",
    hint: "Alert on new unread buyer messages",
    ariaLabel: "Incoming Chat Alerts",
  });

  masterToggle.input.checked = currentConfig.monitoringEnabled;
  instantOrderToggle.input.checked = currentConfig.instantOrderEnabled;
  incomingChatToggle.input.checked = currentConfig.incomingChatEnabled;

  const toggleFeedback = doc.createElement("div");
  toggleFeedback.id = "toggle-feedback";
  toggleFeedback.className = "inline-feedback";
  toggleFeedback.hidden = true;

  doc.append(
    toggleList,
    masterToggle.row,
    instantOrderToggle.row,
    incomingChatToggle.row,
  );
  doc.append(togglesCard, togglesHeading, toggleList, toggleFeedback);

  const healthSection = doc.createElement("section");
  healthSection.id = "health-status-section";
  healthSection.className = "card";
  healthSection.setAttribute("aria-label", "Health Status");
  healthSection.setAttribute("data-health-mode", "live");

  const healthHeading = doc.createElement("h2");
  healthHeading.className = "section-heading";
  healthHeading.textContent = "Health Status";

  const degradedBanner = doc.createElement("div");
  degradedBanner.id = "health-degraded-banner";
  degradedBanner.className = "degraded-banner";
  degradedBanner.setAttribute("role", "status");
  degradedBanner.hidden = true;
  degradedBanner.textContent =
    "Degraded Health Status: Service Worker unavailable. Quick toggles and order link remain active.";

  const healthGrid = doc.createElement("div");
  healthGrid.className = "health-grid";

  const ordersRow = buildHealthRow(doc, "Orders Monitored Tab", "status-orders-tab");
  const webchatRow = buildHealthRow(doc, "Webchat Monitored Tab", "status-webchat-tab");
  const sessionRow = buildHealthRow(doc, "Login Session", "status-session-state");
  const lastCheckRow = buildHealthRow(doc, "Last Check", "status-last-check");
  const telegramRow = buildHealthRow(doc, "Last Telegram Status", "status-telegram");

  doc.append(
    healthGrid,
    ordersRow.row,
    webchatRow.row,
    sessionRow.row,
    lastCheckRow.row,
    telegramRow.row,
  );
  doc.append(healthSection, healthHeading, degradedBanner, healthGrid);

  const actionsCard = doc.createElement("section");
  actionsCard.className = "card";
  actionsCard.setAttribute("aria-label", "Quick Actions");

  const actionsHeading = doc.createElement("h2");
  actionsHeading.className = "section-heading";
  actionsHeading.textContent = "Quick Actions & Tests";

  const actionsStack = doc.createElement("div");
  actionsStack.className = "actions-stack";

  const openOrdersBtn = doc.createElement("a");
  openOrdersBtn.id = "open-orders-btn";
  openOrdersBtn.className = "btn btn-primary";
  openOrdersBtn.href = currentOrdersUrl;
  openOrdersBtn.target = "_blank";
  openOrdersBtn.rel = "noopener noreferrer";
  openOrdersBtn.textContent = "Buka Daftar Pesanan";

  const testButtonsRow = doc.createElement("div");
  testButtonsRow.className = "test-buttons-row";

  const testDesktopAudioBtn = doc.createElement("button");
  testDesktopAudioBtn.id = "test-desktop-audio-btn";
  testDesktopAudioBtn.type = "button";
  testDesktopAudioBtn.className = "btn btn-secondary";
  testDesktopAudioBtn.textContent = "Test Desktop & Audio";

  const testTelegramBtn = doc.createElement("button");
  testTelegramBtn.id = "test-telegram-btn";
  testTelegramBtn.type = "button";
  testTelegramBtn.className = "btn btn-secondary";
  testTelegramBtn.textContent = "Test Telegram";

  doc.append(testButtonsRow, testDesktopAudioBtn, testTelegramBtn);

  const testDesktopAudioFeedback = doc.createElement("div");
  testDesktopAudioFeedback.id = "test-desktop-audio-feedback";
  testDesktopAudioFeedback.className = "inline-feedback";
  testDesktopAudioFeedback.setAttribute("role", "status");
  testDesktopAudioFeedback.hidden = true;

  const testTelegramFeedback = doc.createElement("div");
  testTelegramFeedback.id = "test-telegram-feedback";
  testTelegramFeedback.className = "inline-feedback";
  testTelegramFeedback.setAttribute("role", "status");
  testTelegramFeedback.hidden = true;

  doc.append(
    actionsStack,
    openOrdersBtn,
    testButtonsRow,
    testDesktopAudioFeedback,
    testTelegramFeedback,
  );
  doc.append(actionsCard, actionsHeading, actionsStack);

  doc.replaceChildren(root, header, togglesCard, healthSection, actionsCard);

  function renderDegradedHealth(): void {
    healthMode = "degraded";
    healthSection.setAttribute("data-health-mode", "degraded");
    degradedBanner.hidden = false;
    setStatusPill(ordersRow.valueEl, "Unavailable", "degraded");
    setStatusPill(webchatRow.valueEl, "Unavailable", "degraded");
    setStatusPill(sessionRow.valueEl, "Unavailable", "degraded");
    lastCheckRow.valueEl.className = "health-value";
    lastCheckRow.valueEl.textContent = "Unavailable";
    setStatusPill(telegramRow.valueEl, "Unavailable", "degraded");
  }

  function renderLiveHealth(status: HealthStatus): void {
    healthMode = "live";
    lastHealthStatus = status;
    healthSection.setAttribute("data-health-mode", "live");
    degradedBanner.hidden = true;

    setStatusPill(
      ordersRow.valueEl,
      status.ordersTabOpen ? "Open" : "Missing",
      status.ordersTabOpen ? "ok" : "warn",
    );
    setStatusPill(
      webchatRow.valueEl,
      status.webchatTabOpen ? "Open" : "Missing",
      status.webchatTabOpen ? "ok" : "muted",
    );

    const sessionFormatted = formatSessionState(status.sessionState);
    setStatusPill(sessionRow.valueEl, sessionFormatted.text, sessionFormatted.tone);

    lastCheckRow.valueEl.className = "health-value";
    const timestampLabel = formatCheckTimestamp(status.lastCheckAtMs);
    lastCheckRow.valueEl.textContent = status.lastRefreshDeferredByIdleGuard
      ? `${timestampLabel} (Idle Guard)`
      : timestampLabel;

    const telegramFormatted = formatTelegramStatusText(
      status,
      currentConfig.telegramBotToken,
    );
    setStatusPill(
      telegramRow.valueEl,
      telegramFormatted.text,
      telegramFormatted.tone,
    );
  }

  let healthRequestSeq = 0;

  async function refreshHealthStatus(): Promise<void> {
    healthRequestSeq += 1;
    const requestSeq = healthRequestSeq;
    try {
      const response = await runtime.sendMessage({
        type: RUNTIME_COMMANDS.getHealthStatus,
      });
      if (requestSeq !== healthRequestSeq) {
        return;
      }
      const parsed = GetHealthStatusResponseSchema.safeParse(response);
      if (!parsed.success) {
        renderDegradedHealth();
        return;
      }
      currentOrdersUrl = resolveOrdersTargetUrl(
        currentConfig,
        parsed.data.evaluation?.quickOpenOrdersUrl,
      );
      openOrdersBtn.href = currentOrdersUrl;
      renderLiveHealth(parsed.data.healthStatus);
    } catch {
      if (requestSeq !== healthRequestSeq) {
        return;
      }
      renderDegradedHealth();
    }
  }

  let configMutationChain: Promise<void> = Promise.resolve();

  function enqueueConfigMutation(task: () => Promise<void>): void {
    configMutationChain = configMutationChain.then(task, task);
  }

  function bindConfigToggle(
    input: PopupInputElement,
    field: "monitoringEnabled" | "instantOrderEnabled" | "incomingChatEnabled",
  ): void {
    input.addEventListener("change", () => {
      const nextValue = input.checked;
      enqueueConfigMutation(async () => {
        const previousValue = currentConfig[field];
        try {
          const result = await updateValidatedConfig(
            storage,
            { [field]: nextValue },
            { nowMs },
          );
          if (!result.ok) {
            input.checked = previousValue;
            setInlineFeedback(
              toggleFeedback,
              "fail",
              "Unable to save toggle setting.",
            );
            return;
          }
          currentConfig = result.config;
          setInlineFeedback(toggleFeedback, null, "");
          if (field === "monitoringEnabled" && lastHealthStatus && healthMode === "live") {
            renderLiveHealth({
              ...lastHealthStatus,
              monitoringEnabled: result.config.monitoringEnabled,
            });
          }
        } catch {
          input.checked = previousValue;
          setInlineFeedback(
            toggleFeedback,
            "fail",
            "Unable to save toggle setting.",
          );
        }
      });
    });
  }

  bindConfigToggle(masterToggle.input, "monitoringEnabled");
  bindConfigToggle(instantOrderToggle.input, "instantOrderEnabled");
  bindConfigToggle(incomingChatToggle.input, "incomingChatEnabled");

  openOrdersBtn.addEventListener("click", (event) => {
    event.preventDefault();
    void (async () => {
      try {
        const patterns = currentConfig.enabledRegions.map(
          (regionId) => SELLER_REGIONS[regionId].originPattern,
        );
        const existingTabs = await tabsApi.query({ url: patterns });
        const ordersTab =
          existingTabs.find(
            (tab) =>
              isMonitoredOrdersTabUrl(tab.url, currentConfig.enabledRegions) && tab.active,
          ) ??
          existingTabs.find((tab) =>
            isMonitoredOrdersTabUrl(tab.url, currentConfig.enabledRegions),
          );
        if (ordersTab) {
          if (ordersTab.windowId >= 0) {
            try {
              await windowsApi.update?.(ordersTab.windowId, { focused: true });
            } catch {
              // Window focus is best-effort; still try activating the tab before falling back.
            }
          }
          const updated = await tabsApi.update(ordersTab.id, { active: true });
          if (updated) {
            return;
          }
        }
      } catch {
        // Fall through to opening a fresh Orders tab when tab querying or activation fails.
      }
      try {
        await tabsApi.create?.({ url: currentOrdersUrl, active: true });
      } catch {
        // Suppress unhandled rejection when tab creation fails in a closing popup.
      }
    })();
  });

  optionsLink.addEventListener("click", (event) => {
    event.preventDefault();
    void (async () => {
      if (runtime.openOptionsPage) {
        try {
          await runtime.openOptionsPage();
          return;
        } catch {
          // Fall back to opening the options page URL in a new tab if openOptionsPage rejects.
        }
      }
      try {
        await tabsApi.create?.({
          url: runtime.getURL("src/ui/options/options.html"),
          active: true,
        });
      } catch {
        // Suppress unhandled rejection when tab creation fails.
      }
    })();
  });

  let isTestingDesktopAudio = false;

  testDesktopAudioBtn.addEventListener("click", () => {
    if (isTestingDesktopAudio) {
      return;
    }
    isTestingDesktopAudio = true;
    testDesktopAudioBtn.disabled = true;
    setInlineFeedback(testDesktopAudioFeedback, null, "");
    void (async () => {
      try {
        const response = await runtime.sendMessage({
          type: RUNTIME_COMMANDS.testDesktopAudio,
          regionId: resolvePrimaryRegion(currentConfig),
        });
        const parsed = TestDesktopAudioResponseSchema.safeParse(response);
        if (parsed.success && parsed.data.ok) {
          setInlineFeedback(
            testDesktopAudioFeedback,
            "pass",
            "Desktop notification & audio cue triggered.",
          );
        } else {
          const errorDetail =
            parsed.success && parsed.data.error
              ? parsed.data.error
              : "Desktop notification or audio test failed.";
          setInlineFeedback(
            testDesktopAudioFeedback,
            "fail",
            redactBotToken(errorDetail, currentConfig.telegramBotToken),
          );
        }
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        setInlineFeedback(
          testDesktopAudioFeedback,
          "fail",
          redactBotToken(detail, currentConfig.telegramBotToken),
        );
      } finally {
        isTestingDesktopAudio = false;
        testDesktopAudioBtn.disabled = false;
      }
    })();
  });

  let isTestingTelegram = false;

  testTelegramBtn.addEventListener("click", () => {
    if (isTestingTelegram) {
      return;
    }
    isTestingTelegram = true;
    testTelegramBtn.disabled = true;
    setInlineFeedback(testTelegramFeedback, null, "");
    void (async () => {
      try {
        const response = await runtime.sendMessage({
          type: RUNTIME_COMMANDS.testTelegram,
        });
        const parsed = TestTelegramResponseSchema.safeParse(response);
        if (parsed.success && parsed.data.ok) {
          setInlineFeedback(
            testTelegramFeedback,
            "pass",
            "Test Telegram message sent.",
          );
        } else if (parsed.success) {
          setInlineFeedback(
            testTelegramFeedback,
            "fail",
            extractTelegramFailureMessage(parsed.data, currentConfig.telegramBotToken),
          );
        } else {
          setInlineFeedback(
            testTelegramFeedback,
            "fail",
            "Unexpected response while testing Telegram delivery.",
          );
        }
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        setInlineFeedback(
          testTelegramFeedback,
          "fail",
          redactBotToken(detail, currentConfig.telegramBotToken),
        );
      } finally {
        isTestingTelegram = false;
        testTelegramBtn.disabled = false;
      }
    })();
  });

  await refreshHealthStatus();

  return {
    refreshHealthStatus,
    getCurrentConfig: () => ({
      ...currentConfig,
      enabledRegions: [...currentConfig.enabledRegions],
    }),
    getHealthMode: () => healthMode,
  };
}

if (
  typeof document !== "undefined" &&
  typeof chrome !== "undefined" &&
  typeof chrome.storage?.local !== "undefined" &&
  typeof chrome.runtime?.sendMessage === "function"
) {
  const bootPopup = () => {
    void initPopupController();
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootPopup, { once: true });
  } else {
    bootPopup();
  }
}
