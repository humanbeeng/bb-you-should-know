import { defineRpcContract, type StandardSchemaV1 } from "@get-bb/plugin-sdk";

// Hand-written instead of zod: the author's path install builds from a copy
// without node_modules, where only the SDK (which the build provides) resolves.
function stringFields<Key extends string>(...keys: Key[]): StandardSchemaV1<Record<Key, string>> {
  return {
    "~standard": {
      version: 1,
      vendor: "you-should-know",
      validate(value) {
        const record = (value ?? {}) as Record<string, unknown>;
        const bad = keys.filter((key) => typeof record[key] !== "string");
        if (typeof value !== "object" || value === null || bad.length > 0) {
          return { issues: [{ message: `expected string fields: ${keys.join(", ")}`, path: bad }] };
        }
        return { value: Object.fromEntries(keys.map((key) => [key, record[key]])) as Record<Key, string> };
      },
    },
  };
}

export const hostContract = defineRpcContract({
  judge: { input: stringFields("system", "prompt", "model"), output: stringFields("text") },
});

// The host sorts Claude Code's failures, because only it sees Claude Code's own output;
// the server matches these exact phrases and never reads that output.
export const CLAUDE_NOT_FOUND = "Claude Code executable not found";
export const CLAUDE_SIGNED_OUT = "Claude Code is not signed in";
export const CLAUDE_LIMIT = "Claude Code hit a usage limit";
