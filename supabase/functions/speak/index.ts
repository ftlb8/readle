// Turns a saved article into speech, one part at a time.
//
//   POST { item_id }              -> { parts, chars, minutes }  how the article will be split
//   POST { item_id, part }        -> the audio for that part (counted against the monthly allowance)
//   POST { sample: true, voice }  -> a short sample in that voice (admin only)
//   POST { sample: true, compare: "before" | "after" }  -> the same passage read the old and the new way (admin only)
//
// Each paragraph is read in a request of its own and the pieces are joined
// with real silence between them, because the speech model runs paragraphs
// together when they arrive as one text.
//
// Nothing is stored: the audio goes straight back to the listener's device.
// Needs OPENAI_API_KEY in the function's secrets.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { parseHTML } from "npm:linkedom@0.18.5";

const MODEL = "gpt-4o-mini-tts";
const VOICES = ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"];
const PART_CHARS = 3200; // what the app fetches at a time; also the most sent in one request
const PARALLEL = 4; // requests at once within a part
// Silence after each piece, in milliseconds.
const PAUSE = { heading: 1100, paragraph: 750, within: 350 };
const STYLE =
  "Voice: an experienced audiobook narrator reading a long-form magazine article to a single listener. " +
  "Tone: warm, engaged and natural, with the rise and fall of real speech. Let the meaning of each sentence shape " +
  "the intonation and stress the words that matter; never settle into a flat, even drone. " +
  "Pacing: unhurried. Bring every sentence to a clear full stop, with the voice falling at the end and a short pause " +
  "before the next sentence begins, so sentences never run into each other. Commas are brief pauses; full stops, " +
  "question marks and colons are longer ones. " +
  "Consistency: keep the same voice, pitch and energy from start to finish. No theatrics or exaggerated emotion. " +
  "Read it in the language it is written in.";
const OLD_STYLE =
  "Read this aloud as the narrator of a long-form magazine article: calm, clear and natural, at an unhurried pace, " +
  "without theatrics. Read it in the language it is written in.";
const COMPARE: Block[] = [
  { text: "A note on reading slowly.", heading: true },
  { text: "Most of what we read today arrives in pieces. A headline, a paragraph, a quote pulled out of context. We skim it, we react, and we move on. By evening we have read thousands of words and can remember almost none of them.", heading: false },
  { text: "Long articles ask for something different. They ask us to stay with one idea for twenty minutes, to follow an argument as it turns, and to notice when the writer is unsure. That is harder than it sounds. It is also where most of the pleasure is.", heading: false },
  { text: "So here is a modest suggestion. Choose one long piece this week. Read it, or listen to it, from beginning to end. Then ask yourself what you remember.", heading: false },
];
const SAMPLE =
  "Readler will read your saved articles in this voice: long essays, features and analysis, at whatever pace you like. " +
  "E também em português, quando o artigo for escrito em português.";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim();

type Block = { text: string; heading: boolean };
type Piece = { text: string; pause: number };

/** The article as paragraphs fit for reading aloud: no captions, tables, code or footnote marks. */
function paragraphs(html: string | null, fallback: string | null): Block[] {
  const whole = squash(fallback ?? "");
  let blocks: Block[] = [];
  if (html) {
    const { document } = parseHTML(`<!doctype html><html><body><div id="r">${html}</div></body></html>`);
    const root = document.getElementById("r")!;
    root.querySelectorAll("figure, figcaption, table, pre, code, sup, aside, nav, footer, script, style, iframe, button, form")
      // deno-lint-ignore no-explicit-any
      .forEach((el: any) => el.remove());
    const selector = "p, h1, h2, h3, h4, h5, h6, li, blockquote";
    // deno-lint-ignore no-explicit-any
    blocks = [...root.querySelectorAll(selector)].filter((el: any) => !el.querySelector(selector))
      // deno-lint-ignore no-explicit-any
      .map((el: any) => ({ text: squash(el.textContent ?? ""), heading: /^H[1-6]$/.test(el.tagName) }))
      .filter((b: Block) => b.text);
  }
  // Some pages keep their text outside ordinary paragraphs; fall back to the plain text then.
  if (blocks.map((b) => b.text).join(" ").length < whole.length * 0.6) blocks = whole ? [{ text: whole, heading: false }] : [];
  return blocks
    .map((b) => ({ ...b, text: squash(b.text.replace(/\[\d+\]/g, "").replace(/https?:\/\/\S+/g, "")) }))
    .filter((b) => b.text);
}

/** Splits text longer than `max` at sentence ends, and failing that at spaces. */
function split(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const sentences = (text.match(/[^.!?…]+[.!?…]+["'”’)\]]*\s*|[^.!?…]+$/g) ?? [text])
    .flatMap((s) => s.length <= max ? [s] : s.match(new RegExp(`.{1,${max}}(\\s|$)`, "g")) ?? [s]);
  const out: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    if (current && current.length + sentence.length > max) {
      out.push(current.trim());
      current = "";
    }
    current += sentence;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/**
 * Turns paragraphs into pieces (each read in one request, followed by a
 * pause) and groups the pieces into parts of at most PART_CHARS characters.
 */
function pack(blocks: Block[]): Piece[][] {
  const pieces: Piece[] = blocks.flatMap((block) => {
    const chunks = split(block.text, PART_CHARS);
    return chunks.map((text, i) => ({
      text,
      pause: i < chunks.length - 1 ? PAUSE.within : block.heading ? PAUSE.heading : PAUSE.paragraph,
    }));
  });
  const parts: Piece[][] = [];
  let current: Piece[] = [];
  let size = 0;
  for (const piece of pieces) {
    if (current.length && size + piece.text.length > PART_CHARS) {
      parts.push(current);
      current = [];
      size = 0;
    }
    current.push(piece);
    size += piece.text.length;
  }
  if (current.length) parts.push(current);
  return parts;
}

const partChars = (part: Piece[]) => part.reduce((n, p) => n + p.text.length, 0);

// ---------- MP3 joining ----------

const KBPS_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const KBPS_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const SAMPLE_RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

type Frame = { version: number; rate: number; length: number; samples: number };

/** Reads an MP3 (layer III) frame header at `i`, or returns null. */
function frameAt(bytes: Uint8Array, i: number): Frame | null {
  if (i + 4 > bytes.length || bytes[i] !== 0xff || (bytes[i + 1] & 0xe0) !== 0xe0) return null;
  const version = (bytes[i + 1] >> 3) & 3;
  const layer = (bytes[i + 1] >> 1) & 3;
  const bitrateIndex = (bytes[i + 2] >> 4) & 15;
  const rateIndex = (bytes[i + 2] >> 2) & 3;
  const padding = (bytes[i + 2] >> 1) & 1;
  if (layer !== 1 || version === 1 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;
  const kbps = (version === 3 ? KBPS_V1 : KBPS_V2)[bitrateIndex];
  const rate = SAMPLE_RATES[version][rateIndex];
  const length = Math.floor(((version === 3 ? 144000 : 72000) * kbps) / rate) + padding;
  return { version, rate, length, samples: version === 3 ? 1152 : 576 };
}

/** The audio frames of one MP3 file, without its labels or its "Xing"/"Info" summary frame. */
export function audioFrames(bytes: Uint8Array): Uint8Array {
  if (bytes.length > 128 && bytes[bytes.length - 128] === 0x54 && bytes[bytes.length - 127] === 0x41 && bytes[bytes.length - 126] === 0x47) {
    bytes = bytes.subarray(0, bytes.length - 128);
  }
  let i = 0;
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    i = 10 + (((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f));
  }
  while (i + 4 < bytes.length && !frameAt(bytes, i)) i++;
  const first = frameAt(bytes, i);
  if (!first) return bytes.subarray(i);
  const head = new TextDecoder("latin1").decode(bytes.subarray(i, Math.min(bytes.length, i + Math.min(first.length, 200))));
  return /Xing|Info/.test(head) ? bytes.subarray(i + first.length) : bytes.subarray(i);
}

/**
 * Silent frames matching the format of the frame at the start of `like`.
 * A layer III frame whose side information is all zeros decodes to silence.
 */
export function silence(like: Uint8Array, ms: number): Uint8Array {
  const frame = frameAt(like, 0);
  if (!frame || ms <= 0) return new Uint8Array(0);
  const header = [0xff, like[1] | 0x01, like[2] & ~0x02, like[3]]; // no checksum, no padding byte
  const length = frameAt(new Uint8Array([...header]), 0)!.length;
  const count = Math.ceil(((ms / 1000) * frame.rate) / frame.samples);
  const out = new Uint8Array(length * count);
  for (let n = 0; n < count; n++) out.set(header, n * length);
  return out;
}

/** Joins MP3 pieces, with the given silence after each. */
export function join(pieces: Uint8Array[], pauses: number[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  pieces.forEach((piece, i) => {
    chunks.push(piece);
    if (pauses[i]) chunks.push(silence(piece.length ? piece : pieces.find((p) => p.length) ?? piece, pauses[i]));
  });
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

class SpeechError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
  }
}

/** One request to the speech service; returns the MP3 bytes. Retries once on a busy or failed answer. */
async function tts(text: string, voice: string, instructions: string): Promise<Uint8Array> {
  const key = Deno.env.get("OPENAI_API_KEY");
  if (!key) throw new SpeechError("Listening is not set up yet", 503);
  for (let attempt = 0; ; attempt++) {
    const response = await fetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: MODEL, voice, input: text, instructions, response_format: "mp3" }),
      signal: AbortSignal.timeout(90_000),
    });
    if (response.ok) return new Uint8Array(await response.arrayBuffer());
    if (attempt === 0 && (response.status === 429 || response.status >= 500)) {
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }
    let message = `The speech service answered ${response.status}`;
    try {
      message = (await response.json()).error?.message ?? message;
    } catch { /* keep the generic message */ }
    console.error("Speech failed:", response.status, message);
    throw new SpeechError(message);
  }
}

/** Reads each piece separately, a few at a time, and joins them with pauses. */
async function narrate(pieces: Piece[], voice: string): Promise<Uint8Array> {
  const audio: Uint8Array[] = new Array(pieces.length);
  let next = 0;
  async function worker() {
    while (next < pieces.length) {
      const i = next++;
      audio[i] = audioFrames(await tts(pieces[i].text, voice, STYLE));
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, pieces.length) }, worker));
  return join(audio, pieces.map((p) => p.pause));
}

function mp3(bytes: Uint8Array): Response {
  // Sent as a plain byte stream so the app receives it untouched.
  return new Response(bytes, { headers: { ...cors, "Content-Type": "application/octet-stream" } });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);

  const authorization = req.headers.get("Authorization") ?? "";
  const apiKey = Deno.env.get("SUPABASE_ANON_KEY") ?? req.headers.get("apikey") ?? "";
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, apiKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false },
  });
  const { data: auth } = await supabase.auth.getUser(authorization.replace(/^Bearer\s+/i, ""));
  if (!auth?.user) return json({ error: "Sign in first" }, 401);

  let body: { item_id?: string; part?: number; sample?: boolean; voice?: string; compare?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: "Bad request" }, 400);
  }

  try {
    if (body.sample) {
      const { data: admin } = await supabase.rpc("is_admin");
      if (admin !== true) return json({ error: "Only the admin can try voices" }, 403);
      if (body.compare === "before" || body.compare === "after") {
        const { data: current } = await supabase.rpc("speech_voice");
        const voice = VOICES.includes(current) ? current : "alloy";
        if (body.compare === "before") {
          return mp3(await tts(COMPARE.map((b) => b.text).join("\n\n"), voice, OLD_STYLE));
        }
        return mp3(await narrate(pack(COMPARE).flat(), voice));
      }
      if (!VOICES.includes(body.voice ?? "")) return json({ error: "Unknown voice" }, 400);
      return mp3(await narrate([{ text: SAMPLE, pause: 0 }], body.voice!));
    }

    if (!body.item_id) return json({ error: "Which article?" }, 400);
    const { data: item, error } = await supabase
      .from("items")
      .select("title, author, site_name, kind, content_html, text_content")
      .eq("id", body.item_id)
      .maybeSingle();
    if (error || !item) return json({ error: "Article not found" }, 404);
    if (item.kind !== "article") return json({ error: "Only articles can be read aloud" }, 400);

    const intro = [item.title, item.author ? `By ${item.author}` : null, item.site_name ? `From ${item.site_name}` : null]
      .filter(Boolean).map((s) => String(s).replace(/[.\s]+$/, "") + ".").join(" ");
    const parts = pack([{ text: intro, heading: true }, ...paragraphs(item.content_html, item.text_content)]);
    const chars = parts.reduce((n, p) => n + partChars(p), 0);

    if (body.part == null) {
      // About 900 characters a minute at a natural reading pace.
      return json({ parts: parts.length, chars, minutes: Math.max(1, Math.round(chars / 900)) });
    }

    const part = parts[body.part];
    if (!part) return json({ error: "No such part" }, 400);

    const { data: charge, error: chargeError } = await supabase.rpc("speech_charge", { p_chars: partChars(part) });
    if (chargeError) return json({ error: chargeError.message }, 500);
    if (!charge.ok) {
      return json({ error: "You have used this month's listening allowance. It resets on the 1st.", ...charge }, 429);
    }

    const { data: voice } = await supabase.rpc("speech_voice");
    return mp3(await narrate(part, VOICES.includes(voice) ? voice : "alloy"));
  } catch (err) {
    if (err instanceof SpeechError) return json({ error: err.message }, err.status);
    console.error("speak failed:", (err as Error).message);
    return json({ error: "Could not prepare the audio" }, 500);
  }
});
