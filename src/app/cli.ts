/**
 * The npm run commands. Each paid command prints its estimate first; add --dry-run
 * to see the estimate and stop. Every paid output is cached, so running a command
 * again only pays for what changed.
 */

import "./env.ts";
import { parseArgs } from "node:util";
import type { Resolution } from "../mischief.ts";
import { ledgerTotals, money, seconds } from "../lib/store.ts";
import { listProjects } from "../lib/project.ts";
import {
  cut, estimateFinals, estimatePreviews, estimateStills, estimateVoice, importPlan, makeFinals, makePreviews, makeScore,
  makeStills, makeVoice, openFilm, planFilm, setHeroes, starTake, status, shotNumbers,
} from "./film.ts";
import { estimateUsd } from "../lib/prices.ts";
import { config } from "./config.ts";


const [command, ...rest] = process.argv.slice(2);
const { values, positionals } = parseArgs({
  args: rest,
  allowPositionals: true,
  options: {
    name: { type: "string" },
    shots: { type: "string" },
    style: { type: "string" },
    from: { type: "string" },
    shot: { type: "string", multiple: true },
    again: { type: "boolean" },
    takes: { type: "string" },
    resolution: { type: "string" },
    track: { type: "string" },
    burn: { type: "boolean" },
    gif: { type: "boolean" },
    "no-music": { type: "boolean" },
    "retry-failed": { type: "boolean" },
    "dry-run": { type: "boolean" },
  },
});

const started = Date.now();
let opened: { ledger: string; before: number | null } | null = null;
async function open() {
  const film = await openFilm(need("the project name"));
  opened = { ledger: film.store.ledger, before: (await ledgerTotals(film.store.ledger)).usd };
  return film;
}
async function runTotal(): Promise<string> {
  if (!opened) return "";
  const after = (await ledgerTotals(opened.ledger)).usd;
  const spent = after === null || opened.before === null ? null : Math.round((after - opened.before) * 1e6) / 1e6;
  return `this run ${money(spent)}, project total ${money(after)}, `;
}
const shotList = () => (values.shot ?? []).flatMap((s) => s.split(",")).map(Number);
const need = (what: string) => {
  const v = positionals.shift();
  if (!v) throw new Error(`Missing ${what}. See README.md for the commands.`);
  return v;
};

async function main() {
  switch (command) {
    case "plan": {
      if (values.from) {
        const film = await importPlan(values.from, values.name ?? need("a project name (--name)"));
        console.log(`Plan imported to ${film.dir}/plan.json. Next: npm run stills -- ${film.name}`);
        return;
      }
      const idea = positionals.join(" ").trim();
      if (!idea) throw new Error('Give an idea: npm run plan -- "a lighthouse keeper teaches a gull to fish"');
      if (values["dry-run"]) return console.log(`Plan: one ${config.chatModel} call, usually under $0.01.`);
      await planFilm(idea, { name: values.name, shots: values.shots ? Number(values.shots) : undefined, style: values.style });
      return;
    }
    case "stills": {
      const film = await open();
      const shots = shotNumbers(film, shotList());
      console.log(`Stills: ${shots.length} with ${config.imageModel}, about ${money(estimateStills(film, shots))} before cached ones.`);
      if (values["dry-run"]) return;
      await makeStills(film, { shots: shotList(), again: values.again });
      console.log(`Storyboard: ${film.dir}/storyboard.html. Next: npm run previews -- ${film.name}`);
      return;
    }
    case "previews": {
      const film = await open();
      const takes = Number(values.takes ?? 2);
      const resolution = (values.resolution ?? "480p") as Resolution;
      const shots = shotNumbers(film, shotList());
      console.log(`Previews: ${takes} take(s) of ${shots.length} shot(s) at ${resolution}, about ${money(await estimatePreviews(film, shots, takes, resolution))} before cached ones.`);
      if (values["dry-run"]) return;
      const results = await makePreviews(film, { shots: shotList(), takes, resolution, retryFailed: values["retry-failed"] });
      const unfinished = results.filter((r) => r.state !== "completed");
      if (unfinished.length) {
        console.log(`${unfinished.length} of ${results.length} previews not made (see above). Finished ones are kept; run npm run previews -- ${film.name} again to finish the rest.`);
        process.exitCode = 1;
        return;
      }
      console.log(`Watch them in ${film.dir}/storyboard.html, then star one per shot: npm run star -- ${film.name} <shot> <take>`);
      return;
    }
    case "star": {
      const film = await open();
      const shot = Number(need("the shot number"));
      const take = Number(need("the take number"));
      await starTake(film, shot, take);
      console.log(`Shot ${shot}: take ${take} starred.`);
      return;
    }
    case "voice": {
      const film = await open();
      console.log(`Voice: ${config.speechModel} (${config.voice}), about ${money(estimateVoice(film))} before cached lines.`);
      if (values["dry-run"]) return;
      const lines = await makeVoice(film);
      const total = lines.reduce((a, l) => a + (l?.seconds ?? 0), 0);
      console.log(`${lines.filter(Boolean).length} lines, ${total.toFixed(1)} s of narration. Next: npm run score -- ${film.name}`);
      return;
    }
    case "score": {
      const film = await open();
      if (!values.track) console.log(`Score: one ${config.musicModel} clip, about ${money(estimateUsd(config.musicModel, { clips: 1 }))}.`);
      if (values["dry-run"]) return;
      const path = await makeScore(film, { track: values.track });
      console.log(`Score: ${path}. Next: npm run cut -- ${film.name}`);
      return;
    }
    case "cut": {
      const film = await open();
      await cut(film, { burn: values.burn, gif: values.gif, noMusic: values["no-music"] });
      return;
    }
    case "hero": {
      const film = await open();
      await setHeroes(film, positionals.map(Number));
      const est = await estimateFinals(film);
      console.log(est.length ? est.map((e) => `Shot ${e.shot}: ${e.seconds} s at 720p, about ${money(e.usd)}`).join("\n") + `\nNext: npm run final -- ${film.name}` : "No hero shots.");
      return;
    }
    case "final": {
      const film = await open();
      const est = await estimateFinals(film);
      const sum = est.some((e) => e.usd === null) ? null : est.reduce((a, e) => a + e.usd!, 0);
      console.log(`Finals: ${est.map((e) => `shot ${e.shot} (${e.seconds} s, ${money(e.usd)})`).join(", ") || "none"}. About ${money(sum)} before cached ones.`);
      if (values["dry-run"]) return;
      await makeFinals(film, { retryFailed: values["retry-failed"] });
      console.log(`Finals done. Recut with them: npm run cut -- ${film.name}`);
      return;
    }
    case "status": {
      const film = await open();
      console.log((await status(film)).join("\n"));
      return;
    }
    case "projects": {
      for (const name of await listProjects("plan.json")) {
        const film = await openFilm(name, () => {});
        const t = await ledgerTotals(film.store.ledger);
        console.log(`${name}: "${film.plan.title}", ${film.plan.shots.length} shots, ${money(t.usd)} spent`);
      }
      return;
    }
    default:
      throw new Error(`Unknown command "${command ?? ""}". Commands: plan, stills, previews, star, voice, score, cut, hero, final, status, projects.`);
  }
}

main()
  .then(async () => console.log(`(${await runTotal()}${seconds(Date.now() - started)})`))
  .catch(async (err) => {
    console.error(err instanceof Error ? err.message : err);
    if (opened) console.error(`(${await runTotal()}${seconds(Date.now() - started)})`);
    process.exitCode = 1;
  });
