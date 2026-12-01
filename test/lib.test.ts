// Offline tests for the shared pipeline library, against the fake OpenRouter in
// fake-openrouter.ts. Nothing here needs a key or spends money.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFake, useFake, type Fake } from "./fake-openrouter.ts";
import { chatJson, image, music, parseJsonReply, speech, transcribe, toTranscript } from "../src/lib/openrouter.ts";
import { decodeChunks, sniffAudio, wrapPcm } from "../src/lib/audio.ts";
import { Store, hashOf, ledgerTotals } from "../src/lib/store.ts";
import { makeClips, type ClipSpec } from "../src/lib/clips.ts";
import { cuesFor, fromText, fromWords, splitSentences, toSrt } from "../src/lib/captions.ts";
import { fitVideo, mixMusic, partFrames, probeDuration, stillVideo, concatVideos } from "../src/lib/ffmpeg.ts";
import { estimateUsd } from "../src/lib/prices.ts";

let fake: Fake;
let dir: string;
const quiet = () => {};

before(async () => {
  fake = await startFake({ chat: () => ({ title: "x", shots: [1, 2] }) });
  useFake(fake);
  dir = await mkdtemp(join(tmpdir(), "lib-test-"));
});
after(() => fake.close());

test("chatJson parses fenced JSON and reports the cost", async () => {
  const out = await chatJson<{ title: string }>({ model: "m", messages: [{ role: "user", content: "hi" }] });
  assert.equal(out.value.title, "x");
  assert.equal(out.costUsd, 0.002);
  assert.equal(fake.requests.at(-1)!.body.response_format.type, "json_object");
});

test("parseJsonReply takes the object out of chatter", () => {
  assert.deepEqual(parseJsonReply('Sure! {"a":1} hope that helps'), { a: 1 });
  assert.throws(() => parseJsonReply("no json here"), /did not return JSON/);
});

test("image returns PNG bytes, 16:9 by default", async () => {
  const out = await image({ model: "google/gemini-3-pro-image", prompt: "a still" });
  assert.equal(out.value.ext, "png");
  assert.equal(fake.requests.at(-1)!.body.image_config.aspect_ratio, "16:9");
  assert.equal(out.estimatedCostUsd, 0.14);
});

test("speech returns MP3 and reads the cost from /generation", async () => {
  const out = await speech({ model: "elevenlabs/eleven-v4-turbo", input: "Hello there.", voice: "george" });
  assert.equal(out.value.ext, "mp3");
  assert.equal(out.costUsd, 0.0012);
  assert.equal(out.estimatedCostUsd, estimateUsd("elevenlabs/eleven-v4-turbo", { characters: 12 }));
  const body = fake.requests.find((r) => r.path === "/api/v1/audio/speech")!.body;
  assert.deepEqual([body.model, body.voice, body.response_format], ["elevenlabs/eleven-v4-turbo", "george", "mp3"]);
});

test("speech: headerless PCM that happens to start with \"{\" is still audio", async () => {
  const pcm = Buffer.alloc(4800, 0);
  pcm[0] = 0x7b;
  const odd = await startFake({ speechBody: pcm });
  try {
    const out = await speech({ model: "m", input: "Hi." }, { baseUrl: odd.url, apiKey: "test-key" });
    assert.equal(out.value.ext, "wav", "wrapped as WAV, not refused");
  } finally {
    await odd.close();
  }
});

test("speech: a 200 with a JSON error is a failure, never cached as audio", async () => {
  const bad = await startFake({ speechError: "provider speech failed" });
  try {
    await assert.rejects(speech({ model: "m", input: "Hi." }, { baseUrl: bad.url, apiKey: "test-key" }), /Speech failed: provider speech failed/);
  } finally {
    await bad.close();
  }
});

test("transcribe sends base64 input_audio and verbose_json, and keeps word timestamps", async () => {
  const out = await transcribe({ model: "openai/whisper-large-v3", audio: new Uint8Array([1, 2, 3]), format: "mp3" });
  assert.equal(out.value.words.length, 7);
  const body = fake.requests.at(-1)!.body;
  assert.equal(body.input_audio.data, "AQID");
  assert.equal(body.response_format, "verbose_json");
  assert.deepEqual(body.timestamp_granularities, ["segment", "word"]);
});

test("transcribe: a 200 with an error is a failure, not an empty transcript", async () => {
  const bad = await startFake({ transcribe: () => ({ error: { message: "provider transcription failed" } }) });
  try {
    await assert.rejects(transcribe({ model: "m", audio: new Uint8Array([1, 2, 3]), format: "mp3" }, { baseUrl: bad.url, apiKey: "test-key" }), /Transcription failed: provider transcription failed/);
  } finally {
    await bad.close();
  }
});

test("toTranscript tolerates missing timestamps", () => {
  const t = toTranscript({ text: " hi ", segments: [{ text: "hi" }], words: [{ text: "hi", start: 0, end: 1 }] });
  assert.equal(t.text, "hi");
  assert.equal(t.segments.length, 0);
  assert.equal(t.words[0]!.word, "hi");
});

test("music decodes streamed chunks into the MP3 the fake sent", async () => {
  const out = await music({ model: "google/lyria-3-clip-preview", prompt: "a calm synth bed" });
  assert.equal(out.value.ext, "mp3");
  assert.equal(out.costUsd, 0.04);
  const path = join(dir, "m.mp3");
  await writeFile(path, out.value.bytes);
  assert.ok(Math.abs(probeDuration(path) - 30) < 0.5);
});

test("decodeChunks decodes padded chunks one by one", () => {
  assert.deepEqual([...decodeChunks(["QQ==", "Qg=="])], [0x41, 0x42]);
});

test("sniffAudio names containers and flags headerless PCM", () => {
  assert.equal(sniffAudio(new Uint8Array([0x49, 0x44, 0x33, 0])), "mp3");
  assert.equal(sniffAudio(wrapPcm(new Uint8Array(4), 48000, 2)), "wav");
  assert.equal(sniffAudio(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])), "pcm");
});

test("a missing key stops before any request, marked not billed", async () => {
  const key = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  const before = fake.requests.length;
  await assert.rejects(image({ model: "m", prompt: "p" }), /OPENROUTER_API_KEY/);
  assert.equal(fake.requests.length, before);
  process.env.OPENROUTER_API_KEY = key;
});

test("Store caches by input hash: a second run is free", async () => {
  const store = new Store(join(dir, "proj"), quiet);
  const run = () => image({ model: "google/gemini-3-pro-image", prompt: "same" });
  const before = fake.calls("/api/v1/chat/completions");
  const a = await store.file("still", "still 1", { p: "same" }, run);
  const b = await store.file("still", "still 1", { p: "same" }, run);
  assert.equal(fake.calls("/api/v1/chat/completions") - before, 1);
  assert.equal(a.path, b.path);
  assert.ok(b.cached);
  const t = await ledgerTotals(store.ledger);
  assert.equal(t.calls, 1);
  assert.equal(t.usd, 0.139);
});

test("hashOf ignores key order", () => {
  assert.equal(hashOf({ a: 1, b: 2 }), hashOf({ b: 2, a: 1 }));
  assert.notEqual(hashOf({ a: 1 }), hashOf({ a: 2 }));
});

test("ledgerTotals: unknown cost makes the total unknown; not-billed failures do not count", async () => {
  const store = new Store(join(dir, "ledger"), quiet);
  await store.record({ at: "", kind: "x", model: "m", costUsd: 0.1, estimatedCostUsd: null, wallTimeMs: 1 });
  await store.record({ at: "", kind: "x", model: "m", costUsd: null, estimatedCostUsd: null, wallTimeMs: 1, billing: "not_billed" });
  assert.equal((await ledgerTotals(store.ledger)).usd, 0.1);
  await store.record({ at: "", kind: "y", model: "m", costUsd: null, estimatedCostUsd: null, wallTimeMs: 1 });
  assert.equal((await ledgerTotals(store.ledger)).usd, null);
});

async function startFrame(name: string): Promise<string> {
  const out = await image({ model: "google/gemini-3-pro-image", prompt: name });
  const path = join(dir, `${name}.png`);
  await writeFile(path, out.value.bytes);
  return path;
}

test("makeClips: clips cached, never submitted twice", async () => {
  const store = new Store(join(dir, "clips"), quiet);
  const img = await startFrame("clips");
  const specs: ClipSpec[] = [1, 2].map((take) => ({ image: img, prompt: "slow push in", duration: 3, resolution: "480p", take, label: `take ${take}` }));
  const before = fake.calls("/api/v1/videos");
  const first = await makeClips(store, specs, { log: quiet });
  assert.deepEqual(first.map((r) => r.state), ["completed", "completed"]);
  const again = await makeClips(store, specs, { log: quiet });
  assert.ok(again.every((r) => r.cached));
  assert.equal(fake.calls("/api/v1/videos") - before, 2);
  assert.equal((await ledgerTotals(store.ledger)).usd, 0.03);
});

test("makeClips: a saved submitted job is resumed, not paid again", async () => {
  const store = new Store(join(dir, "resume"), quiet);
  const img = await startFrame("resume");
  const spec: ClipSpec = { image: img, prompt: "drift", duration: 3, resolution: "480p", take: 1, label: "t1" };
  // Submit by hand and save the record the way an interrupted run would leave it.
  const res = await fetch(`${fake.url}/api/v1/videos`, { method: "POST", headers: { Authorization: "Bearer test-key" }, body: "{}" });
  const job = (await res.json()) as any;
  const { clipKey } = await import("../src/lib/clips.ts");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(store.cacheDir, { recursive: true });
  await writeFile(join(store.cacheDir, `${await clipKey(spec)}.clip.json`), JSON.stringify({ state: "submitted", label: "t1", prompt: "drift", duration: 3, resolution: "480p", jobId: job.id, pollingUrl: job.polling_url, estimatedCostUsd: 0.015, at: "" }));
  const before = fake.calls("/api/v1/videos");
  const [r] = await makeClips(store, [spec], { log: quiet });
  assert.equal(r!.state, "completed");
  assert.equal(fake.calls("/api/v1/videos"), before);
});

test("makeClips: a 401 stops the batch; a 5xx is not resubmitted without retryFailed", async () => {
  const store = new Store(join(dir, "guard"), quiet);
  const img = await startFrame("guard");
  const specs: ClipSpec[] = [1, 2, 3, 4].map((take) => ({ image: img, prompt: "wind", duration: 3, resolution: "480p", take, label: `t${take}` }));
  fake.failNext("/api/v1/videos", 401);
  const out = await makeClips(store, specs, { log: quiet, concurrency: 1 });
  assert.equal(out[0]!.state, "failed");
  assert.ok(out.slice(1).every((r) => r.state === "skipped"));

  const store2 = new Store(join(dir, "guard2"), quiet);
  const one = [specs[0]!];
  fake.failNext("/api/v1/videos", 502);
  assert.equal((await makeClips(store2, one, { log: quiet }))[0]!.state, "failed");
  const before = fake.calls("/api/v1/videos");
  assert.equal((await makeClips(store2, one, { log: quiet }))[0]!.state, "skipped");
  assert.equal(fake.calls("/api/v1/videos"), before);
  assert.equal((await makeClips(store2, one, { log: quiet, retryFailed: true }))[0]!.state, "completed");
  const t = await ledgerTotals(store2.ledger);
  assert.equal(t.usd, 0.03, "the 502 may have been billed, so its estimate counts");
});

test("makeClips: two identical specs make one job, not two charges", async () => {
  const store = new Store(join(dir, "dedupe"), quiet);
  const img = await startFrame("dedupe");
  const spec: ClipSpec = { image: img, prompt: "the same move", duration: 3, resolution: "480p", take: 1, label: "a" };
  const before = fake.calls("/api/v1/videos");
  const out = await makeClips(store, [spec, { ...spec, label: "b" }], { log: quiet });
  assert.equal(fake.calls("/api/v1/videos") - before, 1);
  assert.deepEqual(out.map((r) => [r.spec.label, r.state]), [["a", "completed"], ["b", "completed"]]);
  assert.equal(out[0]!.path, out[1]!.path);
  assert.equal((await ledgerTotals(store.ledger)).usd, 0.015);
});

test("makeClips: a completed job is in the ledger even when its download fails, and only once", async () => {
  const store = new Store(join(dir, "dlfail"), quiet);
  const img = await startFrame("dlfail");
  const spec: ClipSpec = { image: img, prompt: "download trouble", duration: 3, resolution: "480p", take: 1, label: "d" };
  fake.failNext("/api/v1/videos/*/content", 404);
  const [first] = await makeClips(store, [spec], { log: quiet });
  assert.equal(first!.state, "submitted", "a failed download keeps the job to resume");
  assert.equal((await ledgerTotals(store.ledger)).usd, 0.015, "billed once the job completed");
  if (first!.state === "submitted") {
    const [again] = await makeClips(store, [spec], { log: quiet });
    assert.equal(again!.state, "completed");
    assert.equal((await ledgerTotals(store.ledger)).usd, 0.015, "the resumed download is not counted again");
  }
});

test("makeClips: an expired download is not resumed forever; --retry-failed pays for a new clip", async () => {
  const store = new Store(join(dir, "expired"), quiet);
  const img = await startFrame("expired");
  const spec: ClipSpec = { image: img, prompt: "gone by morning", duration: 3, resolution: "480p", take: 1, label: "x" };
  fake.expireNext();
  const before = fake.calls("/api/v1/videos");
  const [first] = await makeClips(store, [spec], { log: quiet });
  assert.equal(first!.state, "failed");
  assert.match(first!.error!, /expired/);
  const [held] = await makeClips(store, [spec], { log: quiet });
  assert.equal(held!.state, "skipped", "no new charge without --retry-failed");
  const [again] = await makeClips(store, [spec], { log: quiet, retryFailed: true });
  assert.equal(again!.state, "completed");
  assert.equal(fake.calls("/api/v1/videos") - before, 2);
  assert.equal((await ledgerTotals(store.ledger)).usd, 0.03, "both jobs were billed, each counted once");
});

test("makeClips: a completed clip whose file is gone is fetched again from its job, not paid twice", async () => {
  const store = new Store(join(dir, "lostfile"), quiet);
  const img = await startFrame("lostfile");
  const spec: ClipSpec = { image: img, prompt: "misplaced", duration: 3, resolution: "480p", take: 1, label: "l" };
  const [first] = await makeClips(store, [spec], { log: quiet });
  assert.equal(first!.state, "completed");
  await rm(first!.path!);
  const before = fake.calls("/api/v1/videos");
  const [again] = await makeClips(store, [spec], { log: quiet });
  assert.equal(again!.state, "completed");
  assert.ok(existsSync(again!.path!));
  assert.equal(fake.calls("/api/v1/videos") - before, 0, "no new submit");
  assert.equal((await ledgerTotals(store.ledger)).usd, 0.015);
});

test("captions: words, text fallback and SRT", () => {
  const cues = fromWords([
    { word: "One", start: 0, end: 0.3 },
    { word: "two.", start: 0.3, end: 0.6 },
    { word: "Three", start: 1, end: 1.4 },
  ], 10);
  assert.deepEqual(cues.map((c) => c.text), ["One two.", "Three"]);
  assert.equal(cues[0]!.start, 10);
  const spread = fromText("A short one. And a second, longer sentence here.", 10);
  assert.equal(spread.length, 2);
  assert.ok(Math.abs(spread.at(-1)!.end - 10) < 1e-9);
  assert.match(toSrt(spread), /^1\n00:00:00,000 --> 00:00:0\d,\d{3}\nA short one\.\n/);
  assert.equal(cuesFor({ text: "Hi. There." }, 4).length, 2);
  const mixed = cuesFor({ text: "", words: [{ word: "Timed.", start: 1, end: 1.5 }], segments: [{ start: 0, end: 2, text: "Timed." }, { start: 60, end: 62, text: "No word times here." }] }, 120);
  assert.deepEqual(mixed.map((c) => c.text), ["Timed.", "No word times here."], "a segment without words keeps its captions");
  assert.ok(splitSentences("a, ".repeat(20) + "end.").length > 1);
});

test("ffmpeg: fit modes give exact lengths; parts join without drift", async () => {
  const img = await startFrame("ff");
  const clip = join(dir, "c.mp4");
  await writeFile(clip, await readFile((await makeClips(new Store(join(dir, "ffc"), quiet), [{ image: img, prompt: "x", duration: 3, resolution: "480p", take: 1, label: "c" }], { log: quiet }))[0]!.path!));
  for (const mode of ["hold", "loop", "pingpong"] as const) {
    const out = fitVideo(clip, 7.5, join(dir, `fit-${mode}.mp4`), mode);
    assert.ok(Math.abs(probeDuration(out) - 7.5) < 0.05, `${mode}: ${probeDuration(out)}`);
  }
  const s = stillVideo(img, 2, join(dir, "still.mp4"), { push: true });
  const joined = concatVideos([s, join(dir, "fit-hold.mp4")], join(dir, "joined.mp4"), dir);
  assert.ok(Math.abs(probeDuration(joined) - 9.5) < 0.1);
  assert.deepEqual(partFrames([1.01, 2.02, 3.03]), [24, 24, 25]);
  const mixed = mixMusic(null, join(dir, "m.mp3"), 5, join(dir, "mix.wav"));
  assert.ok(existsSync(mixed));
});
