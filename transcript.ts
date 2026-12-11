import { isCheckPoint } from "./policy.ts";

// One transcript shape for the judge, fed by bb thread events here and by
// Claude Code session files in the replay eval.

export type Entry =
  | { kind: "user"; text: string }
  | { kind: "agent"; text: string }
  | { kind: "tool"; name: string; detail: string; result: string }
  /** Where the part the judge has not seen yet begins. */
  | { kind: "new-from-here" };

export const NEW_FROM_HERE = "[--- new since your last look ---]";
const RESULT_EXCERPT = 300;
const DETAIL_EXCERPT = 300;
const MESSAGE_EXCERPT = 4_000;

export function clip(text: string, max: number): string {
  const flat = text.trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

export function renderTranscript(entries: Entry[], maxChars: number): string {
  const blocks = entries.map((entry) => {
    switch (entry.kind) {
      case "user":
        return `[user]\n${clip(entry.text, MESSAGE_EXCERPT)}`;
      case "agent":
        return `[agent]\n${clip(entry.text, MESSAGE_EXCERPT)}`;
      case "tool": {
        const result = entry.result.trim() === "" ? "" : `\n  -> ${clip(entry.result, RESULT_EXCERPT).replace(/\n/g, "\n     ")}`;
        return `[tool ${entry.name}] ${clip(entry.detail, DETAIL_EXCERPT)}${result}`;
      }
      case "new-from-here":
        return NEW_FROM_HERE;
    }
  });
  const kept: string[] = [];
  let size = 0;
  for (let index = blocks.length - 1; index >= 0; index--) {
    size += blocks[index].length + 2;
    if (size > maxChars) {
      kept.unshift("[earlier part of the session omitted]");
      break;
    }
    kept.unshift(blocks[index]);
  }
  return kept.join("\n\n");
}

/** The slice of a bb thread event the transcript needs. */
export interface ThreadEventLike {
  seq: number;
  type: string;
  createdAt: number;
  scope: { kind: string; turnId?: string };
  data: unknown;
}

/** Event types the plugin reads; everything else (deltas, usage) is noise. */
export const TRANSCRIPT_EVENT_TYPES = ["client/turn/requested", "item/completed", "turn/started"] as const;

const NOT_TOOLS = new Set(["reasoning", "agentMessage", "userMessage", "plan", "contextCompaction"]);

type Json = Record<string, unknown>;
const str = (value: unknown) => (typeof value === "string" ? value : value === undefined || value === null ? "" : JSON.stringify(value));

function describeTool(item: Json): { name: string; detail: string; result: string } {
  const type = str(item.type);
  switch (type) {
    case "commandExecution":
      return { name: "shell", detail: str(item.command), result: str(item.aggregatedOutput) };
    case "fileChange": {
      const changes = Array.isArray(item.changes) ? (item.changes as Json[]) : [];
      return { name: "edit", detail: changes.map((change) => `${str(change.kind)} ${str(change.path)}`).join(", "), result: "" };
    }
    case "fileRead":
      return { name: "read", detail: str(item.path), result: "" };
    default: {
      const presentation = (item.presentation ?? {}) as Json;
      const name = [item.server, item.tool].filter((part) => typeof part === "string").join(".") || type;
      const detail = str(presentation.title) || str(item.arguments ?? item.query ?? item.path ?? item.label ?? "");
      return { name, detail, result: str(item.result ?? item.summary ?? item.error ?? "") };
    }
  }
}

const itemOf = (event: ThreadEventLike) => ((event.data as Json).item ?? {}) as Json;

/**
 * bb can re-send "item completed" for an item it already reported (up to 9
 * copies seen on one thread). Counting or showing copies would fire checks
 * early and flood the judge, so every reader goes through this. `seen` carries
 * ids across calls when events arrive in batches.
 */
export function withoutRepeats(events: ThreadEventLike[], seen: Set<string> = new Set()): ThreadEventLike[] {
  return events.filter((event) => {
    const id = event.type === "item/completed" ? itemOf(event).id : undefined;
    if (typeof id !== "string") return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** The thread's own agent; a sub-agent's items carry the id of the call that started it. */
const isMainAgentItem = (event: ThreadEventLike) => event.type === "item/completed" && !itemOf(event).parentToolCallId;

/** A tool call of the turn itself, as the built-in counts them. Pass events through `withoutRepeats` first. */
export function isTurnToolCall(event: ThreadEventLike): boolean {
  return isMainAgentItem(event) && !NOT_TOOLS.has(str(itemOf(event).type));
}

export function isUserMessage(event: ThreadEventLike): boolean {
  return event.type === "client/turn/requested" && (event.data as Json).initiator === "user";
}

export function entriesFromThreadEvents(events: ThreadEventLike[], seenUpToSeq: number): Entry[] {
  const entries: Entry[] = [];
  for (const event of withoutRepeats(events)) {
    if (event.seq > seenUpToSeq && entries.length > 0 && !entries.some((entry) => entry.kind === "new-from-here")) {
      entries.push({ kind: "new-from-here" });
    }
    if (isUserMessage(event)) {
      const input = (event.data as Json).input;
      const text = (Array.isArray(input) ? (input as Json[]) : []).map((part) => str(part.text)).join("\n").trim();
      if (text !== "") entries.push({ kind: "user", text });
    } else if (isMainAgentItem(event)) {
      const item = itemOf(event);
      if (item.type === "agentMessage") entries.push({ kind: "agent", text: str(item.text) });
      else if (isTurnToolCall(event)) entries.push({ kind: "tool", ...describeTool(item) });
    }
  }
  return entries;
}

/** A thread's live tool-call count for its current turn. */
export interface TurnCount {
  turnId: string | undefined;
  toolCalls: number;
  /** Item ids already counted; thread-wide, since a repeat can arrive after its turn ends. */
  seen: Set<string>;
}

/** Advances `count` over new events in order; returns the check points reached (6, 12, ...). */
export function countToolCalls(count: TurnCount, events: ThreadEventLike[]): number[] {
  const reached: number[] = [];
  for (const event of withoutRepeats(events, count.seen)) {
    const turnId = event.scope.turnId;
    if (event.type === "turn/started" || (isTurnToolCall(event) && turnId !== count.turnId)) {
      count.turnId = turnId;
      count.toolCalls = 0;
    }
    if (!isTurnToolCall(event)) continue;
    count.toolCalls += 1;
    if (isCheckPoint(count.toolCalls)) reached.push(count.toolCalls);
  }
  return reached;
}
