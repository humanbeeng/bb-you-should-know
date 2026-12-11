// Replays the judge against Claude Code's built-in "You should know" history.
// Run: node eval/replay.ts <scratch-dir>   (scratch holds private results; delete it after)
// Reads ~/.claude transcripts; writes nothing into the repo.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, globSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildJudgePrompt, JUDGE_INSTRUCTIONS, judgeCommandArgs, parseVerdict } from "../judge.ts";
import { CHECK_EVERY_TOOL_CALLS, JUDGE_MODEL, MAX_TRANSCRIPT_CHARS } from "../policy.ts";
import { clip, renderTranscript, type Entry } from "../transcript.ts";

const MAX_CALLS = 60;
const PARALLEL = 3;
const SAMPLES_PER_SESSION = 2;

type Row = Record<string, any>;
interface Checkpoint {
  at: number;
  cut: number;
}
interface Session {
  id: string;
  entries: Entry[];
  checkpoints: Checkpoint[];
}

function describeToolUse(block: Row): { name: string; detail: string } {
  const input = (block.input ?? {}) as Row;
  const detail = input.command ?? input.file_path ?? input.pattern ?? input.url ?? input.description ?? input.prompt ?? JSON.stringify(input);
  return { name: String(block.name), detail: String(detail) };
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part: Row) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n");
  return "";
}

/** Entries plus a checkpoint after every CHECK_EVERY_TOOL_CALLS-th tool result of a turn. */
function loadSession(id: string): Session | null {
  const [file] = globSync(join(homedir(), ".claude/projects/*", `${id}.jsonl`));
  if (!file) return null;
  const rows: Row[] = readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const entries: Entry[] = [];
  const checkpoints: Checkpoint[] = [];
  const pending = new Map<string, Extract<Entry, { kind: "tool" }>>();
  let toolCalls = 0;
  for (const row of rows) {
    if (row.isSidechain || (row.type !== "user" && row.type !== "assistant")) continue;
    const content = row.message?.content;
    const blocks: Row[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    if (row.type === "assistant") {
      for (const block of blocks) {
        if (block.type === "text" && block.text.trim()) entries.push({ kind: "agent", text: block.text });
        if (block.type === "tool_use") {
          const entry = { kind: "tool" as const, ...describeToolUse(block), result: "" };
          pending.set(block.id, entry);
          entries.push(entry);
        }
      }
      continue;
    }
    const results = blocks.filter((block) => block.type === "tool_result");
    if (results.length > 0) {
      for (const block of results) {
        const entry = pending.get(block.tool_use_id);
        if (entry) entry.result = resultText(block.content);
        toolCalls++;
        if (toolCalls % CHECK_EVERY_TOOL_CALLS === 0) checkpoints.push({ at: Date.parse(row.timestamp), cut: entries.length });
      }
      continue;
    }
    if (row.isMeta) continue;
    toolCalls = 0; // any non-meta user row starts a new turn
    const human = row.origin?.kind === "human" || row.origin === undefined;
    const text = blocks.filter((block) => block.type === "text").map((block) => block.text).join("\n").trim();
    if (human && text) entries.push({ kind: "user", text });
  }
  return { id, entries, checkpoints };
}

function transcriptAt(session: Session, index: number): string {
  const { cut } = session.checkpoints[index];
  const previous = index > 0 ? session.checkpoints[index - 1].cut : 0;
  const entries = session.entries.slice(0, cut);
  if (previous > 0) entries.splice(previous, 0, { kind: "new-from-here" });
  return renderTranscript(entries, MAX_TRANSCRIPT_CHARS);
}

function judge(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("claude", judgeCommandArgs(JUDGE_MODEL, JUDGE_INSTRUCTIONS), { cwd: "/tmp", stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(err.slice(0, 300)))));
    child.stdin.end(prompt);
  });
}

const scratch = process.argv[2];
if (!scratch) throw new Error("usage: node eval/replay.ts <scratch-dir>");
const store = JSON.parse(readFileSync(join(homedir(), ".claude/plugins/store/cc-plugin-you-should-know_builtin-19776595df2c.json"), "utf8"));

interface Job {
  session: string;
  group: "saved-note" | "silent" | "offered";
  checkpoint: number;
  of: number;
  builtinLine?: string;
}
const jobs: Job[] = [];
const sessions = new Map<string, Session>();
const spread = (count: number) =>
  count <= SAMPLES_PER_SESSION ? [...Array(count).keys()] : [Math.floor((count - 1) / 2), count - 1];
for (const record of store.sessions) {
  const session = loadSession(record.id);
  if (!session || session.checkpoints.length === 0) continue;
  sessions.set(record.id, session);
  const of = session.checkpoints.length;
  if (record.view?.shownAt) {
    const index = session.checkpoints.findLastIndex((point) => point.at <= record.view.shownAt);
    if (index >= 0) jobs.push({ session: record.id, group: "saved-note", checkpoint: index, of, builtinLine: record.view.line });
  } else {
    for (const index of spread(of)) jobs.push({ session: record.id, group: record.offeredTurn ? "offered" : "silent", checkpoint: index, of });
  }
}
jobs.sort((a, b) => ["saved-note", "silent", "offered"].indexOf(a.group) - ["saved-note", "silent", "offered"].indexOf(b.group));
const run = jobs.slice(0, MAX_CALLS);
console.error(`${jobs.length} cut points, running ${run.length}`);
if (process.env.DRY) {
  for (const group of ["saved-note", "silent", "offered"]) console.error(group, run.filter((job) => job.group === group).length);
  process.exit(0);
}

const results: Array<Job & { verdict: ReturnType<typeof parseVerdict>; raw: string; ms: number }> = [];
let next = 0;
await Promise.all(
  Array.from({ length: PARALLEL }, async () => {
    while (next < run.length) {
      const job = run[next++];
      const session = sessions.get(job.session)!;
      const started = Date.now();
      const raw = await judge(buildJudgePrompt({ transcript: transcriptAt(session, job.checkpoint), shownNotes: [], knownTopics: [] })).catch(
        (error: Error) => `error: ${error.message}`,
      );
      results.push({ ...job, verdict: parseVerdict(raw), raw: clip(raw, 2000), ms: Date.now() - started });
      console.error(`${results.length}/${run.length} ${job.group} ${parseVerdict(raw) ? "NOTE" : "none"}`);
    }
  }),
);
writeFileSync(join(scratch, "results.json"), JSON.stringify(results, null, 2), { mode: 0o600 });
