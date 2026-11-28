import { z } from "zod";
import {
  createChromeLocalStorageAdapter,
  type ChromeStorageLocalArea,
} from "../../adapters/chrome-storage.js";
import {
  createDefaultChromeTabsApi,
  createDefaultChromeWindowsApi,
  type ChromeTabsApi,
  type ChromeWindowsApi,
} from "../../adapters/chrome-tabs.js";
import { loadValidatedConfig, updateValidatedConfig } from "../../core/config.js";
import {
  classifySellerCenterTabUrl,
  createDefaultWhatsAppHealth,
  DEFAULT_SELLER_REGION_ID,
  HealthStatusSchema,
  redactBotToken,
  redactWhatsAppSecrets,
  SELLER_REGIONS,
  TestTelegramResponseSchema,
  TestWhatsAppResponseSchema,
  type ExtensionConfig,
  type HealthStatus,
  type SellerRegionId,
  type TierScheduleStatus,
} from "../../core/contracts.js";
import { evaluateMonitoringSchedule } from "../../core/monitoring-schedule.js";
import { createDefaultDomDocument } from "../shared/dom-helpers.js";

const RUNTIME_COMMANDS = {
  getHealthStatus: "ssn:get-health-status",
  testDesktopAudio: "ssn:test-desktop-audio",
  testTelegram: "ssn:test-telegram",
  testWhatsapp: "ssn:test-whatsapp",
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

function createDefaultRuntimeApi(): PopupRuntimeApi {
  return {
    sendMessage: (message) => chrome.runtime.sendMessage(message),
    openOptionsPage: () => chrome.runtime.openOptionsPage(),
    getURL: (path) => chrome.runtime.getURL(path),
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
  return classifySellerCenterTabUrl(urlString, enabledRegions)?.kind === "orders";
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

interface ChannelDeliveryHealthView {
  status: "unconfigured" | "idle" | "healthy" | "retrying" | "error";
  lastSuccessAtMs: number | null;
  lastErrorMessage: string | null;
}

function redactAllSecrets(raw: string, config: ExtensionConfig): string {
  return redactWhatsAppSecrets(redactBotToken(raw, config.telegramBotToken), {
    username: config.whatsappUsername,
    password: config.whatsappPassword,
  });
}

function formatChannelDeliveryStatus(
  channel: ChannelDeliveryHealthView,
  redact: (raw: string) => string,
): { text: string; tone: StatusTone } {
  switch (channel.status) {
    case "healthy": {
      const timeLabel =
        channel.lastSuccessAtMs !== null
          ? ` (${formatCheckTimestamp(channel.lastSuccessAtMs)})`
          : "";
      return { text: `Healthy${timeLabel}`, tone: "ok" };
    }
    case "retrying": {
      const detail = channel.lastErrorMessage
        ? `: ${redact(channel.lastErrorMessage)}`
        : "";
      return { text: `Retrying${detail}`, tone: "warn" };
    }
    case "error": {
      const detail = channel.lastErrorMessage
        ? `: ${redact(channel.lastErrorMessage)}`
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

function formatTierScheduleStatus(tier: TierScheduleStatus): {
  text: string;
  tone: StatusTone;
} {
  switch (tier.mode) {
    case "disabled":
      return { text: "Nonaktif", tone: "muted" };
    case "always-on":
      return { text: "Aktif (24/7)", tone: "ok" };
    case "in-window":
      return { text: `Aktif (${tier.startTime}–${tier.endTime})`, tone: "ok" };
    case "outside-window":
      return {
        text: `Di luar jadwal (${tier.startTime}–${tier.endTime})`,
        tone: "muted",
      };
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

function extractDeliveryTestFailureMessage(
  parsed:
    | z.infer<typeof TestTelegramResponseSchema>
    | z.infer<typeof TestWhatsAppResponseSchema>,
  options: {
    missingCredentialsMessage: string;
    fallbackMessage: string;
    redact: (raw: string) => string;
  },
): string {
  if (parsed.result?.reason === "missing-credentials") {
    return options.missingCredentialsMessage;
  }
  const rawMessage =
    parsed.result?.diagnosticMessage ??
    parsed.result?.classification?.diagnosticMessage ??
    parsed.error ??
    options.fallbackMessage;
  return options.redact(rawMessage);
}

export async function initPopupController(
  deps: PopupControllerDeps = {},
): Promise<PopupControllerHandle> {
  const doc = deps.document ?? createDefaultDomDocument(document);
  const root = deps.root ?? doc.getElementById("app");
  if (!root) {
    throw new Error("Popup root element #app not found");
  }

  const storage = createChromeLocalStorageAdapter(deps.storageLocal);
  const runtime = deps.runtime ?? createDefaultRuntimeApi();
  const tabsApi = deps.tabs ?? createDefaultChromeTabsApi();
  const windowsApi = deps.windows ?? createDefaultChromeWindowsApi();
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
  const sameDayOrderToggle = buildToggleRow(doc, {
    inputId: "toggle-same-day-order",
    label: "Same Day Order",
    hint: "Alert on Same Day orders during Same Day Window",
    ariaLabel: "Same Day Order Alerts",
  });

  masterToggle.input.checked = currentConfig.monitoringEnabled;
  instantOrderToggle.input.checked = currentConfig.instantOrderEnabled;
  sameDayOrderToggle.input.checked = currentConfig.sameDayEnabled;

  const toggleFeedback = doc.createElement("div");
  toggleFeedback.id = "toggle-feedback";
  toggleFeedback.className = "inline-feedback";
  toggleFeedback.hidden = true;

  doc.append(
    toggleList,
    masterToggle.row,
    instantOrderToggle.row,
    sameDayOrderToggle.row,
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
  const sessionRow = buildHealthRow(doc, "Login Session", "status-session-state");
  const instantScheduleRow = buildHealthRow(
    doc,
    "Instant Order Schedule",
    "status-instant-schedule",
  );
  const sameDayScheduleRow = buildHealthRow(
    doc,
    "Same Day Order Schedule",
    "status-same-day-schedule",
  );
  const lastCheckRow = buildHealthRow(doc, "Last Check", "status-last-check");
  const telegramRow = buildHealthRow(doc, "Last Telegram Status", "status-telegram");
  const whatsappRow = buildHealthRow(doc, "Last WhatsApp Status", "status-whatsapp");

  doc.append(
    healthGrid,
    ordersRow.row,
    sessionRow.row,
    instantScheduleRow.row,
    sameDayScheduleRow.row,
    lastCheckRow.row,
    telegramRow.row,
    whatsappRow.row,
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

  const testWhatsappBtn = doc.createElement("button");
  testWhatsappBtn.id = "test-whatsapp-btn";
  testWhatsappBtn.type = "button";
  testWhatsappBtn.className = "btn btn-secondary";
  testWhatsappBtn.textContent = "Test WhatsApp";

  doc.append(testButtonsRow, testDesktopAudioBtn, testTelegramBtn, testWhatsappBtn);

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

  const testWhatsappFeedback = doc.createElement("div");
  testWhatsappFeedback.id = "test-whatsapp-feedback";
  testWhatsappFeedback.className = "inline-feedback";
  testWhatsappFeedback.setAttribute("role", "status");
  testWhatsappFeedback.hidden = true;

  doc.append(
    actionsStack,
    openOrdersBtn,
    testButtonsRow,
    testDesktopAudioFeedback,
    testTelegramFeedback,
    testWhatsappFeedback,
  );
  doc.append(actionsCard, actionsHeading, actionsStack);

  doc.replaceChildren(root, header, togglesCard, healthSection, actionsCard);

  function renderDegradedHealth(): void {
    healthMode = "degraded";
    healthSection.setAttribute("data-health-mode", "degraded");
    degradedBanner.hidden = false;
    setStatusPill(ordersRow.valueEl, "Unavailable", "degraded");
    setStatusPill(sessionRow.valueEl, "Unavailable", "degraded");
    setStatusPill(instantScheduleRow.valueEl, "Unavailable", "degraded");
    instantScheduleRow.valueEl.setAttribute("data-schedule-mode", "degraded");
    setStatusPill(sameDayScheduleRow.valueEl, "Unavailable", "degraded");
    sameDayScheduleRow.valueEl.setAttribute("data-schedule-mode", "degraded");
    lastCheckRow.valueEl.className = "health-value";
    lastCheckRow.valueEl.textContent = "Unavailable";
    setStatusPill(telegramRow.valueEl, "Unavailable", "degraded");
    setStatusPill(whatsappRow.valueEl, "Unavailable", "degraded");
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

    const sessionFormatted = formatSessionState(status.sessionState);
    setStatusPill(sessionRow.valueEl, sessionFormatted.text, sessionFormatted.tone);

    const instantFormatted = formatTierScheduleStatus(status.tierSchedules.instant);
    setStatusPill(
      instantScheduleRow.valueEl,
      instantFormatted.text,
      instantFormatted.tone,
    );
    instantScheduleRow.valueEl.setAttribute(
      "data-schedule-mode",
      status.tierSchedules.instant.mode,
    );

    const sameDayFormatted = formatTierScheduleStatus(status.tierSchedules.sameDay);
    setStatusPill(
      sameDayScheduleRow.valueEl,
      sameDayFormatted.text,
      sameDayFormatted.tone,
    );
    sameDayScheduleRow.valueEl.setAttribute(
      "data-schedule-mode",
      status.tierSchedules.sameDay.mode,
    );

    lastCheckRow.valueEl.className = "health-value";
    const timestampLabel = formatCheckTimestamp(status.lastCheckAtMs);
    lastCheckRow.valueEl.textContent = status.lastRefreshDeferredByIdleGuard
      ? `${timestampLabel} (Idle Guard)`
      : timestampLabel;

    const telegramFormatted = formatChannelDeliveryStatus(status.telegram, (raw) =>
      redactBotToken(raw, currentConfig.telegramBotToken),
    );
    setStatusPill(
      telegramRow.valueEl,
      telegramFormatted.text,
      telegramFormatted.tone,
    );

    const whatsappFormatted = formatChannelDeliveryStatus(
      status.whatsapp ?? createDefaultWhatsAppHealth(),
      (raw) => redactAllSecrets(raw, currentConfig),
    );
    setStatusPill(
      whatsappRow.valueEl,
      whatsappFormatted.text,
      whatsappFormatted.tone,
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
    field: "monitoringEnabled" | "instantOrderEnabled" | "sameDayEnabled",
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
          if (lastHealthStatus && healthMode === "live") {
            const scheduleEvaluation = evaluateMonitoringSchedule(
              result.config,
              nowMs(),
            );
            renderLiveHealth({
              ...lastHealthStatus,
              monitoringEnabled: result.config.monitoringEnabled,
              tierSchedules: {
                instant: scheduleEvaluation.instant,
                sameDay: scheduleEvaluation.sameDay,
              },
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
  bindConfigToggle(sameDayOrderToggle.input, "sameDayEnabled");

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

  function bindDeliveryTestButton(options: {
    button: PopupButtonElement;
    feedbackEl: PopupDomElement;
    messageType: string;
    schema: typeof TestTelegramResponseSchema | typeof TestWhatsAppResponseSchema;
    successMessage: string;
    missingCredentialsMessage: string;
    fallbackMessage: string;
    unexpectedResponseMessage: string;
    redact: (raw: string) => string;
  }): void {
    let inFlight = false;

    options.button.addEventListener("click", () => {
      if (inFlight) {
        return;
      }
      inFlight = true;
      options.button.disabled = true;
      setInlineFeedback(options.feedbackEl, null, "");
      void (async () => {
        try {
          const response = await runtime.sendMessage({
            type: options.messageType,
          });
          const parsed = options.schema.safeParse(response);
          if (parsed.success && parsed.data.ok) {
            setInlineFeedback(
              options.feedbackEl,
              "pass",
              options.successMessage,
            );
          } else if (parsed.success) {
            setInlineFeedback(
              options.feedbackEl,
              "fail",
              extractDeliveryTestFailureMessage(parsed.data, {
                missingCredentialsMessage: options.missingCredentialsMessage,
                fallbackMessage: options.fallbackMessage,
                redact: options.redact,
              }),
            );
          } else {
            setInlineFeedback(
              options.feedbackEl,
              "fail",
              options.unexpectedResponseMessage,
            );
          }
          await refreshHealthStatus();
        } catch (error: unknown) {
          const detail = error instanceof Error ? error.message : String(error);
          setInlineFeedback(
            options.feedbackEl,
            "fail",
            options.redact(detail),
          );
        } finally {
          inFlight = false;
          options.button.disabled = false;
        }
      })();
    });
  }

  bindDeliveryTestButton({
    button: testTelegramBtn,
    feedbackEl: testTelegramFeedback,
    messageType: RUNTIME_COMMANDS.testTelegram,
    schema: TestTelegramResponseSchema,
    successMessage: "Test Telegram message sent.",
    missingCredentialsMessage:
      "Telegram Bot Token or Chat ID is missing or invalid in Options.",
    fallbackMessage: "Telegram test delivery failed.",
    unexpectedResponseMessage:
      "Unexpected response while testing Telegram delivery.",
    redact: (raw) => redactBotToken(raw, currentConfig.telegramBotToken),
  });

  bindDeliveryTestButton({
    button: testWhatsappBtn,
    feedbackEl: testWhatsappFeedback,
    messageType: RUNTIME_COMMANDS.testWhatsapp,
    schema: TestWhatsAppResponseSchema,
    successMessage: "Test WhatsApp message sent.",
    missingCredentialsMessage:
      "WhatsApp Gateway URL or target Group JID/phone is missing or invalid in Options.",
    fallbackMessage: "WhatsApp test delivery failed.",
    unexpectedResponseMessage:
      "Unexpected response while testing WhatsApp delivery.",
    redact: (raw) => redactAllSecrets(raw, currentConfig),
  });

  await refreshHealthStatus();

  return {
    refreshHealthStatus,
    getCurrentConfig: () => ({
      ...currentConfig,
      enabledRegions: [...currentConfig.enabledRegions],
      instantScheduleDays: [...currentConfig.instantScheduleDays],
      sameDayScheduleDays: [...currentConfig.sameDayScheduleDays],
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
