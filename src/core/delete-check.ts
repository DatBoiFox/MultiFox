import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isUncOrDevicePath, toolPath } from "./path-guard";
import { insideRoots, patternReachesOutside, SAFE_DEVICES, type WorkRoots } from "./workspace";

/**
 * Deletes in a shell command line, read from its text. Best effort, like the other text checks:
 * it knows the usual delete commands of POSIX shells, cmd and PowerShell, `find -delete`,
 * `xargs rm`, `git clean` / `git rm`, inline Python / Node code that removes files, and the same
 * inside `bash -c "…"` or `powershell -Command "…"`. A path only known when the command runs (a
 * variable, a command substitution) makes the delete `opaque`.
 */
export interface DeleteCall {
  /** The command as written (`rm`, `Remove-Item`, `git clean`, `python -c`). */
  verb: string;

  /** The paths it names, as written (globs kept). Empty for `opaque` deletes. */
  targets: string[];

  /** Whether folders are removed with their contents. */
  recursive: boolean;

  /** Set when the targets cannot be known from the text: why. */
  opaque?: string;

  /** The folder the targets are relative to, when the command changed folder first (`cd x && rm …`). */
  cwd?: string;
}

/** Commands that only run the next word (`sudo rm`, `time rm`, `nohup rm`). */
const WRAPPERS = new Set(["sudo", "doas", "nohup", "time", "command", "builtin", "exec", "nice", "env", "stdbuf"]);

/** Plain delete commands, by their name in lower case. */
const DELETE_VERBS = new Set([
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "srm",
  "trash",
  "trash-put",
  "del",
  "erase",
  "rd",
  "remove-item",
  "ri",
]);

/** PowerShell parameters of Remove-Item that take a value which is not a path. */
const PS_VALUE_PARAMS = new Set([
  "-filter",
  "-include",
  "-exclude",
  "-erroraction",
  "-ea",
  "-warningaction",
  "-wa",
  "-credential",
  "-stream",
  "-informationaction",
  "-errorvariable",
  "-ev",
  "-outvariable",
  "-ov",
]);

/** Interpreters whose inline code (`-c` / `-e`) is read for file-removing calls. */
const INLINE_CODE: Record<string, RegExp> = {
  python:  /^-c$/,
  python3: /^-c$/,
  py:      /^-c$/,
  node:    /^(-e|--eval|-p|--print)$/,
  deno:    /^eval$/,
  bun:     /^(-e|--eval)$/,
  perl:    /^-e$/i,
  ruby:    /^-e$/,
};

/** Calls in inline code that remove files or folders. */
const CODE_DELETES =
  /\b(rmtree|os\.remove|os\.unlink|os\.rmdir|removedirs|\.unlink\s*\(|\.rmdir\s*\(|send2trash|rmSync|rmdirSync|unlinkSync|fs\.rm\b|fs\.rmdir\b|fs\.unlink\b|promises\.rm|\.rm\s*\(|rimraf|FileUtils\.rm|File\.delete|unlink\s*\(|rmdir\s*\()/;

/** Shells whose `-c` / `-Command` argument is itself a command line. */
export const SHELLS: Record<string, RegExp> = {
  sh:         /^-c$/,
  bash:       /^-c$/,
  zsh:        /^-c$/,
  dash:       /^-c$/,
  ksh:        /^-c$/,
  fish:       /^-c$/,
  powershell: /^-(c|command)$/i,
  pwsh:       /^-(c|command)$/i,
  cmd:        /^\/[ck]$/i,
};

/** .NET calls PowerShell code can make to delete: `[IO.File]::Delete('x')`. */
const DOTNET_DELETE = /\[(?:system\.)?io\.(file|directory|fileinfo|directoryinfo)\]::delete\s*\(([^)]*)\)/gi;

/** A word that is only known when the command runs. */
const DYNAMIC = /[$`%]|^@\(|^\(/;

export interface Word {
  text: string;

  /** Whether any part of it was quoted (a quoted `*` is not a glob, a quoted `$x` may still expand). */
  quoted: boolean;

  /** Whether a part outside single quotes holds `$`, `` ` `` or `%`: a value only known at run time. */
  dynamic: boolean;
}

export interface Segment {
  words: Word[];

  /** Whether it reads the previous command's output: after `|`, or inside `{ … }` of a pipeline. */
  piped: boolean;

  /** Whether its output goes to a file (`> file`, `>> file`), not to the screen or the next command. */
  toFile?: boolean;
}

/**
 * The commands of a line, as lists of words: split at `;`, `&&`, `||`, `|`, `&`, line breaks and
 * brackets outside quotes. Redirections (`> file`, `2>&1`) are dropped. Backslashes stay literal
 * (they are path separators on Windows); quotes group words; PowerShell's `` ` `` escapes.
 */
export function shellSegments(command: string): Segment[] {
  const segments: Segment[] = [];
  let words: Word[]         = [];
  let cur                   = "";
  let quoted                = false;
  let dynamic               = false;
  let inWord                = false;
  let skipNext              = false;
  let toFile                = false;
  let sepBefore             = "seq" as "seq" | "pipe";

  const endWord = (): void => {
    if (inWord) {
      if (skipNext) {
        skipNext = false;
      } else {
        words.push({ text: cur, quoted, dynamic });
      }
    }

    cur     = "";
    quoted  = false;
    dynamic = false;
    inWord  = false;
  };

  const endSegment = (sep: "seq" | "pipe"): void => {
    endWord();

    if (words.length) {
      segments.push({ words, piped: sepBefore === "pipe", ...(toFile ? { toFile } : {}) });
      sepBefore = sep;
    } else if (sep === "seq") {
      sepBefore = "seq";
    }

    words  = [];
    toFile = false;
  };

  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;

    if (c === "'") {
      const end  = command.indexOf("'", i + 1);
      const stop = end < 0 ? command.length : end;

      cur += command.slice(i + 1, stop);
      quoted = true;
      inWord = true;
      i      = stop;

      continue;
    }

    if (c === '"') {
      let j = i + 1;

      for (; j < command.length && command[j] !== '"'; j++) {
        if (command[j] === "`" && j + 1 < command.length) {
          cur += command[++j];

          continue;
        }

        if (/[$`%]/.test(command[j]!)) {
          dynamic = true;
        }

        cur += command[j];
      }

      quoted = true;
      inWord = true;
      i      = j;

      continue;
    }

    if (c === "`" && i + 1 < command.length && !/\s/.test(command[i + 1]!)) {
      // PowerShell escape; in POSIX shells a command substitution: either way, not plain text.
      dynamic = true;
      cur += command[++i];
      inWord = true;

      continue;
    }

    if (c === "\r" || c === "\n" || c === ";" || c === "|" || c === "(" || c === ")" || c === "{" || c === "}") {
      // `$(`, `@(` and `${` open something only known at run time; the word keeps its `$`.
      if ((c === "(" || c === "{") && (cur.endsWith("$") || cur.endsWith("@"))) {
        dynamic = true;
        cur += c;
        inWord = true;

        continue;
      }

      // `|` and a script block (`| ForEach-Object { … }`) carry the pipeline on.
      endSegment(c === "|" || c === "{" || c === "}" ? (c === "|" && command[i + 1] === "|" ? "seq" : "pipe") : "seq");

      if (c === "|" && command[i + 1] === "|") {
        i++;
      }

      continue;
    }

    if (c === "&") {
      endSegment("seq");

      continue;
    }

    if (c === "<" || c === ">") {
      // A redirection: `2>`, `>>`, `>&2`, `2>&1`, `> file`. Its file is not a delete target.
      const fd = /^\d*$/.test(cur) && inWord ? cur : "";

      if (c === ">" && (fd === "" || fd === "1") && command[i + 1] !== "&" && command[i + 2] !== "&") {
        const target = /^[>\s]*([^\s;|&)]*)/.exec(command.slice(i + 1))?.[1] ?? "";

        toFile ||= !/^(\/dev\/null|nul|\$null)$/i.test(target);
      }

      if (/^\d*$/.test(cur)) {
        cur    = "";
        inWord = false;
      } else {
        endWord();
      }

      let j = i + 1;

      while (j < command.length && /[<>]/.test(command[j]!)) {
        j++;
      }

      if (command[j] === "&") {
        j++;

        while (j < command.length && /[\d-]/.test(command[j]!)) {
          j++;
        }

        i = j - 1;

        continue;
      }

      i        = j - 1;
      skipNext = true;

      continue;
    }

    if (/\s/.test(c)) {
      endWord();

      continue;
    }

    if (c === "$" || c === "%") {
      dynamic = true;
    }

    cur += c;
    inWord = true;
  }

  endSegment("seq");

  return segments;
}

/** A command's name as a key: `/bin/rm`, `\rm`, `rm.exe` and `RM` are all `rm`. */
export function verbKey(word: string): string {
  const base = word.replace(/^\\/, "").split(/[\\/]/).pop() ?? word;

  return base.toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
}

/** Skip `sudo -u x`, `env A=1`, `timeout 10`, `VAR=value` and similar in front of a command. */
export function commandStart(words: Word[]): number {
  let i = 0;

  while (i < words.length) {
    const w = words[i]!.text;
    const k = verbKey(w);

    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      i++;
    } else if (WRAPPERS.has(k)) {
      i++;

      while (i < words.length && (words[i]!.text.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!.text))) {
        // `sudo -u root`: the option's value is not the command.
        const opt = words[i]!.text;

        i++;

        if (k === "sudo" && /^-[ugCDhpRrT]$/.test(opt)) {
          i++;
        }
      }
    } else if (k === "timeout") {
      i++;

      while (i < words.length && words[i]!.text.startsWith("-")) {
        i++;
      }

      i++; // the duration
    } else {
      break;
    }
  }

  return i;
}

/** A cmd-style switch (`/s`, `/q`, `/f:x`), not a path. */
function isCmdSwitch(w: string): boolean {
  return /^\/[A-Za-z?](:\S*)?$/.test(w);
}

/** Quoted strings in a piece of code: the likely paths it removes. */
function quotedLiterals(code: string): string[] {
  const out: string[] = [];

  for (const m of code.matchAll(/(['"`])((?:(?!\1)[^\\\r\n]|\\.)*)\1/g)) {
    const s = m[2]!;

    // `require('fs')`, `from 'node:fs'`, `import('x')` name modules, not files.
    const module = /(require\s*\(\s*|import\s*\(\s*|from\s+|import\s+)$/.test(code.slice(0, m.index));

    if (s && !module && !/\s/.test(s) && !/^(utf-?8|r|w|rb|wb|a)$/i.test(s)) {
      out.push(s);
    }
  }

  return out;
}

/** A pipeline's current item: `$_`, `$_.FullName`, `$PSItem`. */
const PIPE_ITEM = /^\$(_|psitem)(\.\w+)*$/i;

/** The targets of a plain delete command (`rm -rf a b`, `Remove-Item -Path a -Recurse`, `del /s /q a`). */
function plainDelete(verb: string, args: Word[]): DeleteCall & { fromPipe?: boolean } {
  const targets = [] as string[];

  // `rmdir` and `rd` remove only empty folders, unless `/s`.
  let recursive = false;
  let opaque: string | undefined;
  let endOfOpts = false;
  let fromPipe  = false;

  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const t = w.text;

    if (!endOfOpts && t === "--") {
      endOfOpts = true;

      continue;
    }

    if (!endOfOpts && !w.quoted && /^-/.test(t)) {
      const lower = t.toLowerCase();

      // `-rf`, `-Rfv` (POSIX), `--recursive`, `-Recurse` / `-r` (PowerShell).
      if (/^-[rRfvdiI]+$/.test(t) && /r/i.test(t)) {
        recursive = true;
      } else if (lower === "--recursive" || lower === "-recurse" || lower === "-recurse:$true") {
        recursive = true;
      }

      if (lower === "-path" || lower === "-literalpath" || lower === "-lp" || lower === "-pspath") {
        continue; // the value comes next and is a target
      }

      if (PS_VALUE_PARAMS.has(lower.replace(/:.*$/, ""))) {
        i += lower.includes(":") ? 0 : 1;
      }

      continue;
    }

    if (!endOfOpts && !w.quoted && isCmdSwitch(t) && t.length <= 3) {
      if (/^\/s$/i.test(t)) {
        recursive = true;
      }

      continue;
    }

    if (PIPE_ITEM.test(t)) {
      fromPipe = true;

      continue;
    }

    if (w.dynamic) {
      opaque ??= `the path ${t} is only known when the command runs`;

      continue;
    }

    // PowerShell lists: `Remove-Item a, b`.
    for (const part of t.split(/,(?=\S)/)) {
      if (part) {
        targets.push(part.replace(/,$/, ""));
      }
    }
  }

  return { verb, targets, recursive, ...(opaque ? { opaque } : {}), ...(fromPipe ? { fromPipe } : {}) };
}

/** `find <paths> … -delete` or `-exec rm …`: the start folders are what may be removed. */
function findDelete(args: Word[]): DeleteCall | undefined {
  const texts = args.map((a) => a.text);

  const execRm = texts.some(
    (t, i) => /^-(exec|execdir|ok|okdir)$/.test(t) && DELETE_VERBS.has(verbKey(texts[i + 1] ?? "")),
  );

  if (!texts.includes("-delete") && !execRm) {
    return undefined;
  }

  const paths: Word[] = [];

  for (const a of args) {
    if (/^[-(!]/.test(a.text) && !a.quoted) {
      break;
    }

    if (/^-[HLP]$/.test(a.text)) {
      continue;
    }

    paths.push(a);
  }

  const dyn = paths.find((p) => p.dynamic);

  return {
    verb:      "find",
    targets:   dyn ? [] : paths.length ? paths.map((p) => p.text) : ["."],
    recursive: true,
    ...(dyn ? { opaque: `the path ${dyn.text} is only known when the command runs` } : {}),
  };
}

/** `git [-C dir] clean …` and `git rm …`. */
function gitDelete(args: Word[]): DeleteCall | undefined {
  let i = 0;
  let cwd: string | undefined;

  while (i < args.length && args[i]!.text.startsWith("-")) {
    if (args[i]!.text === "-C" && args[i + 1]) {
      cwd = args[i + 1]!.text;
      i += 2;
    } else if (/^-c$/.test(args[i]!.text)) {
      i += 2;
    } else {
      i++;
    }
  }

  const sub = args[i]?.text;

  if (sub !== "clean" && sub !== "rm") {
    return undefined;
  }

  const rest    = args.slice(i + 1);
  const targets = [] as string[];
  let after     = false;
  let opaque: string | undefined;

  for (let j = 0; j < rest.length; j++) {
    const t = rest[j]!.text;

    if (!after && t === "--") {
      after = true;

      continue;
    }

    if (!after && t.startsWith("-")) {
      if (sub === "clean" && /^(-e|--exclude)$/.test(t)) {
        j++;
      }

      continue;
    }

    if (rest[j]!.dynamic) {
      opaque ??= `the path ${t} is only known when the command runs`;

      continue;
    }

    targets.push(t);
  }

  if (sub === "clean" && !targets.length && !opaque) {
    targets.push(".");
  }

  return {
    verb: `git ${sub}`,
    targets,
    recursive: sub === "clean" || rest.some((w) => w.text === "-r"),
    ...(opaque ? { opaque } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

/** The paths a pipeline lists so far, or why they are not known. */
interface Source {
  targets: string[];
  opaque?: string;
}

/** Commands that list files for the next command in a pipeline. */
const LISTERS = new Set(["ls", "dir", "gci", "get-childitem", "get-item", "gi", "fd"]);

/** Commands that pass a pipeline's paths on (filter, sort, loop over them). */
const PASS_THROUGH = new Set([
  "foreach-object",
  "foreach",
  "%",
  "where-object",
  "where",
  "?",
  "select-object",
  "select",
  "sort-object",
  "sort",
  "grep",
  "egrep",
  "rg",
  "head",
  "tail",
  "uniq",
]);

/** The folders a listing command starts from (`find a b -name x`, `Get-ChildItem -Path a -Filter x`). */
function listed(args: Word[], isFind: boolean): Source {
  const paths = [] as string[];

  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const t = w.text;

    if (isFind && /^[-(!]/.test(t) && !w.quoted) {
      if (/^-[HLP]$/.test(t)) {
        continue;
      }

      break;
    }

    if (!w.quoted && t.startsWith("-")) {
      const lower = t.toLowerCase();

      if (PS_VALUE_PARAMS.has(lower) || lower === "-depth") {
        i++;
      }

      continue;
    }

    if (!w.quoted && isCmdSwitch(t)) {
      continue;
    }

    if (w.dynamic) {
      return { targets: [], opaque: `the path ${t} is only known when the command runs` };
    }

    paths.push(t);
  }

  return { targets: paths.length ? paths : ["."] };
}

/** The folder a `cd x` / `Set-Location x` / `pushd x` segment moves to, or undefined. */
function cdTarget(words: Word[]): string | undefined {
  const k = verbKey(words[0]?.text ?? "");

  if (!["cd", "chdir", "pushd", "set-location", "sl"].includes(k)) {
    return undefined;
  }

  const args = words.slice(1).filter((w) => !/^-(path|literalpath)$/i.test(w.text) && !/^\/d$/i.test(w.text));

  return args[0]?.text ?? "~";
}

/**
 * Every delete in `command`. Targets are relative to `cwd` of the call unless a `cd` earlier in
 * the line moved elsewhere; then `cwd` of the DeleteCall says where (relative to the call's cwd).
 */
export function findDeletes(command: string, depth = 0): DeleteCall[] {
  const out: DeleteCall[] = [];

  if (depth > 3 || command.length > 100_000) {
    return out;
  }

  const segments = shellSegments(command);
  let cwd: string | undefined;

  // What the current pipeline lists (`find a`, `Get-ChildItem a`): the paths a piped delete gets.
  let source: Source | undefined;

  for (const seg of segments) {
    const words = seg.words.slice(commandStart(seg.words));

    if (!seg.piped) {
      source = undefined;
    }

    if (!words.length) {
      continue;
    }

    const moved = cdTarget(words);

    if (moved !== undefined) {
      cwd    = cwd && !/^([\\/~]|[A-Za-z]:)/.test(moved) ? `${cwd}/${moved}` : moved;
      source = undefined;

      continue;
    }

    const verb  = words[0]!.text;
    const key   = verbKey(verb);
    const args  = words.slice(1);
    const where = (call: DeleteCall): DeleteCall => (cwd && !call.cwd ? { ...call, cwd } : call);

    const piped = (v: string, recursive: boolean): DeleteCall =>
      source && !source.opaque
        ? { verb: v, targets: source.targets, recursive }
        : { verb: v, targets: [], recursive, opaque: source?.opaque ?? "the paths come from another command's output" };

    let call: DeleteCall | undefined;
    let next: Source | undefined;

    if (DELETE_VERBS.has(key)) {
      const { fromPipe, ...plain } = plainDelete(verb, args);

      // `… | Remove-Item`, `… | ForEach-Object { Remove-Item $_.FullName }`.
      call = fromPipe || (seg.piped && !plain.targets.length && !plain.opaque) ? piped(verb, plain.recursive) : plain;
    } else if (key === "find") {
      call = findDelete(args);

      // `find a -print0 | xargs -0 rm` deletes what find lists, even without -delete.
      next = listed(args, true);
    } else if (LISTERS.has(key)) {
      next = listed(args, false);
    } else if ((PASS_THROUGH.has(key) || words[0]!.dynamic) && seg.piped) {
      // Filters, loops and expressions inside them (`? { $_.Length -gt 0 }`) keep the paths.
      next = source;
    } else if (key === "xargs") {
      const i = args.findIndex((a) => !a.text.startsWith("-"));

      if (i >= 0 && DELETE_VERBS.has(verbKey(args[i]!.text))) {
        call = piped(`xargs ${args[i]!.text}`, true);
      } else if (i < 0 && segments[segments.indexOf(seg) + 1]?.piped) {
        next = source; // `xargs -I{} rm {}`: the rm comes as the next piece
      }
    } else if (key === "git") {
      call = gitDelete(args);
    } else if (INLINE_CODE[key.replace(/\d+(\.\d+)*$/, "")]) {
      const flag = INLINE_CODE[key.replace(/\d+(\.\d+)*$/, "")]!;
      const i    = args.findIndex((a) => flag.test(a.text));
      const code = i >= 0 ? args[i + 1]?.text : undefined;

      if (code !== undefined && CODE_DELETES.test(code)) {
        const targets = quotedLiterals(code).filter((t) => !DYNAMIC.test(t));

        call = targets.length
          ? { verb: `${key} ${args[i]!.text}`, targets, recursive: /rmtree|recursive|rm_rf|rimraf/i.test(code) }
          : {
              verb:      `${key} ${args[i]!.text}`,
              targets:   [],
              recursive: true,
              opaque:    "the code builds the paths it removes",
            };
      }
    } else if (SHELLS[key]) {
      const flag = SHELLS[key]!;
      const i    = args.findIndex((a) => flag.test(a.text));

      const inner =
        i >= 0
          ? args
              .slice(i + 1)
              .map((a) => a.text)
              .join(" ")
          : undefined;

      if (inner) {
        for (const c of findDeletes(inner, depth + 1)) {
          out.push(where(c));
        }
      }
    } else if (key === "eval" || key === "iex" || key === "invoke-expression") {
      const inner = args.map((a) => a.text).join(" ");

      if (findDeletes(inner, depth + 1).length || CODE_DELETES.test(inner)) {
        call = { verb: key, targets: [], recursive: true, opaque: "the command is built when it runs" };
      }
    }

    source = next;

    if (call) {
      out.push(where(call));
    }
  }

  // .NET deletes can sit anywhere in PowerShell code, even inside an expression.
  for (const m of depth === 0 ? command.matchAll(DOTNET_DELETE) : []) {
    const targets = quotedLiterals(m[2]!).filter((t) => !DYNAMIC.test(t));

    out.push(
      targets.length
        ? { verb: `[IO.${m[1]}]::Delete`, targets: targets.slice(0, 1), recursive: /directory/i.test(m[1]!) }
        : {
            verb:      `[IO.${m[1]}]::Delete`,
            targets:   [],
            recursive: true,
            opaque:    "the path is only known when the command runs",
          },
    );
  }

  return out;
}

/** Whether the shell follows a link it is told to delete recursively (Windows PowerShell 5.1 does). */
function followsLinks(call: DeleteCall): boolean {
  const k = verbKey(call.verb);

  return call.recursive && (k === "remove-item" || k === "ri" || (process.platform === "win32" && k !== "rd"));
}

/**
 * Where a delete target lands outside the working folders, or undefined when it stays inside.
 * Links are followed: `rm -rf link/` and `rm -rf link/*` delete what the link points at. Deleting
 * the link itself (`rm link`) only removes the link, so its folder is what counts; except where
 * the shell would follow it (see followsLinks).
 */
function targetOutside(call: DeleteCall, target: string, w: WorkRoots): boolean {
  if (SAFE_DEVICES.has(target.toLowerCase())) {
    return false;
  }

  const base     = call.cwd === undefined ? w.cwd : resolve(w.cwd, toolPath(call.cwd) ?? call.cwd);
  const expanded = toolPath(target);

  if (expanded === undefined || isUncOrDevicePath(expanded) || isUncOrDevicePath(base)) {
    return true;
  }

  // A command that first moves outside (`cd /tmp && rm -rf x`).
  if (call.cwd !== undefined && !insideRoots(w, base)) {
    return true;
  }

  const abs = resolve(base, expanded);

  if (/[*?[{]/.test(target)) {
    return patternReachesOutside(abs, undefined, w);
  }

  const trailing = /[\\/]$/.test(target);

  if (!trailing && !followsLinks(call)) {
    try {
      if (lstatSync(abs).isSymbolicLink()) {
        return !insideRoots(w, dirname(abs));
      }
    } catch {
      // does not exist: judged by its path below
    }
  }

  return !insideRoots(w, abs);
}

/**
 * The first delete in `command` that reaches outside the working folders: the target as written,
 * or the reason it cannot be known. Undefined when every delete stays inside (or there is none).
 */
export function deleteReachesOutside(command: string, w: WorkRoots): string | undefined {
  for (const call of findDeletes(command)) {
    if (call.opaque) {
      return `${call.verb}: ${call.opaque}`;
    }

    const hit = call.targets.find((t) => targetOutside(call, t, w));

    if (hit !== undefined) {
      return hit;
    }
  }

  return undefined;
}
