// Read-only check of the live trigger's counter.
// Run: bb thread log <thread-id> --json --all > <scratch>/events.json; node eval/count-calls.ts <scratch>/events.json
// Prints counts only, never event content.
import { readFileSync } from "node:fs";
import { countToolCalls, isTurnToolCall, TRANSCRIPT_EVENT_TYPES, type ThreadEventLike, type TurnCount } from "../transcript.ts";

const types = new Set<string>(TRANSCRIPT_EVENT_TYPES);
const events = (JSON.parse(readFileSync(process.argv[2], "utf8")) as ThreadEventLike[]).filter((event) => types.has(event.type));

const raw = new Map<string, number>();
for (const event of events) {
  if (isTurnToolCall(event)) raw.set(event.scope.turnId ?? "?", (raw.get(event.scope.turnId ?? "?") ?? 0) + 1);
}
// One event at a time so each check point is credited to the turn it happened in.
const count: TurnCount = { turnId: undefined, toolCalls: 0, seen: new Set() };
const perTurn = new Map<string, { unique: number; checkPoints: number[] }>();
for (const event of events) {
  const reached = countToolCalls(count, [event]);
  const turn = perTurn.get(count.turnId ?? "?") ?? { unique: 0, checkPoints: [] };
  turn.unique = count.toolCalls;
  turn.checkPoints.push(...reached);
  perTurn.set(count.turnId ?? "?", turn);
}
for (const [turnId, turn] of perTurn) {
  console.log(`turn ${turnId}: raw tool completions ${raw.get(turnId) ?? 0}, unique ${turn.unique}, check points ${JSON.stringify(turn.checkPoints)}`);
}

// A turn of exactly 6 unique calls, each re-sent 3 times, must fire once, at 6.
const synthetic: ThreadEventLike[] = [{ seq: 1, type: "turn/started", createdAt: 0, scope: { kind: "turn", turnId: "t" }, data: {} }];
for (let repeat = 0; repeat < 3; repeat++) {
  for (let call = 0; call < 6; call++) {
    synthetic.push({ seq: synthetic.length + 1, type: "item/completed", createdAt: 0, scope: { kind: "turn", turnId: "t" }, data: { item: { type: "commandExecution", id: `i${call}` } } });
  }
}
console.log(`synthetic 6 unique calls x3 repeats: check points ${JSON.stringify(countToolCalls({ turnId: undefined, toolCalls: 0, seen: new Set() }, synthetic))}`);
