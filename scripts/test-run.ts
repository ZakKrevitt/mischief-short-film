/**
 * The smallest real run: one still and one mischief preview from the sample plan.
 *
 *   npm run test-run                 shot 1 of samples/plan.json: one still and one 3 s 480p take
 *   npm run test-run -- --shot 4     another shot
 *
 * About $0.155 (a still about $0.14, a 3 s 480p clip $0.015). Cached: a second run is free.
 * Writes media/sample-shot<N>.jpg, .mp4 and .gif, and appends the costs to media/runs.jsonl.
 * The full film is the same commands on the same project: npm run stills -- sample, and so on.
 */

import { existsSync } from "node:fs";
import { appendFile, copyFile, mkdir } from "node:fs/promises";
import { parseArgs } from "node:util";
import { ledgerTotals, money, seconds } from "../src/lib/store.ts";
import { ffmpeg, makeGif, requireFfmpeg } from "../src/lib/ffmpeg.ts";
import { importPlan, makePreviews, makeStills } from "../src/app/film.ts";

if (existsSync(".env")) process.loadEnvFile(".env");
const { values } = parseArgs({ options: { shot: { type: "string", default: "1" }, name: { type: "string", default: "sample" } } });
const shot = Number(values.shot);
const started = Date.now();
requireFfmpeg();

const film = await importPlan("samples/plan.json", values.name);
const before = (await ledgerTotals(film.store.ledger)).usd ?? 0;
const [still] = await makeStills(film, { shots: [shot] });
const [take] = await makePreviews(film, { shots: [shot], takes: 1, resolution: "480p" });
if (take?.state !== "completed" || !take.path) throw new Error(`The preview did not finish (${take?.state}): ${take?.error ?? ""}`);

await mkdir("media", { recursive: true });
const base = `media/${values.name}-shot${shot}`;
ffmpeg(["-i", still!, "-vf", "scale=1280:-2", "-q:v", "3", `${base}.jpg`]);
await copyFile(take.path, `${base}.mp4`);
makeGif(take.path, `${base}.gif`, { width: 480, fps: 12 });
const after = await ledgerTotals(film.store.ledger);
const line = {
  at: new Date().toISOString(),
  run: "test-run",
  shot,
  still: still,
  clip: take.path,
  costUsd: after.usd === null ? null : Math.round((after.usd - before) * 1e6) / 1e6,
  byKind: after.byKind,
  wallTimeMs: Date.now() - started,
};
await appendFile("media/runs.jsonl", JSON.stringify(line) + "\n");
console.log(`\n${base}.jpg, .mp4 and .gif written. This run ${money(line.costUsd)}, ${seconds(line.wallTimeMs)}.`);
console.log(`Open ${film.dir}/storyboard.html to see it. The rest of the film: npm run stills -- ${film.name}, then previews, voice, score, cut.`);
