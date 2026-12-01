/**
 * clips.ts: mischief clips for a pipeline, cached by input hash, with the job id
 * saved before polling so a crash or Ctrl-C resumes instead of paying again.
 *
 * Each clip record lives at runs/<project>/cache/<hash>.clip.json with one state:
 *
 *   (none) --submit ok--> submitted --poll+download ok--> completed
 *     |                       |
 *     +--submit refused--> failed <--job failed/cancelled/expired--+
 *
 * A poll or download error leaves the clip `submitted`; the next run resumes that
 * job for free. A `failed` clip that may have been billed (a 5xx or network error
 * on submit) is not submitted again unless retryFailed is set, because the first
 * job may be running at OpenRouter: check https://openrouter.ai/activity first.
 * Batches run 3 at a time and stop when createBatchGuard says so.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  billingOutcome,
  createBatchGuard,
  download,
  estimateCostUsd,
  mapWithConcurrency,
  poll,
  resumableJob,
  submit,
  MischiefError,
  MISCHIEF_MODEL,
  type ClientOptions,
  type Duration,
  type Resolution,
  type VideoJob,
} from "../mischief.ts";
import { fileSha, hashOf, money, seconds, writeAtomic, type Store } from "./store.ts";

export interface ClipSpec {
  /** Start frame on disk. */
  image: string;
  prompt: string;
  duration: Duration;
  resolution: Resolution;
  /** Take number: 1, 2, ... Two takes of the same shot are two different paid clips. */
  take: number;
  /** For logs: "shot 3 take 2". */
  label: string;
}

export type ClipState = "submitted" | "completed" | "failed";

export interface ClipRecord {
  state: ClipState;
  label: string;
  prompt: string;
  duration: Duration;
  resolution: Resolution;
  jobId?: string;
  pollingUrl?: string;
  file?: string;
  costUsd?: number | null;
  estimatedCostUsd: number;
  wallTimeMs?: number;
  error?: string;
  billing?: "not_billed" | "may_be_billed";
  /** True once the completed job's cost is in the ledger, so a resumed download does not count it twice. */
  costRecorded?: boolean;
  at: string;
}

export interface ClipResult {
  spec: ClipSpec;
  /** "skipped" means not attempted: the batch stopped, or a may-be-billed failure needs retryFailed. */
  state: ClipState | "skipped";
  path?: string;
  record?: ClipRecord;
  cached?: boolean;
  error?: string;
}

export interface ClipOptions {
  client?: ClientOptions;
  concurrency?: number;
  retryFailed?: boolean;
  log?: (line: string) => void;
}

export async function clipKey(spec: ClipSpec) {
  return hashOf({ model: MISCHIEF_MODEL, image: await fileSha(spec.image), prompt: spec.prompt, duration: spec.duration, resolution: spec.resolution, take: spec.take });
}

export const estimateClips = (specs: ClipSpec[]) => specs.reduce((a, s) => a + estimateCostUsd(s.duration, s.resolution), 0);

/**
 * A finished job whose output is gone (about 24 h after completion). Resuming it can never
 * work, so it becomes a failed, possibly billed clip: --retry-failed pays for a new one.
 */
export function downloadExpired(err: unknown): boolean {
  return err instanceof MischiefError && err.phase === "download" && err.status === 410;
}

/** Makes (or resumes, or reuses) every clip. Results keep the order of specs. */
export async function makeClips(store: Store, specs: ClipSpec[], opts: ClipOptions = {}): Promise<ClipResult[]> {
  const log = opts.log ?? console.log;
  const guard = createBatchGuard();
  const client: ClientOptions = { baseUrl: process.env.OPENROUTER_BASE_URL, pollIntervalMs: Number(process.env.MISCHIEF_POLL_MS ?? 5000), ...opts.client };
  await mkdir(store.cacheDir, { recursive: true });

  // Two specs with the same inputs are one clip: the second waits for the first
  // instead of submitting (and paying for) the same job again.
  const inflight = new Map<string, Promise<ClipResult>>();
  const settled = await mapWithConcurrency(specs, opts.concurrency ?? 3, async (spec): Promise<ClipResult> => {
    const key = await clipKey(spec);
    const running = inflight.get(key);
    if (running) return { ...(await running), spec, cached: true };
    const p = one(spec, key);
    inflight.set(key, p);
    return p;
  });

  async function one(spec: ClipSpec, key: string): Promise<ClipResult> {
    const recPath = join(store.cacheDir, `${key}.clip.json`);
    const save = (r: ClipRecord) => writeAtomic(recPath, JSON.stringify(r, null, 2));
    let rec: ClipRecord | null = existsSync(recPath) ? JSON.parse(await readFile(recPath, "utf8")) : null;

    if (rec?.state === "completed" && rec.file && existsSync(join(store.cacheDir, rec.file))) {
      return { spec, state: "completed", path: join(store.cacheDir, rec.file), record: rec, cached: true };
    }
    if (rec?.state === "failed" && rec.billing === "may_be_billed" && !opts.retryFailed) {
      const msg = `${spec.label}: an earlier submit may have been billed (${rec.error}). Check https://openrouter.ai/activity, then rerun with --retry-failed to submit it again.`;
      log(msg);
      return { spec, state: "skipped", record: rec, error: msg };
    }

    const started = Date.now();
    let job: VideoJob;
    // A completed job whose file is gone is fetched again from the same job (no new charge)
    // while its download lasts; an expired one becomes a failed, possibly billed clip.
    if ((rec?.state === "submitted" || rec?.state === "completed") && rec.jobId) {
      log(`${spec.label}: resuming job ${rec.jobId} (no new charge)`);
      job = { id: rec.jobId, polling_url: rec.pollingUrl ?? `/api/v1/videos/${rec.jobId}`, status: "pending" };
    } else {
      if (guard.stopped) return { spec, state: "skipped", error: "batch stopped" };
      const estimate = estimateCostUsd(spec.duration, spec.resolution);
      try {
        job = await submit({ image: spec.image, prompt: spec.prompt, duration: spec.duration, resolution: spec.resolution }, client);
      } catch (err) {
        const billing = billingOutcome(err);
        rec = { state: "failed", label: spec.label, prompt: spec.prompt, duration: spec.duration, resolution: spec.resolution, estimatedCostUsd: estimate, error: errText(err), billing, at: new Date().toISOString() };
        await save(rec);
        await store.record({ at: rec.at, kind: "clip", label: spec.label, model: MISCHIEF_MODEL, costUsd: null, estimatedCostUsd: estimate, wallTimeMs: Date.now() - started, billing, error: rec.error });
        if (guard.failed(err)) log(`${spec.label}: ${rec.error}\nStopping the batch: the clips left would fail the same way or keep paying for failures.`);
        else log(`${spec.label}: failed (${billing}): ${rec.error}`);
        return { spec, state: "failed", record: rec, error: rec.error };
      }
      guard.succeeded();
      rec = { state: "submitted", label: spec.label, prompt: spec.prompt, duration: spec.duration, resolution: spec.resolution, jobId: job.id, pollingUrl: job.polling_url, estimatedCostUsd: estimate, at: new Date().toISOString() };
      await save(rec); // before polling, so an interrupted run resumes this job
      log(`${spec.label}: submitted ${job.id}`);
    }

    try {
      const done = await poll(job, client);
      const cost = typeof done.usage?.cost === "number" ? done.usage.cost : null;
      // The job is billed once it completes, so it goes in the ledger now, before the
      // download: a download that fails (or expires) still shows in the totals. Once only.
      if (!rec!.costRecorded) {
        rec = { ...rec!, costUsd: cost, costRecorded: true, wallTimeMs: Date.now() - started };
        await save(rec);
        await store.record({ at: new Date().toISOString(), kind: "clip", label: spec.label, model: MISCHIEF_MODEL, costUsd: cost, estimatedCostUsd: rec.estimatedCostUsd, wallTimeMs: rec.wallTimeMs! });
      }
      const bytes = await download(done, client);
      const file = `${key}.mp4`;
      await writeAtomic(join(store.cacheDir, file), bytes);
      rec = { ...rec!, state: "completed", file, costUsd: cost, wallTimeMs: Date.now() - started, at: new Date().toISOString() };
      await save(rec);
      log(`${spec.label}: ${money(cost ?? rec.estimatedCostUsd)}${cost === null ? " (estimate)" : ""}, ${seconds(rec.wallTimeMs!)}`);
      return { spec, state: "completed", path: join(store.cacheDir, file), record: rec };
    } catch (err) {
      if (resumableJob(err) && !downloadExpired(err)) {
        log(`${spec.label}: ${errText(err)} The job id is saved: run the same command again to resume it for free.`);
        return { spec, state: "submitted", record: rec!, error: errText(err) };
      }
      rec = { ...rec!, state: "failed", error: errText(err), billing: billingOutcome(err), at: new Date().toISOString() };
      await save(rec);
      if (!rec.costRecorded) await store.record({ at: rec.at, kind: "clip", label: spec.label, model: MISCHIEF_MODEL, costUsd: null, estimatedCostUsd: rec.estimatedCostUsd, wallTimeMs: Date.now() - started, billing: rec.billing, error: rec.error });
      log(`${spec.label}: ${rec.error}`);
      return { spec, state: "failed", record: rec, error: rec.error };
    }
  }

  return settled.map((s, i) => (s.status === "fulfilled" ? s.value : { spec: specs[i]!, state: "failed", error: errText(s.reason) }));
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
