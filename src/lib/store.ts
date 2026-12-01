/**
 * store.ts: every paid output is cached by a hash of its inputs, so running a step
 * again never pays twice for the same thing, and every paid call is written to a
 * cost ledger with its cost and wall time.
 *
 *   runs/<project>/cache/<hash>.<ext>    the output (a still, a voice line, a clip)
 *   runs/<project>/cache/<hash>.json     what made it, what it cost, how long it took
 *   runs/<project>/costs.jsonl           one line per paid call, cached hits excluded
 *
 * To make a new version on purpose (regenerate a still), change an input such as
 * `variant`; the old file stays where it is.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { billingOutcome } from "../mischief.ts";
import type { Paid } from "./openrouter.ts";

export interface Entry {
  kind: string;
  file?: string;
  model: string;
  costUsd: number | null;
  estimatedCostUsd: number | null;
  wallTimeMs: number;
  at: string;
  inputs: unknown;
  /** For JSON outputs (plans, transcripts): the value itself. */
  value?: unknown;
}

export interface LedgerLine {
  at: string;
  kind: string;
  model: string;
  label?: string;
  costUsd: number | null;
  estimatedCostUsd: number | null;
  wallTimeMs: number;
  /** Set when the call failed: whether it may still have cost money. */
  billing?: "not_billed" | "may_be_billed";
  error?: string;
}

/** Key order does not change the hash. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().filter((k) => obj[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

export const hashOf = (inputs: unknown) => createHash("sha256").update(stableStringify(inputs)).digest("hex").slice(0, 16);

export async function fileSha(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex").slice(0, 16);
}

export async function writeAtomic(path: string, data: string | Uint8Array): Promise<void> {
  const tmp = `${path}.${process.pid}-${++writes}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}
let writes = 0;

export class Store {
  readonly cacheDir: string;
  readonly ledger: string;

  constructor(readonly dir: string, private log: (line: string) => void = console.log) {
    this.cacheDir = join(dir, "cache");
    this.ledger = join(dir, "costs.jsonl");
  }

  async entry(inputs: unknown): Promise<Entry | null> {
    const meta = join(this.cacheDir, `${hashOf(inputs)}.json`);
    if (!existsSync(meta)) return null;
    const e = JSON.parse(await readFile(meta, "utf8")) as Entry;
    if (e.file && !existsSync(join(this.cacheDir, e.file))) return null;
    return e;
  }

  /** A paid call that returns bytes. Returns the file path; a cached hit costs nothing. */
  async file(
    kind: string,
    label: string,
    inputs: unknown,
    run: () => Promise<Paid<{ bytes: Uint8Array; ext: string }>>,
    estimate: number | null = null,
  ): Promise<{ path: string; entry: Entry; cached: boolean }> {
    const hit = await this.entry(inputs);
    if (hit?.file) {
      this.log(`${label}: cached (${hit.file}), $0`);
      return { path: join(this.cacheDir, hit.file), entry: hit, cached: true };
    }
    const out = await this.call(kind, label, run, estimate);
    const hash = hashOf(inputs);
    const file = `${hash}.${out.value.ext}`;
    await mkdir(this.cacheDir, { recursive: true });
    await writeAtomic(join(this.cacheDir, file), out.value.bytes);
    const entry = this.toEntry(kind, out, inputs, { file });
    await writeAtomic(join(this.cacheDir, `${hash}.json`), JSON.stringify(entry, null, 2));
    return { path: join(this.cacheDir, file), entry, cached: false };
  }

  /** A paid call that returns JSON (a plan, a transcript). */
  async json<T>(kind: string, label: string, inputs: unknown, run: () => Promise<Paid<T>>, estimate: number | null = null): Promise<{ value: T; entry: Entry; cached: boolean }> {
    const hit = await this.entry(inputs);
    if (hit && hit.value !== undefined) {
      this.log(`${label}: cached, $0`);
      return { value: hit.value as T, entry: hit, cached: true };
    }
    const out = await this.call(kind, label, run, estimate);
    const hash = hashOf(inputs);
    await mkdir(this.cacheDir, { recursive: true });
    const entry = this.toEntry(kind, out, inputs, { value: out.value });
    await writeAtomic(join(this.cacheDir, `${hash}.json`), JSON.stringify(entry, null, 2));
    return { value: out.value, entry, cached: false };
  }

  /** Runs one paid call and writes the ledger line, on success or failure. Never retries. */
  private async call<T>(kind: string, label: string, run: () => Promise<Paid<T>>, estimate: number | null): Promise<Paid<T>> {
    try {
      const out = await run();
      await this.record({
        at: new Date().toISOString(),
        kind,
        label,
        model: out.model,
        costUsd: out.costUsd,
        estimatedCostUsd: out.estimatedCostUsd,
        wallTimeMs: out.wallTimeMs,
      });
      this.log(`${label}: ${money(out.costUsd ?? out.estimatedCostUsd)}${out.costUsd === null ? " (estimate)" : ""}, ${seconds(out.wallTimeMs)}`);
      return out;
    } catch (err) {
      const billing = billingOutcome(err);
      await this.record({
        at: new Date().toISOString(),
        kind,
        label,
        model: "",
        costUsd: null,
        estimatedCostUsd: estimate,
        wallTimeMs: 0,
        billing,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  async record(line: LedgerLine): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await appendFile(this.ledger, JSON.stringify(line) + "\n");
  }

  private toEntry<T>(kind: string, out: Paid<T>, inputs: unknown, extra: Partial<Entry>): Entry {
    return {
      kind,
      model: out.model,
      costUsd: out.costUsd,
      estimatedCostUsd: out.estimatedCostUsd,
      wallTimeMs: out.wallTimeMs,
      at: new Date().toISOString(),
      inputs,
      ...extra,
    };
  }
}

/**
 * Totals from the ledger. A line with no known cost (no usage.cost and no price on
 * file) makes the total unknown, so a total never looks cheaper than it was.
 * Failed calls count only when they may have been billed.
 */
export async function ledgerTotals(ledger: string): Promise<{ calls: number; usd: number | null; wallTimeMs: number; byKind: Record<string, number | null> }> {
  if (!existsSync(ledger)) return { calls: 0, usd: 0, wallTimeMs: 0, byKind: {} };
  const lines = (await readFile(ledger, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as LedgerLine);
  let usd: number | null = 0;
  let wall = 0;
  const byKind: Record<string, number | null> = {};
  for (const l of lines) {
    if (l.billing === "not_billed") continue;
    const cost = l.costUsd ?? l.estimatedCostUsd;
    wall += l.wallTimeMs;
    const prev = byKind[l.kind] === undefined ? 0 : byKind[l.kind]!;
    byKind[l.kind] = cost === null || prev === null ? null : round(prev + cost);
    usd = cost === null || usd === null ? null : round(usd + cost);
  }
  return { calls: lines.length, usd, wallTimeMs: wall, byKind };
}

export const round = (usd: number) => Math.round(usd * 1_000_000) / 1_000_000;
export const money = (usd: number | null | undefined) => (usd === null || usd === undefined ? "cost unknown" : `$${usd < 0.01 && usd > 0 ? usd.toFixed(4) : usd.toFixed(3)}`);
export const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
