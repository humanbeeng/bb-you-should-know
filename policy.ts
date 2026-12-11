// The trigger, backoff and judge limits live here so they change in one place.
// The trigger matches Claude Code's built-in (measured on 2.1.345): a check
// during the turn at every 6th tool call, failed calls included, the count
// restarting each turn, and no check for time or at turn end.

export const CHECK_EVERY_TOOL_CALLS = 6;

/** After this many shown notes in a row go ignored, check less often. */
export const IGNORED_BEFORE_BACKOFF = 3;
/** While backed off, run one in this many due checks. */
export const BACKOFF_CHECK_EVERY = 2;

/** The judge sees at most this much of the transcript, newest part kept. */
export const MAX_TRANSCRIPT_CHARS = 40_000;
/** Hard stop on events read for one check; reading also stops once the transcript cap is reached. */
export const MAX_EVENTS_FOR_JUDGE = 300;
/** Longest note the card or the thread will ever get; longer replies are clipped. */
export const MAX_NOTE_LINE_CHARS = 300;
export const MAX_NOTE_EXPLANATION_CHARS = 1_200;
/** Judges running at once across all threads; a check due while full is skipped. */
export const MAX_RUNNING_JUDGES = 2;
/** Notes already shown in a thread that the judge is told about. */
export const MAX_SHOWN_NOTES = 20;
/** Topics marked "Knew this already" that are kept and passed to the judge. */
export const MAX_KNOWN_TOPICS = 200;
/** Closed notes kept per thread for the Past notes menu. */
export const MAX_PAST_NOTES = 20;

export const JUDGE_MODEL = "claude-opus-5-5";
export const JUDGE_TIMEOUT_MS = 120_000;

export function isCheckPoint(toolCallsThisTurn: number): boolean {
  return toolCallsThisTurn > 0 && toolCallsThisTurn % CHECK_EVERY_TOOL_CALLS === 0;
}

/**
 * `dueWhileBackedOff` counts due checks since backoff began, including this
 * one, so the first due check after backoff is skipped.
 */
export function shouldCheck(ignoredInARow: number, dueWhileBackedOff: number): boolean {
  if (ignoredInARow < IGNORED_BEFORE_BACKOFF) return true;
  return dueWhileBackedOff % BACKOFF_CHECK_EVERY === 0;
}
