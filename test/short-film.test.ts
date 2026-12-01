// End-to-end offline tests: the whole film pipeline against the fake OpenRouter,
// including the real ffmpeg cut. No key, no spend.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFake, useFake, type Fake } from "./fake-openrouter.ts";

const runs = await mkdtemp(join(tmpdir(), "film-runs-"));
process.env.MISCHIEF_RUNS_DIR = runs;
const film = await import("../src/app/film.ts");
const { validatePlan, shotLength } = await import("../src/app/plan.ts");
const { ledgerTotals } = await import("../src/lib/store.ts");
const { probeDuration } = await import("../src/lib/ffmpeg.ts");

const sample = JSON.parse(await readFile("samples/plan.json", "utf8"));
const plan3 = { ...sample, shots: sample.shots.slice(0, 3) };
// Shot 3's line is long, so its clip must hold.
plan3.shots[2] = { ...plan3.shots[2], narration: "word ".repeat(40).trim() + "." };

let fake: Fake;
const quiet = () => {};
before(async () => {
  fake = await startFake({ chat: () => plan3 });
  useFake(fake);
});
after(() => fake.close());

test("validatePlan names every problem", () => {
  assert.throws(() => validatePlan({ title: "t", style: "s", music: "", shots: [{ still: "", motion: "m", duration: 4, narration: "" }] }), /still is missing[\s\S]*duration must be 3 or 5/);
  assert.equal(validatePlan(sample).shots.length, 8);
});

test("shotLength follows the voice and never shortens the clip", () => {
  assert.equal(shotLength(3.06, null), 3.06);
  assert.equal(shotLength(3.06, 1.2), 3.06);
  assert.equal(shotLength(3.06, 4), 4.5);
  assert.equal(film.finalSeconds(3.06), 4);
  assert.equal(film.finalSeconds(20), 15);
});

test("the whole pipeline: plan, stills, previews, star, voice, score, cut, finals", async () => {
  const f = await film.planFilm("a traveller and a robot find water", { name: "e2e", shots: 3, log: quiet });
  assert.equal(f.plan.shots.length, 3);

  const images0 = fake.calls("/api/v1/chat/completions");
  await film.makeStills(f);
  assert.equal(fake.calls("/api/v1/chat/completions") - images0, 3);
  const imageBody = fake.requests.filter((r) => r.body?.modalities?.includes("image")).at(-1)!.body;
  assert.match(imageBody.messages[0].content, /^European ligne claire/);
  assert.ok(existsSync(join(f.dir, "storyboard.html")));

  const videos0 = fake.calls("/api/v1/videos");
  const clips = await film.makePreviews(f, { takes: 2 });
  assert.equal(clips.filter((c) => c.state === "completed").length, 6);
  assert.equal(fake.calls("/api/v1/videos") - videos0, 6);
  // Running the steps again is free.
  await film.makeStills(f);
  await film.makePreviews(f, { takes: 2 });
  assert.equal(fake.calls("/api/v1/videos") - videos0, 6);
  assert.equal(fake.calls("/api/v1/chat/completions") - images0, 3);

  await film.starTake(f, 2, 2);
  await assert.rejects(film.starTake(f, 2, 5), /no finished take 5/);

  const voices = await film.makeVoice(f);
  assert.equal(voices.length, 3);
  assert.ok(voices[2]!.seconds > 5, "the long line is longer than its 5 s clip");
  await film.makeScore(f);

  const parts = await film.timeline(f);
  assert.equal(parts[1]!.clip.endsWith(".mp4"), true);
  assert.ok(parts[2]!.length > 5.06, "shot 3 runs as long as its line");
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = await film.cut(f);
  assert.ok(Math.abs(out.seconds - total) < 0.15, `${out.seconds} vs ${total}`);
  const streams = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", out.film], { encoding: "utf8" }).stdout;
  assert.match(streams, /video/);
  assert.match(streams, /audio/);
  assert.match(streams, /subtitle/);
  assert.match(await readFile(out.srt, "utf8"), /^1\n00:00:00,000 --> /);

  await assert.rejects(film.setHeroes(f, [1, 2, 3, 1, 4]), /no shot 4/);
  await film.setHeroes(f, [3]);
  await film.makeFinals(f);
  const seedance = fake.requests.filter((r) => r.path === "/api/v1/videos" && r.body?.model === "bytedance/seedance-2.0");
  assert.equal(seedance.length, 1);
  assert.equal(seedance[0]!.body.prompt, f.plan.shots[2]!.motion, "the final gets the exact motion prompt");
  assert.equal(seedance[0]!.body.frame_images[0].frame_type, "first_frame");
  assert.ok(seedance[0]!.body.duration >= 4);
  await film.makeFinals(f); // cached
  assert.equal(fake.requests.filter((r) => r.path === "/api/v1/videos" && r.body?.model === "bytedance/seedance-2.0").length, 1);
  const recut = await film.timeline(f);
  assert.equal(recut[2]!.source, "final");
  await film.cut(f);

  const t = await ledgerTotals(f.store.ledger);
  // plan 0.002 + 3 stills 0.139 + 6 clips 0.015 + 3 voice lines 0.0012 + music 0.04 + final 0.76
  assert.equal(t.usd, Math.round((0.002 + 3 * 0.139 + 6 * 0.015 + 3 * 0.0012 + 0.04 + 0.76) * 1e6) / 1e6);
});

test("editing one shot only re-pays for that shot; --again makes a new still version", async () => {
  const f = await film.openFilm("e2e", quiet);
  const planFile = join(f.dir, "plan.json");
  const p = JSON.parse(await readFile(planFile, "utf8"));
  p.shots[0].still += " A hawk circles overhead.";
  await writeFile(planFile, JSON.stringify(p));
  const f2 = await film.openFilm("e2e", quiet);
  const n0 = fake.calls("/api/v1/chat/completions");
  await film.makeStills(f2);
  assert.equal(fake.calls("/api/v1/chat/completions") - n0, 1);
  await film.makeStills(f2, { shots: [2], again: true });
  assert.equal(fake.calls("/api/v1/chat/completions") - n0, 2);
  assert.equal(f2.state.variants[2], 2);
  await assert.rejects(film.makeStills(f2, { again: true }), /--again needs --shot/);
  // Shot 1 has a new still, so it has no takes until previews runs again.
  await assert.rejects(film.timeline(f2), /Shot 1 has no take yet/);
});

test("a narration line edited after voicing stops the cut instead of dropping every line", async () => {
  const f = await film.openFilm("e2e", quiet);
  const planFile = join(f.dir, "plan.json");
  const original = await readFile(planFile, "utf8");
  const p = JSON.parse(original);
  const n = p.shots.findIndex((s: any) => s.narration.trim()) + 1;
  p.shots[n - 1].narration += " And then the wind changed.";
  await writeFile(planFile, JSON.stringify(p));
  try {
    await assert.rejects(film.timeline(await film.openFilm("e2e", quiet)), new RegExp(`Shot ${n} has no narration for its current line`));
  } finally {
    await writeFile(planFile, original);
  }
});

test("CLI: --dry-run prints the estimate and spends nothing", () => {
  const before = fake.requests.length;
  const res = spawnSync(process.execPath, ["--import", "tsx", "src/app/cli.ts", "previews", "e2e", "--takes", "3", "--dry-run"], { encoding: "utf8", env: process.env });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Previews: 3 take\(s\) of 3 shot\(s\) at 480p, about \$0\.\d+/);
  assert.equal(fake.requests.length, before);
  const bad = spawnSync(process.execPath, ["--import", "tsx", "src/app/cli.ts", "previews", "nope"], { encoding: "utf8", env: process.env });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /No film called nope/);
});

test("CLI: .env is loaded before the config is read", async () => {
  const { mkdtemp: mk, writeFile: wf } = await import("node:fs/promises");
  const cwd = await mk(join(tmpdir(), "env-check-"));
  await wf(join(cwd, ".env"), `MISCHIEF_VOICE=sarah\nMISCHIEF_RUNS_DIR=${runs}\n`);
  const env = { ...process.env };
  delete env.MISCHIEF_VOICE;
  delete env.MISCHIEF_RUNS_DIR;
  const tsx = join(process.cwd(), "node_modules", "tsx", "dist", "esm", "index.mjs");
  const res = spawnSync(process.execPath, ["--import", tsx, join(process.cwd(), "src/app/cli.ts"), "voice", "e2e", "--dry-run"], { encoding: "utf8", env, cwd });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\(sarah\)/);
});

test("a final's length comes from the narration even when a take is missing; takes are capped", async () => {
  const f = await film.openFilm("e2e", quiet);
  await assert.rejects(film.timeline(f), /Shot 1 has no take yet/);
  f.state.heroes = [1];
  const timing = await film.shotTiming(f);
  assert.ok(timing[0]!.voice, "shot 1 is voiced");
  const [est] = await film.estimateFinals(f);
  assert.equal(est!.seconds, film.finalSeconds(timing[0]!.length));
  await assert.rejects(film.makePreviews(f, { takes: 13 }), /--takes must be 1 to 12/);
});

test("CLI: a failed clip makes the command exit 1, with no next step", async () => {
  const { spawn } = await import("node:child_process");
  fake.failNext("/api/v1/videos", 401);
  const child = spawn(process.execPath, ["--import", "tsx", "src/app/cli.ts", "previews", "e2e", "--shot", "3", "--takes", "1", "--resolution", "720p"], { env: process.env });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const code = await new Promise<number | null>((r) => child.on("close", r));
  assert.equal(code, 1, out);
  assert.match(out, /1 of 1 previews not made \(see above\)/);
  assert.doesNotMatch(out, /Watch them in/);
});
