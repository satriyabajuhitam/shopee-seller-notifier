export interface DesktopNotificationCreateOptions {
  type?: chrome.notifications.TemplateType;
  iconUrl?: string;
  title: string;
  message: string;
  contextMessage?: string;
  priority?: number;
  requireInteraction?: boolean;
  silent?: boolean;
  isClickable?: boolean;
}

export interface ChromeNotificationsApi {
  create(
    notificationId: string,
    options: chrome.notifications.NotificationOptions<true>,
    callback?: (notificationId: string) => void,
  ): Promise<string> | void;
  clear(
    notificationId: string,
    callback?: (wasCleared: boolean) => void,
  ): Promise<boolean> | void;
  onClicked?: {
    addListener(listener: (notificationId: string) => void): void;
    removeListener?(listener: (notificationId: string) => void): void;
  };
  onClosed?: {
    addListener(listener: (notificationId: string, byUser: boolean) => void): void;
    removeListener?(listener: (notificationId: string, byUser: boolean) => void): void;
  };
}

export interface DesktopNotificationsAdapter {
  create(notificationId: string, options: DesktopNotificationCreateOptions): Promise<string>;
  clear(notificationId: string): Promise<boolean>;
  onClicked(listener: (notificationId: string) => void): () => void;
  onClosed(listener: (notificationId: string, byUser: boolean) => void): () => void;
}

// 1x1 transparent PNG data URI fallback so chrome.notifications.create never fails when no icon asset is configured.
export const DEFAULT_NOTIFICATION_ICON_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value instanceof Promise ||
    (typeof value === "object" &&
      value !== null &&
      typeof Reflect.get(value, "then") === "function")
  );
}

function getLastRuntimeErrorMessage(): string | null {
  if (typeof chrome === "undefined") {
    return null;
  }
  const lastError = chrome.runtime?.lastError;
  if (!lastError) {
    return null;
  }
  return typeof lastError.message === "string" && lastError.message.length > 0
    ? lastError.message
    : "Chrome notifications API error";
}

function createDefaultChromeNotificationsApi(): ChromeNotificationsApi {
  return {
    create: (notificationId, options, callback) =>
      chrome.notifications.create(notificationId, options, callback),
    clear: (notificationId, callback) => chrome.notifications.clear(notificationId, callback),
    onClicked: chrome.notifications.onClicked,
    onClosed: chrome.notifications.onClosed,
  };
}

function bridgeCallbackOrPromise<T>(
  invoke: (callback: (result: T) => void) => Promise<T> | void,
  mapResult: (raw: T) => T,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const settleSuccess = (raw: T): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(mapResult(raw));
    };
    const settleError = (error: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    try {
      const maybePromise = invoke((callbackResult) => {
        const runtimeError = getLastRuntimeErrorMessage();
        if (runtimeError !== null) {
          settleError(new Error(runtimeError));
          return;
        }
        settleSuccess(callbackResult);
      });

      if (isPromiseLike<T>(maybePromise)) {
        Promise.resolve(maybePromise).then(settleSuccess, settleError);
      }
    } catch (error) {
      settleError(error);
    }
  });
}

export function createChromeNotificationsAdapter(
  api: ChromeNotificationsApi = createDefaultChromeNotificationsApi(),
  defaultIconUrl: string = DEFAULT_NOTIFICATION_ICON_URL,
): DesktopNotificationsAdapter {
  return {
    async create(notificationId: string, options: DesktopNotificationCreateOptions): Promise<string> {
      const chromeOptions: chrome.notifications.NotificationOptions<true> = {
        type: options.type ?? "basic",
        iconUrl: options.iconUrl ?? defaultIconUrl,
        title: options.title,
        message: options.message,
        ...(options.contextMessage !== undefined ? { contextMessage: options.contextMessage } : {}),
        ...(options.priority !== undefined ? { priority: options.priority } : {}),
        ...(options.requireInteraction !== undefined
          ? { requireInteraction: options.requireInteraction }
          : {}),
        ...(options.silent !== undefined ? { silent: options.silent } : {}),
        ...(options.isClickable !== undefined ? { isClickable: options.isClickable } : {}),
      };
      return bridgeCallbackOrPromise<string>(
        (callback) => api.create(notificationId, chromeOptions, callback),
        (createdId) => createdId || notificationId,
      );
    },

    async clear(notificationId: string): Promise<boolean> {
      return bridgeCallbackOrPromise<boolean>(
        (callback) => api.clear(notificationId, callback),
        (wasCleared) => Boolean(wasCleared),
      );
    },

    onClicked(listener: (notificationId: string) => void): () => void {
      if (!api.onClicked) {
        return () => {};
      }
      api.onClicked.addListener(listener);
      return () => {
        api.onClicked?.removeListener?.(listener);
      };
    },

    onClosed(listener: (notificationId: string, byUser: boolean) => void): () => void {
      if (!api.onClosed) {
        return () => {};
      }
      api.onClosed.addListener(listener);
      return () => {
        api.onClosed?.removeListener?.(listener);
      };
    },
  };
}
