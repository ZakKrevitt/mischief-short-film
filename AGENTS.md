# AGENTS.md

Notes for coding agents working in this repo or copying it into another project.

## What this repo is

One idea in, a 30 to 60 second narrated short out. A chat model writes the shot list, an image model makes a start frame per shot, `tbc/mischief-1` previews the motion cheaply, a speech model narrates, Lyria scores it, ffmpeg cuts it, and Seedance re-renders only the hero shots. Every step is its own command, so the user can stop and edit between them.

- `src/app/plan.ts`: the plan format (`runs/<name>/plan.json`), the prompt that asks for it, `validatePlan`, `stillPrompt` (the style line goes in front of every still), `shotLength`.
- `src/app/film.ts`: the steps (`planFilm`, `makeStills`, `makePreviews`, `starTake`, `makeVoice`, `makeScore`, `cut`, `setHeroes`, `makeFinals`) and `timeline`, which says where each shot comes from and how long it runs.
- `src/app/seedance.ts`: the Seedance body and price table, from [mischief-draft-to-final](https://github.com/ZakKrevitt/mischief-draft-to-final).
- `src/app/config.ts`: default models, each overridable from `.env`.
- `src/app/cli.ts`: the `npm run` commands. `scripts/test-run.ts`: one still and one preview from `samples/plan.json`.

## How a film is stored

```text
runs/<name>/plan.json        the shot list: edit it by hand between any two steps
runs/<name>/state.json       the user's choices only: still variants, stars, hero shots, the score file
runs/<name>/cache/           every paid output, named by the hash of its inputs, plus a .json beside each
runs/<name>/costs.jsonl      one line per paid call: model, cost, wall time
runs/<name>/storyboard.html  stills, takes and lines per shot; open it in a browser
runs/<name>/film.mp4, .srt   the cut
```

There is no list of finished stills or takes to keep in sync. A step finds its inputs again by hashing them: the still for shot 3 is whatever the cache holds for the current style, still prompt and variant, and its takes are whatever it holds for that still, the motion prompt, duration, resolution and take number. So editing shot 3's still prompt makes shot 3 need a new still and new takes, and nothing else; editing only its narration needs only a new voice line.

## Timing

A shot runs `max(clip length, narration + 0.5 s)`. mischief clips are 3.06 or 5.06 s. When a line is longer than its clip, the clip holds its last frame (`fitVideo(..., "hold")`); it is never slowed down or stretched. The recipe also allows splitting a shot in two; this kit holds instead, and `npm run voice` names every shot that will hold so the user can shorten the line or switch the shot to 5 s. Part lengths are rounded to the 24 fps output grid from cumulative end times, so the picture never drifts from the voice.

The music loops or is trimmed to the film's length, sits at 35% volume, and ducks under the voice with a sidechain compressor. Captions come from the narration text spread over each line's measured length, split by sentence (no transcription call needed: the kit wrote the words). They go in as a soft subtitle track and `film.srt`; `--burn` burns them in when ffmpeg has libass.

## Finals

`npm run hero -- <name> 2 5 7` marks up to 3 shots. `npm run final -- <name>` sends each one's own start frame and exact motion prompt to Seedance 2.0 at 720p, one at a time, for `max(4, ceil(shot length))` seconds up to 15 (Seedance has no 3 s). The cut trims each final to its shot's length. The job id is saved before polling; running `final` again resumes it. Finals are opt-in per shot and the command prints the estimate for each before it submits; `--dry-run` prints the estimate and stops.

## What it costs

| Step | Typical | Cost |
| --- | --- | --- |
| Plan | 1 chat call | under $0.01 |
| Stills | 8 | about $1.12 |
| Previews | 2 takes x 8 shots, 5 s at 480p | $0.40 (3 s takes: $0.24) |
| Voice | about 500 characters | about $0.02 |
| Score | one Lyria clip | $0.04 |
| Finals | 2 hero shots, 5 s at 720p | about $1.52 |

About $3.10 for a full 8-shot film with two finals. Every command prints its estimate first, then each call's real cost and wall time, then the run and project totals.

## Model facts

Checked against OpenRouter on 2026-12-01. "Tested" means a paid run from one of the mischief kits confirmed it; "listed" means OpenRouter's model API and docs show it but no kit has run it yet. Run `npm run models` (free, no key) for today's ids and prices before changing a default.

| Step | Default model | Endpoint | Price | Status |
| --- | --- | --- | --- | --- |
| Plan (chat, JSON) | `google/gemini-3.8-flash` | `POST /api/v1/chat/completions`, `response_format: {type: "json_object"}` | $0.000000825 in, $0.000004125 out per token; a plan is well under $0.01 | listed |
| Stills | `google/gemini-3-pro-image` | `POST /api/v1/chat/completions`, `modalities: ["image","text"]`, `image_config: {aspect_ratio: "16:9"}` | about $0.14 a still | tested (atlas, swarm, beat-cutter, recipes) |
| Motion | `tbc/mischief-1` | `POST /api/v1/videos` (async) | $0.005/s at 480p, $0.01/s at 720p | tested (every kit) |
| Speech | `elevenlabs/eleven-v4-turbo`, voice `george` | `POST /api/v1/audio/speech` | $0.00004 per character | listed, untested |
| Transcription | `openai/whisper-large-v3` | `POST /api/v1/audio/transcriptions` | $0.0000075 per second of audio | listed, untested |
| Music | `google/lyria-3-clip-preview` | `POST /api/v1/chat/completions`, streamed | $0.04 per 30 s clip | tested (beat-cutter) |
| Finals | `bytedance/seedance-2.0` | `POST /api/v1/videos` (async) | about $0.76 for 5 s at 720p | tested (draft-to-final) |

Every default can be changed in `.env` (see `src/app/config.ts`) without touching code.

### Speech (untested by us)

From OpenRouter's text-to-speech guide: `POST /api/v1/audio/speech` with `{model, input, voice, response_format}` is OpenAI compatible and returns raw audio bytes, not JSON. `response_format` is `mp3`, `pcm` or `wav` and defaults to `pcm`; `wav` works only on Gemini TTS, and Gemini and HeyGen refuse `mp3`. The response has no cost in it, only an `X-Generation-Id` header: the client reads `total_cost` from `GET /api/v1/generation?id=...` (free) and falls back to the per-character estimate. Voice ids are per model: `GET /api/v1/audio/speech/models/<author>/<slug>`. `elevenlabs/eleven-v4-turbo` lists `george`, `sarah`, `adam` and 18 more, mp3 or pcm. Cheaper listed options: `hexgrad/kokoro-82m` (about $0.000001 per character, voices like `af_heart`, `bm_george`), `deepgram/aura-2`. The client sniffs the bytes, so a provider that sends PCM when asked for MP3 still works (wrapped as 24 kHz mono WAV).

### Transcription (untested by us)

From OpenRouter's speech-to-text guide: `POST /api/v1/audio/transcriptions` with a JSON body `{model, input_audio: {data: <base64, no data: prefix>, format: "mp3"}, response_format: "verbose_json", timestamp_granularities: ["segment","word"]}`. The response has `text`, `segments` (start, end, text), `words` (word, start, end) and `usage.cost`. Which fields come back varies by provider; models that cannot do `verbose_json` return a free 400 (`openai/gpt-4o-transcribe` is one). Uploads are capped at 25 MB on most providers, and providers time out after 60 s of processing per request, so long audio is split into chunks with ffmpeg and the timestamps are offset by each chunk's start. When a model returns no timestamps, the kit times things from the audio file lengths instead.

### Images

`google/gemini-3-pro-image` through chat completions returns the image as a `data:image/png;base64,...` URL in `choices[0].message.images[0].image_url.url`. 4K needs `google/gemini-3-pro-image-preview` with `image_config.image_size: "4K"`; the non-preview id refuses 4K with a free 400. `usage.cost` is reported.

### Music

`google/lyria-3-clip-preview` makes a 30 s clip. It is a chat model with audio output: `stream: true`, `modalities: ["text","audio"]`, `audio: {format: "pcm16"}`. Base64 audio arrives in `choices[0].delta.audio.data`; decode each chunk on its own and join the bytes (joining padded base64 first corrupts it). It came back as MP3 despite asking for pcm16, so check the magic bytes, and wrap headerless PCM as 48 kHz stereo WAV. The model list shows its price as 0; the real price ($0.04) is in its description. `google/lyria-3-pro-preview` makes a full-length song for $0.08.

### mischief

| Fact | Value |
| --- | --- |
| Model id | `tbc/mischief-1` (provider Ambient) |
| Input | One `first_frame` image AND a text prompt. Both are required (400 without a prompt). No `last_frame` |
| Output | 16:9 only: 480p is 832x480, 720p is 1280x720. Other image shapes are center-cropped. 16 fps, H.264, no audio |
| Duration | 3 or 5 s (3.06 s or 5.06 s of video) |
| Seed | Accepted but not repeatable: keep the MP4, not the seed |
| Price | $0.005 per second at 480p, $0.01 at 720p. `usage.cost` on the completed job matches |
| Wall time | 16 to 27 s per clip |
| Lifetime | Downloads expire after 24 hours |

The API is async: `POST /api/v1/videos` returns `{id, polling_url}`; poll `polling_url` until `status` is `completed` (or `failed`, `cancelled`, `expired`); download `/api/v1/videos/{id}/content?index=0`.

## Rules for code that calls OpenRouter here

- Every POST is a paid generation. Never retry one automatically. Polls, downloads and the free `/generation` cost lookup are the only things retried.
- Cache every paid output by a hash of its exact inputs (`Store` in `src/lib/store.ts`), so running a step again never pays twice. To make a new version on purpose, change an input (the kits use a `variant` number); the old file stays.
- Save a video job's id as soon as `submit()` returns, before polling (`src/lib/clips.ts` does). After a poll or download error, the clip stays `submitted` and the next run resumes the job for free with `poll()` and `download()`. Only a clip with no job, or one that ended `failed`, `cancelled` or `expired`, is submitted again.
- A video submit (mischief or Seedance) that failed and may have been billed (a 5xx or a network error) is not submitted again on the next run unless the user passes `--retry-failed`, because the first job may be running: check https://openrouter.ai/activity first.
- Run video jobs 3 at a time (`mapWithConcurrency`) and stop a batch when `createBatchGuard()` says so: a bad key (401), no credits (402), no access (403), 3 submits in a row failing with a 5xx, a network error or a 429, or 5 may-be-billed failures in one batch.
- Errors from every call are `MischiefError`s with a phase, so `billingOutcome(err)` works on all of them: a 4xx, or an error before the request, is `not_billed`; a 5xx, a network error, or a 200 whose body was unusable is `may_be_billed`.
- Show the cost and wall time of every call, and the run and project totals (`costs.jsonl` per project). Use `usage.cost` when OpenRouter reports it, the price table in `src/lib/prices.ts` otherwise. An unknown cost makes a total unknown, never $0.
- Read the key from `OPENROUTER_API_KEY` in `.env`. Never hardcode it, never log it. The mischief client sends it only to openrouter.ai and its subdomains, never to signed storage URLs.
- mischief is image to video only: every clip needs a start image and a prompt. Do not promise a repeatable clip from a seed.
- Use only images, audio and words you own or have rights to. Do not generate likenesses of real people.

## Tests

`npm test` runs everything offline in about 10 s: `test/fake-openrouter.ts` is a local server that answers every endpoint with real media made by ffmpeg, so the tests drive the real pipeline, cache, resume, batch guard and ffmpeg assembly with no key and no spend. `npm run typecheck` too, before pushing. ffmpeg must be installed.

## Layout of the shared code

`src/mischief.ts` is copied unchanged from [mischief-template](https://github.com/ZakKrevitt/mischief-template); change it there and copy it out. `src/lib/` is the same in the Tier C kits (short-film, podcast-to-video, lesson-builder):

```text
src/lib/openrouter.ts   chatJson, image, speech, transcribe, music: one paid call each, with cost and wall time
src/lib/clips.ts        makeClips: mischief takes with saved job ids, resume, batch guard, 3 at a time
src/lib/store.ts        the hash cache for paid outputs and the costs.jsonl ledger
src/lib/ffmpeg.ts       fit a clip to a length (hold, loop, ping-pong), stills as video, joins, music ducking, mux
src/lib/captions.ts     SRT from word or segment timestamps, or from known text spread over a known length
src/lib/audio.ts        SSE audio chunks, magic-byte sniffing, PCM to WAV
src/lib/prices.ts       the price table for estimates
src/lib/project.ts      runs/<name>/ folders and project names
src/app/plan.ts         the shot list format and its prompt
src/app/film.ts         the steps
src/app/seedance.ts     Seedance finals
```

## Extending

- Another image or speech model: change it in `.env` (`MISCHIEF_IMAGE_MODEL`, `MISCHIEF_SPEECH_MODEL`, `MISCHIEF_VOICE`), and add its price to `src/lib/prices.ts` so estimates are right.
- Lip sync, dialogue between characters, or a portrait cut are out of scope: mischief has no audio and is 16:9 only.
- Keep paid actions in the CLI. `storyboard.html` is a static file and never calls OpenRouter.
