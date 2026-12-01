# Copy for AI

Paste this into your coding agent.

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
