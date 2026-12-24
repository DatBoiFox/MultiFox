/**
 * Values put into a command line (custom tool arguments, workflow `{{...}}` values) never become
 * shell syntax. Each value goes into an environment variable and the command refers to it, so the
 * shell expands it as data and does not parse it again. The reference is written to fit where the
 * placeholder sits (outside quotes, inside "…" or inside '…').
 *
 * cmd.exe is the exception: it expands %VAR% before it parses the line, so a reference is no safer
 * than the value itself. There the value is quoted inline, and values cmd cannot quote are refused.
 */

export type ShellKind = "posix" | "powershell" | "cmd";

export function shellKind(shell?: string): ShellKind {
  const sh = shell ?? (process.platform === "win32" ? "powershell.exe" : "/bin/bash");

  if (/powershell|pwsh/i.test(sh)) {
    return "powershell";
  }

  if (/(^|[\\/])cmd(\.exe)?$/i.test(sh)) {
    return "cmd";
  }

  return "posix";
}

type Quote = "none" | "single" | "double";

// PowerShell treats the typographic quotes like the ASCII ones.
const PS_SINGLE = new Set(["'", "‘", "’", "‚", "‛"]);
const PS_DOUBLE = new Set(['"', "“", "”", "„"]);

/** The quoting in force at `index` of `text` (a command template). */
export function quoteAt(text: string, index: number, kind: ShellKind): Quote {
  let q: Quote = "none";

  for (let i = 0; i < index; i++) {
    const c = text[i]!;

    if (kind === "posix") {
      if (c === "\\" && q !== "single") {
        i++;
      } else if (c === "'" && q !== "double") {
        q = q === "single" ? "none" : "single";
      } else if (c === '"' && q !== "single") {
        q = q === "double" ? "none" : "double";
      }
    } else if (kind === "powershell") {
      if (c === "`" && q !== "single") {
        i++;
      } else if (PS_SINGLE.has(c) && q !== "double") {
        q = q === "single" ? "none" : "single";
      } else if (PS_DOUBLE.has(c) && q !== "single") {
        q = q === "double" ? "none" : "double";
      }
    } else if (c === '"') {
      q = q === "double" ? "none" : "double";
    }
  }

  return q;
}

/** True when the placeholder at `index` begins a word, so its value would be a whole argument. */
export function startsWord(text: string, index: number): boolean {
  let i = index - 1;

  // An opening quote right before the placeholder still starts the word.
  if (i >= 0 && /["'‘’‚‛“”„]/.test(text[i]!)) {
    i--;
  }

  return i < 0 || /[\s;&|(=]/.test(text[i]!);
}

/** How the command refers to variable `name` at a spot with quoting `q`. */
export function envRef(name: string, kind: Exclude<ShellKind, "cmd">, q: Quote): string {
  const ref = kind === "posix" ? `\${${name}}` : `\${env:${name}}`;

  if (q === "double") {
    return ref;
  }

  if (q === "single") {
    return `'"${ref}"'`;
  } // close '…', the variable in "…", reopen '…'

  return `"${ref}"`;
}

/**
 * Quote one value inline for cmd.exe; refuses what cmd would still interpret. Inside a "…" the
 * template already opened, the value goes in as it is: quoting it again would close that quote and
 * leave the value bare (`type "{{file}}"` with `a & calc` would become `type ""a & calc""`).
 */
export function cmdQuote(value: string, q: Quote = "none"): string {
  if (/["%!^\r\n]/.test(value)) {
    throw new Error(
      `The value ${JSON.stringify(value.slice(0, 40))} has characters cmd.exe cannot quote safely (" % ! ^ or a line break)`,
    );
  }

  return q === "double" ? value : `"${value}"`;
}

export interface Rendered {
  command: string;

  /** Variables the command refers to; pass them in the child's environment. */
  env: Record<string, string>;
}

/**
 * Replace every match of `placeholder` in `template`. `valueOf` returns the value for a match
 * (`undefined` = empty), `nameOf` a variable name for it. `check` sees each value and where it goes.
 */
export function renderWithEnv(
  template: string,
  placeholder: RegExp,
  shell: string | undefined,
  valueOf: (m: RegExpExecArray) => string | undefined,
  nameOf: (m: RegExpExecArray, n: number) => string,
  check?: (value: string, wordStart: boolean) => void,
): Rendered {
  const kind = shellKind(shell);
  const env: Record<string, string> = {};
  const used = new Map<string, string>(); // upper-cased name -> name (Windows env is case-insensitive)
  let out = "";
  let last = 0;
  let n = 0;

  const re = new RegExp(
    placeholder.source,
    placeholder.flags.includes("g") ? placeholder.flags : `${placeholder.flags}g`,
  );

  for (let m = re.exec(template); m; m = re.exec(template)) {
    out += template.slice(last, m.index);
    last = m.index + m[0].length;

    const value = valueOf(m) ?? "";

    check?.(value, startsWord(template, m.index));

    if (kind === "cmd") {
      out += cmdQuote(value, quoteAt(template, m.index, kind));

      continue;
    }

    let name    = nameOf(m, n++);
    const prior = used.get(name.toUpperCase());

    if (prior !== undefined && env[prior] !== value) {
      name = `${name}_${n}`;
    }

    used.set(name.toUpperCase(), name);
    env[name] = value;
    out += envRef(name, kind, quoteAt(template, m.index, kind));
  }

  return { command: out + template.slice(last), env };
}
