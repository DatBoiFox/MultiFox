import { statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

/**
 * Find a program on PATH the way a shell would, but never in the current folder: relative and
 * empty PATH entries are skipped (on Windows, cmd.exe would otherwise run `claude.cmd` from a cloned
 * repo before the real one). Returns the absolute path, or undefined.
 */
export function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const pathVar = env.PATH ?? env.Path ?? "";
  const exts    = platform === "win32" ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];

  for (const dir of pathVar.split(platform === "win32" ? ";" : delimiter)) {
    const d = dir.trim().replace(/^"(.*)"$/, "$1");

    if (!d || !isAbsolute(d)) {
      continue;
    }

    for (const ext of exts) {
      const full = join(d, name + ext.toLowerCase());

      try {
        if (statSync(full).isFile()) {
          return full;
        }
      } catch {
        // not here
      }
    }
  }

  return undefined;
}

/**
 * How to start `file` with `args` without a shell parsing anything we pass. Windows batch files
 * (npm's `.cmd` shims) can only run through cmd.exe; they get an explicit `cmd.exe /d /s /c` with
 * every part quoted, and arguments are restricted to characters cmd does not interpret.
 */
export function spawnPlan(
  file: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[]; verbatim: boolean } {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(file)) {
    for (const a of [file, ...args]) {
      if (/["%!^&|<>()\r\n]/.test(a)) {
        throw new Error(`Refusing to pass ${JSON.stringify(a)} through cmd.exe`);
      }
    }

    const line = [file, ...args].map((a) => `"${a}"`).join(" ");

    return {
      command:  env.ComSpec ?? join(env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"),
      args:     ["/d", "/s", "/c", `"${line}"`],
      verbatim: true,
    };
  }

  return { command: file, args, verbatim: false };
}
