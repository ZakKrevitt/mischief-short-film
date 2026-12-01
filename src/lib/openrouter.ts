/**
 * openrouter.ts: the non-video OpenRouter calls a multimodal pipeline needs, with
 * cost and wall time on every one. Dependency-free (Node 20.12+ fetch).
 *
 *   chatJson()     /api/v1/chat/completions       a plan as JSON from a chat model
 *   image()        /api/v1/chat/completions       a 16:9 still from an image model
 *   speech()       /api/v1/audio/speech           narration (OpenAI-compatible TTS)
 *   transcribe()   /api/v1/audio/transcriptions   text with segment and word timestamps
 *   music()        /api/v1/chat/completions       a Lyria clip, streamed as audio chunks
 *
 * Every call here is paid and is never retried automatically. Errors are
 * MischiefErrors tagged with phase "submit" (or "prepare" before any request), so
 * billingOutcome(), shouldStopBatch() and createBatchGuard() from src/mischief.ts
 * work on them unchanged: a 4xx is not billed, a 5xx or a network error may be.
 */

import { MischiefError, OPENROUTER_BASE_URL } from "../mischief.ts";
import { decodeChunks, parseSse, sniffAudio, wrapPcm } from "./audio.ts";
import { estimateUsd } from "./prices.ts";

export interface CallOptions {
  /** Defaults to process.env.OPENROUTER_API_KEY. */
  apiKey?: string;
  /** Defaults to process.env.OPENROUTER_BASE_URL, then https://openrouter.ai. Tests point it at a fake. */
  baseUrl?: string;
  signal?: AbortSignal;
  /** Sent as X-Title, so the calls are easy to find in your OpenRouter activity. */
  title?: string;
}

/** What one paid call returned, what it cost and how long it took. */
export interface Paid<T> {
  value: T;
  model: string;
  /** usage.cost from OpenRouter, or null when it was not reported. */
  costUsd: number | null;
  /** From the price table in prices.ts, or null for a model not in it. */
  estimatedCostUsd: number | null;
  wallTimeMs: number;
  generationId?: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | unknown[];
}

export const baseUrlOf = (opts: CallOptions) => opts.baseUrl ?? process.env.OPENROUTER_BASE_URL ?? OPENROUTER_BASE_URL;

function apiKeyOf(opts: CallOptions): string {
  const key = opts.apiKey ?? process.env.OPENROUTER_API_KEY;
  if (!key) {
    throw new MischiefError("OPENROUTER_API_KEY is not set. Copy .env.example to .env and add your key.", undefined, undefined, undefined, "prepare");
  }
  return key;
}

/** One POST. Never retried: the caller decides, because it may have been billed. */
async function post(opts: CallOptions, path: string, body: unknown): Promise<Response> {
  const key = apiKeyOf(opts);
  const url = new URL(path, baseUrlOf(opts));
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "X-Title": opts.title ?? "mischief-kit",
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
  } catch (err) {
    throw new MischiefError(
      `Network error on POST ${url.pathname}: ${err instanceof Error ? err.message : String(err)}. It may have reached OpenRouter: check https://openrouter.ai/activity before running it again.`,
      undefined, undefined, undefined, "submit", { cause: err },
    );
  }
  if (!res.ok) {
    const text = await res.text();
    let message = text.slice(0, 500);
    try {
      message = JSON.parse(text)?.error?.message ?? message;
    } catch {}
    const maybe = res.status >= 500 ? " It may have been billed: check https://openrouter.ai/activity before running it again." : "";
    throw new MischiefError(`OpenRouter ${res.status} on POST ${url.pathname}: ${message}${maybe}`, res.status, text, undefined, "submit");
  }
  return res;
}

const costOf = (payload: any): number | null => (typeof payload?.usage?.cost === "number" ? payload.usage.cost : null);

// Chat

/**
 * Asks a chat model for JSON and parses it. Uses response_format json_object, and
 * also strips a ``` fence in case a model wraps its answer anyway.
 */
export async function chatJson<T = unknown>(
  req: { model: string; messages: ChatMessage[]; temperature?: number },
  opts: CallOptions = {},
): Promise<Paid<T>> {
  const started = Date.now();
  const res = await post(opts, "/api/v1/chat/completions", {
    model: req.model,
    messages: req.messages,
    response_format: { type: "json_object" },
    ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
    usage: { include: true },
  });
  const payload = (await res.json()) as any;
  if (payload.error) throw new MischiefError(`Chat failed: ${payload.error.message ?? JSON.stringify(payload.error)}`, undefined, undefined, undefined, "download");
  const text = String(payload.choices?.[0]?.message?.content ?? "");
  return {
    value: parseJsonReply<T>(text),
    model: req.model,
    costUsd: costOf(payload),
    estimatedCostUsd: null,
    wallTimeMs: Date.now() - started,
    generationId: payload.id,
  };
}

export function parseJsonReply<T>(text: string): T {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced ? fenced[1]! : text).trim();
  try {
    return JSON.parse(body) as T;
  } catch {
    // Some models add a sentence before the JSON: take the outermost object.
    const start = body.indexOf("{");
    const end = body.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(body.slice(start, end + 1)) as T;
    throw new MischiefError(`The chat model did not return JSON. It said: ${text.slice(0, 300)}`, undefined, undefined, undefined, "download");
  }
}

// Images

export interface ImageOut {
  bytes: Uint8Array;
  ext: "png" | "jpg" | "webp";
}

/** One still from an image model on /api/v1/chat/completions, 16:9 by default. */
export async function image(
  req: { model: string; prompt: string; aspectRatio?: string; imageSize?: string },
  opts: CallOptions = {},
): Promise<Paid<ImageOut>> {
  const started = Date.now();
  const res = await post(opts, "/api/v1/chat/completions", {
    model: req.model,
    messages: [{ role: "user", content: req.prompt }],
    modalities: ["image", "text"],
    image_config: { aspect_ratio: req.aspectRatio ?? "16:9", ...(req.imageSize ? { image_size: req.imageSize } : {}) },
    usage: { include: true },
  });
  const payload = (await res.json()) as any;
  return {
    value: firstImage(payload),
    model: req.model,
    costUsd: costOf(payload),
    estimatedCostUsd: estimateUsd(req.model, { images: 1 }),
    wallTimeMs: Date.now() - started,
    generationId: payload.id,
  };
}

export function firstImage(payload: any): ImageOut {
  if (payload?.error) throw new MischiefError(`Image generation failed: ${payload.error.message ?? JSON.stringify(payload.error)}`, undefined, undefined, undefined, "download");
  for (const choice of payload?.choices ?? []) {
    for (const img of choice?.message?.images ?? []) {
      const url: string = img?.image_url?.url ?? "";
      const m = url.match(/^data:image\/(png|jpe?g|webp);base64,(.+)$/);
      if (m) return { bytes: new Uint8Array(Buffer.from(m[2]!, "base64")), ext: m[1] === "png" ? "png" : m[1] === "webp" ? "webp" : "jpg" };
    }
  }
  const text = payload?.choices?.[0]?.message?.content;
  throw new MischiefError(`The image model returned no image. Text it sent: ${String(text ?? "(none)").slice(0, 300)}`, undefined, undefined, undefined, "download");
}

// Speech

export interface AudioOut {
  bytes: Uint8Array;
  ext: "mp3" | "wav" | "flac" | "ogg" | "m4a";
}

/**
 * Text to speech on /api/v1/audio/speech (OpenAI compatible). The response is raw
 * audio bytes, not JSON, so the cost is not in it: it is estimated from the
 * per-character price, then read from /api/v1/generation when that answers.
 * response_format "pcm" comes back headerless and is wrapped as WAV at pcmRate.
 */
export async function speech(
  req: { model: string; input: string; voice?: string; format?: "mp3" | "pcm" | "wav"; instructions?: string; speed?: number; pcmRate?: number },
  opts: CallOptions = {},
): Promise<Paid<AudioOut>> {
  if (!req.input.trim()) throw new MischiefError("Speech needs some text.", undefined, undefined, undefined, "prepare");
  const started = Date.now();
  const format = req.format ?? "mp3";
  const res = await post(opts, "/api/v1/audio/speech", {
    model: req.model,
    input: req.input,
    ...(req.voice ? { voice: req.voice } : {}),
    response_format: format,
    ...(req.instructions ? { instructions: req.instructions } : {}),
    ...(req.speed === undefined ? {} : { speed: req.speed }),
  });
  const raw = new Uint8Array(await res.arrayBuffer());
  // A 200 with a JSON body is an error, not audio: headerless PCM would otherwise
  // swallow it and the error bytes would be cached as sound. A leading "{" alone is
  // not enough (PCM starts with that byte about 1 time in 256): it must parse.
  const jsonType = (res.headers.get("content-type") ?? "").includes("json");
  if (jsonType || raw[0] === 0x7b) {
    let body: any;
    try {
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch {}
    if (body !== undefined || jsonType) {
      const message = body !== undefined ? (body?.error?.message ?? JSON.stringify(body?.error ?? body)) : new TextDecoder().decode(raw.subarray(0, 500));
      throw new MischiefError(`Speech failed: ${message}`, undefined, undefined, undefined, "download");
    }
  }
  const generationId = res.headers.get("x-generation-id") ?? undefined;
  let audio: AudioOut;
  const kind = sniffAudio(raw);
  if (kind === "pcm") audio = { bytes: wrapPcm(raw, req.pcmRate ?? 24_000, 1), ext: "wav" };
  else audio = { bytes: raw, ext: kind };
  return {
    value: audio,
    model: req.model,
    costUsd: generationId ? await generationCost(generationId, opts) : null,
    estimatedCostUsd: estimateUsd(req.model, { characters: req.input.length }),
    wallTimeMs: Date.now() - started,
    generationId,
  };
}

/**
 * Reads total_cost from GET /api/v1/generation?id=... A free read, tried twice a
 * second apart because the record can lag the response. null when it does not answer.
 */
export async function generationCost(id: string, opts: CallOptions = {}, tries = 2): Promise<number | null> {
  for (let i = 0; i < tries; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, Number(process.env.MISCHIEF_GENERATION_WAIT_MS ?? 1000)));
    try {
      const url = new URL(`/api/v1/generation?id=${encodeURIComponent(id)}`, baseUrlOf(opts));
      const res = await fetch(url, { headers: { Authorization: `Bearer ${apiKeyOf(opts)}` }, signal: opts.signal });
      if (!res.ok) continue;
      const body = (await res.json()) as any;
      const cost = body?.data?.total_cost;
      if (typeof cost === "number") return cost;
    } catch {}
  }
  return null;
}

// Transcription

export interface Segment {
  start: number;
  end: number;
  text: string;
}
export interface Word {
  word: string;
  start: number;
  end: number;
}
export interface Transcript {
  text: string;
  segments: Segment[];
  words: Word[];
  /** Seconds of audio, when the model says. */
  duration?: number;
}

/**
 * Speech to text on /api/v1/audio/transcriptions, base64 JSON body, verbose_json
 * with segment and word timestamps. Providers that cannot do verbose_json return a
 * free 400; pass verbose: false to get plain text then. Missing timestamps come
 * back as empty arrays, so callers can fall back to their own timing.
 */
export async function transcribe(
  req: { model: string; audio: Uint8Array; format: string; language?: string; verbose?: boolean; seconds?: number },
  opts: CallOptions = {},
): Promise<Paid<Transcript>> {
  const started = Date.now();
  const verbose = req.verbose ?? true;
  const res = await post(opts, "/api/v1/audio/transcriptions", {
    model: req.model,
    input_audio: { data: Buffer.from(req.audio).toString("base64"), format: req.format },
    ...(verbose ? { response_format: "verbose_json", timestamp_granularities: ["segment", "word"] } : {}),
    ...(req.language ? { language: req.language } : {}),
  });
  const payload = (await res.json()) as any;
  // A 200 that carries an error is a failed call, not an empty transcript: never cache it.
  if (payload?.error) throw new MischiefError(`Transcription failed: ${payload.error.message ?? JSON.stringify(payload.error)}`, undefined, undefined, undefined, "download");
  return {
    value: toTranscript(payload),
    model: req.model,
    costUsd: costOf(payload),
    estimatedCostUsd: req.seconds === undefined ? null : estimateUsd(req.model, { seconds: req.seconds }),
    wallTimeMs: Date.now() - started,
  };
}

export function toTranscript(payload: any): Transcript {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const segments: Segment[] = [];
  for (const s of payload?.segments ?? []) {
    const start = num(s?.start);
    const end = num(s?.end);
    if (start !== undefined && end !== undefined && typeof s?.text === "string") segments.push({ start, end, text: s.text.trim() });
  }
  const words: Word[] = [];
  for (const w of payload?.words ?? []) {
    const start = num(w?.start);
    const end = num(w?.end);
    const word = typeof w?.word === "string" ? w.word : typeof w?.text === "string" ? w.text : undefined;
    if (start !== undefined && end !== undefined && word) words.push({ word: word.trim(), start, end });
  }
  return { text: String(payload?.text ?? "").trim(), segments, words, duration: num(payload?.duration) };
}

// Music

/**
 * A Lyria clip through /api/v1/chat/completions with stream: true and audio output.
 * Chunks arrive base64 in choices[0].delta.audio.data and are decoded one by one.
 * Asked for pcm16, it has come back as MP3: the bytes are sniffed, and headerless
 * PCM is wrapped as 48 kHz stereo WAV.
 */
export async function music(req: { model: string; prompt: string }, opts: CallOptions = {}): Promise<Paid<AudioOut>> {
  const started = Date.now();
  const res = await post(opts, "/api/v1/chat/completions", {
    model: req.model,
    messages: [{ role: "user", content: req.prompt }],
    modalities: ["text", "audio"],
    audio: { format: "pcm16" },
    stream: true,
    usage: { include: true },
  });
  const { chunks, text, cost } = parseSse(await res.text());
  if (chunks.length === 0) throw new MischiefError(`The music model returned no audio. Text it sent: ${text.slice(0, 300) || "(none)"}`, undefined, undefined, undefined, "download");
  const raw = decodeChunks(chunks);
  const kind = sniffAudio(raw);
  return {
    value: kind === "pcm" ? { bytes: wrapPcm(raw, 48_000, 2), ext: "wav" } : { bytes: raw, ext: kind },
    model: req.model,
    costUsd: cost,
    estimatedCostUsd: estimateUsd(req.model, { clips: 1 }),
    wallTimeMs: Date.now() - started,
  };
}
