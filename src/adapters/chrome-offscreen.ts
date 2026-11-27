import { z } from "zod";
import type { LocalStorageAdapter } from "./chrome-storage.js";
import { appendDiagnosticLog } from "../core/config.js";
import { CONFIG_BOUNDS, type ExtensionConfig } from "../core/contracts.js";

export const OFFSCREEN_AUDIO_MESSAGE_TYPE = "ssn:offscreen-play-audio" as const;
export const OFFSCREEN_DOCUMENT_PATH = "src/offscreen/offscreen.html" as const;

export const AudioCueSchema = z.enum(["instant-order", "same-day-order"]);
export type AudioCue = z.infer<typeof AudioCueSchema>;

export const OffscreenPlayAudioCommandSchema = z.object({
  type: z.literal(OFFSCREEN_AUDIO_MESSAGE_TYPE),
  cue: AudioCueSchema,
  volume: z.number().min(0).max(1),
  repeatCount: z.number().int().min(CONFIG_BOUNDS.repeats.min).max(CONFIG_BOUNDS.repeats.max),
});
export type OffscreenPlayAudioCommand = z.infer<typeof OffscreenPlayAudioCommandSchema>;

export const OffscreenPlayAudioResponseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), error: z.string().min(1) }),
]);
export type OffscreenPlayAudioResponse = z.infer<typeof OffscreenPlayAudioResponseSchema>;

export interface ChromeOffscreenApi {
  hasDocument?: () => Promise<boolean>;
  createDocument(parameters: chrome.offscreen.CreateParameters): Promise<void>;
  closeDocument?: () => Promise<void>;
}

export interface ChromeRuntimeAudioMessenger {
  getURL(path: string): string;
  sendMessage(message: OffscreenPlayAudioCommand): Promise<unknown>;
  getContexts?: (filter: {
    contextTypes?: string[];
    documentUrls?: string[];
  }) => Promise<Array<{ contextType?: string; documentUrl?: string }>>;
}

export interface AudioPlayCueRequest {
  cue: AudioCue;
  volumePercent: number;
  repeatCount: number;
}

export type AudioAlertConfigSlice = Pick<
  ExtensionConfig,
  | "audioAlertsEnabled"
  | "instantOrderVolume"
  | "instantOrderRepeats"
  | "sameDayOrderVolume"
  | "sameDayOrderRepeats"
>;

export interface AudioPlaybackResult {
  ok: boolean;
  played: boolean;
  skippedReason?: "disabled" | "muted";
  error?: string;
}

export interface OffscreenAudioControllerDeps {
  offscreen?: ChromeOffscreenApi;
  runtime?: ChromeRuntimeAudioMessenger;
  storage?: LocalStorageAdapter;
  nowMs?: () => number;
  documentPath?: string;
  onError?: (errorMessage: string) => Promise<void> | void;
}

export interface OffscreenAudioController {
  ensureDocument(): Promise<void>;
  playCue(request: AudioPlayCueRequest): Promise<AudioPlaybackResult>;
  playForEvent(cue: AudioCue, config: AudioAlertConfigSlice): Promise<AudioPlaybackResult>;
}

const RuntimeContextsSchema = z.array(
  z.object({
    contextType: z.string().optional(),
    documentUrl: z.string().optional(),
  }),
);

function createDefaultChromeOffscreenApi(): ChromeOffscreenApi {
  return {
    hasDocument:
      typeof chrome !== "undefined" && typeof chrome.offscreen?.hasDocument === "function"
        ? () => chrome.offscreen.hasDocument()
        : undefined,
    createDocument: (parameters) => chrome.offscreen.createDocument(parameters),
    closeDocument:
      typeof chrome !== "undefined" && typeof chrome.offscreen?.closeDocument === "function"
        ? () => chrome.offscreen.closeDocument()
        : undefined,
  };
}

function createDefaultChromeRuntimeMessenger(): ChromeRuntimeAudioMessenger {
  const getContextsFn =
    typeof chrome !== "undefined" && chrome.runtime
      ? Reflect.get(chrome.runtime, "getContexts")
      : undefined;
  return {
    getURL: (path) => chrome.runtime.getURL(path),
    sendMessage: (message) => chrome.runtime.sendMessage(message),
    getContexts:
      typeof getContextsFn === "function"
        ? async (filter) => {
            const raw = await Promise.resolve(Reflect.apply(getContextsFn, chrome.runtime, [filter]));
            const parsed = RuntimeContextsSchema.safeParse(raw);
            return parsed.success ? parsed.data : [];
          }
        : undefined,
  };
}

function clampVolumePercent(volumePercent: number): number {
  if (!Number.isFinite(volumePercent)) {
    return CONFIG_BOUNDS.volume.default;
  }
  return Math.min(CONFIG_BOUNDS.volume.max, Math.max(CONFIG_BOUNDS.volume.min, volumePercent));
}

function clampRepeatCount(repeatCount: number): number {
  if (!Number.isFinite(repeatCount)) {
    return CONFIG_BOUNDS.repeats.min;
  }
  return Math.min(
    CONFIG_BOUNDS.repeats.max,
    Math.max(CONFIG_BOUNDS.repeats.min, Math.round(repeatCount)),
  );
}

export function createOffscreenAudioController(
  deps: OffscreenAudioControllerDeps = {},
): OffscreenAudioController {
  const offscreen = deps.offscreen ?? createDefaultChromeOffscreenApi();
  const runtime = deps.runtime ?? createDefaultChromeRuntimeMessenger();
  const nowMs = deps.nowMs ?? (() => Date.now());
  const documentPath = deps.documentPath ?? OFFSCREEN_DOCUMENT_PATH;

  let inFlightCreate: Promise<void> | null = null;

  async function hasActiveOffscreenDocument(): Promise<boolean> {
    if (typeof runtime.getContexts === "function") {
      const offscreenUrl = runtime.getURL(documentPath);
      const contexts = await runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"],
        documentUrls: [offscreenUrl],
      });
      if (contexts.length > 0) {
        return true;
      }
    }

    if (typeof offscreen.hasDocument === "function") {
      return offscreen.hasDocument();
    }

    return false;
  }

  async function ensureDocument(): Promise<void> {
    // Share one in-flight creation promise so concurrent alerts never call createDocument twice.
    if (inFlightCreate !== null) {
      return inFlightCreate;
    }

    const createPromise = (async () => {
      const exists = await hasActiveOffscreenDocument();
      if (exists) {
        return;
      }

      await offscreen.createDocument({
        url: documentPath,
        reasons: ["AUDIO_PLAYBACK"],
        justification: "Play built-in Shopee Seller Notifier alert audio cues.",
      });
    })();

    inFlightCreate = createPromise;
    try {
      await createPromise;
    } finally {
      if (inFlightCreate === createPromise) {
        inFlightCreate = null;
      }
    }
  }

  async function recordAudioError(errorMessage: string): Promise<void> {
    if (deps.storage) {
      const timestampMs = nowMs();
      try {
        await appendDiagnosticLog(deps.storage, {
          id: `audio-${timestampMs}-${Math.random().toString(36).slice(2, 8)}`,
          timestampMs,
          level: "error",
          category: "audio",
          message: `Offscreen audio playback failed: ${errorMessage}`,
        });
      } catch {
        // Never allow diagnostic persistence failure to block alert dispatch.
      }
    }

    if (deps.onError) {
      try {
        await deps.onError(errorMessage);
      } catch {
        // Isolate callback errors from caller alert channels.
      }
    }
  }

  async function playCue(request: AudioPlayCueRequest): Promise<AudioPlaybackResult> {
    const clampedVolume = clampVolumePercent(request.volumePercent);
    const normalizedVolume = Number((clampedVolume / 100).toFixed(4));
    if (normalizedVolume <= 0) {
      return { ok: true, played: false, skippedReason: "muted" };
    }

    const command: OffscreenPlayAudioCommand = {
      type: OFFSCREEN_AUDIO_MESSAGE_TYPE,
      cue: request.cue,
      volume: normalizedVolume,
      repeatCount: clampRepeatCount(request.repeatCount),
    };

    try {
      await ensureDocument();
      const rawResponse = await runtime.sendMessage(command);
      if (rawResponse !== undefined) {
        const parsedResponse = OffscreenPlayAudioResponseSchema.safeParse(rawResponse);
        if (!parsedResponse.success) {
          const message = "Invalid response payload from offscreen audio player.";
          await recordAudioError(message);
          return { ok: false, played: false, error: message };
        }
        if (!parsedResponse.data.ok) {
          await recordAudioError(parsedResponse.data.error);
          return { ok: false, played: false, error: parsedResponse.data.error };
        }
      }
      return { ok: true, played: true };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      await recordAudioError(errorMessage);
      return { ok: false, played: false, error: errorMessage };
    }
  }

  async function playForEvent(
    cue: AudioCue,
    config: AudioAlertConfigSlice,
  ): Promise<AudioPlaybackResult> {
    if (!config.audioAlertsEnabled) {
      return { ok: true, played: false, skippedReason: "disabled" };
    }

    const volumePercent =
      cue === "same-day-order" ? config.sameDayOrderVolume : config.instantOrderVolume;
    const repeatCount =
      cue === "same-day-order" ? config.sameDayOrderRepeats : config.instantOrderRepeats;

    return playCue({
      cue,
      volumePercent,
      repeatCount,
    });
  }

  return {
    ensureDocument,
    playCue,
    playForEvent,
  };
}
