/**
 * project.ts: one run of the pipeline lives in runs/<name>/. project.json holds the
 * editable plan and which step each part has reached; the CLI steps read it, do
 * their part, and write it back, so the user can stop and edit between any two steps.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { writeAtomic } from "./store.ts";

export const RUNS_DIR = process.env.MISCHIEF_RUNS_DIR ?? "runs";
export const projectDir = (name: string) => join(RUNS_DIR, name);

export function assertName(name: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) throw new Error(`Project names are lowercase letters, digits and dashes: got "${name}".`);
}

export function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";
}

/** A free name based on `base`: base, base-2, base-3 ... */
export function freeName(base: string): string {
  let name = slug(base);
  for (let i = 2; existsSync(projectDir(name)); i++) name = `${slug(base)}-${i}`;
  return name;
}

export async function loadProject<T>(name: string): Promise<T> {
  assertName(name);
  const file = join(projectDir(name), "project.json");
  if (!existsSync(file)) throw new Error(`No project called ${name} in ${RUNS_DIR}/. Run \`npm run projects\` to list them.`);
  return JSON.parse(await readFile(file, "utf8")) as T;
}

export async function saveProject<T extends { name: string }>(p: T): Promise<void> {
  assertName(p.name);
  await mkdir(projectDir(p.name), { recursive: true });
  await writeAtomic(join(projectDir(p.name), "project.json"), JSON.stringify(p, null, 2) + "\n");
}

/** Project folders in runs/ that hold `marker` (the file the kit opens a project by). */
export async function listProjects(marker = "project.json"): Promise<string[]> {
  if (!existsSync(RUNS_DIR)) return [];
  const dirs = await readdir(RUNS_DIR, { withFileTypes: true });
  return dirs.filter((d) => d.isDirectory() && existsSync(join(RUNS_DIR, d.name, marker))).map((d) => d.name).sort();
}
