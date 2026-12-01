/**
 * prices.ts: estimates for the non-video calls, used when OpenRouter does not report
 * a cost and to print a plan's estimate before it runs. The real cost (usage.cost,
 * or /api/v1/generation for speech) always wins when it is known.
 *
 * Read from OpenRouter on 2026-12-01: GET /api/v1/models?output_modalities=speech
 * and =transcription (pricing.prompt, per character for speech and per second of
 * audio for transcription), Lyria from its model description (the list shows 0),
 * and the image price from real runs of google/gemini-3-pro-image at 16:9.
 * Run `npm run models` to see today's ids and prices.
 */

interface Rate {
  perImage?: number;
  perCharacter?: number;
  perSecond?: number;
  perClip?: number;
}

export const PRICES: Record<string, Rate> = {
  // Stills. Measured: about $0.14 per 16:9 still at the default size.
  "google/gemini-3-pro-image": { perImage: 0.14 },
  "google/gemini-3-pro-image-preview": { perImage: 0.14 },
  // Speech, per character of input.
  "elevenlabs/eleven-v4-turbo": { perCharacter: 0.00004 },
  "elevenlabs/eleven-v4": { perCharacter: 0.00008 },
  "deepgram/aura-2": { perCharacter: 0.00003 },
  "mistralai/voxtral-mini-tts-2603": { perCharacter: 0.000016 },
  "x-ai/grok-voice-tts-1.0": { perCharacter: 0.000015 },
  "hexgrad/kokoro-82m": { perCharacter: 0.00000099 },
  // Transcription, per second of audio.
  "openai/whisper-large-v3": { perSecond: 0.0000075 },
  "openai/whisper-large-v3-turbo": { perSecond: 0.00000333 },
  "elevenlabs/scribe-v2": { perSecond: 0.0000611111 },
  "deepgram/nova-3": { perSecond: 0.0000716667 },
  // Music, per clip.
  "google/lyria-3-clip-preview": { perClip: 0.04 },
  "google/lyria-3-pro-preview": { perClip: 0.08 },
};

/** An estimate in USD, or null when the model or the unit is not in the table. */
export function estimateUsd(model: string, use: { images?: number; characters?: number; seconds?: number; clips?: number }): number | null {
  const rate = PRICES[model];
  if (!rate) return null;
  let total = 0;
  let known = false;
  const add = (n: number | undefined, price: number | undefined) => {
    if (n === undefined) return;
    if (price === undefined) {
      known = false;
      total = NaN;
      return;
    }
    if (!Number.isNaN(total)) {
      total += n * price;
      known = true;
    }
  };
  add(use.images, rate.perImage);
  add(use.characters, rate.perCharacter);
  add(use.seconds, rate.perSecond);
  add(use.clips, rate.perClip);
  return known && Number.isFinite(total) ? Math.round(total * 1_000_000) / 1_000_000 : null;
}
