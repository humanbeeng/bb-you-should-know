import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  definePluginApp,
  experimental_CollapsibleStackCard as CollapsibleStackCard,
  experimental_showErrorToast as showErrorToast,
  experimental_THREAD_ACTION_GROUPS as THREAD_ACTION_GROUPS,
  useComposer,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { noteBullets } from "./judge.ts";
import type { Note, Problem, rpcContract } from "./server";

type Action = "understood" | "known" | "dismissed" | "chat";

function Banner() {
  const { scope } = useComposer();
  return scope.kind === "thread" ? <NoteCard key={scope.threadId} threadId={scope.threadId} /> : null;
}

// Matches the text-button style of bb's own stack cards (the Stop link on Background agents).
const textButton =
  "cursor-pointer rounded-sm text-muted-foreground underline decoration-transparent underline-offset-2 transition-colors hover:text-foreground hover:decoration-current focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50";

function chatText(note: Note): string {
  const bullets = noteBullets(note.explanation).map((bullet) => `> - ${bullet}`);
  return [`> ${note.tag}: ${note.line}`, ...bullets].join("\n");
}

function NoteCard({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [note, setNote] = useState<Note | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);

  const refetch = useCallback(() => {
    rpc.call("current", { threadId }).then(
      (result) => {
        setNote(result.note);
        setProblem(result.problem);
      },
      () => {
        setNote(null);
        setProblem(null);
      },
    );
  }, [rpc, threadId]);
  // Realtime signals are not replayed, so reread after every reconnect.
  useEffect(() => {
    if (connection === "connected") refetch();
  }, [refetch, connection]);
  useRealtime("note-changed", (payload) => {
    if ((payload as { threadId?: unknown } | null)?.threadId === threadId) refetch();
  });

  // A note on screen was either shown before the failure or brought back on purpose, so it wins.
  if (note === null && problem !== null) {
    const dismiss = async () => {
      const { ok } = await rpc.call("dismissProblem", { problemId: problem.id });
      if (ok) setProblem(null);
      else refetch();
    };
    return (
      <CollapsibleStackCard
        key={problem.id}
        label="You should know"
        title={problem.title}
        icon="Lightbulb"
        isActive={false}
        dismiss={{ label: "Dismiss", failureMessage: "Could not dismiss the message.", onDismiss: dismiss }}
      >
        <p className="px-3 pt-2 pb-1 text-xs leading-normal text-foreground">{problem.message}</p>
      </CollapsibleStackCard>
    );
  }
  if (note === null) return null;
  // Keyed by note, so each note opens collapsed and at its short form.
  // A refused action means the card is stale; reread rather than leave a dead click.
  const onSettled = (ok: boolean) => (ok ? setNote((current) => (current?.id === note.id ? null : current)) : refetch());
  return <NoteBody key={note.id} threadId={threadId} note={note} onSettled={onSettled} />;
}

function NoteBody({ threadId, note, onSettled }: { threadId: string; note: Note; onSettled: (ok: boolean) => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const composer = useComposer();
  const [learning, setLearning] = useState(false);
  const [busy, setBusy] = useState(false);

  const act = async (action: Action) => {
    setBusy(true);
    try {
      const { ok } = await rpc.call("act", { threadId, noteId: note.id, action });
      onSettled(ok);
    } finally {
      setBusy(false);
    }
  };
  const run = (action: Action) => () => {
    act(action).catch((error: unknown) => showErrorToast({ error, fallbackMessage: "Could not update the note." }));
  };
  const chat = () => {
    // The person writes the question; nothing is sent for them.
    composer.insert(chatText(note), { at: "end", block: true });
    composer.focus();
    run("chat")();
  };

  return (
    <CollapsibleStackCard
      label="You should know"
      // The header truncates to one line, so the line itself goes in the body, where it wraps.
      title={note.tag}
      icon="Lightbulb"
      isActive={false}
      dismiss={{ label: "Dismiss note", failureMessage: "Could not dismiss the note.", onDismiss: () => act("dismissed") }}
    >
      <div className="flex flex-col gap-1.5 px-3 pt-2 text-xs leading-normal">
        <p className="text-foreground">{note.line}</p>
        {learning && (
          <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
            {noteBullets(note.explanation).map((bullet, index) => (
              <li key={index}>{bullet}</li>
            ))}
          </ul>
        )}
        <div className="flex items-center gap-3 pb-0.5">
          {learning ? (
            <>
              <button type="button" className={textButton} disabled={busy} onClick={run("understood")}>
                Understood
              </button>
              <button type="button" className={textButton} disabled={busy} onClick={chat}>
                Chat in main session
              </button>
            </>
          ) : (
            <>
              <button type="button" className={textButton} disabled={busy} onClick={() => setLearning(true)}>
                Learn more
              </button>
              <button type="button" className={textButton} disabled={busy} onClick={run("known")}>
                Knew this already
              </button>
              <button type="button" className={textButton} disabled={busy} onClick={run("dismissed")}>
                Dismiss
              </button>
            </>
          )}
        </div>
      </div>
    </CollapsibleStackCard>
  );
}

type PastNotes = { notes: ReadonlyMap<string, Note[]>; restore: (threadId: string, noteId: string) => Promise<boolean> };

/**
 * Past notes for the threads on screen. A changed thread is dropped from the cache and
 * refetched with any other missing ids; a reconnect drops everything, since signals
 * sent while offline are lost.
 */
function usePastNotes({ threadIds }: { threadIds: readonly string[] }): PastNotes {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [notes, setNotes] = useState<ReadonlyMap<string, Note[]>>(new Map());
  const inFlight = useRef(new Set<string>());
  // Changed while their request was out: the answer may predate the change.
  const changedInFlight = useRef(new Set<string>());

  useEffect(() => {
    const missing = threadIds.filter((id) => !notes.has(id) && !inFlight.current.has(id)).slice(0, 200);
    if (missing.length === 0) return;
    for (const id of missing) inFlight.current.add(id);
    // Cleared before setNotes, so the rerender it causes can refetch a dropped id.
    const settle = () => {
      const changed = new Set(missing.filter((id) => changedInFlight.current.has(id)));
      for (const id of missing) {
        inFlight.current.delete(id);
        changedInFlight.current.delete(id);
      }
      return changed;
    };
    rpc.call("past", { threadIds: missing }).then(
      (result) => {
        const changed = settle();
        setNotes((current) => new Map([...current, ...Object.entries(result.notes).filter(([id]) => !changed.has(id))]));
      },
      () => void settle(),
    );
  }, [rpc, threadIds, notes]);
  useEffect(() => {
    if (connection !== "connected") return;
    // Answers to requests sent before the drop may miss changes made while offline.
    for (const id of inFlight.current) changedInFlight.current.add(id);
    setNotes(new Map());
  }, [connection]);
  useRealtime("note-changed", (payload) => {
    const id = (payload as { threadId?: unknown } | null)?.threadId;
    if (typeof id !== "string") return;
    if (inFlight.current.has(id)) changedInFlight.current.add(id);
    setNotes((current) => {
      if (!current.has(id)) return current;
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  });

  return useMemo(
    () => ({ notes, restore: async (threadId, noteId) => (await rpc.call("restore", { threadId, noteId })).ok }),
    [notes, rpc],
  );
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export default definePluginApp((app) => {
  app.composer.customize({ id: "you-should-know", scopes: ["thread"], banners: [{ id: "note", chrome: "bare", component: Banner }] });
  app.slots.experimental_threadAction<PastNotes>({
    id: "past-notes",
    title: "Past notes",
    icon: "Lightbulb",
    group: THREAD_ACTION_GROUPS.state,
    order: 100,
    useData: usePastNotes,
    item: ({ thread, data, navigate }) => {
      const past = data.notes.get(thread.id) ?? [];
      if (past.length === 0) return null;
      return {
        label: "Past notes",
        icon: "Lightbulb",
        choices: {
          heading: "Bring back a note",
          items: [...past].reverse().map((note) => ({ id: note.id, label: clip(`${note.tag}: ${note.line}`, 80) })),
        },
        run: async ({ value }) => {
          if (!value) return;
          try {
            // A stale menu can name a note already restored elsewhere or pushed out by newer ones.
            if (!(await data.restore(thread.id, value))) throw new Error("That note is no longer in past notes.");
            // Picked from a sidebar row, the note would otherwise appear on a thread nobody is looking at.
            navigate.toThread(thread.id);
          } catch (error) {
            showErrorToast({ error, fallbackMessage: "Could not bring the note back." });
          }
        },
      };
    },
  });
});
