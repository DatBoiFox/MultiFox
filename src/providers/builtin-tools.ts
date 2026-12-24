import { z } from "zod";
import { isAbsolute, relative, resolve } from "node:path";
import type { PortableTool } from "../core/types";
import type { ProviderContext } from "./provider";
import { truncate } from "./portable";
import { trimOutput } from "../core/tokens";
import { isProtectedPath, isUncOrDevicePath, toolPath } from "../core/path-guard";
import { PROTECTED_MESSAGE, readOnlyMessage } from "./access";
import { insideRoots, patternReachesOutside, readOnlyRoot, type WorkRoots } from "../core/workspace";
import { localToolHost, type ShellResult } from "../sandbox/tool-host";

/**
 * Set (as a symbol key, which JSON from a model can never carry) on the arguments of a call the
 * user approved although it reaches outside the working folders. Only then may a write go there.
 */
export const OUTSIDE_APPROVED = Symbol("multifox.outsideApproved");
import type { BashSettings } from "../core/env";
import { regexMatcher } from "../core/regex-worker";

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", ".multifox", ".next", "build", "coverage"]);

const MAX_GREP_PATTERN    = 500;
const MAX_GREP_FILES      = 5000;
const MAX_GREP_FILE_BYTES = 1_000_000;

/** The longest a single shell command may run (10 minutes), whatever timeout the model asks for. */
const MAX_SHELL_TIMEOUT_MS = 600_000;

/**
 * File system + shell tools for providers that do not bring their own (the BYOM loop).
 * Paths resolve against the agent's working directory; writes outside it need approval.
 */
export function builtinTools(
  ctx: Pick<ProviderContext, "cwd" | "checkWrite" | "bash" | "protectedRoots" | "toolHost">,
): PortableTool[] {
  // Where the work happens: here, or inside the sandbox (see sandbox/tool-host.ts).
  const host = ctx.toolHost ?? localToolHost;

  const abs = (given: string) => {
    // The same reading of `~` and `/d/x` as every check uses (see toolPath).
    const p = toolPath(host.hostPath(given));

    if (p === undefined) {
      throw new Error(`Another user's home folder cannot be used: ${given}`);
    }

    // Checked as text before any fs call: touching a UNC share on Windows leaks the NTLM hash.
    if (isUncOrDevicePath(p)) {
      throw new Error(`Network and device paths are not allowed: ${p}`);
    }

    const full = isAbsolute(p) ? p : resolve(ctx.cwd, p);

    if (isUncOrDevicePath(full)) {
      throw new Error(`Network and device paths are not allowed: ${p}`);
    }

    return full;
  };

  const work   = (): WorkRoots => ({ cwd: ctx.cwd, extra: ctx.protectedRoots?.extra });
  const inside = (p: string) => insideRoots(work(), p);

  const guardWrite = (p: string, args: object) => {
    const full = abs(p);

    // Outside the working folders only after the user approved this very call (see OUTSIDE_APPROVED).
    if (!inside(full) && !(args as Record<symbol, unknown>)[OUTSIDE_APPROVED]) {
      throw new Error(`Refusing to write outside the working folders without the user's approval: ${full}`);
    }

    if (ctx.protectedRoots && isProtectedPath(full, ctx.protectedRoots)) {
      throw new Error(PROTECTED_MESSAGE);
    }

    // Read-only workspaces: no approval opens them for writing.
    const ro = readOnlyRoot(
      { ...work(), readOnly: ctx.protectedRoots?.readOnly, projectRoot: ctx.protectedRoots?.projectRoot },
      full,
    );

    if (ro) {
      throw new Error(readOnlyMessage(ro));
    }

    const lock = ctx.checkWrite(full);

    if (!lock.ok) {
      throw new Error(`File is locked by agent '${lock.holder}'. Message them or pick another file.`);
    }

    return full;
  };

  return [
    {
      name:        "read_file",
      description: "Read a text file. Optional 1-based line offset and limit.",
      shape: {
        path:   z.string(),
        offset: z.number().int().positive().optional(),
        limit:  z.number().int().positive().optional(),
      },
      async handler({ path, offset, limit }) {
        const lines = (await host.readFile(abs(path))).split(/\r?\n/);
        const start = (offset ?? 1) - 1;
        const slice = lines.slice(start, limit ? start + limit : undefined);

        return truncate(slice.map((l, i) => `${String(start + i + 1).padStart(5)}  ${l}`).join("\n"));
      },
    },
    {
      name:        "write_file",
      description: "Create or overwrite a file with the given content.",
      shape:       { path: z.string(), content: z.string() },
      async handler(args) {
        const { path, content } = args;
        const full              = guardWrite(path, args);

        await host.writeFile(full, content);

        return `Wrote ${content.length} chars to ${relative(ctx.cwd, full)}`;
      },
    },
    {
      name:        "edit_file",
      description: "Replace an exact string in a file. old_string must be unique unless replace_all is true.",
      shape:       { path: z.string(), old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() },
      async handler(args) {
        const { path, old_string, new_string, replace_all } = args;
        const full = guardWrite(path, args);
        const text = await host.readFile(full);
        const count = text.split(old_string).length - 1;

        if (count === 0) {
          throw new Error("old_string not found");
        }

        if (count > 1 && !replace_all) {
          throw new Error(`old_string occurs ${count} times; add context or set replace_all`);
        }

        await host.writeFile(
          full,
          replace_all ? text.split(old_string).join(new_string) : text.replace(old_string, () => new_string),
        );

        return `Edited ${relative(ctx.cwd, full)} (${replace_all ? count : 1} replacement${count > 1 && replace_all ? "s" : ""})`;
      },
    },
    {
      name:        "list_dir",
      description: "List entries of a directory.",
      shape:       { path: z.string().optional() },
      async handler({ path }) {
        const dir     = abs(path ?? ".");
        const entries = await host.readdir(dir);

        return (
          entries
            .map((e) => (e.dir ? `${e.name}/` : e.name))
            .sort()
            .join("\n") || "(empty)"
        );
      },
    },
    {
      name:        "glob",
      description: "Find files by glob pattern, e.g. src/**/*.ts",
      shape:       { pattern: z.string() },
      async handler({ pattern }) {
        const out: string[] = [];

        // A pattern that stays in the workspace only returns workspace files: a match reached
        // through a link to somewhere else is dropped (an approved outside pattern is not filtered).
        const confined = !patternReachesOutside(pattern, undefined, work());

        // A wider net than the 500 returned, since the filter below can drop matches.
        for (const f of await host.glob(pattern, ctx.cwd, { ignore: [...IGNORED_DIRS], limit: 2000 })) {
          if (confined && !inside(resolve(ctx.cwd, f))) {
            continue;
          }

          out.push(f);

          if (out.length >= 500) {
            break;
          }
        }

        return out.join("\n") || "(no matches)";
      },
    },
    {
      name:        "grep",
      description: "Search file contents with a JavaScript regex. Returns file:line: text.",
      shape:       { pattern: z.string(), path: z.string().optional(), ignore_case: z.boolean().optional() },
      async handler({ pattern, path, ignore_case }) {
        if (pattern.length > MAX_GREP_PATTERN) {
          throw new Error(`Pattern too long (max ${MAX_GREP_PATTERN} chars)`);
        }

        // The regex runs in a worker with a time limit, so a backtracking pattern cannot hang MultiFox.
        const matcher        = regexMatcher(pattern, ignore_case ? "i" : "");
        const hits: string[] = [];
        let files            = 0;
        const start          = abs(path ?? ".");

        // A search that starts in the workspace stays there: links are not followed, and every file
        // is checked again (a junction or a link swapped in during the walk still counts as outside).
        const confined = inside(start);

        const walk = async (dir: string): Promise<void> => {
          for (const f of await host.walk(dir, { ignore: [...IGNORED_DIRS], limit: MAX_GREP_FILES * 4 })) {
            if (hits.length >= 300 || files >= MAX_GREP_FILES) {
              return;
            }

            if ((confined && !inside(f.path)) || f.size > MAX_GREP_FILE_BYTES) {
              continue;
            }

            files++;

            const text = await host.readFile(f.path).catch(() => "");

            if (text.includes("\0")) {
              continue;
            }

            const lines = text.split(/\r?\n/);

            for (const i of await matcher.match(text, 300 - hits.length)) {
              hits.push(`${relative(ctx.cwd, f.path).replace(/\\/g, "/")}:${i + 1}: ${lines[i]!.trim().slice(0, 200)}`);
            }
          }
        };

        try {
          const st = await host.stat(start);

          if (st.file) {
            if (st.size > MAX_GREP_FILE_BYTES) {
              throw new Error(`File too large to search (over ${MAX_GREP_FILE_BYTES / 1_000_000} MB)`);
            }

            const text  = await host.readFile(start);
            const lines = text.split(/\r?\n/);

            for (const i of await matcher.match(text, 300)) {
              hits.push(`${i + 1}: ${lines[i]}`);
            }
          } else {
            await walk(start);
          }
        } finally {
          await matcher.close();
        }

        return hits.join("\n") || "(no matches)";
      },
    },
    {
      name: "bash",
      description: ["Run a shell command in the workspace and return stdout/stderr.", host.shellNote(ctx.cwd)]
        .filter(Boolean)
        .join(" "),
      shape: { command: z.string(), timeout_ms: z.number().int().positive().optional() },
      async handler({ command, timeout_ms }, signal) {
        // The model may ask for a longer timeout, up to MAX_SHELL_TIMEOUT_MS.
        const timeoutMs = Math.min(timeout_ms ?? ctx.bash.timeoutMs, MAX_SHELL_TIMEOUT_MS);

        const result = await host.shell({
          command,
          cwd:   ctx.cwd,
          shell: host.shellFor(ctx.bash.shell, "agent"),
          timeoutMs,
          bash: ctx.bash,
          signal,
        });

        return formatShell(result, timeoutMs);
      },
    },
  ];
}

/** What the agent sees of a shell run: the output, a timeout note and the exit code. */
export function formatShell(r: ShellResult, timeoutMs: number): string {
  if (r.error && r.code === null && !r.output) {
    return `Failed to start shell: ${r.error}`;
  }

  const out = r.timedOut ? `${r.output}\n[timed out after ${timeoutMs}ms]` : r.output;

  return truncate(`${trimOutput(out)}\n[exit ${r.code ?? "killed"}]`);
}

/**
 * Run a command line in the agent's shell on this machine. `env` is the bash config (or a bare
 * `passSecrets` flag); `extra` adds variables, e.g. a custom tool's arguments (see registry/tools.ts).
 */
export async function runShell(
  command: string,
  cwd: string,
  shell: string | undefined,
  timeoutMs: number,
  env: boolean | Pick<BashSettings, "passSecrets" | "env"> = false,
  extra?: Record<string, string>,
): Promise<string> {
  const result = await localToolHost.shell({
    command,
    cwd,
    shell: localToolHost.shellFor(shell, "agent"),
    timeoutMs,
    bash: typeof env === "boolean" ? { passSecrets: env } : env,
    extra,
  });

  return formatShell(result, timeoutMs);
}
