/**
 * plan.ts: the shot list. A chat model writes it once; after that it is a plain JSON
 * file (runs/<name>/plan.json) the user edits by hand. Every later step reads it
 * again, and every paid output is cached by its exact inputs, so editing one shot's
 * still prompt only re-pays for that shot's still and the clips made from it.
 */

import type { Duration } from "../mischief.ts";

export interface Shot {
  /** What the start frame shows. The film's style line is put in front of it. */
  still: string;
  /** What moves and how the camera moves. mischief keeps the start frame's framing. */
  motion: string;
  /** 3 or 5: mischief's two lengths. */
  duration: Duration;
  /** The narration over this shot. Empty for a silent shot. */
  narration: string;
}

export interface Plan {
  title: string;
  idea: string;
  /** One style line used in every still prompt, so the shots match. */
  style: string;
  /** A prompt for the score, or empty to bring your own track. */
  music: string;
  shots: Shot[];
}

export const MIN_SHOTS = 8;
export const MAX_SHOTS = 12;

export function planMessages(idea: string, shots: number, style?: string) {
  return [
    {
      role: "system" as const,
      content: [
        "You plan short films that are made from AI stills animated by an image-to-video model.",
        "Reply with one JSON object and nothing else, with these keys:",
        '{"title": string, "style": string, "music": string, "shots": [{"still": string, "motion": string, "duration": 3 or 5, "narration": string}]}',
        "Rules:",
        `- Exactly ${shots} shots, together 30 to 60 seconds of film.`,
        "- style: one sentence naming the medium, line, palette and light, used for every still so the shots match. No artist, studio or franchise names.",
        "- still: what the 16:9 start frame shows, as a wide or medium composition with room to move. Keep characters consistent from shot to shot by describing them the same way each time. No text or lettering in frame. No real people.",
        "- motion: the camera move and what moves in the frame, in one sentence. The video model cannot change the framing much, so do not ask for a cut or a new angle.",
        "- duration: 3 for quick shots, 5 for slower ones.",
        "- narration: one spoken line per shot, short enough to say in the shot's length (about 2.5 words a second), or an empty string for a silent shot. Together the lines tell the story.",
        "- music: one sentence describing a 30 second instrumental score for the film.",
      ].join("\n"),
    },
    { role: "user" as const, content: `Idea: ${idea}${style ? `\nStyle to use: ${style}` : ""}` },
  ];
}

/** Checks a plan (from the model or hand-edited) and says exactly what is wrong. */
export function validatePlan(p: unknown): Plan {
  const errors: string[] = [];
  const plan = p as Plan;
  if (!plan || typeof plan !== "object") throw new Error("plan.json is not a JSON object.");
  for (const key of ["title", "style"] as const) if (typeof plan[key] !== "string" || !plan[key].trim()) errors.push(`${key} is missing`);
  if (typeof plan.music !== "string") errors.push("music must be a string (empty to bring your own track)");
  if (!Array.isArray(plan.shots) || plan.shots.length === 0) errors.push("shots must be a non-empty list");
  else {
    if (plan.shots.length > MAX_SHOTS) errors.push(`at most ${MAX_SHOTS} shots, got ${plan.shots.length}`);
    plan.shots.forEach((s, i) => {
      const n = i + 1;
      if (typeof s?.still !== "string" || !s.still.trim()) errors.push(`shot ${n}: still is missing`);
      if (typeof s?.motion !== "string" || !s.motion.trim()) errors.push(`shot ${n}: motion is missing (mischief needs a prompt)`);
      if (s?.duration !== 3 && s?.duration !== 5) errors.push(`shot ${n}: duration must be 3 or 5, got ${s?.duration}`);
      if (typeof s?.narration !== "string") errors.push(`shot ${n}: narration must be a string (empty for silence)`);
    });
  }
  if (errors.length) throw new Error(`plan.json has problems:\n- ${errors.join("\n- ")}`);
  return { ...plan, idea: plan.idea ?? "" };
}

/** The exact prompt sent to the image model for one shot. */
export const stillPrompt = (plan: Plan, shot: Shot) => `${plan.style.trim().replace(/\.$/, "")}. ${shot.still.trim()} Wide 16:9 frame. No text, no lettering, no logos.`;

/**
 * How long a shot runs in the cut. A clip is 3.06 or 5.06 s. When the narration is
 * longer than the clip, the shot runs as long as the line plus a breath, and the
 * clip holds its last frame: never stretched.
 */
export function shotLength(clipSeconds: number, voiceSeconds: number | null, pad = 0.5): number {
  if (voiceSeconds === null) return clipSeconds;
  return Math.max(clipSeconds, Math.round((voiceSeconds + pad) * 1000) / 1000);
}

export const clipSeconds = (d: Duration) => d + 0.06;
