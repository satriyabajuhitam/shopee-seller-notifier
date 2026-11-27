import { z } from "zod";
import {
  createSellerRegionPermissionsAdapter,
  type ChromePermissionsApi,
  type ChromeScriptingApi,
} from "../../adapters/chrome-permissions.js";
import {
  createChromeLocalStorageAdapter,
  type ChromeStorageLocalArea,
  type LocalStorageAdapter,
} from "../../adapters/chrome-storage.js";
import {
  loadValidatedConfig,
  updateValidatedConfig,
  validateConfigUpdate,
  type ConfigValidationErrors,
} from "../../core/config.js";
import {
  CONFIG_BOUNDS,
  DEFAULT_SELLER_REGION_ID,
  DIAGNOSTIC_LOG_MAX_ENTRIES,
  DiagnosticLogEntrySchema,
  ExtensionConfigShape,
  OPTIONAL_SELLER_REGION_IDS,
  SELLER_REGIONS,
  STORAGE_KEYS,
  TELEGRAM_BOT_TOKEN_REGEX,
  TELEGRAM_CHAT_ID_REGEX,
  type DiagnosticLogEntry,
  type ExtensionConfig,
  type SellerRegionId,
} from "../../core/contracts.js";
import { redactTelegramSecrets } from "../../core/telegram-client.js";

const RUNTIME_COMMANDS = {
  previewAudio: "ssn:preview-audio",
  testTelegram: "ssn:test-telegram",
  reconcilePermissions: "ssn:reconcile-permissions",
} as const;

const PreviewAudioResponseSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  result: z
    .object({
      ok: z.boolean(),
      played: z.boolean().optional(),
      skippedReason: z.enum(["disabled", "muted"]).optional(),
      error: z.string().optional(),
    })
    .optional(),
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

const LABELED_PII_PATTERN =
  /\b(?:telp|telepon|no\.?\s*hp|hp|phone|whatsapp|alamat|address)\s*[:=]\s*[^|\n;]+/gi;
const LABELED_BUYER_PATTERN =
  /\b(?:buyer(?:[\s_-]*name)?|pembeli|nama(?:[\s_-]*pembeli)?|customer|recipient|penerima)\s*[:=]\s*[^|\n;]+/gi;
const EMAIL_PII_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const LOCAL_ID_PHONE_PATTERN = /(?:\+?62|0)[\s-]?8\d{2}[\s-]?\d{3,4}[\s-]?\d{3,6}/g;
const INTL_PHONE_PATTERN = /\+\d{1,3}[\s.-]?(?:\(\d{1,4}\)[\s.-]?)?\d[\d\s().-]{5,14}\d/g;
const ADDRESS_PII_PATTERN =
  /\b(?:Jl\.?|Jalan|Gg\.?|Gang|Komp\.?|Komplek|Perum\.?|Perumahan|Kav\.?|Blok|Apartemen|RT\s*\d+\s*\/?\s*RW\s*\d+|Kec\.?|Kecamatan|Kel\.?|Kelurahan|Kode\s*Pos)\b[^\n;|]*/gi;
const ENGLISH_STREET_PATTERN =
  /\b\d{1,5}\s+[A-Za-z0-9.\s]+?\b(?:street|st\.?|avenue|ave\.?|road|rd\.?|boulevard|blvd\.?|drive|dr\.?|lane|ln\.?)\b[^\n;|]*/gi;

export interface OptionsDomEvent {
  preventDefault(): void;
}

export interface OptionsDomElement {
  id: string;
  className: string;
  textContent: string | null;
  hidden: boolean;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  addEventListener(type: string, listener: (event: OptionsDomEvent) => void): void;
}

export interface OptionsInputElement extends OptionsDomElement {
  type: string;
  value: string;
  checked: boolean;
  disabled: boolean;
  name: string;
  min: string;
  max: string;
  step: string;
  placeholder: string;
}

export interface OptionsButtonElement extends OptionsDomElement {
  type: string;
  disabled: boolean;
}

export interface OptionsFormElement extends OptionsDomElement {
  noValidate: boolean;
}

export interface OptionsLabelElement extends OptionsDomElement {
  htmlFor: string;
}

export interface OptionsDocument {
  getElementById(elementId: string): OptionsDomElement | null;
  createElement(tagName: "input"): OptionsInputElement;
  createElement(tagName: "button"): OptionsButtonElement;
  createElement(tagName: "form"): OptionsFormElement;
  createElement(tagName: "label"): OptionsLabelElement;
  createElement(tagName: string): OptionsDomElement;
  append(parent: OptionsDomElement, ...nodes: Array<OptionsDomElement | string>): void;
  replaceChildren(
    parent: OptionsDomElement,
    ...nodes: Array<OptionsDomElement | string>
  ): void;
}

export interface OptionsRuntimeApi {
  sendMessage(message: unknown): Promise<unknown>;
}

export interface OptionsStorageChangedArea {
  addListener(
    listener: (
      changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
      areaName: string,
    ) => void,
  ): void;
  removeListener?(
    listener: (
      changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
      areaName: string,
    ) => void,
  ): void;
}

export interface OptionsControllerDeps {
  document?: OptionsDocument;
  root?: OptionsDomElement;
  storageLocal?: ChromeStorageLocalArea;
  storageOnChanged?: OptionsStorageChangedArea;
  permissions?: ChromePermissionsApi;
  scripting?: ChromeScriptingApi;
  runtime?: OptionsRuntimeApi;
  nowMs?: () => number;
}

export interface OptionsControllerHandle {
  getCurrentConfig(): ExtensionConfig;
  getRenderedDiagnosticEntries(): DiagnosticLogEntry[];
  refreshDiagnosticLog(): Promise<void>;
  dispose(): void;
}

function createDefaultOptionsDocument(nativeDoc: Document): OptionsDocument {
  const nativeNodes = new WeakMap<OptionsDomElement, HTMLElement>();

  function register<T extends HTMLElement>(el: T): T {
    nativeNodes.set(el, el);
    return el;
  }

  function createEl(tagName: "input"): OptionsInputElement;
  function createEl(tagName: "button"): OptionsButtonElement;
  function createEl(tagName: "form"): OptionsFormElement;
  function createEl(tagName: "label"): OptionsLabelElement;
  function createEl(tagName: string): OptionsDomElement;
  function createEl(tagName: string): OptionsDomElement {
    if (tagName === "input") {
      return register(nativeDoc.createElement("input"));
    }
    if (tagName === "button") {
      return register(nativeDoc.createElement("button"));
    }
    if (tagName === "form") {
      return register(nativeDoc.createElement("form"));
    }
    if (tagName === "label") {
      return register(nativeDoc.createElement("label"));
    }
    return register(nativeDoc.createElement(tagName));
  }

  function resolveNativeChildren(
    nodes: Array<OptionsDomElement | string>,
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
    getElementById(elementId: string): OptionsDomElement | null {
      const el = nativeDoc.getElementById(elementId);
      return el ? register(el) : null;
    },
    createElement: createEl,
    append(parent: OptionsDomElement, ...nodes: Array<OptionsDomElement | string>): void {
      const nativeParent = nativeNodes.get(parent);
      if (nativeParent) {
        nativeParent.append(...resolveNativeChildren(nodes));
      }
    },
    replaceChildren(
      parent: OptionsDomElement,
      ...nodes: Array<OptionsDomElement | string>
    ): void {
      const nativeParent = nativeNodes.get(parent);
      if (nativeParent) {
        nativeParent.replaceChildren(...resolveNativeChildren(nodes));
      }
    },
  };
}

function createDefaultRuntimeApi(): OptionsRuntimeApi {
  return {
    sendMessage: (message) => chrome.runtime.sendMessage(message),
  };
}

function createSafeDefaultPermissionsApi(): ChromePermissionsApi {
  if (typeof chrome !== "undefined" && chrome.permissions) {
    return {
      request: (permissions) => chrome.permissions.request(permissions),
      contains: (permissions) => chrome.permissions.contains(permissions),
      getAll: () => chrome.permissions.getAll(),
      remove: (permissions) => chrome.permissions.remove(permissions),
    };
  }
  return {
    request: async () => false,
    contains: async () => false,
    getAll: async () => ({ origins: [] }),
  };
}

function createSafeDefaultScriptingApi(): ChromeScriptingApi {
  if (
    typeof chrome !== "undefined" &&
    typeof chrome.scripting?.getRegisteredContentScripts === "function"
  ) {
    return {
      getRegisteredContentScripts: (filter) =>
        chrome.scripting.getRegisteredContentScripts(filter),
      registerContentScripts: (scripts) =>
        chrome.scripting.registerContentScripts(scripts),
      unregisterContentScripts: (filter) =>
        chrome.scripting.unregisterContentScripts(filter),
    };
  }
  // Options unit environments and contexts without scripting API delegate registration to the Service Worker.
  return {
    getRegisteredContentScripts: async () => [],
    registerContentScripts: async () => {},
    unregisterContentScripts: async () => {},
  };
}

export function sanitizeDiagnosticText(input: string, botToken?: string): string {
  const tokenSanitized = redactTelegramSecrets(input, botToken);
  return tokenSanitized
    .replace(/[\r\n\t]+/g, " ")
    .replace(LABELED_BUYER_PATTERN, "[REDACTED]")
    .replace(LABELED_PII_PATTERN, "[REDACTED]")
    .replace(EMAIL_PII_PATTERN, "[REDACTED]")
    .replace(LOCAL_ID_PHONE_PATTERN, "[REDACTED]")
    .replace(INTL_PHONE_PATTERN, "[REDACTED]")
    .replace(ADDRESS_PII_PATTERN, "[REDACTED]")
    .replace(ENGLISH_STREET_PATTERN, "[REDACTED]")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function parseIntegerInputValue(rawValue: string): number {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return Number.NaN;
  }
  return Number(trimmed);
}

function formatDiagnosticTimestamp(timestampMs: number): string {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) {
    return "Unknown time";
  }
  return date.toISOString().replace("T", " ").slice(0, 19) + "Z";
}

function setInlineFeedback(
  el: OptionsDomElement,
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

function setFieldError(
  inputEl: OptionsInputElement,
  errorEl: OptionsDomElement,
  message: string | undefined,
): void {
  if (!message) {
    errorEl.hidden = true;
    errorEl.textContent = "";
    inputEl.setAttribute("aria-invalid", "false");
    return;
  }
  errorEl.hidden = false;
  errorEl.textContent = message;
  inputEl.setAttribute("aria-invalid", "true");
}

function extractTelegramFailureMessage(
  parsed: z.infer<typeof TestTelegramResponseSchema>,
  botToken: string,
): string {
  if (parsed.result?.reason === "missing-credentials") {
    return "Telegram Bot Token or Chat ID is missing or invalid.";
  }
  const rawMessage =
    parsed.result?.diagnosticMessage ??
    parsed.result?.classification?.diagnosticMessage ??
    parsed.error ??
    "Telegram test delivery failed.";
  return sanitizeDiagnosticText(rawMessage, botToken);
}

function buildSwitchRow(
  doc: OptionsDocument,
  options: {
    id: string;
    label: string;
    hint: string;
  },
): { row: OptionsLabelElement; input: OptionsInputElement } {
  const row = doc.createElement("label");
  row.className = "toggle-row";
  row.htmlFor = options.id;
  row.setAttribute("for", options.id);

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
  input.id = options.id;
  input.type = "checkbox";
  input.className = "switch-input";
  input.setAttribute("role", "switch");
  input.setAttribute("aria-label", options.label);

  doc.append(row, labelGroup, input);
  return { row, input };
}

function buildNumberField(
  doc: OptionsDocument,
  options: {
    id: string;
    label: string;
    hint: string;
    min: number;
    max: number;
  },
): {
  group: OptionsDomElement;
  input: OptionsInputElement;
  errorEl: OptionsDomElement;
} {
  const group = doc.createElement("div");
  group.className = "field-group";

  const label = doc.createElement("label");
  label.className = "field-label";
  label.htmlFor = options.id;
  label.setAttribute("for", options.id);
  label.textContent = options.label;

  const input = doc.createElement("input");
  input.id = options.id;
  input.type = "number";
  input.className = "text-input";
  input.min = String(options.min);
  input.max = String(options.max);
  input.step = "1";
  input.setAttribute("min", String(options.min));
  input.setAttribute("max", String(options.max));
  input.setAttribute("step", "1");
  input.setAttribute("aria-invalid", "false");

  const hint = doc.createElement("span");
  hint.className = "field-hint";
  hint.textContent = options.hint;

  const errorEl = doc.createElement("p");
  errorEl.id = `${options.id}-error`;
  errorEl.className = "field-error";
  errorEl.hidden = true;
  errorEl.setAttribute("role", "alert");

  doc.append(group, label, input, hint, errorEl);
  return { group, input, errorEl };
}

async function loadBoundedRedactedDiagnosticLog(
  storage: LocalStorageAdapter,
  botToken: string,
): Promise<DiagnosticLogEntry[]> {
  const raw = await storage.get(STORAGE_KEYS.diagnosticLog);
  if (!Array.isArray(raw)) {
    return [];
  }

  const parsedEntries: Array<{ entry: DiagnosticLogEntry; index: number }> = [];
  let needsRewrite = false;

  for (let index = 0; index < raw.length; index += 1) {
    const parsed = DiagnosticLogEntrySchema.safeParse(raw[index]);
    if (!parsed.success) {
      needsRewrite = true;
      continue;
    }
    const sanitizedMessage = sanitizeDiagnosticText(parsed.data.message, botToken);
    if (sanitizedMessage !== parsed.data.message) {
      needsRewrite = true;
    }
    parsedEntries.push({
      index,
      entry: {
        ...parsed.data,
        message: sanitizedMessage.length > 0 ? sanitizedMessage : "[REDACTED]",
      },
    });
  }

  if (raw.length > DIAGNOSTIC_LOG_MAX_ENTRIES) {
    needsRewrite = true;
  }

  parsedEntries.sort((a, b) => {
    if (a.entry.timestampMs !== b.entry.timestampMs) {
      return a.entry.timestampMs - b.entry.timestampMs;
    }
    return a.index - b.index;
  });

  const retainedChronological = parsedEntries
    .slice(-DIAGNOSTIC_LOG_MAX_ENTRIES)
    .map((item) => item.entry);

  if (needsRewrite) {
    await storage.set(STORAGE_KEYS.diagnosticLog, retainedChronological);
  }

  return [...retainedChronological].reverse();
}

export async function initOptionsController(
  deps: OptionsControllerDeps = {},
): Promise<OptionsControllerHandle> {
  const doc = deps.document ?? createDefaultOptionsDocument(document);
  const root = deps.root ?? doc.getElementById("app");
  if (!root) {
    throw new Error("Options root element #app not found");
  }

  const storage = createChromeLocalStorageAdapter(deps.storageLocal);
  const permissionsApi = deps.permissions ?? createSafeDefaultPermissionsApi();
  const scriptingApi = deps.scripting ?? createSafeDefaultScriptingApi();
  const runtime = deps.runtime ?? createDefaultRuntimeApi();
  const nowMs = deps.nowMs ?? (() => Date.now());

  const permissionsAdapter = createSellerRegionPermissionsAdapter({
    storage,
    permissions: permissionsApi,
    scripting: scriptingApi,
    nowMs,
  });

  const header = doc.createElement("header");
  header.className = "options-header";

  const titleWrap = doc.createElement("div");
  const title = doc.createElement("h1");
  title.className = "options-title";
  title.textContent = "Shopee Seller Notifier Options";
  const subtitle = doc.createElement("p");
  subtitle.className = "options-subtitle";
  subtitle.textContent =
    "Configure Telegram delivery, refresh cadence, audio previews, regional permissions, and redacted diagnostics.";
  doc.append(titleWrap, title, subtitle);
  doc.append(header, titleWrap);

  const form = doc.createElement("form");
  form.id = "options-form";
  form.className = "options-form";
  form.noValidate = true;

  // Telegram credentials card
  const telegramCard = doc.createElement("section");
  telegramCard.className = "card";
  const telegramHeading = doc.createElement("h2");
  telegramHeading.className = "section-heading";
  telegramHeading.textContent = "Telegram Alerts";

  const telegramEnabledRow = buildSwitchRow(doc, {
    id: "telegram-enabled",
    label: "Enable Telegram alerts",
    hint: "Send instant-order and incoming-chat alerts to your Telegram chat.",
  });

  const tokenGroup = doc.createElement("div");
  tokenGroup.className = "field-group";
  const tokenLabel = doc.createElement("label");
  tokenLabel.className = "field-label";
  tokenLabel.htmlFor = "telegram-bot-token";
  tokenLabel.setAttribute("for", "telegram-bot-token");
  tokenLabel.textContent = "Telegram Bot Token";

  const tokenInputRow = doc.createElement("div");
  tokenInputRow.className = "input-row";

  const tokenInput = doc.createElement("input");
  tokenInput.id = "telegram-bot-token";
  tokenInput.type = "password";
  tokenInput.className = "text-input";
  tokenInput.placeholder = "123456789:ABCDEF...";
  tokenInput.setAttribute("autocomplete", "off");
  tokenInput.setAttribute("aria-invalid", "false");

  const toggleTokenVisibilityBtn = doc.createElement("button");
  toggleTokenVisibilityBtn.id = "toggle-token-visibility";
  toggleTokenVisibilityBtn.type = "button";
  toggleTokenVisibilityBtn.className = "btn btn-sm";
  toggleTokenVisibilityBtn.textContent = "Show";
  toggleTokenVisibilityBtn.setAttribute("aria-pressed", "false");
  toggleTokenVisibilityBtn.setAttribute("aria-label", "Show Telegram Bot Token");

  doc.append(tokenInputRow, tokenInput, toggleTokenVisibilityBtn);

  const tokenError = doc.createElement("p");
  tokenError.id = "telegram-bot-token-error";
  tokenError.className = "field-error";
  tokenError.hidden = true;
  tokenError.setAttribute("role", "alert");
  doc.append(tokenGroup, tokenLabel, tokenInputRow, tokenError);

  const chatIdGroup = doc.createElement("div");
  chatIdGroup.className = "field-group";
  const chatIdLabel = doc.createElement("label");
  chatIdLabel.className = "field-label";
  chatIdLabel.htmlFor = "telegram-chat-id";
  chatIdLabel.setAttribute("for", "telegram-chat-id");
  chatIdLabel.textContent = "Telegram Chat ID";

  const chatIdInput = doc.createElement("input");
  chatIdInput.id = "telegram-chat-id";
  chatIdInput.type = "text";
  chatIdInput.className = "text-input";
  chatIdInput.placeholder = "123456789 or -1001234567890";
  chatIdInput.setAttribute("aria-invalid", "false");

  const chatIdError = doc.createElement("p");
  chatIdError.id = "telegram-chat-id-error";
  chatIdError.className = "field-error";
  chatIdError.hidden = true;
  chatIdError.setAttribute("role", "alert");
  doc.append(chatIdGroup, chatIdLabel, chatIdInput, chatIdError);

  const telegramActions = doc.createElement("div");
  telegramActions.className = "actions-row";
  const testTelegramBtn = doc.createElement("button");
  testTelegramBtn.id = "test-telegram-btn";
  testTelegramBtn.type = "button";
  testTelegramBtn.className = "btn";
  testTelegramBtn.textContent = "Test Telegram";

  const testTelegramFeedback = doc.createElement("p");
  testTelegramFeedback.id = "test-telegram-feedback";
  testTelegramFeedback.className = "inline-feedback";
  testTelegramFeedback.hidden = true;
  testTelegramFeedback.setAttribute("role", "status");

  doc.append(telegramActions, testTelegramBtn, testTelegramFeedback);
  doc.append(
    telegramCard,
    telegramHeading,
    telegramEnabledRow.row,
    tokenGroup,
    chatIdGroup,
    telegramActions,
  );

  // Monitoring & timing card
  const timingCard = doc.createElement("section");
  timingCard.className = "card";
  const timingHeading = doc.createElement("h2");
  timingHeading.className = "section-heading";
  timingHeading.textContent = "Monitoring & Timing Guards";

  const monitoringToggleList = doc.createElement("div");
  monitoringToggleList.className = "toggle-list";
  const monitoringEnabledRow = buildSwitchRow(doc, {
    id: "monitoring-enabled",
    label: "Master monitoring enabled",
    hint: "Pause or resume all background refresh and alert channels.",
  });
  const instantOrderEnabledRow = buildSwitchRow(doc, {
    id: "instant-order-enabled",
    label: "Instant Order alerts",
    hint: "Alert on paid To-Process Instant Courier orders.",
  });
  const incomingChatEnabledRow = buildSwitchRow(doc, {
    id: "incoming-chat-enabled",
    label: "Incoming Chat alerts",
    hint: "Alert when buyer unread chat counts increase.",
  });
  const notifyChatActiveRow = buildSwitchRow(doc, {
    id: "notify-chat-when-tab-active",
    label: "Always notify chat when tab is active",
    hint: "Override suppression when the Shopee Seller tab is currently focused.",
  });
  doc.append(
    monitoringToggleList,
    monitoringEnabledRow.row,
    instantOrderEnabledRow.row,
    incomingChatEnabledRow.row,
    notifyChatActiveRow.row,
  );

  const timingGrid = doc.createElement("div");
  timingGrid.className = "field-grid";

  const refreshField = buildNumberField(doc, {
    id: "refresh-interval-seconds",
    label: "Orders refresh interval (seconds)",
    hint: `Allowed range: ${CONFIG_BOUNDS.refreshIntervalSeconds.min}–${CONFIG_BOUNDS.refreshIntervalSeconds.max}s.`,
    min: CONFIG_BOUNDS.refreshIntervalSeconds.min,
    max: CONFIG_BOUNDS.refreshIntervalSeconds.max,
  });
  const idleGuardField = buildNumberField(doc, {
    id: "idle-guard-seconds",
    label: "Idle Guard window (seconds)",
    hint: `Allowed range: ${CONFIG_BOUNDS.idleGuardSeconds.min}–${CONFIG_BOUNDS.idleGuardSeconds.max}s.`,
    min: CONFIG_BOUNDS.idleGuardSeconds.min,
    max: CONFIG_BOUNDS.idleGuardSeconds.max,
  });
  const chatCooldownField = buildNumberField(doc, {
    id: "chat-cooldown-seconds",
    label: "Alert Cooldown for chat (seconds)",
    hint: `Allowed range: ${CONFIG_BOUNDS.chatCooldownSeconds.min}–${CONFIG_BOUNDS.chatCooldownSeconds.max}s.`,
    min: CONFIG_BOUNDS.chatCooldownSeconds.min,
    max: CONFIG_BOUNDS.chatCooldownSeconds.max,
  });
  doc.append(timingGrid, refreshField.group, idleGuardField.group, chatCooldownField.group);
  doc.append(timingCard, timingHeading, monitoringToggleList, timingGrid);

  // Notifications & Audio card
  const audioCard = doc.createElement("section");
  audioCard.className = "card";
  const audioHeading = doc.createElement("h2");
  audioHeading.className = "section-heading";
  audioHeading.textContent = "Desktop & Audio Alerts";

  const alertChannelsList = doc.createElement("div");
  alertChannelsList.className = "toggle-list";
  const desktopNotificationsRow = buildSwitchRow(doc, {
    id: "desktop-notifications-enabled",
    label: "Desktop notifications",
    hint: "Show system desktop notifications with quick-open focus.",
  });
  const audioAlertsRow = buildSwitchRow(doc, {
    id: "audio-alerts-enabled",
    label: "Offscreen audio alerts",
    hint: "Play built-in audio cues via the MV3 offscreen document.",
  });
  doc.append(alertChannelsList, desktopNotificationsRow.row, audioAlertsRow.row);

  // Instant Order audio subcard
  const orderAudioBox = doc.createElement("div");
  orderAudioBox.className = "audio-channel-card";
  const orderAudioTitle = doc.createElement("h3");
  orderAudioTitle.className = "audio-channel-title";
  orderAudioTitle.textContent = "Instant Order Audio";
  const orderAudioGrid = doc.createElement("div");
  orderAudioGrid.className = "field-grid";
  const orderVolumeField = buildNumberField(doc, {
    id: "instant-order-volume",
    label: "Volume (%)",
    hint: `${CONFIG_BOUNDS.volume.min}–${CONFIG_BOUNDS.volume.max}%`,
    min: CONFIG_BOUNDS.volume.min,
    max: CONFIG_BOUNDS.volume.max,
  });
  const orderRepeatsField = buildNumberField(doc, {
    id: "instant-order-repeats",
    label: "Repeat count",
    hint: `${CONFIG_BOUNDS.repeats.min}–${CONFIG_BOUNDS.repeats.max} repeats`,
    min: CONFIG_BOUNDS.repeats.min,
    max: CONFIG_BOUNDS.repeats.max,
  });
  doc.append(orderAudioGrid, orderVolumeField.group, orderRepeatsField.group);

  const orderPreviewRow = doc.createElement("div");
  orderPreviewRow.className = "actions-row";
  const previewOrderAudioBtn = doc.createElement("button");
  previewOrderAudioBtn.id = "preview-instant-order-audio-btn";
  previewOrderAudioBtn.type = "button";
  previewOrderAudioBtn.className = "btn btn-sm";
  previewOrderAudioBtn.textContent = "Preview Instant Order Audio";
  const previewOrderAudioFeedback = doc.createElement("p");
  previewOrderAudioFeedback.id = "preview-instant-order-audio-feedback";
  previewOrderAudioFeedback.className = "inline-feedback";
  previewOrderAudioFeedback.hidden = true;
  previewOrderAudioFeedback.setAttribute("role", "status");
  doc.append(orderPreviewRow, previewOrderAudioBtn, previewOrderAudioFeedback);
  doc.append(orderAudioBox, orderAudioTitle, orderAudioGrid, orderPreviewRow);

  // Incoming Chat audio subcard
  const chatAudioBox = doc.createElement("div");
  chatAudioBox.className = "audio-channel-card";
  const chatAudioTitle = doc.createElement("h3");
  chatAudioTitle.className = "audio-channel-title";
  chatAudioTitle.textContent = "Incoming Chat Audio";
  const chatAudioGrid = doc.createElement("div");
  chatAudioGrid.className = "field-grid";
  const chatVolumeField = buildNumberField(doc, {
    id: "incoming-chat-volume",
    label: "Volume (%)",
    hint: `${CONFIG_BOUNDS.volume.min}–${CONFIG_BOUNDS.volume.max}%`,
    min: CONFIG_BOUNDS.volume.min,
    max: CONFIG_BOUNDS.volume.max,
  });
  const chatRepeatsField = buildNumberField(doc, {
    id: "incoming-chat-repeats",
    label: "Repeat count",
    hint: `${CONFIG_BOUNDS.repeats.min}–${CONFIG_BOUNDS.repeats.max} repeats`,
    min: CONFIG_BOUNDS.repeats.min,
    max: CONFIG_BOUNDS.repeats.max,
  });
  doc.append(chatAudioGrid, chatVolumeField.group, chatRepeatsField.group);

  const chatPreviewRow = doc.createElement("div");
  chatPreviewRow.className = "actions-row";
  const previewChatAudioBtn = doc.createElement("button");
  previewChatAudioBtn.id = "preview-incoming-chat-audio-btn";
  previewChatAudioBtn.type = "button";
  previewChatAudioBtn.className = "btn btn-sm";
  previewChatAudioBtn.textContent = "Preview Incoming Chat Audio";
  const previewChatAudioFeedback = doc.createElement("p");
  previewChatAudioFeedback.id = "preview-incoming-chat-audio-feedback";
  previewChatAudioFeedback.className = "inline-feedback";
  previewChatAudioFeedback.hidden = true;
  previewChatAudioFeedback.setAttribute("role", "status");
  doc.append(chatPreviewRow, previewChatAudioBtn, previewChatAudioFeedback);
  doc.append(chatAudioBox, chatAudioTitle, chatAudioGrid, chatPreviewRow);

  doc.append(audioCard, audioHeading, alertChannelsList, orderAudioBox, chatAudioBox);

  // Save bar
  const saveCard = doc.createElement("section");
  saveCard.className = "card";
  const saveRow = doc.createElement("div");
  saveRow.className = "actions-row";
  const saveSettingsBtn = doc.createElement("button");
  saveSettingsBtn.id = "save-settings-btn";
  saveSettingsBtn.type = "submit";
  saveSettingsBtn.className = "btn btn-primary";
  saveSettingsBtn.textContent = "Save Settings";

  const saveFeedback = doc.createElement("p");
  saveFeedback.id = "save-feedback";
  saveFeedback.className = "inline-feedback";
  saveFeedback.hidden = true;
  saveFeedback.setAttribute("role", "status");
  doc.append(saveRow, saveSettingsBtn, saveFeedback);
  doc.append(saveCard, saveRow);

  doc.append(form, telegramCard, timingCard, audioCard, saveCard);

  // Seller Regions card (live host-permission toggles)
  const regionsCard = doc.createElement("section");
  regionsCard.className = "card";
  const regionsHeading = doc.createElement("h2");
  regionsHeading.className = "section-heading";
  regionsHeading.textContent = "Seller Regions (Opt-In Host Permissions)";
  const regionsDesc = doc.createElement("p");
  regionsDesc.className = "section-description";
  regionsDesc.textContent =
    "Indonesia (seller.shopee.co.id) is always enabled. Additional regions request browser permission immediately when checked.";

  const regionGrid = doc.createElement("div");
  regionGrid.className = "region-grid";

  const regionCheckboxes = new Map<SellerRegionId, OptionsInputElement>();
  const allRegionIds: readonly SellerRegionId[] = [
    DEFAULT_SELLER_REGION_ID,
    ...OPTIONAL_SELLER_REGION_IDS,
  ];
  for (const regionId of allRegionIds) {
    const region = SELLER_REGIONS[regionId];
    const item = doc.createElement("label");
    item.className = region.isDefault ? "region-item region-item--locked" : "region-item";
    const checkboxId = `region-checkbox-${region.id}`;
    item.htmlFor = checkboxId;
    item.setAttribute("for", checkboxId);

    const meta = doc.createElement("span");
    meta.className = "region-meta";
    const nameEl = doc.createElement("span");
    nameEl.className = "region-name";
    nameEl.textContent = region.isDefault ? `${region.label} (Default)` : region.label;
    const hostEl = doc.createElement("span");
    hostEl.className = "region-host";
    hostEl.textContent = region.id;
    doc.append(meta, nameEl, hostEl);

    const checkbox = doc.createElement("input");
    checkbox.id = checkboxId;
    checkbox.type = "checkbox";
    checkbox.className = "region-checkbox";
    checkbox.setAttribute("aria-label", `${region.label} (${region.id})`);
    if (region.isDefault) {
      checkbox.checked = true;
      checkbox.disabled = true;
    }

    doc.append(item, meta, checkbox);
    doc.append(regionGrid, item);
    regionCheckboxes.set(regionId, checkbox);
  }

  const regionFeedback = doc.createElement("p");
  regionFeedback.id = "region-feedback";
  regionFeedback.className = "inline-feedback";
  regionFeedback.hidden = true;
  regionFeedback.setAttribute("role", "status");

  doc.append(regionsCard, regionsHeading, regionsDesc, regionGrid, regionFeedback);

  // Diagnostic Log card
  const diagnosticCard = doc.createElement("section");
  diagnosticCard.className = "card";
  const diagnosticHeader = doc.createElement("div");
  diagnosticHeader.className = "card-header";

  const diagnosticTitleWrap = doc.createElement("div");
  const diagnosticHeading = doc.createElement("h2");
  diagnosticHeading.className = "section-heading";
  diagnosticHeading.textContent = "Diagnostic Event & Error Log";
  const diagnosticDesc = doc.createElement("p");
  diagnosticDesc.className = "section-description";
  diagnosticDesc.textContent = `Retains up to ${DIAGNOSTIC_LOG_MAX_ENTRIES} recent entries with Bot Tokens and buyer PII redacted.`;
  doc.append(diagnosticTitleWrap, diagnosticHeading, diagnosticDesc);

  const diagnosticActions = doc.createElement("div");
  diagnosticActions.className = "diagnostic-meta-bar";
  const diagnosticCountEl = doc.createElement("span");
  diagnosticCountEl.id = "diagnostic-log-count";
  diagnosticCountEl.className = "count-pill";
  diagnosticCountEl.textContent = `0 / ${DIAGNOSTIC_LOG_MAX_ENTRIES} entries`;

  const refreshLogBtn = doc.createElement("button");
  refreshLogBtn.id = "refresh-diagnostic-log-btn";
  refreshLogBtn.type = "button";
  refreshLogBtn.className = "btn btn-sm";
  refreshLogBtn.textContent = "Refresh";

  const clearLogBtn = doc.createElement("button");
  clearLogBtn.id = "clear-diagnostic-log-btn";
  clearLogBtn.type = "button";
  clearLogBtn.className = "btn btn-sm";
  clearLogBtn.textContent = "Clear Log";

  doc.append(diagnosticActions, diagnosticCountEl, refreshLogBtn, clearLogBtn);
  doc.append(diagnosticHeader, diagnosticTitleWrap, diagnosticActions);

  const diagnosticLogList = doc.createElement("div");
  diagnosticLogList.id = "diagnostic-log-list";
  diagnosticLogList.className = "diagnostic-log-list";
  doc.append(diagnosticCard, diagnosticHeader, diagnosticLogList);

  doc.replaceChildren(root, header, form, regionsCard, diagnosticCard);

  // State & synchronization helpers
  const hasPermissionsBackend =
    Boolean(deps.permissions) ||
    (typeof chrome !== "undefined" && Boolean(chrome.permissions));
  if (hasPermissionsBackend) {
    try {
      await permissionsAdapter.reconcileSellerRegionPermissions();
    } catch {
      // Keep Options usable if Chrome permissions reconciliation fails transiently.
    }
  }
  let currentConfig: ExtensionConfig = await loadValidatedConfig(storage, { nowMs });
  let renderedDiagnostics: DiagnosticLogEntry[] = [];
  let diagnosticRefreshSeq = 0;
  const dirtyFields = new Set<keyof ExtensionConfig>();

  const fieldErrorEntries: Array<
    readonly [
      keyof ExtensionConfig,
      { input: OptionsInputElement; errorEl: OptionsDomElement },
    ]
  > = [
    ["telegramBotToken", { input: tokenInput, errorEl: tokenError }],
    ["telegramChatId", { input: chatIdInput, errorEl: chatIdError }],
    ["refreshIntervalSeconds", { input: refreshField.input, errorEl: refreshField.errorEl }],
    ["idleGuardSeconds", { input: idleGuardField.input, errorEl: idleGuardField.errorEl }],
    ["chatCooldownSeconds", { input: chatCooldownField.input, errorEl: chatCooldownField.errorEl }],
    ["instantOrderVolume", { input: orderVolumeField.input, errorEl: orderVolumeField.errorEl }],
    ["instantOrderRepeats", { input: orderRepeatsField.input, errorEl: orderRepeatsField.errorEl }],
    ["incomingChatVolume", { input: chatVolumeField.input, errorEl: chatVolumeField.errorEl }],
    ["incomingChatRepeats", { input: chatRepeatsField.input, errorEl: chatRepeatsField.errorEl }],
  ];

  function clearAllFieldErrors(): void {
    for (const [, pair] of fieldErrorEntries) {
      setFieldError(pair.input, pair.errorEl, undefined);
    }
  }

  function applyValidationErrors(errors: ConfigValidationErrors): void {
    clearAllFieldErrors();
    for (const [key, pair] of fieldErrorEntries) {
      const errorMessage = errors[key];
      if (errorMessage) {
        setFieldError(pair.input, pair.errorEl, errorMessage);
      }
    }
  }

  const formFieldBindings: Array<{
    key: keyof ExtensionConfig;
    input: OptionsInputElement;
    eventType: "input" | "change";
    applyToInput: (config: ExtensionConfig) => void;
  }> = [
    {
      key: "telegramEnabled",
      input: telegramEnabledRow.input,
      eventType: "change",
      applyToInput: (config) => {
        telegramEnabledRow.input.checked = config.telegramEnabled;
      },
    },
    {
      key: "telegramBotToken",
      input: tokenInput,
      eventType: "input",
      applyToInput: (config) => {
        tokenInput.value = config.telegramBotToken;
      },
    },
    {
      key: "telegramChatId",
      input: chatIdInput,
      eventType: "input",
      applyToInput: (config) => {
        chatIdInput.value = config.telegramChatId;
      },
    },
    {
      key: "monitoringEnabled",
      input: monitoringEnabledRow.input,
      eventType: "change",
      applyToInput: (config) => {
        monitoringEnabledRow.input.checked = config.monitoringEnabled;
      },
    },
    {
      key: "instantOrderEnabled",
      input: instantOrderEnabledRow.input,
      eventType: "change",
      applyToInput: (config) => {
        instantOrderEnabledRow.input.checked = config.instantOrderEnabled;
      },
    },
    {
      key: "incomingChatEnabled",
      input: incomingChatEnabledRow.input,
      eventType: "change",
      applyToInput: (config) => {
        incomingChatEnabledRow.input.checked = config.incomingChatEnabled;
      },
    },
    {
      key: "notifyChatWhenTabActive",
      input: notifyChatActiveRow.input,
      eventType: "change",
      applyToInput: (config) => {
        notifyChatActiveRow.input.checked = config.notifyChatWhenTabActive;
      },
    },
    {
      key: "refreshIntervalSeconds",
      input: refreshField.input,
      eventType: "input",
      applyToInput: (config) => {
        refreshField.input.value = String(config.refreshIntervalSeconds);
      },
    },
    {
      key: "idleGuardSeconds",
      input: idleGuardField.input,
      eventType: "input",
      applyToInput: (config) => {
        idleGuardField.input.value = String(config.idleGuardSeconds);
      },
    },
    {
      key: "chatCooldownSeconds",
      input: chatCooldownField.input,
      eventType: "input",
      applyToInput: (config) => {
        chatCooldownField.input.value = String(config.chatCooldownSeconds);
      },
    },
    {
      key: "desktopNotificationsEnabled",
      input: desktopNotificationsRow.input,
      eventType: "change",
      applyToInput: (config) => {
        desktopNotificationsRow.input.checked = config.desktopNotificationsEnabled;
      },
    },
    {
      key: "audioAlertsEnabled",
      input: audioAlertsRow.input,
      eventType: "change",
      applyToInput: (config) => {
        audioAlertsRow.input.checked = config.audioAlertsEnabled;
      },
    },
    {
      key: "instantOrderVolume",
      input: orderVolumeField.input,
      eventType: "input",
      applyToInput: (config) => {
        orderVolumeField.input.value = String(config.instantOrderVolume);
      },
    },
    {
      key: "instantOrderRepeats",
      input: orderRepeatsField.input,
      eventType: "input",
      applyToInput: (config) => {
        orderRepeatsField.input.value = String(config.instantOrderRepeats);
      },
    },
    {
      key: "incomingChatVolume",
      input: chatVolumeField.input,
      eventType: "input",
      applyToInput: (config) => {
        chatVolumeField.input.value = String(config.incomingChatVolume);
      },
    },
    {
      key: "incomingChatRepeats",
      input: chatRepeatsField.input,
      eventType: "input",
      applyToInput: (config) => {
        chatRepeatsField.input.value = String(config.incomingChatRepeats);
      },
    },
  ];

  function syncFormFromConfig(
    config: ExtensionConfig,
    options: { respectDirty?: boolean } = {},
  ): void {
    const respectDirty = options.respectDirty ?? false;
    for (const binding of formFieldBindings) {
      if (respectDirty && dirtyFields.has(binding.key)) {
        continue;
      }
      binding.applyToInput(config);
    }

    for (const regionId of OPTIONAL_SELLER_REGION_IDS) {
      const checkbox = regionCheckboxes.get(regionId);
      if (checkbox && (!respectDirty || !inFlightRegionRequests.has(regionId))) {
        checkbox.checked = config.enabledRegions.includes(regionId);
      }
    }
  }

  function buildFormPatch(): Record<string, unknown> {
    return {
      monitoringEnabled: monitoringEnabledRow.input.checked,
      instantOrderEnabled: instantOrderEnabledRow.input.checked,
      incomingChatEnabled: incomingChatEnabledRow.input.checked,
      refreshIntervalSeconds: parseIntegerInputValue(refreshField.input.value),
      idleGuardSeconds: parseIntegerInputValue(idleGuardField.input.value),
      chatCooldownSeconds: parseIntegerInputValue(chatCooldownField.input.value),
      notifyChatWhenTabActive: notifyChatActiveRow.input.checked,
      desktopNotificationsEnabled: desktopNotificationsRow.input.checked,
      audioAlertsEnabled: audioAlertsRow.input.checked,
      instantOrderVolume: parseIntegerInputValue(orderVolumeField.input.value),
      incomingChatVolume: parseIntegerInputValue(chatVolumeField.input.value),
      instantOrderRepeats: parseIntegerInputValue(orderRepeatsField.input.value),
      incomingChatRepeats: parseIntegerInputValue(chatRepeatsField.input.value),
      telegramEnabled: telegramEnabledRow.input.checked,
      telegramBotToken: tokenInput.value.trim(),
      telegramChatId: chatIdInput.value.trim(),
    };
  }

  function renderDiagnosticEntries(entries: DiagnosticLogEntry[]): void {
    renderedDiagnostics = entries;
    diagnosticCountEl.textContent = `${entries.length} / ${DIAGNOSTIC_LOG_MAX_ENTRIES} entries`;

    if (entries.length === 0) {
      const empty = doc.createElement("div");
      empty.className = "diagnostic-empty";
      empty.textContent = "No diagnostic events recorded yet.";
      doc.replaceChildren(diagnosticLogList, empty);
      return;
    }

    const nodes: OptionsDomElement[] = [];
    for (const entry of entries) {
      const row = doc.createElement("article");
      row.className = "diagnostic-entry";
      row.setAttribute("data-entry-id", entry.id);
      row.setAttribute("data-level", entry.level);

      const meta = doc.createElement("div");
      meta.className = "diagnostic-entry-header";

      const levelBadge = doc.createElement("span");
      levelBadge.className = `diagnostic-level diagnostic-level--${entry.level}`;
      levelBadge.textContent = entry.level.toUpperCase();

      const categoryEl = doc.createElement("span");
      categoryEl.className = "diagnostic-category";
      categoryEl.textContent = entry.category;

      const timestampEl = doc.createElement("span");
      timestampEl.className = "diagnostic-timestamp";
      timestampEl.textContent = formatDiagnosticTimestamp(entry.timestampMs);

      doc.append(meta, levelBadge, categoryEl, timestampEl);

      const msgEl = doc.createElement("div");
      msgEl.className = "diagnostic-message";
      msgEl.textContent = sanitizeDiagnosticText(
        entry.message,
        currentConfig.telegramBotToken,
      );

      doc.append(row, meta, msgEl);
      nodes.push(row);
    }

    doc.replaceChildren(diagnosticLogList, ...nodes);
  }

  async function refreshDiagnosticLog(): Promise<void> {
    const seq = ++diagnosticRefreshSeq;
    const entries = await loadBoundedRedactedDiagnosticLog(
      storage,
      currentConfig.telegramBotToken,
    );
    if (seq !== diagnosticRefreshSeq) {
      return;
    }
    renderDiagnosticEntries(entries);
  }

  // Reveal/mask Bot Token toggle
  toggleTokenVisibilityBtn.addEventListener("click", () => {
    const currentlyMasked = tokenInput.type !== "text";
    tokenInput.type = currentlyMasked ? "text" : "password";
    tokenInput.setAttribute("type", tokenInput.type);
    toggleTokenVisibilityBtn.textContent = currentlyMasked ? "Hide" : "Show";
    toggleTokenVisibilityBtn.setAttribute(
      "aria-pressed",
      currentlyMasked ? "true" : "false",
    );
    toggleTokenVisibilityBtn.setAttribute(
      "aria-label",
      currentlyMasked ? "Hide Telegram Bot Token" : "Show Telegram Bot Token",
    );
  });

  // Form submit handler
  let isSaving = false;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (isSaving) {
      return;
    }

    const patch = buildFormPatch();
    const validation = validateConfigUpdate(patch, currentConfig);
    if (!validation.ok) {
      applyValidationErrors(validation.errors);
      setInlineFeedback(
        saveFeedback,
        "fail",
        validation.errors._form ?? "Please fix the highlighted fields before saving.",
      );
      return;
    }

    isSaving = true;
    saveSettingsBtn.disabled = true;
    clearAllFieldErrors();
    setInlineFeedback(saveFeedback, null, "");

    void (async () => {
      try {
        const result = await updateValidatedConfig(storage, patch, { nowMs });
        if (!result.ok) {
          applyValidationErrors(result.errors);
          setInlineFeedback(
            saveFeedback,
            "fail",
            result.errors._form ?? "Please fix the highlighted fields before saving.",
          );
          await refreshDiagnosticLog();
          return;
        }
        currentConfig = result.config;
        dirtyFields.clear();
        syncFormFromConfig(currentConfig);
        setInlineFeedback(saveFeedback, "pass", "Settings saved.");
        await refreshDiagnosticLog();
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        setInlineFeedback(
          saveFeedback,
          "fail",
          sanitizeDiagnosticText(detail, currentConfig.telegramBotToken),
        );
      } finally {
        isSaving = false;
        saveSettingsBtn.disabled = false;
      }
    })();
  });

  // Audio preview buttons
  const inFlightAudioPreviews = new Set<"instant-order" | "incoming-chat">();

  function bindAudioPreview(options: {
    cue: "instant-order" | "incoming-chat";
    button: OptionsButtonElement;
    feedbackEl: OptionsDomElement;
    volumeInput: OptionsInputElement;
    volumeErrorEl: OptionsDomElement;
    repeatsInput: OptionsInputElement;
    repeatsErrorEl: OptionsDomElement;
  }): void {
    options.button.addEventListener("click", () => {
      if (inFlightAudioPreviews.has(options.cue)) {
        return;
      }
      const volumeParsed = ExtensionConfigShape.instantOrderVolume.safeParse(
        parseIntegerInputValue(options.volumeInput.value),
      );
      const repeatsParsed = ExtensionConfigShape.instantOrderRepeats.safeParse(
        parseIntegerInputValue(options.repeatsInput.value),
      );

      setFieldError(
        options.volumeInput,
        options.volumeErrorEl,
        volumeParsed.success ? undefined : volumeParsed.error.issues[0]?.message,
      );
      setFieldError(
        options.repeatsInput,
        options.repeatsErrorEl,
        repeatsParsed.success ? undefined : repeatsParsed.error.issues[0]?.message,
      );

      if (!volumeParsed.success || !repeatsParsed.success) {
        setInlineFeedback(
          options.feedbackEl,
          "fail",
          "Fix audio volume (0–100%) and repeat count (1–5) before previewing.",
        );
        return;
      }

      inFlightAudioPreviews.add(options.cue);
      options.button.disabled = true;
      setInlineFeedback(options.feedbackEl, null, "");

      void (async () => {
        try {
          const response = await runtime.sendMessage({
            type: RUNTIME_COMMANDS.previewAudio,
            cue: options.cue,
            volumePercent: volumeParsed.data,
            repeatCount: repeatsParsed.data,
          });
          const parsed = PreviewAudioResponseSchema.safeParse(response);
          if (parsed.success && parsed.data.ok) {
            const msg =
              parsed.data.result?.skippedReason === "muted"
                ? "Audio preview skipped because volume is 0% (muted)."
                : "Audio preview played.";
            setInlineFeedback(options.feedbackEl, "pass", msg);
          } else {
            const detail =
              parsed.success
                ? (parsed.data.result?.error ??
                  parsed.data.error ??
                  "Audio preview failed.")
                : "Unexpected response while previewing audio.";
            setInlineFeedback(
              options.feedbackEl,
              "fail",
              sanitizeDiagnosticText(detail, currentConfig.telegramBotToken),
            );
          }
        } catch (error: unknown) {
          const detail = error instanceof Error ? error.message : String(error);
          setInlineFeedback(
            options.feedbackEl,
            "fail",
            sanitizeDiagnosticText(detail, currentConfig.telegramBotToken),
          );
        } finally {
          inFlightAudioPreviews.delete(options.cue);
          options.button.disabled = false;
        }
      })();
    });
  }

  bindAudioPreview({
    cue: "instant-order",
    button: previewOrderAudioBtn,
    feedbackEl: previewOrderAudioFeedback,
    volumeInput: orderVolumeField.input,
    volumeErrorEl: orderVolumeField.errorEl,
    repeatsInput: orderRepeatsField.input,
    repeatsErrorEl: orderRepeatsField.errorEl,
  });

  bindAudioPreview({
    cue: "incoming-chat",
    button: previewChatAudioBtn,
    feedbackEl: previewChatAudioFeedback,
    volumeInput: chatVolumeField.input,
    volumeErrorEl: chatVolumeField.errorEl,
    repeatsInput: chatRepeatsField.input,
    repeatsErrorEl: chatRepeatsField.errorEl,
  });

  // Test Telegram button
  let isTestingTelegram = false;
  testTelegramBtn.addEventListener("click", () => {
    if (isTestingTelegram) {
      return;
    }

    const tokenValue = tokenInput.value.trim();
    const chatIdValue = chatIdInput.value.trim();

    let tokenErrorMsg: string | undefined;
    if (tokenValue.length === 0) {
      tokenErrorMsg = "Telegram Bot Token is required before testing.";
    } else if (!TELEGRAM_BOT_TOKEN_REGEX.test(tokenValue)) {
      tokenErrorMsg = "Telegram Bot Token must match '<digits>:<secret>' with no spaces.";
    }

    let chatIdErrorMsg: string | undefined;
    if (chatIdValue.length === 0) {
      chatIdErrorMsg = "Telegram Chat ID is required before testing.";
    } else if (!TELEGRAM_CHAT_ID_REGEX.test(chatIdValue)) {
      chatIdErrorMsg =
        "Telegram Chat ID must be a numeric ID (e.g. '123456789' or '-1001234567890').";
    }

    setFieldError(tokenInput, tokenError, tokenErrorMsg);
    setFieldError(chatIdInput, chatIdError, chatIdErrorMsg);

    if (tokenErrorMsg || chatIdErrorMsg) {
      setInlineFeedback(
        testTelegramFeedback,
        "fail",
        "Enter a valid Telegram Bot Token and Chat ID before sending a test message.",
      );
      return;
    }

    isTestingTelegram = true;
    testTelegramBtn.disabled = true;
    setInlineFeedback(testTelegramFeedback, null, "");

    void (async () => {
      try {
        if (
          tokenValue !== currentConfig.telegramBotToken ||
          chatIdValue !== currentConfig.telegramChatId
        ) {
          const savedCredentials = await updateValidatedConfig(
            storage,
            {
              telegramBotToken: tokenValue,
              telegramChatId: chatIdValue,
            },
            { nowMs },
          );
          if (!savedCredentials.ok) {
            applyValidationErrors(savedCredentials.errors);
            setInlineFeedback(
              testTelegramFeedback,
              "fail",
              "Enter valid Telegram credentials before sending a test message.",
            );
            return;
          }
          currentConfig = savedCredentials.config;
          dirtyFields.delete("telegramBotToken");
          dirtyFields.delete("telegramChatId");
        }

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
            extractTelegramFailureMessage(parsed.data, tokenValue),
          );
        } else {
          setInlineFeedback(
            testTelegramFeedback,
            "fail",
            "Unexpected response while testing Telegram delivery.",
          );
        }
        await refreshDiagnosticLog();
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        setInlineFeedback(
          testTelegramFeedback,
          "fail",
          sanitizeDiagnosticText(detail, tokenValue),
        );
      } finally {
        isTestingTelegram = false;
        testTelegramBtn.disabled = false;
      }
    })();
  });

  // Opt-in Seller Region checkboxes
  const inFlightRegionRequests = new Set<SellerRegionId>();

  for (const regionId of OPTIONAL_SELLER_REGION_IDS) {
    const checkbox = regionCheckboxes.get(regionId);
    if (!checkbox) {
      continue;
    }
    const region = SELLER_REGIONS[regionId];

    checkbox.addEventListener("change", () => {
      if (inFlightRegionRequests.has(regionId)) {
        checkbox.checked = currentConfig.enabledRegions.includes(regionId);
        return;
      }

      const wantsEnable = checkbox.checked;
      inFlightRegionRequests.add(regionId);
      checkbox.disabled = true;
      setInlineFeedback(regionFeedback, null, "");

      void (async () => {
        try {
          if (wantsEnable) {
            const result = await permissionsAdapter.enableSellerRegion(regionId);
            if (!result.granted) {
              checkbox.checked = false;
              currentConfig = result.config;
              setInlineFeedback(
                regionFeedback,
                "fail",
                `Permission denied for ${region.label} (${region.id}). Region was not enabled.`,
              );
              return;
            }
            checkbox.checked = true;
            currentConfig = result.config;
            setInlineFeedback(
              regionFeedback,
              "pass",
              `Enabled ${region.label} (${region.id}).`,
            );
          } else {
            currentConfig = await permissionsAdapter.disableSellerRegion(regionId);
            checkbox.checked = false;
            setInlineFeedback(
              regionFeedback,
              "pass",
              `Disabled ${region.label} (${region.id}).`,
            );
          }

          try {
            await runtime.sendMessage({ type: RUNTIME_COMMANDS.reconcilePermissions });
          } catch {
            // Service Worker wake-up is best-effort; storage listener also reconciles.
          }
        } catch (error: unknown) {
          checkbox.checked = currentConfig.enabledRegions.includes(regionId);
          const detail = error instanceof Error ? error.message : String(error);
          setInlineFeedback(
            regionFeedback,
            "fail",
            wantsEnable
              ? `Permission denied or unavailable for ${region.label} (${region.id}): ${sanitizeDiagnosticText(detail, currentConfig.telegramBotToken)}`
              : `Failed to update ${region.label} (${region.id}): ${sanitizeDiagnosticText(detail, currentConfig.telegramBotToken)}`,
          );
        } finally {
          inFlightRegionRequests.delete(regionId);
          checkbox.disabled = false;
        }
      })();
    });
  }

  // Track user edits so external storage sync does not clobber unsaved fields
  for (const binding of formFieldBindings) {
    binding.input.addEventListener(binding.eventType, () => {
      dirtyFields.add(binding.key);
    });
  }

  // Diagnostic log controls
  refreshLogBtn.addEventListener("click", () => {
    void refreshDiagnosticLog();
  });

  clearLogBtn.addEventListener("click", () => {
    void (async () => {
      const seq = ++diagnosticRefreshSeq;
      await storage.set(STORAGE_KEYS.diagnosticLog, []);
      if (seq !== diagnosticRefreshSeq) {
        return;
      }
      renderDiagnosticEntries([]);
    })();
  });

  // Live storage updates for config and diagnostic log
  const storageChangedArea =
    deps.storageOnChanged ??
    (typeof chrome !== "undefined" && chrome.storage?.onChanged
      ? chrome.storage.onChanged
      : undefined);

  const onStorageChanged = (
    changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
    areaName: string,
  ) => {
    if (areaName !== "local") {
      return;
    }
    if (STORAGE_KEYS.config in changes) {
      void (async () => {
        const refreshedConfig = await loadValidatedConfig(storage, { nowMs });
        currentConfig = refreshedConfig;
        syncFormFromConfig(refreshedConfig, { respectDirty: true });
      })();
    }
    if (STORAGE_KEYS.diagnosticLog in changes) {
      void refreshDiagnosticLog();
    }
  };
  storageChangedArea?.addListener(onStorageChanged);

  syncFormFromConfig(currentConfig);
  await refreshDiagnosticLog();

  return {
    getCurrentConfig: () => ({
      ...currentConfig,
      enabledRegions: [...currentConfig.enabledRegions],
    }),
    getRenderedDiagnosticEntries: () => [...renderedDiagnostics],
    refreshDiagnosticLog,
    dispose: () => {
      storageChangedArea?.removeListener?.(onStorageChanged);
    },
  };
}

if (
  typeof document !== "undefined" &&
  typeof chrome !== "undefined" &&
  typeof chrome.storage?.local !== "undefined" &&
  typeof chrome.runtime?.sendMessage === "function"
) {
  const bootOptions = () => {
    void initOptionsController();
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootOptions, { once: true });
  } else {
    bootOptions();
  }
}
