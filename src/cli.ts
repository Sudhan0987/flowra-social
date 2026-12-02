// The social agent's commands.
//
//   tsx src/cli.ts make [topic id]   script, voice, render and post the next reel
//   tsx src/cli.ts render <topic id> voice and render an existing script again
//   tsx src/cli.ts status            what has been made
//
// A draft lives in drafts/<id>/: script.json and timeline.json are kept in
// git; audio.wav, reel.mp4 and poster.jpg are build output (the workflow
// keeps the video as a run artifact and in Slack).

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { costSoFar } from "./claude.ts";
import { writeScript, type Script, type Topic } from "./script.ts";
import { reelIdeas, unusedReelIdeas } from "./ideas.ts";
import { postDraft, say } from "./slack.ts";
import { pickStyle, styles, type Style } from "./styles.ts";
import { DUO_FORMAT, DUO_LENGTH, HOUSE, finalTest, lengthFor, pickFormat, research, storyboard, writeStory, type Board, type Brief, type Story } from "./pipeline.ts";
import { directFloey } from "./studio.ts";
import type { Line } from "./scenecheck.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATE = path.join(ROOT, "state/posts.json");

interface Post {
  id: string;
  status: "draft" | "approved" | "published" | "rejected" | "failed";
  topic: string;
  format: string;
  madeAt: string;
  seconds?: number;
  slack?: { channel: string; ts: string };
  reason?: string;
  /** The listening idea (or seed topic) it was made from; see ideas.ts. */
  idea?: string;
  /** The length test it was made under (story/length.json), if any. */
  experiment?: string;
  /** The look it was made in (brand/styles/styles.json); none means Floey's garden. */
  style?: string;
}
interface State { posts: Post[] }

const load = (): State => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { posts: [] });
const save = (s: State) => writeFileSync(STATE, JSON.stringify(s, null, 1) + "\n");
const topics = (): Topic[] => JSON.parse(readFileSync(path.join(ROOT, "calendar/topics.json"), "utf8")).topics;


/** brand/mascot/render-scene.mts: voices the lines, draws the frames, mixes the sound. */
function scene(page: string, name: string, extra: string[] = []): void {
  const dir = path.dirname(page);
  execFileSync("npx", ["tsx", path.join(ROOT, "brand/mascot/render-scene.mts"), page, name, `--out=${path.join(dir, "build")}`, ...extra], { stdio: "inherit", cwd: ROOT });
}

function renderReel(dir: string, posterAt: number): { mp4: string; seconds: number } {
  scene(path.join(dir, "scene.html"), "reel");
  const mp4 = path.join(dir, "reel.mp4");
  execFileSync("cp", [path.join(dir, "build", "reel.mp4"), mp4]);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-ss", String(posterAt ?? 1), "-i", mp4, "-frames:v", "1", "-q:v", "3", path.join(dir, "poster.jpg")]);
  const seconds = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", mp4]).toString().trim());
  return { mp4, seconds };
}

function message(s: Script, seconds: number, styleName = "Floey's garden"): string {
  const format = (s as unknown as { format: string }).format;
  return [
    `*Flowra Social* · new reel draft: *${s.title}* (${Math.round(seconds)}s, ${styleName}, story: ${format})`,
    "",
    "*Caption*",
    s.caption,
    "",
    s.hashtags.join(" "),
    "",
    ...((s as unknown as { editorNotes?: string[] }).editorNotes?.length ? ["*The script editor still had these notes* (decide whether they matter):", ...(s as unknown as { editorNotes: string[] }).editorNotes.slice(0, 4).map((n) => `• ${n.slice(0, 300)}`), ""] : []),
    "React :white_check_mark: to approve it for Instagram, or :x: to drop it. Reply in the thread with changes and I'll redo it.",
  ].join("\n");
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
const readJson = <T>(f: string): T => JSON.parse(readFileSync(f, "utf8")) as T;
const writeJson = (f: string, v: unknown) => writeFileSync(f, JSON.stringify(v, null, 1) + "\n");

/**
 * One reel through the whole studio process (docs/production-process.md).
 * Each stage's file is kept, so `make <id>` resumes a draft at the first
 * stage whose file is missing. A seed topic id from calendar/topics.json
 * steers the research instead of letting it pick.
 */
async function make(state: State, arg?: string): Promise<void> {
  // A scheduled run skips a day that already has a reel (one made by hand that morning, say): one reel a day at most.
  const today = new Date().toISOString().slice(0, 10);
  if (process.env.GITHUB_EVENT_NAME === "schedule" && state.posts.some((p) => p.madeAt?.slice(0, 10) === today && p.status !== "failed")) {
    console.log(`A reel was already made today (${today}); the scheduled run skips.`);
    return;
  }
  const picked = arg ? topics().find((t) => t.id === arg) : undefined;
  // with no topic, first finish an unfinished draft (researched, never recorded), e.g. one a cancelled run left behind
  const next = `r${String(state.posts.length + 1).padStart(3, "0")}-`;
  const leftover = !arg ? readdirSync(path.join(ROOT, "drafts")).find((d) => d.startsWith(next) && existsSync(path.join(ROOT, "drafts", d, "brief.json")) && !state.posts.some((p) => p.id === d)) : undefined;
  if (leftover) console.log(`Finishing the unfinished draft ${leftover}`);
  const resume = leftover ?? (arg && !picked && existsSync(path.join(ROOT, "drafts", arg)) ? arg : undefined);
  const recent = state.posts.map((p) => p.topic);
  const lastFormats = state.posts.map((p) => p.format);

  let id = resume ?? "";
  let brief: Brief;
  let idea: string | undefined;
  let style: Style;
  const allStyles = styles(ROOT);
  if (resume) {
    brief = readJson(path.join(ROOT, "drafts", id, "brief.json"));
    idea = (brief as Brief & { idea?: string }).idea;
    // a draft keeps the style it was started in; drafts from before styles were Floey's garden
    style = pickStyle(allStyles, [], (brief as Brief & { style?: string }).style ?? "floey-garden");
  } else {
    style = pickStyle(allStyles, state.posts, process.env.REEL_STYLE || undefined);
    console.log(`Style: ${style.name}`);
    // A topic id given by hand wins; otherwise the next idea the calendar is
    // showing, so the reel made is the one Desk promised (see ideas.ts).
    const next = picked ? undefined : unusedReelIdeas(reelIdeas(ROOT), state.posts)[0];
    const seed = picked ? { topic: picked.topic, angle: picked.angle } : next ? { topic: next.title, angle: `${next.hook} Why it matters: ${next.why} Sources to start from: ${next.sources.slice(0, 3).join(", ")}` } : undefined;
    idea = seed?.topic;
    console.log(`1. Research${seed ? `: ${seed.topic}` : " (free choice: no unused listening idea)"}`);
    brief = await research(recent, seed, style);
    id = `r${String(state.posts.length + 1).padStart(3, "0")}-${slug(brief.topic)}`;
    mkdirSync(path.join(ROOT, "drafts", id), { recursive: true });
    writeJson(path.join(ROOT, "drafts", id, "brief.json"), { ...brief, idea, style: style.id });
  }
  const dir = path.join(ROOT, "drafts", id);
  const f = (name: string) => path.join(dir, name);
  // the voice for this style (render-scene.mts and floey_sound.py read it)
  // (duo reels: each line names its speaker, and render-scene.mts picks Maya's or Floey's voice per line)
  process.env.REEL_VOICE = style.voice === "pro" ? "pro" : "";
  console.log(`Reel ${id}: ${brief.topic} (${brief.goal})`);

  if (!existsSync(f("script.json"))) {
    const duo = style.id === "duo";
    const format = duo ? DUO_FORMAT : pickFormat(brief, lastFormats);
    console.log(`2. Story, as "${format.name}"`);
    // duo reels have their own length; the length test (story/length.json) was for the narrated styles
    const len = duo ? DUO_LENGTH : lengthFor(state.posts);
    if (len.name) console.log(`   length test "${len.name}": ${len.seconds} seconds`);
    const story = await writeStory(id, brief, format, len, style);
    writeJson(f("script.json"), { ...story, style: style.id, template: `../drafts/${id}/scene.html` });
  }
  // Floey's lines, exactly as she will say them (the scene reads lines.js and never changes it)
  const story0 = readJson<Story>(f("script.json"));
  // duo lines carry the speaker as the 4th field (and the caption, if any, as the 5th)
  const lines: Line[] = story0.beats.map((x, i) => (x.speaker ? (x.caption ? [`${x.role}${i}`, x.say, x.emotion, x.speaker, x.caption] : [`${x.role}${i}`, x.say, x.emotion, x.speaker]) : x.caption ? [`${x.role}${i}`, x.say, x.emotion, x.caption] : [`${x.role}${i}`, x.say, x.emotion]) as Line);
  writeFileSync(f("lines.js"), `window.LINES = ${JSON.stringify(lines)};\n`);
  if (!existsSync(f("build/voice.json"))) {
    console.log("3. Floey's voice");
    writeFileSync(f("voice.html"), '<!doctype html><script src="lines.js"></script>');
    scene(f("voice.html"), "voice", ["--voice-only"]);
  }
  const voice = readJson<Record<string, number>>(f("build/voice.json"));
  const seconds = lines.map(([id]) => voice[id]);
  if (!existsSync(f("storyboard.json"))) {
    console.log("4. Storyboard");
    writeJson(f("storyboard.json"), await storyboard(story0, seconds, style));
  }
  const board = readJson<Board>(f("storyboard.json"));
  const priorLog = existsSync(f("director.json")) ? readJson<string[]>(f("director.json")) : [];
  if (!existsSync(f("scene.html"))) {
    console.log("5-6. Director: scene, code checks, contact-sheet review");
    const d = await directFloey(dir, HOUSE, { lines, story: story0, board, seconds: voice, style });
    priorLog.push(...d.log);
    writeJson(f("director.json"), priorLog);
  }
  // resuming a draft that failed its final test: fix what the test found before rendering again
  if (resume && existsSync(f("qa.json"))) {
    const prev = readJson<{ pass: boolean; problems: string[] }>(f("qa.json"));
    if (!prev.pass && prev.problems.length) {
      console.log("5-6. Director: correcting what the last final test found");
      const d = await directFloey(dir, HOUSE, { lines, story: story0, board, seconds: voice, style, notes: prev.problems.map((x) => `- ${x}`).join("\n") });
      priorLog.push(...d.log);
      writeJson(f("director.json"), priorLog);
    }
  }
  console.log("7. Render");
  let r = renderReel(dir, board.posterAt);
  console.log("8. Final test");
  let qa = await finalTest(id);
  if (!qa.pass) {
    console.log(`Final test failed, one more pass:\n${qa.problems.join("\n")}`);
    const d = await directFloey(dir, HOUSE, { lines, story: story0, board, seconds: voice, style, notes: qa.problems.map((x) => `- ${x}`).join("\n") });
    priorLog.push(...d.log);
    writeJson(f("director.json"), priorLog);
    r = renderReel(dir, board.posterAt);
    qa = await finalTest(id);
  }
  writeJson(f("qa.json"), qa);
  const story = readJson<Story & { format: string }>(f("script.json"));
  const experiment = story.experiment;
  state.posts = state.posts.filter((p) => p.id !== id);
  if (!qa.pass) {
    state.posts.push({ id, status: "failed", topic: brief.topic, format: story.format, madeAt: new Date().toISOString(), seconds: Math.round(r.seconds), reason: qa.problems.join(" ").slice(0, 500), idea, experiment, style: style.id });
    await say(`:warning: The reel "${story.title}" didn't pass its final test twice, so it isn't posted:\n${qa.problems.map((x) => `• ${x}`).join("\n").slice(0, 1500)}`);
    return;
  }
  const slack = await postDraft(r.mp4, message(story as unknown as Script, r.seconds, style.name));
  // Founder, 16 Nov 2026: "don't wait for my approval". With AUTO_APPROVE=true a reel that passed its
  // final test goes straight to the posting queue; set the repo variable to false to review drafts again.
  const auto = process.env.AUTO_APPROVE === "true";
  state.posts.push({ id, status: auto ? "approved" : "draft", topic: brief.topic, format: story.format, madeAt: new Date().toISOString(), seconds: Math.round(r.seconds), slack, idea, experiment, style: style.id, ...(auto ? { note: "Approved automatically after passing the final test (standing approval from the founder, 16 Nov 2026)" } : {}) });
  console.log(`Made ${id}: ${r.mp4} (${r.seconds.toFixed(1)}s). Claude usage, API-equivalent: $${costSoFar().toFixed(2)}.`);
}

async function main(): Promise<void> {
  const [cmd, arg] = process.argv.slice(2);
  const state = load();
  try {
    if (cmd === "make") await make(state, arg);
    else if (cmd === "render" && arg) {
      const dir = path.join(ROOT, "drafts", arg);
      console.log(renderReel(dir, readJson<Board>(path.join(dir, "storyboard.json")).posterAt).mp4);
    } else if (cmd === "status") for (const p of state.posts) console.log(`${p.madeAt.slice(0, 10)}  ${p.status.padEnd(9)}  ${p.id}`);
    else throw new Error(`Unknown command "${cmd ?? ""}". Use make [id], render <id> or status.`);
  } finally {
    save(state);
  }
}

main().catch(async (e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  console.error(msg);
  await say(`:x: The reel run failed: ${msg.slice(0, 400)}`).catch(() => {});
  process.exit(1);
});
