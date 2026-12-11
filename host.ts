import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { CLAUDE_LIMIT, CLAUDE_NOT_FOUND, CLAUDE_SIGNED_OUT, hostContract } from "./contract.ts";
import { judgeCommandArgs } from "./judge.ts";
import { JUDGE_TIMEOUT_MS } from "./policy.ts";

const MAX_REPLY_CHARS = 20_000;
const EXECUTABLE_ENV = "BB_CLAUDE_CODE_EXECUTABLE";

/**
 * The same search bb's own Claude Code provider makes: bb started from the Dock gets
 * a short PATH, so where a working install lives matters more than PATH alone. On
 * Windows only claude.exe works, since spawn without a shell cannot run claude.cmd.
 */
function findClaude(): string {
  const configured = process.env[EXECUTABLE_ENV]?.trim();
  if (configured) return configured;
  const name = process.platform === "win32" ? "claude.exe" : "claude";
  const home = homedir();
  const dirs = [
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean),
    join(home, ".local", "bin"),
    join(home, ".claude", "local"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const dir of dirs) {
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Missing or not executable.
    }
  }
  throw new Error(`${CLAUDE_NOT_FOUND}: looked for ${name} on PATH and in Claude Code's install folders.`);
}

// Runs on the machine where the user's Claude Code login lives.
export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    judge: ({ system, prompt, model }, context) =>
      new Promise((resolve, reject) => {
        const child = spawn(findClaude(), judgeCommandArgs(model, system), {
          cwd: context.experimental_paths.tempDir,
          stdio: ["pipe", "pipe", "pipe"],
          signal: context.signal,
          // The server's call timeout may not reach this process; this one always does,
          // and SIGKILL because a wedged CLI can ignore SIGTERM.
          timeout: JUDGE_TIMEOUT_MS,
          killSignal: "SIGKILL",
        });
        let stdout = "";
        let stderr = "";
        // A reply is a few hundred words; anything past the cap is noise, not a note.
        child.stdout.on("data", (chunk) => (stdout = (stdout + chunk).slice(0, MAX_REPLY_CHARS)));
        child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(0, MAX_REPLY_CHARS)));
        child.on("error", reject);
        // claude can exit before reading its input; an unhandled EPIPE would kill the worker.
        child.stdin.on("error", () => undefined);
        child.on("close", (code) => {
          if (code === 0) return resolve({ text: stdout });
          // Claude Code prints "Not logged in" and limit notices on stdout. Only the marker leaves
          // this machine: a crash midway could put thread text on stdout.
          const output = `${stdout}\n${stderr}`;
          if (/not logged in|please run \/login|invalid api key/i.test(output)) return reject(new Error(CLAUDE_SIGNED_OUT));
          if (/usage limit|limit reached|hit your limit|rate.limit/i.test(output)) return reject(new Error(CLAUDE_LIMIT));
          reject(new Error(`claude exited ${code}: ${stderr.slice(0, 500)}`));
        });
        // Prompts can exceed argv limits, so the transcript goes in on stdin.
        child.stdin.end(prompt);
      }),
  },
});
