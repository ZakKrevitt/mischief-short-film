/**
 * config.ts: default models. Each can be changed with an environment variable (in
 * .env) without touching code. Check today's ids with `npm run models` first.
 *
 * Tested by the kit authors: the image model, mischief, Lyria and Seedance (see
 * AGENTS.md). The chat and speech defaults are listed by OpenRouter but marked
 * untested in AGENTS.md until a real run confirms them.
 */

export const config = {
  chatModel: process.env.MISCHIEF_CHAT_MODEL ?? "google/gemini-3.8-flash",
  imageModel: process.env.MISCHIEF_IMAGE_MODEL ?? "google/gemini-3-pro-image",
  speechModel: process.env.MISCHIEF_SPEECH_MODEL ?? "elevenlabs/eleven-v4-turbo",
  /** Voice ids are per model: GET /api/v1/audio/speech/models/<author>/<slug>. */
  voice: process.env.MISCHIEF_VOICE ?? "george",
  musicModel: process.env.MISCHIEF_MUSIC_MODEL ?? "google/lyria-3-clip-preview",
  finalModel: process.env.MISCHIEF_FINAL_MODEL ?? "bytedance/seedance-2.0",
  title: "mischief-short-film",
};
