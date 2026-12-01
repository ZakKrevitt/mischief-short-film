/**
 * npm run models: prints the model ids and prices OpenRouter lists today, for every
 * kind of model this kit calls. Free, and needs no key. Run it before changing a
 * default model id: ids and prices change, and memory is not a source.
 *
 *   npm run models                 all four lists
 *   npm run models -- speech       one list: image, speech, transcription or video
 */

const BASE = process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai";
const want = process.argv[2];

async function get(path: string): Promise<any[]> {
  const res = await fetch(new URL(path, BASE));
  if (!res.ok) throw new Error(`GET ${path}: ${res.status}`);
  return ((await res.json()) as any).data ?? [];
}

const lists: Record<string, () => Promise<string[]>> = {
  image: async () =>
    (await get("/api/v1/models?output_modalities=image")).map((m) => `${m.id}  image_output $${m.pricing?.image_output ?? "?"}/token`),
  speech: async () =>
    (await get("/api/v1/models?output_modalities=speech")).map((m) => `${m.id}  $${m.pricing?.prompt ?? "?"} per character`),
  transcription: async () =>
    (await get("/api/v1/models?output_modalities=transcription")).map((m) => `${m.id}  $${m.pricing?.prompt ?? "?"} per second (check the model page)`),
  video: async () => (await get("/api/v1/videos/models")).map((m) => m.id),
};

for (const [name, list] of Object.entries(lists)) {
  if (want && want !== name) continue;
  console.log(`\n${name}`);
  for (const line of await list()) console.log(`  ${line}`);
}
console.log("\nVoices per speech model: GET /api/v1/audio/speech/models/<author>/<slug>");
