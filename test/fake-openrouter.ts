/**
 * A fake OpenRouter on localhost for offline tests. It answers every endpoint the
 * kit calls with real media made by ffmpeg (a PNG, an MP4, MP3 audio), so the whole
 * pipeline, including the ffmpeg cut, runs end to end without a key or a cent.
 *
 *   const fake = await startFake({ chat: (body) => ({ ...plan JSON... }) });
 *   process.env.OPENROUTER_BASE_URL = fake.url;
 *   ...
 *   fake.calls("/api/v1/videos")   // how many paid submits happened
 *   fake.failNext("/api/v1/videos", 500)
 *   await fake.close();
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface FakeOptions {
  /** Answers a plain chat request with the JSON object the model should return. */
  chat?: (body: any) => unknown;
  /** Transcription answer. Default: verbose_json with words for a fixed sentence. */
  transcribe?: (body: any) => unknown;
  /** Seconds of speech per character of TTS input. */
  speechSecondsPerChar?: number;
  /** Answer speech with a 200 JSON error carrying this message. */
  speechError?: string;
  /** Answer speech with these raw bytes, no audio content type. */
  speechBody?: Buffer;
}

export interface Fake {
  url: string;
  calls(path: string): number;
  requests: { method: string; path: string; body: any }[];
  failNext(path: string, status: number): void;
  /** The next completed job reports an expires_at in the past, so its download is gone. */
  expireNext(): void;
  close(): Promise<void>;
}

/** Inserts a tEXt chunk before IEND, with a correct CRC, so strict decoders (ffmpeg 9) still read the PNG. */
function withText(png: Buffer, text: string): Buffer {
  const data = Buffer.concat([Buffer.from("Comment\0", "latin1"), Buffer.from(text.replace(/[^\x20-\x7e]/g, "?"), "latin1")]);
  const type = Buffer.from("tEXt", "latin1");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
  const iend = png.length - 12;
  return Buffer.concat([png.subarray(0, iend), len, type, data, crc, png.subarray(iend)]);
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function ff(args: string[]) {
  const res = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(res.stderr);
}

export async function startFake(opts: FakeOptions = {}): Promise<Fake> {
  const dir = mkdtempSync(join(tmpdir(), "fake-or-"));
  ff(["-f", "lavfi", "-i", "testsrc2=s=1376x768", "-frames:v", "1", join(dir, "still.png")]);
  ff(["-f", "lavfi", "-i", "testsrc2=s=832x480:r=16", "-t", "3.06", "-pix_fmt", "yuv420p", "-c:v", "libx264", join(dir, "clip.mp4")]);
  ff(["-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000", "-t", "30", "-ac", "2", "-c:a", "libmp3lame", "-b:a", "96k", join(dir, "music.mp3")]);
  const still = readFileSync(join(dir, "still.png"));
  const clip = readFileSync(join(dir, "clip.mp4"));
  const musicBytes = readFileSync(join(dir, "music.mp3"));
  const speechCache = new Map<number, Buffer>();
  const speechFor = (chars: number) => {
    const secs = Math.max(0.5, Math.round(chars * (opts.speechSecondsPerChar ?? 0.06) * 10) / 10);
    if (!speechCache.has(secs)) {
      const out = join(dir, `speech-${secs}.mp3`);
      ff(["-f", "lavfi", "-i", "sine=frequency=220:sample_rate=24000", "-t", String(secs), "-c:a", "libmp3lame", "-b:a", "64k", out]);
      speechCache.set(secs, readFileSync(out));
    }
    return speechCache.get(secs)!;
  };

  const counts = new Map<string, number>();
  const failures = new Map<string, number[]>();
  let expireNext = 0;
  const requests: Fake["requests"] = [];
  const jobs = new Map<string, number>();
  const jobModels = new Map<string, string>();
  let nextJob = 1;

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://x");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    let body: any = undefined;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {}
    const path = url.pathname;
    requests.push({ method: req.method ?? "GET", path, body });
    counts.set(path, (counts.get(path) ?? 0) + 1);
    const json = (status: number, obj: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify(obj));
    };
    if (req.headers.authorization !== "Bearer test-key") return json(401, { error: { message: "No auth credentials found" } });
    // failNext("/api/v1/videos/*/content", 404) fails the next download of any job.
    const wild = path.replace(/^\/api\/v1\/videos\/[^/]+\/content$/, "/api/v1/videos/*/content");
    const queued = failures.get(path) ?? (wild !== path ? failures.get(wild) : undefined);
    if ((req.method === "POST" || wild !== path) && queued && queued.length > 0) {
      const status = queued.shift()!;
      return json(status, { error: { message: `injected ${status}` } });
    }

    if (req.method === "POST" && path === "/api/v1/chat/completions") {
      if (body?.modalities?.includes("image")) {
        // A tEXt chunk with the prompt makes each prompt's image unique and keeps the PNG valid.
        const png = withText(still, JSON.stringify(body.messages ?? ""));
        return json(200, { id: "gen-img", choices: [{ message: { content: "", images: [{ type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } }] } }], usage: { cost: 0.139 } });
      }
      if (body?.modalities?.includes("audio")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": OPENROUTER PROCESSING\n\n");
        const b64 = musicBytes.toString("base64");
        const size = 4 * 4096;
        for (let i = 0; i < b64.length; i += size) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { audio: { data: b64.slice(i, i + size) } } }] })}\n\n`);
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { cost: 0.04 } })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      const answer = opts.chat ? opts.chat(body) : { ok: true };
      return json(200, { id: "gen-chat", choices: [{ message: { content: "```json\n" + JSON.stringify(answer) + "\n```" } }], usage: { cost: 0.002 } });
    }
    if (req.method === "POST" && path === "/api/v1/audio/speech") {
      if (opts.speechError) return json(200, { error: { message: opts.speechError } });
      if (opts.speechBody) {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        return res.end(opts.speechBody);
      }
      const bytes = speechFor(String(body?.input ?? "").length);
      res.writeHead(200, { "Content-Type": "audio/mpeg", "X-Generation-Id": "gen-tts-1" });
      return res.end(bytes);
    }
    if (req.method === "GET" && path === "/api/v1/generation") {
      return json(200, { data: { id: url.searchParams.get("id"), total_cost: 0.0012 } });
    }
    if (req.method === "POST" && path === "/api/v1/audio/transcriptions") {
      if (opts.transcribe) return json(200, opts.transcribe(body));
      const words = "Hello there and welcome to the show.".split(" ").map((w, i) => ({ word: w, start: i * 0.4, end: i * 0.4 + 0.35 }));
      return json(200, { text: words.map((w) => w.word).join(" "), duration: 3, segments: [{ id: 0, start: 0, end: 2.75, text: words.map((w) => w.word).join(" ") }], words, usage: { seconds: 3, cost: 0.0001 } });
    }
    if (req.method === "POST" && path === "/api/v1/videos") {
      const id = `job-${nextJob++}`;
      jobs.set(id, 0);
      jobModels.set(id, String(body?.model));
      return json(200, { id, polling_url: `${fake.url}/api/v1/videos/${id}`, status: "pending" });
    }
    const m = path.match(/^\/api\/v1\/videos\/([^/]+)(\/content)?$/);
    if (req.method === "GET" && m) {
      const id = m[1]!;
      if (!jobs.has(id)) return json(404, { error: { message: "no such job" } });
      if (m[2]) {
        res.writeHead(200, { "Content-Type": "video/mp4" });
        return res.end(clip);
      }
      const polls = jobs.get(id)! + 1;
      jobs.set(id, polls);
      const model = jobModels.get(id);
      if (polls < 2) return json(200, { id, polling_url: `${fake.url}${path}`, status: "in_progress" });
      const expired = expireNext > 0 ? (expireNext--, { expires_at: Math.floor(Date.now() / 1000) - 60 }) : {};
      return json(200, { id, polling_url: `${fake.url}${path}`, status: "completed", ...expired, unsigned_urls: [`${fake.url}/api/v1/videos/${id}/content?index=0`], usage: { cost: model === "tbc/mischief-1" ? 0.015 : 0.76 } });
    }
    json(404, { error: { message: `fake has no ${req.method} ${path}` } });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const fake: Fake = {
    url: `http://127.0.0.1:${port}`,
    calls: (p) => counts.get(p) ?? 0,
    requests,
    failNext: (p, status) => failures.set(p, [...(failures.get(p) ?? []), status]),
    expireNext: () => void expireNext++,
    close: () => new Promise((r) => server.close(() => r())),
  };
  return fake;
}

/** Points the kit at the fake, with a test key and fast polling. */
export function useFake(fake: Fake): void {
  process.env.OPENROUTER_BASE_URL = fake.url;
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.MISCHIEF_POLL_MS = "10";
  process.env.MISCHIEF_GENERATION_WAIT_MS = "10";
}
