/**
 * audio.ts: bytes-level audio helpers. Streamed audio arrives as base64 chunks,
 * and providers do not always send the container they were asked for, so the
 * format is read from the magic bytes, never trusted from the request.
 */

/** Reads an SSE body (or a plain JSON body, if a provider ignored stream). */
export function parseSse(body: string): { chunks: string[]; text: string; cost: number | null } {
  const chunks: string[] = [];
  const text: string[] = [];
  let cost: number | null = null;
  const payloads: any[] = [];
  if (body.trimStart().startsWith("{")) payloads.push(JSON.parse(body));
  else {
    for (const raw of body.split("\n")) {
      const line = raw.trim();
      if (!line.startsWith("data:")) continue; // comments such as ": OPENROUTER PROCESSING"
      const data = line.slice(5).trim();
      if (data === "[DONE]") break;
      payloads.push(JSON.parse(data));
    }
  }
  for (const p of payloads) {
    if (p?.error) throw new Error(`Audio generation failed: ${p.error.message ?? JSON.stringify(p.error)}`);
    for (const choice of p?.choices ?? []) {
      const part = choice?.delta ?? choice?.message ?? {};
      const audio = part.audio;
      if (audio && typeof audio === "object" && typeof audio.data === "string" && audio.data) chunks.push(audio.data);
      else if (typeof audio === "string" && audio) chunks.push(audio);
      if (typeof part.content === "string") text.push(part.content);
    }
    if (typeof p?.usage?.cost === "number") cost = p.usage.cost;
  }
  return { chunks, text: text.join("").trim(), cost };
}

/**
 * Decodes streamed base64. Chunks that are each padded must be decoded one by one:
 * joining "QQ==" and "Qg==" first would silently corrupt the audio.
 */
export function decodeChunks(chunks: string[]): Uint8Array {
  if (chunks.every((c) => c.length % 4 === 0)) return new Uint8Array(Buffer.concat(chunks.map((c) => Buffer.from(c, "base64"))));
  return new Uint8Array(Buffer.from(chunks.join(""), "base64"));
}

export type AudioKind = "mp3" | "wav" | "flac" | "ogg" | "m4a" | "pcm";

/** Names the container from its first bytes. "pcm" means no header was found. */
export function sniffAudio(b: Uint8Array): AudioKind {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (ascii(0, 3) === "ID3" || (b.length > 1 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0)) return "mp3";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return "wav";
  if (ascii(0, 4) === "fLaC") return "flac";
  if (ascii(0, 4) === "OggS") return "ogg";
  if (ascii(4, 8) === "ftyp") return "m4a";
  return "pcm";
}

/** Wraps headerless PCM16 little-endian as a WAV file. The rate and channels cannot be read from the bytes. */
export function wrapPcm(pcm: Uint8Array, sampleRate: number, channels: number): Uint8Array {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return new Uint8Array(Buffer.concat([header, Buffer.from(pcm)]));
}

/** Audio format name for /api/v1/audio/transcriptions from a file extension. */
export function formatFromExt(ext: string): string {
  const e = ext.replace(/^\./, "").toLowerCase();
  return e === "jpeg" ? "jpg" : e;
}
