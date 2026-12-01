# mischief-short-film

One idea in, a 30 to 60 second narrated short out. A chat model writes the shot list, an image model paints a start frame per shot, [tbc/mischief-1](https://openrouter.ai/tbc/mischief-1) previews the motion for a cent or two a take, a speech model narrates, Lyria scores it, ffmpeg cuts it, and [Seedance](https://openrouter.ai/bytedance/seedance-2.0) re-renders only the shots you pick. All on one OpenRouter key.

Each step is its own command, and the shot list is a JSON file you edit between them. Every paid output is cached by its inputs, so changing one shot only pays for that shot.

The sample film, "The Well Under the Dune", is in `samples/plan.json`: eight shots of a traveller and a small robot crossing a desert of empty megastructures, drawn as a clean-line European science fiction comic. ![Shot 1 of the sample film](media/sample-shot1.gif)

Real run: shot 1's still for $0.139 in 17.1 s, and one 3 s 480p mischief take for $0.015 in 14.4 s.

## Copy for AI

```text
Build a "prompt to short film" pipeline in this project on OpenRouter: the user types one idea,
and the app makes a 30 to 60 second short with narration and music.
Use https://github.com/ZakKrevitt/mischief-short-film as the reference implementation:
src/mischief.ts (copy it in as-is), src/lib/ (the paid calls, cache, clips, ffmpeg and captions),
src/app/film.ts (the steps) and AGENTS.md (model facts and rules).
Steps, each one a separate command so the user can stop and edit between them:
1. Plan: a chat model writes a shot list as JSON (8 to 12 shots, each with a still prompt, a
   motion prompt, a duration of 3 or 5 s and a narration line), plus one style line put in front
   of every still prompt so the shots match. Save it as a file the user can edit.
2. Stills: one 16:9 start frame per shot with an image model, shown as a storyboard. The user can
   make any one again before going on.
3. Previews: 2 mischief takes per shot at 480p. The user stars one per shot.
4. Voice: one narration file per line with a text-to-speech model; measure each line. A shot runs
   max(clip, line + 0.5 s); when the line is longer, hold the clip's last frame. Never stretch it.
5. Score: a 30 s Lyria clip (or the user's own track), looped or trimmed under the cut.
6. Cut: ffmpeg joins the starred takes, lays narration on top and ducks the music under it,
   adds captions from the narration text, and writes an MP4.
7. Finals: the user marks up to 3 hero shots; send each one's own start frame and exact motion
   prompt to bytedance/seedance-2.0 at 720p for at least 4 s (it has no 3 s), trim it to the shot,
   and swap it into the cut. Print the estimate before every final.
Check current model ids and prices first (GET /api/v1/models?output_modalities=image, GET
/api/v1/audio/speech/models, GET /api/v1/videos/models); do not trust ids from memory.
mischief limits: image to video only, a start image AND a prompt every time, 16:9 only, 3 or 5 s,
480p (832x480) or 720p, 16 fps, no audio, seed not repeatable. Async API: POST /api/v1/videos,
poll polling_url until completed, download /api/v1/videos/{id}/content?index=0 within 24 hours.
Read the key from OPENROUTER_API_KEY in .env and never hardcode it. Run at most 3 video jobs at
once and stop a batch when createBatchGuard in src/mischief.ts says so. Save each job id as soon as
it is submitted, and cache every paid output by a hash of its inputs so a rerun never pays twice.
Show the cost and wall time of every call and the total. Never retry a paid call automatically.
```

## Quickstart

Needs Node 20.12 or newer and ffmpeg.

```bash
git clone https://github.com/ZakKrevitt/mischief-short-film && cd mischief-short-film
npm install
cp .env.example .env          # then paste your key from openrouter.ai/settings/keys
npm test                      # offline, no key used, about 10 s
```

The smallest real run, one still and one 3 s preview of the sample's first shot, about $0.155:

```bash
npm run test-run              # writes media/sample-shot1.jpg, .mp4 and .gif
```

A whole film:

```bash
npm run plan -- "a lighthouse keeper teaches a gull to fish" --name gull   # under $0.01
# edit runs/gull/plan.json: the style line, each shot's still, motion and narration
npm run stills -- gull        # 8 stills, about $1.12; open runs/gull/storyboard.html
npm run stills -- gull --shot 3 --again    # don't like one? make it again, about $0.14
npm run previews -- gull      # 2 takes per shot at 480p, $0.24 to $0.40
npm run star -- gull 3 2      # shot 3: use take 2 (unstarred shots use take 1)
npm run voice -- gull         # narration, a few cents
npm run score -- gull         # a Lyria clip, $0.04 (or --track your.mp3)
npm run cut -- gull           # runs/gull/film.mp4 and film.srt, free
npm run hero -- gull 1 7      # up to 3 shots to finish in Seedance; prints each estimate
npm run final -- gull         # about $0.76 per 5 s final at 720p
npm run cut -- gull           # recut with the finals swapped in
```

Or start from your own shot list: `npm run plan -- --from my-plan.json --name mine`.

## Commands

| Command | What it does | Costs |
| --- | --- | --- |
| `npm run plan -- "<idea>"` | Writes `runs/<name>/plan.json`. `--name`, `--shots 8` (1 to 12), `--style "..."` to set the look, `--from plan.json` to skip the chat call | under $0.01 |
| `npm run stills -- <name>` | One 16:9 still per shot, and `storyboard.html`. `--shot 3` for some shots, `--again` with `--shot` for a new version | about $0.14 a still |
| `npm run previews -- <name>` | mischief takes of every shot. `--takes 2`, `--shot`, `--resolution 480p` or `720p`, `--retry-failed` | $0.015 (3 s) or $0.025 (5 s) a take at 480p |
| `npm run star -- <name> <shot> <take>` | Picks the take the cut uses | free |
| `npm run voice -- <name>` | One narration file per line; names every shot whose line outruns its clip | about $0.04 per 1,000 characters |
| `npm run score -- <name>` | A Lyria clip from the plan's music line, or `--track file` | $0.04 |
| `npm run cut -- <name>` | `film.mp4` and `film.srt`. `--burn` burns the captions in, `--gif`, `--no-music` | free |
| `npm run hero -- <name> <shot>...` | Marks up to 3 shots for Seedance and prints each estimate | free |
| `npm run final -- <name>` | Seedance 2.0 at 720p on the hero shots, at least 4 s each | about $0.76 per 5 s |
| `npm run status -- <name>` | What each shot has, and the spend so far | free |
| `npm run projects` | Every film in `runs/` with its spend | free |
| `npm run models` | Today's model ids and prices from OpenRouter | free, no key |

Every paid command prints its estimate first; add `--dry-run` to stop there. Then it prints each call's real cost and wall time, and the run and project totals. Nothing is paid twice: a step run again reuses what it made, and a clip that was cut off mid-run resumes its saved job.

## What it costs

A full 8-shot film with two takes per shot and two Seedance finals is about $3.10: stills $1.12, previews $0.24 to $0.40, voice and score about $0.06, finals about $1.52. Without finals, about $1.60. Prices from OpenRouter on 2026-12-01; `npm run models` shows today's.

## What to expect

- mischief keeps the start frame's framing. A motion prompt moves things inside the frame and the camera a little; it does not cut to a new angle. Write the angle into the still.
- Keep characters consistent by describing them the same way in every still prompt. The plan prompt asks the chat model to.
- A clip is 3 or 5 s. A longer narration line holds the clip's last frame; shorten the line or make the shot 5 s if that shows.
- A Seedance final is a new performance of the same prompt from the same frame, not an upscale of your take.
- The speech model is listed by OpenRouter but untested by the kit authors (see AGENTS.md). If it fails, set `MISCHIEF_SPEECH_MODEL` and `MISCHIEF_VOICE` in `.env`.

## Layout

```text
src/mischief.ts         the mischief client, copied unchanged from mischief-template
src/lib/                the paid calls, cache and ledger, clips, ffmpeg, captions (shared by the Tier C kits)
src/app/plan.ts         the shot list format and the prompt that writes it
src/app/film.ts         the steps
src/app/seedance.ts     Seedance finals
src/app/cli.ts          the npm run commands
scripts/test-run.ts     one still and one preview from the sample
scripts/models.ts       today's model ids and prices
samples/plan.json       the sample film's shot list
test/                   offline tests against a fake OpenRouter
AGENTS.md               model facts and rules for coding agents
```

## Keys

The key lives only in `.env`, which git ignores. `npm install` turns on a pre-push hook that refuses to push anything that looks like a key, in the files or in history. Run it by hand with `npm run check-keys`.

## License

MIT
