import {
  BRIDGE_PROTOCOL_SOURCE,
  BRIDGE_PROTOCOL_VERSION,
} from "../core/bridge-protocol.js";

export { BRIDGE_PROTOCOL_SOURCE, BRIDGE_PROTOCOL_VERSION };

export interface InterceptedNetworkPayload {
  url: string;
  requestUrl: string;
  pageUrl: string;
  status: number;
  detectedAtMs: number;
  body?: unknown;
}

export interface MainBridgeEnvelope {
  source: typeof BRIDGE_PROTOCOL_SOURCE;
  protocolVersion: typeof BRIDGE_PROTOCOL_VERSION;
  kind: "network-intercept";
  payload: InterceptedNetworkPayload;
}

export interface MainWindowTarget {
  location: {
    href: string;
    origin: string;
  };
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface XhrInstanceLike {
  status: number;
  responseType?: string;
  responseText?: string;
  response?: unknown;
  responseURL?: string;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
  open(
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null,
  ): void;
  send(body?: unknown): void;
}

export interface XhrPrototypeLike {
  open(
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null,
  ): void;
  send(body?: unknown): void;
}

export interface MainInterceptorDependencies {
  windowTarget?: MainWindowTarget;
  xhrPrototype?: XhrPrototypeLike;
  nowMs?: () => number;
}

export interface MainInterceptorHandle {
  uninstall(): void;
}

const STATIC_ASSET_EXTENSION_PATTERN =
  /\.(?:js|mjs|css|map|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot)(?:$|\?)/i;

const SELLER_CENTER_HOST_PATTERN = /^seller\.shopee\.(?:co\.id|com\.my|sg|co\.th|vn|ph|tw|com\.br)$/i;

const installedWindows = new WeakSet<object>();

function resolveUrl(rawUrl: string, baseHref: string): string {
  try {
    return new URL(rawUrl, baseHref).toString();
  } catch {
    return rawUrl;
  }
}

function isSellerCenterApiCandidate(resolvedUrl: string, pageOrigin: string): boolean {
  if (STATIC_ASSET_EXTENSION_PATTERN.test(resolvedUrl)) {
    return false;
  }
  try {
    const parsed = new URL(resolvedUrl);
    if (parsed.origin === pageOrigin) {
      return true;
    }
    return SELLER_CENTER_HOST_PATTERN.test(parsed.hostname);
  } catch {
    return false;
  }
}

function isTrackedStatus(status: number): boolean {
  return status === 200 || status === 401 || status === 403;
}

function parseJsonOrText(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return "";
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return parsed;
    } catch {
      return rawText;
    }
  }
  return rawText;
}

function buildEnvelope(
  requestUrl: string,
  pageUrl: string,
  status: number,
  detectedAtMs: number,
  body: unknown,
): MainBridgeEnvelope {
  return {
    source: BRIDGE_PROTOCOL_SOURCE,
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    kind: "network-intercept",
    payload: {
      url: requestUrl,
      requestUrl,
      pageUrl,
      status,
      detectedAtMs,
      body,
    },
  };
}

function postEnvelopeSafely(
  windowTarget: MainWindowTarget,
  envelope: MainBridgeEnvelope,
): void {
  const targetOrigin = windowTarget.location.origin;
  if (!targetOrigin || targetOrigin === "null") {
    return;
  }
  try {
    windowTarget.postMessage(envelope, targetOrigin);
  } catch {
    // Never disrupt page execution if postMessage fails.
  }
}

function readXhrBody(xhr: XhrInstanceLike): unknown {
  const responseType = xhr.responseType ?? "";
  if (responseType === "json") {
    return xhr.response;
  }
  if (responseType === "" || responseType === "text") {
    if (typeof xhr.responseText === "string") {
      return parseJsonOrText(xhr.responseText);
    }
  }
  return undefined;
}

function getDefaultWindowTarget(): MainWindowTarget | undefined {
  if (typeof globalThis.window === "undefined") {
    return undefined;
  }
  return globalThis.window;
}

export function installMainInterceptor(
  deps: MainInterceptorDependencies = {},
): MainInterceptorHandle {
  const windowTarget = deps.windowTarget ?? getDefaultWindowTarget();
  if (!windowTarget) {
    return {
      uninstall() {},
    };
  }

  if (installedWindows.has(windowTarget)) {
    return {
      uninstall() {},
    };
  }
  installedWindows.add(windowTarget);

  const nowMs = deps.nowMs ?? (() => Date.now());

  const xhrProto =
    deps.xhrPrototype ??
    (typeof XMLHttpRequest !== "undefined" ? XMLHttpRequest.prototype : undefined);
  const originalOpen = xhrProto?.open;
  const originalSend = xhrProto?.send;
  const xhrRequestUrls = new WeakMap<object, string>();
  const attachedXhrInstances = new WeakSet<object>();

  if (xhrProto && originalOpen && originalSend) {
    xhrProto.open = function openPatched(
      this: XhrInstanceLike,
      method: string,
      url: string | URL,
      ...rest: [boolean?, (string | null)?, (string | null)?]
    ): void {
      try {
        xhrRequestUrls.set(this, resolveUrl(String(url), windowTarget.location.href));
      } catch {
        // Ignore URL tracking failure.
      }
      if (rest.length === 0) {
        originalOpen.call(this, method, url);
        return;
      }
      originalOpen.call(this, method, url, ...rest);
    };

    xhrProto.send = function sendPatched(this: XhrInstanceLike, body?: unknown): void {
      if (!attachedXhrInstances.has(this) && typeof this.addEventListener === "function") {
        attachedXhrInstances.add(this);
        const onLoad = () => {
          try {
            const candidateUrl =
              (typeof this.responseURL === "string" && this.responseURL.length > 0
                ? resolveUrl(this.responseURL, windowTarget.location.href)
                : xhrRequestUrls.get(this)) ?? windowTarget.location.href;

            if (
              isTrackedStatus(this.status) &&
              isSellerCenterApiCandidate(candidateUrl, windowTarget.location.origin)
            ) {
              const parsedBody = readXhrBody(this);
              postEnvelopeSafely(
                windowTarget,
                buildEnvelope(
                  candidateUrl,
                  windowTarget.location.href,
                  this.status,
                  Math.max(0, Math.trunc(nowMs())),
                  parsedBody,
                ),
              );
            }
          } catch {
            // Never disrupt page XHR handlers.
          }
        };
        this.addEventListener("load", onLoad);
      }
      originalSend.call(this, body);
    };
  }

  return {
    uninstall(): void {
      installedWindows.delete(windowTarget);
      if (xhrProto && originalOpen && originalSend) {
        xhrProto.open = originalOpen;
        xhrProto.send = originalSend;
      }
    },
  };
}

if (typeof globalThis.window !== "undefined") {
  installMainInterceptor();
}
