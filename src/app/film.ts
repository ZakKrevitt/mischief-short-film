/**
 * film.ts: the seven steps, each one a separate command so the user can stop, look
 * and edit between them.
 *
 *   plan      chat model -> runs/<name>/plan.json (edit it freely)
 *   stills    one 16:9 start frame per shot -> storyboard.html
 *   previews  mischief takes per shot at 480p; star one per shot
 *   voice     one narration file per line, measured, so timing follows the voice
 *   score     a Lyria clip, or the user's own track
 *   cut       ffmpeg: takes in order, narration on top, music ducked underneath
 *   final     Seedance on up to 3 hero shots, swapped into the cut
 *
 * runs/<name>/state.json holds only the user's choices (still variants, stars,
 * heroes, the music file). Everything paid is found again by the hash of its inputs.
 */

import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import {
  billingOutcome,
  download,
  estimateCostUsd,
  poll,
  resumableJob,
  type Resolution,
  type VideoJob,
} from "../mischief.ts";
import { chatJson, image, music, speech } from "../lib/openrouter.ts";
import { Store, fileSha, hashOf, ledgerTotals, money, seconds, writeAtomic } from "../lib/store.ts";
import { downloadExpired, estimateClips, makeClips, type ClipSpec } from "../lib/clips.ts";
import { concatAudio, concatVideos, fitVideo, makeGif, mixMusic, mux, probeDuration, requireFfmpeg, silenceWav, toWav, withTempDir } from "../lib/ffmpeg.ts";
import { fromText, toSrt, type Cue } from "../lib/captions.ts";
import { estimateUsd } from "../lib/prices.ts";
import { assertName, freeName, projectDir } from "../lib/project.ts";
import { config } from "./config.ts";
import { clipSeconds, planMessages, shotLength, stillPrompt, validatePlan, MIN_SHOTS, type Plan } from "./plan.ts";
import { estimateFinalCostUsd, submitFinal, validateFinal } from "./seedance.ts";

export interface State {
  /** Still version per shot (1-based shot number). Bumped by `stills --again`. */
  variants: Record<string, number>;
  /** Starred take per shot. Shots without a star use take 1. */
  stars: Record<string, number>;
  /** Up to 3 shot numbers to finish in Seedance. */
  heroes: number[];
  /** The score: a path inside the project folder. */
  music?: string;
}

export interface Film {
  name: string;
  dir: string;
  plan: Plan;
  state: State;
  store: Store;
  log: (line: string) => void;
}

const MAX_HEROES = 3;

export async function openFilm(name: string, log: (l: string) => void = console.log): Promise<Film> {
  assertName(name);
  const dir = projectDir(name);
  const planFile = join(dir, "plan.json");
  if (!existsSync(planFile)) throw new Error(`No film called ${name}. Start one with npm run plan -- "your idea".`);
  const plan = validatePlan(JSON.parse(await readFile(planFile, "utf8")));
  const stateFile = join(dir, "state.json");
  const state: State = existsSync(stateFile) ? JSON.parse(await readFile(stateFile, "utf8")) : { variants: {}, stars: {}, heroes: [] };
  return { name, dir, plan, state, store: new Store(dir, log), log };
}

export async function saveState(film: Film): Promise<void> {
  await writeAtomic(join(film.dir, "state.json"), JSON.stringify(film.state, null, 2) + "\n");
}

// 1. Plan

export async function planFilm(idea: string, opts: { name?: string; shots?: number; style?: string; log?: (l: string) => void } = {}): Promise<Film> {
  const log = opts.log ?? console.log;
  const name = opts.name ?? freeName(idea.split(/\s+/).slice(0, 5).join(" "));
  assertName(name);
  const dir = projectDir(name);
  if (existsSync(join(dir, "plan.json"))) throw new Error(`${name} already has a plan. Edit ${join(dir, "plan.json")} or pick another --name.`);
  const shots = opts.shots ?? 8;
  if (shots < 1 || shots > 12) throw new Error("--shots must be 1 to 12.");
  const store = new Store(dir, log);
  const { value } = await store.json("plan", "plan", { model: config.chatModel, idea, shots, style: opts.style ?? "" }, () =>
    chatJson({ model: config.chatModel, messages: planMessages(idea, shots, opts.style) }, { title: config.title }),
  );
  const plan = validatePlan({ ...(value as object), idea });
  if (plan.shots.length < MIN_SHOTS) log(`Note: the plan has ${plan.shots.length} shots; ${MIN_SHOTS} to 12 makes a 30 to 60 s film.`);
  await mkdir(dir, { recursive: true });
  await writeAtomic(join(dir, "plan.json"), JSON.stringify(plan, null, 2) + "\n");
  const film: Film = { name, dir, plan, state: { variants: {}, stars: {}, heroes: [] }, store, log };
  await saveState(film);
  log(`\nPlan written to ${join(dir, "plan.json")}: "${plan.title}", ${plan.shots.length} shots. Edit it, then: npm run stills -- ${name}`);
  return film;
}

/** Starts a film from a plan file you wrote yourself (no chat call). */
export async function importPlan(file: string, name: string, log: (l: string) => void = console.log): Promise<Film> {
  assertName(name);
  const plan = validatePlan(JSON.parse(await readFile(file, "utf8")));
  const dir = projectDir(name);
  await mkdir(dir, { recursive: true });
  if (!existsSync(join(dir, "plan.json"))) await writeAtomic(join(dir, "plan.json"), JSON.stringify(plan, null, 2) + "\n");
  const film = await openFilm(name, log);
  if (!existsSync(join(dir, "state.json"))) await saveState(film);
  return film;
}

// 2. Stills

const variantOf = (film: Film, n: number) => film.state.variants[n] ?? 1;
const stillInputs = (film: Film, n: number) => ({ kind: "still", model: config.imageModel, prompt: stillPrompt(film.plan, film.plan.shots[n - 1]!), variant: variantOf(film, n) });

/** The still for shot n, if it has been made with the current prompt and variant. */
export async function stillPath(film: Film, n: number): Promise<string | null> {
  const e = await film.store.entry(stillInputs(film, n));
  return e?.file ? join(film.store.cacheDir, e.file) : null;
}

export function shotNumbers(film: Film, only?: number[]): number[] {
  const all = film.plan.shots.map((_, i) => i + 1);
  if (!only || only.length === 0) return all;
  for (const n of only) if (!all.includes(n)) throw new Error(`There is no shot ${n}; the plan has ${all.length}.`);
  return only;
}

/** null when the image model has no price on file: shown as "cost unknown", never $0. */
export function estimateStills(film: Film, shots: number[]): number | null {
  const each = estimateUsd(config.imageModel, { images: 1 });
  return each === null ? null : each * shots.length;
}

export async function makeStills(film: Film, opts: { shots?: number[]; again?: boolean } = {}): Promise<string[]> {
  const shots = shotNumbers(film, opts.shots);
  if (opts.again) {
    if (!opts.shots?.length) throw new Error("--again needs --shot: say which still to make again.");
    for (const n of shots) film.state.variants[n] = variantOf(film, n) + 1;
    await saveState(film);
  }
  const paths: string[] = [];
  for (const n of shots) {
    const inputs = stillInputs(film, n);
    const { path } = await film.store.file("still", `shot ${n} still${inputs.variant > 1 ? ` v${inputs.variant}` : ""}`, inputs, () =>
      image({ model: config.imageModel, prompt: inputs.prompt }, { title: config.title }),
      estimateUsd(config.imageModel, { images: 1 }),
    );
    paths.push(path);
  }
  await writeStoryboard(film);
  return paths;
}

/** A local page: every shot's still, prompt, motion and narration, plus any takes. */
export async function writeStoryboard(film: Film): Promise<string> {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  const rows: string[] = [];
  for (const n of shotNumbers(film)) {
    const shot = film.plan.shots[n - 1]!;
    const still = await stillPath(film, n);
    const takes = await takePaths(film, n);
    const star = film.state.stars[n] ?? 1;
    const media = [
      still ? `<img src="${esc(relative(film.dir, still))}" alt="Shot ${n} still">` : `<div class="missing">No still yet</div>`,
      ...takes.map((t) => `<figure><video src="${esc(relative(film.dir, t.path))}" muted loop playsinline controls></video><figcaption>Take ${t.take}${t.take === star ? " (starred)" : ""}</figcaption></figure>`),
    ].join("");
    rows.push(`<section><h2>Shot ${n} <span>${shot.duration} s${film.state.heroes.includes(n) ? ", hero" : ""}</span></h2><div class="media">${media}</div><p>${esc(shot.still)}</p><p><b>Motion:</b> ${esc(shot.motion)}</p><p><b>Narration:</b> ${esc(shot.narration || "(silent)")}</p></section>`);
  }
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(film.plan.title)}: storyboard</title><style>
:root{color-scheme:light dark;--bg:#f6f5f2;--fg:#1c1c1c;--muted:#6b6b6b;--line:#dddad3}
@media (prefers-color-scheme:dark){:root{--bg:#141414;--fg:#ececec;--muted:#9a9a9a;--line:#2c2c2c}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif}
main{max-width:1100px;margin:0 auto;padding:24px 16px}h1{font-size:22px;margin:0 0 4px}
header p{color:var(--muted);margin:0 0 24px}section{border-top:1px solid var(--line);padding:16px 0}
h2{font-size:16px;margin:0 0 8px}h2 span{color:var(--muted);font-weight:400}
.media{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:8px}
img,video{width:100%;aspect-ratio:16/9;object-fit:cover;background:#000;display:block}
figure{margin:0}figcaption{color:var(--muted);font-size:13px}.missing{aspect-ratio:16/9;display:grid;place-items:center;border:1px dashed var(--line);color:var(--muted)}
p{margin:6px 0;max-width:75ch}</style></head><body><main><header><h1>${esc(film.plan.title)}</h1><p>${esc(film.plan.style)}</p></header>${rows.join("")}</main></body></html>`;
  const out = join(film.dir, "storyboard.html");
  await writeFile(out, html);
  return out;
}

// 3. Previews

async function specsFor(film: Film, shots: number[], takes: number, resolution: Resolution): Promise<ClipSpec[]> {
  const specs: ClipSpec[] = [];
  for (const n of shots) {
    const still = await stillPath(film, n);
    if (!still) throw new Error(`Shot ${n} has no still for its current prompt. Run: npm run stills -- ${film.name} --shot ${n}`);
    const shot = film.plan.shots[n - 1]!;
    for (let t = 1; t <= takes; t++) specs.push({ image: still, prompt: shot.motion, duration: shot.duration, resolution, take: t, label: `shot ${n} take ${t}` });
  }
  return specs;
}

export async function estimatePreviews(film: Film, shots: number[], takes: number, resolution: Resolution) {
  return shots.reduce((a, n) => a + takes * estimateCostUsd(film.plan.shots[n - 1]!.duration, resolution), 0);
}

/** Takes per shot. takePaths looks for take numbers 1 to MAX_TAKES, so no take beyond it is ever paid for. */
export const MAX_TAKES = 12;

export async function makePreviews(film: Film, opts: { shots?: number[]; takes?: number; resolution?: Resolution; retryFailed?: boolean } = {}) {
  const takes = opts.takes ?? 2;
  if (!Number.isInteger(takes) || takes < 1 || takes > MAX_TAKES) throw new Error(`--takes must be 1 to ${MAX_TAKES}.`);
  const shots = shotNumbers(film, opts.shots);
  const specs = await specsFor(film, shots, takes, opts.resolution ?? "480p");
  film.log(`${specs.length} clips, about ${money(estimateClips(specs))} before cached ones.`);
  const results = await makeClips(film.store, specs, { log: film.log, retryFailed: opts.retryFailed });
  await writeStoryboard(film);
  return results;
}

/** Finished takes for shot n with its current still and motion, at any resolution, in take order. */
export async function takePaths(film: Film, n: number): Promise<{ take: number; path: string }[]> {
  const out: { take: number; path: string }[] = [];
  const still = await stillPath(film, n);
  if (!still) return out;
  const shot = film.plan.shots[n - 1]!;
  const sha = await fileSha(still);
  for (const resolution of ["720p", "480p"] as const) { // a 720p take wins over the 480p take with the same number
    for (let take = 1; take <= MAX_TAKES; take++) {
      const key = hashOf({ model: "tbc/mischief-1", image: sha, prompt: shot.motion, duration: shot.duration, resolution, take });
      const mp4 = join(film.store.cacheDir, `${key}.mp4`);
      if (existsSync(mp4) && !out.some((o) => o.take === take)) out.push({ take, path: mp4 });
    }
  }
  return out.sort((a, b) => a.take - b.take);
}

export async function starTake(film: Film, shot: number, take: number): Promise<void> {
  shotNumbers(film, [shot]);
  const takes = await takePaths(film, shot);
  if (!takes.some((t) => t.take === take)) throw new Error(`Shot ${shot} has no finished take ${take}. It has: ${takes.map((t) => t.take).join(", ") || "none"}.`);
  film.state.stars[shot] = take;
  await saveState(film);
  await writeStoryboard(film);
}

// 4. Voice

const voiceInputs = (text: string) => ({ kind: "voice", model: config.speechModel, voice: config.voice, text });

export function estimateVoice(film: Film): number | null {
  const chars = film.plan.shots.reduce((a, s) => a + s.narration.trim().length, 0);
  return estimateUsd(config.speechModel, { characters: chars });
}

/** Narration files and their lengths, one per shot (null for a silent shot). */
export async function makeVoice(film: Film, opts: { onlyCached?: boolean } = {}): Promise<({ path: string; seconds: number } | null)[]> {
  const out: ({ path: string; seconds: number } | null)[] = [];
  for (const n of shotNumbers(film)) {
    const text = film.plan.shots[n - 1]!.narration.trim();
    if (!text) {
      out.push(null);
      continue;
    }
    const inputs = voiceInputs(text);
    let path: string;
    if (opts.onlyCached) {
      const e = await film.store.entry(inputs);
      if (!e?.file) throw new Error(`Shot ${n} has no narration for its current line. Run: npm run voice -- ${film.name}`);
      path = join(film.store.cacheDir, e.file);
    } else {
      path = (await film.store.file("voice", `shot ${n} voice`, inputs, () =>
        speech({ model: config.speechModel, input: text, voice: config.voice }, { title: config.title }),
        estimateUsd(config.speechModel, { characters: text.length }),
      )).path;
    }
    const secs = probeDuration(path);
    const clip = clipSeconds(film.plan.shots[n - 1]!.duration);
    if (!opts.onlyCached && secs + 0.5 > clip) film.log(`  shot ${n}: the line runs ${secs.toFixed(1)} s, past the ${clip.toFixed(2)} s clip; the clip will hold its last frame.`);
    out.push({ path, seconds: secs });
  }
  return out;
}

async function anyVoiceCached(film: Film): Promise<boolean> {
  for (const shot of film.plan.shots) if (shot.narration.trim() && (await film.store.entry(voiceInputs(shot.narration.trim())))) return true;
  return false;
}

// 5. Score

export async function makeScore(film: Film, opts: { track?: string } = {}): Promise<string> {
  let path: string;
  if (opts.track) {
    if (!existsSync(opts.track)) throw new Error(`No file at ${opts.track}.`);
    path = join(film.dir, `music${extname(opts.track).toLowerCase() || ".mp3"}`);
    await copyFile(opts.track, path);
    film.log(`Using your track ${opts.track}.`);
  } else {
    if (!film.plan.music.trim()) throw new Error("plan.json has no music prompt. Add one, or pass --track <file>.");
    path = (await film.store.file("music", "score", { kind: "music", model: config.musicModel, prompt: film.plan.music }, () =>
      music({ model: config.musicModel, prompt: film.plan.music }, { title: config.title }),
      estimateUsd(config.musicModel, { clips: 1 }),
    )).path;
  }
  film.state.music = relative(film.dir, path);
  await saveState(film);
  return path;
}

// 6. Cut

export interface CutPart {
  shot: number;
  clip: string;
  start: number;
  length: number;
  voice: { path: string; seconds: number } | null;
  source: "take" | "final";
}

/**
 * Each shot's narration (or null) and length, from what is on disk. Needs no takes.
 * All lines voiced: use them. None voiced yet: silent lengths. Some missing (a line
 * was edited, or voice stopped partway): stop, rather than silently dropping every line.
 */
export async function shotTiming(film: Film): Promise<{ voice: { path: string; seconds: number } | null; length: number }[]> {
  const voices = await makeVoice(film, { onlyCached: true }).catch(async (err) => {
    if (await anyVoiceCached(film)) throw err;
    return film.plan.shots.map(() => null);
  });
  return film.plan.shots.map((shot, i) => {
    const voice = voices[i] ?? null;
    return { voice, length: shotLength(clipSeconds(shot.duration), voice?.seconds ?? null) };
  });
}

/** Where each shot comes from and how long it runs. Free: reads only what is on disk. */
export async function timeline(film: Film): Promise<CutPart[]> {
  const timing = await shotTiming(film);
  const parts: CutPart[] = [];
  let t = 0;
  for (const n of shotNumbers(film)) {
    const { voice, length } = timing[n - 1]!;
    const final = film.state.heroes.includes(n) ? await finalPath(film, n, length) : null;
    let clip = final;
    if (!clip) {
      const takes = await takePaths(film, n);
      const want = film.state.stars[n] ?? 1;
      clip = takes.find((x) => x.take === want)?.path ?? takes[0]?.path ?? null;
    }
    if (!clip) throw new Error(`Shot ${n} has no take yet. Run: npm run previews -- ${film.name} --shot ${n}`);
    parts.push({ shot: n, clip, start: t, length, voice, source: final ? "final" : "take" });
    t += length;
  }
  return parts;
}

export async function cut(film: Film, opts: { burn?: boolean; gif?: boolean; noMusic?: boolean } = {}): Promise<{ film: string; srt: string; seconds: number; burned: boolean }> {
  requireFfmpeg();
  const parts = await timeline(film);
  const total = parts.reduce((a, p) => a + p.length, 0);
  const musicFile = !opts.noMusic && film.state.music ? join(film.dir, film.state.music) : null;
  if (!opts.noMusic && !musicFile) film.log(`No score yet (npm run score -- ${film.name}); cutting without music.`);
  const out = join(film.dir, "film.mp4");
  const srt = join(film.dir, "film.srt");
  let burned = false;
  await withTempDir(async (tmp) => {
    const videos: string[] = [];
    const audios: string[] = [];
    const cues: Cue[] = [];
    // Round each part's end to the frame grid so the picture never drifts from the voice.
    let prevEnd = 0;
    for (const [i, p] of parts.entries()) {
      const end = Math.round((p.start + p.length) * 24) / 24;
      const len = end - prevEnd;
      videos.push(fitVideo(p.clip, len, join(tmp, `v${i}.mp4`), "hold"));
      if (p.voice) {
        audios.push(toWav(p.voice.path, join(tmp, `a${i}.wav`), Math.max(0, len - p.voice.seconds)));
        cues.push(...fromText(film.plan.shots[p.shot - 1]!.narration, p.voice.seconds, prevEnd));
      } else audios.push(silenceWav(len, join(tmp, `a${i}.wav`)));
      prevEnd = end;
    }
    const picture = concatVideos(videos, join(tmp, "picture.mp4"), tmp);
    const voice = concatAudio(audios, join(tmp, "voice.wav"), tmp);
    const mixed = musicFile ? mixMusic(voice, musicFile, prevEnd, join(tmp, "mix.wav")) : voice;
    await writeFile(srt, toSrt(cues));
    burned = mux(picture, mixed, out, { srt: cues.length ? srt : undefined, burn: opts.burn }).burned;
  });
  const secs = probeDuration(out);
  film.log(`\n${out}: ${secs.toFixed(1)} s, ${parts.length} shots (${parts.filter((p) => p.source === "final").length} Seedance finals). Captions ${burned ? "burned in" : `as a subtitle track and ${srt}`}.`);
  if (opts.gif) film.log(`GIF: ${makeGif(out, join(film.dir, "film.gif"), { width: 480, seconds: Math.min(12, secs) })}`);
  return { film: out, srt, seconds: secs, burned };
}

// 7. Finals

export async function setHeroes(film: Film, shots: number[]): Promise<void> {
  shotNumbers(film, shots);
  const unique = [...new Set(shots)];
  if (unique.length > MAX_HEROES) throw new Error(`At most ${MAX_HEROES} hero shots: Seedance is the expensive step.`);
  film.state.heroes = unique;
  await saveState(film);
}

/** Seedance has no 3 s: a final runs at least 4 s, and as long as the shot (up to 15), then is trimmed in the cut. */
export const finalSeconds = (shotLen: number) => Math.min(15, Math.max(4, Math.ceil(shotLen)));

async function finalKey(film: Film, n: number, seconds: number) {
  const still = await stillPath(film, n);
  if (!still) throw new Error(`Shot ${n} has no still. Run: npm run stills -- ${film.name} --shot ${n}`);
  return { still, key: hashOf({ kind: "final", model: config.finalModel, image: await fileSha(still), prompt: film.plan.shots[n - 1]!.motion, duration: seconds, resolution: "720p" }) };
}

async function finalPath(film: Film, n: number, shotLen: number): Promise<string | null> {
  const { key } = await finalKey(film, n, finalSeconds(shotLen));
  const mp4 = join(film.store.cacheDir, `${key}.mp4`);
  return existsSync(mp4) ? mp4 : null;
}

interface FinalRecord {
  state: "submitted" | "completed" | "failed";
  shot: number;
  jobId?: string;
  pollingUrl?: string;
  estimatedCostUsd: number | null;
  costUsd?: number | null;
  wallTimeMs?: number;
  error?: string;
  billing?: "not_billed" | "may_be_billed";
  /** True once the completed job's cost is in the ledger. */
  costRecorded?: boolean;
}

export async function estimateFinals(film: Film): Promise<{ shot: number; seconds: number; usd: number | null }[]> {
  // From the narration, not the cut: a missing take must not shorten a paid final.
  const timing = await shotTiming(film);
  return film.state.heroes.map((n) => {
    const len = timing[n - 1]!.length;
    const secs = finalSeconds(len);
    return { shot: n, seconds: secs, usd: estimateFinalCostUsd(config.finalModel, secs, "720p") };
  });
}

/**
 * Sends each hero shot's start frame and exact motion prompt to Seedance at 720p.
 * One shot at a time. The job id is saved before polling; a rerun resumes it.
 */
export async function makeFinals(film: Film, opts: { retryFailed?: boolean } = {}): Promise<void> {
  if (film.state.heroes.length === 0) throw new Error(`No hero shots. Pick up to 3: npm run hero -- ${film.name} <shot> [shot] [shot]`);
  const client = { baseUrl: process.env.OPENROUTER_BASE_URL, pollIntervalMs: Number(process.env.MISCHIEF_POLL_MS ?? 5000), timeoutMs: 20 * 60_000 };
  const held: number[] = [];
  for (const est of await estimateFinals(film)) {
    const n = est.shot;
    const { still, key } = await finalKey(film, n, est.seconds);
    const mp4 = join(film.store.cacheDir, `${key}.mp4`);
    const recPath = join(film.store.cacheDir, `${key}.final.json`);
    if (existsSync(mp4)) {
      film.log(`shot ${n} final: cached, $0`);
      continue;
    }
    let rec: FinalRecord | null = existsSync(recPath) ? JSON.parse(await readFile(recPath, "utf8")) : null;
    if (rec?.state === "failed" && rec.billing === "may_be_billed" && !opts.retryFailed) {
      film.log(`shot ${n} final: an earlier submit may have been billed (${rec.error}). Check https://openrouter.ai/activity, then rerun with --retry-failed.`);
      held.push(n);
      continue;
    }
    const started = Date.now();
    let job: VideoJob;
    if (rec?.state === "submitted" && rec.jobId) {
      film.log(`shot ${n} final: resuming job ${rec.jobId} (no new charge)`);
      job = { id: rec.jobId, polling_url: rec.pollingUrl ?? `/api/v1/videos/${rec.jobId}`, status: "pending" };
    } else {
      const req = { image: still, prompt: film.plan.shots[n - 1]!.motion, model: config.finalModel, duration: est.seconds, resolution: "720p" as const };
      validateFinal(req);
      film.log(`shot ${n} final: ${config.finalModel}, ${est.seconds} s at 720p, about ${money(est.usd)}`);
      try {
        job = await submitFinal(req, client);
      } catch (err) {
        rec = { state: "failed", shot: n, estimatedCostUsd: est.usd, error: err instanceof Error ? err.message : String(err), billing: billingOutcome(err) };
        await writeAtomic(recPath, JSON.stringify(rec, null, 2));
        await film.store.record({ at: new Date().toISOString(), kind: "final", label: `shot ${n} final`, model: config.finalModel, costUsd: null, estimatedCostUsd: est.usd, wallTimeMs: Date.now() - started, billing: rec.billing, error: rec.error });
        throw err;
      }
      rec = { state: "submitted", shot: n, jobId: job.id, pollingUrl: job.polling_url, estimatedCostUsd: est.usd };
      await writeAtomic(recPath, JSON.stringify(rec, null, 2));
    }
    try {
      const done = await poll(job, client);
      const cost = typeof done.usage?.cost === "number" ? done.usage.cost : null;
      // Billed once it completes: into the ledger before the download, once only.
      if (!rec!.costRecorded) {
        rec = { ...rec!, costUsd: cost, costRecorded: true, wallTimeMs: Date.now() - started };
        await writeAtomic(recPath, JSON.stringify(rec, null, 2));
        await film.store.record({ at: new Date().toISOString(), kind: "final", label: `shot ${n} final`, model: config.finalModel, costUsd: cost, estimatedCostUsd: est.usd, wallTimeMs: rec.wallTimeMs! });
      }
      await writeAtomic(mp4, await download(done, client));
      rec = { ...rec!, state: "completed", costUsd: cost, wallTimeMs: Date.now() - started };
      await writeAtomic(recPath, JSON.stringify(rec, null, 2));
      film.log(`shot ${n} final: ${money(cost ?? est.usd)}${cost === null ? " (estimate)" : ""}, ${seconds(rec.wallTimeMs!)}`);
    } catch (err) {
      if (!resumableJob(err) || downloadExpired(err)) {
        rec = { ...rec!, state: "failed", error: err instanceof Error ? err.message : String(err), billing: billingOutcome(err) };
        await writeAtomic(recPath, JSON.stringify(rec, null, 2));
      } else film.log(`shot ${n} final: ${err instanceof Error ? err.message : err} The job id is saved: run npm run final -- ${film.name} again to resume it for free.`);
      throw err;
    }
  }
  if (held.length) throw new Error(`Finals not made for shot ${held.join(", ")}: an earlier submit may have been billed. Check https://openrouter.ai/activity, then run npm run final -- ${film.name} --retry-failed.`);
}

// Status

export async function status(film: Film): Promise<string[]> {
  const lines = [`${film.plan.title} (${film.name}): ${film.plan.shots.length} shots`];
  for (const n of shotNumbers(film)) {
    const still = await stillPath(film, n);
    const takes = await takePaths(film, n);
    const voice = film.plan.shots[n - 1]!.narration.trim() ? await film.store.entry(voiceInputs(film.plan.shots[n - 1]!.narration.trim())) : "silent";
    lines.push(`  shot ${n}: still ${still ? "yes" : "no"}, takes ${takes.map((t) => t.take + (t.take === (film.state.stars[n] ?? 1) ? "*" : "")).join(" ") || "none"}, voice ${voice === "silent" ? "silent" : voice ? "yes" : "no"}${film.state.heroes.includes(n) ? ", hero" : ""}`);
  }
  lines.push(`  score: ${film.state.music ?? "none"}`);
  const t = await ledgerTotals(film.store.ledger);
  lines.push(`  spent so far: ${money(t.usd)} over ${t.calls} paid calls (${Object.entries(t.byKind).map(([k, v]) => `${k} ${money(v)}`).join(", ") || "none"})`);
  return lines;
}

