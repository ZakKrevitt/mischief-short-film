/**
 * captions.ts: SRT captions from a transcript, with a fallback when the model
 * returns no timestamps.
 *
 *   fromWords()       best: word timestamps, grouped into short cues
 *   fromSegments()    next: segment timestamps, long segments split by sentence
 *   fromText()        fallback: the known text spread over a known length,
 *                     split by sentence and timed by character count
 */

import type { Segment, Word } from "./openrouter.ts";

export interface Cue {
  start: number;
  end: number;
  text: string;
}

const MAX_WORDS = 8;
const MAX_SECONDS = 3.5;

export function fromWords(words: Word[], offset = 0): Cue[] {
  const cues: Cue[] = [];
  let cur: Word[] = [];
  const flush = () => {
    if (cur.length === 0) return;
    cues.push({ start: cur[0]!.start + offset, end: cur.at(-1)!.end + offset, text: cur.map((w) => w.word).join(" ") });
    cur = [];
  };
  for (const w of words) {
    if (cur.length > 0 && (cur.length >= MAX_WORDS || w.end - cur[0]!.start > MAX_SECONDS)) flush();
    cur.push(w);
    if (/[.!?]$/.test(w.word)) flush();
  }
  flush();
  return cues;
}

export function fromSegments(segments: Segment[], offset = 0): Cue[] {
  return segments.flatMap((s) => (s.end - s.start > MAX_SECONDS * 2 ? fromText(s.text, s.end - s.start, s.start + offset) : [{ start: s.start + offset, end: s.end + offset, text: s.text }]));
}

/** Splits text into sentences (and long sentences at commas) and spreads them over `duration`. */
export function fromText(text: string, duration: number, offset = 0): Cue[] {
  const pieces = splitSentences(text);
  const total = pieces.reduce((a, p) => a + p.length, 0) || 1;
  let t = offset;
  return pieces.map((p) => {
    const d = (duration * p.length) / total;
    const cue = { start: t, end: t + d, text: p };
    t += d;
    return cue;
  });
}

export function splitSentences(text: string): string[] {
  const sentences = text.replace(/\s+/g, " ").trim().match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) ?? [];
  const out: string[] = [];
  for (const s of sentences.map((x) => x.trim()).filter(Boolean)) {
    if (s.split(" ").length <= 14) out.push(s);
    else {
      let buf = "";
      for (const part of s.split(/(?<=,)\s+/)) {
        if (buf && (buf + " " + part).split(" ").length > 14) {
          out.push(buf);
          buf = part;
        } else buf = buf ? `${buf} ${part}` : part;
      }
      if (buf) out.push(buf);
    }
  }
  return out;
}

/** Picks the best timing the transcript has: words, then segments, then the text spread over `duration`. */
export function cuesFor(t: { text: string; words?: Word[]; segments?: Segment[] }, duration: number, offset = 0): Cue[] {
  if (t.words && t.words.length > 0) {
    // Words where there are words; a segment with no words inside it (a chunk that
    // came back without word times) still gets its captions from the segment.
    const words = t.words;
    const bare = (t.segments ?? []).filter((s) => !words.some((w) => w.start < s.end && w.end > s.start));
    return [...fromWords(words, offset), ...fromSegments(bare, offset)].sort((a, b) => a.start - b.start);
  }
  if (t.segments && t.segments.length > 0) return fromSegments(t.segments, offset);
  return fromText(t.text, duration, offset);
}

export function toSrt(cues: Cue[]): string {
  return cues
    .filter((c) => c.end > c.start && c.text.trim())
    .map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(c.end)}\n${c.text.trim()}\n`)
    .join("\n");
}

function stamp(s: number): string {
  const ms = Math.max(0, Math.round(s * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const sec = Math.floor((ms % 60_000) / 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(h)}:${pad(m)}:${pad(sec)},${pad(ms % 1000, 3)}`;
}
