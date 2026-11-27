import { z } from "zod";
import { type AudioCue } from "../../adapters/chrome-offscreen.js";
import {
  createSellerRegionPermissionsAdapter,
  type ChromePermissionsApi,
  type ChromeScriptingApi,
  type SellerRegionPermissionsAdapter,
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
  scrubPiiText,
  SELLER_REGIONS,
  STORAGE_KEYS,
  TELEGRAM_BOT_TOKEN_REGEX,
  TELEGRAM_CHAT_ID_REGEX,
  TestTelegramResponseSchema,
  type DiagnosticLogEntry,
  type ExtensionConfig,
  type SellerRegionId,
  type TestTelegramResponse,
} from "../../core/contracts.js";
import { type WeekdayNumber } from "../../core/monitoring-schedule.js";
import { redactTelegramSecrets } from "../../core/telegram-client.js";
import { createDefaultDomDocument } from "../shared/dom-helpers.js";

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
  return scrubPiiText(redactTelegramSecrets(input, botToken), {
    replacement: "[REDACTED]",
    includeBuyerAndEmail: true,
  });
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
  targetEl: OptionsDomElement,
  errorEl: OptionsDomElement,
  message: string | undefined,
): void {
  if (!message) {
    errorEl.hidden = true;
    errorEl.textContent = "";
    targetEl.setAttribute("aria-invalid", "false");
    return;
  }
  errorEl.hidden = false;
  errorEl.textContent = message;
  targetEl.setAttribute("aria-invalid", "true");
}

function extractTelegramFailureMessage(
  parsed: TestTelegramResponse,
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

interface NumberFieldElements {
  group: OptionsDomElement;
  input: OptionsInputElement;
  errorEl: OptionsDomElement;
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
): NumberFieldElements {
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

const WEEKDAY_OPTIONS: ReadonlyArray<{
  day: WeekdayNumber;
  shortLabel: string;
  fullLabel: string;
}> = [
  { day: 1, shortLabel: "Mon", fullLabel: "Monday" },
  { day: 2, shortLabel: "Tue", fullLabel: "Tuesday" },
  { day: 3, shortLabel: "Wed", fullLabel: "Wednesday" },
  { day: 4, shortLabel: "Thu", fullLabel: "Thursday" },
  { day: 5, shortLabel: "Fri", fullLabel: "Friday" },
  { day: 6, shortLabel: "Sat", fullLabel: "Saturday" },
  { day: 0, shortLabel: "Sun", fullLabel: "Sunday" },
];

interface TimeFieldElements {
  group: OptionsDomElement;
  input: OptionsInputElement;
  errorEl: OptionsDomElement;
}

function buildTimeField(
  doc: OptionsDocument,
  options: {
    id: string;
    label: string;
    hint: string;
    placeholder: string;
  },
): TimeFieldElements {
  const group = doc.createElement("div");
  group.className = "field-group";

  const label = doc.createElement("label");
  label.className = "field-label";
  label.htmlFor = options.id;
  label.setAttribute("for", options.id);
  label.textContent = options.label;

  const input = doc.createElement("input");
  input.id = options.id;
  input.type = "text";
  input.className = "text-input";
  input.placeholder = options.placeholder;
  input.setAttribute("inputmode", "numeric");
  input.setAttribute("maxlength", "5");
  input.setAttribute("autocomplete", "off");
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

interface WeekdayChecklistElements {
  group: OptionsDomElement;
  checklistEl: OptionsDomElement;
  dayCheckboxes: Map<WeekdayNumber, OptionsInputElement>;
  errorEl: OptionsDomElement;
}

function buildWeekdayChecklistField(
  doc: OptionsDocument,
  options: {
    groupId: string;
    checkboxPrefix: string;
    label: string;
    hint: string;
  },
): WeekdayChecklistElements {
  const group = doc.createElement("div");
  group.className = "field-group";

  const label = doc.createElement("span");
  label.className = "field-label";
  label.textContent = options.label;

  const checklistEl = doc.createElement("div");
  checklistEl.id = options.groupId;
  checklistEl.className = "weekday-checklist";
  checklistEl.setAttribute("role", "group");
  checklistEl.setAttribute("aria-label", options.label);
  checklistEl.setAttribute("aria-invalid", "false");

  const dayCheckboxes = new Map<WeekdayNumber, OptionsInputElement>();
  for (const weekday of WEEKDAY_OPTIONS) {
    const chip = doc.createElement("label");
    chip.className = "weekday-chip";
    const checkboxId = `${options.checkboxPrefix}-${weekday.day}`;
    chip.htmlFor = checkboxId;
    chip.setAttribute("for", checkboxId);

    const checkbox = doc.createElement("input");
    checkbox.id = checkboxId;
    checkbox.type = "checkbox";
    checkbox.className = "weekday-checkbox";
    checkbox.value = String(weekday.day);
    checkbox.setAttribute("data-day", String(weekday.day));
    checkbox.setAttribute("aria-label", `${options.label}: ${weekday.fullLabel}`);

    const textEl = doc.createElement("span");
    textEl.className = "weekday-chip-text";
    textEl.textContent = weekday.shortLabel;

    doc.append(chip, checkbox, textEl);
    doc.append(checklistEl, chip);
    dayCheckboxes.set(weekday.day, checkbox);
  }

  const hint = doc.createElement("span");
  hint.className = "field-hint";
  hint.textContent = options.hint;

  const errorEl = doc.createElement("p");
  errorEl.id = `${options.groupId}-error`;
  errorEl.className = "field-error";
  errorEl.hidden = true;
  errorEl.setAttribute("role", "alert");

  doc.append(group, label, checklistEl, hint, errorEl);
  return { group, checklistEl, dayCheckboxes, errorEl };
}

function readSelectedWeekdays(
  dayCheckboxes: Map<WeekdayNumber, OptionsInputElement>,
): WeekdayNumber[] {
  const selected: WeekdayNumber[] = [];
  for (const [day, checkbox] of dayCheckboxes) {
    if (checkbox.checked) {
      selected.push(day);
    }
  }
  return selected.sort((left, right) => left - right);
}

interface TierScheduleSubcardElements {
  box: OptionsDomElement;
  modeHintEl: OptionsDomElement | null;
  windowFields: OptionsDomElement;
  daysField: WeekdayChecklistElements;
  startField: TimeFieldElements;
  endField: TimeFieldElements;
}

function buildTierScheduleSubcard(
  doc: OptionsDocument,
  options: {
    title: string;
    description: string;
    extraTopRow?: OptionsDomElement;
    modeHintId?: string;
    daysGroupId: string;
    daysCheckboxPrefix: string;
    daysLabel: string;
    daysHint: string;
    startTimeId: string;
    startPlaceholder: string;
    endTimeId: string;
    endPlaceholder: string;
  },
): TierScheduleSubcardElements {
  const box = doc.createElement("div");
  box.className = "schedule-subcard";

  const titleEl = doc.createElement("h3");
  titleEl.className = "schedule-subcard-title";
  titleEl.textContent = options.title;

  const descEl = doc.createElement("p");
  descEl.className = "section-description";
  descEl.textContent = options.description;

  const nodes: OptionsDomElement[] = [titleEl, descEl];
  if (options.extraTopRow) {
    nodes.push(options.extraTopRow);
  }

  let modeHintEl: OptionsDomElement | null = null;
  if (options.modeHintId) {
    modeHintEl = doc.createElement("p");
    modeHintEl.id = options.modeHintId;
    modeHintEl.className = "schedule-mode-hint";
    modeHintEl.setAttribute("role", "status");
    nodes.push(modeHintEl);
  }

  const daysField = buildWeekdayChecklistField(doc, {
    groupId: options.daysGroupId,
    checkboxPrefix: options.daysCheckboxPrefix,
    label: options.daysLabel,
    hint: options.daysHint,
  });

  const timeGrid = doc.createElement("div");
  timeGrid.className = "field-grid";
  const startField = buildTimeField(doc, {
    id: options.startTimeId,
    label: "Start time (HH:MM)",
    hint: `24-hour local time (e.g. ${options.startPlaceholder}).`,
    placeholder: options.startPlaceholder,
  });
  const endField = buildTimeField(doc, {
    id: options.endTimeId,
    label: "End time (HH:MM)",
    hint: `24-hour local time (e.g. ${options.endPlaceholder}); differs from start.`,
    placeholder: options.endPlaceholder,
  });
  doc.append(timeGrid, startField.group, endField.group);

  const windowFields = doc.createElement("div");
  windowFields.className = "schedule-window-fields";
  doc.append(windowFields, daysField.group, timeGrid);

  nodes.push(windowFields);
  doc.append(box, ...nodes);

  return {
    box,
    modeHintEl,
    windowFields,
    daysField,
    startField,
    endField,
  };
}

function buildScheduleCard(doc: OptionsDocument) {
  const card = doc.createElement("section");
  card.className = "card";

  const heading = doc.createElement("h2");
  heading.className = "section-heading";
  heading.textContent = "Monitoring Schedules";

  const desc = doc.createElement("p");
  desc.className = "section-description";
  desc.textContent =
    "Configure independent active weekdays and local 24-hour HH:MM windows for Instant Orders and Same Day Orders. Auto-refresh pauses only when both tiers are inactive.";

  const instantScheduleEnabledRow = buildSwitchRow(doc, {
    id: "instant-schedule-enabled",
    label: "Use custom schedule for Instant Orders",
    hint: "When off, Instant Orders run 24/7; when on, alerts run only during the selected days and hours.",
  });

  const instant = buildTierScheduleSubcard(doc, {
    title: "Instant Order Monitoring Schedule",
    description:
      "Optional schedule for Instant Courier orders. Leave custom schedule disabled to monitor Instant Orders 24/7.",
    extraTopRow: instantScheduleEnabledRow.row,
    modeHintId: "instant-schedule-mode-hint",
    daysGroupId: "instant-schedule-days",
    daysCheckboxPrefix: "instant-schedule-day",
    daysLabel: "Instant Order active weekdays",
    daysHint: "Select at least one weekday.",
    startTimeId: "instant-schedule-start-time",
    startPlaceholder: CONFIG_BOUNDS.instantSchedule.startTime,
    endTimeId: "instant-schedule-end-time",
    endPlaceholder: CONFIG_BOUNDS.instantSchedule.endTime,
  });

  const sameDayScheduleEnabledRow = buildSwitchRow(doc, {
    id: "same-day-schedule-enabled",
    label: "Use custom schedule for Same Day Orders",
    hint: "When off, Same Day Orders run 24/7; when on, alerts run only during the selected days and hours.",
  });

  const sameDay = buildTierScheduleSubcard(doc, {
    title: "Same Day Order Monitoring Schedule (Same Day Window)",
    description:
      "Optional schedule for Same Day Courier orders. Leave custom schedule disabled to monitor Same Day Orders 24/7.",
    extraTopRow: sameDayScheduleEnabledRow.row,
    modeHintId: "same-day-schedule-mode-hint",
    daysGroupId: "same-day-schedule-days",
    daysCheckboxPrefix: "same-day-schedule-day",
    daysLabel: "Same Day Order active weekdays",
    daysHint: "Select at least one weekday.",
    startTimeId: "same-day-start-time",
    startPlaceholder: CONFIG_BOUNDS.sameDaySchedule.startTime,
    endTimeId: "same-day-end-time",
    endPlaceholder: CONFIG_BOUNDS.sameDaySchedule.endTime,
  });

  doc.append(card, heading, desc, instant.box, sameDay.box);

  return {
    card,
    instantScheduleEnabledInput: instantScheduleEnabledRow.input,
    sameDayScheduleEnabledInput: sameDayScheduleEnabledRow.input,
    instant,
    sameDay,
  };
}

function buildHeaderSection(doc: OptionsDocument): OptionsDomElement {
  const header = doc.createElement("header");
  header.className = "options-header";

  const titleWrap = doc.createElement("div");
  const title = doc.createElement("h1");
  title.className = "options-title";
  title.textContent = "Shopee Seller Notifier Options";
  const subtitle = doc.createElement("p");
  subtitle.className = "options-subtitle";
  subtitle.textContent =
    "Configure Telegram delivery, refresh cadence, tier monitoring schedules, audio previews, regional permissions, and redacted diagnostics.";
  doc.append(titleWrap, title, subtitle);
  doc.append(header, titleWrap);
  return header;
}

function buildTelegramCard(doc: OptionsDocument) {
  const card = doc.createElement("section");
  card.className = "card";
  const heading = doc.createElement("h2");
  heading.className = "section-heading";
  heading.textContent = "Telegram Alerts";

  const telegramEnabledRow = buildSwitchRow(doc, {
    id: "telegram-enabled",
    label: "Enable Telegram alerts",
    hint: "Send Instant Order and Same Day Order alerts to your Telegram chat.",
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

  const actions = doc.createElement("div");
  actions.className = "actions-row";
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

  doc.append(actions, testTelegramBtn, testTelegramFeedback);
  doc.append(
    card,
    heading,
    telegramEnabledRow.row,
    tokenGroup,
    chatIdGroup,
    actions,
  );

  return {
    card,
    telegramEnabledInput: telegramEnabledRow.input,
    tokenInput,
    toggleTokenVisibilityBtn,
    tokenError,
    chatIdInput,
    chatIdError,
    testTelegramBtn,
    testTelegramFeedback,
  };
}

function buildTimingCard(doc: OptionsDocument) {
  const card = doc.createElement("section");
  card.className = "card";
  const heading = doc.createElement("h2");
  heading.className = "section-heading";
  heading.textContent = "Monitoring & Timing Guards";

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
  const sameDayEnabledRow = buildSwitchRow(doc, {
    id: "same-day-enabled",
    label: "Same Day Order alerts",
    hint: "Alert on paid To-Process Same Day orders during the Same Day Window.",
  });
  doc.append(
    monitoringToggleList,
    monitoringEnabledRow.row,
    instantOrderEnabledRow.row,
    sameDayEnabledRow.row,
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
  doc.append(timingGrid, refreshField.group, idleGuardField.group);
  doc.append(card, heading, monitoringToggleList, timingGrid);

  return {
    card,
    monitoringEnabledInput: monitoringEnabledRow.input,
    instantOrderEnabledInput: instantOrderEnabledRow.input,
    sameDayEnabledInput: sameDayEnabledRow.input,
    refreshField,
    idleGuardField,
  };
}

function buildAudioSubcard(
  doc: OptionsDocument,
  options: {
    title: string;
    volumeId: string;
    repeatsId: string;
    previewButtonId: string;
    previewButtonLabel: string;
    feedbackId: string;
  },
) {
  const box = doc.createElement("div");
  box.className = "audio-channel-card";
  const titleEl = doc.createElement("h3");
  titleEl.className = "audio-channel-title";
  titleEl.textContent = options.title;

  const grid = doc.createElement("div");
  grid.className = "field-grid";
  const volumeField = buildNumberField(doc, {
    id: options.volumeId,
    label: "Volume (%)",
    hint: `${CONFIG_BOUNDS.volume.min}–${CONFIG_BOUNDS.volume.max}%`,
    min: CONFIG_BOUNDS.volume.min,
    max: CONFIG_BOUNDS.volume.max,
  });
  const repeatsField = buildNumberField(doc, {
    id: options.repeatsId,
    label: "Repeat count",
    hint: `${CONFIG_BOUNDS.repeats.min}–${CONFIG_BOUNDS.repeats.max} repeats`,
    min: CONFIG_BOUNDS.repeats.min,
    max: CONFIG_BOUNDS.repeats.max,
  });
  doc.append(grid, volumeField.group, repeatsField.group);

  const previewRow = doc.createElement("div");
  previewRow.className = "actions-row";
  const previewBtn = doc.createElement("button");
  previewBtn.id = options.previewButtonId;
  previewBtn.type = "button";
  previewBtn.className = "btn btn-sm";
  previewBtn.textContent = options.previewButtonLabel;

  const feedbackEl = doc.createElement("p");
  feedbackEl.id = options.feedbackId;
  feedbackEl.className = "inline-feedback";
  feedbackEl.hidden = true;
  feedbackEl.setAttribute("role", "status");

  doc.append(previewRow, previewBtn, feedbackEl);
  doc.append(box, titleEl, grid, previewRow);

  return {
    box,
    volumeField,
    repeatsField,
    previewBtn,
    feedbackEl,
  };
}

function buildAudioCard(doc: OptionsDocument) {
  const card = doc.createElement("section");
  card.className = "card";
  const heading = doc.createElement("h2");
  heading.className = "section-heading";
  heading.textContent = "Desktop & Audio Alerts";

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

  const orderAudio = buildAudioSubcard(doc, {
    title: "Instant Order Audio",
    volumeId: "instant-order-volume",
    repeatsId: "instant-order-repeats",
    previewButtonId: "preview-instant-order-audio-btn",
    previewButtonLabel: "Preview Instant Order Audio",
    feedbackId: "preview-instant-order-audio-feedback",
  });

  const sameDayAudio = buildAudioSubcard(doc, {
    title: "Same Day Order Audio",
    volumeId: "same-day-order-volume",
    repeatsId: "same-day-order-repeats",
    previewButtonId: "preview-same-day-order-audio-btn",
    previewButtonLabel: "Preview Same Day Order Audio",
    feedbackId: "preview-same-day-order-audio-feedback",
  });

  doc.append(card, heading, alertChannelsList, orderAudio.box, sameDayAudio.box);

  return {
    card,
    desktopNotificationsInput: desktopNotificationsRow.input,
    audioAlertsInput: audioAlertsRow.input,
    orderAudio,
    sameDayAudio,
  };
}

function buildSaveCard(doc: OptionsDocument) {
  const card = doc.createElement("section");
  card.className = "card";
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
  doc.append(card, saveRow);

  return { card, saveSettingsBtn, saveFeedback };
}

function buildRegionsCard(doc: OptionsDocument) {
  const card = doc.createElement("section");
  card.className = "card";
  const heading = doc.createElement("h2");
  heading.className = "section-heading";
  heading.textContent = "Seller Regions (Opt-In Host Permissions)";
  const desc = doc.createElement("p");
  desc.className = "section-description";
  desc.textContent =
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

  doc.append(card, heading, desc, regionGrid, regionFeedback);

  return { card, regionCheckboxes, regionFeedback };
}

function buildDiagnosticCard(doc: OptionsDocument) {
  const card = doc.createElement("section");
  card.className = "card";
  const header = doc.createElement("div");
  header.className = "card-header";

  const titleWrap = doc.createElement("div");
  const heading = doc.createElement("h2");
  heading.className = "section-heading";
  heading.textContent = "Diagnostic Event & Error Log";
  const desc = doc.createElement("p");
  desc.className = "section-description";
  desc.textContent = `Retains up to ${DIAGNOSTIC_LOG_MAX_ENTRIES} recent entries with Bot Tokens and buyer PII redacted.`;
  doc.append(titleWrap, heading, desc);

  const actions = doc.createElement("div");
  actions.className = "diagnostic-meta-bar";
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

  doc.append(actions, diagnosticCountEl, refreshLogBtn, clearLogBtn);
  doc.append(header, titleWrap, actions);

  const diagnosticLogList = doc.createElement("div");
  diagnosticLogList.id = "diagnostic-log-list";
  diagnosticLogList.className = "diagnostic-log-list";
  doc.append(card, header, diagnosticLogList);

  return { card, diagnosticCountEl, refreshLogBtn, clearLogBtn, diagnosticLogList };
}

function renderDiagnosticEntryList(
  doc: OptionsDocument,
  diagnosticLogList: OptionsDomElement,
  diagnosticCountEl: OptionsDomElement,
  entries: DiagnosticLogEntry[],
  botToken: string,
): void {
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
    msgEl.textContent = sanitizeDiagnosticText(entry.message, botToken);

    doc.append(row, meta, msgEl);
    nodes.push(row);
  }

  doc.replaceChildren(diagnosticLogList, ...nodes);
}

function bindTokenVisibilityToggle(
  toggleBtn: OptionsButtonElement,
  tokenInput: OptionsInputElement,
): void {
  toggleBtn.addEventListener("click", () => {
    const currentlyMasked = tokenInput.type !== "text";
    tokenInput.type = currentlyMasked ? "text" : "password";
    tokenInput.setAttribute("type", tokenInput.type);
    toggleBtn.textContent = currentlyMasked ? "Hide" : "Show";
    toggleBtn.setAttribute("aria-pressed", currentlyMasked ? "true" : "false");
    toggleBtn.setAttribute(
      "aria-label",
      currentlyMasked ? "Hide Telegram Bot Token" : "Show Telegram Bot Token",
    );
  });
}

function bindAudioPreviewHandler(options: {
  cue: AudioCue;
  button: OptionsButtonElement;
  feedbackEl: OptionsDomElement;
  volumeInput: OptionsInputElement;
  volumeErrorEl: OptionsDomElement;
  repeatsInput: OptionsInputElement;
  repeatsErrorEl: OptionsDomElement;
  inFlightAudioPreviews: Set<AudioCue>;
  runtime: OptionsRuntimeApi;
  getBotToken: () => string;
}): void {
  options.button.addEventListener("click", () => {
    if (options.inFlightAudioPreviews.has(options.cue)) {
      return;
    }
    const volumeSchema =
      options.cue === "same-day-order"
        ? ExtensionConfigShape.sameDayOrderVolume
        : ExtensionConfigShape.instantOrderVolume;
    const repeatsSchema =
      options.cue === "same-day-order"
        ? ExtensionConfigShape.sameDayOrderRepeats
        : ExtensionConfigShape.instantOrderRepeats;

    const volumeParsed = volumeSchema.safeParse(
      parseIntegerInputValue(options.volumeInput.value),
    );
    const repeatsParsed = repeatsSchema.safeParse(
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

    options.inFlightAudioPreviews.add(options.cue);
    options.button.disabled = true;
    setInlineFeedback(options.feedbackEl, null, "");

    void (async () => {
      try {
        const response = await options.runtime.sendMessage({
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
          const detail = parsed.success
            ? (parsed.data.result?.error ??
              parsed.data.error ??
              "Audio preview failed.")
            : "Unexpected response while previewing audio.";
          setInlineFeedback(
            options.feedbackEl,
            "fail",
            sanitizeDiagnosticText(detail, options.getBotToken()),
          );
        }
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        setInlineFeedback(
          options.feedbackEl,
          "fail",
          sanitizeDiagnosticText(detail, options.getBotToken()),
        );
      } finally {
        options.inFlightAudioPreviews.delete(options.cue);
        options.button.disabled = false;
      }
    })();
  });
}

function bindTestTelegramHandler(options: {
  testTelegramBtn: OptionsButtonElement;
  testTelegramFeedback: OptionsDomElement;
  tokenInput: OptionsInputElement;
  tokenError: OptionsDomElement;
  chatIdInput: OptionsInputElement;
  chatIdError: OptionsDomElement;
  storage: LocalStorageAdapter;
  runtime: OptionsRuntimeApi;
  nowMs: () => number;
  dirtyFields: Set<keyof ExtensionConfig>;
  getCurrentConfig: () => ExtensionConfig;
  setCurrentConfig: (next: ExtensionConfig) => void;
  applyValidationErrors: (errors: ConfigValidationErrors) => void;
  refreshDiagnosticLog: () => Promise<void>;
}): void {
  let isTestingTelegram = false;
  options.testTelegramBtn.addEventListener("click", () => {
    if (isTestingTelegram) {
      return;
    }

    const tokenValue = options.tokenInput.value.trim();
    const chatIdValue = options.chatIdInput.value.trim();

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

    setFieldError(options.tokenInput, options.tokenError, tokenErrorMsg);
    setFieldError(options.chatIdInput, options.chatIdError, chatIdErrorMsg);

    if (tokenErrorMsg || chatIdErrorMsg) {
      setInlineFeedback(
        options.testTelegramFeedback,
        "fail",
        "Enter a valid Telegram Bot Token and Chat ID before sending a test message.",
      );
      return;
    }

    isTestingTelegram = true;
    options.testTelegramBtn.disabled = true;
    setInlineFeedback(options.testTelegramFeedback, null, "");

    void (async () => {
      try {
        const currentConfig = options.getCurrentConfig();
        if (
          tokenValue !== currentConfig.telegramBotToken ||
          chatIdValue !== currentConfig.telegramChatId
        ) {
          const savedCredentials = await updateValidatedConfig(
            options.storage,
            {
              telegramBotToken: tokenValue,
              telegramChatId: chatIdValue,
            },
            { nowMs: options.nowMs },
          );
          if (!savedCredentials.ok) {
            options.applyValidationErrors(savedCredentials.errors);
            setInlineFeedback(
              options.testTelegramFeedback,
              "fail",
              "Enter valid Telegram credentials before sending a test message.",
            );
            return;
          }
          options.setCurrentConfig(savedCredentials.config);
          options.dirtyFields.delete("telegramBotToken");
          options.dirtyFields.delete("telegramChatId");
        }

        const response = await options.runtime.sendMessage({
          type: RUNTIME_COMMANDS.testTelegram,
        });
        const parsed = TestTelegramResponseSchema.safeParse(response);
        if (parsed.success && parsed.data.ok) {
          setInlineFeedback(
            options.testTelegramFeedback,
            "pass",
            "Test Telegram message sent.",
          );
        } else if (parsed.success) {
          setInlineFeedback(
            options.testTelegramFeedback,
            "fail",
            extractTelegramFailureMessage(parsed.data, tokenValue),
          );
        } else {
          setInlineFeedback(
            options.testTelegramFeedback,
            "fail",
            "Unexpected response while testing Telegram delivery.",
          );
        }
        await options.refreshDiagnosticLog();
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        setInlineFeedback(
          options.testTelegramFeedback,
          "fail",
          sanitizeDiagnosticText(detail, tokenValue),
        );
      } finally {
        isTestingTelegram = false;
        options.testTelegramBtn.disabled = false;
      }
    })();
  });
}

function bindRegionCheckboxHandlers(options: {
  regionCheckboxes: Map<SellerRegionId, OptionsInputElement>;
  regionFeedback: OptionsDomElement;
  inFlightRegionRequests: Set<SellerRegionId>;
  permissionsAdapter: SellerRegionPermissionsAdapter;
  runtime: OptionsRuntimeApi;
  getCurrentConfig: () => ExtensionConfig;
  setCurrentConfig: (next: ExtensionConfig) => void;
}): void {
  for (const regionId of OPTIONAL_SELLER_REGION_IDS) {
    const checkbox = options.regionCheckboxes.get(regionId);
    if (!checkbox) {
      continue;
    }
    const region = SELLER_REGIONS[regionId];

    checkbox.addEventListener("change", () => {
      if (options.inFlightRegionRequests.has(regionId)) {
        checkbox.checked = options.getCurrentConfig().enabledRegions.includes(regionId);
        return;
      }

      const wantsEnable = checkbox.checked;
      options.inFlightRegionRequests.add(regionId);
      checkbox.disabled = true;
      setInlineFeedback(options.regionFeedback, null, "");

      void (async () => {
        try {
          if (wantsEnable) {
            const result = await options.permissionsAdapter.enableSellerRegion(regionId);
            if (!result.granted) {
              checkbox.checked = false;
              options.setCurrentConfig(result.config);
              setInlineFeedback(
                options.regionFeedback,
                "fail",
                `Permission denied for ${region.label} (${region.id}). Region was not enabled.`,
              );
              return;
            }
            checkbox.checked = true;
            options.setCurrentConfig(result.config);
            setInlineFeedback(
              options.regionFeedback,
              "pass",
              `Enabled ${region.label} (${region.id}).`,
            );
          } else {
            const updatedConfig =
              await options.permissionsAdapter.disableSellerRegion(regionId);
            options.setCurrentConfig(updatedConfig);
            checkbox.checked = false;
            setInlineFeedback(
              options.regionFeedback,
              "pass",
              `Disabled ${region.label} (${region.id}).`,
            );
          }

          try {
            await options.runtime.sendMessage({
              type: RUNTIME_COMMANDS.reconcilePermissions,
            });
          } catch {
            // Service Worker wake-up is best-effort; storage listener also reconciles.
          }
        } catch (error: unknown) {
          const currentConfig = options.getCurrentConfig();
          checkbox.checked = currentConfig.enabledRegions.includes(regionId);
          const detail = error instanceof Error ? error.message : String(error);
          setInlineFeedback(
            options.regionFeedback,
            "fail",
            wantsEnable
              ? `Permission denied or unavailable for ${region.label} (${region.id}): ${sanitizeDiagnosticText(detail, currentConfig.telegramBotToken)}`
              : `Failed to update ${region.label} (${region.id}): ${sanitizeDiagnosticText(detail, currentConfig.telegramBotToken)}`,
          );
        } finally {
          options.inFlightRegionRequests.delete(regionId);
          checkbox.disabled = false;
        }
      })();
    });
  }
}

function bindFormSubmitHandler(options: {
  form: OptionsFormElement;
  saveSettingsBtn: OptionsButtonElement;
  saveFeedback: OptionsDomElement;
  storage: LocalStorageAdapter;
  nowMs: () => number;
  dirtyFields: Set<keyof ExtensionConfig>;
  buildFormPatch: () => Record<string, unknown>;
  getCurrentConfig: () => ExtensionConfig;
  setCurrentConfig: (next: ExtensionConfig) => void;
  clearAllFieldErrors: () => void;
  applyValidationErrors: (errors: ConfigValidationErrors) => void;
  syncFormFromConfig: (config: ExtensionConfig) => void;
  refreshDiagnosticLog: () => Promise<void>;
}): void {
  let isSaving = false;
  options.form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (isSaving) {
      return;
    }

    const patch = options.buildFormPatch();
    const validation = validateConfigUpdate(patch, options.getCurrentConfig());
    if (!validation.ok) {
      options.applyValidationErrors(validation.errors);
      setInlineFeedback(
        options.saveFeedback,
        "fail",
        validation.errors._form ?? "Please fix the highlighted fields before saving.",
      );
      return;
    }

    isSaving = true;
    options.saveSettingsBtn.disabled = true;
    options.clearAllFieldErrors();
    setInlineFeedback(options.saveFeedback, null, "");

    void (async () => {
      try {
        const result = await updateValidatedConfig(options.storage, patch, {
          nowMs: options.nowMs,
        });
        if (!result.ok) {
          options.applyValidationErrors(result.errors);
          setInlineFeedback(
            options.saveFeedback,
            "fail",
            result.errors._form ?? "Please fix the highlighted fields before saving.",
          );
          await options.refreshDiagnosticLog();
          return;
        }
        options.setCurrentConfig(result.config);
        options.dirtyFields.clear();
        options.syncFormFromConfig(result.config);
        setInlineFeedback(options.saveFeedback, "pass", "Settings saved.");
        await options.refreshDiagnosticLog();
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        setInlineFeedback(
          options.saveFeedback,
          "fail",
          sanitizeDiagnosticText(detail, options.getCurrentConfig().telegramBotToken),
        );
      } finally {
        isSaving = false;
        options.saveSettingsBtn.disabled = false;
      }
    })();
  });
}

export async function initOptionsController(
  deps: OptionsControllerDeps = {},
): Promise<OptionsControllerHandle> {
  const doc = deps.document ?? createDefaultDomDocument(document);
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

  const header = buildHeaderSection(doc);
  const form = doc.createElement("form");
  form.id = "options-form";
  form.className = "options-form";
  form.noValidate = true;

  const telegram = buildTelegramCard(doc);
  const timing = buildTimingCard(doc);
  const schedule = buildScheduleCard(doc);
  const audio = buildAudioCard(doc);
  const save = buildSaveCard(doc);
  doc.append(form, telegram.card, timing.card, schedule.card, audio.card, save.card);

  const regions = buildRegionsCard(doc);
  const diagnostic = buildDiagnosticCard(doc);
  doc.replaceChildren(root, header, form, regions.card, diagnostic.card);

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
  const inFlightRegionRequests = new Set<SellerRegionId>();
  const inFlightAudioPreviews = new Set<AudioCue>();

  const fieldErrorEntries: Array<
    readonly [
      keyof ExtensionConfig,
      { input: OptionsDomElement; errorEl: OptionsDomElement },
    ]
  > = [
    ["telegramBotToken", { input: telegram.tokenInput, errorEl: telegram.tokenError }],
    ["telegramChatId", { input: telegram.chatIdInput, errorEl: telegram.chatIdError }],
    [
      "refreshIntervalSeconds",
      { input: timing.refreshField.input, errorEl: timing.refreshField.errorEl },
    ],
    [
      "idleGuardSeconds",
      { input: timing.idleGuardField.input, errorEl: timing.idleGuardField.errorEl },
    ],
    [
      "instantScheduleDays",
      {
        input: schedule.instant.daysField.checklistEl,
        errorEl: schedule.instant.daysField.errorEl,
      },
    ],
    [
      "instantScheduleStartTime",
      {
        input: schedule.instant.startField.input,
        errorEl: schedule.instant.startField.errorEl,
      },
    ],
    [
      "instantScheduleEndTime",
      {
        input: schedule.instant.endField.input,
        errorEl: schedule.instant.endField.errorEl,
      },
    ],
    [
      "sameDayScheduleDays",
      {
        input: schedule.sameDay.daysField.checklistEl,
        errorEl: schedule.sameDay.daysField.errorEl,
      },
    ],
    [
      "sameDayStartTime",
      {
        input: schedule.sameDay.startField.input,
        errorEl: schedule.sameDay.startField.errorEl,
      },
    ],
    [
      "sameDayEndTime",
      {
        input: schedule.sameDay.endField.input,
        errorEl: schedule.sameDay.endField.errorEl,
      },
    ],
    [
      "instantOrderVolume",
      {
        input: audio.orderAudio.volumeField.input,
        errorEl: audio.orderAudio.volumeField.errorEl,
      },
    ],
    [
      "instantOrderRepeats",
      {
        input: audio.orderAudio.repeatsField.input,
        errorEl: audio.orderAudio.repeatsField.errorEl,
      },
    ],
    [
      "sameDayOrderVolume",
      {
        input: audio.sameDayAudio.volumeField.input,
        errorEl: audio.sameDayAudio.volumeField.errorEl,
      },
    ],
    [
      "sameDayOrderRepeats",
      {
        input: audio.sameDayAudio.repeatsField.input,
        errorEl: audio.sameDayAudio.repeatsField.errorEl,
      },
    ],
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

  const instantScheduleEnabledInput = schedule.instantScheduleEnabledInput;
  const sameDayScheduleEnabledInput = schedule.sameDayScheduleEnabledInput;

  const formFieldBindings: Array<{
    key: keyof ExtensionConfig;
    input: OptionsInputElement;
    eventType: "input" | "change";
    applyToInput: (config: ExtensionConfig) => void;
  }> = [
    {
      key: "telegramEnabled",
      input: telegram.telegramEnabledInput,
      eventType: "change",
      applyToInput: (config) => {
        telegram.telegramEnabledInput.checked = config.telegramEnabled;
      },
    },
    {
      key: "telegramBotToken",
      input: telegram.tokenInput,
      eventType: "input",
      applyToInput: (config) => {
        telegram.tokenInput.value = config.telegramBotToken;
      },
    },
    {
      key: "telegramChatId",
      input: telegram.chatIdInput,
      eventType: "input",
      applyToInput: (config) => {
        telegram.chatIdInput.value = config.telegramChatId;
      },
    },
    {
      key: "monitoringEnabled",
      input: timing.monitoringEnabledInput,
      eventType: "change",
      applyToInput: (config) => {
        timing.monitoringEnabledInput.checked = config.monitoringEnabled;
      },
    },
    {
      key: "instantOrderEnabled",
      input: timing.instantOrderEnabledInput,
      eventType: "change",
      applyToInput: (config) => {
        timing.instantOrderEnabledInput.checked = config.instantOrderEnabled;
      },
    },
    {
      key: "sameDayEnabled",
      input: timing.sameDayEnabledInput,
      eventType: "change",
      applyToInput: (config) => {
        timing.sameDayEnabledInput.checked = config.sameDayEnabled;
      },
    },
    {
      key: "refreshIntervalSeconds",
      input: timing.refreshField.input,
      eventType: "input",
      applyToInput: (config) => {
        timing.refreshField.input.value = String(config.refreshIntervalSeconds);
      },
    },
    {
      key: "idleGuardSeconds",
      input: timing.idleGuardField.input,
      eventType: "input",
      applyToInput: (config) => {
        timing.idleGuardField.input.value = String(config.idleGuardSeconds);
      },
    },
    {
      key: "instantScheduleEnabled",
      input: instantScheduleEnabledInput,
      eventType: "change",
      applyToInput: (config) => {
        instantScheduleEnabledInput.checked = config.instantScheduleEnabled;
      },
    },
    {
      key: "instantScheduleStartTime",
      input: schedule.instant.startField.input,
      eventType: "input",
      applyToInput: (config) => {
        schedule.instant.startField.input.value = config.instantScheduleStartTime;
      },
    },
    {
      key: "instantScheduleEndTime",
      input: schedule.instant.endField.input,
      eventType: "input",
      applyToInput: (config) => {
        schedule.instant.endField.input.value = config.instantScheduleEndTime;
      },
    },
    {
      key: "sameDayScheduleEnabled",
      input: sameDayScheduleEnabledInput,
      eventType: "change",
      applyToInput: (config) => {
        sameDayScheduleEnabledInput.checked = config.sameDayScheduleEnabled;
      },
    },
    {
      key: "sameDayStartTime",
      input: schedule.sameDay.startField.input,
      eventType: "input",
      applyToInput: (config) => {
        schedule.sameDay.startField.input.value = config.sameDayStartTime;
      },
    },
    {
      key: "sameDayEndTime",
      input: schedule.sameDay.endField.input,
      eventType: "input",
      applyToInput: (config) => {
        schedule.sameDay.endField.input.value = config.sameDayEndTime;
      },
    },
    {
      key: "desktopNotificationsEnabled",
      input: audio.desktopNotificationsInput,
      eventType: "change",
      applyToInput: (config) => {
        audio.desktopNotificationsInput.checked = config.desktopNotificationsEnabled;
      },
    },
    {
      key: "audioAlertsEnabled",
      input: audio.audioAlertsInput,
      eventType: "change",
      applyToInput: (config) => {
        audio.audioAlertsInput.checked = config.audioAlertsEnabled;
      },
    },
    {
      key: "instantOrderVolume",
      input: audio.orderAudio.volumeField.input,
      eventType: "input",
      applyToInput: (config) => {
        audio.orderAudio.volumeField.input.value = String(config.instantOrderVolume);
      },
    },
    {
      key: "instantOrderRepeats",
      input: audio.orderAudio.repeatsField.input,
      eventType: "input",
      applyToInput: (config) => {
        audio.orderAudio.repeatsField.input.value = String(config.instantOrderRepeats);
      },
    },
    {
      key: "sameDayOrderVolume",
      input: audio.sameDayAudio.volumeField.input,
      eventType: "input",
      applyToInput: (config) => {
        audio.sameDayAudio.volumeField.input.value = String(config.sameDayOrderVolume);
      },
    },
    {
      key: "sameDayOrderRepeats",
      input: audio.sameDayAudio.repeatsField.input,
      eventType: "input",
      applyToInput: (config) => {
        audio.sameDayAudio.repeatsField.input.value = String(config.sameDayOrderRepeats);
      },
    },
  ];

  const dayChecklistBindings: Array<{
    key: "instantScheduleDays" | "sameDayScheduleDays";
    dayCheckboxes: Map<WeekdayNumber, OptionsInputElement>;
    getDays: (config: ExtensionConfig) => readonly number[];
  }> = [
    {
      key: "instantScheduleDays",
      dayCheckboxes: schedule.instant.daysField.dayCheckboxes,
      getDays: (config) => config.instantScheduleDays,
    },
    {
      key: "sameDayScheduleDays",
      dayCheckboxes: schedule.sameDay.daysField.dayCheckboxes,
      getDays: (config) => config.sameDayScheduleDays,
    },
  ];

  function syncTierScheduleModeIndicator(
    subcard: TierScheduleSubcardElements,
    customActive: boolean,
    scheduledHint: string,
  ): void {
    const stateAttr = customActive ? "true" : "false";
    subcard.windowFields.setAttribute("data-schedule-active", stateAttr);
    if (subcard.modeHintEl) {
      subcard.modeHintEl.setAttribute("data-schedule-active", stateAttr);
      subcard.modeHintEl.textContent = customActive
        ? scheduledHint
        : "Mode: Aktif 24/7 — aktifkan switch di atas agar hari & jam di bawah diberlakukan.";
    }
  }

  function syncInstantScheduleModeIndicator(): void {
    syncTierScheduleModeIndicator(
      schedule.instant,
      instantScheduleEnabledInput.checked,
      "Mode: Terjadwal — Instant Order hanya dipantau pada hari & jam di bawah.",
    );
  }

  function syncSameDayScheduleModeIndicator(): void {
    syncTierScheduleModeIndicator(
      schedule.sameDay,
      sameDayScheduleEnabledInput.checked,
      "Mode: Terjadwal — hanya aktif pada hari dan rentang jam yang dipilih.",
    );
  }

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

    syncInstantScheduleModeIndicator();
    syncSameDayScheduleModeIndicator();

    for (const dayGroup of dayChecklistBindings) {
      if (respectDirty && dirtyFields.has(dayGroup.key)) {
        continue;
      }
      const selectedDays = dayGroup.getDays(config);
      for (const [day, checkbox] of dayGroup.dayCheckboxes) {
        checkbox.checked = selectedDays.includes(day);
      }
    }

    for (const regionId of OPTIONAL_SELLER_REGION_IDS) {
      const checkbox = regions.regionCheckboxes.get(regionId);
      if (checkbox && (!respectDirty || !inFlightRegionRequests.has(regionId))) {
        checkbox.checked = config.enabledRegions.includes(regionId);
      }
    }
  }

  function buildFormPatch(): Record<string, unknown> {
    return {
      monitoringEnabled: timing.monitoringEnabledInput.checked,
      instantOrderEnabled: timing.instantOrderEnabledInput.checked,
      instantScheduleEnabled: instantScheduleEnabledInput.checked,
      instantScheduleDays: readSelectedWeekdays(schedule.instant.daysField.dayCheckboxes),
      instantScheduleStartTime: schedule.instant.startField.input.value.trim(),
      instantScheduleEndTime: schedule.instant.endField.input.value.trim(),
      sameDayEnabled: timing.sameDayEnabledInput.checked,
      sameDayScheduleEnabled: sameDayScheduleEnabledInput.checked,
      sameDayScheduleDays: readSelectedWeekdays(schedule.sameDay.daysField.dayCheckboxes),
      sameDayStartTime: schedule.sameDay.startField.input.value.trim(),
      sameDayEndTime: schedule.sameDay.endField.input.value.trim(),
      refreshIntervalSeconds: parseIntegerInputValue(timing.refreshField.input.value),
      idleGuardSeconds: parseIntegerInputValue(timing.idleGuardField.input.value),
      desktopNotificationsEnabled: audio.desktopNotificationsInput.checked,
      audioAlertsEnabled: audio.audioAlertsInput.checked,
      instantOrderVolume: parseIntegerInputValue(audio.orderAudio.volumeField.input.value),
      instantOrderRepeats: parseIntegerInputValue(audio.orderAudio.repeatsField.input.value),
      sameDayOrderVolume: parseIntegerInputValue(audio.sameDayAudio.volumeField.input.value),
      sameDayOrderRepeats: parseIntegerInputValue(audio.sameDayAudio.repeatsField.input.value),
      telegramEnabled: telegram.telegramEnabledInput.checked,
      telegramBotToken: telegram.tokenInput.value.trim(),
      telegramChatId: telegram.chatIdInput.value.trim(),
    };
  }

  function renderDiagnosticEntries(entries: DiagnosticLogEntry[]): void {
    renderedDiagnostics = entries;
    renderDiagnosticEntryList(
      doc,
      diagnostic.diagnosticLogList,
      diagnostic.diagnosticCountEl,
      entries,
      currentConfig.telegramBotToken,
    );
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

  bindTokenVisibilityToggle(telegram.toggleTokenVisibilityBtn, telegram.tokenInput);

  bindFormSubmitHandler({
    form,
    saveSettingsBtn: save.saveSettingsBtn,
    saveFeedback: save.saveFeedback,
    storage,
    nowMs,
    dirtyFields,
    buildFormPatch,
    getCurrentConfig: () => currentConfig,
    setCurrentConfig: (next) => {
      currentConfig = next;
    },
    clearAllFieldErrors,
    applyValidationErrors,
    syncFormFromConfig,
    refreshDiagnosticLog,
  });

  bindAudioPreviewHandler({
    cue: "instant-order",
    button: audio.orderAudio.previewBtn,
    feedbackEl: audio.orderAudio.feedbackEl,
    volumeInput: audio.orderAudio.volumeField.input,
    volumeErrorEl: audio.orderAudio.volumeField.errorEl,
    repeatsInput: audio.orderAudio.repeatsField.input,
    repeatsErrorEl: audio.orderAudio.repeatsField.errorEl,
    inFlightAudioPreviews,
    runtime,
    getBotToken: () => currentConfig.telegramBotToken,
  });

  bindAudioPreviewHandler({
    cue: "same-day-order",
    button: audio.sameDayAudio.previewBtn,
    feedbackEl: audio.sameDayAudio.feedbackEl,
    volumeInput: audio.sameDayAudio.volumeField.input,
    volumeErrorEl: audio.sameDayAudio.volumeField.errorEl,
    repeatsInput: audio.sameDayAudio.repeatsField.input,
    repeatsErrorEl: audio.sameDayAudio.repeatsField.errorEl,
    inFlightAudioPreviews,
    runtime,
    getBotToken: () => currentConfig.telegramBotToken,
  });

  bindTestTelegramHandler({
    testTelegramBtn: telegram.testTelegramBtn,
    testTelegramFeedback: telegram.testTelegramFeedback,
    tokenInput: telegram.tokenInput,
    tokenError: telegram.tokenError,
    chatIdInput: telegram.chatIdInput,
    chatIdError: telegram.chatIdError,
    storage,
    runtime,
    nowMs,
    dirtyFields,
    getCurrentConfig: () => currentConfig,
    setCurrentConfig: (next) => {
      currentConfig = next;
    },
    applyValidationErrors,
    refreshDiagnosticLog,
  });

  bindRegionCheckboxHandlers({
    regionCheckboxes: regions.regionCheckboxes,
    regionFeedback: regions.regionFeedback,
    inFlightRegionRequests,
    permissionsAdapter,
    runtime,
    getCurrentConfig: () => currentConfig,
    setCurrentConfig: (next) => {
      currentConfig = next;
    },
  });

  // Track user edits so external storage sync does not clobber unsaved fields
  for (const binding of formFieldBindings) {
    binding.input.addEventListener(binding.eventType, () => {
      dirtyFields.add(binding.key);
      if (binding.key === "instantScheduleEnabled") {
        syncInstantScheduleModeIndicator();
      } else if (binding.key === "sameDayScheduleEnabled") {
        syncSameDayScheduleModeIndicator();
      }
    });
  }
  for (const dayGroup of dayChecklistBindings) {
    for (const checkbox of dayGroup.dayCheckboxes.values()) {
      checkbox.addEventListener("change", () => {
        dirtyFields.add(dayGroup.key);
      });
    }
  }

  diagnostic.refreshLogBtn.addEventListener("click", () => {
    void refreshDiagnosticLog();
  });

  diagnostic.clearLogBtn.addEventListener("click", () => {
    void (async () => {
      const seq = ++diagnosticRefreshSeq;
      await storage.set(STORAGE_KEYS.diagnosticLog, []);
      if (seq !== diagnosticRefreshSeq) {
        return;
      }
      renderDiagnosticEntries([]);
    })();
  });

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
      instantScheduleDays: [...currentConfig.instantScheduleDays],
      sameDayScheduleDays: [...currentConfig.sameDayScheduleDays],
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
