/**
 * seedance.ts: the final-take step. Sends a start frame and a motion prompt to a
 * Seedance model on OpenRouter, using the same async video API as mischief.
 *
 * Only submit is different from mischief (another model, more durations and
 * resolutions, optional audio). poll() and download() come from the shared
 * client unchanged, so retries and the key handling stay in one place.
 *
 * Seedance is billed in video tokens: width x height x 24 fps x seconds / 1024
 * (OpenRouter's model pages). The rates below are from GET /api/v1/videos/models
 * on 2026-12-01. The completed job reports the real cost in usage.cost.
 */

import {
  MischiefError,
  OPENROUTER_BASE_URL,
  download,
  poll,
  toImageUrl,
  type ClientOptions,
  type VideoJob,
} from "../mischief.ts";

export const DEFAULT_FINAL_MODEL = "bytedance/seedance-2.0";

export type FinalResolution = "480p" | "720p" | "1080p";

interface SeedanceModel {
  durations: readonly number[];
  resolutions: readonly FinalResolution[];
  /** USD per video token, by resolution. */
  usdPerToken: Partial<Record<FinalResolution, number>>;
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** Seedance models on OpenRouter that take a first_frame image and 16:9 output. */
export const SEEDANCE_MODELS: Record<string, SeedanceModel> = {
  "bytedance/seedance-2.0": {
    durations: range(4, 15),
    resolutions: ["480p", "720p", "1080p"],
    usdPerToken: { "480p": 0.000007, "720p": 0.000007, "1080p": 0.0000077 },
  },
  "bytedance/seedance-2.0-fast": {
    durations: range(4, 15),
    resolutions: ["480p", "720p"],
    usdPerToken: { "480p": 0.0000056, "720p": 0.0000056 },
  },
  "bytedance/seedance-2.0-mini": {
    durations: range(4, 15),
    resolutions: ["480p", "720p"],
    usdPerToken: { "480p": 0.0000035, "720p": 0.0000035 },
  },
  "bytedance/seedance-2.5": {
    durations: range(4, 30),
    resolutions: ["480p", "720p", "1080p"],
    usdPerToken: { "480p": 0.0000107, "720p": 0.0000107, "1080p": 0.0000117 },
  },
  "bytedance/seedance-2.5-flash": {
    durations: range(4, 30),
    resolutions: ["480p", "720p"],
    usdPerToken: { "480p": 0.000007, "720p": 0.000007 },
  },
};

/** 16:9 output sizes, as listed in supported_sizes. */
const SIZE_16x9: Record<FinalResolution, [number, number]> = {
  "480p": [854, 480],
  "720p": [1280, 720],
  "1080p": [1920, 1080],
};

export interface FinalRequest {
  /** The same start frame the draft used: a path, https URL, data URL or bytes. */
  image: string | Uint8Array;
  /** The same motion prompt the draft used. */
  prompt: string;
  model?: string;
  duration?: number;
  resolution?: FinalResolution;
  /** Leave undefined to use the model's default (Seedance: audio on). Same price either way. */
  audio?: boolean;
}

/** Estimated cost in USD, or null for a model not in the table. */
export function estimateFinalCostUsd(model: string, duration: number, resolution: FinalResolution): number | null {
  const rate = SEEDANCE_MODELS[model]?.usdPerToken[resolution];
  if (rate === undefined) return null;
  const [w, h] = SIZE_16x9[resolution];
  const tokens = (w * h * 24 * duration) / 1024;
  return Math.round(tokens * rate * 10_000) / 10_000;
}

export function validateFinal(req: FinalRequest): void {
  const model = req.model ?? DEFAULT_FINAL_MODEL;
  if (!req.prompt?.trim()) throw new MischiefError("The final take needs the motion prompt from the draft.");
  if (req.image === undefined || req.image === "") throw new MischiefError("The final take needs the draft's start frame.");
  const spec = SEEDANCE_MODELS[model];
  if (!spec) return; // Unknown model: let the API validate it, it returns a free 400.
  if (req.duration !== undefined && !spec.durations.includes(req.duration)) {
    throw new MischiefError(`${model} takes ${spec.durations[0]} to ${spec.durations.at(-1)} seconds, got ${req.duration}.`);
  }
  if (req.resolution !== undefined && !spec.resolutions.includes(req.resolution)) {
    throw new MischiefError(`${model} takes ${spec.resolutions.join(", ")}, got ${req.resolution}.`);
  }
}

/** Builds the request body. The only place that knows the Seedance body shape. */
export async function finalBody(req: FinalRequest) {
  return {
    model: req.model ?? DEFAULT_FINAL_MODEL,
    prompt: req.prompt,
    duration: req.duration ?? 5,
    resolution: req.resolution ?? "720p",
    aspect_ratio: "16:9",
    ...(req.audio === undefined ? {} : { generate_audio: req.audio }),
    frame_images: [
      { type: "image_url", image_url: { url: await toImageUrl(req.image) }, frame_type: "first_frame" },
    ],
  };
}

/** Starts a paid Seedance generation. Never retried automatically. */
export async function submitFinal(req: FinalRequest, opts: ClientOptions = {}): Promise<VideoJob> {
  validateFinal(req);
  const apiKey = opts.apiKey ?? process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new MischiefError("OPENROUTER_API_KEY is not set. Copy .env.example to .env and add your key.", undefined, undefined, undefined, "prepare");
  const url = new URL("/api/v1/videos", opts.baseUrl ?? process.env.OPENROUTER_BASE_URL ?? OPENROUTER_BASE_URL);
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      "X-Title": "mischief-short-film",
    },
    body: JSON.stringify(await finalBody(req)),
    signal: opts.signal,
  });
  if (!res.ok) {
    const text = await res.text();
    let message = text.slice(0, 500);
    try {
      message = JSON.parse(text)?.error?.message ?? message;
    } catch {}
    throw new MischiefError(`OpenRouter ${res.status} on POST /api/v1/videos: ${message}`, res.status, text, undefined, "submit");
  }
  return (await res.json()) as VideoJob;
}

export { poll, download };
