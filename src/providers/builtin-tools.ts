import { z } from "zod";
import { readFile, writeFile, mkdir, readdir, stat } from "node:fs/promises";
import { glob } from "node:fs/promises";
import { realpathSync, existsSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, join, sep } from "node:path";
import { spawn } from "node:child_process";
import type { PortableTool } from "../core/types";
import type { ProviderContext } from "./provider";
import { truncate } from "./portable";
import { trimOutput } from "../core/tokens";

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", ".multifox", ".next", "build", "coverage"]);

const MAX_GREP_PATTERN = 500;
const MAX_GREP_FILES   = 5000;

/** Resolve symlinks of the nearest existing ancestor, so links cannot smuggle a path out. */
function realish(path: string): string {
  let existing         = path;
  const rest: string[] = [];

  while (!existsSync(existing)) {
    const parent = dirname(existing);

    if (parent === existing) {
      return path;
    }

    rest.unshift(basename(existing));
    existing = parent;
  }

  try {
    return join(realpathSync.native(existing), ...rest);
  } catch {
    return path;
  }
}

/** Whether `path` (after resolving symlinks) is inside `root`. */
export function insideWorkspace(root: string, path: string): boolean {
  const rel = relative(realish(resolve(root)), realish(resolve(root, path)));

  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * True when a built-in tool call would touch files outside the workspace.
 * Used to require approval for reads that are otherwise automatic.
 */
export function touchesOutside(cwd: string, toolName: string, args: unknown): boolean {
  const a = (args ?? {}) as Record<string, unknown>;

  if (toolName === "glob") {
    const pattern = String(a.pattern ?? "");

    return isAbsolute(pattern) || /(^|[\\/])\.\.([\\/]|$)/.test(pattern);
  }

  if (["read_file", "list_dir", "grep", "write_file", "edit_file"].includes(toolName)) {
    return !insideWorkspace(cwd, typeof a.path === "string" ? a.path : ".");
  }

  return false;
}

/** Environment for agent shell commands, without credentials unless explicitly allowed. */
export function shellEnv(passSecrets = false): NodeJS.ProcessEnv {
  if (passSecrets) {
    return process.env;
  }

  const secret =
    /(_API_KEY|_TOKEN|_SECRET|_PASSWORD|_CREDENTIALS?)$|^(ANTHROPIC_|OPENAI_|AZURE_OPENAI_|COPILOT_|GH_TOKEN$|GITHUB_TOKEN$|AWS_SECRET|AWS_SESSION)/i;

  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !secret.test(k)));
}

/**
 * File system + shell tools for providers that do not bring their own (the BYOM loop).
 * Paths resolve against the agent's working directory; writes outside it need approval.
 */
export function builtinTools(ctx: Pick<ProviderContext, "cwd" | "checkWrite" | "bash">): PortableTool[] {
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(ctx.cwd, p));

  const guardWrite = (p: string) => {
    const full = abs(p);

    if (!insideWorkspace(ctx.cwd, full)) {
      throw new Error(`Refusing to write outside the workspace: ${full}`);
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
        const lines = (await readFile(abs(path), "utf8")).split(/\r?\n/);
        const start = (offset ?? 1) - 1;
        const slice = lines.slice(start, limit ? start + limit : undefined);

        return truncate(slice.map((l, i) => `${String(start + i + 1).padStart(5)}  ${l}`).join("\n"));
      },
    },
    {
      name:        "write_file",
      description: "Create or overwrite a file with the given content.",
      shape:       { path: z.string(), content: z.string() },
      async handler({ path, content }) {
        const full = guardWrite(path);

        await mkdir(dirname(full), { recursive: true });
        await writeFile(full, content, "utf8");

        return `Wrote ${content.length} chars to ${relative(ctx.cwd, full)}`;
      },
    },
    {
      name:        "edit_file",
      description: "Replace an exact string in a file. old_string must be unique unless replace_all is true.",
      shape:       { path: z.string(), old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() },
      async handler({ path, old_string, new_string, replace_all }) {
        const full  = guardWrite(path);
        const text  = await readFile(full, "utf8");
        const count = text.split(old_string).length - 1;

        if (count === 0) {
          throw new Error("old_string not found");
        }

        if (count > 1 && !replace_all) {
          throw new Error(`old_string occurs ${count} times; add context or set replace_all`);
        }

        await writeFile(
          full,
          replace_all ? text.split(old_string).join(new_string) : text.replace(old_string, () => new_string),
          "utf8",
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
        const entries = await readdir(dir, { withFileTypes: true });

        return (
          entries
            .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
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

        for await (const f of glob(pattern, {
          cwd:     ctx.cwd,
          exclude: (p: string) => IGNORED_DIRS.has(p.split(/[\\/]/).pop()!),
        })) {
          out.push(String(f).replace(/\\/g, "/"));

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

        const re             = new RegExp(pattern, ignore_case ? "i" : "");
        const hits: string[] = [];
        let files            = 0;

        const walk = async (dir: string): Promise<void> => {
          for (const e of await readdir(dir, { withFileTypes: true })) {
            if (hits.length >= 300 || files >= MAX_GREP_FILES) {
              return;
            }

            const full = join(dir, e.name);

            if (e.isDirectory()) {
              if (!IGNORED_DIRS.has(e.name)) {
                await walk(full);
              }

              continue;
            }

            if ((await stat(full)).size > 1_000_000) {
              continue;
            }

            files++;

            const text = await readFile(full, "utf8").catch(() => "");

            if (text.includes("\0")) {
              continue;
            }

            text.split(/\r?\n/).forEach((line, i) => {
              if (hits.length < 300 && re.test(line)) {
                hits.push(`${relative(ctx.cwd, full).replace(/\\/g, "/")}:${i + 1}: ${line.trim().slice(0, 200)}`);
              }
            });
          }
        };

        const start = abs(path ?? ".");

        if ((await stat(start)).isFile()) {
          (await readFile(start, "utf8"))
            .split(/\r?\n/)
            .forEach((line, i) => re.test(line) && hits.push(`${i + 1}: ${line}`));
        } else {
          await walk(start);
        }

        return hits.join("\n") || "(no matches)";
      },
    },
    {
      name:        "bash",
      description: "Run a shell command in the workspace and return stdout/stderr.",
      shape:       { command: z.string(), timeout_ms: z.number().int().positive().optional() },
      async handler({ command, timeout_ms }) {
        return runShell(command, ctx.cwd, ctx.bash.shell, timeout_ms ?? ctx.bash.timeoutMs, ctx.bash.passSecrets);
      },
    },
  ];
}

export function runShell(
  command: string,
  cwd: string,
  shell: string | undefined,
  timeoutMs: number,
  passSecrets = false,
): Promise<string> {
  return new Promise((resolvePromise) => {
    const sh = shell ?? (process.platform === "win32" ? "powershell.exe" : "/bin/bash");

    const args = /powershell|pwsh/i.test(sh)
      ? ["-NoProfile", "-NonInteractive", "-Command", command]
      : ["-lc", command];

    const child = spawn(sh, args, { cwd, env: shellEnv(passSecrets), windowsHide: true });
    let out     = "";

    const onData = (d: Buffer) => {
      out += d.toString();

      if (out.length > 200_000) {
        out = out.slice(-200_000);
      }
    };

    child.stdout.on("data", onData);
    child.stderr.on("data", onData);

    const timer = setTimeout(() => {
      child.kill();
      out += `\n[timed out after ${timeoutMs}ms]`;
    }, timeoutMs);

    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise(truncate(`${trimOutput(out)}\n[exit ${code ?? "killed"}]`));
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise(`Failed to start shell: ${err.message}`);
    });
  });
}
