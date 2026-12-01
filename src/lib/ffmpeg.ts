/**
 * ffmpeg.ts: everything that shells out to ffmpeg. Free and local: nothing here
 * calls OpenRouter.
 *
 * Every video part is normalized to the same size, frame rate and codec, so the
 * final join is a stream copy. Part lengths are counted in frames from rounded
 * cumulative times, so a long timeline never drifts off its audio.
 */

import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const OUT_FPS = 24;
export const OUT_SIZE: [number, number] = [1280, 720];
const VCODEC = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"];

export function requireFfmpeg(): void {
  for (const tool of ["ffmpeg", "ffprobe"]) {
    const res = spawnSync(tool, ["-version"], { encoding: "utf8" });
    if (res.error || res.status !== 0) throw new Error(`${tool} is not installed. On macOS: brew install ffmpeg. On Ubuntu: sudo apt install ffmpeg.`);
  }
}

export function ffmpeg(args: string[]): void {
  const res = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`ffmpeg failed: ${res.stderr.trim().slice(-800)}`);
}

export function probeDuration(path: string): number {
  const res = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path], { encoding: "utf8" });
  const d = Number(res.stdout.trim());
  if (res.status !== 0 || !Number.isFinite(d)) throw new Error(`ffprobe could not read the length of ${path}: ${res.stderr.trim()}`);
  return d;
}

/** True when this ffmpeg has the filter (Homebrew's build lacks drawtext, for example). */
export function hasFilter(name: string): boolean {
  const res = spawnSync("ffmpeg", ["-hide_banner", "-filters"], { encoding: "utf8" });
  return new RegExp(`\\s${name}\\s`).test(res.stdout ?? "");
}

const frames = (seconds: number, fps = OUT_FPS) => Math.max(1, Math.round(seconds * fps));
const fit = ([w, h]: [number, number]) => `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1`;

export type FitMode = "hold" | "loop" | "pingpong";

/**
 * Makes a clip exactly `seconds` long at the output size and frame rate.
 *   hold      play once, then freeze the last frame (never stretches the clip)
 *   loop      play it again and again
 *   pingpong  forward then backward, so the loop has no jump cut
 * A clip longer than `seconds` is trimmed from the start.
 */
export function fitVideo(src: string, seconds: number, out: string, mode: FitMode = "hold", size = OUT_SIZE): string {
  const n = String(frames(seconds));
  const base = `fps=${OUT_FPS},${fit(size)}`;
  if (mode === "hold") {
    ffmpeg(["-i", src, "-vf", `${base},tpad=stop_mode=clone:stop_duration=${Math.ceil(seconds) + 1}`, "-frames:v", n, "-an", ...VCODEC, "-r", String(OUT_FPS), out]);
  } else if (mode === "loop") {
    ffmpeg(["-stream_loop", "-1", "-i", src, "-vf", base, "-frames:v", n, "-an", ...VCODEC, "-r", String(OUT_FPS), out]);
  } else {
    const loops = Math.ceil(seconds / Math.max(0.5, 2 * probeDuration(src))) + 1;
    ffmpeg([
      "-i", src,
      "-filter_complex", `[0:v]${base},split[a][b];[b]reverse[r];[a][r]concat=n=2:v=1:a=0,loop=loop=${loops}:size=32767:start=0[v]`,
      "-map", "[v]", "-frames:v", n, "-an", ...VCODEC, "-r", String(OUT_FPS), out,
    ]);
  }
  return out;
}

/** A still image as video, optionally with a slow push-in so it is not dead. */
export function stillVideo(image: string, seconds: number, out: string, opts: { push?: boolean; size?: [number, number] } = {}): string {
  const size = opts.size ?? OUT_SIZE;
  const n = frames(seconds);
  const [w, h] = size;
  const vf = opts.push
    ? `${fit([w * 2, h * 2])},zoompan=z='min(1+on*${(0.08 / n).toFixed(6)},1.08)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${n}:s=${w}x${h}:fps=${OUT_FPS},setsar=1`
    : `${fit(size)},fps=${OUT_FPS}`;
  ffmpeg(["-loop", "1", "-i", image, "-vf", vf, "-frames:v", String(n), "-an", ...VCODEC, "-tune", "stillimage", "-r", String(OUT_FPS), out]);
  return out;
}

/** A flat colour card, for gaps when there is no art. */
export function colorVideo(seconds: number, out: string, color = "0x14161a", size = OUT_SIZE): string {
  ffmpeg(["-f", "lavfi", "-i", `color=c=${color}:s=${size[0]}x${size[1]}:r=${OUT_FPS}`, "-frames:v", String(frames(seconds)), ...VCODEC, out]);
  return out;
}

/** Joins normalized parts with a stream copy. */
export function concatVideos(parts: string[], out: string, workDir: string): string {
  const list = join(workDir, `concat-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  require_(parts.length > 0, "Nothing to join.");
  const body = parts.map((p) => `file '${p.replace(/'/g, "'\\''")}'\n`).join("");
  writeFileSync(list, body);
  ffmpeg(["-f", "concat", "-safe", "0", "-i", list, "-c", "copy", out]);
  return out;
}

/** Any audio file to 48 kHz stereo WAV, optionally padded with silence after it. */
export function toWav(src: string, out: string, padAfter = 0): string {
  const af = padAfter > 0 ? ["-af", `apad=pad_dur=${padAfter.toFixed(3)}`] : [];
  ffmpeg(["-i", src, ...af, "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", out]);
  return out;
}

export function silenceWav(seconds: number, out: string): string {
  ffmpeg(["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", seconds.toFixed(3), "-c:a", "pcm_s16le", out]);
  return out;
}

/** Joins WAV files (all 48 kHz stereo from toWav or silenceWav). */
export function concatAudio(parts: string[], out: string, workDir: string): string {
  const list = join(workDir, `aconcat-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  writeFileSync(list, parts.map((p) => `file '${p.replace(/'/g, "'\\''")}'\n`).join(""));
  ffmpeg(["-f", "concat", "-safe", "0", "-i", list, "-c:a", "pcm_s16le", out]);
  return out;
}

/**
 * Lays music under a voice track for `seconds`: the music loops or is trimmed to fit,
 * sits at `musicVolume`, and ducks under speech with a sidechain compressor.
 * Without a voice track, the music plays alone (with fades).
 */
export function mixMusic(voice: string | null, musicFile: string, seconds: number, out: string, musicVolume = 0.35): string {
  const fade = `afade=t=in:d=0.5,afade=t=out:st=${Math.max(0, seconds - 1.5).toFixed(3)}:d=1.5`;
  if (!voice) {
    ffmpeg(["-stream_loop", "-1", "-i", musicFile, "-t", seconds.toFixed(3), "-af", `volume=${musicVolume},${fade}`, "-ar", "48000", "-ac", "2", out]);
    return out;
  }
  ffmpeg([
    "-i", voice,
    "-stream_loop", "-1", "-i", musicFile,
    "-filter_complex",
    `[0:a]aformat=sample_rates=48000:channel_layouts=stereo,apad,atrim=0:${seconds.toFixed(3)},asplit[v1][v2];` +
      `[1:a]aformat=sample_rates=48000:channel_layouts=stereo,atrim=0:${seconds.toFixed(3)},volume=${musicVolume},${fade}[m];` +
      `[m][v1]sidechaincompress=threshold=0.02:ratio=8:attack=20:release=400[d];` +
      `[d][v2]amix=inputs=2:duration=longest:normalize=0[a]`,
    "-map", "[a]", "-t", seconds.toFixed(3), "-ar", "48000", "-ac", "2", out,
  ]);
  return out;
}

/**
 * Puts the audio on the video and writes an MP4. Captions go in as a soft subtitle
 * track (players can turn them on), and are burned in when burn is set and this
 * ffmpeg has the subtitles filter (libass). Returns whether they were burned.
 */
export function mux(video: string, audio: string | null, out: string, opts: { srt?: string; burn?: boolean } = {}): { burned: boolean } {
  const burn = Boolean(opts.srt && opts.burn && hasFilter("subtitles"));
  const args = ["-i", video];
  if (audio) args.push("-i", audio);
  if (opts.srt && !burn) args.push("-i", opts.srt);
  args.push("-map", "0:v");
  if (audio) args.push("-map", "1:a");
  if (opts.srt && !burn) args.push("-map", `${audio ? 2 : 1}:s`, "-c:s", "mov_text", "-metadata:s:s:0", "language=eng");
  if (burn) {
    const style = "FontName=Helvetica,FontSize=22,PrimaryColour=&H00FFFFFF,OutlineColour=&H80000000,BorderStyle=1,Outline=2,Shadow=0,MarginV=36";
    args.push("-vf", `subtitles='${opts.srt!.replace(/\\/g, "/").replace(/'/g, "\\'").replace(/:/g, "\\:")}':force_style='${style}'`, ...VCODEC);
  } else args.push("-c:v", "copy");
  // Not -shortest: a subtitle track ends at its last cue and would cut the film short.
  if (audio) args.push("-c:a", "aac", "-b:a", "192k");
  args.push("-t", probeDuration(video).toFixed(3));
  args.push("-movflags", "+faststart", out);
  ffmpeg(args);
  return { burned: burn };
}

/** A README-sized GIF. */
export function makeGif(video: string, out: string, opts: { width?: number; fps?: number; start?: number; seconds?: number } = {}): string {
  const trim = [...(opts.start ? ["-ss", opts.start.toFixed(2)] : []), ...(opts.seconds ? ["-t", opts.seconds.toFixed(2)] : [])];
  ffmpeg([...trim, "-i", video, "-vf", `fps=${opts.fps ?? 10},scale=${opts.width ?? 480}:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer:bayer_scale=4`, out]);
  return out;
}

/** One frame of a video as an image. */
export function grabFrame(video: string, at: number, out: string): string {
  ffmpeg(["-ss", at.toFixed(3), "-i", video, "-frames:v", "1", "-q:v", "2", out]);
  return out;
}

export async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "mischief-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function ensureDir(path: string): Promise<void> {
  if (!existsSync(dirname(path))) await mkdir(dirname(path), { recursive: true });
}

/**
 * Frame counts for consecutive parts from their end times, rounded on the frame grid,
 * so the joined video ends exactly where the last part should.
 */
export function partFrames(ends: number[], fps = OUT_FPS): number[] {
  let prev = 0;
  return ends.map((t) => {
    const f = Math.round(t * fps);
    const n = Math.max(0, f - prev);
    prev = f;
    return n;
  });
}

function require_(ok: boolean, msg: string): void {
  if (!ok) throw new Error(msg);
}
