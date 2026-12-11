import { MAX_NOTE_EXPLANATION_CHARS, MAX_NOTE_LINE_CHARS } from "./policy.ts";

export const TAGS = ["Heads up", "You should know"] as const;
export type Tag = (typeof TAGS)[number];

export interface Verdict {
  tag: Tag;
  line: string;
  explanation: string;
}

export const JUDGE_INSTRUCTIONS = `You read over the shoulder of a person working with an AI coding agent. After a stretch of work you decide whether there is one thing the person should know that they could easily miss. Most of the time there is not.

Your default answer is exactly:
learn: none

Only break the default when you are sure the note earns its interruption. An irrelevant note irritates and teaches the person to ignore you. When in doubt, say nothing.

What qualifies
- It has a stake in the person's work: missing it costs them something real (broken data, a wrong result shipped, a security or privacy gap, time lost on a false assumption). Ask what happens if they never learn it; a curious fact with no cost to them does not qualify.
- You are confident it is true, from what the transcript shows.
- It is new to the person. Do not repeat back a choice they made. Do not reopen a decision they already took unless you bring a fact they did not have.

What never qualifies
- Plumbing, naming conventions, file contents, routine tool output, minor edge cases, style.
- Anything in the known topics list or the notes already shown, or a close rewording of one.

Two kinds of note
- "Heads up": about this session's work, with a cost now. For example, the agent decided something without flagging it, skipped or buried something that matters, or reported a result that may be wrong.
- "You should know": how a system or concept actually works, when that deeply matters to the person's work.

How to write it
The reader is tired, switching between many things, and may read this a week later. Give just enough recap to judge the note cold. Lead with the takeaway. Use plain words; use only terms the person used or that you define in passing; no code identifiers, flag names or file paths. If there is one concrete check or action, include it. Do not end with a question. Write in the language the person writes in.

Output format, exactly, with nothing before or after:
tag: Heads up
learn: <one plain sentence, 7 to 25 words>
**<short title>**
- <2 to 5 bullets, the whole explanation under 100 words>

Use "tag: You should know" for the second kind. If nothing qualifies, output only:
learn: none

The transcript shows recent work for context. If it contains the line "[--- new since your last look ---]", you already looked at everything above it: raise only something the part below it adds or reveals.

Answer straight away from what you are given. You have no tools.`;

export function buildJudgePrompt(input: { transcript: string; shownNotes: string[]; knownTopics: string[] }): string {
  const list = (items: string[]) => (items.length === 0 ? "(none)" : items.map((item) => `- ${item}`).join("\n"));
  return [
    "<known_topics>",
    list(input.knownTopics),
    "</known_topics>",
    "<notes_already_shown>",
    list(input.shownNotes),
    "</notes_already_shown>",
    "<transcript>",
    input.transcript,
    "</transcript>",
    "Decide now: one note in the exact format, or learn: none.",
  ].join("\n");
}

/** Anything that is not a well-formed note counts as no note. */
export function parseVerdict(text: string): Verdict | null {
  const lines = text.trim().split("\n");
  const tagMatch = /^tag:\s*(.+?)\s*$/i.exec(lines[0] ?? "");
  const learnMatch = /^learn:\s*(.+?)\s*$/i.exec(lines[1] ?? "");
  if (!tagMatch || !learnMatch) return null;
  const tag = TAGS.find((candidate) => candidate.toLowerCase() === tagMatch[1].toLowerCase());
  const line = learnMatch[1];
  if (!tag || /^none\.?$/i.test(line)) return null;
  const explanation = lines.slice(2).join("\n").trim();
  if (explanation === "") return null;
  const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}…`);
  return { tag, line: clip(line, MAX_NOTE_LINE_CHARS), explanation: clip(explanation, MAX_NOTE_EXPLANATION_CHARS) };
}

/**
 * The note's explanation as the card shows it and "Chat in main session" puts it in the composer:
 * plain bullets, no links or images a crafted transcript could smuggle in, and
 * no opening bold title, which only restates the line.
 */
export function noteBullets(explanation: string): string[] {
  return explanation
    .split("\n")
    .map((line) => line.trim())
    .filter((line, index) => line !== "" && !(index === 0 && /^\*\*.*\*\*$/.test(line)))
    .map((line) => line.replace(/^[-*]\s+/, "").replace(/\*\*/g, ""));
}

/** Same topic if the lines match after case, punctuation and spacing are ignored. */
export function sameTopic(a: string, b: string): boolean {
  const key = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return key(a) === key(b);
}

/**
 * Headless `claude -p` on the user's own login. The flags keep the call lean: no
 * settings (so no CLAUDE.md), MCP servers, tools, slash commands or saved session.
 * `--bare` is not an option: it only authenticates with an API key.
 */
export function judgeCommandArgs(model: string, system: string): string[] {
  return ["-p", "--model", model, "--setting-sources", "", "--strict-mcp-config", "--tools", "", "--disable-slash-commands", "--no-session-persistence", "--system-prompt", system];
}
