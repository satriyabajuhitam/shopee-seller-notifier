import {
  OffscreenPlayAudioCommandSchema,
  type AudioCue,
  type OffscreenPlayAudioCommand,
  type OffscreenPlayAudioResponse,
} from "../adapters/chrome-offscreen.js";

export const AUDIO_ASSET_PATHS: Record<AudioCue, string> = {
  "instant-order": "audio/instant-order.wav",
  "same-day-order": "audio/same-day-order.wav",
};

export interface PlayableAudioElement {
  volume: number;
  currentTime: number;
  play(): Promise<void>;
  addEventListener(type: "ended" | "error", listener: () => void, options?: { once?: boolean }): void;
}

export interface OffscreenAudioPlayerDeps {
  createAudio?: (src: string) => PlayableAudioElement;
  getAssetUrl?: (assetPath: string) => string;
  repeatGapMs?: number;
}

export interface OffscreenAudioPlayer {
  playCommand(command: OffscreenPlayAudioCommand): Promise<OffscreenPlayAudioResponse>;
  handleMessage(message: unknown): Promise<OffscreenPlayAudioResponse | null>;
}

const DEFAULT_REPEAT_GAP_MS = 100;

function defaultCreateAudio(src: string): PlayableAudioElement {
  return new Audio(src);
}

function defaultGetAssetUrl(assetPath: string): string {
  if (typeof chrome !== "undefined" && typeof chrome.runtime?.getURL === "function") {
    return chrome.runtime.getURL(assetPath);
  }
  return assetPath;
}

function waitMs(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function playSingleAudioElement(
  createAudio: (src: string) => PlayableAudioElement,
  src: string,
  volume: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const audio = createAudio(src);
    audio.volume = volume;
    audio.currentTime = 0;

    let settled = false;
    audio.addEventListener(
      "ended",
      () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      },
      { once: true },
    );
    audio.addEventListener(
      "error",
      () => {
        if (!settled) {
          settled = true;
          reject(new Error(`Audio element failed to play asset: ${src}`));
        }
      },
      { once: true },
    );

    Promise.resolve(audio.play()).catch((error: unknown) => {
      if (!settled) {
        settled = true;
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

export function createOffscreenAudioPlayer(
  deps: OffscreenAudioPlayerDeps = {},
): OffscreenAudioPlayer {
  const createAudio = deps.createAudio ?? defaultCreateAudio;
  const getAssetUrl = deps.getAssetUrl ?? defaultGetAssetUrl;
  const repeatGapMs = deps.repeatGapMs ?? DEFAULT_REPEAT_GAP_MS;

  let playbackQueue: Promise<void> = Promise.resolve();

  async function executePlay(command: OffscreenPlayAudioCommand): Promise<OffscreenPlayAudioResponse> {
    if (command.volume <= 0) {
      return { ok: true };
    }

    const assetSrc = getAssetUrl(AUDIO_ASSET_PATHS[command.cue]);
    try {
      for (let index = 0; index < command.repeatCount; index += 1) {
        await playSingleAudioElement(createAudio, assetSrc, command.volume);
        if (index < command.repeatCount - 1) {
          await waitMs(repeatGapMs);
        }
      }
      return { ok: true };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return { ok: false, error: errorMessage };
    }
  }

  function playCommand(command: OffscreenPlayAudioCommand): Promise<OffscreenPlayAudioResponse> {
    const queued = playbackQueue.then(() => executePlay(command));
    playbackQueue = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  async function handleMessage(message: unknown): Promise<OffscreenPlayAudioResponse | null> {
    const parsed = OffscreenPlayAudioCommandSchema.safeParse(message);
    if (!parsed.success) {
      return null;
    }
    return playCommand(parsed.data);
  }

  return {
    playCommand,
    handleMessage,
  };
}

export function registerOffscreenAudioPlayer(deps: OffscreenAudioPlayerDeps = {}): () => void {
  if (typeof chrome === "undefined" || typeof chrome.runtime?.onMessage?.addListener !== "function") {
    return () => {};
  }

  const player = createOffscreenAudioPlayer(deps);
  const listener = (
    message: unknown,
    _sender: chrome.runtime.MessageSender,
    sendResponse: (response?: OffscreenPlayAudioResponse) => void,
  ): boolean => {
    const parsed = OffscreenPlayAudioCommandSchema.safeParse(message);
    if (!parsed.success) {
      return false;
    }
    void player
      .playCommand(parsed.data)
      .then((response) => {
        sendResponse(response);
      })
      .catch((error: unknown) => {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return true;
  };

  chrome.runtime.onMessage.addListener(listener);
  return () => {
    chrome.runtime.onMessage.removeListener(listener);
  };
}

// Auto-bind only when running inside an extension offscreen browser document.
if (
  typeof window !== "undefined" &&
  typeof document !== "undefined" &&
  typeof chrome !== "undefined" &&
  typeof chrome.runtime?.onMessage?.addListener === "function"
) {
  registerOffscreenAudioPlayer();
}
