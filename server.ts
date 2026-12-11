import { randomUUID } from "node:crypto";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { CLAUDE_LIMIT, CLAUDE_NOT_FOUND, CLAUDE_SIGNED_OUT, hostContract } from "./contract.ts";
import { buildJudgePrompt, JUDGE_INSTRUCTIONS, parseVerdict, sameTopic, TAGS } from "./judge.ts";
import {
  IGNORED_BEFORE_BACKOFF,
  JUDGE_MODEL,
  JUDGE_TIMEOUT_MS,
  MAX_EVENTS_FOR_JUDGE,
  MAX_KNOWN_TOPICS,
  MAX_PAST_NOTES,
  MAX_RUNNING_JUDGES,
  MAX_SHOWN_NOTES,
  MAX_TRANSCRIPT_CHARS,
  shouldCheck,
} from "./policy.ts";
import {
  countToolCalls,
  entriesFromThreadEvents,
  isUserMessage,
  renderTranscript,
  TRANSCRIPT_EVENT_TYPES,
  type ThreadEventLike,
  type TurnCount,
} from "./transcript.ts";

const noteSchema = z.object({
  id: z.string(),
  tag: z.enum(TAGS),
  line: z.string(),
  explanation: z.string(),
  shownAt: z.number(),
  /** Brought back from past notes; ignoring it again says nothing about new notes. */
  restored: z.boolean().optional(),
});
export type Note = z.infer<typeof noteSchema>;

const problemSchema = z.object({ id: z.string(), title: z.string(), message: z.string() });
export type Problem = z.infer<typeof problemSchema>;

export const rpcContract = defineRpcContract({
  current: {
    input: z.object({ threadId: z.string() }).strict(),
    output: z.object({ note: noteSchema.nullable(), problem: problemSchema.nullable() }),
  },
  dismissProblem: {
    input: z.object({ problemId: z.string() }).strict(),
    output: z.object({ ok: z.boolean() }),
  },
  act: {
    input: z.object({ threadId: z.string(), noteId: z.string(), action: z.enum(["understood", "known", "dismissed", "chat"]) }).strict(),
    output: z.object({ ok: z.boolean() }),
  },
  past: {
    // Bounded: the app asks for the threads on screen, never the whole list.
    input: z.object({ threadIds: z.array(z.string()).max(200) }).strict(),
    output: z.object({ notes: z.record(z.string(), z.array(noteSchema)) }),
  },
  restore: {
    input: z.object({ threadId: z.string(), noteId: z.string() }).strict(),
    output: z.object({ ok: z.boolean() }),
  },
});

export const NOTE_CHANGED = "note-changed";

interface ThreadState {
  /** Last event the judge has looked at; later events are marked new for it. */
  cursorSeq: number;
  /** Lines already shown in this thread, oldest first. */
  shown: string[];
  /** The card on screen, until the user acts on it or sends a message past it. */
  note: Note | null;
  /** Closed notes, newest last, so a dismissed or ignored note can be brought back. */
  past?: Note[];
}

type FailureKind = "not-found" | "signed-out" | "limit" | "failed";

/**
 * Why checks are failing, shown in the thread that last hit it. Kept (dismissed or not)
 * until a check succeeds, so the same failure never nags twice.
 */
interface StoredProblem {
  id: string;
  kind: FailureKind;
  threadId: string;
  dismissed: boolean;
}

function failureKind(error: unknown): FailureKind {
  const text = error instanceof Error ? error.message : String(error);
  if (text.includes(CLAUDE_NOT_FOUND)) return "not-found";
  if (text.includes(CLAUDE_SIGNED_OUT)) return "signed-out";
  if (text.includes(CLAUDE_LIMIT)) return "limit";
  return "failed";
}

function describeProblem(problem: StoredProblem): Problem {
  const wording: Record<FailureKind, [string, string]> = {
    "not-found": ["Checks aren't running", "Claude Code wasn't found on the judge machine. Install it and sign in, or set BB_CLAUDE_CODE_EXECUTABLE to its path."],
    "signed-out": ["Checks aren't running", "Claude Code isn't signed in on the judge machine. Open a terminal there, run claude, and sign in."],
    limit: ["Checks are paused", "Claude Code hit a usage limit. Checks start again by themselves when it resets."],
    failed: ["Checks are failing", `The last two checks failed. To see the error, run: bb you-should-know check ${problem.threadId}`],
  };
  const [title, message] = wording[problem.kind];
  return { id: problem.id, title, message };
}

/** Backoff is about how the person treats notes, so it spans threads. */
interface Backoff {
  ignoredInARow: number;
  dueWhileBackedOff: number;
}

/** Where a thread's event scan has read up to, and its current turn's count. */
interface Scan extends TurnCount {
  seq: number;
}

type EventTypes = NonNullable<Parameters<BbPluginApi["sdk"]["threads"]["events"]["list"]>[0]["types"]>;

// The server refuses pages larger than 100 events.
const EVENTS_PAGE = 100;

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    judgeHost: {
      type: "string",
      label: "Judge machine",
      description: "Machine id (host_…) where `claude -p` runs with your Claude Code login. Empty means the machine bb runs on.",
      default: "",
    },
  });
  const judgeHostId = async (): Promise<string | null> =>
    (await settings.get()).judgeHost || (await bb.sdk.system.config()).primaryHostId;
  if ((await judgeHostId()) === null) {
    bb.status.needsConfiguration("Set the judge machine: `bb plugin config you-should-know set judgeHost <host id>`.");
  }
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const kv = bb.storage.kv;

  // kv has no transactions; one queue keeps read-modify-write cycles from interleaving.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
    queue = run.catch(() => undefined);
    return run;
  };

  const threadKey = (threadId: string) => `thread:${threadId}`;
  const readThread = async (threadId: string): Promise<ThreadState> =>
    (await kv.get<ThreadState>(threadKey(threadId))) ?? { cursorSeq: 0, shown: [], note: null };
  const readBackoff = async (): Promise<Backoff> =>
    (await kv.get<Backoff>("backoff")) ?? { ignoredInARow: 0, dueWhileBackedOff: 0 };
  const readKnown = async (): Promise<string[]> => (await kv.get<string[]>("known")) ?? [];

  async function setNote(threadId: string, state: ThreadState, note: Note | null) {
    await kv.set(threadKey(threadId), { ...state, note });
    bb.realtime.publish(NOTE_CHANGED, { threadId });
  }

  /** Every way a card leaves the screen goes through here, so none is lost. Call inside `serial`. */
  async function closeNote(threadId: string, state: ThreadState, next: Note | null = null) {
    if (state.note === null) return setNote(threadId, state, next);
    const past = [...(state.past ?? []), state.note].slice(-MAX_PAST_NOTES);
    await setNote(threadId, { ...state, past }, next);
  }

  const listEvents = async (
    threadId: string,
    page: { afterSeq?: number; beforeSeq?: number; order: "asc" | "desc"; limit?: number; types?: EventTypes },
  ) =>
    (await bb.sdk.threads.events.list({
      threadId,
      order: page.order,
      limit: String(page.limit ?? EVENTS_PAGE),
      types: page.types ?? TRANSCRIPT_EVENT_TYPES,
      ...(page.afterSeq === undefined ? {} : { afterSeq: String(page.afterSeq) }),
      ...(page.beforeSeq === undefined ? {} : { beforeSeq: String(page.beforeSeq) }),
    })) as unknown as ThreadEventLike[];

  async function eventsAfter(threadId: string, afterSeq: number): Promise<ThreadEventLike[]> {
    const events: ThreadEventLike[] = [];
    for (let cursor = afterSeq; ; ) {
      const page = await listEvents(threadId, { afterSeq: cursor, order: "asc" });
      events.push(...page);
      if (page.length < EVENTS_PAGE) return events;
      cursor = page[page.length - 1].seq;
    }
  }

  /**
   * The thread's recent part, newest first, stopping as soon as the transcript
   * is full: every page carries full tool output, and this runs on bb's own server.
   */
  async function eventsForJudge(threadId: string, cursorSeq: number): Promise<ThreadEventLike[]> {
    const newestFirst: ThreadEventLike[] = [];
    for (let before: number | undefined; newestFirst.length < MAX_EVENTS_FOR_JUDGE; ) {
      const page = await listEvents(threadId, { beforeSeq: before, order: "desc" });
      if (newestFirst.length === 0 && (page[0]?.seq ?? 0) <= cursorSeq) return [];
      newestFirst.push(...page);
      const full = renderTranscript(entriesFromThreadEvents([...newestFirst].reverse(), cursorSeq), Infinity).length >= MAX_TRANSCRIPT_CHARS;
      if (full || page.length < EVENTS_PAGE) break;
      before = page[page.length - 1].seq;
    }
    return newestFirst.reverse();
  }

  const judging = new Set<string>();

  /** `force` skips the backoff, for the manual check command. */
  async function check(threadId: string, force: boolean): Promise<string> {
    // A check still running when the next is due wins; the new one is skipped.
    if (judging.has(threadId)) return "skipped: a check is already running";
    if (judging.size >= MAX_RUNNING_JUDGES) return "skipped: too many checks running";
    judging.add(threadId);
    try {
      const state = await readThread(threadId);
      // One card at a time: a newer note must not replace one the person has not seen.
      if (state.note !== null) return "skipped: a note is still on screen";
      if (!force) {
        const backoff = await serial(async () => {
          const current = await readBackoff();
          if (current.ignoredInARow < IGNORED_BEFORE_BACKOFF) return current;
          const next = { ...current, dueWhileBackedOff: current.dueWhileBackedOff + 1 };
          await kv.set("backoff", next);
          return next;
        });
        if (!shouldCheck(backoff.ignoredInARow, backoff.dueWhileBackedOff)) return "skipped by backoff";
      }

      const judgeHost = await judgeHostId();
      if (judgeHost === null) return "skipped: no judge machine";
      const events = await eventsForJudge(threadId, state.cursorSeq);
      if (events.length === 0) return "no new events";
      const transcript = renderTranscript(entriesFromThreadEvents(events, state.cursorSeq), MAX_TRANSCRIPT_CHARS);
      const known = await readKnown();
      const started = Date.now();
      const { text } = await host
        .call(
          "judge",
          {
            system: JUDGE_INSTRUCTIONS,
            prompt: buildJudgePrompt({ transcript, shownNotes: state.shown.slice(-MAX_SHOWN_NOTES), knownTopics: known }),
            model: JUDGE_MODEL,
          },
          { hostId: judgeHost, timeoutMs: JUDGE_TIMEOUT_MS },
        )
        .catch(async (error: unknown) => {
          await reportFailure(threadId, error).catch((reportError: unknown) =>
            bb.log.warn(`could not record a failed check: ${reportError instanceof Error ? reportError.message : String(reportError)}`),
          );
          throw error;
        });
      await clearProblem();
      const verdict = parseVerdict(text);
      const lastSeq = events[events.length - 1].seq;
      const tookMs = Date.now() - started;

      return await serial(async () => {
        const latest = await readThread(threadId);
        // A note restored while the judge ran stays; the cursor stays too, so the next check rereads these events.
        if (latest.note !== null) return "skipped: a note came on screen while judging";
        const repeat = verdict !== null && [...latest.shown, ...known].some((line) => sameTopic(line, verdict.line));
        if (verdict === null || repeat) {
          await kv.set(threadKey(threadId), { ...latest, cursorSeq: lastSeq });
          const outcome = repeat ? "repeat" : /^\s*learn:\s*none/i.test(text) ? "none" : `unparseable reply (${text.length} chars)`;
          bb.log.info(`check ${threadId}: ${outcome} in ${tookMs}ms`);
          return outcome;
        }
        const note: Note = { id: randomUUID(), ...verdict, shownAt: Date.now() };
        const shown = [...latest.shown, note.line].slice(-MAX_SHOWN_NOTES);
        await setNote(threadId, { ...latest, cursorSeq: lastSeq, shown }, note);
        // Never log the note itself: it can quote secrets or personal data from the thread.
        bb.log.info(`check ${threadId}: note in ${tookMs}ms`);
        return "note";
      });
    } finally {
      judging.delete(threadId);
    }
  }

  // A timeout or an overloaded API can fail one check; only a second in a row is worth a card.
  let unknownFailuresInARow = 0;

  async function reportFailure(threadId: string, error: unknown) {
    const kind = failureKind(error);
    if (kind === "failed" && ++unknownFailuresInARow < 2) return;
    await serial(async () => {
      const current = await kv.get<StoredProblem>("problem");
      if (current?.kind === kind && (current.dismissed || current.threadId === threadId)) return;
      // Same failure, not dismissed: follow the person to the thread failing now.
      const next: StoredProblem = current?.kind === kind ? { ...current, threadId } : { id: randomUUID(), kind, threadId, dismissed: false };
      await kv.set("problem", next);
      bb.realtime.publish(NOTE_CHANGED, { threadId });
      if (current && current.threadId !== threadId) bb.realtime.publish(NOTE_CHANGED, { threadId: current.threadId });
    });
  }

  async function clearProblem() {
    unknownFailuresInARow = 0;
    await serial(async () => {
      const current = await kv.get<StoredProblem>("problem");
      if (!current) return;
      await kv.delete("problem");
      bb.realtime.publish(NOTE_CHANGED, { threadId: current.threadId });
    });
  }

  /** A note still on screen when the person sends a message past it was ignored. */
  async function noteUserMessage(threadId: string, at: number) {
    await serial(async () => {
      const state = await readThread(threadId);
      if (state.note === null || at < state.note.shownAt) return;
      if (!state.note.restored) {
        const backoff = await readBackoff();
        await kv.set("backoff", { ignoredInARow: backoff.ignoredInARow + 1, dueWhileBackedOff: 0 });
      }
      await closeNote(threadId, state);
    });
  }

  const scans = new Map<string, Scan>();
  const scanning = new Set<string>();
  const rescan = new Set<string>();

  /**
   * Starts at the newest event without reading the turn so far: that would pull
   * every event of a long turn, full tool output included, onto bb's server. A
   * reload mid-turn therefore counts that turn from zero, delaying its next check.
   */
  async function startScan(threadId: string): Promise<Scan> {
    const [latest] = await listEvents(threadId, { order: "desc", limit: 1 });
    const [turnStart] = await listEvents(threadId, { order: "desc", limit: 1, types: ["turn/started"] });
    return { seq: latest?.seq ?? 0, turnId: turnStart?.scope.turnId, toolCalls: 0, seen: new Set() };
  }

  async function scanThread(threadId: string) {
    const scan = scans.get(threadId);
    if (!scan) {
      scans.set(threadId, await startScan(threadId));
      const [latestRequest] = await listEvents(threadId, { order: "desc", limit: 1, types: ["client/turn/requested"] });
      // A message sent while this plugin was not running still dismisses a card left on screen.
      if (latestRequest && isUserMessage(latestRequest)) await noteUserMessage(threadId, latestRequest.createdAt);
      return;
    }
    const events = await eventsAfter(threadId, scan.seq);
    if (events.length === 0) return;
    scan.seq = events[events.length - 1].seq;
    const reached = countToolCalls(scan, events);
    const userMessage = events.findLast(isUserMessage);
    if (userMessage) await noteUserMessage(threadId, userMessage.createdAt);
    if (reached.length > 0) {
      const point = reached[reached.length - 1];
      check(threadId, false).then(
        (outcome) => bb.log.info(`check point ${point} on ${threadId}: ${outcome}`),
        (error: unknown) => bb.log.warn(`check ${threadId} failed: ${error instanceof Error ? error.message : String(error)}`),
      );
    }
  }

  // Fires at most once a second per thread while events arrive, plus once after they stop.
  bb.events.on("experimental_thread.events", async ({ thread }) => {
    // Nobody sees a card on a hidden worker thread.
    if (thread.visibility === "hidden") return;
    if (scanning.has(thread.id)) {
      rescan.add(thread.id);
      return;
    }
    scanning.add(thread.id);
    try {
      do {
        rescan.delete(thread.id);
        await scanThread(thread.id);
      } while (rescan.has(thread.id));
    } catch (error) {
      bb.log.warn(`scan ${thread.id} failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      scanning.delete(thread.id);
    }
  });

  bb.rpc.register(rpcContract, {
    current: async ({ threadId }) => {
      const problem = await kv.get<StoredProblem>("problem");
      const shown = problem && problem.threadId === threadId && !problem.dismissed ? describeProblem(problem) : null;
      return { note: (await readThread(threadId)).note, problem: shown };
    },
    dismissProblem: async ({ problemId }) =>
      serial(async () => {
        const problem = await kv.get<StoredProblem>("problem");
        if (problem?.id !== problemId) return { ok: false };
        await kv.set("problem", { ...problem, dismissed: true });
        bb.realtime.publish(NOTE_CHANGED, { threadId: problem.threadId });
        return { ok: true };
      }),
    act: async ({ threadId, noteId, action }) =>
      serial(async () => {
        const state = await readThread(threadId);
        if (state.note?.id !== noteId) return { ok: false };
        // The scan may already have cleared the card on seeing a message and counted it
        // as ignored; this reset still wins, because the person did act.
        await kv.set("backoff", { ignoredInARow: 0, dueWhileBackedOff: 0 });
        const known = await readKnown();
        const line = state.note.line;
        if (action === "known" && !known.some((topic) => sameTopic(topic, line))) {
          await kv.set("known", [...known, line].slice(-MAX_KNOWN_TOPICS));
        }
        await closeNote(threadId, state);
        return { ok: true };
      }),
    past: async ({ threadIds }) => {
      const entries = await Promise.all(threadIds.map(async (id) => [id, (await readThread(id)).past ?? []] as const));
      return { notes: Object.fromEntries(entries) };
    },
    restore: async ({ threadId, noteId }) =>
      serial(async () => {
        const state = await readThread(threadId);
        const past = state.past ?? [];
        const found = past.find((note) => note.id === noteId);
        if (!found) return { ok: false };
        // A fresh shownAt, so a message sent before the restore does not close it straight away.
        const restored: Note = { ...found, shownAt: Date.now(), restored: true };
        await closeNote(threadId, { ...state, past: past.filter((note) => note.id !== noteId) }, restored);
        return { ok: true };
      }),
  });

  // Drop what was kept for a thread once it is gone.
  bb.events.on("thread.deleted", async ({ thread }) => {
    scans.delete(thread.id);
    await serial(async () => {
      await kv.delete(threadKey(thread.id));
      // Otherwise the card would wait in a thread nobody can open, and later failures stay silent.
      if ((await kv.get<StoredProblem>("problem"))?.threadId === thread.id) await kv.delete("problem");
    });
  });

  bb.cli.register({
    name: "you-should-know",
    summary: "Run or inspect the You should know check",
    commands: [
      { name: "check", summary: "Run the check on a thread now, ignoring backoff", usage: "bb you-should-know check <thread-id>" },
      { name: "known", summary: "List topics marked as already known", usage: "bb you-should-know known" },
    ],
    async run(argv) {
      const [command, threadId] = argv;
      if (command === "check" && threadId) return { exitCode: 0, stdout: await check(threadId, true) };
      if (command === "known") return { exitCode: 0, stdout: (await readKnown()).join("\n") || "(none)" };
      return { exitCode: 1, stderr: "Usage: bb you-should-know check <thread-id> | known" };
    },
  });
}
