import { z } from "zod";
import {
  BRIDGE_PROTOCOL_SOURCE,
  BRIDGE_PROTOCOL_VERSION,
  SellerRegionIdSchema,
  type SellerRegionId,
} from "../core/contracts.js";
import { extractSellerCenterRegion } from "../core/shopee-parser.js";

export const INTERCEPTED_PAYLOAD_RUNTIME_TYPE = "intercepted-payload" as const;
export const DOM_FALLBACK_RUNTIME_TYPE = "dom-fallback" as const;
export const USER_INTERACTION_RUNTIME_TYPE = "user-interaction" as const;

export const DEFAULT_INTERACTION_THROTTLE_MS = 1_000;
export const DEFAULT_DOM_SCAN_THROTTLE_MS = 2_000;

export const InterceptedPayloadSchema = z.object({
  url: z.string().optional(),
  pageUrl: z.string().optional(),
  requestUrl: z.string().optional(),
  status: z.number().int().optional(),
  regionId: z.string().optional(),
  detectedAtMs: z.number().int().nonnegative().optional(),
  body: z.unknown().optional(),
  payload: z.unknown().optional(),
});
export type InterceptedPayload = z.infer<typeof InterceptedPayloadSchema>;

export const MainBridgeEnvelopeSchema = z.object({
  source: z.literal(BRIDGE_PROTOCOL_SOURCE),
  protocolVersion: z.literal(BRIDGE_PROTOCOL_VERSION),
  kind: z.literal("network-intercept"),
  payload: InterceptedPayloadSchema,
});

export interface DomFallbackSnapshot {
  url: string;
  pageUrl: string;
  detectedAtMs: number;
  bannerText?: string;
  activeTab?: string;
  rows?: Array<{
    orderSn?: string;
    shippingService?: string;
    pickupSla?: string;
    itemSummary?: string;
    statusText?: string;
    text?: string;
  }>;
  pageText?: string;
}

export type IsolatedBridgeRuntimeMessage =
  | {
      source: typeof BRIDGE_PROTOCOL_SOURCE;
      protocolVersion: typeof BRIDGE_PROTOCOL_VERSION;
      type: typeof INTERCEPTED_PAYLOAD_RUNTIME_TYPE;
      payload: InterceptedPayload;
    }
  | {
      source: typeof BRIDGE_PROTOCOL_SOURCE;
      protocolVersion: typeof BRIDGE_PROTOCOL_VERSION;
      type: typeof DOM_FALLBACK_RUNTIME_TYPE;
      payload: DomFallbackSnapshot;
    }
  | {
      source: typeof BRIDGE_PROTOCOL_SOURCE;
      protocolVersion: typeof BRIDGE_PROTOCOL_VERSION;
      type: typeof USER_INTERACTION_RUNTIME_TYPE;
      timestampMs: number;
      pageUrl: string;
    };

export interface BridgeWindowTarget {
  location: {
    href: string;
    origin: string;
  };
  addEventListener(
    type: string,
    listener: (event: unknown) => void,
    useCapture?: boolean,
  ): void;
  removeEventListener(
    type: string,
    listener: (event: unknown) => void,
    useCapture?: boolean,
  ): void;
}

export interface BridgeElementLike {
  textContent: string | null;
  innerText?: string | null;
}

export interface BridgeDocumentTarget {
  body?: BridgeElementLike | unknown;
  addEventListener(
    type: string,
    listener: (event: unknown) => void,
    useCapture?: boolean,
  ): void;
  removeEventListener(
    type: string,
    listener: (event: unknown) => void,
    useCapture?: boolean,
  ): void;
  querySelector?(selector: string): BridgeElementLike | null;
  querySelectorAll?(selector: string): Iterable<BridgeElementLike>;
}

export interface MutationObserverLike {
  observe(target: unknown, options: { childList?: boolean; subtree?: boolean; characterData?: boolean }): void;
  disconnect(): void;
}

export interface IsolatedBridgeDependencies {
  windowTarget?: BridgeWindowTarget;
  documentTarget?: BridgeDocumentTarget;
  sendRuntimeMessage?: (message: IsolatedBridgeRuntimeMessage) => Promise<unknown> | void;
  createMutationObserver?: (callback: () => void) => MutationObserverLike;
  nowMs?: () => number;
  interactionThrottleMs?: number;
  domScanThrottleMs?: number;
}

export interface IsolatedBridgeHandle {
  destroy(): void;
  getLastInteractionAtMs(): number | null;
  scanDomSnapshot(): void;
}

const MessageEventEnvelopeShape = z.object({
  origin: z.string(),
  data: z.unknown(),
  source: z.unknown().optional(),
});

const BANNER_SELECTORS = [
  "[data-testid*='instant-banner']",
  "[data-testid*='lightning-banner']",
  "[class*='instant'][class*='banner']",
  "[class*='lightning'][class*='banner']",
  ".eds-alert__content",
  ".shopee-alert__content",
  "[role='alert']",
];

const ACTIVE_TAB_SELECTORS = [
  "[role='tab'][aria-selected='true']",
  ".eds-tabs__nav-tab.active",
  ".shopee-tabs__nav-tab--active",
];

const ORDER_ROW_SELECTORS = [
  "[data-testid*='order-item']",
  "[data-testid*='order-row']",
  ".order-item",
  ".order-list-item",
];

const ORDER_ROW_FALLBACK_SELECTORS = [
  "tr",
  "[role='row']",
  "[class*='order-item']",
  "[class*='order-card']",
  "[class*='eds-table__row']",
];

const DOM_ORDER_SN_CHECK_PATTERN = /(?:No\.?\s*Pesanan\s*:?\s*[A-Z0-9]{8,24}|\b\d{6}[A-Z0-9]{6,16}\b)/i;
const DOM_ORDER_SN_COUNT_PATTERN = /No\.?\s*Pesanan\s*:?\s*[A-Z0-9]{8,24}/gi;

function readElementText(el: unknown): string | undefined {
  if (typeof el !== "object" || el === null) {
    return undefined;
  }
  const innerText = Reflect.get(el, "innerText");
  if (typeof innerText === "string") {
    const trimmedInner = innerText.trim();
    if (trimmedInner.length > 0) {
      return trimmedInner;
    }
  }
  const textContent = Reflect.get(el, "textContent");
  if (typeof textContent === "string") {
    const trimmedContent = textContent.trim();
    if (trimmedContent.length > 0) {
      return trimmedContent;
    }
  }
  return undefined;
}

function defaultSendRuntimeMessage(message: IsolatedBridgeRuntimeMessage): Promise<unknown> {
  return chrome.runtime.sendMessage(message);
}

function safeForwardMessage(
  sendRuntimeMessage: (message: IsolatedBridgeRuntimeMessage) => Promise<unknown> | void,
  message: IsolatedBridgeRuntimeMessage,
): void {
  try {
    void Promise.resolve(sendRuntimeMessage(message)).catch(() => {
      // Ignore extension context invalidation or sleeping SW transient rejections.
    });
  } catch {
    // Ignore synchronous runtime transport errors.
  }
}

function readFirstMatchingText(
  doc: BridgeDocumentTarget,
  selectors: readonly string[],
): string | undefined {
  if (typeof doc.querySelector !== "function") {
    return undefined;
  }
  for (const selector of selectors) {
    try {
      const el = doc.querySelector(selector);
      const text = readElementText(el);
      if (text) {
        return text;
      }
    } catch {
      // Ignore selector syntax issues in lightweight environments.
    }
  }
  return undefined;
}

export function collectDomFallbackSnapshot(
  doc: BridgeDocumentTarget,
  pageUrl: string,
  detectedAtMs: number,
): DomFallbackSnapshot | null {
  const bannerText = readFirstMatchingText(doc, BANNER_SELECTORS);
  const activeTab = readFirstMatchingText(doc, ACTIVE_TAB_SELECTORS);

  const rows: Array<{ text: string }> = [];
  if (typeof doc.querySelectorAll === "function") {
    for (const selector of ORDER_ROW_SELECTORS) {
      try {
        for (const el of doc.querySelectorAll(selector)) {
          const text = readElementText(el);
          if (text) {
            rows.push({ text });
          }
          if (rows.length >= 25) {
            break;
          }
        }
      } catch {
        // Ignore querySelectorAll errors.
      }
      if (rows.length > 0) {
        break;
      }
    }

    if (rows.length === 0) {
      const seenRowTexts = new Set<string>();
      for (const selector of ORDER_ROW_FALLBACK_SELECTORS) {
        try {
          for (const el of doc.querySelectorAll(selector)) {
            const text = readElementText(el);
            if (!text || !DOM_ORDER_SN_CHECK_PATTERN.test(text)) {
              continue;
            }
            const snMatches = text.match(DOM_ORDER_SN_COUNT_PATTERN);
            if (snMatches && snMatches.length > 1) {
              continue;
            }
            if (!seenRowTexts.has(text)) {
              seenRowTexts.add(text);
              rows.push({ text });
            }
            if (rows.length >= 25) {
              break;
            }
          }
        } catch {
          // Ignore querySelectorAll errors.
        }
        if (rows.length > 0) {
          break;
        }
      }
    }
  }

  let pageText: string | undefined;
  if (rows.length === 0 && doc.body) {
    const rawBodyText = readElementText(doc.body);
    if (rawBodyText && DOM_ORDER_SN_CHECK_PATTERN.test(rawBodyText)) {
      pageText = rawBodyText.slice(0, 8_000);
    }
  }

  const isSigninRoute = /\/account\/signin/i.test(pageUrl);
  if (
    !isSigninRoute &&
    bannerText === undefined &&
    activeTab === undefined &&
    rows.length === 0 &&
    pageText === undefined
  ) {
    return null;
  }

  return {
    url: pageUrl,
    pageUrl,
    detectedAtMs,
    ...(bannerText !== undefined ? { bannerText } : {}),
    ...(activeTab !== undefined ? { activeTab } : {}),
    ...(rows.length > 0 ? { rows } : {}),
    ...(pageText !== undefined ? { pageText } : {}),
  };
}

function getDefaultWindow(): BridgeWindowTarget | undefined {
  if (typeof globalThis.window === "undefined") {
    return undefined;
  }
  return globalThis.window;
}

function getDefaultDocument(): BridgeDocumentTarget | undefined {
  if (typeof globalThis.document === "undefined") {
    return undefined;
  }
  return globalThis.document;
}

function extractWindowHostname(pageUrl: string): string | null {
  try {
    return new URL(pageUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isRelativeUrlPath(value: string): boolean {
  return value.trim().startsWith("/");
}

function isSameOriginUrl(candidateUrl: string, baseHref: string, expectedOrigin: string): boolean {
  try {
    const parsed = new URL(candidateUrl, baseHref);
    return parsed.origin === expectedOrigin;
  } catch {
    return false;
  }
}

function extractTargetSellerRegion(candidateUrl: string, baseHref: string): SellerRegionId | null {
  const httpsRegion = extractSellerCenterRegion(candidateUrl);
  if (httpsRegion) {
    return httpsRegion;
  }
  try {
    const parsed = new URL(candidateUrl, baseHref);
    const parsedRegion = SellerRegionIdSchema.safeParse(parsed.hostname.toLowerCase());
    return parsedRegion.success ? parsedRegion.data : null;
  } catch {
    return null;
  }
}

function sanitizeUntrustedMainPayload(
  payload: InterceptedPayload,
  windowHref: string,
  expectedOrigin: string,
): InterceptedPayload | null {
  const authoritativeRegionId = extractSellerCenterRegion(windowHref);
  const windowHostname = extractWindowHostname(windowHref);

  if (payload.pageUrl !== undefined) {
    if (
      payload.pageUrl.trim().length === 0 ||
      !isSameOriginUrl(payload.pageUrl, windowHref, expectedOrigin)
    ) {
      return null;
    }
  }

  if (payload.regionId !== undefined) {
    const normalizedPayloadRegion = payload.regionId.trim().toLowerCase();
    const expectedRegionOrHost = authoritativeRegionId ?? windowHostname;
    if (!expectedRegionOrHost || normalizedPayloadRegion !== expectedRegionOrHost) {
      return null;
    }
  }

  for (const candidateUrl of [payload.url, payload.requestUrl]) {
    if (candidateUrl === undefined) {
      continue;
    }
    const trimmed = candidateUrl.trim();
    if (trimmed.length === 0 || isRelativeUrlPath(trimmed)) {
      continue;
    }
    const targetRegion = extractTargetSellerRegion(trimmed, windowHref);
    if (targetRegion !== null && targetRegion !== authoritativeRegionId) {
      return null;
    }
  }

  const { regionId: _untrustedRegionId, ...restPayload } = payload;
  return {
    ...restPayload,
    pageUrl: windowHref,
    ...(authoritativeRegionId ? { regionId: authoritativeRegionId } : {}),
  };
}

export function installIsolatedBridge(
  deps: IsolatedBridgeDependencies = {},
): IsolatedBridgeHandle {
  const windowTarget = deps.windowTarget ?? getDefaultWindow();
  const documentTarget = deps.documentTarget ?? getDefaultDocument();
  if (!windowTarget || !documentTarget) {
    return {
      destroy() {},
      getLastInteractionAtMs: () => null,
      scanDomSnapshot() {},
    };
  }

  const sendRuntimeMessage = deps.sendRuntimeMessage ?? defaultSendRuntimeMessage;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const interactionThrottleMs =
    deps.interactionThrottleMs ?? DEFAULT_INTERACTION_THROTTLE_MS;
  const domScanThrottleMs = deps.domScanThrottleMs ?? DEFAULT_DOM_SCAN_THROTTLE_MS;

  let lastInteractionAtMs: number | null = null;
  let lastForwardedInteractionAtMs: number | null = null;
  let lastDomScanAtMs: number | null = null;
  let lastSnapshotSignature: string | null = null;

  const onWindowMessage = (rawEvent: unknown): void => {
    const parsedEvent = MessageEventEnvelopeShape.safeParse(rawEvent);
    if (!parsedEvent.success) {
      return;
    }

    const expectedOrigin = windowTarget.location.origin;
    if (
      !expectedOrigin ||
      expectedOrigin === "null" ||
      parsedEvent.data.origin !== expectedOrigin
    ) {
      return;
    }

    if (
      parsedEvent.data.source !== undefined &&
      parsedEvent.data.source !== null &&
      parsedEvent.data.source !== windowTarget
    ) {
      return;
    }

    const parsedEnvelope = MainBridgeEnvelopeSchema.safeParse(parsedEvent.data.data);
    if (!parsedEnvelope.success) {
      return;
    }

    const sanitizedPayload = sanitizeUntrustedMainPayload(
      parsedEnvelope.data.payload,
      windowTarget.location.href,
      expectedOrigin,
    );
    if (!sanitizedPayload) {
      return;
    }

    safeForwardMessage(sendRuntimeMessage, {
      source: BRIDGE_PROTOCOL_SOURCE,
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      type: INTERCEPTED_PAYLOAD_RUNTIME_TYPE,
      payload: sanitizedPayload,
    });
  };

  const onUserInteraction = (): void => {
    const currentMs = Math.max(0, Math.trunc(nowMs()));
    lastInteractionAtMs = currentMs;

    if (
      lastForwardedInteractionAtMs !== null &&
      currentMs >= lastForwardedInteractionAtMs &&
      currentMs - lastForwardedInteractionAtMs < interactionThrottleMs
    ) {
      return;
    }
    lastForwardedInteractionAtMs = currentMs;

    safeForwardMessage(sendRuntimeMessage, {
      source: BRIDGE_PROTOCOL_SOURCE,
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      type: USER_INTERACTION_RUNTIME_TYPE,
      timestampMs: currentMs,
      pageUrl: windowTarget.location.href,
    });
  };

  const scanDomSnapshot = (): void => {
    const currentMs = Math.max(0, Math.trunc(nowMs()));
    if (
      lastDomScanAtMs !== null &&
      currentMs - lastDomScanAtMs < domScanThrottleMs
    ) {
      return;
    }

    const snapshot = collectDomFallbackSnapshot(
      documentTarget,
      windowTarget.location.href,
      currentMs,
    );
    if (!snapshot) {
      return;
    }

    const signature = JSON.stringify({
      pageUrl: snapshot.pageUrl,
      activeTab: snapshot.activeTab,
      rows: snapshot.rows,
    });
    if (signature === lastSnapshotSignature) {
      return;
    }

    lastDomScanAtMs = currentMs;
    lastSnapshotSignature = signature;

    safeForwardMessage(sendRuntimeMessage, {
      source: BRIDGE_PROTOCOL_SOURCE,
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      type: DOM_FALLBACK_RUNTIME_TYPE,
      payload: snapshot,
    });
  };

  windowTarget.addEventListener("message", onWindowMessage);
  windowTarget.addEventListener("scroll", onUserInteraction, true);
  documentTarget.addEventListener("click", onUserInteraction);
  documentTarget.addEventListener("keydown", onUserInteraction);
  documentTarget.addEventListener("scroll", onUserInteraction, true);

  let observer: MutationObserverLike | null = null;
  const createObserver =
    deps.createMutationObserver ??
    (typeof MutationObserver !== "undefined"
      ? (callback: () => void): MutationObserverLike => new MutationObserver(callback)
      : undefined);

  const attachObserverIfReady = (): void => {
    if (observer || !createObserver || !documentTarget.body) {
      return;
    }
    observer = createObserver(() => {
      scanDomSnapshot();
    });
    observer.observe(documentTarget.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  };

  const onDomContentLoaded = (): void => {
    attachObserverIfReady();
    scanDomSnapshot();
  };

  if (createObserver) {
    if (documentTarget.body) {
      attachObserverIfReady();
      scanDomSnapshot();
    } else {
      documentTarget.addEventListener("DOMContentLoaded", onDomContentLoaded);
    }
  }

  return {
    destroy(): void {
      windowTarget.removeEventListener("message", onWindowMessage);
      windowTarget.removeEventListener("scroll", onUserInteraction, true);
      documentTarget.removeEventListener("click", onUserInteraction);
      documentTarget.removeEventListener("keydown", onUserInteraction);
      documentTarget.removeEventListener("scroll", onUserInteraction, true);
      documentTarget.removeEventListener("DOMContentLoaded", onDomContentLoaded);
      observer?.disconnect();
    },
    getLastInteractionAtMs(): number | null {
      return lastInteractionAtMs;
    },
    scanDomSnapshot,
  };
}

if (typeof globalThis.window !== "undefined" && typeof globalThis.document !== "undefined") {
  installIsolatedBridge();
}
