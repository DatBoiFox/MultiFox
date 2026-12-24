import { basename } from "node:path";
import type { Command, CommandContext, ParsedArgs, Suggestion, WizardSpec } from "./types";
import { checkWorkspaceDir, WORKSPACE_NAME_RE, type Access, type Workspace } from "../config/workspaces";

/**
 * `/workspace`: the folders agents may use (`.multifox/workspaces.json`, see config/workspaces.ts).
 * `/add-dir`, `/remove-dir` and `/dirs` are kept as aliases.
 */

const READ_WRITE = "read-write: agents may read and change files";
const READ_ONLY  = "read-only: agents may read; writes are refused";
const YES        = "yes";
const NO         = "no";

const lower = (s: string) => s.toLowerCase();

/** Completions for `<ws>`: workspace names and folders. */
export function workspaceSuggestions(ctx: CommandContext): Suggestion[] {
  return ctx.manager.workspaces.flatMap((w) => [
    { value: w.name, detail: `${w.access} · ${w.dir}`, group: "Workspaces" },
    { value: w.dir, label: w.dir, detail: w.name, group: "Folders" },
  ]);
}

function accessFlag(flags: ParsedArgs["flags"]): Access | undefined {
  if (flags.ro || flags["read-only"]) {
    return "read-only";
  }

  if (flags.rw || flags["read-write"]) {
    return "read-write";
  }

  const a = flags.access;

  if (a === undefined) {
    return undefined;
  }

  if (a === "read-only" || a === "ro") {
    return "read-only";
  }

  if (a === "read-write" || a === "rw") {
    return "read-write";
  }

  throw new Error("--access must be read-write or read-only");
}

function primaryFlag(flags: ParsedArgs["flags"]): boolean | undefined {
  if (flags["no-primary"]) {
    return false;
  }

  const p = flags.primary;

  if (p === undefined) {
    return undefined;
  }

  return p === true || !/^(no|off|false|0)$/i.test(p);
}

/**
 * The workspace editor: folder, name, access and primary, one step each. Clickable options and
 * keys come from the wizard. `existing` edits that workspace; otherwise a new one is added.
 */
export function workspaceEditor(
  ctx: CommandContext,
  opts: { existing?: Workspace; path?: string; session?: boolean } = {},
): WizardSpec {
  const { manager }    = ctx;
  const ws             = opts.existing;
  const currentPrimary = manager.workspaces.find((w) => w.primary && w !== ws);

  return {
    title: ws ? `Edit workspace "${ws.name}"` : `Add a workspace${opts.session ? " (this session only)" : ""}`,
    steps: [
      {
        key:     "path",
        prompt:  ws?.source === "root" ? "Folder (the project root cannot move)" : "Folder (absolute, ~/… or relative)",
        default: ws?.dir ?? opts.path,
        validate: (v) => {
          if (ws?.source === "root" && v !== ws.dir) {
            return "The project root's folder cannot change";
          }

          const r = checkWorkspaceDir(manager.paths, manager.cwd, v);

          if (!r.dir) {
            return r.error;
          }

          const taken = manager.workspaces.find((w) => w !== ws && lower(w.dir) === lower(r.dir!));

          return taken ? `${r.dir} is already a working folder ("${taken.name}")` : undefined;
        },
      },
      {
        key:    "name",
        prompt: "Name (letters, digits, - _ .)",
        default: (a) =>
          ws?.name ?? basename(checkWorkspaceDir(manager.paths, manager.cwd, a.path ?? "").dir ?? a.path ?? ""),
        validate: (v) => {
          if (!WORKSPACE_NAME_RE.test(v)) {
            return "Use 1-40 letters, digits, -, _ and .";
          }

          const taken = manager.workspaces.find((w) => w !== ws && lower(w.name) === lower(v));

          return taken ? `The name "${v}" is already used by ${taken.dir}` : undefined;
        },
      },
      {
        key:     "access",
        prompt:  "Access",
        options: [READ_WRITE, READ_ONLY],
        default: ws?.access === "read-only" ? READ_ONLY : READ_WRITE,
        validate: (v) =>
          [READ_WRITE, READ_ONLY, "read-write", "read-only", "rw", "ro"].includes(v)
            ? undefined
            : "Pick read-write or read-only",
      },
      {
        key: "primary",
        prompt: currentPrimary
          ? `Primary (agents start here)? Yes moves primary away from "${currentPrimary.name}"`
          : "Primary (agents start here)?",
        options:  [NO, YES],
        default:  ws?.primary ? YES : NO,
        validate: (v) => ([YES, NO].includes(v) ? undefined : "Pick yes or no"),
      },
    ],
    onDone: (a) => {
      const access: Access =
        a.access === READ_ONLY || a.access === "read-only" || a.access === "ro" ? "read-only" : "read-write";

      const primary = a.primary === YES;

      if (!ws) {
        return manager.addWorkspace(
          { path: a.path!, name: a.name === basename(a.path!) ? undefined : a.name, access, primary },
          { session: opts.session },
        );
      }

      const pathChanged =
        ws.source !== "root" &&
        lower(checkWorkspaceDir(manager.paths, manager.cwd, a.path!).dir ?? "") !== lower(ws.dir);

      return manager.editWorkspace(ws.name, {
        ...(pathChanged ? { path: a.path } : {}),
        ...(a.name !== ws.name ? { name: a.name } : {}),
        ...(access !== ws.access ? { access } : {}),
        ...(primary !== ws.primary ? { primary } : {}),
      });
    },
  };
}

/** Ask before removing: the confirmation names the folder. */
/**
 * Ask before a delete started by one key (`d` in a manager or the Den), so a typed word that
 * starts with "d" deletes nothing. `run` does the delete and returns the message to show.
 */
export function confirmDelete(what: string, run: () => string | Promise<string | void> | void): WizardSpec {
  return {
    title: "Delete",
    steps: [
      {
        key:      "ok",
        prompt:   `Delete ${what}?`,
        options:  [NO, YES],
        default:  NO,
        validate: (v) => ([YES, NO].includes(v) ? undefined : "Pick yes or no"),
      },
    ],
    onDone: (a) => (a.ok === YES ? run() : "Kept"),
  };
}

export function confirmRemove(ctx: CommandContext, ws: Workspace): WizardSpec {
  return {
    title: "Remove workspace",
    steps: [
      {
        key:      "ok",
        prompt:   `Remove "${ws.name}" (${ws.dir})? Agents will no longer use it; the folder itself is kept`,
        options:  [NO, YES],
        default:  NO,
        validate: (v) => ([YES, NO].includes(v) ? undefined : "Pick yes or no"),
      },
    ],
    onDone: (a) => (a.ok === YES ? ctx.manager.removeWorkspace(ws.name) : "Kept"),
  };
}

function find(ctx: CommandContext, ref: string | undefined, usage: string): Workspace {
  if (!ref) {
    throw new Error(`Usage: ${usage}`);
  }

  const ws = ctx.manager.findWorkspace(ref);

  if (!ws) {
    throw new Error(`${ref} is not a working folder (see /workspace)`);
  }

  return ws;
}

function notifyResult(ctx: CommandContext, msg: string): void {
  ctx.ui.notify(msg, msg.includes("⚠") ? "warn" : "ok");
}

const SUBS = ["list", "add", "remove", "edit", "migrate"];

export const workspaceCommand: Command = {
  name:        "workspace",
  aliases:     ["workspaces", "ws"],
  group:       "Manage",
  usage:       "/workspace [list | add <path> | remove <ws> | edit <ws> | migrate]",
  description: "The folders agents may use (.multifox/workspaces.json): add, remove, edit, read-only or read-write",
  complete: (ctx, i, _partial, prev) => {
    if (i === 0) {
      return SUBS.map((value) => ({ value }));
    }

    return i === 1 && ["remove", "rm", "edit"].includes(prev[0] ?? "") ? workspaceSuggestions(ctx) : [];
  },
  run({ positional, flags }, ctx) {
    const [sub = "list", ref] = positional;

    switch (sub) {
      case "list":
      case "ls":
        return ctx.ui.setView({ kind: "workspaces" });
      case "add": {
        const access  = accessFlag(flags);
        const primary = primaryFlag(flags);
        const name    = typeof flags.name === "string" ? flags.name : undefined;
        const session = !!flags.session;

        // Without any choices, open the editor (pre-filled with the folder, if one was given).
        if (!ref || (access === undefined && primary === undefined && name === undefined && !session)) {
          return ctx.ui.startWizard(workspaceEditor(ctx, { path: ref, session }));
        }

        return notifyResult(ctx, ctx.manager.addWorkspace({ path: ref, name, access, primary }, { session }));
      }
      case "remove":
      case "rm": {
        const ws = find(ctx, ref, "/workspace remove <ws>");

        if (flags.yes) {
          return notifyResult(ctx, ctx.manager.removeWorkspace(ws.name));
        }

        if (ws.source === "root" || ws.source === "config") {
          // Explains why it can't be removed.
          return notifyResult(ctx, ctx.manager.removeWorkspace(ws.name));
        }

        return ctx.ui.startWizard(confirmRemove(ctx, ws));
      }
      case "edit": {
        const ws = find(
          ctx,
          ref,
          "/workspace edit <ws> [--path P] [--name N] [--access read-only|read-write] [--primary]",
        );

        const patch = {
          path:    typeof flags.path === "string" ? flags.path : undefined,
          name:    typeof flags.name === "string" ? flags.name : undefined,
          access:  accessFlag(flags),
          primary: primaryFlag(flags),
        };

        if (Object.values(patch).every((v) => v === undefined)) {
          return ctx.ui.startWizard(workspaceEditor(ctx, { existing: ws }));
        }

        const msg = ctx.manager.editWorkspace(
          ws.name,
          Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
        );

        return notifyResult(ctx, msg);
      }
      case "migrate": {
        const msg = ctx.manager.migrateConfigDirs();

        ctx.reload();

        return notifyResult(ctx, msg);
      }
      default:
        throw new Error(`Unknown subcommand '${sub}'. Usage: ${workspaceCommand.usage}`);
    }
  },
};

/** `/add-dir`: `/workspace add --session`; `--save` saves to workspaces.json, `--save-global` to the global config. */
export const addDirCommand: Command = {
  name:        "add-dir",
  aliases:     ["adddir"],
  group:       "Manage",
  usage:       "/add-dir <folder> [--ro] [--save | --save-global]",
  description: "Add a working folder for all agents for this session (--save: keep it in workspaces.json)",
  run({ positional, flags }, ctx) {
    if (!positional.length) {
      throw new Error("Usage: /add-dir <folder> [--ro] [--save | --save-global]");
    }

    const access = accessFlag(flags);

    // The global list (`additionalDirectories`) has no access level: every folder in it is read-write.
    if (flags["save-global"] && access === "read-only") {
      throw new Error(
        "Folders saved with --save-global are read-write in every project. Use --ro --save to keep a read-only folder in this project's workspaces.json.",
      );
    }

    const msgs = positional.map((d) =>
      flags["save-global"]
        ? ctx.manager.addWorkDir(d, "global")
        : ctx.manager.addWorkspace({ path: d, access }, { session: !flags.save }),
    );

    if (flags.save || flags["save-global"]) {
      ctx.reload();
    }

    ctx.ui.notify(msgs.join("\n"), msgs.some((m) => m.includes("⚠")) ? "warn" : "ok");
  },
};

/** `/remove-dir`: `/workspace remove`. */
export const removeDirCommand: Command = {
  name:        "remove-dir",
  aliases:     ["rmdir"],
  group:       "Manage",
  usage:       "/remove-dir <folder>",
  description: "Stop using a working folder (same as /workspace remove)",
  complete:    (ctx, i) => (i === 0 ? workspaceSuggestions(ctx) : []),
  run(args, ctx) {
    return workspaceCommand.run({ ...args, positional: ["remove", ...args.positional] }, ctx);
  },
};

/** `/dirs`: `/workspace`. */
export const dirsCommand: Command = {
  name:        "dirs",
  group:       "Manage",
  usage:       "/dirs",
  description: "Show the working folders (same as /workspace)",
  run:         (_a, ctx) => ctx.ui.setView({ kind: "workspaces" }),
};
