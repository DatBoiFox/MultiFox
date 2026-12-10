import { spawn } from "node:child_process";
import { findOnPath } from "../core/which";

/**
 * Open a command in a new terminal window (the sandbox shell from the `/sandbox` panel). The TUI
 * owns the current terminal, so the shell cannot run in it.
 */

export interface Launch {
  command: string;
  args: string[];

  /** Windows: the arguments are already quoted for cmd.exe. */
  verbatim?: boolean;
}

/** Quote one argument for cmd.exe's `start`. */
function cmdQuote(s: string): string {
  return /[\s"&|<>^()]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Quote one argument for a POSIX shell. */
function shQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Linux terminals to try, in order, with the flag that runs a command. */
const LINUX_TERMINALS: Array<[string, string[]]> = [
  ["x-terminal-emulator", ["-e"]],
  ["gnome-terminal", ["--"]],
  ["konsole", ["-e"]],
  ["xfce4-terminal", ["-x"]],
  ["kitty", []],
  ["alacritty", ["-e"]],
  ["xterm", ["-e"]],
];

/**
 * How to run `command args…` in a new terminal window on this system, or undefined when no
 * terminal was found (then the caller shows the command to run by hand).
 */
export function terminalLaunch(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  find: (name: string) => string | undefined = (n) => findOnPath(n),
): Launch | undefined {
  if (platform === "win32") {
    // `start "title" cmd args` opens a new console window.
    return {
      command:  process.env.ComSpec ?? "cmd.exe",
      args:     ["/d", "/c", ["start", '"MultiFox sandbox"', cmdQuote(command), ...args.map(cmdQuote)].join(" ")],
      verbatim: true,
    };
  }

  const line = [command, ...args].map(shQuote).join(" ");

  if (platform === "darwin") {
    const script = line.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

    return {
      command: "osascript",
      args: [
        "-e",
        `tell application "Terminal" to do script "${script}"`,
        "-e",
        'tell application "Terminal" to activate',
      ],
    };
  }

  for (const [name, flag] of LINUX_TERMINALS) {
    const bin = find(name);

    if (bin) {
      return { command: bin, args: [...flag, command, ...args] };
    }
  }

  return undefined;
}

/** Start it detached. Resolves false when it could not be started. */
export function openInTerminal(launch: Launch): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(launch.command, launch.args, {
        detached:                 true,
        stdio:                    "ignore",
        windowsHide:              false,
        windowsVerbatimArguments: launch.verbatim,
      });

      child.once("error", () => resolve(false));

      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}
