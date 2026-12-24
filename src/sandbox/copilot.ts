import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import type { SandboxAgentHost } from "./claude";
import { guestBinPath } from "./tool-host";

/**
 * GitHub Copilot inside the sandbox. The Copilot SDK stays on the host
 * and starts the provisioned Copilot runtime in the guest through `sbx exec -i`, by way of
 * `RuntimeConnection.forStdio`. Permission requests, custom tools (harness tools, YAML/script
 * tools) and session events are carried over the same stdio, so they keep running on the host.
 *
 * - The SDK spawns the `sbx` binary itself (an absolute path, as it requires) and appends its own
 *   runtime flags (`--headless --stdio --auth-token-env …`): they reach the guest command.
 * - The GitHub token goes to the host-side `sbx` process as `COPILOT_SDK_AUTH_TOKEN` and crosses
 *   into the guest by name (`-e COPILOT_SDK_AUTH_TOKEN`), so it never shows in a command line.
 * - Killing the host-side `sbx exec` does not reach the guest, so the runtime writes its pid to a
 *   file and is ended through it when the client stops.
 */

/** The variable the SDK hands the token in (`--auth-token-env`). */
export const COPILOT_TOKEN_VAR = "COPILOT_SDK_AUTH_TOKEN";

export interface CopilotRuntimeCommand {
  /** Absolute host path of the binary the SDK spawns. */
  path: string;

  /** Its arguments; the SDK appends the runtime's own flags. */
  args: string[];

  /** Guest file holding the runtime's pid. */
  pidFile: string;
}

/**
 * The guest argv: record the pid, put the provisioned Node first on PATH (for `node`/`npx` MCP
 * servers), then become the runtime. The SDK's flags end up in `"$@"`.
 */
export function guestRuntimeArgv(pidFile: string, nodeBin: string, runtime: string): string[] {
  return [
    "sh",
    "-c",
    'mkdir -p "$(dirname "$1")"; echo $$ > "$1"; PATH="$2:$PATH"; shift 2; exec "$@"',
    "sh",
    pidFile,
    nodeBin,
    runtime,
  ];
}

/** The guest argv that ends a runtime started by `guestRuntimeArgv` and removes its pid file. */
export function killRuntimeArgv(pidFile: string): string[] {
  return ["sh", "-c", 'p=$(cat "$1" 2>/dev/null) && kill -TERM "$p" 2>/dev/null; rm -f "$1"', "sh", pidFile];
}

/** How the SDK starts the Copilot runtime inside the sandbox. */
export function copilotRuntimeCommand(host: SandboxAgentHost, allow: readonly string[] = []): CopilotRuntimeCommand {
  const guest = host.guest();

  if (!guest) {
    throw new Error(`the sandbox ${host.name} is not running`);
  }

  if (!guest.copilotRuntime) {
    throw new Error(
      `the Copilot runtime is not installed in the sandbox ${host.name} (the host's @github/copilot-sdk version could not be read)`,
    );
  }

  const pidFile = `${guest.home}/.local/mfox/run/copilot-${randomBytes(6).toString("hex")}.pid`;
  const argv    = guestRuntimeArgv(pidFile, guestBinPath(guest), guest.copilotRuntime);
  const cmd     = host.command(argv, { env: [...new Set([...allow, COPILOT_TOKEN_VAR])] });

  return { path: cmd.command, args: cmd.args, pidFile };
}

/** A host path that names a file system location (not a flag, not a relative name). */
function hostAbsolute(value: string): boolean {
  return process.platform === "win32" ? /^[A-Za-z]:[\\/]/.test(value) : isAbsolute(value);
}

/** Copilot MCP server definitions with host paths of local servers turned into guest paths. */
export function guestCopilotMcp(
  servers: Record<string, unknown>,
  toGuest: (host: string) => string | undefined,
): Record<string, unknown> {
  const map = (s: unknown) => (typeof s === "string" && hostAbsolute(s) ? (toGuest(s) ?? s) : s);

  return Object.fromEntries(
    Object.entries(servers).map(([name, def]) => {
      const d = def as { type?: string; command?: string; args?: unknown[] };

      if (d.type !== "local" || typeof d.command !== "string") {
        return [name, def];
      }

      return [name, { ...d, command: map(d.command), args: (d.args ?? []).map(map) }];
    }),
  );
}

/** Fields of a Copilot permission request that hold one path. */
const PATH_KEYS = ["fileName", "path", "resolvedPath", "resolvedWorkingDirectory"];

/**
 * A Copilot permission request as the host-side checks read it: guest paths become host paths
 * (`fileName`, `path`, `resolvedPath`, `possiblePaths`, `fileEdits[].before/after.path`, …).
 * The decision goes back to the runtime, which keeps its guest paths. Shell text is not rewritten:
 * on Windows the checks already read `/d/x` as `D:\x`, elsewhere guest and host paths are the same.
 */
export function copilotHostView(
  req: Record<string, unknown>,
  hostPath: (guest: string) => string,
): Record<string, unknown> {
  const map = (v: unknown) => (typeof v === "string" && v.startsWith("/") ? hostPath(v) : v);
  const out: Record<string, unknown> = { ...req };

  for (const k of PATH_KEYS) {
    if (typeof req[k] === "string") {
      out[k] = map(req[k]);
    }
  }

  if (Array.isArray(req.possiblePaths)) {
    out.possiblePaths = req.possiblePaths.map(map);
  }

  if (Array.isArray(req.fileEdits)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the runtime's own request shape
    out.fileEdits = req.fileEdits.map((e: Record<string, any>) => ({
      ...e,
      ...(e?.before ? { before: { ...e.before, path: map(e.before.path) } } : {}),
      ...(e?.after ? { after: { ...e.after, path: map(e.after.path) } } : {}),
    }));
  }

  return out;
}
